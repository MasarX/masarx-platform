"""Use slot_waits.py YYYY-MM-DDTHH or slot_waits.py --self-check.

Report per-lead CI slot wait p50 and p90 in seconds. Set CI_SLOT_DIR to the same
shared state directory used by ci_slot.sh.
"""

import argparse
from collections import defaultdict
from statistics import median
import sys

from ci_slot import CAPACITY, state_dir


def p90(values):
    return sorted(values)[round(0.9 * (len(values) - 1))]


def waits_for_hour(path, hour):
    waits = defaultdict(list)
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return waits
    for line in lines:
        fields = line.split()
        if len(fields) == 4 and fields[0].startswith(hour):
            waits[fields[1]].append(int(fields[3]))
    return waits


def main(hour):
    waits = waits_for_hour(state_dir() / "waits.log", hour)
    for lead in CAPACITY:
        values = waits[lead]
        summary = f"{len(values)} claims, wait p50 {median(values):g} s, p90 {p90(values)} s" if values else "0 claims"
        print(f"{lead}: {summary}")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-check"]:
        assert p90([30, 2, 11, 1, 3, 15, 17, 20, 22, 40]) == 30
        assert p90([4]) == 4
        sys.exit(0)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("hour", metavar="YYYY-MM-DDTHH")
    main(parser.parse_args().hour)
