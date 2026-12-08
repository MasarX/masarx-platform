"""GitHub CLI calls for the Delivery operator tools.

Set DELIVERY_GITHUB_COMMAND to the approved App helper's JSON argv array
ending in the GitHub CLI executable.
Set GH_REPO to OWNER/REPO if the checkout cannot resolve its repository.
"""

import argparse
import json
import os
import re
import signal
import subprocess

COMMAND_TIMEOUT_SECONDS = 120


def positive_int(value):
    if not value.isascii() or not value.isdecimal() or int(value) < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return int(value)


def command(environ):
    message = "DELIVERY_GITHUB_COMMAND must be the approved App helper's nonempty JSON argv array"
    try:
        prefix = json.loads(environ.get("DELIVERY_GITHUB_COMMAND", ""))
    except ValueError:
        raise ValueError(message) from None
    if not isinstance(prefix, list) or not prefix or not all(isinstance(part, str) and part for part in prefix):
        raise ValueError(message)
    return prefix


def gh(*args, payload=None, timeout=None):
    argv = [*command(os.environ), *args]
    data = json.dumps(payload) if payload is not None else None
    options = {"stdout": subprocess.PIPE, "encoding": "utf-8"}
    limit = COMMAND_TIMEOUT_SECONDS if timeout is None else min(timeout, COMMAND_TIMEOUT_SECONDS)
    if timeout is None or os.name == "nt":
        # On Windows, the approved App helper contains its children in a job.
        result = subprocess.run(argv, input=data, check=True, timeout=limit, **options)
        return json.loads(result.stdout)

    # Killing only the App helper would let its gh child continue the request.
    with subprocess.Popen(argv, stdin=subprocess.PIPE if data is not None else None,
                          start_new_session=True, **options) as process:
        try:
            stdout, _ = process.communicate(data, timeout=limit)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        if process.returncode:
            raise subprocess.CalledProcessError(process.returncode, argv)
    return json.loads(stdout)


def repository():
    repo = os.environ.get("GH_REPO") or gh("repo", "view", "--json", "nameWithOwner")["nameWithOwner"]
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repo):
        raise ValueError("GH_REPO must be OWNER/REPO")
    return f"repos/{repo}"


def api(path, *, method="GET", payload=None, timeout=None):
    args = ["-X", method, path]
    if payload is not None:
        args.extend(["--input", "-"])
    return gh("api", *args, payload=payload, timeout=timeout)


def pages(path, key):
    return [item for page in gh("api", path, "--paginate", "--slurp") for item in page[key]]


def active_pr_runs(repo):
    for status in ("queued", "in_progress"):
        yield from pages(
            f"{repo}/actions/runs?event=pull_request&status={status}&per_page=100", "workflow_runs"
        )
