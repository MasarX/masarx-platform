"""Mark one open pull request ready on a fresh merge ref, starting PR CI.

Run --prepare before claiming a slot. It leaves the PR draft and refreshes
stale merge parents (#2184). After SLOT, run --ready with the head SHA from
PREPARED. The ready phase admits the verified merge commit through hosted-runner
admission, revalidates its parents and issues one ready mutation.
Append-only migrations pins the target when the job starts.

Environment:
  DELIVERY_GITHUB_COMMAND  required App helper JSON argv ending in gh.
  GH_REPO                  OWNER/REPO.
  CI_BASE_BRANCH           target branch, default main.
  CI_PARK_BRANCH           optional existing park branch. By default the first
                           listed branch other than the target and the PR head.
                           Recovery requires --prepare --recover-park and
                           the explicit park branch of an interrupted draft.

Exit codes, with one final line naming the PR and the full SHAs:
  0 PREPARED or READY  the PR is prepared in draft or ready on a fresh merge ref.
  1 ERROR  a refusal or API failure; the PR may be left draft.
  2 SKIP   the PR is closed or targets another branch.
  3 STALE  the merge parents stayed stale; the PR is left draft.
  4 MOVED  the ready phase could not confirm the prepared merge ref.
  5 LATE   ready could not be confirmed within its deadline. Read the PR state
           before repeating preparation and claiming a new slot.
"""

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import quote

import delivery_github as github

PREPARED = READY = 0
ERROR, SKIP, STALE, MOVED, LATE = 1, 2, 3, 4, 5
MERGE_REF_ATTEMPTS = 7
MERGE_REF_POLL_SECONDS = 5
SETTLE_SECONDS = 5
DEFAULT_BRANCH = "main"
REPO_ROOT = Path(__file__).resolve().parents[2]
# Leave time for the ready CI run to appear before the shared claim expires.
READY_DEADLINE_SECONDS = 90


def set_draft(node_id, draft, *, timeout=None):
    operation = "convertPullRequestToDraft" if draft else "markPullRequestReadyForReview"
    result = github.api("graphql", method="POST", payload={
        "query": f"mutation($id:ID!){{{operation}(input:{{pullRequestId:$id}}){{pullRequest{{isDraft}}}}}}",
        "variables": {"id": node_id},
    }, timeout=timeout)
    if result["data"][operation]["pullRequest"]["isDraft"] is not draft:
        raise RuntimeError(f"{operation} did not read back")


def target_tip(repo, base):
    return github.api(f"{repo}/branches/{quote(base, safe='')}")["commit"]["sha"]


def default_park(repo, base, head_ref):
    for branch in github.api(f"{repo}/branches?per_page=20"):
        if branch["name"] not in (base, head_ref):
            return branch["name"]
    raise RuntimeError(f"no park branch other than {base} and {head_ref}")


def check_pull(pr, pull, base, head, draft):
    if pull["auto_merge"] is not None:
        raise RuntimeError(f"#{pr} auto-merge was enabled during the refresh")
    if (pull["state"] != "open" or pull["draft"] is not draft or pull["base"]["ref"] != base
            or pull["head"]["sha"] != head):
        raise RuntimeError(f"#{pr} changed during refresh")


def fresh_merge(repo, pull, base, head):
    """Return the merge SHA if its parents match the live target and expected head."""
    merge = pull["merge_commit_sha"]
    parents = github.api(f"{repo}/git/commits/{merge}")["parents"] if merge else []
    target = target_tip(repo, base)
    return (merge if [parent["sha"] for parent in parents] == [target, head] else None), target


def set_base(repo, pr, branch):
    changed = github.api(f"{repo}/pulls/{pr}", method="PATCH", payload={"base": branch})
    if changed["base"]["ref"] != branch or not changed["draft"]:
        raise RuntimeError(f"#{pr} GitHub did not change the draft's base to {branch}")


def park_and_restore(repo, pr, base, park):
    try:
        set_base(repo, pr, park)
        time.sleep(SETTLE_SECONDS)
    finally:
        pull = github.api(f"{repo}/pulls/{pr}")
        if pull["base"]["ref"] == park:
            check_pull(pr, pull, park, pull["head"]["sha"], True)
            set_base(repo, pr, base)


