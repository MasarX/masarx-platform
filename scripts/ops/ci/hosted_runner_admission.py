"""Wait for capacity before starting a hosted workflow operation."""

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.parse import quote

from hosted_runner_api import (
    ActionsAPI, FILTERED_RUN_LIMIT, GITHUB_HOST, ReadUnavailable, app_command, read_with_app,
    repository_name, rows, run_with_app,
)


CACHE_SECONDS = 30
LAUNCH_SECONDS = 180
WAITER_SECONDS = 120
POLL_SECONDS = 2
ACTIVE_STATUSES = ("requested", "waiting", "pending", "queued", "in_progress")
ACTIONS_READER = "HOSTED_RUNNER_ACTIONS_READ_COMMAND"
DISPATCH_COMMAND = "HOSTED_RUNNER_DISPATCH_COMMAND"
VARIABLE_READER = "HOSTED_RUNNER_VARIABLE_READ_COMMAND"
CAP_VARIABLE = "HOSTED_RUNNER_JOB_CAP"
GITHUB_ACTIONS_APP_ID = 15368
PLANNER = Path(__file__).resolve().parents[2] / "ci-hosted" / "hosted-workflow-budget.cjs"
COMMIT_SHA = re.compile(r"[a-f0-9]{40}", re.ASCII)


def cap_value(value):
    try:
        if isinstance(value, str) and re.fullmatch(r"[0-9]+", value):
            number = int(value)
            if number > 0:
                return number
    except ValueError:
        pass
    raise ReadUnavailable(f"{CAP_VARIABLE} must be a positive decimal integer")


def run_key(run):
    return f"{run['repository']}:{run['id']}:{run['attempt']}"


def active_runs(api, repository):
    path = f"/repos/{repository}/actions/runs"
    unique = {}
    for status in ACTIVE_STATUSES:
        first = api.get(path, status=status, per_page=100)
        if first["total_count"] >= FILTERED_RUN_LIMIT:
            raise ReadUnavailable("active workflow results reach the filtered REST limit")
        for run in rows(api, path, "workflow_runs", first, status=status):
            unique[run["id"]] = run

    result = []
    for run in unique.values():
        attempt = run["run_attempt"]
        jobs = rows(api, f"{path}/{run['id']}/attempts/{attempt}/jobs", "jobs")
        # GitHub-hosted jobs report runner group 0; jobs in any other group use another pool.
        running = sum(job["status"] == "in_progress" and (job.get("runner_group_id") or 0) == 0
                      for job in jobs)
        result.append({
            "repository": repository, "id": run["id"], "attempt": attempt,
            "event": run["event"], "branch": run["head_branch"], "sha": run["head_sha"],
            "workflow": "./" + run["path"].split("@", 1)[0].removeprefix("./"),
            "created": datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")).timestamp(),
            "running": running,
        })
    return result


def merge_builds(value):
    if type(value) is not int or value <= 0:
        raise ReadUnavailable("merge-queue Build concurrency must be a positive integer")
    return value


def refresh_snapshot(repositories, cap_repository, default_branch):
    try:
        controls = read_with_app(VARIABLE_READER, cap_repository, __file__, "read-controls", cap_repository,
                                 default_branch, timeout=CACHE_SECONDS)
    except ReadUnavailable as error:
        raise ReadUnavailable(f"{CAP_VARIABLE} or merge-queue Build concurrency could not be read") from error
    cap = cap_value(controls["cap"])
    builds = merge_builds(controls["merge_builds"])
    runs = []
    for repository in repositories:
        runs.extend(read_with_app(ACTIONS_READER, repository, __file__, "read-actions", repository,
                                  timeout=CACHE_SECONDS))
    return {"cap": cap, "merge_builds": builds, "runs": runs}


