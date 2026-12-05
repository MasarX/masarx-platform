"""GitHub CLI calls for the Delivery operator tools.

Set DELIVERY_GITHUB_COMMAND to a JSON argv array ending in the GitHub CLI
executable. Use the project's approved authentication. Defaults to ["gh"].
Set GH_REPO to OWNER/REPO if the checkout cannot resolve its repository.
"""

import argparse
import json
import os
import re
import subprocess


def positive_int(value):
    if not value.isascii() or not value.isdecimal() or int(value) < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return int(value)


def gh(*args, payload=None):
    prefix = json.loads(os.environ.get("DELIVERY_GITHUB_COMMAND", '["gh"]'))
    if not isinstance(prefix, list) or not prefix or not all(isinstance(part, str) and part for part in prefix):
        raise SystemExit("DELIVERY_GITHUB_COMMAND must be a nonempty JSON array of arguments")
    result = subprocess.run(
        [*prefix, *args],
        input=json.dumps(payload) if payload is not None else None,
        stdout=subprocess.PIPE,
        encoding="utf-8",
        check=True,
        timeout=120,
    )
    return json.loads(result.stdout)


def repository():
    repo = os.environ.get("GH_REPO") or gh("repo", "view", "--json", "nameWithOwner")["nameWithOwner"]
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repo):
        raise SystemExit("GH_REPO must be OWNER/REPO")
    return f"repos/{repo}"


def api(path, *, method="GET", payload=None):
    args = ["-X", method, path]
    if payload is not None:
        args.extend(["--input", "-"])
    return gh("api", *args, payload=payload)


def pages(path, key):
    return [item for page in gh("api", path, "--paginate", "--slurp") for item in page[key]]


def active_pr_runs(repo):
    for status in ("queued", "in_progress"):
        yield from pages(
            f"{repo}/actions/runs?event=pull_request&status={status}&per_page=100", "workflow_runs"
        )
