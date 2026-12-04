"""Synthetic tests for workstation admission and hosted-job accounting."""

import ast
from collections import Counter
import json
import multiprocessing
from pathlib import Path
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
CODEQL = "./.github/workflows/codeql.yml"
DEPLOY_FAILURE = "./.github/workflows/dev-deploy-bug.yml"
MERGE_GROUP = {"buildWorkflow": CI, "workflows": {CI: 17, CODEQL: 2}, "perBuild": 19}
RESERVE = {DEV: 5, CI: 17, CODEQL: 2,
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

    def test_light_pull_request_fits_idle_pool(self):
        for builds in (1, 2):
            with self.subTest(builds=builds):
                self.assertEqual(self.projected([], 10, builds=builds), 29)
                projected = self.projected([], 11, builds=builds)
                self.assertEqual(projected, 30)
                self.assertLessEqual(projected, 55)

    def test_running_builds_reserve_one_more_up_to_concurrency(self):
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        second = {**group, "running": 0}
        self.assertEqual(self.projected([group], 11, builds=2), 76)
        self.assertEqual(self.projected([group, second], 11, builds=2), 76)
        self.assertEqual(self.projected([group, second], 11, builds=3), 95)
        self.assertGreater(self.projected([group], 11, builds=2), 55)

    def test_only_a_main_push_wave_member_activates_the_push_reserve(self):
        push = {**PR, "workflow": DEV, "event": "push", "branch": "main", "running": 0}
        downstream = {**push, "event": "workflow_run", "workflow": DEPLOY_FAILURE, "running": 1}
        self.assertEqual(self.projected([push], 0, builds=2), 46)
        self.assertEqual(self.projected([downstream], 0, builds=2), 46)
        self.assertEqual(self.projected([{**push, "branch": "topic", "running": 1}], 0), 20)
        self.assertEqual(self.projected([{**push, "workflow": "unrelated", "running": 1}], 0), 20)
        self.assertEqual(self.projected([{**push, "repository": "example/other", "running": 1}], 0), 20)

    def test_at_and_over_cap_with_running_jobs_and_reserve_in_use(self):
        other = {**PR, "workflow": CI, "running": 3}
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        dev = {**PR, "workflow": DEV, "event": "push", "branch": "main", "running": 5}
        different_repository = {**group, "repository": "example/other", "running": 1}
        self.assertEqual(self.projected([other], 7), 29)
        self.assertEqual(self.projected([other, group, dev], 6), 55)
        self.assertEqual(self.projected([other, group, dev], 7), 56)
        self.assertGreater(self.projected([other, group, dev, different_repository], 7), 56)
        self.assertGreater(self.projected([group], 10, outstanding=4), 56)

    def test_same_workflow_has_independent_merge_group_and_main_push_reserves(self):
        group = {**PR, "workflow": CI, "event": "merge_group", "running": 12}
        push = {**PR, "workflow": CI, "event": "push", "branch": "main", "running": 5}
        self.assertEqual(self.projected([group, push], 0), 46)
        self.assertEqual(self.projected([{**group, "running": 18}, push], 0), 47)
        self.assertEqual(self.projected([group, {**push, "running": 18}], 0), 47)
        self.assertEqual(self.projected([group, {**push, "branch": "topic"}], 0), 51)

    def test_codeql_draws_from_its_own_merge_group_reserve(self):
        group = {**PR, "workflow": CODEQL, "event": "merge_group", "running": 2}
        push = {**PR, "workflow": CODEQL, "event": "push", "branch": "main", "running": 2}
        self.assertEqual(self.projected([group, push], 0), 46)
        self.assertEqual(self.projected([{**group, "running": 3}, push], 0), 47)
        second = {**group, "running": 1}
        self.assertEqual(self.projected([group, second, push], 0, builds=2), 47)
        builds = [{**group, "workflow": CI, "running": jobs} for jobs in (12, 0)]
        self.assertEqual(self.projected([*builds, group, second, push], 0, builds=2), 65)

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
        self.assertEqual(self.projected([run], 0, outstanding=5), 30)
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
