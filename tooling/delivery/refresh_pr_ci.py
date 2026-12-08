"""Mark one open pull request ready on a fresh merge ref, starting PR CI.

Run it in the same command right after the lead's CI slot prints SLOT; it
replaces a bare ready mutation. GitHub keeps a PR's test merge commit until its head or base
changes, so a PR that waits in draft while its target moves would start CI on
an old target (#2184). The tool checks the test merge commit's parents. Only
when they are stale does it convert a ready PR to draft and change the base to
the park branch and back. It marks the PR ready once the parents are the
current target tip and the PR head, and repeats if the target moved meanwhile.
Append-only migrations still pins the target when the job starts.

Environment:
  DELIVERY_GITHUB_COMMAND  JSON argv ending in gh (see delivery_github.py).
  GH_REPO                  OWNER/REPO.
  CI_BASE_BRANCH           target branch, default main.
  CI_PARK_BRANCH           optional existing park branch. By default the first
                           listed branch other than the target and the PR head.
                           Only an explicit park branch is restored after a
                           killed run, so a stacked PR is never retargeted.

Exit codes, with one final line naming the PR and the full SHAs:
  0 READY  the PR is ready on a verified fresh merge ref.
  1 ERROR  a refusal or API failure; the PR may be left draft.
  2 SKIP   the PR is closed or targets another branch.
  3 STALE  the merge parents stayed stale; the PR is left draft.
  4 MOVED  the target kept moving through every ready event; the PR is ready.
  5 LATE   the first ready event could not start within READY_DEADLINE_SECONDS
           of the tool's start, so the slot claim may have lapsed. The PR is
           left draft; claim a new slot and run the tool again.
"""

import argparse
import os
import sys
import time
from urllib.parse import quote

import delivery_github as github

READY, ERROR, SKIP, STALE, MOVED, LATE = 0, 1, 2, 3, 4, 5
MERGE_REF_ATTEMPTS = 7
MERGE_REF_POLL_SECONDS = 5
SETTLE_SECONDS = 5
READY_ATTEMPTS = 3
# The lead's CI slot counts a claim for CLAIM_SECONDS until PR CI appears. The
# first ready mutation starts by READY_DEADLINE_SECONDS after the tool starts,
# measured on the wall clock, because each App-helper call takes seconds.
CLAIM_SECONDS = 120
READY_DEADLINE_SECONDS = 90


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


def default_park(repo, base, head_ref):
    for branch in github.api(f"{repo}/branches?per_page=20"):
        if branch["name"] not in (base, head_ref):
            return branch["name"]
    raise RuntimeError(f"no park branch other than {base} and {head_ref}")


def fresh_merge(repo, pr, base, head, draft):
    """Return (pull, target); pull is None unless the merge parents are [target tip, head]."""
    pull = github.api(f"{repo}/pulls/{pr}")
    if pull["auto_merge"] is not None:
        raise RuntimeError(f"#{pr} auto-merge was enabled during the refresh")
    if (pull["state"] != "open" or pull["draft"] is not draft or pull["base"]["ref"] != base
            or pull["head"]["sha"] != head):
        raise RuntimeError(f"#{pr} changed during refresh")
    merge = pull["merge_commit_sha"]
    parents = github.api(f"{repo}/git/commits/{merge}")["parents"] if merge else []
    target = target_tip(repo, base)
    return (pull if [parent["sha"] for parent in parents] == [target, head] else None), target


def set_base(repo, pr, branch):
    changed = github.api(f"{repo}/pulls/{pr}", method="PATCH", payload={"base": branch})
    if changed["base"]["ref"] != branch:
        raise RuntimeError(f"#{pr} GitHub did not change the base to {branch}")


def park_and_restore(repo, pr, base, park):
    try:
        set_base(repo, pr, park)
        time.sleep(SETTLE_SECONDS)
    finally:
        if github.api(f"{repo}/pulls/{pr}")["base"]["ref"] == park:
            set_base(repo, pr, base)


