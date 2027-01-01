"""Stdlib-only concurrent NDJSON stdio RPC client for Model Scheduler's Node.js bridge."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple

_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
_NON_RETRYABLE_METHODS = frozenset(
    {
        "tool.run_detail_plan",
        "tool.run_code_implement",
        "tool.open_scheduler_console",
        "command.ms",
        "shutdown",
        "profile.dispose",
    }
)


def _canonical_data_dir_key(data_dir: str = "") -> str:
    raw = str(data_dir or "").strip()
    if not raw:
        hermes_home = os.environ.get("HERMES_HOME", "").strip()
        if not hermes_home:
            hermes_home = str(Path.home() / ".hermes")
        raw = str(Path(hermes_home) / "plugin-data" / "model-scheduler")
    norm = os.path.normcase(os.path.abspath(os.path.expanduser(raw)))
    drive, tail = os.path.splitdrive(norm)
    if tail not in ("", "/", "\\"):
        norm = norm.rstrip("/\\")
    return norm


def _quote_cmd_arg(value: str) -> str:
    s = str(value)
    if not s:
        return '""'
    escaped = s.replace("%", "%%").replace('"', '""')
    return f'"{escaped}"'


def _resolve_node_executable() -> Optional[str]:
    override = os.environ.get("MODEL_SCHEDULER_NODE_BIN", "").strip()
    if override and os.path.isfile(override) and (os.name == "nt" or os.access(override, os.X_OK)):
        return override
    if os.name == "nt":
        found_exe = shutil.which("node.exe")
        if found_exe:
            return found_exe
    found = shutil.which("node")
    if found:
        return found
    candidates = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ]
    if os.name == "nt":
        prog = os.environ.get("ProgramFiles", r"C:\Program Files")
        prog86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
        nvm_sym = os.environ.get("NVM_SYMLINK", "").strip()
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        user_prof = os.environ.get("USERPROFILE", "").strip()
        candidates = [str(Path(prog) / "nodejs" / "node.exe"), str(Path(prog86) / "nodejs" / "node.exe")]
        if nvm_sym:
            candidates.append(str(Path(nvm_sym) / "node.exe"))
        if local_app:
            candidates.append(str(Path(local_app) / "Volta" / "bin" / "node.exe"))
        if user_prof:
            candidates.append(str(Path(user_prof) / "scoop" / "shims" / "node.exe"))
    for path in candidates:
        if os.path.isfile(path) and (os.name == "nt" or os.access(path, os.X_OK)):
            return path
    return None


class NodeBridgeError(RuntimeError):
    """Raised when the local Node.js bridge cannot fulfill a request."""


class _PendingCall:
    __slots__ = ("event", "response", "error", "retryable")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.response: Optional[Dict[str, Any]] = None
        self.error: Optional[str] = None
        self.retryable: bool = True


class NodeBridgeClient:
    """Lazy, thread-safe, multiplexed NDJSON stdio client for ``dist/bridge.mjs``."""

    def __init__(self, plugin_dir: Path) -> None:
        self._plugin_dir = Path(plugin_dir).resolve()
        self._bridge_script = self._plugin_dir / "dist" / "bridge.mjs"
        self._state_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._proc: Optional[subprocess.Popen[bytes]] = None
        self._pending_by_gen: Dict[int, Dict[str, _PendingCall]] = {}
        self._stopping_gens: set[int] = set()
        self._activation_counts: Dict[str, int] = {}
        self._dir_epochs: Dict[str, int] = {}
        self._gen = 0

    def _spawn_unlocked(self) -> Tuple[subprocess.Popen[bytes], int]:
        if not self._bridge_script.is_file():
            raise NodeBridgeError(f"Model Scheduler bridge script missing: {self._bridge_script}")
        node_bin = _resolve_node_executable()
        if not node_bin:
            raise NodeBridgeError("Node.js (>=20) is required for Model Scheduler but was not found in PATH.")
        env = dict(os.environ)
        env["MODEL_SCHEDULER_PLUGIN_ROOT"] = str(self._plugin_dir)
        kwargs: Dict[str, Any] = {
            "stdin": subprocess.PIPE,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.DEVNULL,
            "env": env,
            "cwd": str(self._plugin_dir),
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if os.name == "nt" and node_bin.lower().endswith((".cmd", ".bat")):
            comspec = os.environ.get("ComSpec", "cmd.exe")
            inner = f"{_quote_cmd_arg(node_bin)} {_quote_cmd_arg(str(self._bridge_script))}"
            cmd_line = f'{comspec} /d /s /v:off /c "{inner}"'
            proc = subprocess.Popen(cmd_line, **kwargs)
        else:
            proc = subprocess.Popen([node_bin, str(self._bridge_script)], **kwargs)
        self._gen += 1
        gen = self._gen
        self._pending_by_gen[gen] = {}
        reader = threading.Thread(target=self._stdout_loop, args=(proc, gen), daemon=True)
        reader.start()
        return proc, gen

    def _fail_gen_pending(
        self,
        gen: int,
        reason: str,
        *,
        retryable: bool = True,
        proc: Optional[subprocess.Popen[bytes]] = None,
    ) -> None:
        with self._state_lock:
            if proc is not None and self._proc is proc:
                self._proc = None
            stopping = gen in self._stopping_gens
            self._stopping_gens.discard(gen)
            bucket = self._pending_by_gen.pop(gen, {})
            waiters = list(bucket.values())
            eff_retryable = retryable and not stopping
            for waiter in waiters:
                waiter.error = reason
                waiter.retryable = eff_retryable
        for waiter in waiters:
            waiter.event.set()

    def _stdout_loop(self, proc: subprocess.Popen[bytes], gen: int) -> None:
        reason = "Node bridge exited before responding."
        oversized = False
        try:
            stdout = proc.stdout
            if stdout is None:
                return
            while True:
                line = stdout.readline(_MAX_RESPONSE_BYTES + 1)
                if not line:
                    break
                if len(line) > _MAX_RESPONSE_BYTES:
                    # Drain remainder of oversized line safely, mark non-retryable, and terminate worker.
                    while line and not line.endswith(b"\n"):
                        line = stdout.readline(_MAX_RESPONSE_BYTES + 1)
                    oversized = True
                    reason = "Node bridge response exceeded size limit."
                    break
                try:
                    msg = json.loads(line.decode("utf-8", errors="replace"))
                except (ValueError, TypeError):
                    continue
                if not isinstance(msg, dict):
                    continue
                req_id = msg.get("id")
                if not isinstance(req_id, str):
                    continue
                with self._state_lock:
                    bucket = self._pending_by_gen.get(gen)
                    waiter = bucket.pop(req_id, None) if bucket is not None else None
                if waiter is not None:
                    waiter.response = msg
                    waiter.event.set()
        except BaseException as exc:  # pragma: no cover - defensive IO boundary
            reason = str(exc) or reason
        finally:
            self._fail_gen_pending(gen, reason, retryable=not oversized, proc=proc)
            self._terminate_proc(proc)

    def _ensure_proc_and_register(
        self,
        req_id: str,
        waiter: _PendingCall,
        *,
        allow_spawn: bool = True,
        abort_if_locked: Optional[Callable[[], bool]] = None,
    ) -> Tuple[Optional[subprocess.Popen[bytes]], int]:
        old: Optional[subprocess.Popen[bytes]] = None
        with self._state_lock:
            if abort_if_locked is not None and abort_if_locked():
                return None, -1
            proc = self._proc
            gen = self._gen
            if proc is None or proc.poll() is not None:
                if not allow_spawn:
                    return None, 0
                old = proc
                proc, gen = self._spawn_unlocked()
                self._proc = proc
            self._pending_by_gen.setdefault(gen, {})[req_id] = waiter
        if old is not None:
            self._close_streams(old)
        return proc, gen

    @staticmethod
    def _close_streams(proc: Optional[subprocess.Popen[bytes]]) -> None:
        if proc is None:
            return
        for stream in (proc.stdin, proc.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass

    def _terminate_proc(self, proc: Optional[subprocess.Popen[bytes]]) -> None:
        if proc is None:
            return
        try:
            if proc.poll() is None:
                if os.name == "nt":
                    sys_root = os.environ.get("SystemRoot", r"C:\Windows")
                    taskkill = str(Path(sys_root) / "System32" / "taskkill.exe")
                    if os.path.isfile(taskkill):
                        subprocess.run(
                            [taskkill, "/PID", str(proc.pid), "/T", "/F"],
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=4.0,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                            check=False,
                        )
                    if proc.poll() is None:
                        proc.terminate()
                else:
                    proc.terminate()
                try:
                    proc.wait(timeout=4.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=4.0)
        except (OSError, subprocess.SubprocessError):
            pass
        self._close_streams(proc)

    def acquire_activation(self, data_dir: str = "") -> None:
        key = _canonical_data_dir_key(data_dir)
        with self._state_lock:
            self._activation_counts[key] = self._activation_counts.get(key, 0) + 1
            self._dir_epochs[key] = self._dir_epochs.get(key, 0) + 1

    def release_activation(self, data_dir: str = "") -> None:
        key = _canonical_data_dir_key(data_dir)
        with self._state_lock:
            cur = self._activation_counts.get(key, 0)
            if cur <= 1:
                self._activation_counts.pop(key, None)
                dir_reached_zero = True
            else:
                self._activation_counts[key] = cur - 1
                dir_reached_zero = False
            epoch_snapshot = self._dir_epochs.get(key, 0)
            total_remaining = sum(self._activation_counts.values())
            has_proc = self._proc is not None and self._proc.poll() is None
        if total_remaining == 0:
            self.shutdown(only_if_idle=True)
        elif dir_reached_zero and key and has_proc:
            try:
                self.call(
                    "profile.dispose",
                    {"dataDir": key},
                    timeout=3.0,
                    allow_spawn=False,
                    abort_if_locked=lambda: (
                        self._activation_counts.get(key, 0) > 0
                        or self._dir_epochs.get(key, 0) != epoch_snapshot
                    ),
                )
            except NodeBridgeError:
                pass

    def call(
        self,
        method: str,
        params: Optional[Dict[str, Any]] = None,
        *,
        timeout: float = 120.0,
        allow_spawn: bool = True,
        abort_if_locked: Optional[Callable[[], bool]] = None,
    ) -> Dict[str, Any]:
        req_params = params if isinstance(params, dict) else {}
        retryable = method not in _NON_RETRYABLE_METHODS
        wait_timeout = max(0.5, float(timeout))
        max_attempts = 2 if retryable else 1
        last_error: Optional[str] = None

        for attempt in range(max_attempts):
            req_id = uuid.uuid4().hex
            try:
                payload = (
                    json.dumps(
                        {"id": req_id, "method": method, "params": req_params},
                        ensure_ascii=True,
                        allow_nan=False,
                    )
                    + "\n"
                ).encode("utf-8")
            except (TypeError, ValueError) as exc:
                raise NodeBridgeError(f"Failed to serialize bridge request: {exc}") from exc

            waiter = _PendingCall()
            proc, gen = self._ensure_proc_and_register(
                req_id,
                waiter,
                allow_spawn=allow_spawn,
                abort_if_locked=abort_if_locked,
            )
            if gen == -1:
                return {}
            if proc is None:
                raise NodeBridgeError("Node bridge is not running.")

            write_failed = False
            try:
                stdin = proc.stdin
                if stdin is None:
                    raise OSError("Node bridge stdin is closed.")
                with self._write_lock:
                    stdin.write(payload)
                    stdin.flush()
            except (OSError, BrokenPipeError, ValueError) as exc:
                write_failed = True
                last_error = str(exc) or "Failed to write to Node bridge."
                self._fail_gen_pending(gen, last_error, retryable=True, proc=proc)
                self._terminate_proc(proc)
                if retryable and waiter.retryable and attempt + 1 < max_attempts:
                    continue
                raise NodeBridgeError(last_error) from exc

            if not write_failed:
                finished = waiter.event.wait(timeout=wait_timeout)
                if not finished:
                    with self._state_lock:
                        bucket = self._pending_by_gen.get(gen)
                        if bucket is not None:
                            bucket.pop(req_id, None)
                    # Do NOT kill the shared Node worker on a single call timeout.
                    raise NodeBridgeError(f"Model Scheduler bridge timed out after {wait_timeout:.0f}s.")
                if waiter.error is not None:
                    last_error = waiter.error
                    if retryable and waiter.retryable and attempt + 1 < max_attempts:
                        continue
                    raise NodeBridgeError(waiter.error)
                resp = waiter.response
                if not isinstance(resp, dict):
                    raise NodeBridgeError("Node bridge returned invalid response.")
                if not resp.get("ok"):
                    raise NodeBridgeError(str(resp.get("error") or "Unknown bridge error."))
                val = resp.get("result")
                return val if isinstance(val, dict) else {"value": val}

        raise NodeBridgeError(last_error or "Node bridge call failed.")

    def shutdown(self, *, only_if_idle: bool = False) -> None:
        with self._state_lock:
            if only_if_idle and sum(self._activation_counts.values()) > 0:
                return
            proc = self._proc
            gen = self._gen
            self._proc = None
            if proc is not None:
                self._stopping_gens.add(gen)
        if proc is None:
            return
        if proc.poll() is None:
            req_id = uuid.uuid4().hex
            waiter = _PendingCall()
            registered = False
            with self._state_lock:
                bucket = self._pending_by_gen.get(gen)
                if bucket is not None:
                    bucket[req_id] = waiter
                    registered = True
            if registered:
                try:
                    stdin = proc.stdin
                    if stdin is not None:
                        payload = (
                            json.dumps({"id": req_id, "method": "shutdown", "params": {}}, ensure_ascii=True) + "\n"
                        ).encode("utf-8")
                        with self._write_lock:
                            stdin.write(payload)
                            stdin.flush()
                        waiter.event.wait(timeout=4.0)
                except (OSError, BrokenPipeError, ValueError):
                    pass
            try:
                proc.wait(timeout=4.5)
            except subprocess.TimeoutExpired:
                pass
        self._fail_gen_pending(gen, "Model Scheduler bridge stopped.", retryable=False, proc=proc)
        self._terminate_proc(proc)

    def close(self) -> None:
        self.shutdown()
