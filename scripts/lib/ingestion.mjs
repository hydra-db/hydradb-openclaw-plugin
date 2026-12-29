// Controls what the plugin ingests by itself, for a host that loads the plugin as a JS module in
// its own process (see engine-runner.mjs): pause it, resume it, and wait until HydraDB has
// finished it. The host reports each turn's start and end here, and this module starts the saves
// and syncs, so it knows every one of them and how it ended.
//
// What is saved but not finished is kept in pending-ingest.json (see state.mjs), so it survives
// this process. awaitCompletion() works on it in short engine runs (`plugin.mjs ingestion`):
// list what is not finished, poll its status, send what is not accepted yet or was dropped by
// HydraDB, and forget what a caller was told.

import { extractVisibleText } from "./sanitize.mjs";

const DEFAULT_TIMEOUT_MS = 600000;
// Timers take at most 2^31-1 ms; a day is the longest wait.
const MAX_TIMEOUT_MS = 86400000;
// Test-only overrides, so the suites need not wait the real intervals.
const POLL_MS = Number(process.env.HYDRADB_AWAIT_POLL_MS) || 1000;
const TURN_GRACE_MS = Number(process.env.HYDRADB_AWAIT_TURN_GRACE_MS) || 10000;
// A save or a sync that failed is tried again after POLL_MS, then after twice as long, up to this.
const MAX_RETRY_MS = 10000;
// How often this module looks whether something it waits for in this process has changed.
const LOOK_AGAIN_MS = 50;
// How long one engine run polls. Between two runs this module looks again at its own clock.
const POLL_RUN_MS = 15000;
// What the engine may take past the deadline to answer with what it already knows.
const ANSWER_MARGIN_MS = 1500;
// A host runs the turns of one session one after another, so a turn that has not ended when the
// next one of its session starts is waited for TURN_GRACE_MS longer. Any turn is waited for at
// most an hour, and its prompt is kept for longer than a host lets a turn run.
const TURN_WAIT_MS = 60 * 60 * 1000;
const TURN_KEEP_MS = 48 * 60 * 60 * 1000;
// How long after an attempt without an answer the same run id still means a retry: the host can
// compact the session first. Not for longer, as OpenClaw 2026.6.35 uses a session's id as the run
// id of every scheduled job in it.
const RETRY_MS = 10 * 60 * 1000;
const SAVES_AT_ONCE = 6;
const MAX_FAILED_TURNS = 50;
// A sync HydraDB answers but does not complete, for example over an unreadable file.
const MAX_SYNC_TRIES = 3;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const backoff = (tries) => Math.min(MAX_RETRY_MS, POLL_MS * 2 ** tries);

/** The result of `promise`, or undefined when it takes longer than `ms`. */
async function within(promise, ms) {
  let timer;
  const result = await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
  clearTimeout(timer);
  return result;
}

class Unavailable extends Error {}

/** The runner lane of one session, in which its recall, saves and retries happen in order. */
export const turnLane = (sessionId) => `turn:${sessionId}`;

/**
 * @param {object} options
 * @param {ReturnType<import("./engine-runner.mjs").createEngineRunner>} options.engine
 */