def prepare(repo, pr, base, park, recover_park):
    """Refresh in draft before the caller claims a CI slot."""
    path = f"{repo}/pulls/{pr}"
    pull = github.api(path)
    if pull["state"] != "open":
        return SKIP, f"#{pr} SKIP state={pull['state']}"
    if pull["auto_merge"] is not None:
        raise RuntimeError(f"#{pr} disable auto-merge before refreshing the merge ref")
    head_ref, head = pull["head"]["ref"], pull["head"]["sha"]
    if park == head_ref:
        raise RuntimeError(f"#{pr} park branch {park} matches the PR head branch")
    restoring = pull["base"]["ref"] != base
    if restoring and not (recover_park and pull["draft"] and pull["base"]["ref"] == park):
        return SKIP, f"#{pr} SKIP base={pull['base']['ref']} expected={base}"
    if park is not None:
        try:
            target_tip(repo, park)
        except subprocess.SubprocessError:
            raise RuntimeError(
                f"cannot verify parking branch {park}; restore it if missing or set CI_PARK_BRANCH to an existing branch"
            ) from None
    if restoring:
        set_base(repo, pr, base)
        pull = github.api(path)
    if not pull["draft"]:
        set_draft(pull["node_id"], True)
        time.sleep(SETTLE_SECONDS)
        pull = github.api(path)
    check_pull(pr, pull, base, head, True)
    merge, target = fresh_merge(repo, pull, base, head)
    if merge is None:
        park = park or default_park(repo, base, head_ref)
        park_and_restore(repo, pr, base, park)
        for attempt in range(MERGE_REF_ATTEMPTS):
            if attempt:
                time.sleep(MERGE_REF_POLL_SECONDS)
            pull = github.api(path)
            check_pull(pr, pull, base, head, True)
            merge, target = fresh_merge(repo, pull, base, head)
            if merge is not None:
                break
        else:
            return STALE, f"#{pr} STALE head={head} target={target} draft=true"
    return PREPARED, f"#{pr} PREPARED head={head} merge={merge} target={target}"


def admit_ready(repo, branch, head, merge, reserve, *, timeout):
    subprocess.run([
        sys.executable, "-B", "-E", "-s", str(REPO_ROOT / "scripts/ops/ci/hosted_runner_admission.py"),
        "--repository", repo.removeprefix("repos/"), "--reserve-sha", reserve,
        "--source-sha", merge, "--event", "pull_request", "--branch", branch, "--head-sha", head,
    ], cwd=REPO_ROOT, check=True, timeout=timeout)


def mark_ready(repo, pr, base, head, started):
    """Publish one ready event under a fresh slot and verify its PR snapshot."""
    path = f"{repo}/pulls/{pr}"
    pull = github.api(path)
    check_pull(pr, pull, base, head, True)
    merge, target = fresh_merge(repo, pull, base, head)
    if merge is None:
        return MOVED, f"#{pr} MOVED head={head} target={target} draft=true"

    reserve = target if base == DEFAULT_BRANCH else target_tip(repo, DEFAULT_BRANCH)
    deadline = started + READY_DEADLINE_SECONDS
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return LATE, f"#{pr} LATE head={head} ready mutation withheld"
    try:
        admit_ready(repo, pull["head"]["ref"], head, merge, reserve, timeout=remaining)
    except subprocess.TimeoutExpired:
        return LATE, f"#{pr} LATE head={head} hosted-runner admission timed out; ready mutation withheld"
    except (OSError, subprocess.CalledProcessError):
        return ERROR, f"#{pr} ERROR hosted-runner admission failed; ready mutation withheld"

    # Admission can wait while a push or target update invalidates the plan.
    pull = github.api(path)
    check_pull(pr, pull, base, head, True)
    admitted_merge, admitted_target = fresh_merge(repo, pull, base, head)
    if (admitted_merge, admitted_target) != (merge, target):
        return MOVED, f"#{pr} MOVED head={head} target={admitted_target} draft=true"

    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return LATE, f"#{pr} LATE head={head} ready mutation withheld"
    try:
        set_draft(pull["node_id"], False, timeout=remaining)
    except subprocess.TimeoutExpired:
        return LATE, f"#{pr} LATE head={head} ready mutation timed out; verify PR state"
    if time.monotonic() >= deadline:
        return LATE, f"#{pr} LATE head={head} ready mutation completed after deadline; verify PR state"

    pull = github.api(path)
    check_pull(pr, pull, base, head, False)
    published_merge, published_target = fresh_merge(repo, pull, base, head)
    if (published_merge, published_target) != (merge, target):
        return MOVED, f"#{pr} MOVED head={head} target={published_target} draft=false"
    return READY, f"#{pr} READY head={head} merge={merge} target={target}"


