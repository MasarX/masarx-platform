"""Wait for capacity before starting a hosted workflow operation."""

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime
import errno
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
    ActionsAPI, FILTERED_RUN_LIMIT, ReadUnavailable, read_with_app, repository_name, rows,
)


CACHE_SECONDS = 30
LAUNCH_SECONDS = 180
WAITER_SECONDS = 120
POLL_SECONDS = 2
ACTIVE_STATUSES = ("requested", "waiting", "pending", "queued", "in_progress")
ACTIONS_READER = "HOSTED_RUNNER_ACTIONS_READ_COMMAND"
VARIABLE_READER = "HOSTED_RUNNER_VARIABLE_READ_COMMAND"
CAP_VARIABLE = "HOSTED_RUNNER_JOB_CAP"
PLANNER = Path(__file__).resolve().parents[2] / "ci-hosted" / "hosted-workflow-budget.cjs"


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
    if any(entry.get(field) is not None and entry[field] != run[field] for field in ("branch", "sha")):
        return False
    if run["event"] == "workflow_run" and run["workflow"] in entry.get("downstream", []):
        return True
    if entry["event"] != run["event"] or (entry.get("workflow") and entry["workflow"] != run["workflow"]):
        return False
    if entry.get("id") is not None:
        return run["id"] == entry["id"] and run["attempt"] > entry["after_attempt"]
    return True


def reservation_load(reservations, runs, now, snapshot_at=None):
    outstanding = 0
    retained = []
    claimed = set()
    for entry in reservations:
        visible = [run for run in runs if same_target(entry, run)
                   and run_key(run) not in claimed and run_key(run) not in entry["ignored"]
                   and (run["id"] == entry.get("id") or run["created"] >= int(entry["admitted"]))]
        if visible:
            entry["last_visible"] = snapshot_at if snapshot_at is not None else now
        deadline = max(entry["admitted"] + LAUNCH_SECONDS, entry.get("last_visible", 0) + CACHE_SECONDS)
        if not visible and now >= deadline:
            continue
        claimed.update(run_key(run) for run in visible)
        outstanding += max(0, entry["planned"] - sum(run["running"] for run in visible))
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


def wait_for_capacity(directory, requests, plan, repositories, cap_repository, default_branch):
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
                    for request in requests:
                        state["reservations"].append({
                            **request, "admitted": now,
                            "ignored": [run_key(run) for run in runs if same_target(request, run)],
                        })
                    del waiters[ticket]
                    save_state(state_path, state)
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

    if args.hook:
        targets = list(hook_requests(repository, sys.stdin))
    else:
        if not args.source_sha or not args.event or not (args.branch or args.head_sha or args.run_id):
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
        plan = read_plan(source, args.reserve_sha, target["event"], args.workflow, planner_context(args, target))
        request = {key: value for key, value in target.items() if key != "ref"}
        requests.append({**request, "planned": plan["planned"], "downstream": plan["downstream"]})
    if requests:
        wait_for_capacity(directory, requests, plan, repositories, cap_repository, args.default_branch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=repository_name)
    parser.add_argument("--reserve-sha", help="commit that defines the automatic workflow reserve")
    parser.add_argument("--default-branch", default="main")
    parser.add_argument("--source-sha", help="commit that defines the target workflow")
    parser.add_argument("--event", help="GitHub workflow event, including the original event for reruns")
    parser.add_argument("--branch", help="expected head branch")
    parser.add_argument("--ref", help="fully qualified branch or tag ref for a push or dispatch")
    parser.add_argument("--head-sha", help="expected head commit when known")
    parser.add_argument("--workflow", help="one workflow filename for dispatch or rerun")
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
    try:
        admit(args)
    except (KeyError, OSError, ValueError, ReadUnavailable, subprocess.SubprocessError):
        print("Hosted-runner admission configuration or workflow plan is unavailable", file=sys.stderr)
        return 1
    return 0


def app_read(argv):
    operation, repository, *args = argv
    try:
        repository = repository_name(repository)
        api = ActionsAPI()
        if operation == "read-controls":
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
    if sys.argv[1:2] == ["read-actions"] or sys.argv[1:2] == ["read-controls"]:
        sys.exit(app_read(sys.argv[1:]))
    sys.exit(main())
