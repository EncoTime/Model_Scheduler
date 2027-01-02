"""Hermes Agent SDK shell for Model Scheduler.

Only imports Python stdlib, relative ``._bridge``, and public ``hermes_sdk`` symbols.
"""

from __future__ import annotations

import os
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from hermes_sdk import CommandContext, HookContext, Plugin, SetupContext, ToolCall, ToolError, tool, turn
from hermes_sdk.hooks import AddContext, ToolBlock, ToolFinished, ToolProposed, TurnInput

from ._bridge import NodeBridgeClient, NodeBridgeError

_PLUGIN_DIR = Path(__file__).resolve().parent
_bridge = NodeBridgeClient(_PLUGIN_DIR)

_INTERACTIVE_SURFACES = frozenset({"cli", "tui", "gui", "local", "terminal", "desktop"})
_NON_INTERACTIVE_SOURCES = frozenset({"oneshot", "tool", "acp", "cron", "gateway", "headless", "webhook"})
_WRITE_TOOL_NAMES = frozenset({"write_file", "patch"})
_UNLOCK_TOOL_NAMES = frozenset({"run_code_implement", "poll_scheduler_run"})
_FORWARDED_WRITE_KEYS = ("path", "file_path", "filePath", "Path", "target_file", "TargetFile")
_MAX_PATCH_BYTES = 1024 * 1024

plugin = Plugin()
plugin.skill("model-scheduler", "skills/model-scheduler/SKILL.md")


def _is_guarded() -> bool:
    if os.environ.get("MODEL_SCHEDULER_DISABLE_HOOKS") == "1":
        return True
    try:
        return int(os.environ.get("MODEL_SCHEDULER_DEPTH", "0") or "0") >= 1
    except ValueError:
        return False


def _resolve_data_dir(ctx: Any) -> str:
    try:
        services = getattr(ctx, "services", None)
        if services is not None:
            raw = getattr(services, "data_dir", None)
            return str(raw) if raw is not None else ""
    except (RuntimeError, AttributeError):
        return ""
    return ""


def _resolve_cwd(ctx: Any) -> str:
    try:
        session = getattr(ctx, "session", None)
        if session is not None:
            cwd = getattr(session, "cwd", "")
            return str(cwd) if cwd else ""
    except (RuntimeError, AttributeError):
        pass
    return ""


def _resolve_surface(ctx: Any) -> str:
    try:
        session = getattr(ctx, "session", None)
        if session is not None:
            surf = getattr(session, "surface", "")
            return str(surf) if surf else ""
    except (RuntimeError, AttributeError):
        pass
    return ""


def _resolve_session_id(ctx: Any, event: Any = None) -> str:
    if event is not None:
        ev_sid = getattr(event, "session_id", None)
        if isinstance(ev_sid, str) and ev_sid.strip():
            return ev_sid.strip()
    try:
        ctx_sid = getattr(ctx, "session_id", None)
        if isinstance(ctx_sid, str) and ctx_sid.strip():
            return ctx_sid.strip()
    except (RuntimeError, AttributeError):
        pass
    try:
        session = getattr(ctx, "session", None)
        if session is not None:
            s_sid = getattr(session, "session_id", None)
            if isinstance(s_sid, str) and s_sid.strip():
                return s_sid.strip()
    except (RuntimeError, AttributeError):
        pass
    try:
        conv_id = getattr(ctx, "conversation_id", None)
        if isinstance(conv_id, str) and conv_id.strip():
            return conv_id.strip()
    except (RuntimeError, AttributeError):
        pass
    return ""


def _is_internal_or_child_session(ctx: Any) -> bool:
    try:
        session = getattr(ctx, "session", None)
        if session is None:
            return False
        if getattr(session, "fork_origin", ""):
            return True
        checker = getattr(session, "in_delegated_child", None)
        if callable(checker) and bool(checker()):
            return True
    except (RuntimeError, AttributeError):
        return False
    return False


def _resolve_platform(ctx: Any) -> str:
    try:
        return str(getattr(ctx, "platform", "") or "").strip()
    except (RuntimeError, AttributeError):
        return ""


def _is_interrupted(ctx: Any) -> bool:
    try:
        return bool(getattr(ctx, "interrupted", False))
    except (RuntimeError, AttributeError):
        return False


def _is_interactive_surface(ctx: Any) -> bool:
    try:
        session = getattr(ctx, "session", None)
        if session is None:
            return False
        if getattr(session, "cron", None):
            return False
        if getattr(session, "origin", None) is not None:
            return False
        if getattr(session, "fork_origin", ""):
            return False
        checker = getattr(session, "in_delegated_child", None)
        if callable(checker) and bool(checker()):
            return False
        surf = str(getattr(session, "surface", "") or "").strip().lower()
        src = str(getattr(session, "source", "") or "").strip().lower()
        sess_plat = str(getattr(session, "platform", "") or "").strip().lower()
        ctx_plat = str(getattr(ctx, "platform", "") or "").strip().lower()
    except (RuntimeError, AttributeError):
        return False
    plat = sess_plat or ctx_plat
    if plat and plat not in _INTERACTIVE_SURFACES:
        return False
    if src in _NON_INTERACTIVE_SOURCES:
        return False
    return (surf in _INTERACTIVE_SURFACES) or (not surf and src in _INTERACTIVE_SURFACES)


