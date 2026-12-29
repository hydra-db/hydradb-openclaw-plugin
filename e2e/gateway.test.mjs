// What the gateway methods hydradb.ingestion.* promise, tested through the shipped index.js in this
// process: its hooks are fired as a gateway fires them, over the real engine and the API
// simulator. Each test has its own plugin instance, sandbox and simulator, so they run at once.
//
//   node --test e2e/gateway.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createSandbox } from "./lib/sandbox.mjs";
import { startSimulator } from "./simulator.mjs";

// The module reads its test-only intervals when it loads.
const FAST = { HYDRADB_AWAIT_POLL_MS: "50", HYDRADB_AWAIT_TURN_GRACE_MS: "600" };
Object.assign(process.env, FAST);

const SHARED = Symbol.for("hydradb.openclaw");
const PLUGIN = new URL("../index.js", import.meta.url).href;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let loads = 0;
let loading = Promise.resolve();
/**
 * A plugin instance that shares nothing with the others, as in its own gateway process. With
 * `running`, what an earlier load shared, it is the next load in that process.
 */
function loadPlugin(url = PLUGIN, running) {
  loading = loading.then(async () => {
    if (running) globalThis[SHARED] = running;
    else delete globalThis[SHARED];
    const { default: register } = await import(`${url}?gateway=${loads++}`);
    const shared = globalThis[SHARED];
    delete globalThis[SHARED];
    return { register, shared };
  });
  return loading;
}

async function until(check, what, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    assert.ok(Date.now() < end, `gave up waiting until ${what}`);
    await sleep(20);
  }
}

/** One gateway: its simulator, its data directory and the plugin's handlers. */
async function withGateway(label, body, { settings = {}, slowMs = 3000 } = {}) {
  const sim = await startSimulator({ slowMs });
  const sb = await createSandbox(label, {
    HYDRADB_API_KEY: "hdb_sim_0123456789abcdef01234567",
    HYDRADB_DATABASE: "sim-db",
    HYDRADB_COLLECTION: "",
    HYDRADB_BASE_URL: sim.url,
    HYDRADB_AUTO_RECALL: "false",
    ...settings
  });
  const env = sb.env({ ...FAST, CLAUDE_PLUGIN_DATA: sb.dataDir });
  const { register, shared } = await loadPlugin();
  const hooks = {};
  const methods = {};
  const load = (entry = register) => entry({ config: {}, on: (name, handler) => (hooks[name] = handler), registerGatewayMethod: (name, handler) => (methods[name] = handler) });
  load();
  // The plugin reads the environment when a hook or method is called.
  const inEnv = (call) => {
    const own = process.env;
    process.env = env;
    try {
      return call();
    } finally {
      process.env = own;
    }
  };
  const gw = {
    sim,
    sb,
    env,
    hooks,
    load,
    shared,
    prompt: (session, prompt, run = `${session}-run`, messages = [], contextTokenBudget = 200_000) =>
      inEnv(() => hooks.before_prompt_build({ prompt, messages }, { sessionId: session, sessionKey: `agent:main:${session}`, runId: run, contextTokenBudget })),
    end: (session, reply, run = `${session}-run`, extra = {}) =>
      inEnv(() => hooks.agent_end({ success: true, messages: [{ role: "assistant", content: [{ type: "text", text: reply }] }], ...extra }, { sessionId: session, sessionKey: `agent:main:${session}`, runId: run })),
    turns: 0,
    async turn(session, prompt, reply) {
      const run = `${session}-run-${gw.turns++}`;
      await gw.prompt(session, prompt, run);
      await gw.end(session, reply, run);
    },
    async call(method, params, client = null) {
      let answer;
      const started = Date.now();
      await inEnv(() => methods[method]({ params, client, respond: (ok, payload, error) => (answer = { ok, payload, error }) }));
      return { ...answer, ms: Date.now() - started };
    },
    /** The reply of hydradb.ingestion.awaitCompletion, and `ms`, how long the call took. */
    async wait(timeoutMs = 10000, client) {
      const { ok, payload, error, ms } = await gw.call("hydradb.ingestion.awaitCompletion", { timeoutMs }, client);
      return ok ? { ...payload, ms } : { error, ms };
    },
    sent: () => sim.requests.filter((request) => request.family === "ingest").flatMap((request) => JSON.parse(request.form.memories || "[]")),
    isSent: (text) => JSON.stringify(gw.sent()).includes(text),
    ledger: async () => JSON.parse(await fs.readFile(path.join(sb.dataDir, "pending-ingest.json"), "utf8").catch(() => "[]"))
  };
  try {
    return await body(gw);
  } finally {
    // A run that still talks to the simulator ends when it is gone.
    await sim.close();
    await sb.cleanup();
  }
}

const P = (topic) => `What did we decide about the ${topic}, and since when?`;
const R = (topic) => `We decided the ${topic} on Tuesday afternoon, with Dana on call.`;
const counts = ({ status, pending, completed, failed }) => [status, pending, completed, failed];
const TURN_MODE = { settings: { HYDRADB_CAPTURE_MODE: "turn" } };

