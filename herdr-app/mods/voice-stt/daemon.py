import argparse
import ctypes
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

from moonshine_voice import Transcriber, string_to_model_arch
from moonshine_voice.mic_transcriber import MicTranscriber

TERMINAL_PUNCT_RE = re.compile(r'[.?!:;…]["\')\]]*$')


def finalize_sentence(text: str) -> str:
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return ""
    # Capitalize leading alphabetic character if lowercase.
    for idx, ch in enumerate(cleaned):
        if ch.isalpha():
            if ch.islower():
                cleaned = cleaned[:idx] + ch.upper() + cleaned[idx + 1 :]
            break
    if not TERMINAL_PUNCT_RE.search(cleaned):
        cleaned += "."
    return cleaned


def find_model_dir(model_root: Path, arch_name: str, language: str) -> Path | None:
    if (model_root / "streaming_config.json").is_file() or (model_root / "encoder.ort").is_file():
        return model_root

    target_slug = f"{arch_name}-{language}".lower()
    matches: list[Path] = []
    if model_root.exists():
        for cfg in model_root.rglob("streaming_config.json"):
            parent = cfg.parent
            if target_slug in str(parent).lower():
                matches.append(parent)
        if not matches:
            for cfg in model_root.rglob("streaming_config.json"):
                matches.append(cfg.parent)
    if not matches:
        return None
    matches.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    return matches[0]


def atomic_write_json(path: Path, payload: dict) -> None:
    tmp = path.with_suffix(f".tmp.{os.getpid()}")
    data = json.dumps(payload, ensure_ascii=False)
    tmp.write_text(data, encoding="utf-8")
    for _ in range(8):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.008)
    try:
        path.write_text(data, encoding="utf-8")
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def is_herdr_running() -> bool:
    if os.name != "nt":
        return True
    try:
        flags = 0x08000000  # CREATE_NO_WINDOW
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq herdr-app.exe", "/NH"],
            creationflags=flags,
            timeout=3,
            text=True,
            errors="ignore",
        )
        return "herdr-app.exe" in out.lower()
    except Exception:
        return True


