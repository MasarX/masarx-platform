"""GitHub REST collection and configured App command execution."""

from email.utils import parsedate_to_datetime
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
GITHUB_HOST = "github.com"
REPOSITORY = re.compile(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", re.ASCII)


class ReadUnavailable(RuntimeError):
    """A read failed or cannot establish full coverage."""


def repository_name(value):
    if not REPOSITORY.fullmatch(value):
        raise ValueError("expected OWNER/REPO")
    return value.lower()


class ActionsAPI:
    def __init__(self, budget=REST_BUDGET):
        token = os.environ.get("GH_TOKEN")
        if not token:
            raise ReadUnavailable("App token missing")
        self.connection = HTTPSConnection(f"api.{GITHUB_HOST}", timeout=12)
        self.headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "User-Agent": "hosted-runner-accounting",
        }
        self.requests = 0
        self.limit = budget
        self.last_request = 0.0
        self.response_date = None

    def response_time(self):
        """GitHub's clock at the last successful REST read, at HTTP Date precision."""
        try:
            stamp = parsedate_to_datetime(self.response_date)
            if stamp.tzinfo is None:
                raise ValueError
            return int(stamp.timestamp())
        except (TypeError, ValueError, OverflowError) as error:
            raise ReadUnavailable("GitHub response date unavailable") from error

    def get(self, path, **query):
        if self.requests >= self.limit:
            raise ReadUnavailable("REST request budget exhausted")
        # Keep requests serial and under 240 REST points per minute.
        time.sleep(max(0, 0.25 - (time.monotonic() - self.last_request)))
        self.last_request = time.monotonic()
        self.requests += 1
        url = path + ("?" + urlencode(query) if query else "")
        try:
            self.connection.request("GET", url, headers=self.headers)
            response = self.connection.getresponse()
            body = response.read()
            if response.status != 200:
                raise ReadUnavailable(f"GitHub REST returned HTTP {response.status}")
            self.response_date = response.getheader("Date")
            remaining = response.getheader("X-RateLimit-Remaining")
            if remaining is not None:
                self.limit = min(self.limit, self.requests + int(remaining))
            return json.loads(body)
        except (HTTPException, OSError, ValueError) as error:
            raise ReadUnavailable("GitHub REST read failed") from error


def rows(api, path, key, first=None, **query):
    if first is None:
        first = api.get(path, per_page=PAGE_SIZE, **query)
    total = first["total_count"]
    results = list(first[key])
    for page in range(2, (total + PAGE_SIZE - 1) // PAGE_SIZE + 1):
        response = api.get(path, page=page, per_page=PAGE_SIZE, **query)
        if response["total_count"] != total:
            raise ReadUnavailable(f"{key} changed during pagination")
        results.extend(response[key])
    if len(results) != total or len({row["id"] for row in results}) != total:
        raise ReadUnavailable(f"incomplete pagination for {key}")
    return results


def app_command(setting, repository):
    owner, repo = repository.split("/")
    try:
        prefix = json.loads(os.environ[setting])
        if not isinstance(prefix, list) or not prefix or not all(isinstance(part, str) for part in prefix):
            raise ValueError
        return [part.replace("{owner}", owner).replace("{repo}", repo) for part in prefix]
    except (KeyError, ValueError) as error:
        raise ReadUnavailable(f"missing or invalid {setting}") from error


def run_with_app(command, *args, timeout=None, payload=None):
    env = {name: value for name, value in os.environ.items()
           if not name.upper().startswith(("GH_", "GITHUB_"))}
    try:
        result = subprocess.run(
            [*command, *args], input=payload, env=env, capture_output=True, check=True, timeout=timeout,
        )
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise ReadUnavailable("App command failed") from error


def read_with_app(setting, repository, script, *args, timeout=None):
    return run_with_app(app_command(setting, repository), sys.executable, "-B", "-E", "-s", str(Path(script).resolve()),
                        *args, timeout=timeout)