def _safe_tool_error(message: Any) -> ToolError:
    text = str(message or "").strip()
    return ToolError(text or "Model Scheduler tool failed.")


def _tool_response(res: Dict[str, Any]) -> Any:
    text = str(res.get("text") or "")
    if res.get("isError"):
        return _safe_tool_error(text)
    return text


def _filter_write_args(raw_args: Any) -> Dict[str, Any]:
    if not isinstance(raw_args, dict):
        return {}
    out: Dict[str, Any] = {}
    for key in _FORWARDED_WRITE_KEYS:
        val = raw_args.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val
    patch = raw_args.get("patch")
    if isinstance(patch, str) and patch:
        if len(patch.encode("utf-8", "ignore")) > _MAX_PATCH_BYTES:
            out["patchOversized"] = True
        else:
            out["patch"] = patch
    return out


@plugin.setup
def _setup(ctx: SetupContext) -> None:
    data_dir = _resolve_data_dir(ctx)
    _bridge.acquire_activation(data_dir)
    release_lock = threading.Lock()
    released = False

    def _cleanup() -> None:
        nonlocal released
        with release_lock:
            if released:
                return
            released = True
        _bridge.release_activation(data_dir)

    ctx.on_cleanup(_cleanup)


@plugin.tool(summary="Open the authenticated local Model Scheduler visual console.")
def open_scheduler_console(ctx: ToolCall, openBrowser: bool = False) -> Any:
    """Open the local 9-tab, 6-language Model Scheduler visual console and return its one-time URL."""
    try:
        res = _bridge.call(
            "tool.open_scheduler_console",
            {
                "dataDir": _resolve_data_dir(ctx),
                "interactive": _is_interactive_surface(ctx),
                "surface": _resolve_surface(ctx),
                "platform": _resolve_platform(ctx),
                "args": {"openBrowser": bool(openBrowser)},
            },
            timeout=30.0,
        )
        return _tool_response(res)
    except NodeBridgeError as exc:
        return _safe_tool_error(exc)


@plugin.tool(summary="Inspect Model Scheduler routing queues, quotas, and scenario presets.")
def get_routing_summary(ctx: ToolCall, presetId: Optional[str] = None) -> Any:
    """Inspect active planning/implementation queues, quotas, scenario preset index, or expand one preset."""
    args: Dict[str, Any] = {}
    if presetId:
        args["presetId"] = presetId
    try:
        res = _bridge.call(
            "tool.get_routing_summary",
            {"dataDir": _resolve_data_dir(ctx), "args": args},
            timeout=60.0,
        )
        return _tool_response(res)
    except NodeBridgeError as exc:
        return _safe_tool_error(exc)


@plugin.tool(summary="Run Stage 2 read-only detail planning.")
def run_detail_plan(
    ctx: ToolCall,
    task: str,
    contextSummary: Optional[str] = None,
    workspacePath: Optional[str] = None,
    preferredProvider: Optional[str] = None,
    presetId: Optional[str] = None,
    batchId: Optional[str] = None,
    scopedFiles: Optional[List[str]] = None,
    sessionTitle: Optional[str] = None,
    detach: bool = False,
) -> Any:
    """Run Stage 2 read-only detail planning using the Model Scheduler planning queue."""
    if _is_interrupted(ctx):
        return _safe_tool_error("Model Scheduler run interrupted before start.")
    args: Dict[str, Any] = {"task": task, "detach": bool(detach)}
    if contextSummary is not None:
        args["contextSummary"] = contextSummary
    if workspacePath is not None:
        args["workspacePath"] = workspacePath
    if preferredProvider is not None:
        args["preferredProvider"] = preferredProvider
    if presetId is not None:
        args["presetId"] = presetId
    if batchId is not None:
        args["batchId"] = batchId
    if scopedFiles is not None:
        args["scopedFiles"] = list(scopedFiles)
    if sessionTitle is not None:
        args["sessionTitle"] = sessionTitle
    try:
        res = _bridge.call(
            "tool.run_detail_plan",
            {
                "dataDir": _resolve_data_dir(ctx),
                "sessionId": _resolve_session_id(ctx),
                "cwd": _resolve_cwd(ctx),
                "args": args,
            },
            timeout=960.0,
        )
        return _tool_response(res)
    except NodeBridgeError as exc:
        return _safe_tool_error(exc)


