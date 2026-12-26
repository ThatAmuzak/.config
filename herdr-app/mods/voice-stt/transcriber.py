import argparse
import json
import os
import sys
import threading
import time
from pathlib import Path

from moonshine_voice import string_to_model_arch
from moonshine_voice.mic_transcriber import MicTranscriber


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
    tmp = path.with_suffix(".tmp")
    data = json.dumps(payload, ensure_ascii=False)
    tmp.write_text(data, encoding="utf-8")
    for _ in range(5):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.01)
    try:
        path.write_text(data, encoding="utf-8")
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def main() -> int:
    parser = argparse.ArgumentParser(description="Moonshine live mic transcriber for Herdr voice-stt mod")
    parser.add_argument("--session", required=True)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--arch", default="medium-streaming")
    parser.add_argument("--language", default="en")
    parser.add_argument("--update-interval", type=float, default=0.25)
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    state_path = data_dir / "state.json"
    stop_path = data_dir / f"stop-{args.session}"

    lock = threading.Lock()
    lines: list[str] = []
    interim = ""
    status = "loading"
    error_msg: str | None = None

    def build_text() -> str:
        parts = [s for s in lines if s]
        cur = interim.strip()
        if cur and (not parts or parts[-1] != cur):
            parts.append(cur)
        return " ".join(parts).strip()

    def write_state(force_status: str | None = None, err: str | None = None) -> None:
        nonlocal status, error_msg
        if force_status is not None:
            status = force_status
        if err is not None:
            error_msg = err
        payload = {
            "session": args.session,
            "status": status,
            "lines": list(lines),
            "interim": interim,
            "text": build_text(),
            "error": error_msg,
            "ts": time.time(),
        }
        atomic_write_json(state_path, payload)

    write_state("loading")

    model_root = Path(args.model_dir)
    resolved_model = find_model_dir(model_root, args.arch, args.language)
    if resolved_model is None:
        write_state(
            "error",
            f"Model not found in {model_root}. Run ~/.config/herdr-app/mods/voice-stt/download-model.ps1 first.",
        )
        return 1

    arch = string_to_model_arch(args.arch)
    mic: MicTranscriber | None = None

    def on_text(text: str) -> None:
        nonlocal interim
        with lock:
            cleaned = (text or "").strip()
            if cleaned == interim:
                return
            interim = cleaned
            write_state()

    def on_line(line) -> None:
        nonlocal interim
        with lock:
            cleaned = (getattr(line, "text", "") or "").strip()
            if cleaned:
                if not lines or lines[-1] != cleaned:
                    lines.append(cleaned)
            interim = ""
            write_state()

    def on_error(exc: BaseException) -> None:
        with lock:
            write_state("error", str(exc))

    try:
        mic = (
            MicTranscriber()
            .models_from(resolved_model)
            .model_arch(arch)
            .language(args.language)
            .update_interval(args.update_interval)
            .on_text(on_text)
            .on_line(on_line)
            .on_error(on_error)
        )
        mic.load()

        # Check if cancelled before load finished.
        if stop_path.exists():
            action = stop_path.read_text(encoding="utf-8", errors="ignore").strip().lower()
            try:
                stop_path.unlink()
            except OSError:
                pass
            if action == "cancel":
                return 0
            with lock:
                write_state("done")
            return 0

        mic.start()
        with lock:
            write_state("listening")

        action = "finish"
        deadline = time.monotonic() + 580.0
        while time.monotonic() < deadline:
            if stop_path.exists():
                action = stop_path.read_text(encoding="utf-8", errors="ignore").strip().lower() or "finish"
                try:
                    stop_path.unlink()
                except OSError:
                    pass
                break
            time.sleep(0.035)

        if action == "cancel":
            mic.close()
            return 0

        with lock:
            write_state("finalizing")

        mic.stop()
        with lock:
            if interim.strip():
                if not lines or lines[-1] != interim.strip():
                    lines.append(interim.strip())
                interim = ""
            write_state("done")
        return 0
    except Exception as exc:
        with lock:
            write_state("error", str(exc))
        return 1
    finally:
        if mic is not None:
            try:
                mic.close()
            except Exception:
                pass
        if stop_path.exists():
            try:
                stop_path.unlink()
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
