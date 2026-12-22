#!/usr/bin/env python3
"""Run a bounded agy task with observable, private stream diagnostics."""

import argparse
import json
import os
from pathlib import Path
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time


def positive_seconds(value):
    try:
        seconds = int(value)
    except (ValueError, TypeError):
        raise argparse.ArgumentTypeError(f"'{value}' is not a valid integer")
    if seconds <= 0:
        raise argparse.ArgumentTypeError("value must be positive")
    return seconds


def write_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def stop_process_group(process):
    """Stop the CLI process group within a bounded wait and report cleanup restrictions."""
    warning = None
    if os.name == "posix":
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(process.pid, sig)
            except ProcessLookupError:
                break
            except PermissionError:
                warning = "process-group cleanup denied; descendant cleanup requires host verification"
                break
            if sig == signal.SIGTERM:
                time.sleep(0.1)
    try:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=1)
    except (PermissionError, subprocess.TimeoutExpired):
        try:
            process.kill()
            process.wait(timeout=1)
        except (PermissionError, subprocess.TimeoutExpired):
            warning = "CLI cleanup incomplete; process cleanup requires host verification"
    return warning

class Progress:
    def __init__(self, output, conversation):
        self.output = output
        self.started = self.last_event = time.monotonic()
        self.last_notice = self.started
        self.conversation = conversation
        self.observed_identity = False
        self.count = 0
        self.last_tool = None
        self.done = set()
        self.result = None
        self.error = None
        self.cli_error_event = False
        self.last_kind = None
        self.idle_warned = False
        self.idle_warning_count = 0

    def reject(self, message):
        self.error = self.error or message

    def identity(self, value):
        if value is None:
            return
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
            self.reject("invalid conversation ID")
        elif self.conversation and self.conversation != value:
            self.reject("conflicting conversation ID")
        else:
            self.conversation = value
            self.observed_identity = True

    def snapshot(self):
        return {
            "conversation_id": self.conversation,
            "event_count": self.count,
            "elapsed_since_last_event": round(time.monotonic() - self.last_event, 3),
            "last_event_kind": self.last_kind,
            "last_tool": self.last_tool,
            "done_tool_count": len(self.done),
            "idle_warning": self.idle_warned,
            "idle_warning_count": self.idle_warning_count,
        }

    def publish(self, heartbeat=False, idle_warning=False):
        data = self.snapshot()
        write_json(self.output / "progress.json", data)
        notice = {**data, "elapsed": round(time.monotonic() - self.started, 1)}
        if not idle_warning:
            notice["idle_warning"] = False
        if heartbeat:
            notice.update(heartbeat=True, state="WAITING")
        if idle_warning:
            notice.update(idle_warning=True)
        print(json.dumps(notice), file=sys.stderr, flush=True)
        self.last_notice = time.monotonic()

    def event(self, raw):
        if not raw.strip():
            return
        self.last_event = time.monotonic()
        self.idle_warned = False
        self.count += 1
        try:
            obj = json.loads(raw)
        except (ValueError, UnicodeError):
            self.reject("invalid event JSON; inspect events.jsonl")
            return
        if not isinstance(obj, dict):
            self.reject("event must be a JSON object")
            return
        self.identity(obj.get("conversation_id"))
        kind = obj.get("event")
        if kind == "init":
            self.last_kind = "init"
        elif kind == "step_update":
            step = obj.get("step_update")
            if not isinstance(step, dict):
                self.reject("invalid step_update event")
                return
            self.identity(step.get("conversation_id"))
            if step.get("step_type") not in ("tool", "agent_response", "user_input", "system_message", "checkpoint", "error_message"):
                self.reject("unknown step type")
                return
            self.last_kind = {"tool": "tool", "system_message": "system", "checkpoint": "checkpoint", "error_message": "error"}.get(
                step.get("step_type"), "model"
            )
            if self.last_kind == "error":
                self.cli_error_event = True
            if self.last_kind == "tool":
                info = step.get("tool_info") or {}
                name = step.get("tool_name") or (info.get("name") if isinstance(info, dict) else None)
                index, state = step.get("step_index"), step.get("state")
                if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", name)
                        or type(index) is not int or index < 0
                        or not isinstance(state, str) or not re.fullmatch(r"[A-Z_]{1,40}", state)):
                    self.reject("invalid tool progress metadata")
                    return
                self.last_tool = {"name": name, "step_index": index, "state": state}
                if state == "DONE":
                    self.done.add(index)
        elif kind == "result":
            result = obj.get("result")
            if not isinstance(result, dict) or self.result is not None:
                self.reject("invalid or duplicate result event")
                return
            status, denied = result.get("status"), result.get("denied_actions")
            if (not isinstance(status, str) or not re.fullmatch(r"[A-Z_]{1,40}", status)
                    or (denied is not None and not isinstance(denied, list))):
                self.reject("invalid result metadata")
                return
            self.identity(result.get("conversation_id"))
            self.result = result
            self.last_kind = "result"
        else:
            self.reject("unknown or missing event type")
            return
        self.publish()


