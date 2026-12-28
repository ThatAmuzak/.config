import argparse
import collections
import ctypes
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np
import onnx_asr
import onnxruntime as rt
import sounddevice as sd

SAMPLE_RATE = 16000
FRAME_SAMPLES = 512  # 32 ms at 16 kHz (required by Silero VAD v5)
CONTEXT_SAMPLES = FRAME_SAMPLES // 8  # 64 samples

TERMINAL_PUNCT_RE = re.compile(r'[.?!:;…]["\')\]]*$')


def finalize_sentence(text: str) -> str:
    cleaned = re.sub(r"\s+", " ", (text or "").strip())
    if not cleaned:
        return ""
    for idx, ch in enumerate(cleaned):
        if ch.isalpha():
            if ch.islower():
                cleaned = cleaned[:idx] + ch.upper() + cleaned[idx + 1 :]
            break
    if not TERMINAL_PUNCT_RE.search(cleaned):
        cleaned += "."
    return cleaned


def resolve_asr_dir(model_root: Path, model_name: str) -> Path | None:
    slug = re.sub(r"[^a-zA-Z0-9._-]", "-", model_name)
    for candidate in (model_root / slug, model_root):
        if (candidate / "vocab.txt").is_file() and any(candidate.glob("encoder-model*.onnx")):
            return candidate
    if model_root.exists():
        for vocab in model_root.rglob("vocab.txt"):
            parent = vocab.parent
            if any(parent.glob("encoder-model*.onnx")):
                return parent
    return None


def resolve_vad_file(model_root: Path) -> Path | None:
    for candidate in (
        model_root / "silero-vad" / "silero_vad.onnx",
        model_root / "silero_vad.onnx",
    ):
        if candidate.is_file():
            return candidate
    if model_root.exists():
        matches = list(model_root.rglob("silero_vad.onnx"))
        if matches:
            return matches[0]
    return None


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


class StreamingSileroVad:
    """Lightweight stateful Silero VAD v5 runner on 512-sample (32 ms) 16 kHz frames."""

    def __init__(self, model_path: Path):
        opts = rt.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        self._session = rt.InferenceSession(str(model_path), sess_options=opts, providers=["CPUExecutionProvider"])
        self._sr = np.array([SAMPLE_RATE], dtype=np.int64)
        self.reset()

    def reset(self) -> None:
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros((1, CONTEXT_SAMPLES), dtype=np.float32)

    def speech_prob(self, frame: np.ndarray) -> float:
        x = frame.reshape(1, FRAME_SAMPLES).astype(np.float32, copy=False)
        inp = np.concatenate((self._context, x), axis=1)
        output, new_state = self._session.run(
            ["output", "stateN"],
            {"input": inp, "state": self._state, "sr": self._sr},
        )
        self._state = new_state
        self._context = x[:, -CONTEXT_SAMPLES:].copy()
        return float(output.reshape(-1)[0])


