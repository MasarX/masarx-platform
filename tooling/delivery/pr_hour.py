"""Use pr_hour.py YYYY-MM-DDTHH:00:00Z or pr_hour.py --self-check.

Print the median job overlap sampled per minute and exact recorded peak.
Consider runs created starting two hours before the requested hour and count
started, non-skipped jobs from all attempts. See delivery_github.py for settings.
"""

import argparse
from datetime import datetime, timedelta, timezone
import json
from statistics import median
import sys

import delivery_github as github


def utc(value):
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)


def metrics(intervals, start):
    samples = (start + timedelta(minutes=minute) for minute in range(60))
    per_minute = [sum(began <= sample < ended for began, ended in intervals) for sample in samples]
    events = [(began, 1) for began, _ in intervals] + [(ended, -1) for _, ended in intervals]
    active = peak = 0
    for _, change in sorted(events):
        active += change
        peak = max(peak, active)
    return median(per_minute), peak


def report(repo, hour):
    start = utc(hour)
    end = start + timedelta(hours=1)
    now = datetime.now(timezone.utc)
    since = start - timedelta(hours=2)
    bounds = f"{since:%Y-%m-%dT%H:%M:%SZ}..{end:%Y-%m-%dT%H:%M:%SZ}"
    runs = github.pages(f"{repo}/actions/runs?event=pull_request&per_page=100&created={bounds}", "workflow_runs")
    intervals = []
    for run in runs:
        if utc(run["updated_at"]) < start:
            continue
        jobs = github.pages(f"{repo}/actions/runs/{run['id']}/jobs?filter=all&per_page=100", "jobs")
        for job in jobs:
            if not job["started_at"] or job["conclusion"] == "skipped":
                continue
            began = max(start, utc(job["started_at"]))
            ended = min(end, utc(job["completed_at"]) if job["completed_at"] else now)
            if began < ended:
                intervals.append((began, ended))

    sampled_median, peak = metrics(intervals, start)
    return {
        "hour": hour,
        "runs_examined": len(runs),
        "jobs_in_hour": len(intervals),
        "median_per_minute": sampled_median,
        "peak": peak,
    }


def self_check():
    start = utc("2000-01-01T00:00:00Z")
    after_15 = start + timedelta(minutes=15)
    after_30 = start + timedelta(minutes=30)
    assert metrics([(start, after_30), (after_15, after_30)], start) == (0.5, 2)
    assert metrics([(start, after_15), (after_15, after_30)], start) == (0.5, 1)
    assert metrics([], start) == (0, 0)


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        self_check()
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hour", metavar="YYYY-MM-DDTHH:00:00Z")
    args = parser.parse_args()
    print(json.dumps(report(github.repository(), args.hour)))
