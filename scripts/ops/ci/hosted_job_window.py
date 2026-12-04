"""Measure the combined hosted job overlap for one elapsed UTC hour."""

import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
from math import ceil
import sys

from hosted_runner_api import (
    ActionsAPI, FILTERED_RUN_LIMIT, PAGE_SIZE, REST_BUDGET, ReadUnavailable,
    read_with_app, repository_name, rows,
)


# GitHub documents 35 days per workflow run and a 30-day rerun window.
LOOKBACK = timedelta(days=65)
SECOND = timedelta(seconds=1)
ACTIONS_READER = "HOSTED_RUNNER_ACTIONS_READ_COMMAND"
TIMING_EVENTS = ("pull_request", "merge_group")


def utc(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def runs_created_between(api, path, start, end):
    bounds = f"{start:%Y-%m-%dT%H:%M:%SZ}..{end:%Y-%m-%dT%H:%M:%SZ}"
    first = api.get(path, created=bounds, per_page=PAGE_SIZE)
    if first["total_count"] < FILTERED_RUN_LIMIT:
        yield from rows(api, path, "workflow_runs", first, created=bounds)
        return
    if start == end:
        raise ReadUnavailable("Filtered GitHub results reach 1,000 for a single second")
    midpoint = start + SECOND * ((end - start) // SECOND // 2)
    yield from runs_created_between(api, path, start, midpoint)
    yield from runs_created_between(api, path, midpoint + SECOND, end)


def timing_cohort(run, attempt, start, end):
    return (
        attempt == 1 and run["event"] in TIMING_EVENTS
        and start <= utc(run["created_at"]) < end
    )


def elapsed_seconds(start, end):
    if start and end:
        seconds = int((utc(end) - utc(start)).total_seconds())
        if seconds >= 0:
            return seconds
    return None


def timing_sample(run, jobs):
    started = [job for job in jobs if job["runner_id"] and job["started_at"]
               and not job.get("runner_group_id")]
    first_start = min((job["started_at"] for job in started), default=None)
    gate_end = next((job["completed_at"] for job in started if job["name"] == "ci-gate"), None)
    return {
        "event": run["event"],
        "unfinished_runs": run["status"] != "completed",
        "unstarted_jobs": sum(
            job["status"] != "completed" and not job.get("runner_group_id")
            and not (job["runner_id"] and job["started_at"]) for job in jobs
        ),
        "run_wait_seconds": elapsed_seconds(run["created_at"], first_start),
        "job_wait_seconds": [elapsed_seconds(job.get("created_at"), job["started_at"]) for job in started],
        "ci_gate_wall_seconds": elapsed_seconds(run["created_at"], gate_end),
        "ci_gate_run_seconds": elapsed_seconds(first_start, gate_end),
    }


def percentiles(values, coverage):
    ordered = sorted(value for value in values if value is not None)
    count = len(ordered)
    return {**coverage, "samples": count,
            "p50": ordered[ceil(count * 0.5) - 1] if count else None,
            "p90": ordered[ceil(count * 0.9) - 1] if count else None}


def summarize_timings(samples):
    result = {}
    for event in TIMING_EVENTS:
        runs = [sample for sample in samples if sample["event"] == event]
        jobs = [wait for run in runs for wait in run["job_wait_seconds"]]
        coverage = {
            "unfinished_runs": sum(run["unfinished_runs"] for run in runs),
            "unstarted_jobs": sum(run["unstarted_jobs"] for run in runs),
        }
        result[event] = {
            "runs": len(runs),
            "jobs_started": len(jobs),
            "run_wait_seconds": percentiles((run["run_wait_seconds"] for run in runs), coverage),
            "job_wait_seconds": percentiles(jobs, coverage),
            "ci_gate_wall_seconds": percentiles((run["ci_gate_wall_seconds"] for run in runs), coverage),
            "ci_gate_run_seconds": percentiles((run["ci_gate_run_seconds"] for run in runs), coverage),
        }
    return result


def overlapping_attempts(api, path, start, end):
    cursor = start - LOOKBACK
    while cursor < end:
        through = min(end - SECOND, cursor + timedelta(days=1) - SECOND)
        for run in runs_created_between(api, path, cursor, through):
            if run["status"] == "completed" and utc(run["updated_at"]) < start:
                continue
            for attempt in range(1, run["run_attempt"] + 1):
                attempt_path = f"{path}/{run['id']}/attempts/{attempt}"
                record = run if attempt == run["run_attempt"] else api.get(attempt_path)
                began = record.get("run_started_at")
                if began and utc(began) >= end and not timing_cohort(record, attempt, start, end):
                    continue
                if record["status"] == "completed" and utc(record["updated_at"]) < start:
                    continue
                yield attempt_path, run["id"], attempt, record
        cursor = through + SECOND


def collect(api, repository, start, end):
    starts = Counter()
    ends = Counter()
    pr_starts = Counter()
    pr_ends = Counter()
    seen_jobs = set()
    outcomes = []
    timings = []
    attempts = 0
    path = f"/repos/{repository}/actions/runs"
    for attempt_path, run_id, attempt, run in overlapping_attempts(api, path, start, end):
        attempts += 1
        identity = {"repository": repository, "run_id": run_id, "attempt": attempt}
        if run["conclusion"] == "cancelled" and start <= utc(run["updated_at"]) < end:
            outcomes.append({**identity, "conclusion": "cancelled"})
        jobs = rows(api, attempt_path + "/jobs", "jobs")
        if timing_cohort(run, attempt, start, end):
            timings.append(timing_sample(run, jobs))
        for job in jobs:
            # GitHub-hosted jobs report runner group 0; skip jobs placed in any other group.
            if (job.get("runner_group_id") or 0) > 0:
                continue
            completed = utc(job["completed_at"]) if job["completed_at"] else None
            if job["conclusion"] in {"cancelled", "skipped"} and (completed is None or start <= completed < end):
                outcomes.append({**identity, "job_id": job["id"], "conclusion": job["conclusion"]})
            if not job["runner_id"]:
                continue
            began = utc(job["started_at"])
            if completed and completed < began:
                raise ReadUnavailable("a job has reversed timestamps")
            if began < end and (completed is None or completed >= start):
                # Partial reruns copy earlier jobs under new job IDs.
                execution = (run_id, job["name"], job["runner_id"], began)
                if execution in seen_jobs:
                    continue
                seen_jobs.add(execution)
                window_start = max(start, began).isoformat()
                window_end = min(end, completed or end).isoformat()
                starts[window_start] += 1
                ends[window_end] += 1
                if run["event"] == "pull_request":
                    pr_starts[window_start] += 1
                    pr_ends[window_end] += 1
    return {"starts": starts, "ends": ends, "pr_starts": pr_starts, "pr_ends": pr_ends,
            "cancelled_or_skipped": outcomes, "attempts_examined": attempts,
            "rest_requests": api.requests, "timings": timings}


def peak_overlap(starts, ends):
    active = peak = upper = 0
    for at in sorted(starts.keys() | ends.keys()):
        # REST cannot order starts and finishes within one second.
        upper = max(upper, active + starts[at])
        active += starts[at] - ends[at]
        peak = max(peak, active)
    return peak, upper


def combine(reports):
    starts = Counter()
    ends = Counter()
    pr_starts = Counter()
    pr_ends = Counter()
    outcomes = []
    timings = []
    attempts = requests = 0
    for report in reports:
        starts.update(report["starts"])
        ends.update(report["ends"])
        pr_starts.update(report["pr_starts"])
        pr_ends.update(report["pr_ends"])
        outcomes.extend(report["cancelled_or_skipped"])
        timings.extend(report["timings"])
        attempts += report["attempts_examined"]
        requests += report["rest_requests"]
    peak, upper = peak_overlap(starts, ends)
    pr_peak, pr_upper = peak_overlap(pr_starts, pr_ends)
    return {"recorded_peak": peak, "same_second_upper_bound": upper, "attempts_examined": attempts,
            "pull_request_peak": {"recorded_peak": pr_peak, "same_second_upper_bound": pr_upper},
            "rest_requests": requests, "cancelled_or_skipped": outcomes,
            "runner_timing": summarize_timings(timings),
            "cap_attribution": "unknown" if outcomes else "no cancelled or skipped outcomes observed"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hour_start", type=utc, help="UTC YYYY-MM-DDTHH:MM:SSZ")
    parser.add_argument("repositories", nargs="+", type=repository_name, help="all OWNER/REPO values in scope")
    args = parser.parse_args()
    start = args.hour_start
    end = start + timedelta(hours=1)
    if end > datetime.now(timezone.utc):
        parser.error("the full hour must have elapsed")
    reports = []
    remaining = REST_BUDGET
    for repo in dict.fromkeys(args.repositories):
        if remaining <= 0:
            raise ReadUnavailable("REST request budget exhausted")
        report = read_with_app(ACTIONS_READER, repo, __file__, "collect", repo,
                               start.strftime("%Y-%m-%dT%H:%M:%SZ"), str(remaining))
        remaining -= report["rest_requests"]
        reports.append(report)
    print(json.dumps({"hour_start": start.isoformat(), "hour_end": end.isoformat(), **combine(reports)}, indent=2))


if __name__ == "__main__":
    try:
        if len(sys.argv) == 5 and sys.argv[1] == "collect":
            start = utc(sys.argv[3])
            api = ActionsAPI(int(sys.argv[4]))
            available = api.get("/rate_limit")["resources"]["core"]["remaining"]
            api.limit = min(api.limit, api.requests + available)
            print(json.dumps(collect(api, repository_name(sys.argv[2]), start, start + timedelta(hours=1))))
        else:
            main()
    except (ReadUnavailable, KeyError, TypeError, ValueError) as error:
        print(json.dumps({"status": "INCOMPLETE", "reason": str(error)}), file=sys.stderr)
        sys.exit(1)