export function createIngestion({ engine }) {
  let paused = false;
  // The turns that have no answer yet, by run id:
  // { sessionId, prompt, ingested, startedAt, waitUntil, retryUntil }.
  const openTurns = new Map();
  // The saves and syncs in the background, and those that failed: { sessionId, failure, done, begin }.
  const runs = new Set();
  // The awaitCompletion() calls in progress.
  const calls = new Set();
  // The engine run that forgets what the last answer reported.
  let forgetting = Promise.resolve();

  /** One step of the engine's `ingestion` subcommand; undefined when it takes longer than `ms`. */
  async function step(input, { env, lane, ms = Infinity }) {
    const run = engine.start("ingestion", JSON.stringify(input), { env, lane });
    const ended = ms === Infinity ? await run : await within(run, ms);
    if (!ended || ended.timedOut) return undefined;
    let answer;
    try {
      answer = JSON.parse(ended.stdout.trim().split("\n").pop());
    } catch {
      throw new Unavailable("The HydraDB engine stopped without an answer.");
    }
    if (answer.unavailable) throw new Unavailable(answer.unavailable);
    return answer;
  }

  /**
   * Run `attempt(tries)` in the background; it resolves with a failure ({ message, final }) or
   * nothing. A run that failed stays in `runs`, and begin() tries it again.
   */
  function startRun({ sessionId = null, attempt }) {
    const run = { sessionId, tries: 0, failure: undefined, ended: false };
    run.begin = () => {
      run.failure = undefined;
      run.ended = false;
      run.done = attempt(run.tries++).then((failure) => {
        run.failure = failure;
        run.ended = true;
        settleRun(run);
      });
    };
    runs.add(run);
    run.begin();
    return run;
  }

  function settleRun(run) {
    if (!run.failure) runs.delete(run);
    const failed = [...runs].filter((other) => other.failure && (other.sessionId === null) === (run.sessionId === null));
    // Every retry of a sync is a full sync, so one failed sync stands for all of them.
    const surplus = failed.length - (run.sessionId === null ? 1 : MAX_FAILED_TURNS);
    for (const other of failed.slice(0, Math.max(0, surplus))) runs.delete(other);
  }

  /** Sync in the background; when that fails, awaitCompletion() syncs the whole workspace. */
  function startSync(subcommand, input, env) {
    startRun({
      attempt: async (tries) => {
        if (tries === 0) {
          const { code } = await engine.start(subcommand, JSON.stringify(input), { env });
          return code === 0 ? undefined : { message: "the workspace sync failed" };
        }
        try {
          const failure = (await step({ op: "sync" }, { env }))?.failure;
          return failure && { ...failure, final: failure.final ?? tries >= MAX_SYNC_TRIES };
        } catch (error) {
          return { message: error.message, unavailable: true };
        }
      }
    });
  }

  /** Wait until `run` has worked, beginning it again when it failed, until `isOver()`. */
  async function finishRun(run, { deadline, isOver }) {
    for (let tries = 0; !isOver(); ) {
      if (run.ended && (!run.failure || run.failure.final)) return;
      if (run.failure) {
        if (run.failure.unavailable && tries) throw new Unavailable(run.failure.message);
        await delay(Math.min(tries && backoff(tries - 1), deadline - Date.now()));
        tries += 1;
        // Another call can have begun it meanwhile.
        if (run.failure && !isOver()) run.begin();
      }
      await within(run.done, Math.min(POLL_RUN_MS, deadline - Date.now()));
    }
  }

  /**
   * Wait until HydraDB has finished every item of the call, sending first what it did not accept
   * yet, until `isOver()`. An item is { id, session, since, changedAt }, and once it is finished also
   * { result, seenAt, code, message }. More items can come while `call.adding` is not 0.
   */
  async function finishItems(call) {
    const { items, env, deadline, isOver } = call;
    const sending = new Set();
    let refused;
    while (!isOver() && !refused) {
      const open = [...items.values()].filter((item) => !item.result);
      if (!open.length && !call.adding) return;
      const now = Date.now();
      for (const { session } of open.filter((item) => item.save?.at <= now)) {
        if (sending.has(session) || sending.size >= SAVES_AT_ONCE) continue;
        sending.add(session);
        saveItems(session, open.filter((item) => item.save && item.session === session), env)
          .catch((error) => (refused = error))
          .finally(() => sending.delete(session));
      }
      const waiting = open.filter((item) => !item.save);
      if (!waiting.length) {
        await delay(LOOK_AGAIN_MS);
        continue;
      }
      // Items that come or are sent meanwhile are polled from the next run on.
      const isChanging = call.adding > 0 || waiting.length < open.length;
      const until = Math.min(deadline, now + (isChanging ? 2 * POLL_MS : POLL_RUN_MS));
      const answer = await step(
        { op: "poll", ids: waiting.map((item) => item.id), timeout_ms: until - now, poll_ms: POLL_MS },
        { env, ms: until - now + ANSWER_MARGIN_MS }
      );
      if (answer?.failure) throw new Unavailable(answer.failure.message);
      const byId = new Map(waiting.map((item) => [item.id, item]));
      // An item another call has reported meanwhile has its result already, see useUp().
      const settled = (answer?.settled ?? []).filter(({ id }) => !byId.get(id).result);
      for (const { id, ...result } of settled) Object.assign(byId.get(id), result);
      for (const id of answer?.unsent ?? []) byId.get(id).save = { at: 0, tries: 0 };
    }
    if (refused) throw refused;
  }

  /** Send items of one session that are not accepted yet, in order with its new turns. */
  async function saveItems(session, items, env) {
    const answer = await step(
      { op: "save", session_id: session, ids: items.map((item) => item.id) },
      { env, lane: turnLane(session) }
    );
    for (const item of items.filter((candidate) => !candidate.result)) {
      const message = answer?.failure?.message ?? answer?.retry?.find((retry) => retry.id === item.id)?.message;
      if (answer?.failure?.final) {
        Object.assign(item, { result: "failed", seenAt: Date.now(), code: "SAVE_FAILED", message });
      } else if (!answer || message !== undefined) {
        item.save = { at: Date.now() + backoff(item.save.tries), tries: item.save.tries + 1, problem: message };
      } else {
        item.save = undefined;
      }
    }
  }

  /** Wait until every one of `turns` has ended, or is not waited for any longer. */
  async function waitForTurns(turns, isOver) {
    while (!isOver() && turns.some((turn) => isOpen(turn))) await delay(LOOK_AGAIN_MS);
  }

  const isOpen = (turn) => !turn.ended && Date.now() < turn.waitUntil;

  /** Everything the call covers, from its start to its last status: throws Unavailable. */
  async function complete(call) {
    const { env, started, deadline, items, turns, saves, isOver } = call;
    const listItems = async () => {
      const answer = await step({ op: "list" }, { env, ms: deadline + ANSWER_MARGIN_MS - Date.now() });
      if (answer?.failure) throw new Unavailable(answer.failure.message);
      return answer?.items.map((item) => ({ ...item, listedAt: Date.now() }));
    };
    // A list that starts after it was asked for. Sessions that ask at the same time share one.
    let list = listItems();
    let nextList;
    const listAgain = () =>
      (nextList ??= list.then(() => {
        nextList = undefined;
        return (list = listItems());
      }));

    const atStart = await list;
    if (!atStart) throw new Unavailable("The HydraDB engine did not answer in time.");
    // A session with a turn or a save in progress adds its items when that has ended, and so does
    // a sync (session null). The items of the others are there already.
    const busy = new Map();
    const workOf = (session) => busy.get(session) ?? busy.set(session, { turns: [], saves: [] }).get(session);
    for (const turn of turns) workOf(turn.sessionId).turns.push(turn);
    for (const save of saves) workOf(save.sessionId).saves.push(save);
    const addItems = (listed) => listed.forEach((item) => items.set(item.id, item));
    const addWhenEnded = async (session, work) => {
      await waitForTurns(work.turns, isOver);
      const ended = work.turns.flatMap((turn) => turn.save ?? []);
      ended.forEach((save) => saves.add(save));
      await Promise.all([...work.saves, ...ended].map((run) => finishRun(run, call)));
      const listed = await listAgain();
      if (!listed) call.unlisted.add(session);
      addItems((listed ?? atStart).filter((item) => item.session === session));
      call.adding -= 1;
    };
    // Another call can have passed on a result meanwhile. It is out of date when the item was saved
    // again after it.
    const hasResult = (item) => items.get(item.id)?.seenAt >= item.changedAt;
    addItems(atStart.filter((item) => !busy.has(item.session) && item.since <= started && !hasResult(item)));
    call.adding = busy.size;
    await Promise.all([finishItems(call), ...[...busy].map(([session, work]) => addWhenEnded(session, work))]);
  }

  /** What the call knows now, as awaitCompletion() returns it. */
  function report({ started, items, turns, saves, unlisted }) {
    const settled = [...items.values()].filter((item) => item.result);
    const open = [...items.values()].filter((item) => !item.result);
    const errors = settled.filter((item) => item.result === "failed").map(({ id, code, message }) => ({ id, code, message }));
    let unsaved = 0;
    for (const run of saves) {
      if (run.failure?.final) errors.push({ id: "workspace-sync", code: "SYNC_FAILED", message: run.failure.message });
      else if (!run.ended || run.failure) unsaved += 1;
    }
    // The save in progress of a session has its item in `open` already.
    const saving = new Set([...saves].filter((run) => !run.ended).map((run) => run.sessionId));
    for (const session of saving) if (open.some((item) => item.session === session)) unsaved -= 1;
    const openTurns = turns.filter(isOpen).length;
    // The engine did not say in time what these sessions saved. Each is pending, once.
    const isCounted = (session) =>
      [...open.map((item) => item.session), ...turns.filter(isOpen).map((turn) => turn.sessionId)].includes(session) ||
      [...saves].some((run) => run.sessionId === session && !run.failure?.final && (!run.ended || run.failure));
    const unknown = [...unlisted].filter((session) => !isCounted(session)).length;
    const pending = open.length + unsaved + openTurns + unknown;

    const status = pending ? "timeout" : errors.length ? "failed" : "completed";
    const problem = [...open.map((item) => item.save?.problem), ...[...saves].map((run) => run.failure?.message)].find(Boolean);
    const message = {
      completed: "Ingestion successful",
      failed: `${errors.length} item(s) failed or could not be saved; the first: ${errors[0]?.id}: ${errors[0]?.message}`,
      timeout: [
        `${pending} item(s) are still being processed.`,
        openTurns && `${openTurns} of them are turns that have not ended.`,
        problem && `A save has not worked yet: ${problem}`
      ].filter(Boolean).join(" ")
    }[status];
    return {
      status,
      message,
      pending,
      completed: settled.filter((item) => item.result === "completed").length,
      failed: errors.length,
      errors,
      waitedMs: Date.now() - started
    };
  }

  /** The caller of `call` is told its result: later calls do not report it, calls in progress still do. */
  function useUp(call, env) {
    const settled = [...call.items.values()].filter((item) => item.result);
    for (const run of call.saves) if (run.failure?.final) runs.delete(run);
    for (const other of calls) {
      if (other === call) continue;
      for (const item of settled) {
        const own = other.items.get(item.id);
        if (!own && item.since <= other.started) other.items.set(item.id, { ...item });
        // Not when the other call found the item after this result: it can have been saved again.
        else if (own && !own.result && own.listedAt <= item.seenAt) Object.assign(own, item);
      }
    }
    if (!settled.length) return;
    const items = settled.map(({ id, seenAt }) => ({ id, seenAt }));
    const earlier = forgetting;
    forgetting = step({ op: "forget", items }, { env }).catch(() => {}).then(() => earlier);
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

    /** Record that the host restarted inside this process: ingest again, and do not wait for its old turns. */
    restart() {
      paused = false;
      for (const turn of openTurns.values()) turn.waitUntil = Math.min(turn.waitUntil, Date.now() + TURN_GRACE_MS);
    },

    /**
     * Record that a turn started. Hosts report a turn's end while its reply goes out, so whether
     * it is ingested is settled here, and its prompt is kept for its end.
     * @param {{ sessionId: string, runId?: string, prompt: string }} turn
     * @returns {boolean} whether the turn is ingested
     */
    startTurn({ sessionId, runId, prompt }) {
      const now = Date.now();
      const same = runId == null ? undefined : openTurns.get(runId);
      // A host tries a run again under its run id, and can then send an instruction of its own as
      // the prompt. It is still the same turn, with the prompt and the setting it started with.
      if (same && now < same.retryUntil) {
        same.waitUntil = same.retryUntil = now + TURN_WAIT_MS;
        return same.ingested;
      }
      for (const [key, turn] of openTurns) {
        if (now - turn.startedAt > TURN_KEEP_MS) openTurns.delete(key);
        else if (turn.sessionId === sessionId) turn.waitUntil = Math.min(turn.waitUntil, now + TURN_GRACE_MS);
      }
      const until = now + TURN_WAIT_MS;
      const turn = { sessionId, prompt, ingested: !paused, startedAt: now, waitUntil: until, retryUntil: until };
      openTurns.set(runId ?? sessionId, turn);
      return turn.ingested;
    },

    /**
     * Record that a turn ended, and save it in the background when it is ingested. Without an
     * answer in `reply`, only an attempt ended: the turn is waited for TURN_GRACE_MS longer.
     * @param {{ sessionId: string, runId?: string, reply: unknown, env?: NodeJS.ProcessEnv }} end
     *   `reply` is the assistant's message; null for a turn that failed, of which nothing is saved
     */
    endTurn({ sessionId, runId, reply, env }) {
      const key = openTurns.has(runId) ? runId : sessionId;
      // A turn whose start was not recorded here has its prompt in the engine's own state, if any.
      const turn = openTurns.get(key) ?? { ingested: true };
      if (key === runId && !extractVisibleText(reply)) {
        turn.waitUntil = Math.min(turn.waitUntil, Date.now() + TURN_GRACE_MS);
        turn.retryUntil = Date.now() + RETRY_MS;
      } else {
        openTurns.delete(key);
        turn.ended = true;
      }
      if (!turn.ingested) return;
      const input = JSON.stringify({ session_id: sessionId, turn_prompt: turn.prompt, last_assistant_message: reply });
      turn.save = startRun({
        sessionId,
        attempt: async () => {
          const { code, timedOut } = await engine.start("stop", input, { lane: turnLane(sessionId), env });
          // A stop that was stopped had recorded the turn: it waits only for HydraDB that long.
          return code === 0 || timedOut ? undefined : { message: "the turn could not be recorded" };
        }
      });
    },

    /** Sync the workspace in the background, unless ingestion is paused. */
    syncWorkspace({ env } = {}) {
      if (!paused) startSync("session-sync-hook", {}, env);
    },

    /** Sync one file in the background, unless ingestion is paused. */
    syncFile(file, { env } = {}) {
      if (!paused) startSync("post-tool-use", { tool_input: { file_path: file } }, env);
    },

    /**
     * Wait until everything the plugin was asked to save before this call is saved and finished
     * in HydraDB, within `timeoutMs`: the turns that have not ended, the saves and syncs in the
     * background, and every accepted item. What failed is tried again until the time is up. Work
     * that starts later in other sessions is not waited for.
     * - completed: everything is finished, or there was nothing to wait for
     * - failed: nothing is pending, but an item failed or could not be saved
     * - timeout: `pending` items are left, and a later call waits for them again
     * - unavailable: HydraDB cannot be used, or the engine died; only `message` is set
     * @param {{ timeoutMs?: number, env?: NodeJS.ProcessEnv, isCallerGone?: () => boolean }} [options]
     *   `env` is the engine's environment. When `isCallerGone()` the wait stops, and the next call
     *   reports what this one found.
     * @returns {Promise<{ status: "completed" | "failed" | "timeout", message: string, pending: number,
     *   completed: number, failed: number, errors: { id: string, code: string, message: string }[], waitedMs: number }
     *   | { status: "unavailable", message: string }>}
     */
    async awaitCompletion({ timeoutMs = DEFAULT_TIMEOUT_MS, env, isCallerGone = () => false } = {}) {
      const started = Date.now();
      const deadline = started + Math.min(timeoutMs, MAX_TIMEOUT_MS);
      const call = {
        env,
        started,
        deadline,
        isOver: () => call.closed || Date.now() >= deadline || isCallerGone(),
        turns: [...openTurns.values()].filter((turn) => turn.ingested && isOpen(turn)),
        saves: new Set(runs),
        items: new Map(),
        unlisted: new Set()
      };
      // From here on, a call that answers passes its results on to this one.
      calls.add(call);
      try {
        await within(forgetting, deadline - started);
        await complete(call);
        const result = report(call);
        if (!isCallerGone()) useUp(call, env);
        return result;
      } catch (error) {
        if (error instanceof Unavailable) return { status: "unavailable", message: error.message };
        throw error;
      } finally {
        call.closed = true;
        calls.delete(call);
      }
    }
  };
}
