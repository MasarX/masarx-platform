"""Synthetic tests for workstation admission and hosted-job accounting."""

import ast
from collections import Counter
from datetime import timedelta
import json
import multiprocessing
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import hosted_job_window as report
import hosted_runner_admission as gate


REPO = "example/project"
PR = {"repository": REPO, "event": "pull_request", "branch": "topic", "sha": "a" * 40}
CI = "./.github/workflows/public-ci.yml"
DEV = "./.github/workflows/deploy.yml"
CODEQL = "./.github/workflows/codeql.yml"
DEPLOY_FAILURE = "./.github/workflows/dev-deploy-bug.yml"
MERGE_GROUP = {"buildWorkflow": CI, "workflows": {CI: 16, CODEQL: 2}, "perBuild": 18}
RESERVE = {DEV: 5, "./.github/workflows/main-fast-guard.yml": 4, CODEQL: 2,
           "./.github/workflows/warm-ci-npm-cache.yml": 2, DEPLOY_FAILURE: 1}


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


class AdmissionTest(unittest.TestCase):
    def projected(self, runs, planned, outstanding=0, builds=1):
        snapshot = {"merge_builds": builds, "runs": runs}
        return gate.projected_load(snapshot, RESERVE, MERGE_GROUP, REPO, "main", outstanding, planned)

    def test_dispatch_launch_passes_ref_and_submitted_inputs_to_the_planner(self):
        target = {**PR, "event": "workflow_dispatch"}
        args = SimpleNamespace(default_branch="main", ref=None, run_id=None, source_sha=PR["sha"],
                               input=[gate.dispatch_input("suites=pgtap"), gate.dispatch_input("label=a=b")])
        operation = gate.planner_context(args, target)
        with patch.object(gate.subprocess, "run", return_value=SimpleNamespace(stdout='{"planned": 3}')) as run:
            self.assertEqual(gate.read_plan(PR["sha"], PR["sha"], target["event"], "public-ci.yml", operation),
                             {"planned": 3})
        self.assertEqual(run.call_args.args[0][-2:], ["public-ci.yml", "--context"])
        self.assertEqual(json.loads(run.call_args.kwargs["input"]), {
            "defaultBranch": "main", "ref": "refs/heads/topic", "sha": PR["sha"],
            "inputs": {"suites": "pgtap", "label": "a=b"}, "useInputDefaults": True,
        })

    def test_dispatch_ref_move_during_capacity_wait_refuses_the_launch(self):
        sha = PR["sha"]
        moved = "b" * 40
        default_sha = "c" * 40
        cap_repository = "example/cap"
        reserve_sha = "d" * 40
        args = SimpleNamespace(repository=REPO, reserve_sha=reserve_sha, default_branch="main",
                               target_default_sha=default_sha, target_default_branch="trunk",
                               hook=False, source_sha=sha, event="workflow_dispatch", branch=PR["branch"],
                               ref=None, head_sha=sha, run_id=None, after_attempt=None, workflow="ci.yml",
                               dispatch=True, input=[("expected_sha", moved)])
        plan = {"planned": 1, "reserve": {}, "mergeGroup": MERGE_GROUP, "downstream": []}
        for changed in ("source", "defaultSha", None):
            with self.subTest(changed=changed), tempfile.TemporaryDirectory() as directory:
                refs = {"source": sha, "defaultBranch": "trunk", "defaultSha": default_sha}

                def refresh(*_):
                    if changed:
                        refs[changed] = moved
                    return {"cap": 55, "merge_builds": 1, "runs": []}

                def record_run(entry, *_):
                    entry.update(id=27, after_attempt=0)

                with patch.dict(gate.os.environ, {
                    "HOSTED_RUNNER_CAP_REPOSITORY": cap_repository,
                    "HOSTED_RUNNER_REPOSITORIES": json.dumps([REPO, cap_repository]),
                    "HOSTED_RUNNER_CACHE_DIR": directory,
                }), patch.object(gate, "read_plan", return_value=plan) as budget, \
                        patch.object(gate, "refresh_snapshot", side_effect=refresh), \
                        patch.object(gate, "launch_dispatch", side_effect=record_run) as launch, \
                        patch.object(gate, "read_with_app", return_value=refs) as read_refs, \
                        patch.object(gate.time, "time", return_value=100):
                    if changed:
                        with self.assertRaisesRegex(gate.ReadUnavailable, "dispatch ref or target default branch moved"):
                            gate.admit(args)
                        launch.assert_not_called()
                    else:
                        gate.admit(args)
                        launch.assert_called_once()
                    state = json.loads((Path(directory) / "admission.json").read_text())
                    self.assertEqual(len(state["reservations"]), 0 if changed else 1)
                    self.assertEqual(state["waiters"], {})
                self.assertEqual(budget.call_args.args[:2], (sha, reserve_sha))
                self.assertEqual(budget.call_args.args[-1]["targetDefaultSha"], default_sha)
                self.assertEqual(read_refs.call_args.args[-2:], (REPO, "refs/heads/topic"))

    def test_dispatch_checks_the_returned_run_after_the_last_ref_read(self):
        sha = PR["sha"]
        moved = "b" * 40
        args = SimpleNamespace(repository=REPO, reserve_sha=sha, default_branch="main",
                               target_default_sha=None, target_default_branch=None, hook=False,
                               source_sha=sha, event="workflow_dispatch", branch="topic", ref=None,
                               head_sha=sha, run_id=None, after_attempt=None, workflow="public-ci.yml",
                               dispatch=True, input=[("expected_sha", moved)])
        plan = {"planned": 1, "reserve": {}, "mergeGroup": MERGE_GROUP, "downstream": []}
        snapshot = {"cap": 55, "merge_builds": 1, "runs": []}
        for change in ("source", "defaultSha", "unknown", None):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory:
                refs = {"source": sha, "defaultBranch": "main", "defaultSha": sha}
                state_file = Path(directory) / "admission.json"

                def read(_setting, _repository, _script, action, *params, **_kwargs):
                    if action == "read-dispatch-refs":
                        return refs.copy()
                    self.assertEqual((action, params), ("read-dispatch-run", (REPO, "27")))
                    return {"source": refs["source"], "branch": "topic", "workflow": CI,
                            "attempt": 1, "event": args.event}

                def post(command, **kwargs):
                    self.assertIn(f"repos/{REPO}/actions/workflows/public-ci.yml/dispatches", command)
                    self.assertEqual(json.loads(kwargs["input"]),
                                     {"ref": "refs/heads/topic", "inputs": {"expected_sha": moved}})
                    self.assertTrue(json.loads(state_file.read_text())["reservations"][0]["unverified"])
                    if change == "unknown":
                        return SimpleNamespace(stdout=b"{}")
                    if change:
                        refs[change] = moved
                    return SimpleNamespace(stdout=b'{"workflow_run_id": 27}')

                with patch.dict(gate.os.environ, {
                    "HOSTED_RUNNER_CAP_REPOSITORY": REPO, "HOSTED_RUNNER_REPOSITORIES": json.dumps([REPO]),
                    "HOSTED_RUNNER_CACHE_DIR": directory, "HOSTED_RUNNER_DISPATCH_COMMAND": '["app"]',
                }), patch.object(gate, "read_plan", return_value=plan), \
                        patch.object(gate, "refresh_snapshot", return_value=snapshot), \
                        patch.object(gate, "read_with_app", side_effect=read), \
                        patch.object(gate.subprocess, "run", side_effect=post) as launch:
                    with self.assertRaisesRegex(gate.ReadUnavailable, "require --dispatch"):
                        gate.admit(SimpleNamespace(**{**vars(args), "dispatch": False}))
                    launch.assert_not_called()
                    if change:
                        with self.assertRaises(gate.ReadUnavailable):
                            gate.admit(args)
                    else:
                        gate.admit(args)
                    launch.assert_called_once()
                    entry, = json.loads(state_file.read_text())["reservations"]
                    self.assertNotIn("expected_sha", state_file.read_text())
                    self.assertEqual(entry["planned"], snapshot["cap"] if change else 1)
                    self.assertEqual(entry.get("id"), None if change == "unknown" else 27)
                    self.assertEqual(bool(entry.get("unverified")), bool(change))
                    if change:
                        run = {**PR, "sha": moved, "event": args.event, "workflow": CI, "id": 27,
                               "attempt": 1, "running": 1, "created": entry["admitted"] + 1}
                        self.assertEqual(gate.reservation_load([entry], [run], entry["admitted"] + 300)[1], [entry])

    def test_overlapping_dispatch_reservations_survive_the_launch_window(self):
        target = {**PR, "event": "workflow_dispatch", "workflow": CI}
        runs = [{**target, "id": i, "attempt": 1, "created": 102 + i, "running": 1} for i in (1, 2)]
        for bound in (False, True):
            with self.subTest(bound=bound):
                entries = [{**target, "planned": width, "admitted": 99 + i, "ignored": [],
                            **({"id": i, "after_attempt": 0} if bound else {})}
                           for i, width in enumerate((1, 4), start=1)]
                for now in range(105, 306, 25):
                    outstanding, entries = gate.reservation_load(entries, runs, now)
                    self.assertEqual(len(entries), 2)
                    self.assertGreaterEqual(outstanding + sum(run["running"] for run in runs), 5)
                if bound:
                    self.assertEqual(outstanding, 3)
                    self.assertEqual(gate.reservation_load(entries, runs[1:], 340), (3, entries[1:]))
                else:
                    self.assertEqual(len(gate.reservation_load(entries, runs[:1], 340)[1]), 2)
                self.assertEqual(gate.reservation_load(entries, [], 400), (0, []))

    def test_listener_on_default_branch_keeps_the_reservation_without_using_its_width(self):
        request = {**PR, "event": "workflow_dispatch", "planned": 7, "admitted": 10, "ignored": [],
                   "downstream": [DEPLOY_FAILURE]}
        listener = {**PR, "event": "workflow_run", "workflow": DEPLOY_FAILURE,
                    "branch": "main", "sha": "b" * 40, "id": 7, "attempt": 1, "created": 195, "running": 6}
        outstanding, retained = gate.reservation_load([request], [listener], now=200, snapshot_at=199)
        self.assertEqual(outstanding, 7)
        self.assertEqual(retained, [{**request, "last_visible": 199}])

    def test_light_pull_request_fits_idle_pool(self):
        for builds in (1, 2):
            with self.subTest(builds=builds):
                self.assertEqual(self.projected([], 10, builds=builds), 28)
                projected = self.projected([], 11, builds=builds)
                self.assertEqual(projected, 29)
                self.assertLessEqual(projected, 55)

    def test_running_builds_reserve_one_more_up_to_concurrency(self):
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        second = {**group, "running": 0}
        self.assertEqual(self.projected([group], 11, builds=2), 61)
        self.assertEqual(self.projected([group, second], 11, builds=2), 61)
        self.assertEqual(self.projected([group, second], 11, builds=3), 79)
        self.assertGreater(self.projected([group], 11, builds=2), 55)

    def test_only_a_main_push_wave_member_activates_the_push_reserve(self):
        push = {**PR, "workflow": DEV, "event": "push", "branch": "main", "running": 0}
        downstream = {**push, "event": "workflow_run", "workflow": DEPLOY_FAILURE, "running": 1}
        self.assertEqual(self.projected([push], 0, builds=2), 32)
        self.assertEqual(self.projected([downstream], 0, builds=2), 32)
        self.assertEqual(self.projected([{**push, "branch": "topic", "running": 1}], 0), 19)
        self.assertEqual(self.projected([{**push, "workflow": "unrelated", "running": 1}], 0), 19)
        self.assertEqual(self.projected([{**push, "repository": "example/other", "running": 1}], 0), 19)

    def test_at_and_over_cap_with_running_jobs_and_reserve_in_use(self):
        other = {**PR, "workflow": CI, "running": 3}
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        dev = {**PR, "workflow": DEV, "event": "push", "branch": "main", "running": 5}
        different_repository = {**group, "repository": "example/other", "running": 1}
        self.assertEqual(self.projected([other], 7), 28)
        self.assertEqual(self.projected([other, group, dev], 20), 55)
        self.assertEqual(self.projected([other, group, dev], 21), 56)
        self.assertGreater(self.projected([other, group, dev, different_repository], 21), 56)
        self.assertGreater(self.projected([group], 21, outstanding=4), 56)

    def test_same_workflow_has_independent_merge_group_and_main_push_reserves(self):
        build = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        group = {**build, "workflow": CODEQL, "running": 1}
        push = {**PR, "workflow": CODEQL, "event": "push", "branch": "main", "running": 1}
        self.assertEqual(self.projected([build, group, push], 0), 32)
        self.assertEqual(self.projected([build, {**group, "running": 3}, push], 0), 33)
        self.assertEqual(self.projected([build, group, {**push, "running": 3}], 0), 33)
        self.assertEqual(self.projected([build, group, {**push, "branch": "topic"}], 0), 33)

    def test_codeql_draws_from_its_own_merge_group_reserve(self):
        group = {**PR, "workflow": CODEQL, "event": "merge_group", "running": 2}
        push = {**PR, "workflow": CODEQL, "event": "push", "branch": "main", "running": 2}
        self.assertEqual(self.projected([group, push], 0), 32)
        self.assertEqual(self.projected([{**group, "running": 3}, push], 0), 33)
        second = {**group, "running": 1}
        self.assertEqual(self.projected([group, second, push], 0, builds=2), 33)
        builds = [{**group, "workflow": CI, "running": jobs} for jobs in (12, 0)]
        self.assertEqual(self.projected([*builds, group, second, push], 0, builds=2), 50)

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

    def test_launch_reservation_expiry_and_no_double_count(self):
        entry = {**PR, "admitted": 100, "planned": 11, "ignored": []}
        run = {**PR, "id": 12, "attempt": 1, "workflow": CI, "created": 101, "running": 6}
        self.assertEqual(gate.reservation_load([entry], [], 101), (11, [entry]))
        self.assertEqual(gate.reservation_load([entry], [run], 102), (5, [entry]))
        self.assertEqual(self.projected([run], 0, outstanding=5), 29)
        self.assertEqual(gate.reservation_load([entry], [], 100 + gate.LAUNCH_SECONDS), (0, []))
        self.assertEqual(gate.reservation_load([entry], [run], 300), (5, [entry]))
        self.assertEqual(gate.reservation_load([entry, entry], [run], 102)[0], 16)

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

    def test_no_private_wiring_literals(self):
        directory = Path(gate.__file__).parent
        for name in ("hosted_runner_admission.py", "hosted_runner_api.py", "hosted_job_window.py"):
            source = ast.parse((directory / name).read_text(encoding="utf-8"))
            for expr in ast.walk(source):
                if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                    self.assertNotRegex(expr.value, r"(?i)(?:[a-z]:[/\\]|\\\\[\w-]+\\|/(?:users|home)/)")
                    self.assertNotRegex(expr.value, r"(?i)https?://|\b(?:ghp|ghs|github_pat)_[a-z0-9_]{20,}")


