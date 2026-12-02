"""Synthetic tests for workstation admission and hosted-job accounting."""

import ast
from collections import Counter
from contextlib import contextmanager
import io
import json
import multiprocessing
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import hosted_job_window as report
import hosted_runner_admission as gate


REPO = "example/project"
PR = {"repository": REPO, "event": "pull_request", "branch": "topic", "sha": "a" * 40}
CI = "./.github/workflows/public-ci.yml"
DEV = "./.github/workflows/deploy.yml"
MERGE_GROUP = {"workflow": CI, "perBuild": 17}
RESERVE = {DEV: 6, "./.github/workflows/codeql.yml": 2,
           "./.github/workflows/warm-ci-npm-cache.yml": 2, "./.github/workflows/dev-deploy-bug.yml": 1}


def refresh_worker(directory, start):
    path = Path(directory)
    cache = path / "state.json"

    def refresh():
        with (path / "reads").open("a", encoding="utf-8") as marker:
            marker.write("read\n")
        return {"cap": 55, "runs": []}

    start.wait()
    with gate.file_lock(path / "state.lock"):
        state = json.loads(cache.read_text()) if cache.exists() else {}
        gate.current_snapshot(state, time.time(), refresh, lambda: gate.save_state(cache, state))


def admission_worker(directory, branch, ready, in_refresh, finish_refresh):
    def refresh(*_):
        with (Path(directory) / "reads").open("a", encoding="utf-8") as marker:
            marker.write("read\n")
        in_refresh.set()
        if not finish_refresh.wait(10):
            raise AssertionError("refresh release was not signaled")
        return {"cap": 31, "merge_builds": 1, "runs": []}

    lock = gate.file_lock

    @contextmanager
    def observed_lock(path):
        ready.set()
        with lock(path):
            yield

    plan = {"reserve": RESERVE, "mergeGroup": MERGE_GROUP}
    request = {**PR, "branch": branch, "planned": 1}
    with patch.object(gate, "file_lock", observed_lock), \
            patch.object(gate, "refresh_snapshot", side_effect=refresh), \
            patch.object(gate.time, "time", return_value=100):
        gate.wait_for_capacity(Path(directory), [request], plan, [REPO], REPO, "main")


