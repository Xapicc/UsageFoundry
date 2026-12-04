/**
 * Boot hook. Runs once per server process, before the first request.
 *
 * Exists for restart recovery: a run that was in progress when the process died
 * still holds its folder in the database, and the folder claim would keep every
 * later run out of it until someone noticed.
 *
 * Next compiles this file for the edge runtime as well as node, so the import
 * has to be both dynamic *and* nested inside a positive `NEXT_RUNTIME` check —
 * that exact shape is what lets the bundler drop it from the edge build. An
 * early return instead leaves the import reachable, and webpack then tries to
 * resolve better-sqlite3's `node:fs` for the edge and fails.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Before anything else, and before the reconcile guard below, so a dev
    // server that re-evaluates this module says it again: an install with no
    // `UF_AUTH_TOKEN` serves every route in this app to anyone who can reach
    // the port, and the whole of what was wrong with that was that nothing
    // anywhere said so. Read from `process.env` rather than through
    // `lib/config` so the refusal cannot be delayed behind a module that
    // touches the filesystem.
    const { authBootSignal } = await import("./lib/authGuard");
    const signal = authBootSignal({
      token: process.env.UF_AUTH_TOKEN ?? "",
      allowNoAuth: process.env.UF_ALLOW_NO_AUTH ?? "",
    });
    if (signal.kind === "refused") {
      console.error(signal.message);
      // Exit rather than throw. A rejected `register()` is logged by Next and
      // the server carries on listening, which is precisely the state this
      // refusal exists to make unreachable.
      process.exit(1);
    }
    if (signal.kind === "unauthenticated" || signal.kind === "short") {
      console.warn(signal.message);
    }

    const g = globalThis as unknown as { __ufReconciled?: boolean };
    if (g.__ufReconciled) return;
    g.__ufReconciled = true;

    // Before anything opens the database or claims the directory it lives in.
    // `configCheck.ts` carries the reasoning for which of these refuses and
    // which warns; what is decided here is only what a refusal *does*.
    //
    // It exits rather than throwing. A rejected `register()` is logged by Next
    // and the server then serves anyway, which for a `DATA_DIR` this process
    // cannot write — or one it was never given — means a container that answers
    // /login and writes every row to a file the next rebuild deletes. Exiting
    // is what makes "refuses to start" true; `restart: unless-stopped` turns it
    // into a visible restart loop with this message at the top of every attempt,
    // which is louder than any log line and is the point.
    const { configProblems } = await import("./lib/configCheck");
    const problems = configProblems();
    for (const p of problems.filter((x) => x.severity === "warn")) {
      console.warn(`[usagefoundry] Configuration: ${p.message}`);
    }
    const refusals = problems.filter((p) => p.severity === "refuse");
    if (refusals.length > 0) {
      for (const p of refusals) {
        console.error(`[usagefoundry] Refusing to start. ${p.message}`);
      }
      process.exit(1);
    }

    // Set for Next and already read by it: `start-server.js` asks once, before
    // it loads the app, and nothing else in Next reads it. It is deleted because
    // every child copies this environment, and inherited it would switch Next's
    // signal handling off in any Next server an agent starts in its own
    // repository too, where a listener of that project's own that does not
    // exit would then outlive the agent's `kill`. The handler at the end of
    // this function is why the server sets it.
    delete process.env.NEXT_MANUAL_SIG_HANDLE;

    // What the stacks export, said once — and only said, never merged into
    // this process's environment.
    //
    // `scripts/apply-stacks.mjs` ran before this server did and wrote the block
    // to a file, because a child of the entrypoint cannot put anything into its
    // parent's environment. `agentEnvironment` (`lib/stacks.ts`) is what hands
    // it to the agents, at every spawn that drops the uid. It used to be merged
    // in here, and this process is root, as is every child it spawns without
    // dropping the uid — so a stack's `PYTHONPATH` reached root's interpreters
    // and its `HTTPS_PROXY` this server's own outbound calls (board task
    // `76b451aa`).
    //
    // A key the operator set in `.env` or compose still wins, and is left off
    // this line: their answer is the one the agents get.
    const { stackEnvironment } = await import("./lib/stacks");
    const exported = Object.keys(stackEnvironment()).filter((key) => process.env[key] === undefined);
    if (exported.length > 0) {
      console.log(`[usagefoundry] stacks export ${exported.sort().join(", ")} to every agent.`);
    }

    const { reconcileOnBoot, releaseStackWaits, shutdownRuns } =
      await import("./lib/orchestrator");

    // Which arrangement this install is in, said once, before anything spawns.
    // The unseparated case is a *silent* absence of a boundary — the app looks
    // and behaves identically — and an operator who has pinned `user:` back to
    // their own uid, or who runs this outside the container, has no other way
    // to find out that `/proc`, `DATA_DIR` and the capability file are reachable
    // by every agent. A misconfiguration throws instead, out of this same call,
    // so it stops the boot rather than the first run.
    // The sandbox line beside it says the other half of the same question —
    // which uid a child runs as, and then what confines what it may touch. It
    // reads "none" today and is here anyway, because that is the reading an
    // operator has to be able to see; a line that only appears once a sandbox
    // exists says nothing at all about the installs that have none.
    const { describeSeparation, describeSandbox } = await import("./lib/privsep");
    console.warn(`[usagefoundry] ${describeSeparation()}`);
    console.warn(`[usagefoundry] ${describeSandbox()}`);

    // A warning and not a refusal: Codex is optional, so an install without it
    // still boots. Every spawn of a name listed here fails with this same
    // sentence instead of being handed to a child to find on the agents' PATH.
    const { unresolvedExecutableWarnings } = await import("./lib/config");
    for (const warning of unresolvedExecutableWarnings()) {
      console.warn(`[usagefoundry] ${warning}`);
    }

    // Every reconciler below reads "this row says running, therefore the
    // process that owned it died with my predecessor". That inference is only
    // available to the server that owns this data directory, and it stopped
    // being true the day an agent ran `npm run dev` inside a worktree of this
    // app: `next dev` runs this very file, inherited DATA_DIR pointed it at the
    // live database, and it closed out three runs whose agents were mid-cycle
    // and went on working for another minute. So the claim gates all four,
    // rather than each of them re-deriving it.
    const { claimDataDir, ownsDataDir, releaseDataDir } = await import(
      "./lib/serverLock"
    );
    await claimDataDir();

    // `ownsDataDir()` rather than the boolean `claimDataDir` just returned.
    // They agree here — nothing can take the directory in the microtask between
    // them — and the point is that ownership is a thing this app *asks*, at the
    // moment it acts on it, everywhere. A captured boot-time answer was how the
    // heartbeat came to restamp a lock that had changed hands.
    if (ownsDataDir()) {
      // Once, at boot, and idempotent. Without it the relative cost guard is
      // silent on an install that already has the history to speak from - which
      // is the operator most likely to try the feature and conclude it does
      // nothing. Bounded, so a very large `runs` table costs one bounded pass
      // per boot rather than one long one.
      //
      // This used to run *above* the claim, which made it the only thing in
      // this function that opened the database before this process was told
      // whether it owns it — an `UPDATE` over another server's rows, and, for a
      // server held off by `scripts/restore-db.mjs`, a cached connection to the
      // file the restore is about to rename away. See
      // `docs/agent/concurrency-and-ownership/server-lock.md`.
      const { backfillTaskSignatures } = await import("./lib/orchestrator");
      const backfilled = backfillTaskSignatures();
      if (backfilled) {
        console.log(
          `[usagefoundry] gave ${backfilled} existing run(s) a task signature, ` +
            `so the relative cost guard can read their history.`,
        );
      }

      // What this boot's stacks did not install, into the archive a restart
      // does not erase. The boot log already said it and the boot log is a
      // scrollback buffer the restart destroys — `db.ts:182-184`, and the
      // restart is exactly when an operator comes looking.
      //
      // One row per stack and never per step: the table is capped at 500 rows
      // and sized for boot-frequency writes, so a per-step row on an install
      // with a few stacks would evict everything else in it.
      //
      // Behind the ownership claim like every other durable write below, and it
      // is a no-op off the container anyway: the receipts live in a named volume
      // no host process has, so a dev server finds none and writes nothing.
      const { recordOpsEvent } = await import("./lib/ops");
      const { stackFaults, STACK_FAULT_EVENT } = await import("./lib/stacks");
      for (const fault of stackFaults()) {
        recordOpsEvent("warn", STACK_FAULT_EVENT, {
          stack: fault.name,
          status: fault.status,
          reason: fault.reason,
        });
      }

      await reconcileOnBoot();

      // Same problem, different table: a review is a child process too, and a
      // row left saying `running` would spin a progress indicator for ever.
      // Called from here rather than from inside `reconcileOnBoot` so that
      // `orchestrator.ts` does not have to import `review.ts`, which imports it.
      const { reconcileReviewsOnBoot } = await import("./lib/review");
      const strandedAssists = reconcileReviewsOnBoot();

      // A validation among them was holding a task open, and the settle that
      // closes it died with the old process — so the close happens here.
      // And a claim still queued behind one was never started at all.
      const { closeStrandedValidations, closeQueuedValidations } = await import(
        "./lib/validation"
      );
      closeStrandedValidations(strandedAssists);
      closeQueuedValidations();

      // And a resolution among them left its merge open in a checkout, since
      // its `after` is the only thing that closes one. Left open, the Land card
      // offered to commit the conflict markers onto the branch.
      const { abortInterruptedResolutions } = await import("./lib/land");
      await abortInterruptedResolutions(
        strandedAssists.filter((row) => row.kind === "resolve").map((row) => row.run_id),
      );

      // And once more for the merge queue, where the rule is stricter than for
      // either of those: a queued merge is *cancelled*, never resumed. It writes
      // into the operator's own checkout, and a server coming back up and merging
      // four branches into the tree someone is working in is the one thing a
      // queue must never do by itself.
      const { reconcileMergeQueueOnBoot } = await import("./lib/mergeQueue");
      await reconcileMergeQueueOnBoot();

      // The fourth child process, and the same rule as the first three: the chat
      // turn died with the process, so the row says so. Nothing is re-asked — a
      // chat turn is a question somebody put minutes ago, and answering it
      // unattended is spend nobody is present to want.
      const { reconcileChatsOnBoot } = await import("./lib/chat");
      reconcileChatsOnBoot();

      // Last, because it reads what the others left: a workflow instance the
      // process died half way through halting. `reconcileOnBoot` has already
      // closed out its running and queued members and the waiting ones behind
      // them; a *paused* one inside the resume grace period survives that on
      // purpose, and so does a waiting one behind it or behind held work, and
      // without this the sweeper would re-queue the one, or a release pass
      // admit the other, under a workflow the page says is stopped.
      const { reconcileBlocksOnBoot, reconcileHaltsOnBoot } = await import(
        "./lib/workflows"
      );
      // A block deciding what to start when the process died, and every block
      // behind it in an instance this boot left nothing alive in. Same rule as
      // a `waiting` run and for the same reason: what it was waiting for has
      // just been closed out, and re-deciding hours later, unattended, is spend
      // nobody is present to want. After `reconcileOnBoot` for a second reason
      // as well as the first: that pass keeps a recently `paused` member on
      // purpose, and this one mirrors that grace rather than overriding it, so
      // it has to be able to read what survived. Before the halt reconciler, so
      // what that one finds live is only the runs — a `stopping` instance's
      // blocks come down here whatever its members are doing.
      reconcileBlocksOnBoot();
      reconcileHaltsOnBoot();

      // A run waiting for a stack was waiting for exactly this restart, and the
      // receipts the applier wrote before `exec` are on disk by now. After the
      // two workflow reconcilers, so a member of an instance this boot has
      // halted is stopped there rather than re-queued here, and so the
      // re-queue meets an instance whose blocks are already in the state the
      // next advance reads.
      releaseStackWaits();

      // And the schedules, which are the one thing here that would otherwise
      // start an agent *because* the server restarted. Every fire time that
      // passed while this process was not running is recorded as missed and the
      // cursor jumps to now — the queued-run rule and the queued-merge rule
      // arrived at from a third direction. It also starts the timer, gated on
      // the same claim as everything above: two servers firing one schedule is
      // one window pressed twice.
      const { reconcileSchedulesOnBoot } = await import("./lib/schedules");
      reconcileSchedulesOnBoot();

      // The same rule for the other clock in this app. Dreaming's cursor is a
      // an instant rather than a day, and a boot moves it to the boot instant
      // whatever it finds — so a server coming back at noon writes nothing
      // about a 03:04 that passed while it was down. Its timer is started here
      // for the schedules' reason: two processes deciding one night would point
      // two agents at one vault, and the vault has no version control behind it.
      const { reconcileDreamingOnBoot, repairDreamingNotePaths, startDreaming } = await import(
        "./lib/dreamingRun"
      );
      reconcileDreamingOnBoot();
      startDreaming();

      // Once per install: rows attached while the parser kept the last line of
      // an item's report hold the hub that links the note, and the reconciler
      // never overwrites a path. After `reconcileOnBoot`, so a run that was live
      // when the process died is already terminal and is read. A failure is
      // logged and does not stop the boot; the key is unset, so the next boot
      // tries again.
      try {
        const repaired = repairDreamingNotePaths();
        if (repaired) {
          console.log(
            `[usagefoundry] pointed ${repaired} Dreaming note(s) at the note an item ` +
              `created rather than the hub that links it.`,
          );
        }
      } catch (err) {
        console.error("[usagefoundry] could not repair Dreaming note paths", err);
      }

      // And the one sweep that deletes rather than reconciles. Gated on the
      // same claim as everything above, for a reason of its own: it decides
      // what is safe to discard from the *live* state — which runs have
      // settled, which checkouts nothing holds — and a process that does not
      // own this directory is reading another server's answers to both.
      const { startRetentionSweeper } = await import("./lib/retention");
      startRetentionSweeper();

      // Behind the claim because it sets and lifts the hold on new work, and
      // after the reconcilers because lifting it starts whatever they left
      // queued. An update that restarted this process is settled by it.
      const { startUpdates } = await import("./lib/updates");
      startUpdates();

      // And the model list's one unattended writer. Behind the same claim
      // because a check writes the catalogue every run is validated against,
      // and two processes doing that would each record ids the other then
      // finds already offered.
      const { startModelDiscovery } = await import("./lib/modelDiscovery");
      startModelDiscovery();
      // The Codex list's writer, behind the same claim for the same reason.
      const { startCodexModelDiscovery } = await import("./lib/codexModelDiscovery");
      startCodexModelDiscovery();
    } else {
      // Not "starting without closing anything out" any more, which read like a
      // benign notice on a process that then admitted runs and spawned billed
      // agents. This server is read-only for as long as it is up: every writer
      // asks `ownsDataDir()` at the moment it would write, and the same
      // sentence is on `/api/health` and above every page, because a warning
      // into a container's stdout is not a signal anybody receives.
      console.warn(
        "[usagefoundry] Another server process already holds this data " +
          "directory. This one is read-only: it serves every page, and refuses " +
          "to start, resume, merge or spend anything. Only one process may " +
          "write to a UsageFoundry data directory — it cannot be scaled to a " +
          "second replica. Stop the other server and restart this one if that " +
          "is not what you meant.",
      );
    }

    // Agents are spawned into their own process group so a kill reaches the
    // commands they started. That also takes them out of the terminal's
    // foreground group, so Ctrl-C during `npm run dev` no longer reaches them
    // on its own — without this, quitting the dev server would leave a real,
    // billed agent running. Under Docker the container cgroup already handles
    // it and this is redundant.
    //
    // It is `await`ed now, and that is the change: this used to be
    // `killAllAgents(sig)` and `process.exit(0)` on the next line, so not one
    // of the suspended `startRun` frames ever resumed and nothing after
    // `await runIteration(...)` ever ran. Every in-flight cycle's spend went
    // with it — `reconcileKilledCycle` exists for exactly that and was
    // unreachable from here — along with the two columns saying a cycle is open.
    // `shutdownRuns` is bounded (`SHUTDOWN_GRACE_MS`) and returns as soon as
    // nothing is left in flight, so an idle server still exits at once.
    //
    // None of that happens unless `NEXT_MANUAL_SIG_HANDLE` is set where the
    // server starts (the Dockerfile and `npm start`). Without it Next's own
    // handler closes the HTTP server and calls `process.exit(0)` about a tenth
    // of a second after the signal, which is before any of the grace above.
    //
    // With it set, this is the only listener, so a repeated signal has to be
    // absorbed here: `once` left the second one to Node's default action, which
    // killed the server mid-grace with 143 and left the cycle unreconciled. A
    // second Ctrl-C from somebody watching a server that has not exited yet is
    // the ordinary way to send one, and a SIGINT followed by a SIGTERM also
    // used to start a second `shutdownRuns` beside the first. SIGKILL is still
    // the way to give up on the wait.
    let shuttingDownOn: NodeJS.Signals | null = null;
    const onSignal = (sig: NodeJS.Signals) => {
      if (shuttingDownOn) {
        console.warn(
          `[usagefoundry] ${sig} ignored: already shutting down on ` +
            `${shuttingDownOn}, which ends by itself once the work cycles in ` +
            "flight have settled. SIGKILL ends it now, and loses what it is " +
            "still recovering.",
        );
        return;
      }
      shuttingDownOn = sig;
      void (async () => {
        try {
          const { closed, recovered } = await shutdownRuns(sig);
          // `recovered` counts both paths: a loop reconciling its own killed
          // cycle inside the grace, which is the ordinary case, and the
          // mop-up after it. Counting the mop-up alone printed 0 beside a
          // row that carried the recovered spend.
          if (closed > 0) {
            console.warn(
              `[usagefoundry] Stopped ${closed} run(s) on ${sig}; recovered the ` +
                `spend of ${recovered} interrupted work cycle(s). They are on the ` +
                "runs page, and can be picked up together.",
            );
          }
        } catch (err) {
          // A shutdown that cannot account for its cycles still has to be a
          // shutdown. Reported rather than swallowed, because the alternative
          // is a container that hangs until Docker's grace period kills it.
          console.error("[usagefoundry] Shutdown reconciliation failed:", err);
        } finally {
          // Hand the directory back explicitly. Without this the next boot —
          // which for `restart: unless-stopped` is immediate — finds a lock
          // that is still inside its stale window and has to watch a dead pid
          // for four seconds before it may reconcile anything.
          //
          // The exit is this handler's alone now that Next's is off. Nothing
          // above it may throw past it: Next's `unhandledRejection` listener
          // only logs, so a throw here would leave a server that ignores every
          // further signal.
          releaseDataDir();
          process.exit(0);
        }
      })();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
}