def current_snapshot(state, now, refresh, save):
    age = now - state.get("attempted_at", float("-inf"))
    if not 0 <= age < CACHE_SECONDS:
        state["attempted_at"] = now
        state["refresh_error"] = "refresh interrupted"
        save()
        try:
            state["snapshot"] = refresh()
        except ReadUnavailable as error:
            state["refresh_error"] = str(error)
        else:
            state["refresh_error"] = None
        save()
    if state["refresh_error"] or not 0 <= time.time() - state["attempted_at"] < CACHE_SECONDS:
        return None
    return state["snapshot"]


def same_target(entry, run):
    if entry["repository"] != run["repository"]:
        return False
    if downstream_run(entry, run):
        return True
    if entry.get("unverified"):
        # The POST may have resolved a different ref or returned no receipt at all.
        return run["event"] == entry["event"]
    if any(entry.get(field) is not None and entry[field] != run[field] for field in ("branch", "sha")):
        return False
    if entry["event"] != run["event"] or (entry.get("workflow") and entry["workflow"] != run["workflow"]):
        return False
    if entry.get("id") is not None:
        return run["id"] == entry["id"] and run["attempt"] > entry["after_attempt"]
    return True


def downstream_run(entry, run):
    return run["event"] == "workflow_run" and (
        entry.get("unverified") or run["workflow"] in entry.get("downstream", [])
    )


def reservation_load(reservations, runs, now, snapshot_at=None):
    outstanding = 0
    retained = []
    claimed = set()
    for entry in reservations:
        visible = [run for run in runs if same_target(entry, run)
                   and run_key(run) not in entry["ignored"]
                   and (run["id"] == entry.get("id")
                        or run["created"] >= entry.get("earliest", int(entry["admitted"])))]
        if visible:
            entry["last_visible"] = snapshot_at if snapshot_at is not None else now
        deadline = max(entry["admitted"] + LAUNCH_SECONDS, entry.get("last_visible", 0) + CACHE_SECONDS)
        if not visible and now >= deadline:
            continue
        # Matching listener paths retain the reservation. The run list has no parent identity
        # to prove that a listener belongs to this launch and can use its reserved capacity.
        # A pre-existing dispatch reservation without a run ID can overlap newer launches
        # of different widths. Keep every possible match alive without assigning it credit.
        ambiguous = entry["event"] == "workflow_dispatch" and not entry.get("id")
        direct = [] if ambiguous or entry.get("unverified") else [
            run for run in visible if not downstream_run(entry, run) and run_key(run) not in claimed
        ]
        claimed.update(run_key(run) for run in direct)
        outstanding += max(0, entry["planned"] - sum(run["running"] for run in direct))
        retained.append(entry)
    return outstanding, retained


def reserved_workflow(run, cap_repository, default_branch):
    if run["repository"] != cap_repository:
        return None
    if run["event"] == "merge_group":
        return "merge_group", run["workflow"]
    if run["branch"] == default_branch and run["event"] in ("push", "workflow_run"):
        return "main_push_wave", run["workflow"]
    return None


def projected_load(snapshot, reserve, merge_group, cap_repository, default_branch, outstanding, planned):
    runs = snapshot["runs"]
    running = sum(run["running"] for run in runs)
    occupied = Counter()
    active_builds = 0
    build_key = ("merge_group", merge_group["buildWorkflow"])
    for run in runs:
        key = reserved_workflow(run, cap_repository, default_branch)
        if key is None:
            continue
        occupied[key] += run["running"]
        if key == build_key:
            active_builds += 1

    build_slots = min(snapshot["merge_builds"], active_builds + 1)
    widths = {("merge_group", path): build_slots * width
              for path, width in merge_group["workflows"].items()}
    # Only the merge queue can introduce a main push.
    if active_builds or any(("main_push_wave", path) in occupied for path in reserve):
        widths.update({("main_push_wave", path): width for path, width in reserve.items()})
    unused = sum(max(0, width - occupied[key]) for key, width in widths.items())
    return running + unused + outstanding + planned


