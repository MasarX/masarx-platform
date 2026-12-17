"""Refresh an open, ready pull request's merge ref and request PR CI.

Set CI_PARK_BRANCH to an existing branch distinct from CI_BASE_BRANCH (main
by default). Use a caller authorized to change the base and draft state, and
refresh one batch at a time.
"""

import argparse
import os
import sys
import time
from urllib.parse import quote

import delivery_github as github

MERGE_REF_ATTEMPTS = 7
MERGE_REF_POLL_SECONDS = 10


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
    if pull["auto_merge"] is not None:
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

    target_path = f"{repo}/branches/{quote(base, safe='')}"
    for attempt in range(MERGE_REF_ATTEMPTS):
        if attempt:
            time.sleep(MERGE_REF_POLL_SECONDS)
        pull = github.api(path)
        if (pull["state"] != "open" or pull["draft"] or pull["base"]["ref"] != base
                or pull["head"]["sha"] != head or pull["auto_merge"] is not None):
            raise RuntimeError(f"#{pr} changed during refresh")
        merge = pull["merge_commit_sha"]
        parents = github.api(f"{repo}/git/commits/{merge}")["parents"] if merge else []
        target = github.api(target_path)["commit"]["sha"]
        if [parent["sha"] for parent in parents] == [target, head]:
            break
    else:
        print(f"#{pr} STALE merge ref for {base}={target[:8]} and head={head[:8]}; no ready event")
        return

    node = pull["node_id"]
    set_draft(node, True)
    try:
        time.sleep(5)
    finally:
        set_draft(node, False)
    print(f"#{pr} ready draft=false merge={merge[:8]} on {base}={target[:8]}")


def self_check():
    from contextlib import redirect_stderr, redirect_stdout
    from io import StringIO
    from unittest.mock import call, patch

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

    repo = "repos/example/project"
    target_path = f"{repo}/branches/main"
    park_and_restore = [ready, parked, parked, ready]
    snapshots = [
        ({**ready, "merge_commit_sha": None}, None, "target-old"),
        ({**ready, "merge_commit_sha": "stale-base"}, ["previous", "original"], "target-old"),
        ({**ready, "merge_commit_sha": "stale-head"}, ["target-old", "previous"], "target-old"),
        ({**ready, "merge_commit_sha": "current", "node_id": "fixture"}, ["target-new", "original"], "target-new"),
    ]

    def snapshots_to_responses(snapshots):
        for pull, parents, target in snapshots:
            yield pull
            if parents is not None:
                yield {"parents": [{"sha": parent} for parent in parents]}
            yield {"commit": {"sha": target}}

    with (patch.object(github, "api", side_effect=park_and_restore + list(snapshots_to_responses(snapshots))) as request,
          patch.object(time, "sleep") as sleep, patch(f"{__name__}.set_draft") as draft,
          redirect_stdout(StringIO()) as output):
        refresh(repo, 5, "main", "park")
        draft.assert_has_calls([call("fixture", True), call("fixture", False)])
        assert draft.call_count == 2
        assert request.call_args_list[4:] == [
            call(path), call(target_path),
            call(path), call(f"{repo}/git/commits/stale-base"), call(target_path),
            call(path), call(f"{repo}/git/commits/stale-head"), call(target_path),
            call(path), call(f"{repo}/git/commits/current"), call(target_path),
        ]
        assert sleep.call_args_list == [call(5)] + [call(MERGE_REF_POLL_SECONDS)] * 3 + [call(5)]
        assert "ready draft=false merge=current" in output.getvalue()

    stale = [snapshots[2]] * MERGE_REF_ATTEMPTS
    with (patch.object(github, "api", side_effect=park_and_restore + list(snapshots_to_responses(stale))) as request,
          patch.object(time, "sleep") as sleep, patch(f"{__name__}.set_draft") as draft,
          redirect_stdout(StringIO()) as output):
        refresh(repo, 5, "main", "park")
        draft.assert_not_called()
        assert request.call_count == len(park_and_restore) + 3 * MERGE_REF_ATTEMPTS
        assert sleep.call_args_list == [call(5)] + [call(MERGE_REF_POLL_SECONDS)] * (MERGE_REF_ATTEMPTS - 1)
        assert "STALE" in output.getvalue()

    changed = {**ready, "head": {**ready["head"], "sha": "new"}}
    with (patch.object(github, "api", side_effect=park_and_restore + [changed]),
          patch.object(time, "sleep"), patch(f"{__name__}.set_draft") as draft):
        try:
            refresh(repo, 5, "main", "park")
        except RuntimeError as error:
            assert "changed during refresh" in str(error)
            draft.assert_not_called()
        else:
            raise AssertionError("the refresh must refuse a changed PR head")

    assert not hasattr(sys.modules[__name__], "job_count")
    with (patch.dict(os.environ, {"CI_BASE_BRANCH": "main", "CI_PARK_BRANCH": "park", "CAP": "1", "PER_PR": "6"}, clear=True),
          patch.object(github, "repository", return_value=repo),
          patch.object(github, "api", return_value={"name": "park"}) as request,
          patch.object(github, "active_pr_runs", side_effect=AssertionError("retired cross-run cap wait must not run")),
          patch.object(time, "sleep") as sleep,
          patch(f"{__name__}.refresh") as run_refresh):
        main(["5", "6"])
        request.assert_called_once_with(f"{repo}/branches/park")
        assert run_refresh.call_args_list == [call(repo, 5, "main", "park"), call(repo, 6, "main", "park")]
        sleep.assert_not_called()

    for bad_env in (
        {"CI_BASE_BRANCH": "main"},
        {"CI_BASE_BRANCH": "main", "CI_PARK_BRANCH": "main"},
    ):
        with patch.dict(os.environ, bad_env, clear=True), redirect_stderr(StringIO()) as err:
            try:
                main(["5"])
            except SystemExit as exit_error:
                assert exit_error.code == 2
                assert "CI_PARK_BRANCH" in err.getvalue()
            else:
                raise AssertionError(f"Expected main to reject invalid park branch env: {bad_env}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pr", nargs="+", type=github.positive_int)
    args = parser.parse_args(argv)
    base = os.environ.get("CI_BASE_BRANCH", "main")
    park = os.environ.get("CI_PARK_BRANCH")
    if not park or park == base:
        parser.error("CI_PARK_BRANCH must name an existing branch distinct from CI_BASE_BRANCH")
    repo = github.repository()
    github.api(f"{repo}/branches/{quote(park, safe='')}")
    for pr in args.pr:
        refresh(repo, pr, base, park)


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        self_check()
        sys.exit(0)
    main()
