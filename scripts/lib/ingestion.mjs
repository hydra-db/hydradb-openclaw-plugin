// Controls what the plugin ingests by itself, for a host that loads the plugin as a JS module in
// its own process (see engine-runner.mjs): pause it, resume it, and wait until HydraDB has
// finished it. The host reports each turn's start and end, and asks before it starts a save.

const DEFAULT_TIMEOUT_MS = 600000;
// Timers take at most 2^31-1 ms; a day is the longest wait.
const MAX_TIMEOUT_MS = 86400000;
// Test-only overrides, so the suites need not wait the real intervals.
const POLL_MS = Number(process.env.HYDRADB_AWAIT_POLL_MS) || 1000;
const TURN_GRACE_MS = Number(process.env.HYDRADB_AWAIT_TURN_GRACE_MS) || 10000;
// Time the engine needs to start and to finish the status read it is in when its deadline passes.
const ENGINE_MARGIN_MS = 20000;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/** Wait for `promise`, at most `ms`. */
async function within(promise, ms) {
  let timer;
  await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(timer);
}

/**
 * @param {object} options
 * @param {ReturnType<import("./engine-runner.mjs").createEngineRunner>} options.engine the runner the host starts its saves on
 * @param {{ code: string, message: string }} options.unendedTurn the error to report for a turn
 *   whose end the host never reported
 */
export function createIngestion({ engine, unendedTurn }) {
  let paused = false;
  // Per session, the turn that has not ended, and whether it is ingested.
  const openTurns = new Map();
  // Sessions with an ingested turn, whose failed saves awaitCompletion() retries.
  const sessions = new Set();

  /** Wait until the ingested turns open now have ended, or `until`; return an error for each that did not. */
  async function waitForOpenTurns(until) {
    const open = [...openTurns].filter(([, turn]) => turn.ingested);
    const isOpen = ([sessionId, turn]) => openTurns.get(sessionId) === turn;
    while (Date.now() < until && open.some(isOpen)) await delay(50);
    const unended = open.filter(isOpen).map(([sessionId]) => sessionId);
    for (const sessionId of unended) openTurns.delete(sessionId);
    return unended.map((sessionId) => ({ id: sessionId, ...unendedTurn }));
  }

  return {
    /** Whether ingestion is paused. It is not when the process starts. */
    get paused() {
      return paused;
    },

    /** Stop ingesting. A turn that already started is still ingested. */
    pause() {
      paused = true;
    },

    /** Ingest again. A turn that started while paused is still left out. */
    resume() {
      paused = false;
    },

    /**
     * Record that a turn started. Hosts report a turn's end after its reply is out, so whether it
     * is ingested is settled here.
     * @returns {boolean} whether the turn is ingested
     */
    startTurn(sessionId) {
      const turn = { ingested: !paused };
      openTurns.set(sessionId, turn);
      if (turn.ingested) sessions.add(sessionId);
      return turn.ingested;
    },

    /**
     * Record that the session's turn ended.
     * @returns {boolean} whether to save it; true for a turn whose start was not recorded
     */
    endTurn(sessionId) {
      const turn = openTurns.get(sessionId);
      openTurns.delete(sessionId);
      return turn?.ingested ?? true;
    },

    /**
     * Wait for the open turns and the background saves, retry the saves that failed, and wait
     * until HydraDB has finished every accepted item, all within `timeoutMs`.
     * - completed: everything is finished, or there was nothing to wait for
     * - failed: nothing is pending, but an item failed or could not be saved
     * - timeout: `pending` items are left, and a later call waits for them again
     * - unavailable: HydraDB is not configured or refused the key; only `message` is set
     * @param {{ timeoutMs?: number, env?: NodeJS.ProcessEnv }} [options] `env` is the engine's environment
     * @returns {Promise<{ status: "completed" | "failed" | "timeout", message: string, pending: number,
     *   completed: number, failed: number, errors: { id: string, code: string, message: string }[], waitedMs: number }
     *   | { status: "unavailable", message: string }>}
     */
    async awaitCompletion({ timeoutMs = DEFAULT_TIMEOUT_MS, env } = {}) {
      const started = Date.now();
      const deadline = started + Math.min(timeoutMs, MAX_TIMEOUT_MS);
      const unended = await waitForOpenTurns(Math.min(deadline, started + TURN_GRACE_MS));
      await within(engine.settled(), deadline - Date.now());

      const remaining = Math.max(0, deadline - Date.now());
      const input = { session_ids: [...sessions], timeout_ms: remaining, poll_ms: POLL_MS };
      const out = await engine.run("await-completion", JSON.stringify(input), { env, timeoutMs: remaining + ENGINE_MARGIN_MS });
      let result;
      try {
        result = JSON.parse(String(out).trim().split("\n").pop());
      } catch {
        result = { pending: 1, completed: 0, failed: 0, errors: [], stalled: true };
      }
      if (result.error) return { status: "unavailable", message: result.message };

      const errors = [...unended, ...result.errors];
      const status = result.pending > 0 ? "timeout" : errors.length ? "failed" : "completed";
      const message = {
        completed: "Ingestion successful",
        failed: `${errors.length} item(s) failed or could not be saved; the first: ${errors[0]?.id}: ${errors[0]?.message}`,
        timeout: result.stalled
          ? "The ingestion check did not finish in time."
          : `${result.pending} item(s) are still being processed.`
      }[status];
      return {
        status,
        message,
        pending: result.pending,
        completed: result.completed,
        failed: unended.length + result.failed,
        errors,
        waitedMs: Date.now() - started
      };
    }
  };
}
