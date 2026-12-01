"""Measure the combined hosted job overlap for one elapsed UTC hour."""

import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import json
import sys

from hosted_runner_api import (
    ActionsAPI, FILTERED_RUN_LIMIT, PAGE_SIZE, REST_BUDGET, ReadUnavailable,
    read_with_app, repository_name, rows,
)


# GitHub documents 35 days per workflow run and a 30-day rerun window.
LOOKBACK = timedelta(days=65)
SECOND = timedelta(seconds=1)
ACTIONS_READER = "HOSTED_RUNNER_ACTIONS_READ_COMMAND"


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
                if began and utc(began) >= end:
                    continue
                if record["status"] == "completed" and utc(record["updated_at"]) < start:
                    continue
                yield attempt_path, run["id"], attempt, record
        cursor = through + SECOND


def collect(api, repository, start, end):
    starts = Counter()
    ends = Counter()
    outcomes = []
    attempts = 0
    path = f"/repos/{repository}/actions/runs"
    for attempt_path, run_id, attempt, run in overlapping_attempts(api, path, start, end):
        attempts += 1
        identity = {"repository": repository, "run_id": run_id, "attempt": attempt}
        if run["conclusion"] == "cancelled" and start <= utc(run["updated_at"]) < end:
            outcomes.append({**identity, "conclusion": "cancelled"})
        for job in rows(api, attempt_path + "/jobs", "jobs"):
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
                starts[max(start, began).isoformat()] += 1
                ends[min(end, completed or end).isoformat()] += 1
    return {"starts": starts, "ends": ends, "cancelled_or_skipped": outcomes,
            "attempts_examined": attempts, "rest_requests": api.requests}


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
    outcomes = []
    attempts = requests = 0
    for report in reports:
        starts.update(report["starts"])
        ends.update(report["ends"])
        outcomes.extend(report["cancelled_or_skipped"])
        attempts += report["attempts_examined"]
        requests += report["rest_requests"]
    peak, upper = peak_overlap(starts, ends)
    return {"recorded_peak": peak, "same_second_upper_bound": upper, "attempts_examined": attempts,
            "rest_requests": requests, "cancelled_or_skipped": outcomes,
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