@contextmanager
def file_lock(path):
    with path.open("a+b") as handle:
        handle.seek(0)
        if os.name == "nt":
            import msvcrt

            def acquire():
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)

            def release():
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            def acquire():
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

            def release():
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

        while True:
            try:
                acquire()
                break
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                    raise
                time.sleep(0.2)
        try:
            yield
        finally:
            release()


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(state, file)
        finally:
            file.close()
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def load_state(path, binding):
    if path.exists():
        state = json.loads(path.read_text(encoding="utf-8"))
        if state["binding"] != binding:
            raise ReadUnavailable("shared admission scope does not match configuration")
        return state
    return {"binding": binding, "waiters": {}, "reservations": []}


def wait_for_capacity(directory, requests, plan, repositories, cap_repository, default_branch,
                      validate=None, launch=None):
    ticket = uuid.uuid4().hex
    binding = {"repositories": repositories, "cap_repository": cap_repository, "branch": default_branch}
    state_path = directory / "admission.json"
    lock_path = directory / "admission.lock"
    last_notice = None
    planned = sum(entry["planned"] for entry in requests)
    while True:
        directory.mkdir(parents=True, exist_ok=True)
        with file_lock(lock_path):
            state = load_state(state_path, binding)
            now = time.time()
            waiters = state["waiters"]
            for key, last_seen in list(waiters.items()):
                if now - last_seen >= WAITER_SECONDS:
                    del waiters[key]
            waiters[ticket] = now
            position = list(waiters).index(ticket) + 1
            snapshot = current_snapshot(
                state, now, lambda: refresh_snapshot(repositories, cap_repository, default_branch),
                lambda: save_state(state_path, state),
            )
            now = time.time()
            if snapshot is None:
                last = state.get("snapshot")
                count = sum(run["running"] for run in last["runs"]) if last else "unknown"
                cap = last["cap"] if last else "unknown"
                reason = state["refresh_error"] or "snapshot expired"
                status = (position, reason)
                notice = f"WAIT position={position} {reason} (last running={count}, cap={cap})"
            else:
                runs = snapshot["runs"]
                outstanding, state["reservations"] = reservation_load(
                    state["reservations"], runs, now, state["attempted_at"],
                )
                projected = projected_load(
                    snapshot, plan["reserve"], plan["mergeGroup"], cap_repository, default_branch, outstanding, planned,
                )
                if position == 1 and projected <= snapshot["cap"]:
                    if validate:
                        try:
                            checked_at = validate()
                        except ReadUnavailable:
                            del waiters[ticket]
                            save_state(state_path, state)
                            raise
                        now = time.time()
                        if not 0 <= now - state["attempted_at"] < CACHE_SECONDS:
                            continue
                    for request in requests:
                        entry = {**request, "admitted": now}
                        if launch:
                            # Persist a conservative hold before the single POST, even if interrupted.
                            entry.update(unverified=True, planned=snapshot["cap"], earliest=checked_at)
                        entry["ignored"] = [run_key(run) for run in runs if same_target(entry, run)]
                        state["reservations"].append(entry)
                    del waiters[ticket]
                    save_state(state_path, state)
                    if launch:
                        try:
                            launch(entry)
                        except ReadUnavailable as error:
                            save_state(state_path, state)
                            raise ReadUnavailable("Dispatch may have started. Check Actions before retrying. "
                                                  + str(error)) from error
                        del entry["unverified"]
                        entry["planned"] = planned
                        save_state(state_path, state)
                        print(f"DISPATCH run={entry['id']}", file=sys.stderr)
                    print(f"ADMIT jobs={planned} projected={projected} cap={snapshot['cap']}", file=sys.stderr)
                    return
                status = (position, "queued" if position > 1 else "over cap")
                notice = f"WAIT position={position} projected={projected} cap={snapshot['cap']}"
            waiters[ticket] = now
            save_state(state_path, state)
        if status != last_notice:
            print(notice, file=sys.stderr, flush=True)
            last_notice = status
        time.sleep(POLL_SECONDS)


