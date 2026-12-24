"""Synthetic tests for hosted runner scheduling and hosted-job accounting."""

import ast
from collections import Counter
from datetime import timedelta
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

import hosted_job_window as report


REPO = "example/project"
ROOT = Path(__file__).resolve().parents[3]
PLANNER = ROOT / "scripts" / "ci-hosted" / "hosted-workflow-budget.cjs"
MAIN_PUSH = ("codeql", "warm-ci-npm-cache", "main-fast-guard", "privacy-on-push", "pr-hygiene")
# Settings the retired cross-run controller read. None of them may change or hold a plan.
LEGACY_SETTINGS = ("HOSTED_RUNNER_JOB_CAP", "HOSTED_RUNNER_CACHE_DIR", "HOSTED_RUNNER_RESERVE_SOURCE_DIR",
                   "HOSTED_RUNNER_REPOSITORIES", "HOSTED_RUNNER_CAP_REPOSITORY",
                   "HOSTED_RUNNER_VARIABLE_READ_COMMAND", "HOSTED_RUNNER_ACTIONS_READ_COMMAND")
# Every caller must reach Git inside the planner before any caller may continue, so a cross-run
# lock or serialized queue in the planner deadlocks here and fails instead of passing by timing.
RENDEZVOUS_GIT = """#!/bin/sh
if [ "$1" = archive ]; then
  : > "$RENDEZVOUS_DIR/$$"
  tries=0
  until [ "$(ls "$RENDEZVOUS_DIR" | wc -l)" -ge "$RENDEZVOUS_CALLERS" ]; do
    tries=$((tries + 1))
    [ "$tries" -le 300 ] || exit 97
    sleep 0.01
  done
fi
exec "$RENDEZVOUS_REAL_GIT" "$@"
"""
READ_TRAP = """#!/bin/sh
echo "$0 $*" >> "$TRAP_LOG"
exit 1
"""


def git(cwd, *args):
    return subprocess.run(["git", "-c", "remote.origin.promisor=false", *args], cwd=cwd, check=True,
                          capture_output=True, text=True, timeout=10).stdout.strip()


def workflow(name, event, width=1, matrix_extra=""):
    lines = [f"name: {name}", f"'on': [{event}]", "jobs:", "  work:", "    runs-on: ubuntu-latest"]
    if width > 1 or matrix_extra:
        lines += ["    strategy:", "      matrix:", f"        leg: {list(range(1, width + 1))}"]
        lines += [f"        {matrix_extra}"] if matrix_extra else []
    return "\n".join(lines + ["    steps:", "      - run: 'true'"]) + "\n"


def commit(directory, files, message):
    folder = directory / ".github" / "workflows"
    folder.mkdir(parents=True, exist_ok=True)
    for name, text in files.items():
        (folder / f"{name}.yml").write_text(text, encoding="utf-8")
    git(directory, "add", "-A")
    git(directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "-c", "commit.gpgSign=false", "commit", "--quiet", "--no-verify", "-m", message)
    return git(directory, "rev-parse", "HEAD")


def synthetic_repository(directory, reserve, planned, ci_extra=""):
    """Return (candidate, main) SHAs. The candidate also widens its own main guard, which the reserve must ignore."""
    directory.mkdir()
    git(directory, "init", "--quiet")
    files = {name: workflow(name, "push") for name in MAIN_PUSH}
    files.update({"main-fast-guard": workflow("main-fast-guard", "push", reserve),
                  "deploy": workflow("deploy", "workflow_dispatch"), "ci": workflow("ci", "pull_request")})
    main = commit(directory, files, "Synthetic main")
    files.update({"main-fast-guard": workflow("main-fast-guard", "push", reserve + 7),
                  "ci": workflow("ci", "pull_request", planned, ci_extra)})
    return commit(directory, files, "Synthetic candidate"), main


def expected_plan(reserve, planned):
    widths = {name: 1 for name in MAIN_PUSH}
    widths["main-fast-guard"] = reserve
    return {"planned": planned, "reserve": {f"./.github/workflows/{name}.yml": width for name, width in widths.items()},
            "downstream": []}


def clean_environment(**extra):
    environment = {key: value for key, value in os.environ.items() if key not in LEGACY_SETTINGS}
    return {**environment, **extra}


def plan_command(directory, *args):
    return ["node", str(PLANNER), *args], {"cwd": directory, "capture_output": True, "text": True}


