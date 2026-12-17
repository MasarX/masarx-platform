"""Synthetic tests for hosted-job accounting."""

import ast
from collections import Counter
from datetime import timedelta
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

import hosted_job_window as report


REPO = "example/project"


class JobWindowTest(unittest.TestCase):
    def test_no_private_wiring_literals(self):
        directory = Path(report.__file__).parent
        for name in ("hosted_runner_api.py", "hosted_job_window.py"):
            source = ast.parse((directory / name).read_text(encoding="utf-8"))
            for expr in ast.walk(source):
                if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
                    self.assertNotRegex(expr.value, r"(?i)(?:[a-z]:[/\\]|\\\\[\w-]+\\|/(?:users|home)/)")
                    self.assertNotRegex(expr.value, r"(?i)https?://|\b(?:ghp|ghs|github_pat)_[a-z0-9_]{20,}")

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