class AdmissionTest(unittest.TestCase):
    def projected(self, runs, planned, outstanding=0, builds=1):
        snapshot = {"merge_builds": builds, "runs": runs}
        return gate.projected_load(snapshot, RESERVE, MERGE_GROUP, REPO, "main", outstanding, planned)

    def test_broad_pull_request_fits_idle_pool(self):
        for builds, cap, projected in ((1, 55, 52), (2, 72, 69)):
            with self.subTest(builds=builds, cap=cap):
                self.assertEqual(self.projected([], 24, builds=builds), projected)
                self.assertLessEqual(projected, cap)
        self.assertGreater(self.projected([], 24, builds=2), 60)

    def test_at_and_over_cap_with_running_jobs_and_reserve_in_use(self):
        other = {**PR, "workflow": CI, "running": 3}
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        dev = {**PR, "workflow": DEV, "event": "push", "branch": "main", "running": 5}
        different_repository = {**group, "repository": "example/other", "running": 1}
        self.assertEqual(self.projected([other], 24), 55)
        self.assertEqual(self.projected([other, group, dev], 24), 55)
        self.assertGreater(self.projected([other, group, dev, different_repository], 24), 55)
        self.assertGreater(self.projected([group], 24, outstanding=4), 55)

    def test_invalid_cap(self):
        for invalid in (None, "", "0", "-1", "1.5", "+1", " 55", "5e1", 55, "５５"):
            with self.subTest(invalid=invalid), self.assertRaises(gate.ReadUnavailable):
                gate.cap_value(invalid)
        self.assertEqual(gate.cap_value("55"), 55)
        for invalid in (None, False, 0, -1, "2"):
            with self.subTest(concurrency=invalid), self.assertRaises(gate.ReadUnavailable):
                gate.merge_builds(invalid)

    def test_fresh_cache_stale_refresh_and_failed_refresh(self):
        initial = {"cap": 55, "runs": []}
        state = {"attempted_at": 100, "snapshot": initial, "refresh_error": None}
        replacement = {"cap": 54, "runs": []}
        with patch.object(gate.time, "time", return_value=129):
            self.assertIs(gate.current_snapshot(state, 129, self.fail, lambda: None), initial)
        with patch.object(gate.time, "time", return_value=130):
            self.assertIs(gate.current_snapshot(state, 130, lambda: replacement, lambda: None), replacement)

        def failed():
            raise gate.ReadUnavailable("read failed")

        with patch.object(gate.time, "time", return_value=160):
            self.assertIsNone(gate.current_snapshot(state, 160, failed, lambda: None))
            self.assertIsNone(gate.current_snapshot(state, 160, self.fail, lambda: None))
        self.assertIs(state["snapshot"], replacement)

    def test_hook_refresh_children_detach_from_ref_input(self):
        settings = {
            "HOSTED_RUNNER_CAP_REPOSITORY": REPO,
            "HOSTED_RUNNER_REPOSITORIES": json.dumps([REPO]),
            gate.VARIABLE_READER: '["mock-app"]',
            gate.ACTIONS_READER: '["mock-app"]',
        }
        branch_ref = "refs/heads/" + PR["branch"]
        update = f"{branch_ref} {PR['sha']} {branch_ref} {'b' * 40}\n"
        plan = {"planned": 24, "reserve": RESERVE, "mergeGroup": MERGE_GROUP, "downstream": []}
        outputs = {"read-controls": {"cap": "55", "merge_builds": 1}, "read-actions": []}
        run_child = subprocess.run

        def run(command, **kwargs):
            self.assertEqual(kwargs.get("stdin"), subprocess.DEVNULL, f"stdin inherited by {command[0]}")
            if command[0] == "git":
                return subprocess.CompletedProcess(command, 0)
            if command[0] == "node":
                return subprocess.CompletedProcess(command, 0, stdout=json.dumps(plan))
            # A synthetic App reader insists on EOF before returning its fixture.
            fixture = json.dumps(outputs[command[6]])
            code = f"from sys import stdin; assert stdin.read() == ''; print({fixture!r})"
            return run_child([gate.sys.executable, "-I", "-c", code], **kwargs)

        with tempfile.TemporaryDirectory() as directory:
            settings["HOSTED_RUNNER_CACHE_DIR"] = directory
            with patch.dict(os.environ, settings), patch.object(gate.sys, "stdin", io.StringIO(update)), \
                    patch.object(gate.subprocess, "run", side_effect=run) as child, \
                    patch.object(gate, "owner_pids", return_value=(100,), create=True), \
                    patch.object(gate, "process_alive", return_value=True, create=True), \
                    patch.object(gate.time, "time", return_value=100):
                with patch.object(gate.sys, "argv", [
                    "admission", "--repository", REPO, "--reserve-sha", PR["sha"], "--hook",
                ]):
                    self.assertEqual(gate.main(), 0)
            self.assertEqual(child.call_count, 4)
            state = json.loads((Path(directory) / "admission.json").read_text(encoding="utf-8"))
            self.assertIsNone(state["refresh_error"])
            self.assertEqual(state["reservations"][0]["planned"], 24)

    def test_failed_child_records_only_exit_code_and_stderr_class(self):
        secret = "synthetic-" + "x" * 40
        error = subprocess.CalledProcessError(
            23, ["mock-app"], output=secret.encode(),
            stderr=f"REST snapshot unavailable: ReadUnavailable\nAuthorization: Bearer {secret}".encode(),
        )
        state = {}
        with patch.dict(os.environ, {gate.VARIABLE_READER: '["mock-app"]'}), \
                patch.object(gate.subprocess, "run", side_effect=error):
            self.assertIsNone(gate.current_snapshot(
                state, 100, lambda: gate.refresh_snapshot([REPO], REPO, "main"), lambda: None,
            ))
        self.assertIn("exit=23 stderr=rest_unavailable", state["refresh_error"])
        self.assertNotIn(secret, state["refresh_error"])
        self.assertNotIn("Authorization", state["refresh_error"])

    def test_hook_owner_includes_push_and_its_launcher(self):
        processes = {
            103: (102, "python.exe"), 102: (101, "sh.exe"), 101: (100, "git.exe"),
            100: (99, "git.exe"), 99: (1, "python.exe"),
        }
        with patch.object(gate, "process_table", return_value=processes, create=True), \
                patch.object(gate.os, "getppid", return_value=103):
            self.assertEqual(gate.owner_pids(True), (103, 102, 101, 100, 99))

    def check_waiter(self, owner_alive):
        ticket = "101,102:previous"
        plan = {"reserve": RESERVE, "mergeGroup": MERGE_GROUP}
        binding = {"repositories": [REPO], "cap_repository": REPO, "branch": "main"}
        state = {"binding": binding, "waiters": {ticket: 99}, "reservations": []}
        snapshot = {"cap": 52, "merge_builds": 1, "runs": []}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            gate.save_state(path / "admission.json", state)
            with patch.object(gate, "owner_pids", return_value=(100,), create=True), \
                    patch.object(gate, "process_alive", side_effect=lambda pid: pid != 102 or owner_alive,
                                 create=True) as alive, \
                    patch.object(gate.time, "time", return_value=100), \
                    patch.object(gate, "refresh_snapshot", return_value=snapshot) as refresh, \
                    patch.object(gate.time, "sleep", side_effect=RuntimeError("still waiting")):
                def admit():
                    gate.wait_for_capacity(path, [{**PR, "planned": 24}], plan, [REPO], REPO, "main")

                if owner_alive is False:
                    admit()
                else:
                    with self.assertRaisesRegex(RuntimeError, "still waiting"):
                        admit()
                alive.assert_any_call(102)
                refresh.assert_called_once()
            return ticket, gate.load_state(path / "admission.json", binding)

    def test_orphaned_waiter_releases_position_at_cap(self):
        ticket, state = self.check_waiter(owner_alive=False)
        self.assertNotIn(ticket, state["waiters"])
        self.assertEqual(state["reservations"][0]["planned"], 24)

    def test_live_waiter_keeps_its_position(self):
        ticket, state = self.check_waiter(owner_alive=True)
        self.assertEqual(next(iter(state["waiters"])), ticket)
        self.assertEqual(state["reservations"], [])

    def test_unknown_waiter_keeps_its_position(self):
        ticket, state = self.check_waiter(owner_alive=None)
        self.assertEqual(next(iter(state["waiters"])), ticket)
        self.assertEqual(state["reservations"], [])

    def test_orphaned_gate_stops_before_reading_controls(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(gate, "owner_pids", return_value=(100,), create=True), \
                patch.object(gate, "process_alive", return_value=False, create=True), \
                patch.object(gate, "refresh_snapshot", side_effect=AssertionError("orphan refreshed")):
            with self.assertRaisesRegex(gate.ReadUnavailable, "owner unavailable"):
                gate.wait_for_capacity(Path(directory), [{**PR, "planned": 24}], {},
                                       [REPO], REPO, "main")

    def test_launch_reservation_expiry_and_no_double_count(self):
        entry = {**PR, "admitted": 100, "planned": 24, "ignored": []}
        run = {**PR, "id": 12, "attempt": 1, "workflow": CI, "created": 101, "running": 10}
        self.assertEqual(gate.reservation_load([entry], [], 101), (24, [entry]))
        self.assertEqual(gate.reservation_load([entry], [run], 102), (14, [entry]))
        self.assertEqual(self.projected([run], 0, outstanding=14), 52)
        self.assertEqual(gate.reservation_load([entry], [], 100 + gate.LAUNCH_SECONDS), (0, []))
        self.assertEqual(gate.reservation_load([entry], [run], 300), (14, [entry]))
        self.assertEqual(gate.reservation_load([entry, entry], [run], 102)[0], 38)

    def test_concurrent_callers_share_one_refresh(self):
        context = multiprocessing.get_context("spawn")
        with tempfile.TemporaryDirectory() as temporary:
            start = context.Event()
            workers = [context.Process(target=refresh_worker, args=(temporary, start)) for _ in range(3)]
            try:
                for worker in workers:
                    worker.start()
                start.set()
                for worker in workers:
                    worker.join(10)
                    self.assertEqual(worker.exitcode, 0)
                self.assertEqual((Path(temporary) / "reads").read_text(), "read\n")
            finally:
                for worker in workers:
                    if worker.is_alive():
                        worker.terminate()
                        worker.join()

    def test_live_waiters_share_refresh_and_see_only_completed_state(self):
        context = multiprocessing.get_context("spawn")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            started = context.Event()
            finish = context.Event()
            ready = [context.Event() for _ in range(3)]
            workers = [
                context.Process(target=admission_worker, args=(directory, f"topic-{i}", event, started, finish))
                for i, event in enumerate(ready)
            ]
            try:
                for worker in workers:
                    worker.start()
                self.assertTrue(started.wait(10), "no waiter began the refresh")
                for event in ready:
                    self.assertTrue(event.wait(10), "a waiter did not reach the admission lock")
                self.assertFalse((path / "admission.json").exists(), "a refresh in progress was published")
                finish.set()
                for worker in workers:
                    worker.join(10)
                    self.assertEqual(worker.exitcode, 0)
                state = json.loads((path / "admission.json").read_text(encoding="utf-8"))
                self.assertEqual(state["waiters"], {})
                self.assertIsNone(state["refresh_error"])
                self.assertEqual(len(state["reservations"]), 3)
                self.assertEqual((path / "reads").read_text(), "read\n")
            finally:
                finish.set()
                for worker in workers:
                    if worker.is_alive():
                        worker.join(2)
                    if worker.is_alive():
                        worker.terminate()
                        worker.join()

    def test_invalid_refresh_records_failure_and_denies(self):
        state = {}
        with patch.object(gate, "read_with_app", return_value={}):
            self.assertIsNone(gate.current_snapshot(
                state, 100, lambda: gate.refresh_snapshot([REPO], REPO, "main"), lambda: None,
            ))
        self.assertEqual(state["refresh_error"], "invalid refresh data (KeyError)")

    def test_plan_fetches_the_exact_missing_reserve_before_calculating_budget(self):
        source, reserve = PR["sha"], "b" * 40
        plan = {"planned": 24, "reserve": RESERVE, "mergeGroup": MERGE_GROUP, "downstream": []}
        success = subprocess.CompletedProcess([], 0, stdout=json.dumps(plan))
        missing = subprocess.CalledProcessError(1, ["git"])
        with patch.dict(os.environ, {"HOSTED_RUNNER_RESERVE_SOURCE_DIR": "reserve-clone"}), \
                patch.object(gate.subprocess, "run", side_effect=[missing, success, success]) as run:
            self.assertEqual(gate.read_plan(source, reserve, "pull_request", None), plan)

        lookup, fetch, budget = run.call_args_list
        self.assertEqual(lookup.args[0], ["git", "rev-parse", "--verify", "--quiet", reserve + "^{commit}"])
        self.assertEqual(fetch.args[0], [
            "git", "fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance", "origin", reserve,
        ])
        self.assertEqual(budget.args[0][-3:], [source, reserve, "pull_request"])
        for call in (lookup, fetch):
            self.assertEqual(call.kwargs["cwd"], "reserve-clone")
        for call in (lookup, fetch, budget):
            self.assertEqual(call.kwargs["stdin"], subprocess.DEVNULL)

    def test_planner_refusal_names_stage_and_exception_type(self):
        success = subprocess.CompletedProcess([], 0)
        missing = subprocess.CalledProcessError(1, ["git"])
        failure = subprocess.CalledProcessError(128, ["untrusted command"], stderr=b"untrusted detail")
        for first_call, stage in ((success, "budget calculation"), (missing, "reserve fetch")):
            with self.subTest(stage=stage), patch.object(gate.subprocess, "run", side_effect=[first_call, failure]):
                with self.assertRaises(gate.ReadUnavailable) as error:
                    gate.read_plan(PR["sha"], PR["sha"], "pull_request", None)
                self.assertEqual(str(error.exception), f"workflow plan {stage} failed (CalledProcessError)")

    def test_no_private_wiring_literals(self):
        directory = Path(gate.__file__).parent
        for name in ("hosted_runner_admission.py", "hosted_runner_api.py", "hosted_job_window.py"):
            source = ast.parse((directory / name).read_text(encoding="utf-8"))
            for expr in ast.walk(source):
                if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                    self.assertNotRegex(expr.value, r"(?i)(?:[a-z]:[/\\]|\\\\[\w-]+\\|/(?:users|home)/)")
                    self.assertNotRegex(expr.value, r"(?i)https?://|\b(?:ghp|ghs|github_pat)_[a-z0-9_]{20,}")


class JobWindowTest(unittest.TestCase):
    def test_peak_and_same_second_upper_bound(self):
        starts = Counter({0: 2, 5: 3, 10: 1})
        ends = Counter({5: 2, 10: 1, 15: 3})
        self.assertEqual(report.peak_overlap(starts, ends), (3, 5))

    def test_combined_peak_uses_overlapping_repositories(self):
        def result(starts, ends):
            return {"starts": starts, "ends": ends, "cancelled_or_skipped": [],
                    "attempts_examined": 1, "rest_requests": 5}

        left = result({"00:00": 1}, {"00:10": 1})
        right = result({"00:05": 2}, {"00:10": 2})
        combined = report.combine([left, right])
        self.assertEqual(combined["recorded_peak"], 3)
        self.assertEqual(combined["same_second_upper_bound"], 3)
        self.assertEqual(combined["rest_requests"], 10)


if __name__ == "__main__":
    unittest.main()
