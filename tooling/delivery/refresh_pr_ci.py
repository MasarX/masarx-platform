"""Mark an open pull request ready on a fresh merge ref, starting PR CI.

Use this tool, not a bare ready mutation, for every ready-for-review event.
GitHub keeps a PR's test merge commit until its head or base changes, so a PR
that waits in draft while its target moves would start CI on an old target.
The tool checks the test merge commit's parents. Only when they are stale does
it change the base to CI_PARK_BRANCH and back. It marks the PR ready after the
parents are the current target tip and the PR head, and repeats if the target
moved while it did so. A ready PR is converted to draft first, so base changes
start no producer jobs. Stale parents after the bounded wait leave it draft.

Set CI_PARK_BRANCH to an existing branch distinct from CI_BASE_BRANCH (main
by default). The tool waits for active PR jobs to fit inside CAP (default 15)
after reserving PER_PR jobs (default 6). Use a caller authorized to change the
base and draft state, and refresh one batch at a time. It exits 1 unless every
PR was marked ready on a fresh merge ref.
"""

import argparse
import os
import sys
import time
from urllib.parse import quote

import delivery_github as github

MERGE_REF_ATTEMPTS = 7
MERGE_REF_POLL_SECONDS = 10
READY_ATTEMPTS = 3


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


def target_tip(repo, base):
    return github.api(f"{repo}/branches/{quote(base, safe='')}")["commit"]["sha"]


def fresh_merge(repo, pr, base, head, draft):
    """Return (pull, target) when the test merge has parents [target tip, head]."""
    pull = github.api(f"{repo}/pulls/{pr}")
    if (pull["state"] != "open" or pull["draft"] is not draft or pull["base"]["ref"] != base
            or pull["head"]["sha"] != head or pull["auto_merge"] is not None):
        raise RuntimeError(f"#{pr} changed during refresh")
    merge = pull["merge_commit_sha"]
    parents = github.api(f"{repo}/git/commits/{merge}")["parents"] if merge else []
    target = target_tip(repo, base)
    return (pull if [parent["sha"] for parent in parents] == [target, head] else None), target


def park_and_restore(repo, pr, base, park):
    path = f"{repo}/pulls/{pr}"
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


def refresh(repo, pr, base, park):
    pull = github.api(f"{repo}/pulls/{pr}")
    if pull["auto_merge"] is not None:
        raise RuntimeError(f"#{pr} disable auto-merge before refreshing the merge ref")
    if pull["head"]["ref"] == park:
        raise RuntimeError(f"#{pr} park branch {park} matches the PR head branch")
    if pull["state"] != "open" or pull["base"]["ref"] != base:
        print(f"#{pr} SKIP expected an open PR targeting {base}")
        return False

    head, draft, node = pull["head"]["sha"], pull["draft"], pull["node_id"]
    for _ in range(READY_ATTEMPTS):
        current, target = fresh_merge(repo, pr, base, head, draft)
        if current is None:
            # Change the base only in draft, where PR CI runs no producers.
            if not draft:
                set_draft(node, True)
                draft = True
            park_and_restore(repo, pr, base, park)
            for attempt in range(MERGE_REF_ATTEMPTS):
                if attempt:
                    time.sleep(MERGE_REF_POLL_SECONDS)
                current, target = fresh_merge(repo, pr, base, head, draft)
                if current is not None:
                    break
            else:
                print(f"#{pr} STALE merge ref for {base}={target[:8]} and head={head[:8]}"
                      " (check for a merge conflict); left draft, no ready event")
                return False
        elif not draft:
            set_draft(node, True)
            draft = True
            time.sleep(5)
        set_draft(node, False)
        draft = False
        # GitHub builds the event from the merge ref at the mutation. An unchanged
        # target means the new run tests the verified merge.
        if target_tip(repo, base) == target:
            print(f"#{pr} ready draft=false merge={current['merge_commit_sha'][:8]} on {base}={target[:8]}")
            return True
        print(f"#{pr} target moved while marking ready; refreshing again", flush=True)
    print(f"#{pr} MOVED target kept advancing after {READY_ATTEMPTS} ready events; run the tool again")
    return False