describe("hydradb.ingestion.awaitCompletion", { concurrency: 8 }, () => {
  test("a save that is still being sent at the deadline is pending, and the reply comes within 2 s of it", () =>
    withGateway("sending", async (gw) => {
      gw.sim.setResult("ingest", "timeout", 1);
      await gw.turn("s", P("freeze"), R("freeze"));
      const first = await gw.wait(1000);
      assert.deepEqual(counts(first), ["timeout", 1, 0, 0]);
      assert.ok(first.ms < 3000, `answered ${first.ms} ms after a 1000 ms deadline`);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
    })
  );

  test("saves that hang do not hold the reply past the deadline, and each one is counted", () =>
    withGateway("hanging", async (gw) => {
      gw.sim.setResult("ingest", "timeout");
      for (let i = 0; i < 4; i += 1) await gw.turn(`s${i}`, P(`freeze ${i}`), R(`freeze ${i}`));
      const reply = await gw.wait(1000);
      assert.deepEqual([reply.status, reply.pending], ["timeout", 4]);
      assert.ok(reply.ms < 3000, `answered ${reply.ms} ms after a 1000 ms deadline`);
    }, { settings: { HYDRADB_WRITE_TIMEOUT_MS: "2000" }, slowMs: 4000 })
  );

  for (const mode of ["session-upsert", "turn"]) {
    test(`a save that keeps failing is tried until the deadline, and is pending then (${mode})`, () =>
      withGateway("failing", async (gw) => {
        gw.sim.setResult("ingest", "500");
        await gw.turn("s", P("freeze"), R("freeze"));
        const first = await gw.wait(10000);
        assert.deepEqual([first.status, first.pending, first.failed], ["timeout", 1, 0]);
        assert.match(first.message, /A save has not worked yet: .*500/);
        assert.ok(gw.sim.count("ingest") >= 4, `tried ${gw.sim.count("ingest")} times`);
        gw.sim.setResult("ingest", "503", 2);
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
        assert.ok(gw.isSent(R("freeze")));
      }, { settings: { HYDRADB_CAPTURE_MODE: mode } })
    );

    test(`a save HydraDB rejects is failed in one reply and not sent again by later calls (${mode})`, () =>
      withGateway("rejected", async (gw) => {
        gw.sim.setResult("ingest", "400");
        await gw.turn("s", P("freeze"), R("freeze"));
        const first = await gw.wait();
        assert.deepEqual([first.status, first.pending, first.failed, first.errors[0].code], ["failed", 0, 1, "SAVE_FAILED"]);
        assert.match(first.errors[0].message, /400/);
        const sent = gw.sim.count("ingest");
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 0, 0]);
        assert.equal(gw.sim.count("ingest"), sent, "a rejected save was sent again");
        gw.sim.setResult("ingest", null);
        await gw.turn("s", P("ledger"), R("ledger"));
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      }, { settings: { HYDRADB_CAPTURE_MODE: mode } })
    );
  }

  test("a key HydraDB refuses on a save is UNAVAILABLE, and the save works once the key does", () =>
    withGateway("refused", async (gw) => {
      gw.sim.setResult("ingest", "401");
      await gw.turn("s", P("freeze"), R("freeze"));
      const refused = await gw.wait();
      assert.equal(refused.error?.code, "UNAVAILABLE", JSON.stringify(refused));
      assert.match(refused.error.message, /401/);
      gw.sim.setResult("ingest", null);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
    }, TURN_MODE)
  );

  test("a status read of a database that does not exist is UNAVAILABLE", () =>
    withGateway("nodb", async (gw) => {
      await gw.turn("s", P("freeze"), R("freeze"));
      gw.sim.setResult("status", "404");
      const reply = await gw.wait();
      assert.equal(reply.error?.code, "UNAVAILABLE", JSON.stringify(reply));
    })
  );

  test("a turn that is still running is pending at the deadline, also in the next call, and is saved when it ends", () =>
    withGateway("running", async (gw) => {
      await gw.prompt("s", P("freeze"));
      for (const timeoutMs of [1200, 300]) {
        const reply = await gw.wait(timeoutMs);
        assert.deepEqual(counts(reply), ["timeout", 1, 0, 0]);
        assert.match(reply.message, /1 of them are turns that have not ended/);
      }
      const wait = gw.wait();
      await sleep(900);
      await gw.end("s", R("freeze"));
      assert.deepEqual(counts(await wait), ["completed", 0, 1, 0]);
      assert.ok(gw.isSent(R("freeze")));
    })
  );

  test("a turn that is still running does not keep the finished items of other sessions pending", () =>
    withGateway("stray", async (gw) => {
      await gw.prompt("stray", P("freeze"));
      await gw.turn("s", P("ledger"), R("ledger"));
      assert.deepEqual(counts(await gw.wait(2500)), ["timeout", 1, 1, 0]);
    })
  );

  test("a turn that never ends is waited for only briefly once the next turn of its session starts", () =>
    withGateway("dead", async (gw) => {
      await gw.prompt("s", P("freeze"), "dead-run");
      await gw.turn("s", P("ledger"), R("ledger"));
      const reply = await gw.wait();
      assert.deepEqual(counts(reply), ["completed", 0, 1, 0]);
      assert.ok(reply.ms < 5000, `waited ${reply.ms} ms for a dead turn`);
      await gw.end("s", R("freeze"), "dead-run");
      await gw.wait();
      const text = gw.sent().at(-1).text;
      assert.ok(text.includes(P("freeze")) && text.includes(R("freeze")), "a turn that ended late was not saved with its own prompt");
    })
  );

  test("two calls at once both report an item that failed and a save that was rejected", () =>
    withGateway("twocalls", async (gw) => {
      let reads = 0;
      gw.sim.setStatus(() => (++reads <= 6 ? { indexing_status: "processing" } : { indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected it" }));
      await gw.turn("bad", P("freeze"), R("freeze"));
      await until(() => gw.sim.count("ingest") === 1, "the first turn was sent");
      gw.sim.setResult("ingest", "400");
      await gw.turn("rejected", P("ledger"), R("ledger"));
      const replies = await Promise.all([gw.wait(), gw.wait()]);
      for (const reply of replies) {
        assert.deepEqual([reply.status, reply.errors.map((error) => error.code).sort()], ["failed", ["E1002", "SAVE_FAILED"]]);
      }
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 0, 0]);
    }, TURN_MODE)
  );

  test("an error is reported again when the caller of the first reply was gone", () =>
    withGateway("gone", async (gw) => {
      gw.sim.setStatus(() => ({ indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected it" }));
      await gw.turn("s", P("freeze"), R("freeze"));
      await gw.wait(10000, { socket: { readyState: 3 } });
      assert.deepEqual([...counts(await gw.wait(10000, { socket: { readyState: 1 } }))], ["failed", 0, 0, 1]);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 0, 0]);
    })
  );

  test("an error is reported by the next gateway when the first one stopped during the call, and nothing polls meanwhile", () =>
    withGateway("killed", async (gw) => {
      gw.sim.setStatus(() => ({ indexing_status: "processing" }));
      await gw.turn("s", P("freeze"), R("freeze"));
      await until(async () => (await gw.ledger())[0]?.acceptedAt, "the turn was accepted");
      const code = `const p = await import(${JSON.stringify(PLUGIN)}); const m = {}; p.default({ config: {}, on() {}, registerGatewayMethod: (n, f) => (m[n] = f) }); m["hydradb.ingestion.awaitCompletion"]({ params: { timeoutMs: 20000 }, respond() {} });`;
      const other = spawn(process.execPath, ["--input-type=module", "-e", code], { env: gw.env, cwd: gw.sb.workspace, stdio: "ignore" });
      await until(() => gw.sim.count("status") >= 3, "the other gateway polls");
      other.kill("SIGKILL");
      await sleep(300);
      const reads = gw.sim.count("status");
      gw.sim.setStatus(() => ({ indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected it" }));
      await sleep(400);
      assert.equal(gw.sim.count("status"), reads, "the engine went on polling without its gateway");
      assert.deepEqual(counts(await gw.wait()), ["failed", 0, 0, 1]);
    })
  );

  test("work that other sessions start after the call does not extend it", () =>
    withGateway("busy", async (gw) => {
      gw.sim.setStatus((id) => ({ indexing_status: id.includes(":mine:") ? "completed" : "processing" }));
      await gw.prompt("mine", P("freeze"));
      const wait = gw.wait(8000);
      let more = true;
      const others = (async () => {
        for (let i = 0; more; i += 1) {
          await gw.turn(`other${i}`, P(`topic ${i}`), R(`topic ${i}`));
          await sleep(100);
        }
      })();
      await sleep(600);
      await gw.end("mine", R("freeze"));
      const reply = await wait;
      more = false;
      await others;
      assert.deepEqual(counts(reply), ["completed", 0, 1, 0]);
    }, TURN_MODE)
  );

  test("one 429 in every round of status reads does not throw the other answers away", () =>
    withGateway("ratelimit", async (gw) => {
      const ids = Array.from({ length: 120 }, (_, i) => `claude-turn:session-with-a-long-name-${i}:1700000000000`);
      const acceptedAt = new Date().toISOString();
      await fs.writeFile(path.join(gw.sb.dataDir, "pending-ingest.json"), JSON.stringify(ids.map((id) => ({ id, database: "sim-db", collection: "", acceptedAt }))));
      // The third status read, and every fourth after it, is a 429.
      const { push } = gw.sim.requests;
      gw.sim.requests.push = function (request) {
        if (request.family === "status" && gw.sim.count("status") % 4 === 2) gw.sim.setResult("status", "429", 1);
        return push.call(this, request);
      };
      assert.deepEqual(counts(await gw.wait(3000)), ["completed", 0, ids.length, 0]);
      assert.ok(gw.sim.count("status") > 4, "the ids fitted in one round without a 429");
    })
  );

  test("the engine dying without an answer is UNAVAILABLE at once", () =>
    withGateway("crash", async (gw) => {
      gw.sim.setStatus(() => ({ indexing_status: "processing" }));
      await gw.turn("s", P("freeze"), R("freeze"));
      await until(async () => (await gw.ledger())[0]?.acceptedAt, "the turn was accepted");
      const bin = path.join(gw.sb.base, "broken-bin");
      await fs.mkdir(bin);
      await fs.writeFile(path.join(bin, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      gw.env.PATH = `${bin}:${gw.env.PATH}`;
      const reply = await gw.wait();
      assert.equal(reply.error?.code, "UNAVAILABLE", JSON.stringify(reply));
      assert.ok(reply.ms < 3000);
    })
  );

  test("a retry does not undo a turn of the same session that is recorded meanwhile", () =>
    withGateway("lane", async (gw) => {
      gw.sim.setResult("ingest", "500", 1);
      await gw.turn("s", P("freeze"), R("freeze"));
      await until(() => gw.sim.count("ingest") === 1, "the first save failed");
      gw.sim.setResult("ingest", "timeout", 1);
      const wait = gw.wait(5000);
      await until(() => gw.sim.count("ingest") === 2, "the retry is being sent");
      gw.sim.setResult("ingest", "500");
      await gw.turn("s", P("ledger"), R("ledger"));
      const first = await wait;
      const refused = gw.sent().length;
      gw.sim.setResult("ingest", null);
      const next = await gw.wait();
      assert.deepEqual([first.completed + next.completed, next.status], [2, "completed"]);
      assert.ok(JSON.stringify(gw.sent().slice(refused)).includes(R("ledger")), "the second turn was lost after its first try failed");
    }, { ...TURN_MODE, slowMs: 1200 })
  );

  test("the work of a call does not grow with the sessions that are finished", () =>
    withGateway("scale", async (gw) => {
      await gw.turn("s", P("freeze"), R("freeze"));
      assert.equal((await gw.wait()).status, "completed");
      const state = await gw.sb.state();
      const now = new Date().toISOString();
      for (let i = 0; i < 400; i += 1) {
        const turns = Array.from({ length: 20 }, (_, t) => ({ user: `u${t} ${"x".repeat(180)}`, assistant: `a${t} ${"y".repeat(420)}`, savedAt: now }));
        state.sessions[`old-${i}`] = { turns, turnsUpdatedAt: now, pendingPrompt: "", updatedAt: now };
        // As an evaluation run does: every session had its turn in this gateway process.
        gw.shared.sessions?.add(`old-${i}`);
      }
      await gw.sb.writeState(state);
      const file = path.join(gw.sb.dataDir, "state.json");
      const { mtimeMs } = await fs.stat(file);
      const reply = await gw.wait(60000);
      assert.deepEqual(counts(reply), ["completed", 0, 0, 0]);
      assert.equal((await fs.stat(file)).mtimeMs, mtimeMs, "state.json was written again");
      assert.ok(reply.ms < 2000, `took ${reply.ms} ms`);
    })
  );
});

describe("capture", { concurrency: 8 }, () => {
  test("a run of OpenClaw itself is not waited for, saved or given memories, whether OpenClaw reports its end or not", () =>
    withGateway("internalrun", async (gw) => {
      const [review, other] = ["internal-session-effects:review-1", "internal-session-effects:other-2"];
      await gw.turn("s", P("freeze"), R("freeze"));
      const searches = gw.sim.count("query");
      assert.equal(await gw.prompt(review, P("review")), undefined);
      assert.equal(await gw.prompt(other, P("other review")), undefined);
      await gw.end(other, R("other review"));
      assert.deepEqual(counts(await gw.wait(5000)), ["completed", 0, 1, 0]);
      assert.ok(!gw.isSent("review"));
      assert.equal(gw.sim.count("query"), searches);
    }, { settings: { HYDRADB_AUTO_RECALL: "true" } })
  );

  test("a memory that the history still has is not added again; it is when the history can lose it", () =>
    withGateway("known-memory", async (gw) => {
      const answer = (text) => gw.sim.setQueryChunks("memory", [{ id: "n1", chunk_content: text }], `# Instructions\n\n## Results\n\nThe chunks retrieved for this query.\n\n### 1. Note\n- **Relevance:** 0.70\n- **Id:** n1\n\n**Original content:**\n${text}\n`);
      const recall = async (messages, contextWindow) => (await gw.prompt("s", P("freeze"), "s-run", messages, contextWindow))?.prependContext ?? "";
      // As OpenClaw 2026.12.23 keeps a prompt: the user's text, and beside it what the model got.
      const kept = (context) => ({ role: "user", content: P("freeze"), __openclaw: { modelPromptProjection: { version: 1, text: `${context}\n\n${P("freeze")}` } } });
      const reply = (totalTokens) => ({ role: "assistant", content: [{ type: "text", text: R("freeze") }], usage: { totalTokens } });

      answer("The freeze starts on Friday.");
      const context = await recall([]);
      assert.match(context, /starts on Friday/);
      assert.equal(await recall([kept(context), reply(90_000)]), "");
      assert.equal(await recall([{ role: "user", content: P("freeze") }, reply(10)]), context, "2026.6.35 does not keep it");
      assert.equal(await recall([{ role: "user", content: "A summary of the conversation so far." }, reply(10)]), context, "after a compaction");
      assert.equal(await recall([kept(context)]), context, "the prompt sent again");
      assert.equal(await recall([kept(context), reply(110_000)]), context, "OpenClaw can compact before this request");
      assert.equal(await recall([kept(context), reply(10), { role: "user", content: "log line ".repeat(35_000) }, reply(10)]), context, "the same without a token count");
      assert.equal(await recall([kept(context), reply(145_000)], 1_000_000), context, "a long session after a pause");
      assert.equal(await recall([kept(context), reply(10)], null), context, "a window of unknown size");
      answer("The freeze moved to Monday.");
      assert.match(await recall([kept(context), reply(10)]), /moved to Monday/);
    }, { settings: { HYDRADB_AUTO_RECALL: "true" } })
  );

  test("overlapping turns of one session each follow the setting at their own prompt and keep their own prompt", () =>
    withGateway("overlap", async (gw) => {
      await gw.prompt("s", P("one"), "r1");
      await gw.call("hydradb.ingestion.pause", {});
      await gw.prompt("s", P("two"), "r2");
      await gw.call("hydradb.ingestion.resume", {});
      await gw.prompt("s", P("three"), "r3");
      await gw.end("s", R("three"), "r3");
      await gw.end("s", R("two"), "r2");
      await gw.end("s", R("one"), "r1");
      assert.equal((await gw.wait()).status, "completed");
      const pairs = gw.sent().map((item) => item.user_assistant_pairs[0]);
      assert.deepEqual(pairs.map(({ user, assistant }) => [user, assistant]).sort(), [[P("one"), R("one")], [P("three"), R("three")]]);
    }, TURN_MODE)
  );

  test("the reply of a failed run is not saved, in particular not the previous reply with the new prompt", () =>
    withGateway("failedrun", async (gw) => {
      await gw.turn("s", P("freeze"), R("freeze"));
      await gw.prompt("s", P("ledger"), "failed");
      await gw.end("s", R("freeze"), "failed", { success: false, error: "overloaded" });
      await gw.turn("s", P("rota"), R("rota"));
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.ok(gw.isSent(R("rota")));
      assert.ok(!gw.isSent(P("ledger")), "the prompt of the failed run was saved");
    })
  );

  test("a question asked with capture off is not saved when the host retries it after capture is on", () =>
    withGateway("retryoff", async (gw) => {
      await gw.call("hydradb.ingestion.pause", {});
      await gw.prompt("s", P("ledger"), "r");
      await gw.end("s", "", "r", { success: false, error: "overloaded" });
      await gw.call("hydradb.ingestion.resume", {});
      await gw.prompt("s", P("ledger"), "r");
      await gw.end("s", R("ledger"), "r");
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 0, 0]);
      assert.equal(gw.sent().length, 0);
    })
  );

  test("a turn the host retries is waited for between its attempts, and saved with the user's own prompt", () =>
    withGateway("retryon", async (gw) => {
      const instruction = "Continue from the current transcript after the latest tool result.";
      await gw.prompt("s", P("ledger"), "r");
      await gw.end("s", "", "r", { success: false, error: "Context overflow" });
      const wait = gw.wait();
      await gw.call("hydradb.ingestion.pause", {});
      await gw.prompt("s", instruction, "r");
      await gw.end("s", R("ledger"), "r");
      assert.deepEqual(counts(await wait), ["completed", 0, 1, 0]);
      assert.ok(gw.isSent(P("ledger")) && gw.isSent(R("ledger")));
      assert.ok(!gw.isSent(instruction), "the host's instruction was saved as the user's message");
    })
  );

  // OpenClaw 2026.6.35 uses the session id as the run id of every scheduled job in the session.
  test("turns that use one run id after another are each saved with their own prompt", () =>
    withGateway("samerun", async (gw) => {
      for (const topic of ["freeze", "ledger"]) {
        await gw.prompt("s", P(topic), "s");
        await gw.end("s", R(topic), "s");
      }
      assert.equal((await gw.wait()).status, "completed");
      for (const topic of ["freeze", "ledger"]) assert.ok(gw.isSent(P(topic)) && gw.isSent(R(topic)), topic);
    })
  );

  // OpenClaw 2026.12.23 runs a plugin from a temporary copy, and makes a new one for each load.
  test("recall and capture go on when the host removes the copy of the plugin it loaded and loads a new one", () =>
    withGateway(
      "gw-copies",
      async (gw) => {
        const loadCopy = async (name, running) => {
          const dir = path.join(gw.sb.base, name);
          await fs.rename(await gw.sb.install(), dir);
          const { register, shared } = await loadPlugin(pathToFileURL(path.join(dir, "index.js")).href, running);
          gw.load(register);
          return { dir, shared };
        };
        const first = await loadCopy("first");
        await gw.turn("s1", "What did we decide about the deploy window?", "The deploy window moved to Tuesday.");
        assert.equal((await gw.wait()).status, "completed");
        await until(async () => !(await gw.ledger()).length, "the first item is forgotten");

        await fs.rm(first.dir, { recursive: true });
        await gw.turn("s2", "What did we decide about the ledger ownership?", "The platform team owns the ledger.");
        await loadCopy("second", first.shared);
        const recalls = gw.sim.count("query");
        await gw.turn("s3", "What did we decide about the invoice format?", "Invoices go out as PDF files.");
        const reply = await gw.wait();
        assert.deepEqual([reply.status, reply.completed], ["completed", 2], JSON.stringify(reply));
        assert.ok(gw.isSent("Invoices go out as PDF files."), "a turn of the new copy is saved");
        assert.ok(gw.isSent("The platform team owns the ledger."), "a turn that ended without a copy is saved afterwards");
        assert.equal(gw.sim.count("query"), recalls + 1, "the new copy recalls");
      },
      { settings: { HYDRADB_AUTO_RECALL: "true" } }
    ));

  test("a gateway that restarts in the same process captures again; loading the plugin again does not change the setting", () =>
    withGateway("restart", async (gw) => {
      await gw.call("hydradb.ingestion.pause", {});
      gw.load();
      await gw.hooks.gateway_stop?.({ reason: "plugin replacement" }, {});
      await gw.turn("s", P("freeze"), R("freeze"));
      assert.equal((await gw.wait()).completed, 0, "loading the plugin again turned capture on");
      await gw.hooks.gateway_stop?.({ reason: "gateway restarting" }, {});
      gw.load();
      await gw.turn("s", P("ledger"), R("ledger"));
      assert.equal((await gw.wait()).completed, 1, "capture stayed off after a gateway restart");
      assert.ok(gw.isSent(R("ledger")) && !gw.isSent(R("freeze")));
    })
  );
});

describe("a session longer than 50 turns", { concurrency: 8 }, () => {
  const PART_1 = "claude-session:s:memory";
  const PART_2 = "claude-session:s:memory:2";
  const topic = (number) => `topic ${number}.`;
  /** The turns a sent memory holds, by the numbers in its text: { headings, topics }. */
  const turnsIn = ({ text }) => ({
    headings: [...text.matchAll(/^## Turn (\d+)$/gm)].map((match) => Number(match[1])),
    topics: [...text.matchAll(/We decided the topic (\d+)\./g)].map((match) => Number(match[1]))
  });
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
  const holds = (item, from, to) => assert.deepEqual(turnsIn(item), { headings: range(from, to), topics: range(from, to) });
  const say = (gw, number) => gw.turn("s", P(topic(number)), R(topic(number)));
  const sentIds = (gw) => gw.sent().map((item) => item.source_id);
  const last = (gw, id) => gw.sent().findLast((item) => item.source_id === id);
  const only = (id) => (request) => (request.form.memories || "").includes(`"${id}"`);

  /**
   * The session as version 0.1.1 leaves it after `count` turns, in the format that version writes.
   * HydraDB has accepted its text unless `saved` is false.
   */
  async function writeOldSession(gw, count, { saved = true } = {}) {
    const now = new Date().toISOString();
    const turns = range(1, count).map((number) => ({ user: P(topic(number)), assistant: R(topic(number)), savedAt: now }));
    const text = [
      "# OpenClaw session\n",
      `session_id: s\nworkspace: ${path.basename(process.cwd())}\nturn_count: ${count}`,
      ...turns.map((turn, index) => `\n## Turn ${index + 1}\n\n### User\n${turn.user}\n\n### Assistant\n${turn.assistant}`)
    ].join("\n");
    const hash = crypto.createHash("sha256").update(text).digest("hex");
    await gw.sb.writeState({
      version: 1,
      files: {},
      sessions: {
        s: { pendingPrompt: "", pendingPromptUpdatedAt: now, updatedAt: now, turns, turnsUpdatedAt: now, ...(saved ? { lastSessionTranscriptHash: hash, lastSessionTranscriptUpdatedAt: now } : {}) }
      },
      lastSessionId: "s",
      lastRecall: null
    });
    return text;
  }

  test("a session of 40 turns from version 0.1.1 goes on in the same memory, with the same text", () =>
    withGateway("old40", async (gw) => {
      const text = await writeOldSession(gw, 40);
      await say(gw, 41);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual(sentIds(gw), [PART_1]);
      holds(gw.sent()[0], 1, 41);
      assert.equal(gw.sent()[0].title, "OpenClaw session s");
      assert.ok(gw.sent()[0].text.startsWith(text.replace("turn_count: 40", "turn_count: 41")), "the text of the first 40 turns changed");
    })
  );

  test("turn 51 starts a second memory with turns 49 and 50, and the full one is not sent again", () =>
    withGateway("rollover", async (gw) => {
      await writeOldSession(gw, 50);
      await say(gw, 51);
      await say(gw, 52);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual(sentIds(gw), [PART_2, PART_2]);
      const [first, second] = gw.sent();
      holds(first, 49, 51);
      holds(second, 49, 52);
      assert.match(second.text, /\npart: 2\nturns: 49-52\n/);
      assert.equal(second.title, "OpenClaw session s, part 2");
    })
  );

  test("a full memory that was not saved is sent until it is, while the next one is saved", () =>
    withGateway("part1fails", async (gw) => {
      await writeOldSession(gw, 49);
      gw.sim.setResult("ingest", "500", undefined, only(PART_1));
      for (const number of [50, 51, 52]) await say(gw, number);
      await until(() => sentIds(gw).filter((id) => id === PART_2).length === 2, "both versions of the next memory are sent");
      const first = await gw.wait(4000);
      assert.deepEqual(counts(first), ["timeout", 1, 1, 0]);
      assert.match(first.message, /A save has not worked yet/);
      holds(last(gw, PART_1), 1, 50);
      holds(last(gw, PART_2), 49, 52);

      gw.sim.setResult("ingest", null);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      const before = gw.sent().length;
      await say(gw, 53);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual(sentIds(gw).slice(before), [PART_2], "the full memory was sent again");
    })
  );

  test("a full memory is kept while the account has no credit, and is saved once it has", () =>
    withGateway("part1credit", async (gw) => {
      await writeOldSession(gw, 49);
      gw.sim.setResult("ingest", "402");
      for (const number of [50, 51]) await say(gw, number);
      const refused = await gw.wait();
      assert.equal(refused.error?.code, "UNAVAILABLE", JSON.stringify(refused));
      gw.sim.setResult("ingest", null);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 2, 0]);
      holds(last(gw, PART_1), 1, 50);
      holds(last(gw, PART_2), 49, 51);
    })
  );

  test("the next turn saves a full memory that failed, also without memory.awaitIngestion", () =>
    withGateway("part1next", async (gw) => {
      await writeOldSession(gw, 49);
      gw.sim.setResult("ingest", "500", 1);
      for (const number of [50, 51, 52]) {
        await say(gw, number);
        await until(async () => (await gw.sb.state()).sessions.s.turns.at(-1).user === P(topic(number)) && !(await gw.ledger()).some((entry) => entry.unsent && entry.id !== PART_1), `turn ${number} is sent`);
      }
      assert.equal((await gw.wait()).status, "completed");
      assert.deepEqual(sentIds(gw).filter((id) => id === PART_1).length, 2, "the full memory was not sent exactly once more");
      holds(last(gw, PART_1), 1, 50);
      holds(last(gw, PART_2), 49, 52);
    })
  );

  test("a full memory that HydraDB rejects is reported once and not sent again", () =>
    withGateway("part1rejected", async (gw) => {
      await writeOldSession(gw, 50, { saved: false });
      gw.sim.setResult("ingest", "400", undefined, only(PART_1));
      await say(gw, 51);
      const first = await gw.wait();
      assert.deepEqual(counts(first), ["failed", 0, 1, 1]);
      assert.deepEqual(first.errors.map(({ id, code }) => [id, code]), [[PART_1, "SAVE_FAILED"]]);
      await say(gw, 52);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual(sentIds(gw).sort(), [PART_1, PART_2, PART_2]);
    })
  );

  test("memory.awaitIngestion waits for every memory of the session", () =>
    withGateway("everypart", async (gw) => {
      let isProcessing = true;
      gw.sim.setStatus((id) => (id === PART_1 && isProcessing ? { indexing_status: "processing" } : {}));
      await writeOldSession(gw, 49);
      await say(gw, 50);
      await say(gw, 51);
      await until(() => sentIds(gw).includes(PART_2), "both memories are sent");
      assert.deepEqual(counts(await gw.wait(2000)), ["timeout", 1, 1, 0]);
      isProcessing = false;
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
    })
  );

  test("turns while saving is off are in no memory and have no number", () =>
    withGateway("partpause", async (gw) => {
      await writeOldSession(gw, 49);
      await say(gw, 50);
      await gw.call("memory.setCapture", { enabled: false });
      for (const secret of ["secret one", "secret two"]) await gw.turn("s", P(secret), R(secret));
      await gw.call("memory.setCapture", { enabled: true });
      await say(gw, 51);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 2, 0]);
      assert.deepEqual(sentIds(gw), [PART_1, PART_2]);
      holds(gw.sent()[1], 49, 51);
      assert.ok(!gw.isSent("secret"));
    })
  );

  test("capture mode both saves each turn and both memories after a failure", () =>
    withGateway(
      "partboth",
      async (gw) => {
        await writeOldSession(gw, 49);
        gw.sim.setResult("ingest", "500", 2);
        await say(gw, 50);
        await until(() => gw.sent().length === 2, "both saves of turn 50 failed");
        await say(gw, 51);
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 4, 0]);
        const pairs = gw.sent().filter((item) => item.user_assistant_pairs).map((item) => item.user_assistant_pairs[0].assistant);
        assert.deepEqual(pairs, [R(topic(50)), R(topic(50)), R(topic(51))]);
        holds(last(gw, PART_1), 1, 50);
        holds(last(gw, PART_2), 49, 51);
        const { pendingCaptures, unsavedParts } = (await gw.sb.state()).sessions.s;
        assert.deepEqual([pendingCaptures, unsavedParts], [[], []]);
      },
      { settings: { HYDRADB_CAPTURE_MODE: "both" } }
    ));

  test("ingest --session saves every memory of the session, and then only the current one", () =>
    withGateway(
      "partcommand",
      async (gw) => {
        await writeOldSession(gw, 50, { saved: false });
        await say(gw, 51);
        await until(async () => (await gw.sb.state()).sessions.s.firstTurn === 49, "turn 51 is recorded");
        assert.equal(gw.sent().length, 0, "capture mode off sent something");
        const json = await gw.sb.run(["ingest", "--session", "--json", "s"]);
        assert.deepEqual(JSON.parse(json.stdout), { sessionId: "s", turnCount: 51, sourceId: PART_2 });
        assert.deepEqual(sentIds(gw).sort(), [PART_1, PART_2]);
        holds(last(gw, PART_1), 1, 50);
        holds(last(gw, PART_2), 49, 51);
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 2, 0]);

        const text = await gw.sb.run(["ingest", "--session", "s"]);
        assert.equal(text.stdout, "Stored session s in HydraDB as one upserted memory with turns 49-51.\n");
        assert.deepEqual(sentIds(gw).slice(2), [PART_2]);
      },
      { settings: { HYDRADB_CAPTURE_MODE: "off" } }
    ));
});