def commit(ref):
    return subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
        text=True, stderr=subprocess.DEVNULL,
    ).strip()


def read_plan(source, reserve_source, event, workflow, operation):
    command = ["node", str(PLANNER), source, reserve_source, event, workflow or "", "--context"]
    # The planner reads inputs from stdin. Reservations retain only the resulting width.
    result = subprocess.run(command, input=json.dumps(operation), text=True,
                            check=True, capture_output=True, timeout=20)
    return json.loads(result.stdout)


def hook_requests(repository, updates):
    for update in updates:
        _, local_sha, remote_ref, remote_sha = update.split()
        if not local_sha.strip("0"):
            continue
        if remote_ref.startswith("refs/tags/"):
            sha = commit(local_sha)
            yield sha, {"repository": repository, "event": "push", "sha": sha, "ref": remote_ref}
        if remote_ref.startswith("refs/heads/") and remote_sha.strip("0"):
            branch = remote_ref.removeprefix("refs/heads/")
            yield local_sha, {"repository": repository, "event": "pull_request", "branch": branch, "sha": local_sha}


def planner_context(args, target):
    context = {"defaultBranch": args.default_branch}
    if target["event"] in ("push", "workflow_dispatch"):
        ref = target.get("ref") or args.ref
        if not ref and not args.run_id and target.get("branch"):
            ref = f"refs/heads/{target['branch']}"
        if ref:
            context["ref"] = ref
        sha = target.get("sha") or (args.source_sha if target["event"] == "workflow_dispatch" else None)
        if sha:
            context["sha"] = sha
    if target["event"] == "workflow_dispatch":
        context["inputs"] = dict(args.input)
        context["useInputDefaults"] = not args.run_id
    return context


def dispatch_input(value):
    name, separator, content = value.partition("=")
    if not separator or not re.fullmatch(r"[A-Za-z_][\w-]*", name, re.ASCII):
        raise argparse.ArgumentTypeError("expected a dispatch input in NAME=VALUE form")
    return name, content


def dispatch_refs(repository, ref):
    return read_with_app(VARIABLE_READER, repository, __file__, "read-dispatch-refs", repository, ref,
                         timeout=CACHE_SECONDS)


def dispatch_command(repository):
    # Use the same installed helper as the trusted reader, with a single write scope.
    reader = app_command(VARIABLE_READER, repository)
    writer = app_command(DISPATCH_COMMAND, repository)
    owner, repo = repository.split("/")
    if (len(reader) != 7 or reader[:2] != [sys.executable, "-I"]
            or not Path(reader[2]).is_absolute() or not Path(reader[2]).is_file()
            or reader[3:] != ["--org", owner, "--repo", repo]
            or writer != [*reader, "--permissions", "actions=write"]):
        raise ReadUnavailable("Expected the repository App helper with only Actions write access.")
    return writer


def require_dispatch_protection(repository, ref, default_branch, bounded):
    # GitHub resolves the launch ref at submission and the default branch at each
    # listener event. A successful point-in-time SHA read cannot protect either window.
    default_ref = f"refs/heads/{default_branch}"
    action = "read-dispatch-policy" if bounded else "read-dispatch-protection"
    protected = read_with_app(VARIABLE_READER, repository, __file__, action,
                              repository, ref, default_ref, timeout=CACHE_SECONDS)
    if protected is not True:
        raise ReadUnavailable("Dispatch and listener refs must be protected by an enforced capacity bound.")


def verify_dispatch_refs(repository, ref, source, default_branch, default_sha):
    refs = dispatch_refs(repository, ref)
    if not isinstance(refs, dict) or type(refs.get("checkedAt")) is not int:
        raise ReadUnavailable("Missing GitHub time for dispatch verification.")
    expected = {"source": source, "defaultBranch": default_branch, "defaultSha": default_sha}
    if any(refs.get(key) != value for key, value in expected.items()):
        raise ReadUnavailable("The dispatch ref or target default branch moved. Resolve both again before dispatch.")
    return refs["checkedAt"]


