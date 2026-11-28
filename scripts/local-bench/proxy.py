#!/usr/bin/env python3
"""A pass-through proxy that records every request a local cycle sends.

  proxy.py LISTEN_PORT UPSTREAM_PORT OUT.jsonl

Each line of OUT.jsonl is one request: its arrival, first byte and end times,
its status, and for /v1/messages its body and the usage the answer's stream
ended with (thinking tokens included). Point the sign-in at LISTEN_PORT and
the server at UPSTREAM_PORT; the answer is streamed back chunk by chunk, so a
cycle sees the same stream it would without the proxy.
"""

from __future__ import annotations

import http.client
import http.server
import json
import re
import sys
import threading
import time

HOP_HEADERS = {"transfer-encoding", "content-length", "connection", "keep-alive", "host"}
USAGE = re.compile(rb'"usage":\s*(\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})')
TAIL_BYTES = 6000


class Recorder:
    def __init__(self, upstream: int, out: str) -> None:
        self.upstream = upstream
        self.out = out
        self.lock = threading.Lock()
        self.count = 0

    def next_id(self) -> int:
        with self.lock:
            self.count += 1
            return self.count

    def write(self, record: dict) -> None:
        with self.lock, open(self.out, "a") as handle:
            handle.write(json.dumps(record) + "\n")


def handler_for(recorder: Recorder) -> type[http.server.BaseHTTPRequestHandler]:
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args: object) -> None:
            pass

        def forward(self) -> None:
            length = int(self.headers.get("content-length") or 0)
            body = self.rfile.read(length) if length else b""
            record = {"rid": recorder.next_id(), "t0": time.time(), "method": self.command, "path": self.path}
            upstream = http.client.HTTPConnection("127.0.0.1", recorder.upstream, timeout=3600)
            headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_HEADERS}
            upstream.request(self.command, self.path, body=body, headers=headers)
            response = upstream.getresponse()
            self.send_response(response.status)
            for key, value in response.getheaders():
                if key.lower() not in HOP_HEADERS:
                    self.send_header(key, value)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            first_byte, size, tail = None, 0, b""
            while chunk := response.read1(65536):
                first_byte = first_byte or time.time()
                size += len(chunk)
                tail = (tail + chunk)[-TAIL_BYTES:]
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            record.update(first_byte=first_byte, t1=time.time(), status=response.status, resp_bytes=size)
            usages = USAGE.findall(tail)
            if usages:
                record["usage_tail"] = json.loads(usages[-1])
            if body and self.path.startswith("/v1/messages"):
                record["body"] = json.loads(body)
            recorder.write(record)

        do_POST = forward
        do_GET = forward

    return Handler


def main(argv: list[str]) -> None:
    listen, upstream, out = int(argv[0]), int(argv[1]), argv[2]
    server = http.server.ThreadingHTTPServer(("0.0.0.0", listen), handler_for(Recorder(upstream, out)))
    server.daemon_threads = True
    server.serve_forever()


if __name__ == "__main__":
    main(sys.argv[1:])