class JobWindowTest(unittest.TestCase):
    def test_runner_timing_uses_first_attempt_and_keeps_wait_separate(self):
        start = report.utc("2026-01-01T10:00:00Z")
        end = start + timedelta(hours=1)
        created = "2026-01-01T10:59:50Z"
        first_start = "2026-01-01T11:00:05Z"
        gate_end = "2026-01-01T11:01:15Z"
        first = {"id": 1, "event": "pull_request", "created_at": created,
                 "run_started_at": "2026-01-01T11:00:01Z",
                 "updated_at": gate_end, "status": "completed", "conclusion": "success"}
        latest = {**first, "run_attempt": 2, "run_started_at": "2026-01-01T12:00:00Z"}
        jobs = [
            {"id": 11, "name": "Lint", "runner_id": 1, "created_at": "2026-01-01T11:00:02Z",
             "started_at": first_start, "completed_at": "2026-01-01T11:01:00Z",
             "status": "completed", "conclusion": "success"},
            {"id": 12, "name": "ci-gate", "runner_id": 1, "created_at": "2026-01-01T11:01:00Z",
             "started_at": "2026-01-01T11:01:06Z", "completed_at": gate_end,
             "status": "completed", "conclusion": "success"},
            {"id": 13, "name": "Skipped", "runner_id": None, "created_at": created,
             "started_at": created, "completed_at": created, "status": "completed", "conclusion": "skipped"},
        ]
        api = Mock(requests=0)
        api.get.return_value = first
        with patch.object(report, "LOOKBACK", timedelta(0)), \
             patch.object(report, "runs_created_between", return_value=[latest]), \
             patch.object(report, "rows", return_value=jobs) as read_jobs:
            result = report.combine([report.collect(api, REPO, start, end)])
        self.assertTrue(read_jobs.call_args.args[1].endswith("/attempts/1/jobs"))
        self.assertEqual(result["recorded_peak"], 0)
        coverage = {"unfinished_runs": 0, "unstarted_jobs": 0}
        self.assertEqual(result["runner_timing"]["pull_request"], {
            "runs": 1, "jobs_started": 2,
            "run_wait_seconds": {**coverage, "samples": 1, "p50": 15, "p90": 15},
            "job_wait_seconds": {**coverage, "samples": 2, "p50": 3, "p90": 6},
            "ci_gate_wall_seconds": {**coverage, "samples": 1, "p50": 85, "p90": 85},
            "ci_gate_run_seconds": {**coverage, "samples": 1, "p50": 70, "p90": 70},
        })
        self.assertEqual(result["runner_timing"]["merge_group"]["run_wait_seconds"],
                         {**coverage, "samples": 0, "p50": None, "p90": None})

    def test_unfinished_cohort_reports_pending_jobs_with_each_percentile(self):
        start = report.utc("2026-01-01T10:00:00Z")
        end = start + timedelta(hours=1)
        created = "2026-01-01T10:59:50Z"
        job_start = "2026-01-01T10:59:54Z"
        run = {"event": "pull_request", "created_at": created, "status": "in_progress", "conclusion": None}
        jobs = [
            {"id": 11, "name": "Lint", "runner_id": 1, "created_at": created,
             "started_at": job_start, "completed_at": None, "status": "in_progress", "conclusion": None},
            {"id": 12, "name": "ci-gate", "runner_id": None, "created_at": created,
             "started_at": created, "completed_at": None, "status": "queued", "conclusion": None},
        ]
        with patch.object(report, "overlapping_attempts", return_value=[("/attempts/1", 1, 1, run)]), \
             patch.object(report, "rows", return_value=jobs):
            result = report.combine([report.collect(Mock(requests=0), REPO, start, end)])
        coverage = {"unfinished_runs": 1, "unstarted_jobs": 1}
        self.assertEqual(result["runner_timing"]["pull_request"], {
            "runs": 1, "jobs_started": 1,
            "run_wait_seconds": {**coverage, "samples": 1, "p50": 4, "p90": 4},
            "job_wait_seconds": {**coverage, "samples": 1, "p50": 4, "p90": 4},
            "ci_gate_wall_seconds": {**coverage, "samples": 0, "p50": None, "p90": None},
            "ci_gate_run_seconds": {**coverage, "samples": 0, "p50": None, "p90": None},
        })

    def test_pull_request_peak_counts_overlapping_executions_once(self):
        start = report.utc("2026-01-01T10:00:00Z")
        end = start + timedelta(hours=1)
        run = {"event": "pull_request", "created_at": "2026-01-01T09:58:00Z", "conclusion": "success"}
        job = {"id": 11, "name": "Lint", "runner_id": 1, "started_at": "2026-01-01T09:59:00Z",
               "completed_at": "2026-01-01T10:08:00Z", "conclusion": "success"}
        rerun_job = {**job, "id": 23, "runner_id": 2, "started_at": "2026-01-01T10:08:00Z",
                     "completed_at": "2026-01-01T10:10:00Z"}
        group_job = {**rerun_job, "id": 31, "runner_id": 3, "started_at": "2026-01-01T10:01:00Z"}
        attempts = [
            ("/runs/1/attempts/1", 1, 1, run),
            ("/runs/1/attempts/2", 1, 2, run),
            ("/runs/2/attempts/1", 2, 1, {**run, "event": "merge_group"}),
        ]
        with patch.object(report, "overlapping_attempts", return_value=attempts), \
             patch.object(report, "rows", side_effect=[[job], [{**job, "id": 21}, rerun_job], [group_job]]):
            result = report.combine([report.collect(Mock(requests=0), REPO, start, end)])
        self.assertEqual(result["recorded_peak"], 2)
        self.assertEqual(result["pull_request_peak"], {"recorded_peak": 1, "same_second_upper_bound": 2})

    def test_peak_and_same_second_upper_bound(self):
        starts = Counter({0: 2, 5: 3, 10: 1})
        ends = Counter({5: 2, 10: 1, 15: 3})
        self.assertEqual(report.peak_overlap(starts, ends), (3, 5))

    def test_combined_peak_uses_overlapping_repositories(self):
        def result(starts, ends):
            return {"starts": starts, "ends": ends, "pr_starts": starts, "pr_ends": ends,
                    "cancelled_or_skipped": [], "attempts_examined": 1, "rest_requests": 5, "timings": []}

        left = result({"00:00": 1}, {"00:10": 1})
        right = result({"00:05": 2}, {"00:10": 2})
        combined = report.combine([left, right])
        self.assertEqual(combined["recorded_peak"], 3)
        self.assertEqual(combined["same_second_upper_bound"], 3)
        self.assertEqual(combined["pull_request_peak"], {"recorded_peak": 3, "same_second_upper_bound": 3})
        self.assertEqual(combined["rest_requests"], 10)


if __name__ == "__main__":
    unittest.main()