def verify_dispatch_run(target, attempt, default_branch, default_sha, ref=None):
    repository = target["repository"]
    run = read_with_app(ACTIONS_READER, repository, __file__, "read-dispatch-run", repository, str(target["id"]),
                        timeout=CACHE_SECONDS)
    expected = {"id": target["id"], "repository": repository, "source": target["sha"],
                "event": target["event"], "workflow": target["workflow"], "attempt": attempt}
    if ref or target.get("branch"):
        expected["branch"] = ref.split("/", 2)[2] if ref else target["branch"]
    if (not isinstance(run, dict) or type(run.get("id")) is not int or type(run.get("attempt")) is not int
            or any(run.get(key) != value for key, value in expected.items())):
        raise ReadUnavailable("The dispatch run does not match the planned workflow revision.")
    checked_at = verify_dispatch_refs(repository, f"refs/heads/{default_branch}", default_sha, default_branch, default_sha)
    # Both bounds and created_at come from GitHub at one-second precision. Reruns
    # keep the original creation time and are identified by their attempt instead.
    if ref and (type(run.get("created")) is not int or not target["earliest"] <= run["created"] <= checked_at):
        raise ReadUnavailable("The returned run was not created in this dispatch window.")


def launch_dispatch(entry, workflow, ref, inputs, default_branch, default_sha, command):
    repository = entry["repository"]
    result = run_with_app(
        command, "gh", "api", "--hostname", GITHUB_HOST, "--method", "POST",
        f"repos/{repository}/actions/workflows/{quote(workflow, safe='')}/dispatches",
        "-H", "X-GitHub-Api-Version: 2026-03-10", "--input", "-",
        payload=json.dumps({"ref": ref, "inputs": inputs}).encode(), timeout=CACHE_SECONDS,
    )
    run_id = result.get("workflow_run_id") if isinstance(result, dict) else None
    if type(run_id) is not int or run_id <= 0:
        raise ReadUnavailable("Dispatch did not return a run ID.")
    entry["receipt"] = run_id
    if run_key({"repository": repository, "id": run_id, "attempt": 1}) in entry["ignored"]:
        raise ReadUnavailable("Dispatch returned a run that was already active.")
    verify_dispatch_run({**entry, "id": run_id}, 1, default_branch, default_sha, ref)
    entry.update(id=run_id, after_attempt=0)


