"""Synthetic tests for workstation admission and hosted-job accounting."""

import ast
from collections import Counter
import json
import multiprocessing
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

import hosted_job_window as report
import hosted_runner_admission as gate
import hosted_runner_api as rest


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

    def test_no_private_wiring_literals(self):
        directory = Path(gate.__file__).parent
        for name in ("hosted_runner_admission.py", "hosted_runner_api.py", "hosted_job_window.py"):
            source = ast.parse((directory / name).read_text(encoding="utf-8"))
            for expr in ast.walk(source):
                if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                    self.assertNotRegex(expr.value, r"(?i)(?:[a-z]:[/\\]|\\\\[\w-]+\\|/(?:users|home)/)")
                    self.assertNotRegex(expr.value, r"(?i)https?://|\b(?:ghp|ghs|github_pat)_[a-z0-9_]{20,}")


class StatusPaginationTest(unittest.TestCase):
    path = f"/repos/{REPO}/actions/runs"

    def page(self, total, *ids, status="waiting"):
        return {"total_count": total, "workflow_runs": [
            {"id": run_id, "status": status, "run_attempt": 1, "event": "pull_request",
             "head_branch": "topic", "head_sha": "a" * 40, "path": CI,
             "created_at": "2026-12-02T15:00:00Z"}
            for run_id in ids
        ]}

    def test_contradictory_empty_status_is_read_once_more(self):
        api = Mock()
        api.get.side_effect = [self.page(1), self.page(0)]
        self.assertEqual(gate.active_status_rows(api, self.path, "in_progress"), [])
        self.assertEqual(api.get.call_count, 2)
        self.assertEqual(api.get.call_args_list[0], api.get.call_args_list[1])

    def test_empty_first_read_does_not_repeat(self):
        api = Mock()
        api.get.return_value = self.page(0)
        self.assertEqual(gate.active_status_rows(api, self.path, "queued"), [])
        api.get.assert_called_once()

    def test_second_page_drift_discards_the_first_collection(self):
        api = Mock()
        api.get.side_effect = [
            self.page(101, *range(1, 101)), self.page(100, 101),
            self.page(102, *range(201, 301)), self.page(102, 301, 302),
        ]
        result = gate.active_status_rows(api, self.path, "waiting")
        self.assertEqual([row["id"] for row in result], list(range(201, 303)))
        self.assertEqual([args.kwargs.get("page") for args in api.get.call_args_list], [None, 2, None, 2])

    def test_status_mismatch_on_later_page_rereads_only_that_listing(self):
        api = Mock()
        api.get.side_effect = [
            self.page(0), self.page(0), self.page(0), self.page(0),
            self.page(101, *range(1, 101), status="in_progress"),
            self.page(101, 101, status="completed"),
            self.page(1, 201, status="in_progress"),
            {"total_count": 1, "jobs": [{"id": 501, "status": "in_progress", "runner_group_id": 0}]},
        ]
        result = gate.active_runs(api, REPO)
        self.assertEqual([(row["id"], row["running"]) for row in result], [(201, 1)])
        calls = api.get.call_args_list
        self.assertEqual([c.kwargs.get("status") for c in calls], [*gate.ACTIVE_STATUSES, "in_progress",
                                                                  "in_progress", None])
        self.assertEqual(calls[4], calls[6])
        self.assertEqual(calls[5].kwargs["page"], 2)
        self.assertEqual(calls[7].args[0], f"{self.path}/201/attempts/1/jobs")

    def test_persistent_status_mismatch_holds_admission(self):
        api = Mock()
        api.get.side_effect = [self.page(1, 101, status="completed"), self.page(1, 201, status="queued")]
        last_good = {"cap": 55, "runs": []}
        state = {"attempted_at": 100, "snapshot": last_good, "refresh_error": None}
        with patch.object(gate.time, "time", return_value=130):
            self.assertIsNone(gate.current_snapshot(
                state, 130, lambda: gate.active_runs(api, REPO), lambda: None
            ))
        self.assertIs(state["snapshot"], last_good)
        self.assertIn("status does not match", state["refresh_error"])
        self.assertEqual(api.get.call_count, 2)
        self.assertEqual(api.get.call_args_list[0], api.get.call_args_list[1])

    def test_persistent_inconsistency_keeps_last_good_snapshot_for_diagnostics(self):
        api = Mock()
        api.get.side_effect = [self.page(1), self.page(2)]
        last_good = {"cap": 55, "runs": []}
        state = {"attempted_at": 100, "snapshot": last_good, "refresh_error": None}
        with patch.object(gate.time, "time", return_value=130):
            self.assertIsNone(gate.current_snapshot(
                state, 130, lambda: gate.active_status_rows(api, self.path, "requested"), lambda: None
            ))
        self.assertIs(state["snapshot"], last_good)
        self.assertIn("incomplete", state["refresh_error"])
        self.assertEqual(api.get.call_count, 2)

    def test_filtered_limit_and_cancellation_do_not_replay(self):
        api = Mock()
        api.get.return_value = self.page(gate.FILTERED_RUN_LIMIT)
        with self.assertRaisesRegex(gate.ReadUnavailable, "filtered REST limit"):
            gate.active_status_rows(api, self.path, "pending")
        api.get.assert_called_once()

        api.reset_mock()
        api.get.side_effect = [self.page(1), KeyboardInterrupt]
        with self.assertRaises(KeyboardInterrupt):
            gate.active_status_rows(api, self.path, "pending")
        self.assertEqual(api.get.call_count, 2)


    def test_duplicate_id_across_pages_is_not_complete(self):
        api = Mock()
        first = self.page(101, *range(1, 101))
        api.get.side_effect = [first, self.page(101, 100)]
        with self.assertRaisesRegex(gate.ReadUnavailable, "duplicate row identity"):
            rest.rows(api, self.path, "workflow_runs", status="pending")
        self.assertEqual(api.get.call_count, 2)

    def test_consistency_read_cannot_overrun_deadline_or_request_budget(self):
        for budget, deadline, reason in ((3, 10.1, "deadline expired"), (1, 20, "budget exhausted")):
            with self.subTest(reason=reason), patch.dict(os.environ, {"GH_TOKEN": "synthetic"}), \
                    patch.object(rest, "HTTPSConnection") as connect, \
                    patch.object(rest.time, "monotonic", return_value=10), patch.object(rest.time, "sleep"):
                api = rest.ActionsAPI(budget=budget, deadline=deadline)
                response = connect.return_value.getresponse.return_value
                response.status = 200
                response.getheader.return_value = None
                response.read.return_value = json.dumps(self.page(1)).encode()
                with self.assertRaisesRegex(gate.ReadUnavailable, reason):
                    gate.active_status_rows(api, self.path, "in_progress")
                connect.return_value.request.assert_called_once()
                self.assertEqual(api.requests, 1)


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