def refresh(repo, pr, base, park=None, started=None):
    """Return (exit code, final line)."""
    started = time.monotonic() if started is None else started

    def elapsed():
        return time.monotonic() - started

    pull = github.api(f"{repo}/pulls/{pr}")
    if pull["state"] != "open":
        return SKIP, f"#{pr} SKIP state={pull['state']}"
    if pull["auto_merge"] is not None:
        raise RuntimeError(f"#{pr} disable auto-merge before refreshing the merge ref")
    head_ref = pull["head"]["ref"]
    explicit_park = park is not None
    park = park or default_park(repo, base, head_ref)
    if head_ref == park:
        raise RuntimeError(f"#{pr} park branch {park} matches the PR head branch")
    if explicit_park and pull["base"]["ref"] == park:
        # A killed earlier run can leave the PR on the park branch.
        set_base(repo, pr, base)
        print(f"#{pr} restored base {base} from park branch {park}", flush=True)
        pull = github.api(f"{repo}/pulls/{pr}")
    if pull["base"]["ref"] != base:
        hint = " (if a killed run left it there, run again with CI_PARK_BRANCH set to it)"
        return SKIP, f"#{pr} SKIP base={pull['base']['ref']} expected={base}{hint}"

    head, draft, node = pull["head"]["sha"], pull["draft"], pull["node_id"]
    first = True  # The slot claim bounds only the first ready event; later ones replace its run.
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
                    if first and elapsed() + MERGE_REF_POLL_SECONDS > READY_DEADLINE_SECONDS:
                        return LATE, f"#{pr} LATE head={head} elapsed={elapsed():.0f}s draft=true"
                    time.sleep(MERGE_REF_POLL_SECONDS)
                current, target = fresh_merge(repo, pr, base, head, draft)
                if current is not None:
                    break
            else:
                return STALE, f"#{pr} STALE head={head} target={target} draft=true"
        elif not draft:
            set_draft(node, True)
            draft = True
            time.sleep(SETTLE_SECONDS)
        if first and elapsed() > READY_DEADLINE_SECONDS:
            return LATE, f"#{pr} LATE head={head} elapsed={elapsed():.0f}s draft=true"
        set_draft(node, False)
        draft, first = False, False
        # GitHub builds the event from the merge ref at the mutation. The job's
        # target pin can still trip if the target moves before the job starts.
        if target_tip(repo, base) == target:
            return READY, f"#{pr} READY head={head} merge={current['merge_commit_sha']} target={target}"
        print(f"#{pr} target moved while marking ready; refreshing again", flush=True)
    return MOVED, f"#{pr} MOVED head={head} draft=false"


def main(argv, environ):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pr", type=github.positive_int)
    args = parser.parse_args(argv)
    base = environ.get("CI_BASE_BRANCH", "main")
    park = environ.get("CI_PARK_BRANCH") or None
    if park == base:
        parser.error("CI_PARK_BRANCH must differ from CI_BASE_BRANCH")
    started = time.monotonic()
    try:
        repo = github.repository()
        if park:
            github.api(f"{repo}/branches/{quote(park, safe='')}")
        code, line = refresh(repo, args.pr, base, park, started)
    except Exception as error:  # Report one line; the PR may be left draft.
        code, line = ERROR, f"#{args.pr} ERROR {type(error).__name__}: {error}"
    print(line, flush=True)
    return code


