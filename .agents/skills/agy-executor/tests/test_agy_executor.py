#!/usr/bin/env python3
"""Unittest regression suite for run_agy.py."""

import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

RUN_AGY_SCRIPT = os.environ.get(
    "RUN_AGY_SCRIPT",
    str(Path(__file__).resolve().parents[1] / "scripts/run_agy.py"),
)


class TestRunAgyStream(unittest.TestCase):
    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp_dir.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.prompt_file = self.root / "prompt.txt"
        self.prompt_file.write_text("Test prompt", encoding="utf-8")
        self.output_dir = self.root / "output"

        # Prepare fake agy directory
        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        self.fake_agy = self.bin_dir / "agy"
        fake_agy_code = (
            "#!/usr/bin/env python3\n"
            "import os, sys\n"
            "code = os.environ.get('FAKE_AGY_CODE')\n"
            "if code:\n"
            "    exec(code)\n"
            "    sys.exit(0)\n"
            "sys.exit(1)\n"
        )
        self.fake_agy.write_text(fake_agy_code, encoding="utf-8")
        self.fake_agy.chmod(0o755)

    def tearDown(self):
        self.tmp_dir.cleanup()

    def _run_script(self, extra_args=None, fake_code=None, timeout=30, env_override=None):
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        if fake_code:
            env["FAKE_AGY_CODE"] = fake_code
        if env_override:
            env.update(env_override)

        cmd = [
            sys.executable,
            RUN_AGY_SCRIPT,
            "--workspace", str(self.workspace),
            "--prompt-file", str(self.prompt_file),
            "--output-dir", str(self.output_dir),
        ]
        if extra_args:
            cmd.extend(extra_args)

        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            env=env,
        )
        return proc

    def test_success_with_non_empty_response(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-success-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-success-1', 'step_index': 1, 'state': 'ACTIVE',\n"
            "    'step_type': 'tool', 'tool_name': 'test_tool',\n"
            "    'tool_info': {'parameters': {'secret_token': 'SUPER_SECRET_123'}}\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-success-1', 'step_index': 1, 'state': 'DONE',\n"
            "    'step_type': 'tool', 'tool_name': 'test_tool',\n"
            "    'text_delta': 'sensitive_delta_content'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-success-1', 'status': 'SUCCESS',\n"
            "    'response': 'Valid non-empty response',\n"
            "    'denied_actions': [], 'usage': {'tokens': 5}\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertEqual(res.returncode, 0, f"Expected 0 exit, got {res.returncode}: stderr={res.stderr}")

        # Terminal stdout must only contain one JSON line
        stdout_lines = [l for l in res.stdout.strip().splitlines() if l.strip()]
        self.assertEqual(len(stdout_lines), 1, "Terminal stdout must be exactly one line")
        summary = json.loads(stdout_lines[0])
        self.assertEqual(summary.get("state"), "success")

        # Terminal stderr must not expose tool params or text_delta
        self.assertNotIn("SUPER_SECRET_123", res.stderr)
        self.assertNotIn("sensitive_delta_content", res.stderr)
        self.assertNotIn("Valid non-empty response", res.stderr)

        # Artifact checks
        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "success")
        self.assertEqual(run_json.get("exit_code"), 0)
        self.assertEqual(run_json.get("conversation_id"), "c-success-1")

        done_tools = run_json.get("done_tool_count")
        if done_tools is None and isinstance(run_json.get("progress"), dict):
            done_tools = run_json["progress"].get("done_tool_count")
        self.assertEqual(done_tools, 1)

        self.assertTrue((self.output_dir / "stdout.json").is_file())
        stdout_json = json.loads((self.output_dir / "stdout.json").read_text(encoding="utf-8"))
        self.assertEqual(stdout_json.get("response"), "Valid non-empty response")

        self.assertTrue((self.output_dir / "response.md").is_file())
        self.assertEqual((self.output_dir / "response.md").read_text(encoding="utf-8"), "Valid non-empty response")

        self.assertTrue((self.output_dir / "events.jsonl").is_file())
        events_lines = [l for l in (self.output_dir / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        self.assertEqual(len(events_lines), 4)

    def test_denied_actions_cannot_succeed(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-denied-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-denied-1', 'status': 'SUCCESS',\n"
            "    'response': 'Finished with denials',\n"
            "    'denied_actions': [{'tool': 'write_file'}], 'usage': {}\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertNotEqual(res.returncode, 0)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "blocked")
        self.assertTrue(bool(run_json.get("denied_actions")))

    def test_missing_result_cannot_succeed(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-no-result'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-no-result', 'step_index': 1, 'state': 'DONE',\n"
            "    'step_type': 'tool', 'tool_name': 'test_tool'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertNotEqual(res.returncode, 0)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "failed")
        self.assertIn("missing", run_json.get("error", "").lower())

    def test_bad_json_cannot_succeed(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-bad-json'}))\n"
            "sys.stdout.flush()\n"
            "print('{malformed json line here')\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-bad-json', 'status': 'SUCCESS',\n"
            "    'response': 'Recovered response',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertNotEqual(res.returncode, 0)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "failed")

        # Raw bad JSON must be retained in events.jsonl
        events_text = (self.output_dir / "events.jsonl").read_text(encoding="utf-8")
        self.assertIn("{malformed json line here", events_text)

    def test_nonzero_exit_cannot_succeed(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-exit-code-err'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-exit-code-err', 'status': 'SUCCESS',\n"
            "    'response': 'Should fail because exit code is 2',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(2)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertNotEqual(res.returncode, 0)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "failed")
        self.assertEqual(run_json.get("exit_code"), 2)

    def test_empty_response_cannot_succeed(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-empty-res'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-empty-res', 'status': 'SUCCESS',\n"
            "    'response': '   \\n  ',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(fake_code=code)
        self.assertNotEqual(res.returncode, 0)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "failed")
        self.assertFalse((self.output_dir / "response.md").exists())

    def test_timeout_preserves_conversation_and_progress(self):
        code = (
            "import json, sys, time\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-timeout-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-timeout-1', 'step_index': 1, 'state': 'ACTIVE',\n"
            "    'step_type': 'tool', 'tool_name': 'slow_worker'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "time.sleep(10)\n"
            "sys.exit(0)\n"
        )
        res = self._run_script(extra_args=["--timeout", "2"], fake_code=code, timeout=10)
        self.assertEqual(res.returncode, 124, f"Expected 124 exit for timeout, got {res.returncode}: stderr={res.stderr}")

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "timed_out")
        self.assertEqual(run_json.get("conversation_id"), "c-timeout-1")

        progress_json = json.loads((self.output_dir / "progress.json").read_text(encoding="utf-8"))
        self.assertEqual(progress_json.get("conversation_id"), "c-timeout-1")

    def _assert_signal_preserves_conversation(self, termination_signal):
        code = (
            "import json, sys, time\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-sigterm-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-sigterm-1', 'step_index': 1, 'state': 'ACTIVE',\n"
            "    'step_type': 'tool', 'tool_name': 'long_task'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "time.sleep(10)\n"
            "sys.exit(0)\n"
        )
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        env["FAKE_AGY_CODE"] = code

        proc = subprocess.Popen(
            [
                sys.executable,
                RUN_AGY_SCRIPT,
                "--workspace", str(self.workspace),
                "--prompt-file", str(self.prompt_file),
                "--output-dir", str(self.output_dir),
                "--timeout", "10",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )

        progress_file = self.output_dir / "progress.json"
        for _ in range(50):
            if progress_file.is_file():
                try:
                    data = json.loads(progress_file.read_text(encoding="utf-8"))
                    if data.get("conversation_id") == "c-sigterm-1":
                        break
                except Exception:
                    pass
            time.sleep(0.1)

        proc.send_signal(termination_signal)
        stdout, stderr = proc.communicate(timeout=5)
        self.assertEqual(proc.returncode, 130, f"Expected 130 exit on SIGTERM, got {proc.returncode}: stderr={stderr}")

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "interrupted")
        self.assertEqual(run_json.get("conversation_id"), "c-sigterm-1")

    def test_sigterm_preserves_conversation_and_progress(self):
        self._assert_signal_preserves_conversation(signal.SIGTERM)

    def test_sigint_preserves_conversation_and_progress(self):
        self._assert_signal_preserves_conversation(signal.SIGINT)

    def test_progress_readable_before_finish_and_no_leak(self):
        flag_file = self.root / "sync.flag"
        code = (
            "import json, sys, time, os\n"
            "flag = os.environ.get('SYNC_FLAG')\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-inspect-progress'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-inspect-progress', 'step_index': 1, 'state': 'ACTIVE',\n"
            "    'step_type': 'tool', 'tool_name': 'sensitive_tool',\n"
            "    'tool_info': {'parameters': {'secret_token': 'SUPER_SECRET_TOKEN_456'}},\n"
            "    'text_delta': 'SECRET_TEXT_DELTA'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "for _ in range(50):\n"
            "    if flag and os.path.exists(flag):\n"
            "        break\n"
            "    time.sleep(0.1)\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-inspect-progress', 'status': 'SUCCESS',\n"
            "    'response': 'Final successful text',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        env = os.environ.copy()
        env["PATH"] = f"{self.bin_dir}:{env.get('PATH', '')}"
        env["FAKE_AGY_CODE"] = code
        env["SYNC_FLAG"] = str(flag_file)

        proc = subprocess.Popen(
            [
                sys.executable,
                RUN_AGY_SCRIPT,
                "--workspace", str(self.workspace),
                "--prompt-file", str(self.prompt_file),
                "--output-dir", str(self.output_dir),
                "--timeout", "10",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )

        progress_file = self.output_dir / "progress.json"
        observed_progress = None

        def extract_tool_name(data):
            if not isinstance(data, dict):
                return None
            if data.get("last_tool_name"):
                return data.get("last_tool_name")
            lt = data.get("last_tool")
            if isinstance(lt, dict):
                return lt.get("name")
            return lt

        for _ in range(50):
            if progress_file.is_file():
                try:
                    data = json.loads(progress_file.read_text(encoding="utf-8"))
                    if data.get("conversation_id") == "c-inspect-progress" and extract_tool_name(data) == "sensitive_tool":
                        observed_progress = data
                        break
                except Exception:
                    pass
            time.sleep(0.1)

        # Release the fake agy to finish
        flag_file.write_text("ok", encoding="utf-8")
        stdout, stderr = proc.communicate(timeout=5)
        self.assertEqual(proc.returncode, 0, f"Expected 0 exit, got {proc.returncode}: stderr={stderr}")

        self.assertIsNotNone(observed_progress, "progress.json should be readable while child is running")
        # Ensure progress.json does not leak parameters or text deltas
        prog_raw = progress_file.read_text(encoding="utf-8")
        self.assertNotIn("SUPER_SECRET_TOKEN_456", prog_raw)
        self.assertNotIn("SECRET_TEXT_DELTA", prog_raw)

        # Ensure terminal stderr does not leak parameters or text deltas
        self.assertNotIn("SUPER_SECRET_TOKEN_456", stderr)
        self.assertNotIn("SECRET_TEXT_DELTA", stderr)

    def test_descendant_holding_stdout_does_not_hang(self):
        code = (
            "import json, sys, subprocess\n"
            "# Grandchild process holding stdout and sleeping indefinitely\n"
            "subprocess.Popen(['sleep', '60'])\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-grandchild-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-grandchild-1', 'status': 'SUCCESS',\n"
            "    'response': 'Completed promptly',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        start_time = time.monotonic()
        res = self._run_script(fake_code=code, timeout=10)
        elapsed = time.monotonic() - start_time

        self.assertLess(elapsed, 4.0, f"Expected bounded completion, took {elapsed:.2f}s")
        self.assertTrue((self.output_dir / "run.json").is_file())

    def test_malformed_shapes_and_conflicting_identity_fail_closed(self):
        init = {"event": "init", "conversation_id": "identity"}
        result = {"event": "result", "result": {
            "conversation_id": "identity", "status": "SUCCESS", "response": "ok"}}
        bad_events = [[], {"event": "step_update", "step_update": []},
                      {"event": "step_update", "step_update": {"step_type": "tool", "tool_info": "bad"}},
                      {"event": "result", "result": []},
                      {"event": "result", "result": {"status": {}, "response": "ok"}},
                      {"event": "init", "conversation_id": "different"}, result]
        for index, bad in enumerate(bad_events):
            with self.subTest(index=index):
                self.output_dir = self.root / ("shape-" + str(index))
                # Duplicate result is invalid even when both payloads are valid.
                events = [init, result, bad] if bad == result else [init, bad, result]
                code = "import json\n" + "\n".join("print(" + repr(json.dumps(e)) + ")" for e in events)
                response = self._run_script(fake_code=code)
                self.assertEqual(response.returncode, 1)
                record = json.loads((self.output_dir / "run.json").read_text())
                self.assertEqual(record["state"], "failed")

    def test_truncated_payload_is_retained_without_terminal_leak(self):
        marker = "PRIVATE_TRUNCATED_PAYLOAD"
        code = 'import sys\nsys.stdout.write(' + repr('{"secret":"' + marker) + ')\nsys.stdout.flush()'
        response = self._run_script(fake_code=code)
        self.assertEqual(response.returncode, 1)
        self.assertNotIn(marker, response.stdout + response.stderr)
        self.assertIn(marker, (self.output_dir / "events.jsonl").read_text())

    def test_duplicate_tool_updates_are_counted_once(self):
        step = {"event": "step_update", "step_update": {
            "step_type": "tool", "step_index": 9, "tool_name": "read_file", "state": "DONE"}}
        result = {"event": "result", "result": {"status": "SUCCESS", "response": "ok"}}
        code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in [step, step, result])
        response = self._run_script(fake_code=code)
        self.assertEqual(response.returncode, 0, response.stderr)
        record = json.loads((self.output_dir / "run.json").read_text())
        self.assertEqual(record["progress"]["done_tool_count"], 1)

    def test_denial_details_do_not_leak_to_terminal(self):
        marker = "PRIVATE_DENIED_ARGUMENT"
        result = {"event": "result", "result": {"status": "SUCCESS", "response": "ok",
                  "denied_actions": [{"arguments": marker}]}}
        response = self._run_script(fake_code="print(" + repr(json.dumps(result)) + ")")
        self.assertEqual(response.returncode, 1)
        self.assertNotIn(marker, response.stdout + response.stderr)
        self.assertIn(marker, (self.output_dir / "run.json").read_text())

    def test_silent_child_gets_waiting_heartbeat_without_early_cancel(self):
        flag = self.root / "release-heartbeat"
        code = (
            "import json,os,time\n"
            "print(json.dumps({'event':'init','conversation_id':'heartbeat'}),flush=True)\n"
            "while not os.path.exists(os.environ['HEARTBEAT_RELEASE']): time.sleep(0.1)\n"
            "print(json.dumps({'event':'result','result':{'conversation_id':'heartbeat',"
            "'status':'SUCCESS','response':'ok'}}),flush=True)\n"
        )
        env = {**os.environ, "PATH": str(self.bin_dir) + os.pathsep + os.environ.get("PATH", ""),
               "FAKE_AGY_CODE": code, "HEARTBEAT_RELEASE": str(flag)}
        command = [sys.executable, RUN_AGY_SCRIPT, "--workspace", str(self.workspace),
                   "--prompt-file", str(self.prompt_file), "--output-dir", str(self.output_dir),
                   "--timeout", "45"]
        proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
        try:
            deadline = time.monotonic() + 38
            observed = None
            while time.monotonic() < deadline:
                progress_file = self.output_dir / "progress.json"
                if progress_file.exists():
                    data = json.loads(progress_file.read_text())
                    if data["elapsed_since_last_event"] >= 29:
                        observed = data
                        break
                time.sleep(0.1)
            self.assertIsNotNone(observed)
            self.assertIsNone(proc.poll(), "A silent healthy process must not be cancelled early")
            self.assertFalse((self.output_dir / "run.json").exists())
            flag.write_text("release")
            stdout, stderr = proc.communicate(timeout=5)
            self.assertEqual(proc.returncode, 0, stderr)
            notices = [json.loads(line) for line in stderr.splitlines()]
            self.assertTrue(any(n.get("heartbeat") and n.get("state") == "WAITING" for n in notices))
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.communicate(timeout=5)

    def test_observed_system_message_keeps_session_and_redacts_content(self):
        events = [
            {"event": "init", "conversation_id": "observed-session"},
            {"event": "step_update", "step_update": {
                "conversation_id": "observed-session", "step_index": 25,
                "state": "DONE", "step_type": "system_message",
                "text_delta": "PRIVATE_SYSTEM_CONTENT",
            }},
            {"event": "result", "result": {
                "conversation_id": "observed-session", "status": "SUCCESS",
                "response": "completed", "denied_actions": [],
            }},
        ]
        code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in events)
        response = self._run_script(
            extra_args=["--conversation", "observed-session"], fake_code=code,
        )
        self.assertEqual(response.returncode, 0, response.stderr)
        self.assertNotIn("PRIVATE_SYSTEM_CONTENT", response.stderr + response.stdout)
        notices = [json.loads(line) for line in response.stderr.splitlines()]
        self.assertTrue(any(n.get("last_event_kind") == "system" for n in notices))
        record = json.loads((self.output_dir / "run.json").read_text())
        self.assertEqual(record["conversation_id"], "observed-session")
        self.assertEqual(record["progress"]["done_tool_count"], 0)

    def test_observed_checkpoint_is_metadata_and_still_needs_terminal_result(self):
        checkpoint = {"event": "step_update", "step_update": {
            "conversation_id": "checkpoint-session", "step_index": 325,
            "state": "DONE", "step_type": "checkpoint", "duration_seconds": 43.786024,
            "text_delta": "PRIVATE_CHECKPOINT_CONTENT",
        }}
        events = [{"event": "init", "conversation_id": "checkpoint-session"}, checkpoint]
        for with_result in [False, True]:
            with self.subTest(with_result=with_result):
                self.output_dir = self.root / ("checkpoint-" + str(with_result))
                stream = events + ([{"event": "result", "result": {
                    "conversation_id": "checkpoint-session", "status": "SUCCESS",
                    "response": "completed", "denied_actions": [],
                }}] if with_result else [])
                code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in stream)
                response = self._run_script(
                    extra_args=["--conversation", "checkpoint-session"], fake_code=code,
                )
                self.assertEqual(response.returncode, 0 if with_result else 1, response.stderr)
                self.assertNotIn("PRIVATE_CHECKPOINT_CONTENT", response.stderr + response.stdout)
                record = json.loads((self.output_dir / "run.json").read_text())
                self.assertEqual(record["progress"]["done_tool_count"], 0)
                if not with_result:
                    self.assertIn("missing result", record["error"])

    def test_error_event_retains_terminal_diagnostics_but_never_succeeds(self):
        for status in ["ERROR", "SUCCESS"]:
            with self.subTest(status=status):
                self.output_dir = self.root / ("error-event-" + status)
                events = [
                    {"event": "init", "conversation_id": "error-session"},
                    {"event": "step_update", "step_update": {
                        "conversation_id": "error-session", "step_index": 9,
                        "state": "DONE", "step_type": "error_message",
                        "text_delta": "PRIVATE_ERROR_DETAIL",
                    }},
                    {"event": "result", "result": {
                        "conversation_id": "error-session", "status": status,
                        "response": "terminal diagnostics", "error": "API request failed",
                    }},
                ]
                code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in events)
                response = self._run_script(fake_code=code)
                self.assertEqual(response.returncode, 1, response.stderr)
                self.assertNotIn("PRIVATE_ERROR_DETAIL", response.stderr + response.stdout)
                record = json.loads((self.output_dir / "run.json").read_text())
                self.assertEqual(record["state"], "failed")
                self.assertEqual(record["cli_status"], status)
                self.assertIn("reported an error event", record["error"])
                terminal = json.loads((self.output_dir / "stdout.json").read_text())
                self.assertEqual(terminal["error"], "API request failed")

    def test_unknown_event_and_step_types_fail_closed(self):
        result = {"event":"result","result":{"status":"SUCCESS","response":"ok"}}
        for index, bad in enumerate([{"unexpected":True}, {"event":"unexpected"},
                {"event":"step_update","step_update":{"step_type":"unexpected"}}]):
            with self.subTest(index=index):
                self.output_dir = self.root / ("unknown-" + str(index))
                code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in [bad,result])
                response = self._run_script(fake_code=code)
                self.assertEqual(response.returncode, 1)
                self.assertEqual(json.loads((self.output_dir / "run.json").read_text())["state"], "failed")

    def test_resume_requires_identity_from_cli(self):
        result = {"event":"result","result":{"status":"SUCCESS","response":"ok"}}
        response = self._run_script(extra_args=["--conversation","expected"],
                                    fake_code="print(" + repr(json.dumps(result)) + ")")
        self.assertEqual(response.returncode, 1)
        record = json.loads((self.output_dir / "run.json").read_text())
        self.assertEqual(record["resumed_conversation_id"], "expected")
        self.assertIn("identity", record["error"])

    def test_resume_accepts_matching_observed_identity(self):
        events = [{"event":"init","conversation_id":"expected"},
                  {"event":"result","result":{"status":"SUCCESS","response":"ok"}}]
        code = "\n".join("print(" + repr(json.dumps(e)) + ")" for e in events)
        response = self._run_script(extra_args=["--conversation","expected"],fake_code=code)
        self.assertEqual(response.returncode, 0, response.stderr)

    def test_event_flood_respects_total_timeout(self):
        event = {"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE"}}
        line = (json.dumps(event) + "\n").encode()
        code = "import sys\nline=" + repr(line * 1000) + "\nwhile True: sys.stdout.buffer.write(line); sys.stdout.buffer.flush()"
        started = time.monotonic()
        response = self._run_script(extra_args=["--timeout","1"],fake_code=code,timeout=6)
        self.assertEqual(response.returncode, 124, response.stderr[-1000:])
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(json.loads((self.output_dir / "run.json").read_text())["state"], "timed_out")

    def test_reader_left_alive_is_reported_and_not_success(self):
        child_pid_file = self.root / "escaped.pid"
        code = ("import subprocess,sys,json,os\n"
                "child=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'],start_new_session=True)\n"
                "open(os.environ['ESCAPED_PID_FILE'],'w').write(str(child.pid))\n"
                "print(json.dumps({'event':'result','result':{'status':'SUCCESS','response':'ok'}}),flush=True)\n")
        try:
            response = self._run_script(fake_code=code, env_override={"ESCAPED_PID_FILE":str(child_pid_file)},timeout=6)
            self.assertEqual(response.returncode, 1)
            record = json.loads((self.output_dir / "run.json").read_text())
            self.assertTrue(record["cleanup_warning"])
        finally:
            if child_pid_file.exists():
                try: os.kill(int(child_pid_file.read_text()), signal.SIGTERM)
                except ProcessLookupError: pass

    def test_result_before_timeout_is_saved_but_not_success(self):
        result = {"event":"result","result":{"status":"SUCCESS","response":"saved response"}}
        code = "import time\nprint(" + repr(json.dumps(result)) + ",flush=True)\ntime.sleep(10)"
        response = self._run_script(extra_args=["--timeout","1"],fake_code=code,timeout=6)
        self.assertEqual(response.returncode, 124)
        self.assertEqual(json.loads((self.output_dir / "run.json").read_text())["state"], "timed_out")
        self.assertEqual((self.output_dir / "response.md").read_text(), "saved response")

    def test_default_task_types_and_budgets(self):
        cases = [
            ([], "analysis", 900),
            (["--mode", "plan"], "analysis", 900),
            (["--mode", "accept-edits"], "implementation", 1800),
            (["--task-type", "verification"], "verification", 2700),
            (["--task-type", "analysis"], "analysis", 900),
            (["--task-type", "implementation"], "implementation", 1800),
        ]
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-budget-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-budget-1', 'status': 'SUCCESS',\n"
            "    'response': 'Budget test completed',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        for idx, (args, expected_task_type, expected_timeout) in enumerate(cases):
            with self.subTest(args=args):
                self.output_dir = self.root / f"budget-{idx}"
                res = self._run_script(extra_args=args, fake_code=code)
                self.assertEqual(res.returncode, 0, f"Failed on args {args}: {res.stderr}")

                stdout_lines = [l for l in res.stdout.strip().splitlines() if l.strip()]
                self.assertEqual(len(stdout_lines), 1)
                summary = json.loads(stdout_lines[0])
                self.assertEqual(summary.get("task_type"), expected_task_type)
                self.assertEqual(summary.get("timeout_seconds"), expected_timeout)
                self.assertEqual(summary.get("idle_warning_seconds"), 180)
                self.assertEqual(summary.get("idle_warning_count"), 0)

                run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
                self.assertEqual(run_json.get("task_type"), expected_task_type)
                self.assertEqual(run_json.get("timeout_seconds"), expected_timeout)
                self.assertEqual(run_json.get("idle_warning_seconds"), 180)
                self.assertEqual(run_json.get("idle_warning_count"), 0)

    def test_explicit_timeout_override_and_invalid_inputs(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-override-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-override-1', 'status': 'SUCCESS',\n"
            "    'response': 'Override completed',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        # Valid overrides
        overrides = [
            (["--task-type", "analysis", "--timeout", "300"], "analysis", 300),
            (["--mode", "accept-edits", "--timeout", "120"], "implementation", 120),
            (["--task-type", "verification", "--timeout", "45"], "verification", 45),
        ]
        for idx, (args, expected_task_type, expected_timeout) in enumerate(overrides):
            with self.subTest(args=args):
                self.output_dir = self.root / f"override-{idx}"
                res = self._run_script(extra_args=args, fake_code=code)
                self.assertEqual(res.returncode, 0, res.stderr)
                run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
                self.assertEqual(run_json.get("task_type"), expected_task_type)
                self.assertEqual(run_json.get("timeout_seconds"), expected_timeout)

        # Invalid inputs (0, negative, invalid choice)
        invalid_args = [
            ["--timeout", "0"],
            ["--timeout", "-10"],
            ["--idle-warning", "0"],
            ["--idle-warning", "-5"],
            ["--task-type", "invalid_type"],
        ]
        for idx, args in enumerate(invalid_args):
            with self.subTest(invalid_args=args):
                self.output_dir = self.root / f"invalid-{idx}"
                res = self._run_script(extra_args=args, fake_code=code)
                self.assertNotEqual(res.returncode, 0, f"Expected non-zero exit for {args}")
                self.assertFalse((self.output_dir / "run.json").exists())

    def test_cli_subcommand_arguments(self):
        argv_file = self.root / "argv.json"
        code = (
            "import json, sys, os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    json.dump(sys.argv, f)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-argv-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-argv-1', 'status': 'SUCCESS',\n"
            "    'response': 'Argv test done',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        self.output_dir = self.root / "subcommand-argv"
        res = self._run_script(
            extra_args=["--task-type", "implementation", "--timeout", "100", "--mode", "accept-edits"],
            fake_code=code,
            env_override={"ARGV_OUT": str(argv_file)},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(argv_file.is_file())
        captured_argv = json.loads(argv_file.read_text(encoding="utf-8"))

        self.assertIn("--sandbox", captured_argv)
        self.assertIn("--print-timeout", captured_argv)
        timeout_idx = captured_argv.index("--print-timeout")
        self.assertEqual(captured_argv[timeout_idx + 1], "0", "CLI must always have --print-timeout 0")

        self.assertIn("--mode", captured_argv)
        mode_idx = captured_argv.index("--mode")
        self.assertEqual(captured_argv[mode_idx + 1], "accept-edits")

        # Wrapper timeout must not be forwarded to child CLI
        self.assertNotIn("100", captured_argv)
        self.assertNotIn("100s", captured_argv)
        # No bypass parameters
        self.assertFalse(any("bypass" in arg.lower() for arg in captured_argv))

    def test_idle_warning_does_not_abort_and_resets_on_new_event(self):
        code = (
            "import json, sys, time\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-idle-reset-1'}))\n"
            "sys.stdout.flush()\n"
            "time.sleep(1.2)\n"
            "print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "    'conversation_id': 'c-idle-reset-1', 'step_index': 1, 'state': 'DONE',\n"
            "    'step_type': 'tool', 'tool_name': 'test_tool',\n"
            "    'tool_info': {'parameters': {'secret': 'IDLE_SECRET_1'}},\n"
            "    'text_delta': 'IDLE_DELTA_1'\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "time.sleep(1.2)\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-idle-reset-1', 'status': 'SUCCESS',\n"
            "    'response': 'Completed after two idle warnings',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        self.output_dir = self.root / "idle-warning-test"
        res = self._run_script(
            extra_args=["--idle-warning", "1", "--timeout", "10"],
            fake_code=code,
            timeout=10,
        )
        self.assertEqual(res.returncode, 0, f"Process must not abort on idle warnings: stderr={res.stderr}")

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "success")
        self.assertEqual(run_json.get("idle_warning_seconds"), 1)
        self.assertEqual(run_json.get("idle_warning_count"), 2)

        # Parse stderr lines
        stderr_notices = [json.loads(line) for line in res.stderr.splitlines() if line.strip()]
        idle_warning_notices = [n for n in stderr_notices if n.get("idle_warning") is True]
        self.assertEqual(len(idle_warning_notices), 2, "Must trigger exactly one warning per silent interval")

        # Stderr must not leak tool parameters or text deltas
        self.assertNotIn("IDLE_SECRET_1", res.stderr)
        self.assertNotIn("IDLE_DELTA_1", res.stderr)

    def test_continuous_events_do_not_warn_but_stop_on_total_timeout(self):
        code = (
            "import json, sys, time\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-continuous-1'}))\n"
            "sys.stdout.flush()\n"
            "step = 0\n"
            "while True:\n"
            "    step += 1\n"
            "    print(json.dumps({'event': 'step_update', 'step_update': {\n"
            "        'conversation_id': 'c-continuous-1', 'step_index': step, 'state': 'ACTIVE',\n"
            "        'step_type': 'tool', 'tool_name': 'busy_tool'\n"
            "    }}))\n"
            "    sys.stdout.flush()\n"
            "    time.sleep(0.1)\n"
        )
        self.output_dir = self.root / "continuous-events-timeout"
        res = self._run_script(
            extra_args=["--idle-warning", "1", "--timeout", "2"],
            fake_code=code,
            timeout=8,
        )
        self.assertEqual(res.returncode, 124, f"Expected 124 timeout, got {res.returncode}")

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "timed_out")
        self.assertEqual(run_json.get("idle_warning_seconds"), 1)
        self.assertEqual(run_json.get("idle_warning_count"), 0, "Continuous events must not trigger idle warning")
        self.assertEqual(run_json.get("conversation_id"), "c-continuous-1")
        self.assertGreater(run_json.get("progress", {}).get("event_count", 0), 5)

        # Check stderr notices: none should have idle_warning: True
        stderr_notices = [json.loads(line) for line in res.stderr.splitlines() if line.strip()]
        self.assertFalse(any(n.get("idle_warning") is True for n in stderr_notices))

    def test_permission_blocked_classification(self):
        code = (
            "import json, sys\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-blocked-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-blocked-1', 'status': 'SUCCESS',\n"
            "    'response': 'Stopped due to denied permission',\n"
            "    'denied_actions': [{'tool': 'bash', 'command': 'rm -rf /some/file'}]\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        self.output_dir = self.root / "blocked-classification"
        res = self._run_script(
            extra_args=["--timeout", "10", "--idle-warning", "5"],
            fake_code=code,
            timeout=10,
        )
        self.assertEqual(res.returncode, 1, f"Expected returncode 1, got {res.returncode}")

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(run_json.get("state"), "blocked", "State must be blocked, not timed_out or failed")
        self.assertIn("tool permission denied", run_json.get("error", "").lower())
        self.assertEqual(run_json.get("conversation_id"), "c-blocked-1")

        stdout_lines = [l for l in res.stdout.strip().splitlines() if l.strip()]
        self.assertEqual(len(stdout_lines), 1)
        summary = json.loads(stdout_lines[0])
        self.assertEqual(summary.get("state"), "blocked")
        self.assertEqual(summary.get("denied_action_count"), 1)

        # Arguments must not be leaked to stdout or stderr
        self.assertNotIn("rm -rf /some/file", res.stdout)
        self.assertNotIn("rm -rf /some/file", res.stderr)

    def test_project_argument_passed_verbatim_and_recorded(self):
        cases = [
            ("Lex Halo Custom Workspace", "project-with-spaces"),
            ("proj-12345-id", "project-id"),
        ]
        code = (
            "import json, sys, os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    json.dump(sys.argv, f)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-project-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-project-1', 'status': 'SUCCESS',\n"
            "    'response': 'Project passed successfully',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        for project_val, subfolder in cases:
            with self.subTest(project=project_val):
                argv_file = self.root / f"argv-{subfolder}.json"
                self.output_dir = self.root / f"out-{subfolder}"
                res = self._run_script(
                    extra_args=["--project", project_val],
                    fake_code=code,
                    env_override={"ARGV_OUT": str(argv_file)},
                )
                self.assertEqual(res.returncode, 0, f"Expected 0 exit, got {res.returncode}: stderr={res.stderr}")
                self.assertTrue(argv_file.is_file())
                captured_argv = json.loads(argv_file.read_text(encoding="utf-8"))

                # Verify --project is passed verbatim as a single argument (not split on spaces)
                self.assertIn("--project", captured_argv)
                proj_idx = captured_argv.index("--project")
                self.assertEqual(captured_argv[proj_idx + 1], project_val)

                # Ensure project words were not split into separate argv tokens
                if " " in project_val:
                    for part in project_val.split():
                        self.assertNotIn(part, captured_argv)

                # Verify run.json requested_project
                run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
                self.assertEqual(run_json.get("requested_project"), project_val)

                # Verify terminal stdout summary requested_project
                stdout_lines = [l for l in res.stdout.strip().splitlines() if l.strip()]
                self.assertEqual(len(stdout_lines), 1)
                summary = json.loads(stdout_lines[0])
                self.assertEqual(summary.get("requested_project"), project_val)

    def test_project_unspecified_does_not_pass_flag_and_records_none(self):
        argv_file = self.root / "argv-unspecified-project.json"
        code = (
            "import json, sys, os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    json.dump(sys.argv, f)\n"
            "print(json.dumps({'event': 'init', 'conversation_id': 'c-no-proj-1'}))\n"
            "sys.stdout.flush()\n"
            "print(json.dumps({'event': 'result', 'result': {\n"
            "    'conversation_id': 'c-no-proj-1', 'status': 'SUCCESS',\n"
            "    'response': 'No project test done',\n"
            "    'denied_actions': []\n"
            "}}))\n"
            "sys.stdout.flush()\n"
            "sys.exit(0)\n"
        )
        self.output_dir = self.root / "out-no-project"
        res = self._run_script(
            fake_code=code,
            env_override={"ARGV_OUT": str(argv_file)},
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(argv_file.is_file())
        captured_argv = json.loads(argv_file.read_text(encoding="utf-8"))
        self.assertNotIn("--project", captured_argv)

        run_json = json.loads((self.output_dir / "run.json").read_text(encoding="utf-8"))
        self.assertIn("requested_project", run_json)
        self.assertIsNone(run_json.get("requested_project"))

        # Verify raw JSON text has null for requested_project
        run_json_text = (self.output_dir / "run.json").read_text(encoding="utf-8")
        self.assertIn('"requested_project": null', run_json_text)

        stdout_lines = [l for l in res.stdout.strip().splitlines() if l.strip()]
        self.assertEqual(len(stdout_lines), 1)
        summary = json.loads(stdout_lines[0])
        self.assertIn("requested_project", summary)
        self.assertIsNone(summary.get("requested_project"))

    def test_project_with_conversation_rejected_before_launch(self):
        conflict_combos = [
            (["--project", "LexHalo", "--conversation", "c-resumed-1"], "normal-id"),
            (["--project", "LexHalo", "--conversation", ""], "empty-conv-string"),
            (["--conversation", "", "--project", "LexHalo"], "reversed-empty-conv"),
            (["--project", "", "--conversation", "c-resumed-1"], "empty-proj-string"),
            (["--project", "", "--conversation", ""], "both-empty-strings"),
        ]
        code = (
            "import os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    f.write('started')\n"
        )
        for args, label in conflict_combos:
            with self.subTest(label=label):
                argv_file = self.root / f"argv-conflict-{label}.json"
                self.output_dir = self.root / f"out-conflict-{label}"
                res = self._run_script(
                    extra_args=args,
                    fake_code=code,
                    env_override={"ARGV_OUT": str(argv_file)},
                )
                self.assertNotEqual(res.returncode, 0, f"Expected non-zero exit for args={args}")
                # Child CLI must not have been executed
                self.assertFalse(
                    argv_file.exists(),
                    f"Child CLI must not be started when --project and --conversation are combined: args={args}"
                )
                # run.json should not exist
                self.assertFalse((self.output_dir / "run.json").exists())
                # Stderr should clearly explain the conflict and that resumed conversations retain original project
                self.assertIn("--project", res.stderr)
                self.assertIn("--conversation", res.stderr)
                self.assertIn("resumed conversations retain their original project", res.stderr)

    def test_project_empty_rejected_before_launch(self):
        empty_values = ["", "   "]
        code = (
            "import os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    f.write('started')\n"
        )
        for idx, val in enumerate(empty_values):
            with self.subTest(val=repr(val)):
                argv_file = self.root / f"argv-empty-proj-{idx}.json"
                self.output_dir = self.root / f"out-empty-project-{idx}"
                res = self._run_script(
                    extra_args=["--project", val],
                    fake_code=code,
                    env_override={"ARGV_OUT": str(argv_file)},
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertFalse(argv_file.exists())
                self.assertFalse((self.output_dir / "run.json").exists())
                self.assertIn("project must not be empty", res.stderr)

    def test_conversation_empty_rejected_before_launch(self):
        empty_values = ["", "   "]
        code = (
            "import os\n"
            "with open(os.environ['ARGV_OUT'], 'w') as f:\n"
            "    f.write('started')\n"
        )
        for idx, val in enumerate(empty_values):
            with self.subTest(val=repr(val)):
                argv_file = self.root / f"argv-empty-conv-{idx}.json"
                self.output_dir = self.root / f"out-empty-conv-{idx}"
                res = self._run_script(
                    extra_args=["--conversation", val],
                    fake_code=code,
                    env_override={"ARGV_OUT": str(argv_file)},
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertFalse(argv_file.exists(), "Child CLI must not be started when conversation is empty")
                self.assertFalse((self.output_dir / "run.json").exists())
                self.assertIn("conversation must not be empty", res.stderr)


if __name__ == "__main__":
    unittest.main()