class SchedulingContractTest(unittest.TestCase):
    """Independent operations plan alone: no cross-run cap, cache, lock, reservation or variable read."""

    def setUp(self):
        self.temporary = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.temporary, True)

    def run_plan(self, directory, *args, env=None):
        command, options = plan_command(directory, *args)
        return subprocess.run(command, env=env or clean_environment(), timeout=30, **options)

    def legacy_state(self, bin_directory):
        """Install every retired control in its worst state: held lock, saturated snapshot and reservations."""
        cache = self.temporary / "legacy-cache"
        cache.mkdir()
        (cache / "state.json").write_text(json.dumps({
            "attempted_at": 0, "refresh_error": None,
            "snapshot": {"cap": 1, "runs": [{"repository": REPO, "event": "pull_request", "running": 500}]},
            "reservations": [{"repository": REPO, "admitted": 0, "planned": 500, "ignored": []}],
        }), encoding="utf-8")
        lock = (cache / "state.lock").open("w")
        self.addCleanup(lock.close)
        fcntl.flock(lock, fcntl.LOCK_EX)
        trap = bin_directory / "gh"
        trap.write_text(READ_TRAP, encoding="utf-8")
        trap.chmod(0o755)
        reads = json.dumps([str(trap), "{owner}", "{repo}"])
        return cache, {"HOSTED_RUNNER_CACHE_DIR": str(cache), "HOSTED_RUNNER_REPOSITORIES": json.dumps([REPO]),
                       "HOSTED_RUNNER_CAP_REPOSITORY": REPO, "HOSTED_RUNNER_VARIABLE_READ_COMMAND": reads,
                       "HOSTED_RUNNER_ACTIONS_READ_COMMAND": reads, "TRAP_LOG": str(self.temporary / "reads.log")}

    def test_concurrent_independent_callers_get_isolated_plans_under_unrelated_pressure(self):
        bin_directory = self.temporary / "bin"
        rendezvous = self.temporary / "rendezvous"
        bin_directory.mkdir()
        rendezvous.mkdir()
        shim = bin_directory / "git"
        shim.write_text(RENDEZVOUS_GIT, encoding="utf-8")
        shim.chmod(0o755)
        cache, legacy = self.legacy_state(bin_directory)
        before = {path.name: path.read_bytes() for path in cache.iterdir()}

        # The unrelated caller runs a full-width plan on another repository at the same time.
        pressure = self.temporary / "pressure"
        pressure_shas = synthetic_repository(pressure, 20, 22)
        callers = [("pressure", pressure, pressure_shas, expected_plan(20, 22), "55")]
        # Absent, empty, zero and malformed legacy caps must neither hold nor change a valid plan.
        for index, cap in enumerate((None, "", "0", "five")):
            directory = self.temporary / f"caller-{index}"
            callers.append((f"caller-{index}", directory, synthetic_repository(directory, 3 + index, 2 + index),
                            expected_plan(3 + index, 2 + index), cap))

        shared = {**legacy, "PATH": f"{bin_directory}{os.pathsep}{os.environ['PATH']}",
                  "HOSTED_RUNNER_RESERVE_SOURCE_DIR": str(pressure), "RENDEZVOUS_DIR": str(rendezvous),
                  "RENDEZVOUS_CALLERS": str(len(callers)), "RENDEZVOUS_REAL_GIT": shutil.which("git")}
        processes = []
        try:
            for name, directory, (candidate, main), _, cap in callers:
                command, options = plan_command(directory, candidate, main, "pull_request")
                environment = clean_environment(**shared, **({} if cap is None else {"HOSTED_RUNNER_JOB_CAP": cap}))
                processes.append((name, subprocess.Popen(
                    command, env=environment, cwd=options["cwd"], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    text=True)))
            results = {name: (process.communicate(timeout=30), process.returncode) for name, process in processes}
        finally:
            for _, process in processes:
                if process.poll() is None:
                    process.kill()
                    process.wait()

        self.assertGreaterEqual(len(list(rendezvous.iterdir())), len(callers), "callers did not overlap")
        for name, directory, (candidate, main), expected, _ in callers:
            with self.subTest(caller=name):
                (output, error), code = results[name]
                self.assertEqual(code, 0, error)
                self.assertEqual(json.loads(output), expected)
                # The same plan comes back when the caller runs alone with no legacy settings.
                alone = self.run_plan(directory, candidate, main, "pull_request")
                self.assertEqual(alone.returncode, 0, alone.stderr)
                self.assertEqual(json.loads(alone.stdout), expected)
        self.assertFalse((self.temporary / "reads.log").exists(), "a caller read a variable or the Actions API")
        self.assertEqual({path.name: path.read_bytes() for path in cache.iterdir()}, before,
                         "a caller wrote a shared cache, queue or reservation")

    def test_invalid_plans_are_refused_whatever_the_legacy_cap(self):
        directory = self.temporary / "invalid"
        candidate, main = synthetic_repository(directory, 2, 3, "include: [{leg: 9}]")
        unknown = "f" * 40
        cases = {
            "short sha": ((candidate[:12], main, "pull_request"), r"Expected candidate SHA"),
            "missing event": ((candidate, main), r"Expected candidate SHA"),
            "unsafe workflow name": ((candidate, main, "pull_request", "../ci.yml"), r"Expected candidate SHA"),
            "unknown commit": ((unknown, main, "pull_request"), r"(?i)not a valid object name|not a tree object"),
            "no matching workflow": ((main, main, "merge_group"), r"No workflow matches the requested event"),
            "matrix include": ((candidate, main, "pull_request"), r"include can add jobs"),
        }
        for cap in (None, "55", "100000"):
            environment = clean_environment(**({} if cap is None else {"HOSTED_RUNNER_JOB_CAP": cap}))
            for name, (args, message) in cases.items():
                with self.subTest(case=name, cap=cap):
                    result = self.run_plan(directory, *args, env=environment)
                    self.assertNotEqual(result.returncode, 0, result.stdout)
                    self.assertRegex(result.stderr, message)
                    self.assertEqual(result.stdout, "")

    def test_no_cross_run_admission_path_remains(self):
        tracked = subprocess.run(
            ["git", "grep", "-l", "-F", *[item for name in LEGACY_SETTINGS[:3] for item in ("-e", name)],
             "--", ".", f":!{Path(__file__).resolve().relative_to(ROOT).as_posix()}"],
            cwd=ROOT, capture_output=True, text=True, timeout=30)
        self.assertIn(tracked.returncode, (0, 1), tracked.stderr)
        self.assertEqual(tracked.stdout.split(), [])
        self.assertFalse((ROOT / "scripts" / "ops" / "ci" / "hosted_runner_admission.py").exists())


class JobWindowTest(unittest.TestCase):
    def test_no_private_wiring_literals(self):
        directory = Path(report.__file__).parent
        modules = sorted(path.name for path in directory.glob("*.py") if not path.name.endswith("_tests.py"))
        # Both checks cover every remaining Python module beside the reporter, not a fixed list.
        self.assertLessEqual({"hosted_runner_api.py", "hosted_job_window.py"}, set(modules))
        for name in modules:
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
