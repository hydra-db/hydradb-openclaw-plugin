// Tests of scripts/lib/ingestion.mjs, called directly: pause, resume and awaitCompletion over the
// real engine and the API simulator. Then the two gateway methods in index.js over a recording
// ingestion object: each calls the right function and maps its result to the RPC reply.
//
//   node --test tests/ingestion.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { createSandbox } from "../e2e/lib/sandbox.mjs";
import { startSimulator } from "../e2e/simulator.mjs";

// The module reads its test-only intervals when it loads.
process.env.HYDRADB_AWAIT_POLL_MS = "50";
process.env.HYDRADB_AWAIT_TURN_GRACE_MS = "600";
const { createEngineRunner } = await import("../scripts/lib/engine-runner.mjs");
const { createIngestion, turnLane } = await import("../scripts/lib/ingestion.mjs");

// The engine reads project config from the working directory; none may reach these tests.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-ingestion-cwd-"));
process.chdir(cwd);
process.on("exit", () => fs.rmSync(cwd, { recursive: true, force: true }));

const PROMPT = "What did we decide about the payments deploy window?";
const REPLY = "We moved the payments deploy window to Tuesday afternoon.";

/** One ingestion object over its own engine runner, sandbox and simulator, with a host's two turn events. */
async function withIngestion(label, body, settings = {}) {
  const sim = await startSimulator();
  const sb = await createSandbox(label, {
    HYDRADB_API_KEY: "sim-key",
    HYDRADB_DATABASE: "sim-db",
    HYDRADB_COLLECTION: "",
    HYDRADB_BASE_URL: sim.url,
    HYDRADB_AUTO_RECALL: "false",
    ...settings
  });
  const env = sb.env({ CLAUDE_PLUGIN_DATA: sb.dataDir });
  const engine = createEngineRunner();
  // A step of `plugin.mjs ingestion` starts when the promise that `hold.on(op)` returns resolves.
  // `hold.saves` counts the turns whose first save has ended.
  const hold = { on: () => undefined, saves: 0 };
  const start = async (subcommand, input, options) => {
    if (subcommand === "ingestion") await hold.on(JSON.parse(input).op);
    const ended = await engine.start(subcommand, input, options);
    if (subcommand === "stop") hold.saves += 1;
    return ended;
  };
  const ingestion = createIngestion({ engine: { ...engine, start } });
  let runs = 0;
  const host = {
    async start(sessionId, prompt = PROMPT, runId = `run-${(runs += 1)}`) {
      const ingested = ingestion.startTurn({ sessionId, runId, prompt });
      const input = { session_id: sessionId, prompt, ...(ingested ? {} : { ingestion_paused: true }) };
      await engine.run("user-prompt-submit", JSON.stringify(input), { lane: turnLane(sessionId), env });
      return (reply = REPLY) => ingestion.endTurn({ sessionId, runId, reply, env });
    },
    async turn(sessionId, prompt, reply) {
      (await host.start(sessionId, prompt))(reply);
    }
  };
  const saved = () => sim.requests.filter((request) => request.family === "ingest").map((request) => request.form.memories).join("\n");
  const awaitCompletion = (timeoutMs = 5000) => ingestion.awaitCompletion({ timeoutMs, env });
  try {
    await body({ sim, env, ingestion, host, saved, awaitCompletion, hold });
  } finally {
    // A run that still talks to the simulator ends when it is gone.
    await sim.close();
    await sb.cleanup();
  }
}