def admit(args):
    cap_repository = repository_name(os.environ["HOSTED_RUNNER_CAP_REPOSITORY"])
    configured = json.loads(os.environ["HOSTED_RUNNER_REPOSITORIES"])
    if not isinstance(configured, list) or not all(isinstance(item, str) for item in configured):
        raise ValueError("expected a JSON repository list")
    repositories = sorted(set(map(repository_name, configured)))
    repository = args.repository
    if not {repository, cap_repository}.issubset(repositories):
        raise ValueError("target and cap repositories must be in the shared repository list")
    directory = Path(os.environ["HOSTED_RUNNER_CACHE_DIR"])
    if not directory.is_absolute():
        raise ValueError("HOSTED_RUNNER_CACHE_DIR must be absolute")

    default_source = args.target_default_sha or (args.reserve_sha if repository == cap_repository else None)
    if not default_source or not COMMIT_SHA.fullmatch(default_source):
        raise ValueError("admission needs the target repository's default-branch SHA")
    target_default_branch = args.target_default_branch or args.default_branch
    validate = None
    launch = None
    if args.hook:
        targets = list(hook_requests(repository, sys.stdin))
    else:
        if not args.source_sha or not args.event or not (args.branch or args.ref or args.head_sha or args.run_id):
            raise ValueError("admission needs source SHA, event and a head or run identity")
        if args.run_id and (not args.after_attempt or not args.workflow):
            raise ValueError("reruns need the current attempt and workflow")
        if args.event == "workflow_dispatch" and not args.workflow:
            raise ValueError("dispatch needs the workflow filename")
        targets = [(args.source_sha, {
            "repository": repository, "event": args.event, "branch": args.branch, "sha": args.head_sha,
            "workflow": f"./.github/workflows/{args.workflow}" if args.workflow else None,
            "id": args.run_id, "after_attempt": args.after_attempt,
        })]

    requests = []
    for source, target in targets:
        workflow = args.workflow
        operation = planner_context(args, target)
        operation.update(targetDefaultSha=default_source, targetDefaultBranch=target_default_branch)
        default_ref = f"refs/heads/{target_default_branch}"
        if target["event"] == "workflow_dispatch" and args.run_id:
            # The run pins its commit, but Actions does not expose its original input payload here.
            operation = {"defaultBranch": args.default_branch, "targetDefaultSha": default_source,
                         "targetDefaultBranch": target_default_branch, "useInputDefaults": False, "requireBound": True}
            target["sha"] = source

            def validate():
                require_dispatch_protection(repository, default_ref, target_default_branch, plan.get("bounded"))
                verify_dispatch_run(target, target["after_attempt"], target_default_branch, default_source)
        elif target["event"] == "workflow_dispatch":
            if not args.dispatch:
                raise ReadUnavailable("New dispatches require --dispatch. Do not dispatch separately.")
            ref = operation.get("ref")
            if not ref or operation.get("sha") != source:
                raise ValueError("dispatch needs a branch or tag and its source commit")
            if args.branch and ref != f"refs/heads/{args.branch}":
                raise ValueError("--branch and --ref must identify the same dispatch ref")
            if len({key.lower() for key, _ in args.input}) != len(args.input):
                raise ValueError("duplicate dispatch input")
            command = dispatch_command(repository)
            requested_ref, requested_source = ref, source
            if workflow == "nightly-topic.yml":
                raise ValueError("Request nightly.yml with the topic ref and expected_sha")
            if workflow == "nightly.yml" and ref.startswith("refs/heads/") and ref != default_ref:
                if (target_default_branch != "main" or not COMMIT_SHA.fullmatch(source)
                        or operation["inputs"] != {"expected_sha": source}):
                    raise ValueError("topic diagnostics need the exact topic commit as expected_sha")
                target.update(topic_ref=ref, topic_sha=source)
                workflow = "nightly-topic.yml"
                ref, source = default_ref, default_source
                operation.update(ref=ref, sha=source, inputs={
                    "ref_digest": hashlib.sha256(requested_ref.encode()).hexdigest(),
                    "topic_ref": requested_ref, "expected_sha": requested_source, "workflow_sha": source,
                })
                target.update(branch=target_default_branch, workflow=f"./.github/workflows/{workflow}")
            if ref == default_ref and source != default_source:
                raise ValueError("default dispatch must use the target default commit")
            operation["requireBound"] = ref == default_ref or ref.startswith("refs/tags/")
            target["sha"] = source

            def validate():
                require_dispatch_protection(repository, ref, target_default_branch, plan.get("bounded"))
                return verify_dispatch_refs(repository, requested_ref, requested_source, target_default_branch,
                                            default_source)

            def launch(entry):
                launch_dispatch(entry, workflow, ref, operation["inputs"], target_default_branch,
                                default_source, command)

        plan = read_plan(source, args.reserve_sha, target["event"], workflow, operation)
        request = {key: value for key, value in target.items() if key != "ref"}
        requests.append({**request, "planned": plan["planned"], "downstream": plan["downstream"]})
    if requests:
        wait_for_capacity(directory, requests, plan, repositories, cap_repository, args.default_branch, validate, launch)


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--repository", type=repository_name)
    parser.add_argument("--reserve-sha", help="commit that defines the automatic workflow reserve")
    parser.add_argument("--default-branch", default="main", help="default branch of the cap repository")
    parser.add_argument("--target-default-sha", help="target repository's default-branch commit")
    parser.add_argument("--target-default-branch", help="target repository's default branch when different")
    parser.add_argument("--source-sha", help="commit that defines the target workflow")
    parser.add_argument("--event", help="GitHub workflow event, including the original event for reruns")
    parser.add_argument("--branch", help="expected head branch")
    parser.add_argument("--ref", help="fully qualified branch or tag ref for a push or dispatch")
    parser.add_argument("--head-sha", help="expected head commit when known")
    parser.add_argument("--workflow", help="one workflow filename for dispatch or rerun")
    parser.add_argument("--dispatch", action="store_true", help="submit and verify a new workflow dispatch")
    parser.add_argument("--input", type=dispatch_input, action="append", default=[],
                        help="workflow_dispatch input as NAME=VALUE (repeatable)")
    parser.add_argument("--run-id", type=int, help="rerun target")
    parser.add_argument("--after-attempt", type=int, help="rerun target's existing attempt")
    parser.add_argument("--hook", action="store_true", help="read git pre-push ref updates from stdin")
    args = parser.parse_args()

    # Child commands are invoked by the configured App reader with an installation token.
    if not args.repository or not args.reserve_sha:
        parser.error("--repository and --reserve-sha are required")
    if args.ref and not re.fullmatch(r"refs/(heads|tags)/.+", args.ref):
        parser.error("--ref must be under refs/heads/ or refs/tags/")
    if args.input and args.event != "workflow_dispatch":
        parser.error("--input applies only to workflow_dispatch")
    if args.input and args.run_id:
        parser.error("dispatch reruns reuse the original inputs")
    if args.dispatch and (args.hook or args.run_id or args.event != "workflow_dispatch"):
        parser.error("--dispatch applies only to a new workflow dispatch")
    try:
        admit(args)
    except ReadUnavailable as error:
        print(error, file=sys.stderr)
        return 1
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        print("Hosted-runner admission configuration or workflow plan is unavailable", file=sys.stderr)
        return 1
    return 0


