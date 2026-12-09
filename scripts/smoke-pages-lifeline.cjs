// Preloaded (`node --require`) into the server `scripts/smoke-pages.mjs` starts,
// so that the server ends when the pass that started it does, however it ends.
//
// The pass's own signal handlers cannot cover a SIGKILL, and a work cycle that
// ends under the pass is exactly that. Without this the server was reparented
// to pid 1 and kept running for hours — one at a full core — in a working
// directory that had since been deleted. The starter hands this process one end
// of a pipe it never writes to; the kernel closes the starter's end when it
// dies by any means, so end-of-file here is the starter's death, with no
// polling and no window in which a recycled pid could pass for the parent.
// Killing this process alone is enough because neither `server.js` nor
// `next start` forks a child of its own (measured 2026-12-09).
//
// CommonJS because `--require` is the preload flag that reaches a CommonJS
// entry point (`server.js`, `next`) as well as an ES one.
"use strict";

const net = require("node:net");

const fd = Number(process.env.UF_SMOKE_LIFELINE_FD);
// Removed before the server reads its environment, so that anything it spawns
// — which inherits this preload through execArgv — does not try to adopt an
// fd number that means something else in that process.
delete process.env.UF_SMOKE_LIFELINE_FD;

if (Number.isInteger(fd) && fd > 2) {
  const lifeline = new net.Socket({ fd, readable: true, writable: false });
  // SIGKILL rather than process.exit: exit handlers would log, and with the
  // starter gone the server's stdout and stderr are pipes nobody reads, so a
  // log line is an EPIPE rather than a message. Nothing here has a state worth
  // flushing — the data directory is a throwaway the starter made.
  const die = () => process.kill(process.pid, "SIGKILL");
  lifeline.on("end", die);
  lifeline.on("close", die);
  lifeline.on("error", die);
  lifeline.resume();
  // The server's listening socket is what keeps it alive; this must not.
  lifeline.unref();
}