describe("ingestion", { concurrency: 6 }, () => {
  for (const mode of ["session-upsert", "turn"]) {
    test(`a turn started before pause() is saved, and one started while paused never is, also after resume() (${mode})`, () =>
      withIngestion("pause", async ({ ingestion, host, saved, awaitCompletion }) => {
        const end = await host.start("s");
        ingestion.pause();
        end();
        assert.equal((await awaitCompletion()).completed, 1);
        assert.ok(saved().includes(REPLY), "the turn started before pause() was not saved");

        const endPaused = await host.start("s", "Question asked while paused, about the ledger.");
        ingestion.resume();
        endPaused("Answer given while paused, about the ledger.");
        await host.turn("s", "Which team owns the billing service now?", "The platform team owns the billing service.");
        assert.equal((await awaitCompletion()).status, "completed");
        assert.ok(saved().includes("The platform team owns the billing service."), "the turn after resume() was not saved");
        assert.ok(!saved().includes("while paused"), "the turn started while paused was saved");
      }, { HYDRADB_CAPTURE_MODE: mode }));
  }

  test("pause() and resume() called twice are the same as called once, and restart() resumes", () => {
    const ingestion = createIngestion({ engine: createEngineRunner() });
    assert.equal(ingestion.paused, false, "ingestion is paused before anyone paused it");
    ingestion.pause();
    ingestion.pause();
    assert.equal(ingestion.paused, true);
    assert.equal(ingestion.startTurn({ sessionId: "s", runId: "r1", prompt: PROMPT }), false);
    ingestion.resume();
    ingestion.resume();
    assert.equal(ingestion.paused, false);
    assert.equal(ingestion.startTurn({ sessionId: "s", runId: "r1", prompt: PROMPT }), false, "resume() let a turn started while paused be saved");
    assert.equal(ingestion.startTurn({ sessionId: "s", runId: "r2", prompt: PROMPT }), true);
    ingestion.pause();
    ingestion.restart();
    assert.equal(ingestion.paused, false);
  });

  test("a run that starts again without an answer yet is the same turn; after an answer, or much later, it is a new one", () => {
    const ingestion = createIngestion({ engine: { start: async () => ({ code: 0, stdout: "" }) } });
    const start = () => ingestion.startTurn({ sessionId: "s", runId: "r", prompt: PROMPT });
    const end = (reply) => ingestion.endTurn({ sessionId: "s", runId: "r", reply });
    ingestion.pause();
    assert.equal(start(), false);
    end(null);
    ingestion.resume();
    assert.equal(start(), false, "a retry after a failed attempt took the new setting");
    end({ role: "assistant", content: [{ type: "toolCall", name: "read" }] });
    assert.equal(start(), false, "a retry after an attempt without text took the new setting");
    end(null);
    const { now } = Date;
    try {
      Date.now = () => now() + 11 * 60 * 1000;
      assert.equal(start(), true, "a run id used again 11 minutes later was taken for a retry");
    } finally {
      Date.now = now;
    }
    end(REPLY);
    ingestion.pause();
    assert.equal(start(), false, "a run id used again after an answer kept the old setting");
  });

  test("a save the engine could not list before the deadline is pending, and the next call reports it", () =>
    withIngestion("unlisted", async ({ host, hold, awaitCompletion }) => {
      let release;
      const held = new Promise((resolve) => (release = resolve));
      let lists = 0;
      hold.on = (op) => (op === "list" && ++lists > 1 ? held : undefined);
      const end = await host.start("s");
      const wait = awaitCompletion(1000);
      end();
      const { status, pending } = await wait;
      release();
      assert.deepEqual([status, pending], ["timeout", 1]);
      const next = await awaitCompletion();
      assert.deepEqual([next.status, next.completed], ["completed", 1]);
    }));

  test("a call that starts while an earlier result is being forgotten still reports what another call finds failed", () =>
    withIngestion("parallel", async ({ sim, host, hold, awaitCompletion }) => {
      let bad = { indexing_status: "processing" };
      sim.setStatus((id) => (id.includes("bad") ? bad : {}));
      await host.turn("good");
      await host.turn("bad");
      let release;
      const held = new Promise((resolve) => (release = resolve));
      hold.on = (op) => (op === "forget" ? held : undefined);
      const second = awaitCompletion(20000);
      const first = await awaitCompletion(4000);
      assert.deepEqual([first.status, first.completed], ["timeout", 1]);
      const third = awaitCompletion(20000);
      bad = { indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected it" };
      const failed = ({ status, errors }) => [status, errors.map((error) => error.code)];
      assert.deepEqual(failed(await second), ["failed", ["E1002"]]);
      release();
      assert.deepEqual(failed(await third), ["failed", ["E1002"]]);
    }));

  test("a call does not take over a result of an item that was saved again after it", () =>
    withIngestion("outdated", async ({ sim, host, hold, awaitCompletion }) => {
      const processing = { indexing_status: "processing" };
      const state = { a: {}, b: processing };
      sim.setStatus((id) => (id.includes("session:a:") ? state.a : state.b));
      await host.turn("a");
      await host.turn("b");
      const first = awaitCompletion(20000);
      // The first call has seen `a` finished, and polls only `b`.
      const lastPoll = () => sim.requests.filter((request) => request.family === "status").at(-1)?.query.ids;
      while (lastPoll() !== "claude-session:b:memory") await new Promise((resolve) => setTimeout(resolve, 20));
      state.a = processing;
      await host.turn("a", "Which team owns the billing service now?", "The platform team owns the billing service.");
      while (hold.saves < 3) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 20));
      let release;
      const held = new Promise((resolve) => (release = resolve));
      hold.on = (op) => (op === "list" ? held : undefined);
      const second = awaitCompletion(4000);
      state.b = {};
      assert.deepEqual([(await first).status, (await first).completed], ["completed", 2]);
      release();
      const { status, pending } = await second;
      assert.deepEqual([status, pending], ["timeout", 1]);
    }));

  test("awaitCompletion() is completed when every item is finished, or there is none", () =>
    withIngestion("completed", async ({ sim, host, awaitCompletion }) => {
      const nothing = { status: "completed", message: "Ingestion successful", pending: 0, completed: 0, failed: 0, errors: [], waitedMs: 0 };
      assert.deepEqual({ ...(await awaitCompletion()), waitedMs: 0 }, nothing);
      assert.equal(sim.count("status"), 0);
      let reads = 0;
      sim.setStatus(() => (++reads <= 2 ? { indexing_status: "graph_creation" } : {}));
      await host.turn("s");
      assert.deepEqual({ ...(await awaitCompletion()), waitedMs: 0 }, { ...nothing, completed: 1 });
      assert.equal(sim.count("status"), 3, "graph_creation was taken as finished");
    }));

  test("awaitCompletion() is failed when HydraDB could not process an item, and reports it once", () =>
    withIngestion("errored", async ({ sim, host, awaitCompletion }) => {
      sim.setStatus(() => ({ indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected the content" }));
      await host.turn("s");
      const result = await awaitCompletion();
      assert.deepEqual([result.status, result.pending, result.completed, result.failed], ["failed", 0, 0, 1]);
      assert.deepEqual(result.errors, [{ id: "claude-session:s:memory", code: "E1002", message: "the parser rejected the content" }]);
      assert.match(result.message, /claude-session:s:memory: the parser rejected the content/);
      assert.equal((await awaitCompletion()).status, "completed");
    }));

  test("awaitCompletion() sends a failed save again until its time is up", () =>
    withIngestion("unsaved", async ({ sim, host, awaitCompletion }) => {
      sim.setResult("ingest", "500");
      await host.turn("s");
      const result = await awaitCompletion(7000);
      assert.deepEqual([result.status, result.pending, result.failed], ["timeout", 1, 0]);
      assert.match(result.message, /A save has not worked yet: .*500/);
      sim.setResult("ingest", null);
      const next = await awaitCompletion();
      assert.deepEqual([next.status, next.completed], ["completed", 1]);
    }));

  test("awaitCompletion() is timeout when its time runs out, and a later call finishes the wait", () =>
    withIngestion("timeout", async ({ sim, host, awaitCompletion }) => {
      sim.setStatus(() => ({ indexing_status: "processing" }));
      await host.turn("s");
      const result = await awaitCompletion(600);
      assert.deepEqual([result.status, result.pending, result.completed], ["timeout", 1, 0]);
      assert.equal(result.message, "1 item(s) are still being processed.");
      sim.setStatus(() => ({}));
      const next = await awaitCompletion();
      assert.deepEqual([next.status, next.pending, next.completed], ["completed", 0, 1]);
    }));

  test("a turn that has not ended is pending", () =>
    withIngestion("unended", async ({ host, awaitCompletion }) => {
      await host.start("s");
      const result = await awaitCompletion(400);
      assert.deepEqual([result.status, result.pending, result.failed], ["timeout", 1, 0]);
      assert.equal(result.message, "1 item(s) are still being processed. 1 of them are turns that have not ended.");
    }));

  test("two awaitCompletion() calls at once both finish and both count the item", () =>
    withIngestion("concurrent", async ({ sim, host, awaitCompletion }) => {
      let reads = 0;
      sim.setStatus(() => (++reads <= 4 ? { indexing_status: "processing" } : {}));
      await host.turn("s");
      const [a, b] = await Promise.all([awaitCompletion(), awaitCompletion()]);
      assert.deepEqual([a.status, a.completed, b.status, b.completed], ["completed", 1, "completed", 1]);
    }));

  test("a workspace sync HydraDB keeps refusing is an error, reported once", () =>
    withIngestion("sync", async ({ sim, env, ingestion, awaitCompletion }) => {
      fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "# Project\nDeploys go out on Tuesday afternoons.\n");
      sim.setResult("ingest", "400");
      ingestion.syncWorkspace({ env });
      const result = await awaitCompletion(20000);
      assert.deepEqual([result.status, result.pending, result.errors.map((error) => [error.id, error.code])], ["failed", 0, [["workspace-sync", "SYNC_FAILED"]]]);
      assert.match(result.errors[0].message, /ingest failed/);
      assert.equal((await awaitCompletion()).status, "completed");
    }));

  test("awaitCompletion() is unavailable without a key, and when HydraDB refuses the key", async () => {
    await withIngestion("unconfigured", async ({ awaitCompletion }) => {
      const result = await awaitCompletion();
      assert.deepEqual(Object.keys(result), ["status", "message"]);
      assert.equal(result.status, "unavailable");
      assert.match(result.message, /not configured/);
    }, { HYDRADB_API_KEY: "" });
    await withIngestion("refused", async ({ sim, host, awaitCompletion }) => {
      sim.setResult("status", "401");
      await host.turn("s");
      const result = await awaitCompletion();
      assert.equal(result.status, "unavailable");
      assert.match(result.message, /401/);
    });
  });
});

describe("gateway wrappers", async () => {
  // index.js uses the ingestion object already on globalThis, as a second load of it does.
  const calls = [];
  let result;
  const ingestion = {
    paused: false,
    pause() {
      calls.push(["pause"]);
      this.paused = true;
    },
    resume() {
      calls.push(["resume"]);
      this.paused = false;
    },
    async awaitCompletion(options) {
      calls.push(["awaitCompletion", options]);
      return result;
    }
  };
  globalThis[Symbol.for("hydradb.openclaw")] = { runners: [], engine: createEngineRunner(), ingestion };
  const methods = {};
  (await import("../index.js")).default({
    config: { database: "from-plugin-config" },
    on() {},
    registerGatewayMethod: (name, handler) => (methods[name] = handler)
  });

  async function call(method, params) {
    calls.length = 0;
    let reply;
    await methods[method]({ params, respond: (ok, payload, error) => (reply = { ok, payload, error }) });
    return { reply, calls: [...calls] };
  }

  const OWN = ["hydradb.ingestion.awaitCompletion", "hydradb.ingestion.pause", "hydradb.ingestion.resume"];

  test("only our three methods and the two they replace are registered", () => {
    assert.deepEqual(Object.keys(methods).sort(), [...OWN, "memory.awaitIngestion", "memory.setCapture"]);
  });

  test("hydradb.ingestion.pause and .resume call their function, with any params, and reply whether saving is paused", async () => {
    for (const params of [undefined, {}, { unknown: 1 }]) {
      assert.deepEqual(await call("hydradb.ingestion.pause", params), {
        reply: { ok: true, payload: { ok: true, paused: true }, error: undefined },
        calls: [["pause"]]
      });
      assert.deepEqual(await call("hydradb.ingestion.resume", params), {
        reply: { ok: true, payload: { ok: true, paused: false }, error: undefined },
        calls: [["resume"]]
      });
    }
  });

  test("memory.setCapture calls pause() or resume() and replies with the new and the old value", async () => {
    assert.deepEqual(await call("memory.setCapture", { enabled: false }), {
      reply: { ok: true, payload: { ok: true, enabled: false, previous: true }, error: undefined },
      calls: [["pause"]]
    });
    assert.deepEqual(await call("memory.setCapture", { enabled: true, unknown: 1 }), {
      reply: { ok: true, payload: { ok: true, enabled: true, previous: false }, error: undefined },
      calls: [["resume"]]
    });
  });

  for (const name of ["hydradb.ingestion.awaitCompletion", "memory.awaitIngestion"]) {
    test(`${name} passes timeoutMs and the engine environment to awaitCompletion()`, async () => {
      result = { status: "completed", message: "Ingestion successful", pending: 0, completed: 0, failed: 0, errors: [], waitedMs: 1 };
      const given = (await call(name, { timeoutMs: 1234, unknown: 1 })).calls;
      assert.equal(given.length, 1);
      assert.equal(given[0][0], "awaitCompletion");
      assert.equal(given[0][1].timeoutMs, 1234);
      assert.equal(given[0][1].env.HYDRADB_DATABASE, process.env.HYDRADB_DATABASE || "from-plugin-config");
      assert.equal((await call(name, undefined)).calls[0][1].timeoutMs, undefined, "the default is not left to awaitCompletion()");
    });

    test(`${name} maps each result of awaitCompletion() to its reply`, async () => {
      const counts = { pending: 2, completed: 3, failed: 1, errors: [{ id: "x", code: "E", message: "m" }], waitedMs: 7 };
      const payload = async (status) => {
        result = { status, message: "Text.", ...counts };
        const { reply } = await call(name, {});
        assert.equal(reply.ok, true, `${status} was an RPC error`);
        return reply.payload;
      };
      assert.deepEqual(await payload("completed"), { ok: true, status: "completed", message: "Text.", ...counts });
      assert.deepEqual(await payload("failed"), { ok: false, status: "failed", message: "Text.", ...counts });
      assert.deepEqual(await payload("timeout"), { ok: false, status: "timeout", message: `Text. Call ${name} again to keep waiting.`, ...counts });
      result = { status: "unavailable", message: "no key" };
      assert.deepEqual((await call(name, {})).reply, { ok: false, payload: undefined, error: { code: "UNAVAILABLE", message: "no key" } });
    });
  }

  test("bad params are INVALID_REQUEST and call none of our functions", async () => {
    for (const [method, params] of [["memory.setCapture", {}], ["memory.setCapture", { enabled: 1 }], ["memory.awaitIngestion", { timeoutMs: 0 }], ["memory.awaitIngestion", []], ["hydradb.ingestion.awaitCompletion", { timeoutMs: 0 }]]) {
      const { reply, calls: made } = await call(method, params);
      assert.deepEqual([reply.ok, reply.error.code, made], [false, "INVALID_REQUEST", []], `${method} ${JSON.stringify(params)}`);
      assert.ok(reply.error.message.startsWith(`${method} expects`), reply.error.message);
    }
  });
});
