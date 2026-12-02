"""Wait for capacity before starting a hosted workflow operation."""

import argparse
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
        raise ReadUnavailable(
            f"{CAP_VARIABLE} or merge-queue Build concurrency could not be read: {error}"
        ) from error
    cap = cap_value(controls["cap"])
    builds = merge_builds(controls["merge_builds"])
    runs = []
    for repository in repositories:
        active = read_with_app(ACTIONS_READER, repository, __file__, "read-actions", repository,
                               timeout=CACHE_SECONDS)
        if not isinstance(active, list):
            raise ReadUnavailable("App read returned invalid active runs")
        runs.extend(active)
    return {"cap": cap, "merge_builds": builds, "runs": runs}


def current_snapshot(state, now, refresh, save):
    age = now - state.get("attempted_at", float("-inf"))
    if not 0 <= age < CACHE_SECONDS:
        try:
            state["snapshot"] = refresh()
        except ReadUnavailable as error:
            state["refresh_error"] = str(error)
        except (KeyError, TypeError, ValueError) as error:
            state["refresh_error"] = f"invalid refresh data ({type(error).__name__})"
        else:
            state["refresh_error"] = None
        state["attempted_at"] = now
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
        return run["workflow"]
    if run["branch"] == default_branch and run["event"] in ("push", "workflow_run"):
        return run["workflow"]
    return None


def projected_load(snapshot, reserve, merge_group, cap_repository, default_branch, outstanding, planned):
    runs = snapshot["runs"]
    running = sum(run["running"] for run in runs)
    widths = {**reserve, merge_group["workflow"]: snapshot["merge_builds"] * merge_group["perBuild"]}
    unused = sum(max(0, width - sum(
        run["running"] for run in runs if reserved_workflow(run, cap_repository, default_branch) == path
    )) for path, width in widths.items())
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


def process_table():
    if os.name != "nt":
        output = subprocess.check_output(
            ["ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "comm="],
            stdin=subprocess.DEVNULL, text=True, stderr=subprocess.DEVNULL,
        )
        processes = {}
        for line in output.splitlines():
            pid, parent, name = line.split(maxsplit=2)
            processes[int(pid)] = (int(parent), Path(name).name.lower())
        return processes

    import ctypes
    from ctypes import wintypes
    import _winapi

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD),
            ("heap", ctypes.c_size_t), ("module", wintypes.DWORD), ("threads", wintypes.DWORD),
            ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD),
            ("name", wintypes.WCHAR * wintypes.MAX_PATH),
        ]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateToolhelp32Snapshot.argtypes = (wintypes.DWORD, wintypes.DWORD)
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    for read_entry in (kernel.Process32FirstW, kernel.Process32NextW):
        read_entry.argtypes = (wintypes.HANDLE, ctypes.POINTER(ProcessEntry))
        read_entry.restype = wintypes.BOOL
    snapshot = kernel.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        processes = {}
        entry = ProcessEntry(size=ctypes.sizeof(ProcessEntry))
        found = kernel.Process32FirstW(snapshot, ctypes.byref(entry))
        while found:
            processes[entry.pid] = (entry.parent, entry.name.lower())
            found = kernel.Process32NextW(snapshot, ctypes.byref(entry))
        error = ctypes.get_last_error()
        if error != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(error)
        return processes
    finally:
        _winapi.CloseHandle(snapshot)


def owner_pids(hook):
    pid = os.getppid()
    if not hook and pid > 1:
        return (pid,)
    if hook:
        # A hook wrapper can outlive Git. Follow its ancestry through Git to the push launcher.
        processes = process_table()
        owners = []
        seen_git = False
        while pid > 1 and pid not in owners and pid in processes:
            owners.append(pid)
            parent, name = processes[pid]
            if name in ("git", "git.exe"):
                seen_git = True
            elif seen_git:
                return tuple(owners)
            pid = parent
    raise ReadUnavailable("admission waiter owner unavailable")


def process_alive(pid):
    if pid <= 0:
        raise ValueError("invalid admission owner PID")
    try:
        if os.name == "nt":
            import _winapi

            # Windows os.kill(pid, 0) can terminate the process.
            try:
                handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
            except OSError as error:
                return False if error.winerror == 87 else None  # ERROR_INVALID_PARAMETER
            try:
                status = _winapi.WaitForSingleObject(handle, 0)
                if status == _winapi.WAIT_TIMEOUT:
                    return True
                if status == _winapi.WAIT_OBJECT_0:
                    return False
                return None
            finally:
                _winapi.CloseHandle(handle)
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return None
    return True


def dead_waiter(ticket):
    pids, separator, _ = ticket.partition(":")
    # Older tickets carry only a heartbeat, so they age out at the same deadline.
    return bool(separator) and any(process_alive(int(pid)) is False for pid in pids.split(","))


def require_live_owners(owners, waiters, ticket, save):
    if not all(process_alive(pid) is True for pid in owners):
        if waiters.pop(ticket, None) is not None:
            save()
        raise ReadUnavailable("admission waiter owner unavailable")