def main(argv, environ):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("pr", type=github.positive_int)
    phase = parser.add_mutually_exclusive_group(required=True)
    phase.add_argument("--prepare", action="store_true", help="refresh in draft before claiming a slot")
    phase.add_argument("--ready", metavar="HEAD", help="mark the prepared HEAD ready under a slot")
    parser.add_argument("--recover-park", action="store_true", help="restore an interrupted draft's explicit park base")
    args = parser.parse_args(argv)
    base = environ.get("CI_BASE_BRANCH", DEFAULT_BRANCH)
    park = environ.get("CI_PARK_BRANCH") or None
    started = time.monotonic()
    try:
        if park == base:
            raise ValueError("CI_PARK_BRANCH must differ from CI_BASE_BRANCH")
        if args.recover_park and not (args.prepare and park):
            raise ValueError("--recover-park requires --prepare and CI_PARK_BRANCH")
        if args.ready is not None and not re.fullmatch(r"[a-f0-9]{40}", args.ready):
            raise ValueError("--ready requires the full head SHA from PREPARED")
        github.command(environ)
        repo = github.repository()
        if args.prepare:
            code, line = prepare(repo, args.pr, base, park, args.recover_park)
        else:
            code, line = mark_ready(repo, args.pr, base, args.ready, started)
    except subprocess.SubprocessError as error:
        code, line = ERROR, f"#{args.pr} ERROR GitHub App command failed ({type(error).__name__})"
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
    park_path = f"{repo}/branches/park"
    head = "a" * 40
    target, previous = "b" * 40, "c" * 40
    merge = "d" * 40
    draft = {
        "state": "open", "draft": True, "auto_merge": None, "node_id": "fixture",
        "base": {"ref": "main"}, "head": {"ref": "topic", "sha": head},
        "merge_commit_sha": merge,
    }
    ready = {**draft, "draft": False}
    parked = {**draft, "base": {"ref": "park"}}
    parents = {"parents": [{"sha": target}, {"sha": head}]}
    fresh_tip = {"commit": {"sha": target}}
    moved_tip = {"commit": {"sha": previous}}
    fresh = [draft, parents, fresh_tip]
    published = [ready, parents, fresh_tip]
    stale = [draft, parents, moved_tip]
    ready_response = {"data": {"markPullRequestReadyForReview": {"pullRequest": {"isDraft": False}}}}
    api_calls = [call(path), call(f"{repo}/git/commits/{merge}"), call(target_path)]

    def preparation(responses, *, park="park", recover=False):
        with (patch.object(github, "api", side_effect=responses) as request,
              patch.object(time, "sleep") as sleep, patch(f"{__name__}.set_draft") as toggle):
            code, line = prepare(repo, 5, "main", park, recover)
        return code, line, request, sleep, toggle

    def ready_phase(responses):
        with (patch.object(github, "api", side_effect=responses) as request,
              patch.object(subprocess, "run"),
              patch.object(time, "monotonic", return_value=0)):
            code, line = mark_ready(repo, 5, "main", head, 0)
        return code, line, request

    def assert_refusal(action, reason):
        try:
            action()
        except RuntimeError as error:
            assert reason in str(error), str(error)
        else:
            raise AssertionError(f"Expected refusal: {reason}")

    def preparation_skips_closed_and_other_bases():
        for pull in ({**draft, "state": "closed"}, {**draft, "base": {"ref": "release"}}):
            code, line, request, _, toggle = preparation([pull])
            assert code == SKIP and line.startswith("#5 SKIP"), line
            request.assert_called_once_with(path)
            toggle.assert_not_called()

    def preparation_refuses_before_changes():
        for pull, reason in (
            ({**draft, "auto_merge": {"merge_method": "squash"}}, "disable auto-merge"),
            ({**draft, "head": {**draft["head"], "ref": "park"}}, "matches the PR head branch"),
        ):
            with patch.object(github, "api", return_value=pull) as request:
                assert_refusal(lambda: prepare(repo, 5, "main", "park", False), reason)
                request.assert_called_once_with(path)

    def fresh_draft_needs_no_base_change():
        code, line, request, sleep, toggle = preparation(fresh, park=None)
        assert (code, line) == (PREPARED, f"#5 PREPARED head={head} merge={merge} target={target}")
        assert request.call_args_list == api_calls
        toggle.assert_not_called()
        sleep.assert_not_called()

    def fresh_ready_is_prepared_in_draft():
        code, line, request, sleep, toggle = preparation([ready] + fresh, park=None)
        assert code == PREPARED and line.startswith("#5 PREPARED"), line
        assert request.call_args_list == [call(path)] + api_calls
        toggle.assert_called_once_with("fixture", True)
        sleep.assert_called_once_with(SETTLE_SECONDS)

    def missing_configured_park_leaves_ready_pr_untouched():
        reads = iter([ready] + fresh)
        park_path = f"{repo}/branches/topic%2Fpark"

        def api(endpoint, **kwargs):
            if endpoint == park_path:
                raise subprocess.CalledProcessError(1, "fixture")
            return next(reads)

        with (patch.object(github, "api", side_effect=api) as request,
              patch.object(github, "repository", return_value=repo),
              patch.object(time, "sleep"), patch(f"{__name__}.set_draft") as toggle,
              redirect_stdout(StringIO()) as output):
            code = main(["5", "--prepare"], {
                "DELIVERY_GITHUB_COMMAND": '["fixture"]', "CI_PARK_BRANCH": "topic/park",
            })
        line = output.getvalue()
        assert code == ERROR and "topic/park" in line and "restore" in line, line
        assert request.call_args_list == [call(path), call(park_path)]
        toggle.assert_not_called()

    def stale_draft_and_ready_are_parked_before_admission():
        for pull, calls_before_park in ((draft, 4), (ready, 5)):
            preflight = [ready, fresh_tip] if pull is ready else [draft, fresh_tip]
            responses = preflight + (stale if pull is ready else stale[1:])
            responses += [parked, parked, draft] + stale * (MERGE_REF_ATTEMPTS - 1) + fresh
            code, line, request, sleep, toggle = preparation(responses)
            assert code == PREPARED and line.startswith("#5 PREPARED"), line
            assert request.call_args_list[:2] == [call(path), call(park_path)]
            assert request.call_args_list[calls_before_park:calls_before_park + 3] == [
                call(path, method="PATCH", payload={"base": "park"}), call(path),
                call(path, method="PATCH", payload={"base": "main"}),
            ]
            assert toggle.call_args_list == ([call("fixture", True)] if pull is ready else [])
            settles = [call(SETTLE_SECONDS)] * (2 if pull is ready else 1)
            assert sleep.call_args_list == settles + [call(MERGE_REF_POLL_SECONDS)] * (MERGE_REF_ATTEMPTS - 1)

    def stale_parents_leave_draft():
        code, line, _, _, toggle = preparation(
            [draft, fresh_tip, *stale[1:], parked, parked, draft] + stale * MERGE_REF_ATTEMPTS
        )
        assert (code, line) == (STALE, f"#5 STALE head={head} target={previous} draft=true")
        toggle.assert_not_called()

    def interrupted_park_restores_base():
        with (patch.object(github, "api", side_effect=[parked, parked, draft]) as request,
              patch.object(time, "sleep", side_effect=InterruptedError)):
            try:
                park_and_restore(repo, 5, "main", "park")
            except InterruptedError:
                request.assert_called_with(path, method="PATCH", payload={"base": "main"})
            else:
                raise AssertionError("the interrupted refresh must stop after restoring the base")

    def refused_park_leaves_base():
        with patch.object(github, "api", side_effect=[draft, draft]) as request:
            assert_refusal(lambda: park_and_restore(repo, 5, "main", "park"), "did not change the draft's base")
            assert request.call_args_list[-1] == call(path)

    def recovery_requires_flag_and_draft():
        code, line, request, _, toggle = preparation([parked, fresh_tip, draft] + fresh, recover=True)
        assert code == PREPARED and line.startswith("#5 PREPARED"), line
        assert request.call_args_list[:4] == [
            call(path), call(park_path), call(path, method="PATCH", payload={"base": "main"}), call(path),
        ]
        toggle.assert_not_called()
        for pull, park, recover in ((parked, "park", False), (parked, None, False), ({**parked, "draft": False}, "park", True)):
            code, line, request, _, toggle = preparation([pull], park=park, recover=recover)
            assert code == SKIP and "base=park expected=main" in line, line
            request.assert_called_once_with(path)
            toggle.assert_not_called()

    def default_park_skips_target_and_head():
        branches = [{"name": "main"}, {"name": "topic"}, {"name": "spare"}]
        spare = {**parked, "base": {"ref": "spare"}}
        code, line, request, _, _ = preparation(stale + [branches, spare, spare, draft] + fresh, park=None)
        assert code == PREPARED, line
        assert request.call_args_list[3:5] == [
            call(f"{repo}/branches?per_page=20"), call(path, method="PATCH", payload={"base": "spare"}),
        ]

    def ready_publishes_without_draft_edits():
        with (patch.object(github, "api", side_effect=fresh * 2 + [ready_response] + published) as request,
              patch.object(subprocess, "run") as admission,
              patch.object(time, "monotonic", return_value=0)):
            code, line = mark_ready(repo, 5, "main", head, 0)
        assert (code, line) == (READY, f"#5 READY head={head} merge={merge} target={target}")
        admission.assert_called_once_with([
            sys.executable, "-B", "-E", "-s", str(REPO_ROOT / "scripts/ops/ci/hosted_runner_admission.py"),
            "--repository", "example/project", "--reserve-sha", target,
            "--source-sha", merge, "--event", "pull_request", "--branch", "topic", "--head-sha", head,
        ], cwd=REPO_ROOT, check=True, timeout=READY_DEADLINE_SECONDS)
        assert request.call_args_list[:6] == api_calls * 2
        assert request.call_args_list[7:] == api_calls
        mutation = request.call_args_list[6]
        assert mutation.args == ("graphql",) and mutation.kwargs["method"] == "POST"
        assert "markPullRequestReadyForReview" in mutation.kwargs["payload"]["query"]

    def denied_admission_withholds_ready_mutation():
        with (patch.object(github, "api", side_effect=fresh + [ready_response] + published) as request,
              patch.object(github, "repository", return_value=repo),
              patch.object(time, "monotonic", return_value=0),
              patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "fixture")) as admission,
              redirect_stdout(StringIO()) as output):
            code = main(["5", "--ready", head], {"DELIVERY_GITHUB_COMMAND": '["fixture"]'})
        assert code == ERROR and "hosted-runner admission" in output.getvalue(), output.getvalue()
        admission.assert_called_once()
        assert request.call_args_list == api_calls

    def move_requires_fresh_preparation_and_admission():
        code, line, request = ready_phase(stale)
        assert (code, line) == (MOVED, f"#5 MOVED head={head} target={previous} draft=true")
        assert request.call_args_list == api_calls
        code, line, request = ready_phase(fresh + stale)
        assert (code, line) == (MOVED, f"#5 MOVED head={head} target={previous} draft=true")
        assert request.call_args_list == api_calls * 2
        code, line, request = ready_phase(fresh * 2 + [ready_response, ready, parents, moved_tip])
        assert (code, line) == (MOVED, f"#5 MOVED head={head} target={previous} draft=false")
        assert request.call_args_list[7:] == api_calls

    def changes_during_preparation_refuse():
        moved = {**draft, "head": {**draft["head"], "sha": previous}}
        armed = {**draft, "auto_merge": {"merge_method": "squash"}}
        for pull, reason in ((moved, "changed during refresh"), (armed, "auto-merge was enabled")):
            with patch.object(github, "api", side_effect=[draft, fresh_tip, *stale[1:], parked, parked, draft, pull]):
                with patch.object(time, "sleep"):
                    assert_refusal(lambda: prepare(repo, 5, "main", "park", False), reason)
        with (patch.object(github, "api", side_effect=[ready, fresh_tip, moved]),
              patch.object(time, "sleep"), patch(f"{__name__}.set_draft") as toggle):
            assert_refusal(lambda: prepare(repo, 5, "main", "park", False), "changed during refresh")
            toggle.assert_called_once_with("fixture", True)

    def changes_at_publication_report_error():
        moved = {**ready, "head": {**ready["head"], "sha": previous}}
        for responses in ([{**moved, "draft": True}], fresh * 2 + [ready_response, moved]):
            with (patch.object(github, "api", side_effect=responses) as request,
                  patch.object(github, "repository", return_value=repo),
                  patch.object(subprocess, "run"),
                  redirect_stdout(StringIO()) as output):
                code = main(["5", "--ready", head], {"DELIVERY_GITHUB_COMMAND": '["fixture"]'})
            assert code == ERROR and "changed during refresh" in output.getvalue()
            assert request.call_count == len(responses)

    def ready_timeout_contains_the_whole_mutation():
        with patch.object(time, "monotonic", return_value=90), patch.object(github, "api", side_effect=fresh) as request:
            code, line = mark_ready(repo, 5, "main", head, 0)
        assert code == LATE and "withheld" in line and request.call_args_list == api_calls, line

        with (patch.object(time, "monotonic", return_value=88),
              patch.object(github, "api", side_effect=fresh) as request,
              patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("fixture", 2)) as admission):
            code, line = mark_ready(repo, 5, "main", head, 0)
        assert code == LATE and "admission timed out" in line and request.call_args_list == api_calls, line
        assert admission.call_args.kwargs["timeout"] == 2

        for timeout_works in (True, False):
            clock = [86]
            reads = iter(fresh * 2)

            def admit(*args, **kwargs):
                assert kwargs["timeout"] == 4
                clock[0] += 2

            def api(endpoint, **kwargs):
                if endpoint != "graphql":
                    return next(reads)
                timeout = kwargs["timeout"]
                assert timeout == 2, timeout
                # At 88 s a 50 s ready call used to publish at 138 s and return READY.
                clock[0] += timeout if timeout_works else 50
                if timeout_works:
                    raise subprocess.TimeoutExpired("fixture", timeout)
                return ready_response

            with (patch.object(time, "monotonic", side_effect=lambda: clock[0]),
                  patch.object(subprocess, "run", side_effect=admit),
                  patch.object(github, "api", side_effect=api) as request):
                code, line = mark_ready(repo, 5, "main", head, 0)
            assert code == LATE and "verify PR state" in line and request.call_count == 7, line

    def main_reports_config_errors_before_github():
        config = {"DELIVERY_GITHUB_COMMAND": '["fixture"]'}
        for argv, environ, reason in (
            (["5", "--prepare"], {}, "DELIVERY_GITHUB_COMMAND"),
            (["5", "--prepare"], {**config, "CI_PARK_BRANCH": "main"}, "CI_PARK_BRANCH"),
            (["5", "--prepare", "--recover-park"], config, "--recover-park requires"),
            (["5", "--ready", ""], config, "full head SHA"),
        ):
            with patch.object(github, "repository") as repository, redirect_stdout(StringIO()) as output:
                assert main(argv, environ) == ERROR
            repository.assert_not_called()
            lines = output.getvalue().splitlines()
            assert len(lines) == 1 and lines[0].startswith("#5 ERROR") and reason in lines[0], lines

    cases = [
        preparation_skips_closed_and_other_bases, preparation_refuses_before_changes,
        fresh_draft_needs_no_base_change, fresh_ready_is_prepared_in_draft,
        missing_configured_park_leaves_ready_pr_untouched,
        stale_draft_and_ready_are_parked_before_admission, stale_parents_leave_draft,
        interrupted_park_restores_base, refused_park_leaves_base, recovery_requires_flag_and_draft,
        default_park_skips_target_and_head, ready_publishes_without_draft_edits,
        denied_admission_withholds_ready_mutation, move_requires_fresh_preparation_and_admission,
        changes_during_preparation_refuse,
        changes_at_publication_report_error, ready_timeout_contains_the_whole_mutation,
        main_reports_config_errors_before_github,
    ]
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