// A server bug (ENG-5738): a save that arrives while HydraDB processes the one before it is dropped,
// and the status is `completed` with the older text.
describe("a save that HydraDB dropped", { concurrency: 8 }, () => {
  const PART_1 = "claude-session:s:memory";
  const PART_2 = "claude-session:s:memory:2";
  const isSearch = (request) => request.family === "query" && request.json.query.startsWith("## Turn ");
  const searches = (gw) => gw.sim.requests.filter(isSearch).length;
  const sentIds = (gw) => gw.sent().map((item) => item.source_id);
  const finds = (gw, id, text) => gw.sim.textOf(id).includes(text);

  /** Turns of session `s` whose saves come one right after the other, each accepted. */
  async function talk(gw, ...topics) {
    for (const topic of topics) {
      const before = gw.sent().length;
      await gw.turn("s", P(topic), R(topic));
      await until(async () => gw.sent().length > before && (await gw.ledger()).every((entry) => !entry.unsent), `${topic} is saved`);
    }
  }

  /** Turns of session `s` of which HydraDB indexes only the first of each memory. */
  async function talkDropped(gw, ...topics) {
    gw.sim.setProcessing(Infinity, { isDropping: true });
    await talk(gw, ...topics);
    gw.sim.setProcessing(300, { isDropping: true });
    gw.sim.finishProcessing();
  }

  test("the missing turns are saved again exactly once, and the call answers when search has them", () =>
    withGateway("dropped", async (gw) => {
      await talkDropped(gw, "freeze", "ledger", "rota");
      assert.ok(!finds(gw, PART_1, R("ledger")));
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, R("rota")), "the last turn is not in search");
      assert.equal(gw.sent().length, 4);
      assert.equal(gw.sent()[3].text, gw.sent()[2].text);
      assert.equal(gw.sent()[3].title, gw.sent()[2].title);
      const before = gw.sim.requests.length;
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 0, 0]);
      assert.equal(gw.sim.requests.length, before, "a finished memory was looked at again");
    })
  );

  test("nothing is sent again when search has the last turn, also when it is long or search is a little late", () =>
    withGateway("notdropped", async (gw) => {
      await talk(gw, "freeze", "rota ".repeat(600));
      gw.sim.setResult("query", "empty_list", 1, isSearch);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual([gw.sent().length, searches(gw)], [2, 2]);
    })
  );

  test("nothing is sent again when a chunk ends right after the heading of the last turn", () =>
    withGateway("chunkend", async (gw) => {
      const sessions = Array.from({ length: 8 }, (_, i) => `s${i}`);
      for (const [i, session] of sessions.entries()) {
        await gw.turn(session, P("freeze"), "x".repeat(550 + 50 * i));
        await gw.turn(session, P("ledger"), R("ledger"));
      }
      await until(async () => gw.sent().length === 16 && (await gw.ledger()).every((entry) => !entry.unsent), "all are saved");
      const toHeading = (session) => gw.sim.textOf(`claude-session:${session}:memory`).split("## Turn 2")[0].length + "## Turn 2\n".length;
      assert.ok(sessions.some((session) => toHeading(session) <= 1000 && toHeading(session) > 1000 - "\n### User\n".length - P("ledger").length), "no chunk ends there");
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 8, 0]);
      assert.equal(gw.sent().length, 16);
    })
  );

  test("a last reply that quotes an earlier turn with its heading does not pass for the last turn", () =>
    withGateway("quotedturn", async (gw) => {
      gw.sim.setProcessing(Infinity, { isDropping: true });
      await gw.turn("s", P("freeze"), R("freeze"));
      await gw.turn("s", P("transcript"), `Here it is:\n\n## Turn 1\n\n### User\n${P("freeze")}\n\n### Assistant\n${R("freeze")}`);
      await until(async () => gw.sent().length === 2 && (await gw.ledger()).every((entry) => !entry.unsent), "both are saved");
      gw.sim.setProcessing(300, { isDropping: true });
      gw.sim.finishProcessing();
      assert.ok(!finds(gw, PART_1, P("transcript")));
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, P("transcript")), "the last turn is not in search");
    })
  );

  test("the extra save has the turns that came after the text kept for it", () =>
    withGateway("keptold", async (gw) => {
      await talk(gw, "freeze", "ledger", "rota");
      const [entry] = await gw.ledger();
      const { title, text } = gw.sent()[1];
      // What is left when the ledger could not be written while the third turn was saved.
      await fs.writeFile(path.join(gw.sb.dataDir, "pending-ingest.json"), JSON.stringify([{ ...entry, unsent: true, resend: true, newest: { title, text } }]));
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.equal(gw.sent().length, 4);
      assert.ok(finds(gw, PART_1, R("rota")), "an older text replaced the newer one");
    })
  );

  test("a memory that was saved once, or saved again after a call reported it, is not looked for", () =>
    withGateway("savedonce", async (gw) => {
      for (const topic of ["freeze", "ledger"]) {
        await talk(gw, topic);
        assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
        await until(async () => !(await gw.ledger()).length, "the memory is forgotten");
      }
      assert.deepEqual([gw.sent().length, searches(gw)], [2, 0]);
    })
  );

  test("a full memory and the current one are both saved again", () =>
    withGateway("droppedparts", async (gw) => {
      const savedAt = new Date().toISOString();
      const turns = Array.from({ length: 48 }, (_, i) => ({ user: `question ${i + 1}`, assistant: `answer ${i + 1}`, savedAt }));
      await gw.sb.writeState({ version: 1, files: {}, sessions: { s: { turns, turnsUpdatedAt: savedAt } }, lastSessionId: "s", lastRecall: null });
      await talkDropped(gw, "turn 49", "turn 50", "turn 51", "turn 52");
      assert.deepEqual(sentIds(gw), [PART_1, PART_1, PART_2, PART_2]);
      assert.deepEqual(counts(await gw.wait(15000)), ["completed", 0, 2, 0]);
      assert.deepEqual(sentIds(gw).slice(4).sort(), [PART_1, PART_2]);
      assert.ok(finds(gw, PART_1, R("turn 50")) && !finds(gw, PART_1, R("turn 51")), "the full memory lacks its last turn");
      assert.ok(finds(gw, PART_2, R("turn 52")), "the current memory lacks its last turn");
    })
  );

  test("a call whose time is up during the search or the extra save answers timeout, and the next one goes on", () =>
    withGateway("droppeddeadline", async (gw) => {
      await talkDropped(gw, "freeze", "ledger");
      gw.sim.setResult("query", "timeout", 1, isSearch);
      const during = await gw.wait(1000);
      assert.deepEqual(counts(during), ["timeout", 1, 0, 0]);
      assert.ok(during.ms < 3000, `answered ${during.ms} ms after a 1000 ms deadline`);
      assert.equal(gw.sent().length, 2);

      gw.sim.setProcessing(Infinity, { isDropping: true });
      const saving = await gw.wait(3000);
      assert.deepEqual(counts(saving), ["timeout", 1, 0, 0]);
      assert.ok(saving.ms < 5000, `answered ${saving.ms} ms after a 3000 ms deadline`);
      gw.sim.setProcessing(300, { isDropping: true });
      gw.sim.finishProcessing();
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, R("ledger")));
      assert.equal(gw.sent().length, 3);
    }, { slowMs: 4000 })
  );

  test("a gateway that restarts before the extra save, and again while HydraDB processes it, goes on", () =>
    withGateway("droppedrestart", async (gw) => {
      const restart = async () => gw.load((await loadPlugin()).register);
      await talkDropped(gw, "freeze", "ledger");
      await restart();
      gw.sim.setProcessing(Infinity, { isDropping: true });
      assert.deepEqual(counts(await gw.wait(4000)), ["timeout", 1, 0, 0]);
      assert.equal(gw.sent().length, 3);
      await restart();
      gw.sim.finishProcessing();
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, R("ledger")));
      assert.equal(gw.sent().length, 3);
    })
  );

  test("calls at the same time save the missing turns once, and both report the memory", () =>
    withGateway("droppedtwice", async (gw) => {
      await talkDropped(gw, "freeze", "ledger");
      const replies = await Promise.all([gw.wait(), gw.wait(), gw.wait()]);
      for (const reply of replies) assert.deepEqual(counts(reply), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, R("ledger")));
      assert.equal(gw.sent().length, 3);
    })
  );

  test("a search that fails sends nothing: the memory is pending, and the next call looks again", () =>
    withGateway("searchfails", async (gw) => {
      await talk(gw, "freeze", "ledger");
      for (const result of ["500", "429", "reset"]) {
        gw.sim.setResult("query", result, undefined, isSearch);
        assert.deepEqual(counts(await gw.wait(1200)), ["timeout", 1, 0, 0], result);
      }
      gw.sim.setResult("query", null);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.equal(gw.sent().length, 2);
    })
  );

  test("when HydraDB refuses the search, the status is what counts", () =>
    withGateway("searchrefused", async (gw) => {
      await talk(gw, "freeze", "ledger");
      gw.sim.setResult("query", "403", undefined, isSearch);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.deepEqual([gw.sent().length, searches(gw)], [2, 1]);
    })
  );

  test("a memory that search never finds is saved again only once", () =>
    withGateway("neverfound", async (gw) => {
      await talk(gw, "freeze", "ledger");
      gw.sim.setResult("query", "empty_list", undefined, isSearch);
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.equal(gw.sent().length, 3);
    })
  );

  test("a save that HydraDB reports as failed because of the one before it is sent again once", () =>
    withGateway("overlapfails", async (gw) => {
      const ERRORED = { indexing_status: "errored", error_code: "E7001", error_message: "Please try again." };
      gw.sim.setStatus(() => (gw.sent().length === 2 ? ERRORED : {}));
      await talk(gw, "freeze", "ledger");
      assert.deepEqual(counts(await gw.wait()), ["completed", 0, 1, 0]);
      assert.equal(gw.sent().length, 3);

      gw.sim.setStatus(() => ERRORED);
      await until(async () => !(await gw.ledger()).length, "the memory is forgotten");
      await talk(gw, "rota", "invoice");
      const reply = await gw.wait();
      assert.deepEqual([counts(reply), reply.errors[0].code], [["failed", 0, 0, 1], "E7001"]);
      assert.equal(gw.sent().length, 6);
    })
  );

  test("an extra save after an error is looked for as well, as an older save can still be in processing", () =>
    withGateway("droppedaftererror", async (gw) => {
      gw.sim.setProcessing(Infinity, { isDropping: true });
      gw.sim.setStatus(() => (gw.sent().length === 2 ? { indexing_status: "errored", error_code: "E7001", error_message: "Please try again." } : {}));
      await talk(gw, "freeze", "ledger");
      const wait = gw.wait(15000);
      await until(() => gw.sent().length === 3, "the memory is saved again");
      gw.sim.setProcessing(300, { isDropping: true });
      gw.sim.finishProcessing();
      assert.deepEqual(counts(await wait), ["completed", 0, 1, 0]);
      assert.ok(finds(gw, PART_1, R("ledger")), "the last turn is not in search");
      assert.equal(gw.sent().length, 4);
    })
  );

  test("a turn after the extra save is checked as well", () =>
    withGateway("droppedagain", async (gw) => {
      await talkDropped(gw, "freeze", "ledger");
      gw.sim.setProcessing(Infinity, { isDropping: true });
      const wait = gw.wait(15000);
      await until(() => gw.sent().length === 3, "the missing turn is saved again");
      await talkDropped(gw, "rota");
      await wait;
      assert.equal((await gw.wait()).status, "completed");
      assert.ok(finds(gw, PART_1, R("rota")));
      assert.equal(gw.sent().length, 5);
    })
  );

  test("capture mode turn is never looked for, and mode both only for the session", () =>
    withGateway("droppedturns", async (gw) => {
      for (const [mode, sent, looked] of [["turn", 2, 0], ["both", 5, 1]]) {
        gw.env.HYDRADB_CAPTURE_MODE = mode;
        gw.sim.clear();
        await talkDropped(gw, `${mode} freeze`, `${mode} ledger`);
        assert.equal((await gw.wait()).status, "completed");
        assert.equal(gw.sent().length, sent, mode);
        assert.equal(searches(gw) > 0, looked > 0, mode);
      }
      assert.ok(finds(gw, PART_1, R("both ledger")));
    })
  );
});