@plugin.tool(summary="Run Stage 3 workspace code implementation.")
def run_code_implement(
    ctx: ToolCall,
    task: str,
    spec: str,
    workspacePath: Optional[str] = None,
    targetFiles: Optional[List[str]] = None,
    preferredProvider: Optional[str] = None,
    presetId: Optional[str] = None,
    sessionTitle: Optional[str] = None,
    detach: bool = False,
) -> Any:
    """Run Stage 3 workspace code implementation using the Model Scheduler implementation queue."""
    if _is_interrupted(ctx):
        return _safe_tool_error("Model Scheduler run interrupted before start.")
    args: Dict[str, Any] = {"task": task, "spec": spec, "detach": bool(detach)}
    if workspacePath is not None:
        args["workspacePath"] = workspacePath
    if targetFiles is not None:
        args["targetFiles"] = list(targetFiles)
    if preferredProvider is not None:
        args["preferredProvider"] = preferredProvider
    if presetId is not None:
        args["presetId"] = presetId
    if sessionTitle is not None:
        args["sessionTitle"] = sessionTitle
    try:
        res = _bridge.call(
            "tool.run_code_implement",
            {
                "dataDir": _resolve_data_dir(ctx),
                "sessionId": _resolve_session_id(ctx),
                "cwd": _resolve_cwd(ctx),
                "args": args,
            },
            timeout=1860.0,
        )
        return _tool_response(res)
    except NodeBridgeError as exc:
        return _safe_tool_error(exc)


@plugin.tool(summary="Poll an asynchronous Model Scheduler run by runId or wait-for-any across runIds.")
def poll_scheduler_run(
    ctx: ToolCall,
    runId: Optional[str] = None,
    runIds: Optional[List[str]] = None,
    waitSec: Optional[float] = None,
) -> Any:
    """Poll one asynchronous Model Scheduler run or wait-for-any across parallel runs."""
    args: Dict[str, Any] = {}
    if runId is not None:
        args["runId"] = runId
    if runIds is not None:
        args["runIds"] = runIds
    if waitSec is not None:
        args["waitSec"] = waitSec
    try:
        res = _bridge.call(
            "tool.poll_scheduler_run",
            {"dataDir": _resolve_data_dir(ctx), "args": args},
            timeout=600.0,
        )
        return _tool_response(res)
    except NodeBridgeError as exc:
        return _safe_tool_error(exc)


def _handle_ms_command(ctx: CommandContext, raw_args: str) -> str:
    try:
        res = _bridge.call(
            "command.ms",
            {
                "dataDir": _resolve_data_dir(ctx),
                "rawArgs": raw_args or "",
                "interactive": _is_interactive_surface(ctx),
                "surface": _resolve_surface(ctx),
                "platform": _resolve_platform(ctx),
            },
            timeout=30.0,
        )
        return str(res.get("text") or "")
    except NodeBridgeError as exc:
        return f"Model Scheduler error: {exc}"


@plugin.command(
    "ms",
    "Open Model Scheduler console, view routing summary, or switch trigger mode.",
    args_hint="[console | status | mode keywords | mode global]",
)
def _cmd_ms(ctx: CommandContext, raw_args: str) -> str:
    return _handle_ms_command(ctx, raw_args)


@plugin.command(
    "model-scheduler",
    "Alias for /ms.",
    args_hint="[console | status | mode keywords | mode global]",
)
def _cmd_model_scheduler(ctx: CommandContext, raw_args: str) -> str:
    return _handle_ms_command(ctx, raw_args)


@plugin.on(turn.before_start)
def _on_turn_before_start(ctx: HookContext, event: TurnInput) -> Optional[AddContext]:
    if _is_guarded() or _is_internal_or_child_session(ctx):
        return None
    try:
        res = _bridge.call(
            "hook.turn_before_start",
            {
                "dataDir": _resolve_data_dir(ctx),
                "sessionId": _resolve_session_id(ctx, event),
                "userMessage": event.user_message,
            },
            timeout=10.0,
        )
        text = res.get("context")
        if isinstance(text, str) and text.strip():
            return AddContext(text)
    except NodeBridgeError:
        return None
    return None


@plugin.on(tool.before_call)
def _on_tool_before_call(ctx: HookContext, event: ToolProposed) -> Optional[ToolBlock]:
    if _is_guarded() or _is_internal_or_child_session(ctx):
        return None
    tool_name = str(event.tool_name or "").strip().lower()
    if tool_name not in _WRITE_TOOL_NAMES:
        return None
    try:
        res = _bridge.call(
            "hook.tool_before_call",
            {
                "dataDir": _resolve_data_dir(ctx),
                "sessionId": _resolve_session_id(ctx, event),
                "toolName": tool_name,
                "cwd": _resolve_cwd(ctx),
                "args": _filter_write_args(event.args),
            },
            timeout=10.0,
        )
        block_msg = res.get("block")
        if isinstance(block_msg, str) and block_msg.strip():
            return ToolBlock(block_msg)
    except NodeBridgeError:
        return None
    return None


@plugin.on(tool.finished)
def _on_tool_finished(ctx: HookContext, event: ToolFinished) -> None:
    if _is_guarded():
        return None
    tool_name = str(event.tool_name or "").strip().lower()
    if tool_name not in _UNLOCK_TOOL_NAMES:
        return None
    try:
        _bridge.call(
            "hook.tool_finished",
            {
                "dataDir": _resolve_data_dir(ctx),
                "sessionId": _resolve_session_id(ctx, event),
                "toolName": tool_name,
                "status": event.status,
                "errorType": event.error_type,
                "errorMessage": event.error_message,
                "result": event.result,
            },
            timeout=10.0,
        )
    except NodeBridgeError:
        return None
    return None
