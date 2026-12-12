#!/usr/bin/env bash
# Usage: refresh_pr_ci.sh PR --prepare [--recover-park], PR --ready HEAD, or --self-check.
# Marks one PR ready on a fresh merge ref right after its CI slot prints SLOT.
# Exit 0 READY, 1 ERROR, 2 SKIP, 3 STALE, 4 MOVED, 5 LATE; see refresh_pr_ci.py.
# Run from an up-to-date main checkout. Requires Python 3.10+.
# See refresh_pr_ci.py and delivery_github.py for settings.
exec "${PYTHON:-python}" -B "$(dirname -- "${BASH_SOURCE[0]}")/refresh_pr_ci.py" "$@"