class VoiceDaemon:
    def __init__(
        self,
        data_dir: Path,
        model_dir: Path,
        model_name: str,
        quantization: str,
        threads: int,
        update_interval: float,
        silence_commit_sec: float,
        speech_threshold: float,
    ):
        self.data_dir = data_dir
        self.model_dir = model_dir
        self.model_name = model_name
        self.quantization = quantization
        self.threads = max(1, threads)
        self.update_interval = max(0.3, update_interval)
        self.silence_commit_sec = max(0.4, silence_commit_sec)
        self.speech_threshold = speech_threshold

        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.daemon_path = self.data_dir / "daemon.json"
        self.cmd_path = self.data_dir / "cmd.json"
        self.state_path = self.data_dir / "state.json"

        self.asr = None
        self.vad: StreamingSileroVad | None = None
        self.lock = threading.Lock()
        self.transcribe_lock = threading.Lock()

        self.active_session: str | None = None
        self.lines: list[str] = []
        self.interim: str = ""
        self.status: str = "idle"
        self.error: str | None = None
        self.last_cmd_id: str | None = None
        self.model_error: str | None = None

        # Active recording state
        self._stream: sd.InputStream | None = None
        self._audio_queue: queue.Queue[np.ndarray] = queue.Queue()
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None
        self._interim_thread: threading.Thread | None = None

        # Utterance buffer shared between audio worker & interim worker (guarded by self._buf_lock)
        self._buf_lock = threading.Lock()
        self._utterance_chunks: list[np.ndarray] = []
        self._utterance_samples: int = 0
        self._utterance_dirty: bool = False
        self._in_speech: bool = False
        self._pending_commits: queue.Queue[np.ndarray] = queue.Queue()

    def write_daemon_info(self, ready: bool) -> None:
        atomic_write_json(
            self.daemon_path,
            {
                "pid": os.getpid(),
                "ready": ready,
                "arch": f"{self.model_name}-{self.quantization}",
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

    def write_state(
        self,
        force_status: str | None = None,
        err: str | None = None,
        finalize_interim: bool = False,
    ) -> None:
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
            "warm": self.asr is not None,
            "ts": time.time(),
        }
        atomic_write_json(self.state_path, payload)

    def load_model(self) -> bool:
        asr_dir = resolve_asr_dir(self.model_dir, self.model_name)
        if asr_dir is None:
            self.model_error = (
                f"Parakeet model not found in {self.model_dir}. "
                "Run ~/.config/herdr-app/mods/voice-stt/download-model.ps1 first."
            )
            self.write_daemon_info(ready=False)
            return False

        vad_file = resolve_vad_file(self.model_dir)
        if vad_file is None:
            self.model_error = (
                f"Silero VAD not found in {self.model_dir}. "
                "Run ~/.config/herdr-app/mods/voice-stt/download-model.ps1 first."
            )
            self.write_daemon_info(ready=False)
            return False

        try:
            opts = rt.SessionOptions()
            opts.intra_op_num_threads = self.threads
            asr = onnx_asr.load_model(
                self.model_name,
                path=asr_dir,
                quantization=self.quantization or None,
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            # Short warmup so the first real utterance has low latency.
            asr.recognize(np.zeros(SAMPLE_RATE // 2, dtype=np.float32), sample_rate=SAMPLE_RATE)
            vad = StreamingSileroVad(vad_file)
            self.asr = asr
            self.vad = vad
            self.model_error = None
            self.write_daemon_info(ready=True)
            return True
        except Exception as exc:
            self.model_error = str(exc)
            self.write_daemon_info(ready=False)
            return False

    def transcribe(self, audio: np.ndarray) -> str:
        if self.asr is None or audio.size < int(SAMPLE_RATE * 0.25):
            return ""
        with self.transcribe_lock:
            text = self.asr.recognize(audio.astype(np.float32, copy=False), sample_rate=SAMPLE_RATE)
        return (text or "").strip()

    def _stop_capture(self, wait_threads: bool = True) -> None:
        self._stop_event.set()
        if self._stream is not None:
            try:
                self._stream.stop()
            except Exception:
                pass
            try:
                self._stream.close()
            except Exception:
                pass
            self._stream = None
        if wait_threads:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                self._worker_thread.join(timeout=2.0)
            if self._interim_thread is not None and self._interim_thread.is_alive():
                self._interim_thread.join(timeout=4.0)
        self._worker_thread = None
        self._interim_thread = None

    def _audio_callback(self, indata, _frames, _time_info, _status) -> None:
        if self._stop_event.is_set():
            return
        mono = indata[:, 0].copy() if indata.ndim > 1 else indata.copy()
        self._audio_queue.put(mono)

    def _run_audio_worker(self, session: str) -> None:
        if self.vad is None:
            return
        self.vad.reset()

        pre_roll_frames = 12  # ~384 ms pre-roll so initial syllables are never clipped
        silence_frames_to_commit = max(12, int(round(self.silence_commit_sec * SAMPLE_RATE / FRAME_SAMPLES)))
        max_utterance_samples = int(SAMPLE_RATE * 20.0)
        start_trigger_frames = 2  # ~64 ms above threshold

        pre_roll: collections.deque[np.ndarray] = collections.deque(maxlen=pre_roll_frames)
        speech_streak = 0
        silence_streak = 0
        in_speech = False
        pending = np.empty(0, dtype=np.float32)

        def commit_current() -> None:
            nonlocal in_speech, silence_streak, speech_streak
            with self._buf_lock:
                if self._utterance_chunks:
                    audio = np.concatenate(self._utterance_chunks)
                    self._utterance_chunks = []
                    self._utterance_samples = 0
                    self._utterance_dirty = False
                    self._in_speech = False
                else:
                    audio = None
            in_speech = False
            silence_streak = 0
            speech_streak = 0
            pre_roll.clear()
            if audio is not None and audio.size >= int(SAMPLE_RATE * 0.3):
                self._pending_commits.put(audio)

        def process_frame(frame: np.ndarray) -> None:
            nonlocal in_speech, speech_streak, silence_streak
            prob = self.vad.speech_prob(frame)
            is_speech = prob >= self.speech_threshold

            if not in_speech:
                pre_roll.append(frame)
                if is_speech:
                    speech_streak += 1
                    if speech_streak >= start_trigger_frames:
                        in_speech = True
                        silence_streak = 0
                        with self._buf_lock:
                            self._utterance_chunks = list(pre_roll)
                            self._utterance_samples = sum(c.size for c in self._utterance_chunks)
                            self._utterance_dirty = True
                            self._in_speech = True
                        pre_roll.clear()
                else:
                    speech_streak = 0
            else:
                with self._buf_lock:
                    self._utterance_chunks.append(frame)
                    self._utterance_samples += frame.size
                    self._utterance_dirty = True
                    total_samples = self._utterance_samples

                if is_speech:
                    silence_streak = 0
                else:
                    silence_streak += 1

                if silence_streak >= silence_frames_to_commit or total_samples >= max_utterance_samples:
                    commit_current()

        while not self._stop_event.is_set() or not self._audio_queue.empty():
            with self.lock:
                if self.active_session != session:
                    return
            try:
                chunk = self._audio_queue.get(timeout=0.04)
            except queue.Empty:
                continue

            if pending.size > 0:
                data = np.concatenate((pending, chunk))
            else:
                data = chunk

            offset = 0
            n = data.size
            while offset + FRAME_SAMPLES <= n:
                process_frame(data[offset : offset + FRAME_SAMPLES])
                offset += FRAME_SAMPLES
            pending = data[offset:].copy() if offset < n else np.empty(0, dtype=np.float32)

    def _run_interim_worker(self, session: str) -> None:
        last_interim_ts = 0.0
        min_interim_samples = int(SAMPLE_RATE * 0.5)

        while not self._stop_event.is_set() or not self._pending_commits.empty():
            with self.lock:
                if self.active_session != session:
                    return

            # Prioritize finalizing completed utterances so they appear immediately.
            try:
                commit_audio = self._pending_commits.get_nowait()
                try:
                    raw = self.transcribe(commit_audio)
                    cleaned = finalize_sentence(raw)
                except Exception as exc:
                    with self.lock:
                        if self.active_session == session:
                            self.write_state("error", str(exc))
                    return
                with self.lock:
                    if self.active_session == session:
                        if cleaned and (not self.lines or self.lines[-1] != cleaned):
                            self.lines.append(cleaned)
                        self.interim = ""
                        self.write_state()
                continue
            except queue.Empty:
                pass

            if self._stop_event.is_set():
                break

            now = time.monotonic()
            if now - last_interim_ts < self.update_interval:
                time.sleep(0.03)
                continue

            snapshot: np.ndarray | None = None
            with self._buf_lock:
                if self._in_speech and self._utterance_dirty and self._utterance_samples >= min_interim_samples:
                    snapshot = np.concatenate(self._utterance_chunks)
                    self._utterance_dirty = False

            if snapshot is None:
                time.sleep(0.03)
                continue

            last_interim_ts = time.monotonic()
            try:
                cleaned = self.transcribe(snapshot)
            except Exception as exc:
                with self.lock:
                    if self.active_session == session:
                        self.write_state("error", str(exc))
                return

            with self.lock:
                if self.active_session != session or self._stop_event.is_set():
                    continue
                # Only update interim if this utterance hasn't already been committed.
                with self._buf_lock:
                    still_active = self._in_speech
                if still_active and cleaned != self.interim:
                    self.interim = cleaned
                    self.write_state()

    def _clear_buffers(self) -> None:
        while not self._audio_queue.empty():
            try:
                self._audio_queue.get_nowait()
            except queue.Empty:
                break
        while not self._pending_commits.empty():
            try:
                self._pending_commits.get_nowait()
            except queue.Empty:
                break
        with self._buf_lock:
            self._utterance_chunks = []
            self._utterance_samples = 0
            self._utterance_dirty = False
            self._in_speech = False

    def handle_start(self, session: str) -> None:
        self._stop_capture(wait_threads=True)
        self._clear_buffers()

        with self.lock:
            self.active_session = session
            self.lines = []
            self.interim = ""
            self.error = None
            if self.asr is None:
                self.write_state("loading")

        if self.asr is None:
            if not self.load_model():
                with self.lock:
                    self.write_state("error", self.model_error or "Failed to load model")
                return

        self._stop_event.clear()
        try:
            stream = sd.InputStream(
                samplerate=SAMPLE_RATE,
                channels=1,
                dtype="float32",
                blocksize=FRAME_SAMPLES,
                callback=self._audio_callback,
            )
            stream.start()
            self._stream = stream

            self._worker_thread = threading.Thread(
                target=self._run_audio_worker,
                args=(session,),
                daemon=True,
            )
            self._interim_thread = threading.Thread(
                target=self._run_interim_worker,
                args=(session,),
                daemon=True,
            )
            self._worker_thread.start()
            self._interim_thread.start()

            with self.lock:
                self.write_state("listening")
        except Exception as exc:
            self._stop_capture(wait_threads=True)
            with self.lock:
                self.write_state("error", str(exc))

    def handle_finish(self, session: str) -> None:
        if self.active_session != session:
            return
        with self.lock:
            self.write_state("finalizing")

        self._stop_capture(wait_threads=True)

        # Drain any pending VAD commits that landed right as the mic stopped.
        while True:
            try:
                audio = self._pending_commits.get_nowait()
            except queue.Empty:
                break
            try:
                cleaned = finalize_sentence(self.transcribe(audio))
            except Exception as exc:
                with self.lock:
                    self.write_state("error", str(exc))
                return
            with self.lock:
                if cleaned and (not self.lines or self.lines[-1] != cleaned):
                    self.lines.append(cleaned)

        # Finalize the active in-progress utterance buffer, if any.
        with self._buf_lock:
            tail = np.concatenate(self._utterance_chunks) if self._utterance_chunks else None
            self._utterance_chunks = []
            self._utterance_samples = 0
            self._utterance_dirty = False
            self._in_speech = False

        if tail is not None and tail.size >= int(SAMPLE_RATE * 0.25):
            try:
                cleaned = finalize_sentence(self.transcribe(tail))
            except Exception as exc:
                with self.lock:
                    self.write_state("error", str(exc))
                return
            with self.lock:
                if cleaned and (not self.lines or self.lines[-1] != cleaned):
                    self.lines.append(cleaned)
                self.interim = ""
        else:
            with self.lock:
                if self.interim.strip():
                    cleaned = finalize_sentence(self.interim)
                    if cleaned and (not self.lines or self.lines[-1] != cleaned):
                        self.lines.append(cleaned)
                    self.interim = ""

        with self.lock:
            self.write_state("done", finalize_interim=True)

    def handle_cancel(self, session: str) -> None:
        if self.active_session != session:
            return
        self._stop_capture(wait_threads=True)
        self._clear_buffers()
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
                    self.write_daemon_info(ready=self.asr is not None)
                    last_hb = now

                if now - last_herdr_check >= 8.0:
                    last_herdr_check = now
                    if self._stream is None and not is_herdr_running():
                        break

                time.sleep(0.025)
        finally:
            self._stop_capture(wait_threads=True)
            try:
                if self.daemon_path.exists():
                    self.daemon_path.unlink()
            except OSError:
                pass
        return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Persistent warm Parakeet STT daemon for Herdr")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--model", default="nemo-parakeet-tdt-0.6b-v2")
    parser.add_argument("--quantization", default="int8")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--update-interval", type=float, default=0.65)
    parser.add_argument("--silence-commit", type=float, default=0.8)
    parser.add_argument("--speech-threshold", type=float, default=0.5)
    args = parser.parse_args()

    daemon = VoiceDaemon(
        data_dir=Path(args.data_dir),
        model_dir=Path(args.model_dir),
        model_name=args.model,
        quantization=args.quantization,
        threads=args.threads,
        update_interval=args.update_interval,
        silence_commit_sec=args.silence_commit,
        speech_threshold=args.speech_threshold,
    )
    return daemon.run()


if __name__ == "__main__":
    sys.exit(main())
