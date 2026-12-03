"""Publish browser actions and timing without recorded auth, request or console values."""

import json
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

TRACE_FIELDS = {
    "context-options": ("version", "origin", "browserName", "wallTime", "monotonicTime", "contextId"),
    "before": ("callId", "startTime", "class", "method", "pageId", "parentId"),
    "after": ("callId", "endTime"),
    "input": ("callId", "point"),
}


def keep_event(event):
    kind = event["type"]
    if kind not in TRACE_FIELDS:
        return None
    result = {"type": kind, **{key: event[key] for key in TRACE_FIELDS[kind] if key in event}}
    if kind == "context-options":
        result["options"] = {}
    if kind == "before":
        result["params"] = {}
    if kind == "after" and "error" in event:
        result["error"] = {"name": "Error", "message": "Browser action failed"}
    return result


def save_trace(source, target):
    with ZipFile(source) as raw, ZipFile(target, "w", compression=ZIP_DEFLATED) as clean:
        for name in raw.namelist():
            if not name.endswith(".trace") or name == "test.trace":
                continue
            events = [keep_event(json.loads(line)) for line in raw.read(name).splitlines()]
            if any(events):
                clean.writestr(name, "\n".join(json.dumps(event) for event in events if event) + "\n")
                clean.writestr(name.removesuffix(".trace") + ".network", "")


def main():
    source, destination = map(Path, sys.argv[1:])
    for trace in sorted(source.glob("*/trace.zip")):
        result = destination / trace.parent.name
        result.mkdir(parents=True, exist_ok=True)
        save_trace(trace, result / "trace.zip")
    for screenshot in sorted(source.glob("*/test-failed-*.png")):
        result = destination / screenshot.parent.name
        result.mkdir(parents=True, exist_ok=True)
        (result / screenshot.name).write_bytes(screenshot.read_bytes())


if __name__ == "__main__":
    assert keep_event({"type": "console", "text": "private"}) is None
    assert keep_event({"type": "before", "params": {"cookies": ["private"]}}) == {"type": "before", "params": {}}
    main()