def self_check():
    import traceback
    from contextlib import redirect_stdout
    from io import StringIO
    from unittest.mock import call, patch

    repo = "repos/example/project"
    path = f"{repo}/pulls/5"
    target_path = f"{repo}/branches/main"
    park_list = f"{repo}/branches?per_page=20"
    head_sha = "a" * 40
    old_target, new_target, newer_target = "b" * 40, "c" * 40, "d" * 40
    merges = {name: name[0] * 39 + "0" for name in ("stale", "current", "fresh")}
    ready = {
        "state": "open", "draft": False, "auto_merge": None, "node_id": "fixture",
        "base": {"ref": "main"}, "head": {"ref": "topic", "sha": head_sha},
    }
    draft = {**ready, "draft": True}
    parked = {"base": {"ref": "park"}}
    restored = {"base": {"ref": "main"}}

    def snapshot(pull, merge, parents, target):
        """API responses for one fresh_merge read."""
        responses = [{**pull, "merge_commit_sha": merge}]
        if merge is not None:
            responses.append({"parents": [{"sha": parent} for parent in parents]})
        return responses + [{"commit": {"sha": target}}]

    def snapshot_calls(merge):
        return [call(path)] + ([call(f"{repo}/git/commits/{merge}")] if merge else []) + [call(target_path)]

    def run(responses, park="park"):
        with (patch.object(github, "api", side_effect=responses) as request,
              patch.object(time, "sleep") as sleep, patch(f"{__name__}.set_draft") as draft_mock,
              redirect_stdout(StringIO()) as output):
            code, line = refresh(repo, 5, "main", park)
        return code, line, request, sleep, draft_mock, output.getvalue()

    def refuses(responses, reason, park="park"):
        with (patch.object(github, "api", side_effect=responses), patch.object(time, "sleep"),
              patch(f"{__name__}.set_draft") as draft_mock, redirect_stdout(StringIO())):
            try:
                refresh(repo, 5, "main", park)
            except RuntimeError as error:
                assert reason in str(error), str(error)
            else:
                raise AssertionError(f"Expected refresh to refuse: {reason}")
        return draft_mock

    stale = snapshot(draft, merges["stale"], [new_target, "e" * 40], new_target)

    def refusals_before_any_change():
        for pull, reason in (
            ({**ready, "auto_merge": {"merge_method": "squash"}}, "disable auto-merge"),
            ({**ready, "head": {**ready["head"], "ref": "park"}}, "matches the PR head branch"),
        ):
            refuses([pull], reason).assert_not_called()

    def skips():
        for pull, word in (({**draft, "state": "closed"}, "state=closed"),
                           ({**draft, "base": {"ref": "release"}}, "base=release expected=main")):
            code, line, request, *_ = run([pull])
            assert code == SKIP and line.startswith(f"#5 SKIP {word}"), line
            assert request.call_args_list == [call(path)]

    def fresh_draft_needs_no_base_change():
        code, line, request, sleep, draft_mock, _ = run(
            [draft] + snapshot(draft, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": old_target}}])
        # Full SHAs, so a shortened report cannot hide a wrong target (finding on 27b81740).
        assert (code, line) == (READY, f"#5 READY head={head_sha} merge={merges['current']} target={old_target}")
        assert request.call_args_list == [call(path)] + snapshot_calls(merges["current"]) + [call(target_path)]
        assert draft_mock.call_args_list == [call("fixture", False)]
        sleep.assert_not_called()

    def stale_draft_is_parked_then_ready():
        # The #2184 case: a draft waited while main moved.
        code, line, request, sleep, draft_mock, _ = run(
            [draft] + snapshot(draft, merges["stale"], [old_target, head_sha], new_target)
            + [parked, parked, restored]
            + snapshot(draft, None, None, new_target)
            + snapshot(draft, merges["stale"], [new_target, "e" * 40], new_target)
            + snapshot(draft, merges["current"], [new_target, head_sha], new_target)
            + [{"commit": {"sha": new_target}}])
        assert (code, line) == (READY, f"#5 READY head={head_sha} merge={merges['current']} target={new_target}")
        assert request.call_args_list == (
            [call(path)] + snapshot_calls(merges["stale"])
            + [call(path, method="PATCH", payload={"base": "park"}), call(path),
               call(path, method="PATCH", payload={"base": "main"})]
            + snapshot_calls(None) + snapshot_calls(merges["stale"]) + snapshot_calls(merges["current"])
            + [call(target_path)])
        assert draft_mock.call_args_list == [call("fixture", False)]
        assert sleep.call_args_list == [call(SETTLE_SECONDS)] + [call(MERGE_REF_POLL_SECONDS)] * 2

    def stale_ready_goes_draft_before_base_change():
        # Fresh only on the last poll: the slowest path to the first ready event.
        code, line, request, sleep, draft_mock, _ = run(
            [ready] + snapshot(ready, merges["stale"], [old_target, head_sha], new_target)
            + [parked, parked, restored] + stale * (MERGE_REF_ATTEMPTS - 1)
            + snapshot(draft, merges["current"], [new_target, head_sha], new_target)
            + [{"commit": {"sha": new_target}}])
        assert code == READY, line
        assert draft_mock.call_args_list == [call("fixture", True), call("fixture", False)]
        assert request.call_args_list[4] == call(path, method="PATCH", payload={"base": "park"})
        assert sleep.call_args_list == [call(SETTLE_SECONDS)] + [call(MERGE_REF_POLL_SECONDS)] * (MERGE_REF_ATTEMPTS - 1)

    def fresh_ready_is_toggled():
        code, line, _, sleep, draft_mock, _ = run(
            [ready] + snapshot(ready, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": old_target}}])
        assert code == READY, line
        assert draft_mock.call_args_list == [call("fixture", True), call("fixture", False)]
        assert sleep.call_args_list == [call(SETTLE_SECONDS)]

    def target_moved_once_refreshes_again():
        code, line, _, _, draft_mock, output = run(
            [draft] + snapshot(draft, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": new_target}}]
            + snapshot(ready, merges["current"], [old_target, head_sha], new_target) + [parked, parked, restored]
            + snapshot(draft, merges["fresh"], [new_target, head_sha], new_target) + [{"commit": {"sha": new_target}}])
        assert (code, line) == (READY, f"#5 READY head={head_sha} merge={merges['fresh']} target={new_target}")
        assert draft_mock.call_args_list == [call("fixture", False), call("fixture", True), call("fixture", False)]
        assert "target moved while marking ready" in output

    def moving_target_stops_at_moved():
        moving, targets = [], [old_target, new_target, newer_target, "f" * 40]
        for attempt in range(READY_ATTEMPTS):
            pull = draft if attempt == 0 else ready
            moving += snapshot(pull, merges["current"], [targets[attempt], head_sha], targets[attempt])
            moving.append({"commit": {"sha": targets[attempt + 1]}})
        code, line, _, _, draft_mock, _ = run([draft] + moving)
        assert (code, line) == (MOVED, f"#5 MOVED head={head_sha} draft=false")
        assert draft_mock.call_count == 2 * READY_ATTEMPTS - 1

    def stale_parents_leave_draft():
        code, line, request, sleep, draft_mock, _ = run(
            [draft] + stale + [parked, parked, restored] + stale * MERGE_REF_ATTEMPTS)
        assert (code, line) == (STALE, f"#5 STALE head={head_sha} target={new_target} draft=true")
        draft_mock.assert_not_called()
        assert request.call_count == 1 + 3 + 3 + 3 * MERGE_REF_ATTEMPTS
        assert sleep.call_args_list == [call(SETTLE_SECONDS)] + [call(MERGE_REF_POLL_SECONDS)] * (MERGE_REF_ATTEMPTS - 1)
        stale_ready = snapshot(ready, merges["stale"], [new_target, "e" * 40], new_target)
        code, line, _, _, draft_mock, _ = run(
            [ready] + stale_ready + [parked, parked, restored] + stale * MERGE_REF_ATTEMPTS)
        assert code == STALE and line.endswith("draft=true"), line
        assert draft_mock.call_args_list == [call("fixture", True)]

    def interrupted_park_restores_base():
        with patch.object(github, "api", side_effect=[draft] + stale + [parked, parked, restored]) as request:
            with patch.object(time, "sleep", side_effect=InterruptedError):
                try:
                    refresh(repo, 5, "main", "park")
                except InterruptedError:
                    request.assert_called_with(path, method="PATCH", payload={"base": "main"})
                else:
                    raise AssertionError("the interrupted refresh must stop after restoring the base")

    def refused_park_leaves_base():
        with (patch.object(github, "api", side_effect=[draft] + stale + [restored, restored]) as request,
              patch(f"{__name__}.set_draft")):
            try:
                refresh(repo, 5, "main", "park")
            except RuntimeError as error:
                assert "did not change the base to park" in str(error), str(error)
                assert request.call_args_list[-1] == call(path)
            else:
                raise AssertionError("a refused park must stop the refresh")

    def left_on_park_is_restored():
        code, line, request, _, _, output = run(
            [{**draft, "base": {"ref": "park"}}, restored, draft]
            + snapshot(draft, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": old_target}}])
        assert code == READY, line
        assert request.call_args_list[:3] == [call(path), call(path, method="PATCH", payload={"base": "main"}), call(path)]
        assert "restored base main from park branch park" in output

    def default_park_skips_target_and_head():
        code, line, request, *_ = run(
            [draft, [{"name": "main"}, {"name": "topic"}, {"name": "spare"}]]
            + snapshot(draft, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": old_target}}], park=None)
        assert code == READY, line
        assert request.call_args_list[1] == call(park_list)

    def default_park_never_retargets_a_stacked_pr():
        code, line, request, *_ = run(
            [{**draft, "base": {"ref": "spare"}}, [{"name": "main"}, {"name": "spare"}]], park=None)
        assert code == SKIP and line.startswith("#5 SKIP base=spare expected=main"), line
        assert request.call_args_list == [call(path), call(park_list)]

    def timed(responses, per_call=3.5):
        """Run refresh on a simulated clock: each App-helper call takes per_call seconds."""
        clock, queue, ready_at = [0.0], list(responses), []

        def api(*args, **kwargs):
            clock[0] += per_call
            return queue.pop(0)

        def sleep(seconds):
            clock[0] += seconds

        def mark(node, is_draft):
            if not is_draft:
                ready_at.append(clock[0])
            clock[0] += per_call

        with (patch.object(github, "api", side_effect=api), patch.object(time, "sleep", side_effect=sleep),
              patch.object(time, "monotonic", side_effect=lambda: clock[0]),
              patch(f"{__name__}.set_draft", side_effect=mark), redirect_stdout(StringIO())):
            code, line = refresh(repo, 5, "main", "park")
        return code, line, ready_at

    def first_ready_event_starts_inside_the_claim():
        # Measured on the shared workstation: about 3.5 s per App-helper call (re-check of 531ae5e3).
        per_call = 3.5
        assert READY_DEADLINE_SECONDS + 2 * per_call < CLAIM_SECONDS
        # The #2184 case, fresh on the third poll, is marked ready well inside the claim.
        code, line, ready_at = timed(
            [draft] + snapshot(draft, merges["stale"], [old_target, head_sha], new_target)
            + [parked, parked, restored] + snapshot(draft, None, None, new_target) + stale
            + snapshot(draft, merges["current"], [new_target, head_sha], new_target)
            + [{"commit": {"sha": new_target}}], per_call)
        assert code == READY, line
        assert len(ready_at) == 1 and ready_at[0] <= READY_DEADLINE_SECONDS, ready_at
        # The slowest path, a stale ready PR fresh only on the last poll, stops before marking ready.
        code, line, ready_at = timed(
            [ready] + snapshot(ready, merges["stale"], [old_target, head_sha], new_target)
            + [parked, parked, restored] + stale * (MERGE_REF_ATTEMPTS - 1)
            + snapshot(draft, merges["current"], [new_target, head_sha], new_target)
            + [{"commit": {"sha": new_target}}], per_call)
        assert code == LATE and line.startswith(f"#5 LATE head={head_sha}") and line.endswith("draft=true"), line
        assert ready_at == [], ready_at
        # Later ready events replace the same PR's run, so only the first is bounded.
        code, line, ready_at = timed(
            [draft] + snapshot(draft, merges["current"], [old_target, head_sha], old_target)
            + [{"commit": {"sha": new_target}}]
            + snapshot(ready, merges["current"], [old_target, head_sha], new_target) + [parked, parked, restored]
            + stale * (MERGE_REF_ATTEMPTS - 1)
            + snapshot(draft, merges["fresh"], [new_target, head_sha], new_target)
            + [{"commit": {"sha": new_target}}], per_call)
        assert code == READY and ready_at[0] <= READY_DEADLINE_SECONDS < ready_at[1], (line, ready_at)

    def changes_during_refresh_refuse():
        changed = {**draft, "head": {**draft["head"], "sha": "9" * 40}}
        refuses([draft] + stale + [parked, parked, restored, changed], "changed during refresh").assert_not_called()
        armed = {**draft, "auto_merge": {"merge_method": "squash"}}
        refuses([draft] + stale + [parked, parked, restored, armed], "auto-merge was enabled").assert_not_called()

    def main_reports_one_line_and_exit_code():
        cases = (
            ((READY, "#5 READY x"), None, READY),
            ((STALE, "#5 STALE x"), None, STALE),
            (None, RuntimeError("boom"), ERROR),
        )
        for result, error, expected in cases:
            with (patch.object(github, "repository", return_value=repo),
                  patch(f"{__name__}.refresh", return_value=result, side_effect=error) as refresh_mock,
                  redirect_stdout(StringIO()) as output):
                assert main(["5"], {"CI_BASE_BRANCH": "main"}) == expected
            refresh_mock.assert_called_once()
            assert refresh_mock.call_args.args[:4] == (repo, 5, "main", None), refresh_mock.call_args
            lines = output.getvalue().splitlines()
            assert len(lines) == 1 and lines[0].startswith("#5 "), lines
        assert "ERROR RuntimeError: boom" in lines[0]

    cases = [
        refusals_before_any_change, skips, fresh_draft_needs_no_base_change, stale_draft_is_parked_then_ready,
        stale_ready_goes_draft_before_base_change, fresh_ready_is_toggled, target_moved_once_refreshes_again,
        moving_target_stops_at_moved, stale_parents_leave_draft, interrupted_park_restores_base,
        refused_park_leaves_base, left_on_park_is_restored, default_park_skips_target_and_head,
        default_park_never_retargets_a_stacked_pr, first_ready_event_starts_inside_the_claim,
        changes_during_refresh_refuse, main_reports_one_line_and_exit_code,
    ]
    # Run every case, so one failure cannot hide the others.
    failures = []
    for case in cases:
        try:
            case()
        except Exception:
            failures.append(f"{case.__name__}:\n{traceback.format_exc()}")
    for failure in failures:
        print(f"FAIL {failure}", file=sys.stderr)
    if failures:
        raise SystemExit(f"{len(failures)} of {len(cases)} refresh self-check cases failed")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        self_check()
        sys.exit(0)
    sys.exit(main(sys.argv[1:], os.environ))