def pid_alive(pid: int) -> bool:
    if pid <= 0 or pid == os.getpid():
        return False
    if os.name == "nt":
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            code = ctypes.c_ulong()
            if ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == 259  # STILL_ACTIVE
            return True
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class VoiceDaemon:
    def __init__(self, data_dir: Path, model_dir: Path, arch_name: str, language: str, update_interval: float):
        self.data_dir = data_dir
        self.model_dir = model_dir
        self.arch_name = arch_name
        self.language = language
        self.update_interval = update_interval

        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.daemon_path = self.data_dir / "daemon.json"
        self.cmd_path = self.data_dir / "cmd.json"
        self.state_path = self.data_dir / "state.json"

        self.transcriber: Transcriber | None = None
        self.mic: MicTranscriber | None = None
        self.lock = threading.Lock()

        self.active_session: str | None = None
        self.lines: list[str] = []
        self.interim: str = ""
        self.status: str = "idle"
        self.error: str | None = None
        self.last_cmd_id: str | None = None
        self.model_error: str | None = None

    def write_daemon_info(self, ready: bool) -> None:
        atomic_write_json(
            self.daemon_path,
            {
                "pid": os.getpid(),
                "ready": ready,
                "arch": self.arch_name,
                "error": self.model_error,
                "ts": time.time(),
            },
        )

    def build_text(self, finalize_interim: bool = False) -> str:
        parts = [s for s in self.lines if s]
        cur = self.interim.strip()
        if cur:
            if finalize_interim:
                cur = finalize_sentence(cur)
            if cur and (not parts or parts[-1] != cur):
                parts.append(cur)
        return " ".join(parts).strip()

    def write_state(self, force_status: str | None = None, err: str | None = None, finalize_interim: bool = False) -> None:
        if force_status is not None:
            self.status = force_status
        if err is not None:
            self.error = err
        if not self.active_session:
            return
        payload = {
            "session": self.active_session,
            "status": self.status,
            "lines": list(self.lines),
            "interim": self.interim,
            "text": self.build_text(finalize_interim=finalize_interim),
            "error": self.error,
            "warm": self.transcriber is not None,
            "ts": time.time(),
        }
        atomic_write_json(self.state_path, payload)

    def close_mic(self) -> None:
        if self.mic is not None:
            try:
                self.mic.close()
            except Exception:
                pass
            self.mic = None

    def load_model(self) -> bool:
        resolved = find_model_dir(self.model_dir, self.arch_name, self.language)
        if resolved is None:
            self.model_error = (
                f"Model not found in {self.model_dir}. "
                "Run ~/.config/herdr-app/mods/voice-stt/download-model.ps1 first."
            )
            self.write_daemon_info(ready=False)
            return False
        try:
            arch = string_to_model_arch(self.arch_name)
            self.transcriber = Transcriber(str(resolved), arch)
            self.model_error = None
            self.write_daemon_info(ready=True)
            return True
        except Exception as exc:
            self.model_error = str(exc)
            self.write_daemon_info(ready=False)
            return False

    def handle_start(self, session: str) -> None:
        self.close_mic()
        with self.lock:
            self.active_session = session
            self.lines = []
            self.interim = ""
            self.error = None

            if self.transcriber is None:
                self.write_state("loading")

        if self.transcriber is None:
            if not self.load_model():
                with self.lock:
                    self.write_state("error", self.model_error or "Failed to load model")
                return

        def on_text(text: str) -> None:
            with self.lock:
                if self.active_session != session:
                    return
                cleaned = (text or "").strip()
                if cleaned == self.interim:
                    return
                self.interim = cleaned
                self.write_state()

        def on_line(line) -> None:
            with self.lock:
                if self.active_session != session:
                    return
                cleaned = finalize_sentence(getattr(line, "text", "") or "")
                if cleaned and (not self.lines or self.lines[-1] != cleaned):
                    self.lines.append(cleaned)
                self.interim = ""
                self.write_state()

        def on_error(exc: BaseException) -> None:
            with self.lock:
                if self.active_session != session:
                    return
                self.write_state("error", str(exc))

        try:
            mic = (
                MicTranscriber()
                .use_transcriber(self.transcriber)
                .language(self.language)
                .update_interval(self.update_interval)
                .on_text(on_text)
                .on_line(on_line)
                .on_error(on_error)
            )
            mic.load()
            mic.start()
            self.mic = mic
            with self.lock:
                self.write_state("listening")
        except Exception as exc:
            self.close_mic()
            with self.lock:
                self.write_state("error", str(exc))

    def handle_finish(self, session: str) -> None:
        if self.active_session != session:
            return
        with self.lock:
            self.write_state("finalizing")

        if self.mic is not None:
            try:
                self.mic.stop()
            except Exception:
                pass
            self.close_mic()

        with self.lock:
            if self.interim.strip():
                cleaned = finalize_sentence(self.interim)
                if cleaned and (not self.lines or self.lines[-1] != cleaned):
                    self.lines.append(cleaned)
                self.interim = ""
            self.write_state("done", finalize_interim=True)

    def handle_cancel(self, session: str) -> None:
        if self.active_session != session:
            return
        self.close_mic()
        with self.lock:
            self.lines = []
            self.interim = ""
            self.status = "idle"
            self.active_session = None

    def read_command(self) -> dict | None:
        if not self.cmd_path.exists():
            return None
        try:
            raw = self.cmd_path.read_text(encoding="utf-8")
            data = json.loads(raw)
            if not isinstance(data, dict):
                return None
            cmd_id = str(data.get("id") or "")
            if not cmd_id or cmd_id == self.last_cmd_id:
                return None
            return data
        except Exception:
            return None

    def run(self) -> int:
        # Avoid duplicate daemons if another healthy one is already running.
        if self.daemon_path.exists():
            try:
                prev = json.loads(self.daemon_path.read_text(encoding="utf-8"))
                prev_pid = int(prev.get("pid") or 0)
                prev_ts = float(prev.get("ts") or 0)
                if prev_pid != os.getpid() and (time.time() - prev_ts) < 6.0 and pid_alive(prev_pid):
                    return 0
            except Exception:
                pass

        self.write_daemon_info(ready=False)

        # If a start command is already waiting when we boot, show loading immediately.
        pending = self.read_command()
        if pending and pending.get("action") == "start" and pending.get("session"):
            with self.lock:
                self.active_session = str(pending["session"])
                self.write_state("loading")

        self.load_model()

        last_hb = time.monotonic()
        last_herdr_check = time.monotonic()

        try:
            while True:
                now = time.monotonic()

                cmd = self.read_command()
                if cmd is not None:
                    self.last_cmd_id = str(cmd.get("id") or "")
                    action = str(cmd.get("action") or "").lower()
                    session = str(cmd.get("session") or "")
                    if action == "start" and session:
                        self.handle_start(session)
                    elif action == "finish" and session:
                        self.handle_finish(session)
                    elif action == "cancel" and session:
                        self.handle_cancel(session)
                    elif action == "shutdown":
                        break

                if now - last_hb >= 2.0:
                    self.write_daemon_info(ready=self.transcriber is not None)
                    last_hb = now

                if now - last_herdr_check >= 8.0:
                    last_herdr_check = now
                    if self.mic is None and not is_herdr_running():
                        break

                time.sleep(0.025)
        finally:
            self.close_mic()
            if self.transcriber is not None:
                try:
                    self.transcriber.close()
                except Exception:
                    pass
            try:
                if self.daemon_path.exists():
                    self.daemon_path.unlink()
            except OSError:
                pass
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Persistent warm Moonshine STT daemon for Herdr")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--arch", default="medium-streaming")
    parser.add_argument("--language", default="en")
    parser.add_argument("--update-interval", type=float, default=0.25)
    args = parser.parse_args()

    daemon = VoiceDaemon(
        data_dir=Path(args.data_dir),
        model_dir=Path(args.model_dir),
        arch_name=args.arch,
        language=args.language,
        update_interval=args.update_interval,
    )
    return daemon.run()


if __name__ == "__main__":
    sys.exit(main())
