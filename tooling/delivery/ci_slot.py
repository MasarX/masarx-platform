"""Claim a per-lead slot while pull-request CI is in flight.

Set CI_SLOT_DIR to the shared state directory; the default is in the user's
cache directory. Give each repository its own directory and switch all
claimants together when adopting the OS lock file. CI_SLOT_COUNT overrides
the lead's capacity (delivery 2, qa 1, design 1) and must agree among claimants.
Slots have two minutes for PR CI to appear after a push.
"""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import os
from pathlib import Path
import subprocess
import sys
import time

import delivery_github as github


CAPACITY = {"delivery": 2, "qa": 1, "design": 1}
DEFAULT_STATE = Path.home() / ".cache" / "delivery-ci-slots"


def state_dir():
    return Path(os.environ.get("CI_SLOT_DIR", DEFAULT_STATE))


def try_lock(handle):
    try:
        if os.name == "nt":
            import msvcrt

            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError as error:
        if error.errno not in {errno.EACCES, errno.EAGAIN}:
            raise
        return False


@contextmanager
def mutex(path):
    # Closing the handle releases the lock even if a claimer dies.
    with path.open("a+b") as handle:
        while not try_lock(handle):
            time.sleep(2)
        yield


def is_open_pr(repo, pr):
    try:
        return github.api(f"{repo}/pulls/{pr}")["state"] == "open"
    except subprocess.CalledProcessError:
        return False


def held_pr(slot):
    try:
        number, _ = slot.read_text(encoding="utf-8").split()
        return github.positive_int(number), time.time() - slot.stat().st_mtime
    except FileNotFoundError:
        return None, 0


def available_slot(repo, slots, pr):
    owners = [held_pr(slot) for slot in slots]
    for index, (number, _) in enumerate(owners, 1):
        if number == pr:
            return index, number

    busy = None
    for index, (number, age) in enumerate(owners, 1):
        if number is None:
            return index, None
        if age < 120:
            continue
        if busy is None:
            busy = {pull["number"] for run in github.active_pr_runs(repo) for pull in run["pull_requests"]}
        if number not in busy:
            return index, number
    return None


def claim_slot(repo, directory, lead, capacity, pr):
    directory.mkdir(parents=True, exist_ok=True)
    slots = [directory / f"slot{index}" / "held" for index in range(1, capacity + 1)]
    started = time.monotonic()
    while True:
        with mutex(directory / ".lock"):
            result = available_slot(repo, slots, pr)
            if result is not None:
                index, previous = result
                stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                slot = slots[index - 1]
                slot.parent.mkdir(exist_ok=True)
                pending = slot.with_suffix(".tmp")
                pending.write_text(f"{pr} {stamp}\n", encoding="utf-8")
                pending.replace(slot)
                with mutex(directory.parent / ".waits.lock"):
                    with (directory.parent / "waits.log").open("a", encoding="utf-8") as log:
                        log.write(f"{stamp} {lead} {pr} {int(time.monotonic() - started)}\n")
                suffix = f" (was {previous})" if previous is not None else ""
                print(f"SLOT {lead}/{index} PR#{pr}{suffix}", flush=True)
                return
        print(f"WAIT {lead}: {capacity} slot(s) held by PRs with CI in flight", flush=True)
        time.sleep(60)


def run(lead, pr):
    repo = github.repository()
    if not is_open_pr(repo, pr):
        print(f"REFUSED: could not verify #{pr} is an open pull request; claim with the PR number", file=sys.stderr)
        return 2
    capacity = github.positive_int(os.environ.get("CI_SLOT_COUNT", str(CAPACITY[lead])))
    claim_slot(repo, state_dir() / lead, lead, capacity, pr)
    return 0


def self_check():
    from tempfile import TemporaryDirectory
    from unittest.mock import patch

    with TemporaryDirectory() as scratch:
        path = Path(scratch) / ".lock"
        with mutex(path):
            with path.open("a+b") as competitor:
                assert not try_lock(competitor)
        with path.open("a+b") as competitor:
            assert try_lock(competitor)

    with patch.dict(os.environ, {"GH_REPO": "example/project", "CI_SLOT_DIR": "configured"}):
        with patch.object(github, "api", side_effect=subprocess.CalledProcessError(1, "gh")) as lookup:
            with patch(f"{__name__}.claim_slot") as claim:
                assert run("delivery", 12) == 2
                lookup.assert_called_once_with("repos/example/project/pulls/12")
                claim.assert_not_called()


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        self_check()
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("lead", choices=CAPACITY)
    parser.add_argument("pr", type=github.positive_int)
    args = parser.parse_args()
    sys.exit(run(args.lead, args.pr))
