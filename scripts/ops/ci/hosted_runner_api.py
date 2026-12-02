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
        self.connection = HTTPSConnection("api.github.com", timeout=12)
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


def stderr_class(stderr):
    for line in (stderr or b"")[-4096:].splitlines():
        if line == b"REST snapshot unavailable: ReadUnavailable":
            return "rest_unavailable"
        if line in (b"REST snapshot unavailable: KeyError", b"REST snapshot unavailable: TypeError",
                    b"REST snapshot unavailable: ValueError"):
            return "rest_response_invalid"
        if line in (b"OSError: [Errno 9] Bad file descriptor",
                    b"OSError: [WinError 6] The handle is invalid"):
            return "invalid_handle"
        if line == b"App command deadline expired":
            return "app_deadline"
    return "unclassified" if stderr else "empty"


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
            env=env, stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=timeout,
        )
        return json.loads(result.stdout)
    except subprocess.CalledProcessError as error:
        raise ReadUnavailable(
            f"App read failed through {setting} (exit={error.returncode} stderr={stderr_class(error.stderr)})"
        ) from None
    except subprocess.TimeoutExpired:
        raise ReadUnavailable(f"App read timed out through {setting}") from None
    except OSError:
        raise ReadUnavailable(f"App read could not start through {setting}") from None
    except ValueError:
        raise ReadUnavailable(f"App read returned invalid JSON through {setting}") from None