def self_check():
    from contextlib import redirect_stdout
    from io import StringIO
    from unittest.mock import call, patch

    repo = "repos/example/project"
    path = f"{repo}/pulls/5"
    target_path = f"{repo}/branches/main"
    ready = {
        "state": "open", "draft": False, "auto_merge": None, "node_id": "fixture",
        "base": {"ref": "main"}, "head": {"ref": "topic", "sha": "original"},
    }
    draft = {**ready, "draft": True}

    def snapshot(pull, merge, parents, target):
        """API responses for one fresh_merge read."""
        responses = [{**pull, "merge_commit_sha": merge}]
        if merge is not None:
            responses.append({"parents": [{"sha": parent} for parent in parents]})
        return responses + [{"commit": {"sha": target}}]

    def snapshot_calls(merge):
        return [call(path)] + ([call(f"{repo}/git/commits/{merge}")] if merge else []) + [call(target_path)]

    def run(responses, expected):
        with (patch.object(github, "api", side_effect=responses) as request,
              patch.object(time, "sleep") as sleep, patch(f"{__name__}.set_draft") as set_draft_mock,
              redirect_stdout(StringIO()) as output):
            assert refresh(repo, 5, "main", "park") is expected
        return request, sleep, set_draft_mock, output.getvalue()

    # Refusals and skips happen before any change.
    for pull, reason in (
        ({**ready, "auto_merge": {"merge_method": "squash"}}, "disable auto-merge"),
        ({**ready, "head": {**ready["head"], "ref": "park"}}, "matches the PR head branch"),
    ):
        with patch.object(github, "api", return_value=pull) as lookup:
            try:
                refresh(repo, 5, "main", "park")
            except RuntimeError as error:
                assert reason in str(error), str(error)
                lookup.assert_called_once_with(path)
            else:
                raise AssertionError(f"Expected refresh to refuse: {reason}")
    for pull in ({**draft, "state": "closed"}, {**draft, "base": {"ref": "release"}}):
        with patch.object(github, "api", return_value=pull) as lookup, redirect_stdout(StringIO()) as output:
            assert refresh(repo, 5, "main", "park") is False
            lookup.assert_called_once_with(path)
            assert "SKIP" in output.getvalue()

    # A draft whose merge ref is already fresh is marked ready without a base change.
    request, sleep, set_draft_mock, output = run(
        [draft] + snapshot(draft, "current", ["target", "original"], "target") + [{"commit": {"sha": "target"}}],
        True)
    assert request.call_args_list == [call(path)] + snapshot_calls("current") + [call(target_path)]
    assert set_draft_mock.call_args_list == [call("fixture", False)]
    sleep.assert_not_called()
    assert "ready draft=false merge=current on main=target" in output

    # A draft that waited while main moved (#2184): park, poll the merge parents, then mark ready.
    parked = {"base": {"ref": "park"}}
    stale_draft = snapshot(draft, "stale-base", ["previous", "original"], "target-new")
    request, sleep, set_draft_mock, output = run(
        [draft] + stale_draft + [parked, parked, draft]
        + snapshot(draft, None, None, "target-new")
        + snapshot(draft, "stale-head", ["target-new", "previous"], "target-new")
        + snapshot(draft, "current", ["target-new", "original"], "target-new")
        + [{"commit": {"sha": "target-new"}}],
        True)
    assert request.call_args_list == (
        [call(path)] + snapshot_calls("stale-base")
        + [call(path, method="PATCH", payload={"base": "park"}), call(path),
           call(path, method="PATCH", payload={"base": "main"})]
        + snapshot_calls(None) + snapshot_calls("stale-head") + snapshot_calls("current") + [call(target_path)])
    assert set_draft_mock.call_args_list == [call("fixture", False)]
    assert sleep.call_args_list == [call(5)] + [call(MERGE_REF_POLL_SECONDS)] * 2
    # The report shortens SHAs to eight characters.
    assert "ready draft=false merge=current on main=target-n\n" in output

    # A stale ready PR is converted to draft before its base changes, then marked ready again.
    request, sleep, set_draft_mock, output = run(
        [ready] + snapshot(ready, "stale-base", ["previous", "original"], "target-new") + [parked, parked, draft]
        + snapshot(draft, "current", ["target-new", "original"], "target-new") + [{"commit": {"sha": "target-new"}}],
        True)
    assert set_draft_mock.call_args_list == [call("fixture", True), call("fixture", False)]
    assert sleep.call_args_list == [call(5)]
    assert request.call_args_list[4] == call(path, method="PATCH", payload={"base": "park"})

    # A fresh ready PR needs no base change; the draft toggle starts the new run.
    request, sleep, set_draft_mock, output = run(
        [ready] + snapshot(ready, "current", ["target", "original"], "target") + [{"commit": {"sha": "target"}}],
        True)
    assert set_draft_mock.call_args_list == [call("fixture", True), call("fixture", False)]
    assert sleep.call_args_list == [call(5)]

    # The target moved between verification and the ready event: refresh again, then succeed.
    request, sleep, set_draft_mock, output = run(
        [draft] + snapshot(draft, "current", ["target", "original"], "target") + [{"commit": {"sha": "target-2"}}]
        + snapshot(ready, "current", ["target", "original"], "target-2") + [parked, parked, draft]
        + snapshot(draft, "fresh", ["target-2", "original"], "target-2") + [{"commit": {"sha": "target-2"}}],
        True)
    assert set_draft_mock.call_args_list == [call("fixture", False), call("fixture", True), call("fixture", False)]
    assert "target moved while marking ready" in output
    assert "ready draft=false merge=fresh on main=target-2" in output

    # A target that keeps moving stops after READY_ATTEMPTS ready events and reports MOVED.
    moving = []
    for attempt in range(READY_ATTEMPTS):
        pull = draft if attempt == 0 else ready
        moving += snapshot(pull, f"m{attempt}", [f"t{attempt}", "original"], f"t{attempt}")
        moving.append({"commit": {"sha": f"t{attempt + 1}"}})
    request, sleep, set_draft_mock, output = run([draft] + moving, False)
    assert set_draft_mock.call_count == 2 * READY_ATTEMPTS - 1
    assert "MOVED" in output

    # Parents that stay stale leave a draft PR draft, so no stale run starts.
    stale = snapshot(draft, "stale-head", ["target", "previous"], "target")
    request, sleep, set_draft_mock, output = run(
        [draft] + stale + [parked, parked, draft] + stale * MERGE_REF_ATTEMPTS, False)
    set_draft_mock.assert_not_called()
    assert request.call_count == 1 + 3 + 3 + 3 * MERGE_REF_ATTEMPTS
    assert sleep.call_args_list == [call(5)] + [call(MERGE_REF_POLL_SECONDS)] * (MERGE_REF_ATTEMPTS - 1)
    assert "STALE" in output and "left draft" in output
    stale_ready = snapshot(ready, "stale-head", ["target", "previous"], "target")
    request, sleep, set_draft_mock, output = run(
        [ready] + stale_ready + [parked, parked, draft] + stale * MERGE_REF_ATTEMPTS, False)
    assert set_draft_mock.call_args_list == [call("fixture", True)]
    assert "left draft" in output

    # An interrupted park still restores the original target.
    with patch.object(github, "api", side_effect=[draft] + stale + [parked, parked, draft]) as request:
        with patch.object(time, "sleep", side_effect=InterruptedError):
            try:
                refresh(repo, 5, "main", "park")
            except InterruptedError:
                request.assert_called_with(path, method="PATCH", payload={"base": "main"})
            else:
                raise AssertionError("the interrupted refresh must stop after restoring the base")

    # A changed head refuses before any ready event.
    changed = {**draft, "head": {**draft["head"], "sha": "new"}}
    with (patch.object(github, "api", side_effect=[draft] + stale + [parked, parked, draft, changed]),
          patch.object(time, "sleep"), patch(f"{__name__}.set_draft") as set_draft_mock):
        try:
            refresh(repo, 5, "main", "park")
        except RuntimeError as error:
            assert "changed during refresh" in str(error)
            set_draft_mock.assert_not_called()
        else:
            raise AssertionError("the refresh must refuse a changed PR head")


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
    all_ready = True
    for pr in args.pr:
        while (jobs := job_count(repo)) > cap - per_pr:
            print(f"#{pr} wait: {jobs} PR jobs running", flush=True)
            time.sleep(60)
        all_ready = refresh(repo, pr, base, park) and all_ready
    sys.exit(0 if all_ready else 1)
