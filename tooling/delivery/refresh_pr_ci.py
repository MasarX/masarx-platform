"""Refresh an open, ready pull request's merge ref and request PR CI.

Set CI_PARK_BRANCH to an existing branch distinct from CI_BASE_BRANCH (main
by default). The tool waits for active PR jobs to fit inside CAP (default 15)
after reserving PER_PR jobs (default 6). Use a caller authorized to change the
base and draft state, and refresh one batch at a time.
"""

import argparse
import os
import sys
import time
from urllib.parse import quote

import delivery_github as github


def job_count(repo):
    run_ids = {run["id"] for run in github.active_pr_runs(repo)}
    return sum(
        job["status"] != "completed"
        for run_id in run_ids
        for job in github.pages(f"{repo}/actions/runs/{run_id}/jobs?per_page=100", "jobs")
    )


def set_draft(node_id, draft):
    operation = "convertPullRequestToDraft" if draft else "markPullRequestReadyForReview"
    result = github.api("graphql", method="POST", payload={
        "query": f"mutation($id:ID!){{{operation}(input:{{pullRequestId:$id}}){{pullRequest{{isDraft}}}}}}",
        "variables": {"id": node_id},
    })
    if result["data"][operation]["pullRequest"]["isDraft"] is not draft:
        raise RuntimeError(f"{operation} did not read back")


def refresh(repo, pr, base, park):
    path = f"{repo}/pulls/{pr}"
    pull = github.api(path)
    if pull.get("auto_merge"):
        raise RuntimeError(f"#{pr} disable auto-merge before refreshing the merge ref")
    if pull["head"]["ref"] == park:
        raise RuntimeError(f"#{pr} park branch {park} matches the PR head branch")
    if pull["state"] != "open" or pull["draft"] or pull["base"]["ref"] != base:
        print(f"#{pr} SKIP expected an open, ready PR targeting {base}")
        return

    head = pull["head"]["sha"]
    try:
        parked = github.api(path, method="PATCH", payload={"base": park})
        if parked["base"]["ref"] != park:
            raise RuntimeError(f"#{pr} failed to park base on {park}")
        time.sleep(5)
    finally:
        current = github.api(path)
        if current["base"]["ref"] == park:
            restored = github.api(path, method="PATCH", payload={"base": base})
            if restored["base"]["ref"] != base:
                raise RuntimeError(f"#{pr} failed to restore base {base}")

    time.sleep(10)
    main = github.api(f"{repo}/branches/{quote(base, safe='')}")["commit"]["sha"]
    pull = github.api(path)
    if (pull["state"] != "open" or pull["draft"] or pull["base"]["ref"] != base
            or pull["head"]["sha"] != head):
        raise RuntimeError(f"#{pr} changed during refresh")
    merge = pull["merge_commit_sha"]
    parents = github.api(f"{repo}/git/commits/{merge}")["parents"] if merge else []
    if not parents or parents[0]["sha"] != main:
        print(f"#{pr} STALE merge ref for {base}={main[:8]}; no ready event")
        return

    node = pull["node_id"]
    set_draft(node, True)
    try:
        time.sleep(5)
    finally:
        set_draft(node, False)
    print(f"#{pr} ready draft=false merge={merge[:8]} on {base}={main[:8]}")


def self_check():
    from unittest.mock import patch

    path = "repos/example/project/pulls/5"
    ready = {
        "state": "open", "draft": False, "auto_merge": None,
        "base": {"ref": "main"}, "head": {"ref": "topic", "sha": "original"},
    }
    with patch.object(github, "api", return_value={**ready, "draft": True}) as lookup:
        refresh("repos/example/project", 5, "main", "park")
        lookup.assert_called_once_with(path)

    for pull, reason in (
        ({**ready, "auto_merge": {"merge_method": "squash"}}, "disable auto-merge"),
        ({**ready, "head": {**ready["head"], "ref": "park"}}, "matches the PR head branch"),
    ):
        with patch.object(github, "api", return_value=pull) as lookup:
            try:
                refresh("repos/example/project", 5, "main", "park")
            except RuntimeError as error:
                assert reason in str(error), str(error)
                lookup.assert_called_once_with(path)
            else:
                raise AssertionError(f"Expected refresh to refuse: {reason}")

    parked = {"base": {"ref": "park"}}
    with patch.object(github, "api", side_effect=[ready, parked, parked, ready]) as request:
        with patch.object(time, "sleep", side_effect=InterruptedError):
            try:
                refresh("repos/example/project", 5, "main", "park")
            except InterruptedError:
                request.assert_called_with(path, method="PATCH", payload={"base": "main"})
            else:
                raise AssertionError("the interrupted refresh must stop after restoring the base")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        self_check()
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr", nargs="+", type=github.positive_int)
    args = parser.parse_args()
    base = os.environ.get("CI_BASE_BRANCH", "main")
    park = os.environ.get("CI_PARK_BRANCH")
    if not park or park == base:
        parser.error("CI_PARK_BRANCH must name an existing branch distinct from CI_BASE_BRANCH")
    cap = github.positive_int(os.environ.get("CAP", "15"))
    per_pr = github.positive_int(os.environ.get("PER_PR", "6"))
    if per_pr > cap:
        parser.error("PER_PR must be at most CAP")
    repo = github.repository()
    github.api(f"{repo}/branches/{quote(park, safe='')}")
    for pr in args.pr:
        while (jobs := job_count(repo)) > cap - per_pr:
            print(f"#{pr} wait: {jobs} PR jobs running", flush=True)
            time.sleep(60)
        refresh(repo, pr, base, park)
