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
const { createIngestion } = await import("../scripts/lib/ingestion.mjs");

// The engine reads project config from the working directory; none may reach these tests.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hydradb-ingestion-cwd-"));
process.chdir(cwd);
process.on("exit", () => fs.rmSync(cwd, { recursive: true, force: true }));

const UNENDED = { code: "NO_END", message: "the host never reported the end of this turn" };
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
  const ingestion = createIngestion({ engine, unendedTurn: UNENDED });
  const host = {
    async start(sessionId, prompt = PROMPT) {
      const ingested = ingestion.startTurn(sessionId);
      const input = { session_id: sessionId, prompt, ...(ingested ? {} : { ingestion_paused: true }) };
      await engine.run("user-prompt-submit", JSON.stringify(input), { lane: sessionId, env });
    },
    end(sessionId, reply = REPLY) {
      if (!ingestion.endTurn(sessionId)) return;
      engine.start("stop", JSON.stringify({ session_id: sessionId, last_assistant_message: reply }), { lane: sessionId, env });
    },
    async turn(sessionId, prompt, reply) {
      await host.start(sessionId, prompt);
      host.end(sessionId, reply);
    }
  };
  const saved = () => sim.requests.filter((request) => request.family === "ingest").map((request) => request.form.memories).join("\n");
  const awaitCompletion = (timeoutMs = 5000) => ingestion.awaitCompletion({ timeoutMs, env });
  try {
    await body({ sim, ingestion, host, saved, awaitCompletion });
  } finally {
    await engine.settled();
    await sim.close();
    await sb.cleanup();
  }
}

describe("ingestion", { concurrency: 6 }, () => {
  for (const mode of ["session-upsert", "turn"]) {
    test(`a turn started before pause() is saved, and one started while paused never is, also after resume() (${mode})`, () =>
      withIngestion("pause", async ({ ingestion, host, saved, awaitCompletion }) => {
        await host.start("s");
        ingestion.pause();
        host.end("s");
        assert.equal((await awaitCompletion()).completed, 1);
        assert.ok(saved().includes(REPLY), "the turn started before pause() was not saved");

        await host.start("s", "Question asked while paused, about the ledger.");
        ingestion.resume();
        host.end("s", "Answer given while paused, about the ledger.");
        await host.turn("s", "Which team owns the billing service now?", "The platform team owns the billing service.");
        assert.equal((await awaitCompletion()).status, "completed");
        assert.ok(saved().includes("The platform team owns the billing service."), "the turn after resume() was not saved");
        assert.ok(!saved().includes("while paused"), "the turn started while paused was saved");
      }, { HYDRADB_CAPTURE_MODE: mode }));
  }

  test("pause() and resume() called twice are the same as called once", () => {
    const ingestion = createIngestion({ engine: createEngineRunner(), unendedTurn: UNENDED });
    assert.equal(ingestion.paused, false, "ingestion is paused before anyone paused it");
    ingestion.pause();
    ingestion.pause();
    assert.equal(ingestion.paused, true);
    assert.equal(ingestion.startTurn("s"), false);
    ingestion.resume();
    ingestion.resume();
    assert.equal(ingestion.paused, false);
    assert.equal(ingestion.endTurn("s"), false, "resume() let a turn started while paused be saved");
    assert.equal(ingestion.startTurn("s"), true);
    assert.equal(ingestion.endTurn("s"), true);
  });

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

  test("awaitCompletion() retries a failed save, and is failed while the save still fails", () =>
    withIngestion("unsaved", async ({ sim, host, awaitCompletion }) => {
      sim.setResult("ingest", "500");
      await host.turn("s");
      const result = await awaitCompletion();
      assert.deepEqual([result.status, result.pending, result.errors.map((error) => error.code)], ["failed", 0, ["SAVE_FAILED"]]);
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

  test("a turn whose end never arrives is failed with the host's error, once", () =>
    withIngestion("unended", async ({ host, awaitCompletion }) => {
      await host.start("s");
      const result = await awaitCompletion();
      assert.deepEqual([result.status, result.failed, result.errors], ["failed", 1, [{ id: "s", ...UNENDED }]]);
      assert.ok(result.waitedMs >= 600, `gave the turn only ${result.waitedMs} ms to end`);
      assert.equal((await awaitCompletion()).status, "completed");
    }));

  test("two awaitCompletion() calls at once both finish, and one of them counts the item", () =>
    withIngestion("concurrent", async ({ sim, host, awaitCompletion }) => {
      let reads = 0;
      sim.setStatus(() => (++reads <= 4 ? { indexing_status: "processing" } : {}));
      await host.turn("s");
      const [a, b] = await Promise.all([awaitCompletion(), awaitCompletion()]);
      assert.deepEqual([a.status, b.status], ["completed", "completed"]);
      assert.equal(a.completed + b.completed, 1);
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
  globalThis[Symbol.for("hydradb.openclaw")] = { engine: createEngineRunner(), ingestion };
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

  test("only the two methods are registered", () => {
    assert.deepEqual(Object.keys(methods).sort(), ["memory.awaitIngestion", "memory.setCapture"]);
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

  test("memory.awaitIngestion passes timeoutMs and the engine environment to awaitCompletion()", async () => {
    result = { status: "completed", message: "Ingestion successful", pending: 0, completed: 0, failed: 0, errors: [], waitedMs: 1 };
    const given = (await call("memory.awaitIngestion", { timeoutMs: 1234, unknown: 1 })).calls;
    assert.equal(given.length, 1);
    assert.equal(given[0][0], "awaitCompletion");
    assert.equal(given[0][1].timeoutMs, 1234);
    assert.equal(given[0][1].env.HYDRADB_DATABASE, process.env.HYDRADB_DATABASE || "from-plugin-config");
    assert.equal((await call("memory.awaitIngestion", undefined)).calls[0][1].timeoutMs, undefined, "the default is not left to awaitCompletion()");
  });

  test("memory.awaitIngestion maps each result of awaitCompletion() to its reply", async () => {
    const counts = { pending: 2, completed: 3, failed: 1, errors: [{ id: "x", code: "E", message: "m" }], waitedMs: 7 };
    const payload = async (status) => {
      result = { status, message: "Text.", ...counts };
      const { reply } = await call("memory.awaitIngestion", {});
      assert.equal(reply.ok, true, `${status} was an RPC error`);
      return reply.payload;
    };
    assert.deepEqual(await payload("completed"), { ok: true, status: "completed", message: "Text.", ...counts });
    assert.deepEqual(await payload("failed"), { ok: false, status: "failed", message: "Text.", ...counts });
    assert.deepEqual(await payload("timeout"), { ok: false, status: "timeout", message: "Text. Call memory.awaitIngestion again to keep waiting.", ...counts });
    result = { status: "unavailable", message: "no key" };
    assert.deepEqual((await call("memory.awaitIngestion", {})).reply, { ok: false, payload: undefined, error: { code: "UNAVAILABLE", message: "no key" } });
  });

  test("bad params are INVALID_REQUEST and call none of our functions", async () => {
    for (const [method, params] of [["memory.setCapture", {}], ["memory.setCapture", { enabled: 1 }], ["memory.awaitIngestion", { timeoutMs: 0 }], ["memory.awaitIngestion", []]]) {
      const { reply, calls: made } = await call(method, params);
      assert.deepEqual([reply.ok, reply.error.code, made], [false, "INVALID_REQUEST", []], `${method} ${JSON.stringify(params)}`);
    }
  });
});
