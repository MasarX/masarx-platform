#!/usr/bin/env bash
# Usage: ci_slot.sh LEAD PR, or ci_slot.sh --self-check.
# Run from the repository checkout. Requires Python 3.9+.
# A local lock for use away from the shared workstation, where the leads' shared slot command is the lock.
# Push, or mark ready with refresh_pr_ci.sh, after SLOT. See ci_slot.py and delivery_github.py for settings.
exec "${PYTHON:-python}" -B "$(dirname -- "${BASH_SOURCE[0]}")/ci_slot.py" "$@"
