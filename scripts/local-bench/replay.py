#!/usr/bin/env python3
"""Time the request after a tool search at a long context.

  replay.py PORT BEFORE.json AFTER.json PAD_CHARS PAD_SOURCE_DIR

BEFORE and AFTER are two consecutive request bodies proxy.py recorded from one
session: the last one before a ToolSearch and the first after it, which adds
the found tool. Both get the same PAD_CHARS of source text appended to their
first user message, so the conversation they share is long, and each is sent
with max_tokens 1, so only time to first token is measured: BEFORE twice (cold,
then cached), then AFTER twice. A server that keeps its cached prefix across
the search answers AFTER in about the time the new turn's few hundred tokens
take; one whose prompt head changed prefills the whole conversation again.
"""

from __future__ import annotations

import http.client
import json
import sys
import time
from pathlib import Path


def padding(source: Path, chars: int) -> str:
    parts, size = [], 0
    for path in sorted(source.rglob("*.py")):
        text = f"\n===== {path.name} =====\n{path.read_text(errors='replace')}"
        parts.append(text)
        size += len(text)
        if size > chars:
            break
    return "".join(parts)[:chars]


def padded(path: Path, pad: str) -> dict:
    body = json.loads(path.read_text())
    body["max_tokens"] = 1
    body["stream"] = False
    first = body["messages"][0]
    if isinstance(first["content"], str):
        first["content"] = [{"type": "text", "text": first["content"]}]
    first["content"].append({"type": "text", "text": f"<reference-file>\n{pad}\n</reference-file>"})
    return body


def send(port: int, body: dict) -> dict:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3600)
    started = time.time()
    headers = {"content-type": "application/json", "anthropic-version": "2023-06-01", "authorization": "Bearer x"}
    connection.request("POST", "/v1/messages", json.dumps(body), headers)
    response = connection.getresponse()
    answer = json.loads(response.read())
    return {"seconds": round(time.time() - started, 3), "status": response.status, "usage": answer.get("usage", answer)}


def main(argv: list[str]) -> None:
    port, before, after, chars, source = int(argv[0]), Path(argv[1]), Path(argv[2]), int(argv[3]), Path(argv[4])
    pad = padding(source, chars)
    first, second = padded(before, pad), padded(after, pad)
    timings = {
        "before_cold": send(port, first),
        "before_warm": send(port, first),
        "after": send(port, second),
        "after_again": send(port, second),
    }
    print(json.dumps(timings, indent=1))


if __name__ == "__main__":
    main(sys.argv[1:])