def read_pipe(pipe, chunks, stopped, events):
    def deliver(value):
        while not stopped.is_set():
            try:
                chunks.put(value, timeout=0.05)
                return
            except queue.Full:
                pass
    try:
        while not stopped.is_set():
            chunk = pipe.read1(65536)
            if not chunk or stopped.is_set():
                break
            events.write(chunk)
            events.flush()
            deliver(chunk)
    except (OSError, ValueError):
        deliver(False)
    finally:
        deliver(None)

TASK_TYPE_BUDGETS = {
    "analysis": 900,
    "implementation": 1800,
    "verification": 2700,
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("--workspace", "--prompt-file", "--output-dir"):
        parser.add_argument(name, required=True, type=Path)
    parser.add_argument("--mode", choices=("plan", "accept-edits"), default="plan")
    parser.add_argument("--task-type", choices=("analysis", "implementation", "verification"))
    parser.add_argument("--timeout", type=positive_seconds, default=None)
    parser.add_argument("--idle-warning", type=positive_seconds, default=180)
    parser.add_argument("--effort", choices=("low", "medium", "high", "xhigh", "max"))
    for name in ("--model", "--agent", "--conversation", "--project"):
        parser.add_argument(name)
    args = parser.parse_args()
    if args.project is not None and args.conversation is not None:
        parser.error("--project cannot be combined with --conversation; resumed conversations retain their original project")
    if args.project is not None and not args.project.strip():
        parser.error("project must not be empty")
    if args.conversation is not None and not args.conversation.strip():
        parser.error("conversation must not be empty")
    if os.name != "posix":
        parser.error("this runner requires a POSIX host for process-group cleanup")
    executable = shutil.which("agy")
    if not executable:
        parser.error("agy is not on PATH")
    workspace = args.workspace.resolve()
    if not workspace.is_dir():
        parser.error("workspace must be an existing directory")
    try:
        prompt = args.prompt_file.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        parser.error(f"cannot read prompt file: {exc}")
    if not prompt.strip():
        parser.error("prompt must not be empty")
    output = args.output_dir.resolve()
    try:
        output.mkdir(parents=True, exist_ok=False, mode=0o700)
    except OSError as exc:
        parser.error(f"output directory must be new: {exc}")

    task_type = args.task_type or ("implementation" if args.mode == "accept-edits" else "analysis")
    timeout_seconds = args.timeout if args.timeout is not None else TASK_TYPE_BUDGETS[task_type]

    command = [executable, "--print", prompt, "--output-format", "stream-json",
               "--mode", args.mode, "--sandbox", "--print-timeout", "0"]
    for name in ("model", "agent", "effort", "conversation", "project"):
        if getattr(args, name):
            command.extend([f"--{name}", getattr(args, name)])

    progress = Progress(output, args.conversation)
    state, error, process, reader, cli_exit = "failed", None, None, None, None
    cancelled = False
    cleaned = False
    cleanup_warning = None

    def cancel(signum, frame):
        nonlocal cancelled
        cancelled = True

    handlers = {sig: signal.signal(sig, cancel) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        with (output / "events.jsonl").open("wb") as events, (output / "stderr.log").open("wb") as stderr:
            process = subprocess.Popen(command, cwd=workspace, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=stderr,
                                       start_new_session=(os.name == "posix"))
            chunks = queue.Queue(maxsize=8)
            reader_stopped = threading.Event()
            reader = threading.Thread(target=read_pipe,
                                      args=(process.stdout, chunks, reader_stopped, events), daemon=True)
            reader.start()
            progress.publish()
            buffer, eof, exited_at = b"", False, None
            def should_stop():
                nonlocal state, error
                if cancelled:
                    state, error = "interrupted", "interrupted; inspect progress and changes before resuming"
                elif time.monotonic() - progress.started >= timeout_seconds:
                    state, error = "timed_out", "wall-clock timeout; inspect progress and changes before resuming"
                return state in ("timed_out", "interrupted") or progress.error is not None

            def consume(chunk):
                nonlocal buffer, eof
                if chunk is None:
                    eof = True
                elif chunk is False:
                    progress.reject("error reading CLI stdout")
                else:
                    buffer += chunk
                    if len(buffer) > 16 * 1024 * 1024:
                        progress.reject("event buffer exceeds 16 MiB")
                        return
                    while b"\n" in buffer and not should_stop():
                        raw, buffer = buffer.split(b"\n", 1)
                        progress.event(raw)

            try:
                while True:
                    now = time.monotonic()
                    if should_stop():
                        break
                    if process.poll() is not None:
                        exited_at = exited_at or now
                        if eof:
                            break
                        if now - exited_at >= 0.5:
                            progress.reject("CLI exited without closing stdout; descendants may retain the pipe")
                            break
                    if process.poll() is None and now - progress.last_event >= args.idle_warning and not progress.idle_warned:
                        progress.idle_warned = True
                        progress.idle_warning_count += 1
                        progress.publish(idle_warning=True)
                    elif now - progress.last_notice >= 30:
                        progress.publish(heartbeat=True)
                    try:
                        consume(chunks.get(timeout=0.1))
                    except queue.Empty:
                        continue
            finally:
                reader_stopped.set()
                cleanup_warning = stop_process_group(process)
                cli_exit = process.returncode
                reader.join(timeout=0.5)
                while not should_stop():
                    try:
                        consume(chunks.get_nowait())
                    except queue.Empty:
                        break
                if not reader.is_alive():
                    process.stdout.close()
                else:
                    cleanup_warning = cleanup_warning or "stdout reader remains alive; descendant cleanup requires host verification"
                    progress.reject("CLI stdout reader did not finish")
                cleaned = True
                if buffer.strip():
                    progress.reject("incomplete trailing event; inspect events.jsonl")
    except OSError:
        error = "could not execute or capture agy; inspect diagnostics"
    finally:
        if process is not None and not cleaned:
            cleanup_warning = stop_process_group(process)
            cli_exit = process.returncode
            if reader is not None:
                reader.join(timeout=0.5)
            if reader is None or not reader.is_alive():
                process.stdout.close()

    if cancelled:
        state, error = "interrupted", "interrupted; inspect progress and changes before resuming"
    if args.conversation and not progress.observed_identity:
        progress.reject("resumed conversation identity was not confirmed by CLI events")
    fields = progress.result or {}
    write_json(output / "stdout.json", progress.result)
    response = fields.get("response")
    if isinstance(response, str) and response.strip():
        (output / "response.md").write_text(response, encoding="utf-8")
    if state not in ("timed_out", "interrupted"):
        if error or progress.error or cleanup_warning:
            error = error or progress.error or cleanup_warning
        elif not progress.result:
            error = "missing result event"
        elif fields.get("denied_actions"):
            state, error = "blocked", "tool permission denied; inspect run.json and stderr.log"
        elif progress.cli_error_event:
            error = "CLI reported an error event; inspect final result"
        elif cli_exit == 0 and fields.get("status") == "SUCCESS" and isinstance(response, str) and response.strip():
            state = "success"
        else:
            error = "CLI exit, status or response did not indicate success"
    record = {
        "state": state, "task_type": task_type, "timeout_seconds": timeout_seconds,
        "idle_warning_seconds": args.idle_warning, "idle_warning_count": progress.idle_warning_count,
        "workspace": str(workspace), "mode": args.mode, "exit_code": cli_exit,
        "cli_status": fields.get("status"), "conversation_id": progress.conversation,
        "resumed_conversation_id": args.conversation, "requested_project": args.project,
        "denied_actions": fields.get("denied_actions"),
        "duration_seconds": round(time.monotonic() - progress.started, 3),
        "usage": fields.get("usage"), "error": error, "cleanup_warning": cleanup_warning,
        "progress": progress.snapshot(),
    }
    write_json(output / "progress.json", {**progress.snapshot(), "state": state})
    write_json(output / "run.json", record)
    signal.signal(signal.SIGTERM, handlers[signal.SIGTERM])
    signal.signal(signal.SIGINT, handlers[signal.SIGINT])
    # Detailed denial payloads remain only in the private run.json.
    summary = {key: value for key, value in record.items() if key not in ("denied_actions", "usage")}
    summary.update(output_dir=str(output), denied_action_count=len(fields.get("denied_actions") or []))
    print(json.dumps(summary, ensure_ascii=False), flush=True)
    return {"success": 0, "timed_out": 124, "interrupted": 130}.get(state, 1)


if __name__ == "__main__":
    sys.exit(main())
