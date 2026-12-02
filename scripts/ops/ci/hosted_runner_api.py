"""Read-only GitHub REST collection through a configured App-token command."""

from http.client import HTTPException, HTTPSConnection
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlencode


PAGE_SIZE = 100
FILTERED_RUN_LIMIT = 1000
REST_BUDGET = 2500
REQUEST_TIMEOUT = 12
REPOSITORY = re.compile(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", re.ASCII)


class ReadUnavailable(RuntimeError):
    """A read failed or cannot establish full coverage."""


class InconsistentPage(ReadUnavailable):
    """The shapes are valid, but the rows and counts do not agree."""


def page_total(response, key):
    total = response["total_count"]
    if type(total) is not int or total < 0 or not isinstance(response[key], list):
        raise ReadUnavailable(f"invalid pagination for {key}")
    return total


def repository_name(value):
    if not REPOSITORY.fullmatch(value):
        raise ValueError("expected OWNER/REPO")
    return value.lower()


class ActionsAPI:
    def __init__(self, budget=REST_BUDGET, *, deadline=None):
        token = os.environ.get("GH_TOKEN")
        if not token:
            raise ReadUnavailable("App token missing")
        self.connection = HTTPSConnection("api.github.com", timeout=REQUEST_TIMEOUT)
        self.deadline = deadline
        self.headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "hosted-runner-accounting",
        }
        self.requests = 0
        self.limit = budget
        self.last_request = 0.0

    def get(self, path, **query):
        if self.requests >= self.limit:
            raise ReadUnavailable("REST request budget exhausted")
        # Keep requests serial and under 240 REST points per minute.
        now = time.monotonic()
        delay = max(0, self.last_request + 0.25 - now)
        if self.deadline is not None and now + delay >= self.deadline:
            raise ReadUnavailable("REST read deadline expired")
        time.sleep(delay)
        self.last_request = time.monotonic()
        timeout = REQUEST_TIMEOUT
        if self.deadline is not None:
            timeout = min(timeout, self.deadline - self.last_request)
            if timeout <= 0:
                raise ReadUnavailable("REST read deadline expired")
        self.requests += 1
        url = path + ("?" + urlencode(query) if query else "")
        try:
            self.connection.timeout = timeout
            if self.connection.sock is not None:
                self.connection.sock.settimeout(timeout)
            self.connection.request("GET", url, headers=self.headers)
            response = self.connection.getresponse()
            body = response.read()
            if response.status != 200:
                raise ReadUnavailable(f"GitHub REST returned HTTP {response.status}")
            remaining = response.getheader("X-RateLimit-Remaining")
            if remaining is not None:
                self.limit = min(self.limit, self.requests + int(remaining))
            payload = json.loads(body)
            if self.deadline is not None and time.monotonic() >= self.deadline:
                raise ReadUnavailable("REST read deadline expired")
            return payload
        except (HTTPException, OSError, ValueError) as error:
            raise ReadUnavailable("GitHub REST read failed") from error


def rows(api, path, key, first=None, **query):
    if first is None:
        first = api.get(path, per_page=PAGE_SIZE, **query)
    total = page_total(first, key)
    results, seen = [], set()
    for offset in range(0, max(1, total), PAGE_SIZE):
        response = first if not offset else api.get(path, page=offset // PAGE_SIZE + 1, per_page=PAGE_SIZE, **query)
        if page_total(response, key) != total:
            raise InconsistentPage(f"{key} changed during pagination")
        batch = response[key]
        if len(batch) != min(PAGE_SIZE, total - offset):
            raise InconsistentPage(f"incomplete pagination for {key}")
        ids = [row["id"] for row in batch]
        if any(type(row_id) is not int or row_id <= 0 for row_id in ids):
            raise ReadUnavailable(f"invalid row identity in {key}")
        unique = set(ids)
        if len(unique) != len(ids) or seen & unique:
            raise InconsistentPage(f"duplicate row identity in {key}")
        seen.update(unique)
        results.extend(batch)
    return results


def read_with_app(setting, repository, script, *args, timeout=None):
    owner, repo = repository.split("/")
    try:
        prefix = json.loads(os.environ[setting])
        if not isinstance(prefix, list) or not prefix or not all(isinstance(part, str) for part in prefix):
            raise ValueError
        command = [part.replace("{owner}", owner).replace("{repo}", repo) for part in prefix]
    except (KeyError, ValueError) as error:
        raise ReadUnavailable(f"missing or invalid {setting}") from error

    env = {name: value for name, value in os.environ.items()
           if name.upper() not in {"GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_DEBUG"}}
    try:
        result = subprocess.run(
            [*command, sys.executable, "-B", "-E", "-s", str(Path(script).resolve()), *args],
            env=env, capture_output=True, check=True, timeout=timeout,
        )
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise ReadUnavailable(f"App read failed through {setting}") from error
