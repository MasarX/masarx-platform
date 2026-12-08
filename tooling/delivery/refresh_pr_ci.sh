#!/usr/bin/env bash
# Usage: refresh_pr_ci.sh PR [PR ...], or refresh_pr_ci.sh --self-check.
# Marks each PR ready on a fresh merge ref; exits 1 unless every PR was.
# Run from the repository checkout. Requires Python 3.9+.
# See refresh_pr_ci.py and delivery_github.py for settings.
exec "${PYTHON:-python}" -B "$(dirname -- "${BASH_SOURCE[0]}")/refresh_pr_ci.py" "$@"