def ref_commit(api, repo, ref):
    data = api.get(f"{repo}/git/ref/{quote(ref.removeprefix('refs/'), safe='/')}")
    if data["ref"] != ref:
        raise ReadUnavailable("GitHub returned a different ref")
    obj = data["object"]
    while obj["type"] == "tag":
        obj = api.get(f"{repo}/git/tags/{quote(obj['sha'], safe='')}")["object"]
    if obj["type"] != "commit" or not COMMIT_SHA.fullmatch(obj["sha"]):
        raise ReadUnavailable("ref does not resolve to a commit")
    return obj["sha"]


def protected_dispatch_refs(api, repository, ref, default_ref, *, bounded=False):
    """Require the installed CI contract on moving main, or immutable snapshots."""
    if bounded:
        branch = quote(default_ref.removeprefix("refs/heads/"), safe="")
        applied = api.get(f"/repos/{repository}/rules/branches/{branch}")
        required = {"deletion", "non_fast_forward", "pull_request", "merge_queue"}
        if not required.issubset(rule["type"] for rule in applied):
            return False
        if not any(check["context"] == "ci-gate" and check.get("integration_id") == GITHUB_ACTIONS_APP_ID
                   for rule in applied if rule["type"] == "required_status_checks"
                   for check in rule["parameters"]["required_status_checks"]):
            return False
        if ref == default_ref:
            return True
        if not ref.startswith("refs/tags/"):
            return False
    path = f"/repos/{repository}/rulesets"
    pending = {ref} if bounded else {ref, default_ref}
    for summary in api.get(path, includes_parents="false", per_page=100):
        if summary["enforcement"] != "active" or summary["target"] not in ("branch", "tag"):
            continue
        ruleset = api.get(f"{path}/{int(summary['id'])}")
        if (ruleset["id"] != summary["id"] or ruleset["enforcement"] != "active"
                or ruleset["source_type"] != "Repository" or ruleset["source"].lower() != repository
                or ruleset.get("bypass_actors", [] if bounded else None) != []):
            continue
        rules = {rule["type"]: rule for rule in ruleset["rules"]}
        if not {"update", "deletion"}.issubset(rules):
            continue
        if rules["update"].get("parameters", {}).get("update_allows_fetch_and_merge", False) is not False:
            continue
        conditions = ruleset["conditions"]
        if set(conditions) != {"ref_name"} or conditions["ref_name"]["exclude"] != []:
            continue
        patterns = conditions["ref_name"]["include"]
        if not isinstance(patterns, list):
            continue
        for name in pending.copy():
            target = "tag" if name.startswith("refs/tags/") else "branch"
            if ruleset["target"] != target:
                continue
            # Accept literal refs, GitHub's two selectors and a single trailing wildcard
            # within a path component. Unsupported patterns cannot prove coverage.
            if (name in patterns or "~ALL" in patterns or (name == default_ref and "~DEFAULT_BRANCH" in patterns)
                    or any(re.fullmatch(r"refs/(?:heads|tags)/[\w./-]*\*", pattern)
                           and name.startswith(pattern[:-1]) and "/" not in name[len(pattern) - 1:]
                           for pattern in patterns)):
                pending.remove(name)
        if not pending:
            return True
    return False