def wait_for_capacity(directory, requests, plan, repositories, cap_repository, default_branch, *, hook=False):
    owners = (os.getpid(), *owner_pids(hook))
    ticket = ",".join(map(str, owners)) + ":" + uuid.uuid4().hex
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

            def save():
                save_state(state_path, state)

            for key, last_seen in list(waiters.items()):
                if now - last_seen >= WAITER_SECONDS or (key != ticket and dead_waiter(key)):
                    del waiters[key]
            require_live_owners(owners, waiters, ticket, save)
            waiters[ticket] = now
            position = list(waiters).index(ticket) + 1
            snapshot = current_snapshot(
                state, now, lambda: refresh_snapshot(repositories, cap_repository, default_branch), save,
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
                    require_live_owners(owners, waiters, ticket, save)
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
        stdin=subprocess.DEVNULL, text=True, stderr=subprocess.DEVNULL,
    ).strip()


def plan_command(stage, command, deadline, *, cwd=None, allow_missing=False):
    try:
        timeout = deadline - time.monotonic()
        if timeout <= 0:
            raise subprocess.TimeoutExpired(command, 0)
        return subprocess.run(command, cwd=cwd, stdin=subprocess.DEVNULL, check=True,
                              capture_output=True, timeout=timeout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        if allow_missing and isinstance(error, subprocess.CalledProcessError) and error.returncode == 1:
            return None
        raise ReadUnavailable(f"workflow plan {stage} failed ({type(error).__name__})") from None


def read_plan(source, reserve_source, event, workflow):
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (source, reserve_source)):
        raise ReadUnavailable("workflow plan input validation failed (ValueError)")

    deadline = time.monotonic() + 20
    reserve_root = os.environ.get("HOSTED_RUNNER_RESERVE_SOURCE_DIR") or None
    lookup = ["git", "rev-parse", "--verify", "--quiet", reserve_source + "^{commit}"]
    if plan_command("reserve lookup", lookup, deadline, cwd=reserve_root, allow_missing=True) is None:
        # Resolving a remote tip does not put its object in the reserve clone.
        fetch = ["git", "fetch", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance",
                 "origin", reserve_source]
        plan_command("reserve fetch", fetch, deadline, cwd=reserve_root)

    command = ["node", str(PLANNER), source, reserve_source, event]
    if workflow:
        command.append(workflow)
    result = plan_command("budget calculation", command, deadline)
    try:
        return json.loads(result.stdout)
    except (TypeError, ValueError) as error:
        raise ReadUnavailable(f"workflow plan budget response failed ({type(error).__name__})") from None


def hook_requests(repository, updates):
    for update in updates:
        _, local_sha, remote_ref, remote_sha = update.split()
        if not local_sha.strip("0"):
            continue
        if remote_ref.startswith("refs/tags/"):
            sha = commit(local_sha)
            yield sha, {"repository": repository, "event": "push", "sha": sha}
        if remote_ref.startswith("refs/heads/") and remote_sha.strip("0"):
            branch = remote_ref.removeprefix("refs/heads/")
            yield local_sha, {"repository": repository, "event": "pull_request", "branch": branch, "sha": local_sha}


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
        plan = read_plan(source, args.reserve_sha, target["event"], args.workflow)
        requests.append({**target, "planned": plan["planned"], "downstream": plan["downstream"]})
    if requests:
        try:
            wait_for_capacity(directory, requests, plan, repositories, cap_repository, args.default_branch,
                              hook=args.hook)
        except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError) as error:
            raise ReadUnavailable(f"admission queue unavailable ({type(error).__name__})") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository", type=repository_name)
    parser.add_argument("--reserve-sha", help="commit that defines the automatic workflow reserve")
    parser.add_argument("--default-branch", default="main")
    parser.add_argument("--source-sha", help="commit that defines the target workflow")
    parser.add_argument("--event", help="GitHub workflow event, including the original event for reruns")
    parser.add_argument("--branch", help="expected head branch")
    parser.add_argument("--head-sha", help="expected head commit when known")
    parser.add_argument("--workflow", help="one workflow filename for dispatch or rerun")
    parser.add_argument("--run-id", type=int, help="rerun target")
    parser.add_argument("--after-attempt", type=int, help="rerun target's existing attempt")
    parser.add_argument("--hook", action="store_true", help="read git pre-push ref updates from stdin")
    args = parser.parse_args()

    # Child commands are invoked by the configured App reader with an installation token.
    if not args.repository or not args.reserve_sha:
        parser.error("--repository and --reserve-sha are required")
    try:
        admit(args)
    except ReadUnavailable as error:
        print(f"Hosted-runner admission unavailable: {error}", file=sys.stderr)
        return 1
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError) as error:
        print(f"Hosted-runner admission configuration unavailable ({type(error).__name__})", file=sys.stderr)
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