def app_read(argv):
    operation, repository, *args = argv
    try:
        repository = repository_name(repository)
        api = ActionsAPI()
        if operation in ("read-dispatch-protection", "read-dispatch-policy"):
            result = protected_dispatch_refs(api, repository, *args, bounded=operation == "read-dispatch-policy")
        elif operation == "read-dispatch-run":
            run = api.get(f"/repos/{repository}/actions/runs/{int(args[0])}")
            created = datetime.fromisoformat(run["created_at"].replace("Z", "+00:00"))
            if created.tzinfo is None:
                raise ReadUnavailable("Run creation time has no time zone")
            result = {"id": run["id"], "repository": repository_name(run["repository"]["full_name"]),
                      "created": int(created.timestamp()),
                      "source": run["head_sha"], "branch": run["head_branch"],
                      "event": run["event"], "attempt": run["run_attempt"],
                      "workflow": "./" + run["path"].split("@", 1)[0].removeprefix("./")}
        elif operation == "read-dispatch-refs":
            repo = f"/repos/{repository}"
            default_branch = api.get(repo)["default_branch"]
            default_ref = f"refs/heads/{default_branch}"
            default_sha = ref_commit(api, repo, default_ref)
            source = default_sha if args[0] == default_ref else ref_commit(api, repo, args[0])
            result = {"source": source, "defaultBranch": default_branch, "defaultSha": default_sha,
                      "checkedAt": api.response_time()}
        elif operation == "read-controls":
            branch = quote(args[0], safe="")
            rules = api.get(f"/repos/{repository}/rules/branches/{branch}")
            queues = [rule for rule in rules if rule["type"] == "merge_queue"]
            if len(queues) != 1:
                raise ReadUnavailable("one applied merge-queue rule is required")
            result = {"cap": api.get(f"/repos/{repository}/actions/variables/{CAP_VARIABLE}")["value"],
                      "merge_builds": queues[0]["parameters"]["max_entries_to_build"]}
        else:
            result = active_runs(api, repository)
        print(json.dumps(result))
    except (KeyError, TypeError, ValueError, ReadUnavailable) as error:
        print(f"REST snapshot unavailable: {type(error).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] in (
        "read-actions", "read-controls", "read-dispatch-refs", "read-dispatch-run", "read-dispatch-protection",
        "read-dispatch-policy",
    ):
        sys.exit(app_read(sys.argv[1:]))
    sys.exit(main())
