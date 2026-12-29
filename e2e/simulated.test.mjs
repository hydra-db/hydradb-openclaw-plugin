// Simulated tier: the shipped hooks and commands run as subprocesses against e2e/simulator.mjs.
// Offline, no secrets. Runs inside `npm run check`.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, test } from "node:test";

import { ingestBodyViolations } from "./lib/accepted.mjs";
import { HARNESS_HEADER } from "./lib/api.mjs";
import { adapterKey, HOST, NOTE_TITLE, sessionTitle } from "./lib/host.mjs";
import { createSandbox, hookContext, hookInput, parseStdoutJson, PLUGIN_ROOT, runAdapter, runHook } from "./lib/sandbox.mjs";
import { coverageGaps, hookKeys, hookSpec } from "./lib/surface.mjs";
import { FAMILIES, FIXTURES, RESULTS, startSimulator } from "./simulator.mjs";

const KEY = `hdb_sim_${crypto.randomBytes(12).toString("hex")}`;
const COMMAND_BUDGET_MS = 10000;

const archive = [];
const covered = new Set();

function runProcess(command, args, { cwd, env }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Give `body` its own simulator and sandbox; every request it records joins the archive. */
async function isolated(label, env, body) {
  const sim = await startSimulator({ slowMs: 3000 });
  const sb = await sandbox(sim, label, env);
  const reset = () => {
    archive.push(...sim.requests);
    sim.clear();
  };
  try {
    return await body({ sim, sb, reset });
  } finally {
    reset();
    await sim.close();
    await sb.cleanup();
  }
}

async function sandbox(sim, label, extra = {}) {
  return createSandbox(label, {
    HYDRADB_API_KEY: KEY,
    HYDRADB_DATABASE: "sim-db",
    HYDRADB_COLLECTION: "",
    HYDRADB_BASE_URL: sim.url,
    HYDRADB_REQUEST_TIMEOUT_MS: "1000",
    HYDRADB_WRITE_TIMEOUT_MS: "1000",
    ...extra
  });
}

/** What the host requires of every hook run: never block, never hang, valid output. */
function assertHookContract(subcommand, run) {
  const hook = hookSpec(subcommand);
  assert.ok(!run.timedOut, `${subcommand} was killed after hanging`);
  assert.ok(run.durationMs < hook.timeoutMs, `${subcommand} took ${run.durationMs}ms, budget ${hook.timeoutMs}ms`);
  assert.notEqual(run.code, 2, `${subcommand} exited 2, which blocks the session: ${run.stderr}`);
  if (!hook.async) {
    assert.equal(run.code, 0, `${subcommand} must exit 0; stderr: ${run.stderr}`);
  }
  const output = parseStdoutJson(run.stdout);
  if (output !== undefined) {
    assert.equal(typeof output, "object", `${subcommand} printed a non-object: ${run.stdout}`);
    assert.notEqual(output.decision, "block", `${subcommand} blocked the session`);
    assert.notEqual(output.continue, false, `${subcommand} stopped the session`);
    if (HOST.output === "flat") {
      assert.equal(output.hookSpecificOutput, undefined, `${subcommand} printed the nested shape this host does not read`);
    } else if (output.hookSpecificOutput && hook.event) {
      assert.equal(output.hookSpecificOutput.hookEventName, hook.event);
    }
  }
}

function assertCommandBounded(run) {
  assert.ok(!run.timedOut, "command was killed after hanging");
  assert.ok(run.durationMs < COMMAND_BUDGET_MS, `command took ${run.durationMs}ms`);
}

function assertNoKey(run) {
  assert.ok(!run.stdout.includes(KEY), "API key printed to stdout");
  assert.ok(!run.stderr.includes(KEY), "API key printed to stderr");
}

// ---- route family x simulated result ---------------------------------------------------

/**
 * Each driver puts one hook or command in front of one route family. `outcome` returns what
 * the surface told the user: the failure text it reported (empty when it reported none) and
 * whether it went on as if the write or read had succeeded.
 */
const DRIVERS = [
  {
    id: "query.json",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "--json", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, "query reports recall failures in its output, not its exit code");
      const json = parseStdoutJson(run.stdout);
      return { failure: json.errors.join(" | "), found: json.memory.chunks.length };
    }
  },
  {
    id: "query.text",
    family: "query",
    covers: ["cmd:query"],
    async run(sb) {
      return sb.run(["query", "deploy window"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0);
      const errors = /^errors: (.*)$/m.exec(run.stdout)?.[1] || "";
      return { failure: errors, found: /^Memories:\n- none$/m.test(run.stdout) ? 0 : 1 };
    }
  },
  {
    id: "hook.user_prompt_submit",
    family: "query",
    covers: [...hookKeys("user-prompt-submit"), "cmd:last-recall"],
    async run(sb) {
      return runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sim-session", "when is the deploy window?"));
    },
    async outcome(sb, run) {
      assertHookContract("user-prompt-submit", run);
      const context = hookContext(parseStdoutJson(run.stdout));
      const lastRecall = parseStdoutJson((await sb.run(["last-recall", "--json"])).stdout);
      assert.equal(lastRecall.sessionId, "sim-session");
      const note = /^note: recall was unavailable \((.*)\)$/m.exec(context)?.[1] || "";
      assert.equal(note, lastRecall.errors.join(" | "), "the injected note and last-recall disagree");
      return { failure: note, found: lastRecall.memoryCount };
    }
  },
  {
    id: "ingest.note",
    family: "ingest",
    covers: ["cmd:ingest --note"],
    async run(sb) {
      return sb.run(["ingest", "--note", "The deploy window is Tuesday afternoon."]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 && /Stored memory/.test(run.stdout) };
    }
  },
  {
    id: "ingest.session",
    family: "ingest",
    covers: ["cmd:ingest --session"],
    async setup(sb) {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-save", "Summarise the release checklist for me please."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "sess-save", "The checklist has four steps, starting with the changelog."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    },
    async run(sb) {
      return sb.run(["ingest", "--session", "--json", "sess-save"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      return { failure: run.code === 0 ? "" : run.stderr, stored: run.code === 0 };
    }
  },
  {
    id: "hook.stop",
    family: "ingest",
    covers: hookKeys("stop"),
    env: { HYDRADB_CAPTURE_MODE: "both" },
    async setup(sb) {
      const prompt = hookInput.userPromptSubmit(sb, "sess-stop", "What did we decide about the deploy window?");
      await runHook(sb, "user-prompt-submit", prompt, { env: { HYDRADB_AUTO_RECALL: "false" } });
    },
    async run(sb) {
      return runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "We moved the deploy window to Tuesday afternoon."));
    },
    async outcome(sb, run) {
      assertHookContract("stop", run);
      assert.equal(run.stdout.trim(), "", "Stop prints nothing on success or failure");
      const session = (await sb.state()).sessions["sess-stop"];
      const queued = session.pendingCaptures || [];
      return {
        // The Stop hook documents its failure record as the retry queue, not a message.
        failure: queued.length === 1 && !session.lastSessionTranscriptHash ? "queued for retry" : "",
        stored: queued.length === 0
      };
    },
    // A failed capture stays queued and goes out with the next turn's Stop.
    async afterFailure(sb, sim, reset) {
      reset();
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "sess-stop", "And who owns the rollback plan?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      const retry = await runHook(sb, "stop", hookInput.stop(sb, "sess-stop", "Dana owns the rollback plan."));
      assertHookContract("stop", retry);
      const sent = sim.requests
        .filter((request) => request.family === "ingest")
        .flatMap((request) => JSON.parse(request.form.memories || "[]"));
      assert.ok(
        sent.some((item) => item.user_assistant_pairs?.[0]?.assistant === "We moved the deploy window to Tuesday afternoon."),
        "the queued turn was not retried"
      );
      assert.deepEqual((await sb.state()).sessions["sess-stop"].pendingCaptures, []);
    }
  },
  {
    id: "ingest.workspace",
    family: "ingest",
    covers: ["cmd:ingest"],
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      const summary = run.code === 0 ? parseStdoutJson(run.stdout) : null;
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? summary.errors.join(" | ") : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.post_tool_use",
    family: "ingest",
    covers: hookKeys("post-tool-use"),
    async run(sb) {
      const filePath = await sb.writeFile("docs/release.md", "# Release\nThe release train leaves on Thursdays.\n");
      const input = hookInput.postToolUse(sb, "sess-ptu", "Write", { file_path: filePath, content: "# Release" });
      return runHook(sb, "post-tool-use", input);
    },
    async outcome(sb, run) {
      assertHookContract("post-tool-use", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "docs/release.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "hook.session_sync",
    family: "ingest",
    covers: hookKeys("session-sync-hook"),
    async setup(sb) {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
    },
    async run(sb) {
      return runHook(sb, "session-sync-hook", hookInput.sessionStart(sb, "sess-sync"));
    },
    async outcome(sb, run) {
      assertHookContract("session-sync-hook", run);
      const tracked = Object.values((await sb.state())?.files || {}).some((file) => file.relPath === "CLAUDE.md");
      return { failure: run.code === 0 ? "" : run.stderr, stored: tracked };
    }
  },
  {
    id: "ingest.workspace.delete",
    family: "delete",
    covers: ["cmd:ingest"],
    env: { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" },
    async setup(sb) {
      await sb.writeState({
        version: 1,
        files: { [path.join(sb.workspace, "gone.md")]: { digest: "d", relPath: "gone.md", target: "knowledge", chunkCount: 1, syncedAt: "2026-11-27T00:00:00.000Z" } },
        sessions: {},
        lastSessionId: "",
        lastRecall: null
      });
    },
    async run(sb) {
      return sb.run(["ingest", "--json"]);
    },
    async outcome(sb, run) {
      assertCommandBounded(run);
      assert.equal(run.code, 0, run.stderr);
      const summary = parseStdoutJson(run.stdout);
      const stillTracked = Object.values((await sb.state()).files).some((file) => file.relPath === "gone.md");
      return { failure: summary.errors.join(" | "), stored: !stillTracked };
    }
  }
];

const TRANSPORT = /timed out|timeout|reset|ECONNRESET|socket hang up|terminated|closed|refused/i;

function serverMessage(family, resultName) {
  const result = RESULTS[resultName];
  return result.recorded ? FIXTURES.families[family][resultName].body.error.message : result.message;
}

describe("route family x simulated result", { concurrency: 8 }, () => {
  for (const driver of DRIVERS) {
    for (const resultName of Object.keys(RESULTS)) {
      const isEmptyRead = resultName === "empty_list" && driver.family === "query";
      test(`${driver.family}.${resultName} via ${driver.id}`, async () =>
        isolated(driver.id.replace(/\W/g, "-"), driver.env, async ({ sim, sb, reset }) => {
          await driver.setup?.(sb);
          reset();
          sim.setResult(driver.family, resultName);
          const run = await driver.run(sb);
          assertNoKey(run);
          const outcome = await driver.outcome(sb, run);

          const requests = sim.requests.filter((request) => request.family === driver.family);
          assert.ok(requests.length >= 1, `no ${driver.family} request was sent`);
          if (FAMILIES[driver.family].write && RESULTS[resultName].ambiguous) {
            const bodies = requests.map((request) => request.raw);
            assert.equal(new Set(bodies).size, bodies.length, "a write with an ambiguous outcome was sent twice");
          } else {
            assert.ok(requests.length <= 3, `${requests.length} ${driver.family} requests for one call`);
          }

          if (isEmptyRead) {
            assert.equal(outcome.failure, "", "an empty result is not an error");
            assert.equal(outcome.found, 0, "an empty result must say nothing was found");
          } else {
            assert.ok(outcome.failure, "the failure was not reported");
            assert.ok(!outcome.stored, "the surface went on as if the write had succeeded");
            const status = RESULTS[resultName].status;
            if (status && status !== 200 && driver.id !== "hook.stop") {
              assert.match(outcome.failure, new RegExp(String(status)), "the report does not carry the status");
              const message = serverMessage(driver.family, resultName).slice(0, 60);
              const escaped = JSON.stringify(message).slice(1, -1);
              assert.ok(outcome.failure.includes(message) || outcome.failure.includes(escaped), `the report drops the server message: ${outcome.failure}`);
            }
            if (["reset", "timeout"].includes(resultName) && driver.id !== "hook.stop") {
              assert.match(outcome.failure, TRANSPORT, `the report gives no cause: "${outcome.failure.trim()}"`);
            }
          }

          if (driver.afterFailure && !isEmptyRead) {
            await driver.afterFailure(sb, sim, reset);
          }
          driver.covers.forEach((key) => covered.add(key));
        })
      );
    }
  }
});

// ---- every registered hook and command against good answers ---------------------------

describe("every hook and command against good answers", { concurrency: 8 }, () => {
  const happy = [
    { key: "session-start", covers: hookKeys("session-start"), run: (sb) => runHook(sb, "session-start", hookInput.sessionStart(sb, "h1")), check: (run, sim) => {
      assertHookContract("session-start", run);
      assert.match(hookContext(parseStdoutJson(run.stdout)), /HydraDB is active for workspace/);
    } },
    { key: "cmd:doctor", run: (sb) => sb.run(["doctor", "--json"]), check: (run, sim) => {
      const doctor = parseStdoutJson(run.stdout);
      assert.equal(doctor.configured, true);
      assert.equal(doctor.resolvedConfig.apiBaseUrl, sim.url);
      assert.equal(sim.requests.length, 0, "doctor makes no request");
    } },
    { key: "alias:status", run: (sb) => sb.run(["status"]), check: (run, sim) => {
      assert.match(run.stdout, /^configured: true$/m);
      assert.match(run.stderr, /"status" is deprecated; use "doctor"/);
    } },
    { key: "alias:search", run: (sb) => sb.run(["search", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"search" is deprecated; use "query"/);
    } },
    { key: "alias:recall", run: (sb) => sb.run(["recall", "--json", "deploy"]), check: (run, sim) => {
      assert.ok(parseStdoutJson(run.stdout).memory.chunks.length > 0);
      assert.match(run.stderr, /"recall" is deprecated; use "query"/);
    } },
    { key: "alias:remember", run: (sb) => sb.run(["remember", "Standups", "moved", "to", "ten."]), check: (run, sim) => {
      assert.equal(run.code, 0, run.stderr);
      assert.equal(JSON.parse(sim.requests[0].form.memories)[0].text, "Standups moved to ten.");
      assert.match(run.stderr, /"remember" is deprecated; use "ingest"/);
    } },
    { key: "alias:save-session", setup: async (sb) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "h-save", "Please list the open release blockers."), { env: { HYDRADB_AUTO_RECALL: "false" } });
      await runHook(sb, "stop", hookInput.stop(sb, "h-save", "Two blockers remain: the migration and the docs."), { env: { HYDRADB_CAPTURE_MODE: "off" } });
    }, run: (sb) => sb.run(["save-session", "--json", "h-save"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).sourceId, "claude-session:h-save:memory");
      assert.match(run.stderr, /"save-session" is deprecated; use "ingest"/);
    } },
    { key: "alias:sync-workspace", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["sync-workspace", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"sync-workspace" is deprecated; use "ingest"/);
    } },
    { key: "alias:reindex", setup: (sb) => sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n"), run: (sb) => sb.run(["reindex", "--json"]), check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.match(run.stderr, /"reindex" is deprecated; use "ingest"/);
    } },
    { key: "cmd:ingest --force", setup: async (sb) => {
      await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
      await sb.run(["ingest", "--json"]);
    }, run: async (sb) => {
      const unchanged = parseStdoutJson((await sb.run(["ingest", "--json"])).stdout);
      assert.equal(unchanged.synced, 0, "an unchanged file is not re-sent without --force");
      return sb.run(["ingest", "--json", "--force"]);
    }, check: (run, sim) => {
      assert.equal(parseStdoutJson(run.stdout).synced, 1);
      assert.equal(sim.count("ingest"), 1, "--force re-sends the unchanged file");
    } }
  ];

  for (const entry of happy) {
    test(`${entry.key} succeeds`, async () =>
      isolated("happy", {}, async ({ sim, sb, reset }) => {
        await entry.setup?.(sb);
        reset();
        const run = await entry.run(sb, sim);
        assertNoKey(run);
        assert.ok(!run.timedOut && run.code === 0, `exit ${run.code}: ${run.stderr}`);
        await entry.check(run, sim);
        (entry.covers || [entry.key]).forEach((key) => covered.add(key));
      })
    );
  }

  test("recall output carries stored text whole when it is under the caps", async () =>
    isolated("whole", {}, async ({ sim, sb }) => {
      const stored = Array.from({ length: 6 }, (_, i) => `Fact ${i + 1}: the ledger service rotates its signing certificate on the first Monday of each quarter.`).join(" ");
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      sim.setQueryChunks("memory", [{ ...recorded, chunk_content: stored, extra_context_ids: null }]);
      const json = parseStdoutJson((await sb.run(["query", "--json", "ledger certificate"])).stdout);
      assert.equal(json.memory.chunks[0].text, stored, "query --json changed the stored text");
      const text = (await sb.run(["query", "ledger certificate"])).stdout;
      assert.ok(text.includes(`: ${stored}\n`), "query changed the stored text");
      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "w1", "When does the ledger certificate rotate?"));
      assertHookContract("user-prompt-submit", hook);
      assert.ok(hookContext(parseStdoutJson(hook.stdout)).includes(`\n${stored}\n`), "the injected context changed the stored text");
    })
  );

  test("recall output marks what the caps cut", async () =>
    isolated("caps", { HYDRADB_MAX_CONTEXT_CHARS: "1200" }, async ({ sim, sb }) => {
      const stored = Array.from({ length: 40 }, (_, i) => `Step ${i + 1} of the ledger cutover was verified.`).join(" ");
      const [recorded] = FIXTURES.families.query.ok_memory.body.data.chunks;
      const chunks = [1, 2, 3].map((n) => ({ ...recorded, id: `memory-${n}`, chunk_uuid: `memory-${n}_chunk`, chunk_content: stored, extra_context_ids: null }));
      sim.setQueryChunks("memory", chunks);
      const marker = (text) => /^([\s\S]*) \[truncated: (\d+) more characters; source (\S+)\]$/.exec(text);

      const [first] = parseStdoutJson((await sb.run(["query", "--json", "ledger cutover"])).stdout).memory.chunks;
      const cut = marker(first.text);
      assert.ok(cut, `query --json cut the chunk without saying so: ${first.text.slice(-80)}`);
      assert.ok(first.text.length <= 1200 && stored.startsWith(cut[1]));
      assert.equal(cut[1].length + Number(cut[2]), stored.length);
      assert.equal(first.textLength, stored.length);
      assert.equal(cut[3], "memory-1");

      const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "c1", "How was the ledger cutover verified?"));
      assertHookContract("user-prompt-submit", hook);
      const context = hookContext(parseStdoutJson(hook.stdout));
      assert.ok(context.length <= 1200, `block is ${context.length} characters`);
      const chunkCut = /\[truncated: (\d+) more characters; source memory-1\]/.exec(context);
      assert.ok(chunkCut, "the 700 character chunk cap cut the note and the block does not say so");
      // Chunk 2 is cut by the block cap and chunk 3 never starts.
      assert.match(context, /\nChunk 2\n[\s\S]* \[truncated: \d+ more characters, 1 more result not shown; query HydraDB for the rest\]\n<\/hydradb-context>$/);
    })
  );

  // Six results of about 3,000 characters each, as HydraDB renders them.
  const longResults = Array.from({ length: 6 }, (_, i) => ({
    id: `memory-${i + 1}`,
    text: Array.from({ length: 60 }, (_, step) => `Step ${step + 1} of cutover ${i + 1} was verified by the team.`).join(" ")
  }));
  const longPrompt = [
    "# Instructions\n\nThis is the response markdown for the query: ledger cutover\n\n## Results\n",
    longResults.map(({ id, text }, i) => `### ${i + 1}. Session\n- **Relevance:** 0.71 · **Type:** memory\n- **Id:** ${id}\n\n**Original content:**\n${text}\n`).join("\n---\n\n"),
    "\n## Related facts\n\n- **team** —verified→ **cutover 6** (relevance 0.02)"
  ].join("\n");
  const recordedMemory = FIXTURES.families.query.ok_memory.body.data.chunks[0];
  const longChunks = longResults.map(({ id, text }) => ({ ...recordedMemory, id, chunk_uuid: `${id}_chunk`, chunk_content: text }));
  const injected = async (sb, prompt) => {
    const hook = await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "p1", prompt));
    assertHookContract("user-prompt-submit", hook);
    return hook.stdout.trim() ? hookContext(parseStdoutJson(hook.stdout)) : "";
  };

  test("recall injects HydraDB's llm_prompt whole", async () =>
    isolated("prompt", {}, async ({ sim, sb }) => {
      sim.setQueryChunks("memory", longChunks, longPrompt);
      const context = await injected(sb, "How was the ledger cutover verified?");
      assert.ok(longPrompt.length > 14000);
      assert.ok(context.includes(`\n=== MEMORY CONTEXT ===\n${longPrompt}\n</hydradb-context>`), "the block does not carry llm_prompt whole");
      assert.ok(!context.includes("[truncated"));
    })
  );

  test("maxContextChars cuts llm_prompt when the user sets it", async () =>
    isolated("prompt-cap", { HYDRADB_MAX_CONTEXT_CHARS: "5000" }, async ({ sim, sb }) => {
      sim.setQueryChunks("memory", longChunks, longPrompt);
      const context = await injected(sb, "How was the ledger cutover verified?");
      assert.ok(context.length <= 5000, `block is ${context.length} characters`);
      // Result 2 is cut and results 3 to 6 never start.
      assert.match(context, /\n### 2\. [\s\S]* \[truncated: \d+ more characters, 4 more results not shown; query HydraDB for the rest\]\n<\/hydradb-context>$/);
    })
  );

  test("maxContextChars below its minimum still limits the text", async () =>
    isolated("prompt-cap-invalid", { HYDRADB_MAX_CONTEXT_CHARS: "300" }, async ({ sim, sb }) => {
      sim.setQueryChunks("memory", longChunks, longPrompt);
      const context = await injected(sb, "How was the ledger cutover verified?");
      assert.ok(context.length > 5000 && context.length <= 7000, `block is ${context.length} characters`);
    })
  );

  test("recall with no results injects nothing", async () =>
    isolated("prompt-empty", {}, async ({ sim, sb }) => {
      sim.setResult("query", "empty_list");
      assert.equal(await injected(sb, "How was the ledger cutover verified?"), "");
    })
  );

  test("recall shows a synced file's text, not the JSON HydraDB stores it in", async () =>
    isolated("prompt-both", { HYDRADB_SEARCH_MODE: "both" }, async ({ sb }) => {
      const context = await injected(sb, "When does the release train leave?");
      assert.match(context, /=== MEMORY CONTEXT ===\n# Instructions\n[\s\S]*\n=== KNOWLEDGE CONTEXT ===\n# Instructions\n/);
      assert.ok(context.includes("**Original content:**\n# Fixture\nThe release train leaves on Thursdays.\n"));
      assert.ok(!context.includes("acl_snapshot_signature"));
    })
  );

  test("Stop with stop_hook_active sends nothing", async () =>
    isolated("guard", { HYDRADB_CAPTURE_MODE: "both" }, async ({ sim, sb, reset }) => {
      await runHook(sb, "user-prompt-submit", hookInput.userPromptSubmit(sb, "g1", "What is the rollback plan for this release?"), { env: { HYDRADB_AUTO_RECALL: "false" } });
      reset();
      const run = await runHook(sb, "stop", hookInput.stop(sb, "g1", "Roll back by redeploying the previous tag.", { stopHookActive: true }));
      assertHookContract("stop", run);
      assert.equal(sim.requests.length, 0);
    })
  );

  test("ingest --note --json stores only the note text", async () =>
    isolated("note-json", {}, async ({ sim, sb }) => {
      const run = await sb.run(["ingest", "--note", "--json", "Standups", "moved", "to", "ten."]);
      assert.equal(run.code, 0, run.stderr);
      const stored = JSON.parse(sim.requests[0].form.memories)[0].text;
      assert.equal(stored, "Standups moved to ten.");
      assert.ok(parseStdoutJson(run.stdout), "--json printed no JSON");
    })
  );
});

// ---- whole-run checks ------------------------------------------------------------------

describe("adapter handlers", { skip: HOST.adapter ? false : "this host loads no JS shim" }, () => {
  const registrations = Object.entries(HOST.adapter?.registrations || {});

  test("the shim registers exactly the handlers the host table names", async () =>
    isolated("adapter-list", {}, async ({ sb }) => {
      const { output } = await runAdapter(sb, []);
      assert.deepEqual([...output.registered].sort(), registrations.map(([name]) => name).sort());
    })
  );

  for (const [registration, subcommand] of registrations) {
    test(`${registration} starts ${subcommand || "no engine subcommand"}`, async () =>
      isolated("adapter-fire", {}, async ({ sim, sb }) => {
        const filePath = await sb.writeFile("docs/edited.md", "# Edited\nThe release train leaves on Thursdays.\n");
        const data = { sessionId: "sim-adapter", prompt: "When does the release train leave?", reply: "It leaves on Thursdays at nine.", filePath };
        const run = await runAdapter(sb, [{ fire: registration, data }]);
        assertNoKey(run);
        const [step] = run.output.steps;
        assert.equal(step.error, undefined, `${registration} threw`);
        assert.deepEqual(step.spawned, subcommand ? [subcommand] : []);
        if (subcommand) assert.ok(run.durationMs < 30000, `${registration} took ${run.durationMs}ms`);
        covered.add(adapterKey(registration));
      })
    );
  }

  for (const result of ["500", "timeout", "non_json"]) {
    test(`recall that fails with ${result} leaves the host's turn as it was`, async () =>
      isolated("adapter-fail", {}, async ({ sim, sb }) => {
        sim.setResult("query", result);
        for (const fires of HOST.adapter.recall) {
          const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-fail", prompt: "When does the release train leave?" } })));
          assertNoKey(run);
          for (const step of run.output.steps) assert.equal(step.error, undefined, `${step.fire} threw on a failed recall`);
          const last = run.output.steps.at(-1).result;
          assert.ok(!last?.context || /recall was unavailable/.test(last.context), `${fires.join(" then ")} handed the host a failure as context: ${JSON.stringify(last)}`);
          if (last && "kept" in last) assert.ok(last.kind === "enter" && last.kept, "the shim changed the host's decision");
        }
      })
    );
  }

  test("credentials in the plugin config reach the engine", { skip: HOST.adapter?.config ? false : "this shim takes no plugin config" }, async () =>
    isolated("adapter-config", { HYDRADB_API_KEY: "", HYDRADB_DATABASE: "", HYDRADB_BASE_URL: "" }, async ({ sim, sb }) => {
      const fires = HOST.adapter.recall[0];
      const config = { api_key: KEY, database: "config-db", base_url: sim.url };
      const run = await runAdapter(sb, fires.map((fire) => ({ fire, data: { sessionId: "sim-config", prompt: "When does the release train leave?" } })), { config });
      assertNoKey(run);
      const queries = sim.requests.filter((request) => request.family === "query");
      assert.ok(queries.length > 0, "the engine sent no query with the config's credentials");
      assert.ok(queries.every((request) => request.json?.database === "config-db"), "the query did not use the config's database");
    })
  );
});

// ---- gateway methods. gateway.test.mjs calls hydradb.ingestion.*, most tests here call memory.* --

describe("gateway methods", { skip: HOST.adapter?.kind === "openclaw" ? false : "only the OpenClaw shim has gateway methods", concurrency: 8 }, () => {
  const FAST = { HYDRADB_AWAIT_POLL_MS: "50", HYDRADB_AWAIT_TURN_GRACE_MS: "600" };
  const gateway = (method, params, extra = {}) => ({ fire: "gateway", data: { method, params }, ...extra });
  const setCapture = (enabled) => gateway("memory.setCapture", { enabled });
  const awaitIngestion = (params = { timeoutMs: 5000 }, extra) => gateway("memory.awaitIngestion", params, extra);
  const prompt = (sessionId, text) => ({ fire: "before_prompt_build", data: { sessionId, prompt: text } });
  const agentEnd = (sessionId, text, reply) => ({ fire: "agent_end", data: { sessionId, prompt: text, reply } });
  const turn = (sessionId, text, reply) => [prompt(sessionId, text), agentEnd(sessionId, text, reply)];
  const sent = (sim) => JSON.stringify(sim.requests.filter((request) => request.family === "ingest").map((request) => JSON.parse(request.form.memories || request.form.app_knowledge || "[]")));
  const replies = (run) => run.output.steps.filter((step) => step.fire === "gateway").map((step) => step.result);
  const P1 = "What did we decide about the payments deploy window?";
  const R1 = "We moved the payments deploy window to Tuesday afternoon.";

  async function gatewayRun(sb, steps, options) {
    const run = await runAdapter(sb, steps, options);
    assertNoKey(run);
    for (const step of run.output.steps) assert.equal(step.error, undefined, `${step.fire} threw: ${step.error}`);
    covered.add("cmd:ingestion");
    return run;
  }

  test("capture is on by default, and every method is registered for operator.write", async () =>
    isolated("gw-default", FAST, async ({ sim, sb }) => {
      const run = await gatewayRun(sb, [...turn("g1", P1, R1), awaitIngestion()]);
      const names = ["hydradb.ingestion.pause", "hydradb.ingestion.resume", "hydradb.ingestion.awaitCompletion", "memory.setCapture", "memory.awaitIngestion"];
      assert.deepEqual(run.output.methods, Object.fromEntries(names.map((name) => [name, { scope: "operator.write" }])));
      assert.deepEqual(run.output.steps[1].spawned, ["stop"]);
      assert.equal(sim.count("ingest"), 1, "a turn took more than one save");
      assert.ok(sent(sim).includes(R1), "the turn was not saved");
      const [reply] = replies(run);
      assert.equal(reply.ok, true);
      assert.deepEqual({ ...reply.payload, waitedMs: 0 }, { ok: true, status: "completed", message: "Ingestion successful", pending: 0, completed: 1, failed: 0, errors: [], waitedMs: 0 });
    })
  );

  test("capture off stops turn capture, session sync and file sync, and recall still runs", async () =>
    isolated("gw-off", FAST, async ({ sim, sb }) => {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
      const filePath = path.join(sb.workspace, "docs/edited.md");
      const run = await gatewayRun(sb, [
        setCapture(false),
        { fire: "session_start", data: { sessionId: "g2" } },
        prompt("g2", P1),
        { write: filePath, content: "# Edited\nThe release train leaves on Thursdays.\n" },
        { fire: "after_tool_call", data: { sessionId: "g2", filePath } },
        agentEnd("g2", P1, R1)
      ]);
      assert.deepEqual(replies(run)[0].payload, { ok: true, enabled: false, previous: true });
      assert.deepEqual(run.output.steps.map((step) => [step.fire, step.spawned]), [
        ["gateway", []],
        ["session_start", []],
        ["before_prompt_build", ["user-prompt-submit"]],
        ["after_tool_call", []],
        ["agent_end", []]
      ]);
      assert.match(run.output.steps[2].result.context, /hydradb-context/, "recall stopped with capture");
      assert.equal(sim.count("ingest"), 0, "something was saved with capture off");
      assert.equal((await sb.state()).sessions.g2.pendingPrompt, "", "the prompt was kept for a later capture");
    })
  );

  test("hydradb.ingestion.pause and .resume decide what is saved, and awaitCompletion waits for it", async () =>
    isolated("gw-own-names", FAST, async ({ sim, sb }) => {
      const question = "Question asked while saving was paused, about the ledger.";
      const run = await gatewayRun(sb, [
        gateway("hydradb.ingestion.pause"),
        ...turn("g8", question, "Answer given while saving was paused."),
        gateway("hydradb.ingestion.resume"),
        ...turn("g8", P1, R1),
        gateway("hydradb.ingestion.awaitCompletion", { timeoutMs: 5000 })
      ]);
      const [paused, resumed, waited] = replies(run).map((reply) => reply.payload);
      assert.deepEqual([paused, resumed], [{ ok: true, paused: true }, { ok: true, paused: false }]);
      assert.deepEqual([waited.ok, waited.status, waited.completed], [true, "completed", 1]);
      assert.ok(sent(sim).includes(R1), "the turn after resume was not saved");
      assert.ok(!sent(sim).includes(question), "the question asked while saving was paused was saved");
    })
  );

  test("setCapture(false) right after a reply still saves that turn", async () =>
    isolated("gw-off-late", FAST, async ({ sim, sb }) => {
      const run = await gatewayRun(sb, [prompt("g3", P1), setCapture(false), agentEnd("g3", P1, R1), awaitIngestion()]);
      assert.ok(sent(sim).includes(R1), "the last turn before capture went off was lost");
      assert.equal(replies(run)[1].payload.status, "completed");
    })
  );

  for (const mode of ["session-upsert", "both"]) {
    test(`setCapture(true) right after a question does not save it, then or in a later save of the session (${mode})`, async () =>
      isolated("gw-on-late", { ...FAST, HYDRADB_CAPTURE_MODE: mode }, async ({ sim, sb }) => {
        const question = "Question asked while capture was off, about the ledger.";
        const answer = "Answer given while capture was off, about the ledger.";
        await gatewayRun(sb, [setCapture(false), prompt("g4", question), setCapture(true), agentEnd("g4", question, answer), ...turn("g4", P1, R1), awaitIngestion()]);
        const body = sent(sim);
        assert.ok(body.includes(R1), "the turn after capture came back on was not saved");
        assert.ok(!body.includes(question) && !body.includes(answer), "the turn whose prompt was built with capture off was saved");
      })
    );
  }

  test("bad params are INVALID_REQUEST with the expected shape; unknown keys are ignored; setCapture is idempotent", async () =>
    isolated("gw-params", FAST, async ({ sb }) => {
      const bad = [
        ["memory.setCapture", undefined],
        ["memory.setCapture", {}],
        ["memory.setCapture", { enabled: "yes" }],
        ["memory.setCapture", [true]],
        ["memory.awaitIngestion", { timeoutMs: 0 }],
        ["memory.awaitIngestion", { timeoutMs: -5 }],
        ["memory.awaitIngestion", { timeoutMs: 1.5 }],
        ["memory.awaitIngestion", { timeoutMs: "1000" }],
        ["memory.awaitIngestion", "soon"]
      ];
      const run = await gatewayRun(sb, [...bad.map(([method, params]) => gateway(method, params)), setCapture(true), setCapture(true), gateway("memory.setCapture", { enabled: false, unknown: 1 }), awaitIngestion({ timeoutMs: 2000, unknown: 1 })]);
      const results = replies(run);
      bad.forEach(([method, params], i) => {
        assert.equal(results[i].ok, false, `${method} ${JSON.stringify(params)} was accepted`);
        assert.equal(results[i].error.code, "INVALID_REQUEST");
        assert.match(results[i].error.message, method === "memory.setCapture" ? /\{ "enabled": true \}/ : /"timeoutMs"/);
      });
      assert.deepEqual(results.slice(-4, -1).map((result) => result.payload), [{ ok: true, enabled: true, previous: true }, { ok: true, enabled: true, previous: true }, { ok: true, enabled: false, previous: true }]);
      assert.equal(results.at(-1).payload.status, "completed", "an unknown key was not ignored");
    })
  );

  test("await answers completed only once every id is completed, not at graph_creation", async () =>
    isolated("gw-graph", FAST, async ({ sim, sb }) => {
      let reads = 0;
      sim.setStatus(() => (++reads <= 3 ? { indexing_status: "graph_creation" } : {}));
      const run = await gatewayRun(sb, [...turn("g6", P1, R1), awaitIngestion()]);
      assert.equal(replies(run)[0].payload.status, "completed");
      assert.ok(sim.count("status") >= 4, `answered after ${sim.count("status")} status reads`);
    })
  );

  test("a timeout reports what is pending, and the next call finishes the job", async () =>
    isolated("gw-timeout", FAST, async ({ sim, sb }) => {
      sim.setStatus(() => ({ indexing_status: "processing" }));
      const first = replies(await gatewayRun(sb, [...turn("g7", P1, R1), awaitIngestion({ timeoutMs: 600 })]))[0].payload;
      assert.deepEqual([first.ok, first.status, first.pending], [false, "timeout", 1]);
      assert.match(first.message, /call memory\.awaitIngestion again/i);
      sim.setStatus(() => ({}));
      // A new gateway process: what is pending is kept on disk.
      const next = replies(await gatewayRun(sb, [awaitIngestion()]))[0].payload;
      assert.deepEqual([next.status, next.completed, next.pending], ["completed", 1, 0]);
    })
  );

  test("an errored id is failed with its id and code, and is not reported again", async () =>
    isolated("gw-errored", FAST, async ({ sim, sb }) => {
      sim.setStatus(() => ({ indexing_status: "errored", error_code: "E1002", error_message: "the parser rejected the content" }));
      const [first, second] = replies(await gatewayRun(sb, [...turn("g8", P1, R1), awaitIngestion(), awaitIngestion()]));
      assert.deepEqual([first.payload.ok, first.payload.status, first.payload.failed, first.payload.pending], [false, "failed", 1, 0]);
      assert.deepEqual(first.payload.errors, [{ id: "claude-session:g8:memory", code: "E1002", message: "the parser rejected the content" }]);
      assert.deepEqual([second.payload.status, second.payload.failed, second.payload.completed], ["completed", 0, 0]);
    })
  );

  test("FILE_NOT_FOUND right after the ingest counts as pending, and later as failed", async () =>
    isolated("gw-notfound", FAST, async ({ sim, sb }) => {
      sim.setStatus(() => ({ indexing_status: "errored", error_code: "FILE_NOT_FOUND", message: "ID not found" }));
      const first = replies(await gatewayRun(sb, [...turn("g9", P1, R1), awaitIngestion({ timeoutMs: 500 })]))[0].payload;
      assert.deepEqual([first.status, first.pending], ["timeout", 1]);
      const file = path.join(sb.dataDir, "pending-ingest.json");
      const entries = JSON.parse(await fs.readFile(file, "utf8"));
      await fs.writeFile(file, JSON.stringify(entries.map((entry) => ({ ...entry, acceptedAt: new Date(Date.now() - 60000).toISOString() }))));
      const next = replies(await gatewayRun(sb, [awaitIngestion()]))[0].payload;
      assert.deepEqual([next.status, next.errors.map((error) => error.code)], ["failed", ["FILE_NOT_FOUND"]]);
    })
  );

  for (const mode of ["session-upsert", "turn"]) {
    test(`a save that failed is retried by await (${mode})`, async () =>
      isolated("gw-retry", { ...FAST, HYDRADB_CAPTURE_MODE: mode }, async ({ sim, sb }) => {
        sim.setResult("ingest", "500", 1);
        const run = await gatewayRun(sb, [...turn("g10", P1, R1), awaitIngestion()]);
        const reply = replies(run)[0].payload;
        assert.equal(sim.count("ingest"), 2, "the failed save was not sent again");
        assert.deepEqual([reply.status, reply.completed], ["completed", 1]);
        const session = (await sb.state()).sessions.g10;
        if (mode === "turn") assert.deepEqual(session.pendingCaptures, []);
        else assert.ok(session.lastSessionTranscriptHash, "the session save is not recorded");
      })
    );
  }

  test("a save that still fails at the deadline is pending, and the next gateway sends it again", async () =>
    isolated("gw-retry-fail", { ...FAST, HYDRADB_CAPTURE_MODE: "turn" }, async ({ sim, sb }) => {
      sim.setResult("ingest", "500");
      const first = replies(await gatewayRun(sb, [...turn("g11", P1, R1), awaitIngestion({ timeoutMs: 2500 })]))[0].payload;
      assert.deepEqual([first.status, first.pending, first.failed], ["timeout", 1, 0]);
      assert.match(first.message, /A save has not worked yet: .*500/);
      sim.setResult("ingest", null);
      const next = replies(await gatewayRun(sb, [awaitIngestion()]))[0].payload;
      assert.deepEqual([next.status, next.completed], ["completed", 1]);
      assert.ok(sent(sim).includes(R1));
    })
  );

  test("a turn whose agent_end has not come at the deadline is pending", async () =>
    isolated("gw-noend", FAST, async ({ sb }) => {
      const [first, second] = replies(await gatewayRun(sb, [prompt("g12", P1), awaitIngestion({ timeoutMs: 800 }), awaitIngestion({ timeoutMs: 300 })]));
      for (const { payload } of [first, second]) {
        assert.deepEqual([payload.status, payload.pending, payload.failed], ["timeout", 1, 0]);
        assert.match(payload.message, /1 of them are turns that have not ended/);
      }
    })
  );

  test("capture comes back on when the gateway restarts in the same process", async () =>
    isolated("gw-restart", FAST, async ({ sim, sb }) => {
      const restart = { fire: "gateway_stop", data: {} };
      const run = await gatewayRun(sb, [setCapture(false), ...turn("g18", "Asked before the restart, about the ledger.", "Answered before the restart."), restart, ...turn("g18", P1, R1), awaitIngestion()]);
      covered.add("hook:gateway_stop");
      assert.equal(replies(run)[1].payload.completed, 1);
      assert.ok(sent(sim).includes(R1) && !sent(sim).includes("before the restart"));
    })
  );

  test("await waits for a turn whose agent_end arrives during the wait", async () =>
    isolated("gw-open", FAST, async ({ sim, sb }) => {
      const run = await gatewayRun(sb, [prompt("g13", P1), awaitIngestion(undefined, { background: true }), { sleepMs: 200 }, agentEnd("g13", P1, R1), { join: true }]);
      const reply = run.output.steps[1].result.payload;
      assert.deepEqual([reply.status, reply.completed], ["completed", 1]);
      assert.ok(sent(sim).includes(R1));
    })
  );

  test("a status read that fails with 503 is retried until it answers", async () =>
    isolated("gw-503", FAST, async ({ sim, sb }) => {
      sim.setResult("status", "503", 2);
      const reply = replies(await gatewayRun(sb, [...turn("g14", P1, R1), awaitIngestion()]))[0].payload;
      assert.deepEqual([reply.status, reply.completed], ["completed", 1]);
      assert.equal(sim.count("status"), 3);
    })
  );

  for (const result of ["401", "403"]) {
    test(`a ${result} from the status read is an UNAVAILABLE RPC error`, async () =>
      isolated("gw-auth", FAST, async ({ sim, sb }) => {
        sim.setResult("status", result);
        const reply = replies(await gatewayRun(sb, [...turn("g15", P1, R1), awaitIngestion()]))[0];
        assert.equal(reply.ok, false);
        assert.equal(reply.error.code, "UNAVAILABLE");
        assert.match(reply.error.message, new RegExp(result));
      })
    );
  }

  test("not configured is an UNAVAILABLE RPC error", async () =>
    isolated("gw-unconfigured", { ...FAST, HYDRADB_API_KEY: "" }, async ({ sb }) => {
      const reply = replies(await gatewayRun(sb, [awaitIngestion()]))[0];
      assert.deepEqual([reply.ok, reply.error.code], [false, "UNAVAILABLE"]);
      assert.match(reply.error.message, /not configured/);
    })
  );

  test("two concurrent calls both finish and both count the item", async () =>
    isolated("gw-concurrent", FAST, async ({ sim, sb }) => {
      let reads = 0;
      sim.setStatus(() => (++reads <= 4 ? { indexing_status: "processing" } : {}));
      const run = await gatewayRun(sb, [...turn("g16", P1, R1), awaitIngestion(undefined, { background: true }), awaitIngestion(undefined, { background: true }), { join: true }]);
      const [a, b] = run.output.steps.slice(2).map((step) => step.result.payload);
      assert.deepEqual([a.status, b.status], ["completed", "completed"]);
      assert.deepEqual([a.completed, b.completed], [1, 1]);
    })
  );

  test("nothing to wait for answers completed without a status read", async () =>
    isolated("gw-nothing", FAST, async ({ sim, sb }) => {
      const reply = replies(await gatewayRun(sb, [awaitIngestion()]))[0].payload;
      assert.deepEqual([reply.ok, reply.status, reply.pending, reply.completed], [true, "completed", 0, 0]);
      assert.equal(sim.count("status"), 0);
    })
  );

  test("ids from workspace sync and notes are waited for, from the one place ingests are recorded", async () =>
    isolated("gw-sources", FAST, async ({ sim, sb }) => {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
      assert.equal((await sb.run(["ingest", "--note", "The deploy window is Tuesday afternoon."])).code, 0);
      const reply = replies(await gatewayRun(sb, [{ fire: "session_start", data: { sessionId: "g17" } }, awaitIngestion()]))[0].payload;
      const polled = sim.requests.filter((request) => request.family === "status").flatMap((request) => request.query.ids.split(","));
      assert.ok(polled.some((id) => id.startsWith("manual-memory:")), `the note was not waited for: ${polled}`);
      assert.ok(polled.some((id) => id.startsWith("claude-file:")), `the synced file was not waited for: ${polled}`);
      assert.deepEqual([reply.status, reply.completed], ["completed", 2]);
    })
  );

  test("a workspace sync that failed is run again by await", async () =>
    isolated("gw-sync-retry", FAST, async ({ sim, sb }) => {
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
      sim.setResult("ingest", "500", 1);
      const reply = replies(await gatewayRun(sb, [{ fire: "session_start", data: { sessionId: "g19" } }, awaitIngestion({ timeoutMs: 15000 })]))[0].payload;
      assert.deepEqual([reply.status, reply.completed], ["completed", 1]);
      assert.ok(sent(sim).includes("Tuesday afternoons"));
    })
  );

  test("a synced file that was deleted later is not waited for", async () =>
    isolated("gw-deleted", FAST, async ({ sim, sb }) => {
      const sync = { fire: "session_start", data: { sessionId: "g20" } };
      await sb.writeFile("CLAUDE.md", "# Project\nDeploys go out on Tuesday afternoons.\n");
      await sb.writeFile("notes/tmp.md", "# Temp\nA scratch note the agent removed later.\n");
      await gatewayRun(sb, [sync]);
      await sb.removeFile("notes/tmp.md");
      await gatewayRun(sb, [sync]);
      const deleted = sim.requests.filter((request) => request.family === "delete").flatMap((request) => request.json.ids);
      assert.ok(deleted.length, "the file was not deleted from HydraDB");
      sim.setStatus((id) => (deleted.includes(id) ? { indexing_status: "errored", error_code: "FILE_NOT_FOUND", message: "ID not found" } : {}));
      const file = path.join(sb.dataDir, "pending-ingest.json");
      const long = new Date(Date.now() - 60000).toISOString();
      const entries = JSON.parse(await fs.readFile(file, "utf8"));
      await fs.writeFile(file, JSON.stringify(entries.map((entry) => ({ ...entry, acceptedAt: long }))));
      const reply = replies(await gatewayRun(sb, [awaitIngestion()]))[0].payload;
      assert.deepEqual([reply.status, reply.completed, reply.failed], ["completed", 1, 0]);
    })
  );

  test("a host without registerGatewayMethod loads the plugin as before", async () =>
    isolated("gw-nohost", {}, async ({ sb }) => {
      const run = await runAdapter(sb, [], { host: { gateway: false } });
      assert.deepEqual([...run.output.registered].sort(), Object.keys(HOST.adapter.registrations).sort());
      assert.deepEqual(run.output.methods, {});
    })
  );
});

describe("whole run", () => {
  test("every registered hook and command ran in this tier", () => {
    const { missing, stale } = coverageGaps(covered);
    assert.deepEqual(missing, [], `no simulated scenario for: ${missing.join(", ")}`);
    assert.deepEqual(stale, [], `scenarios claim keys the plugin no longer registers: ${stale.join(", ")}`);
  });

  test("every ingest body uses only keys and types the API accepts", () => {
    const ingests = archive.filter((request) => request.family === "ingest");
    assert.ok(ingests.length > 20, `only ${ingests.length} ingest bodies were recorded`);
    const violations = ingests.flatMap((request) => ingestBodyViolations(request.form));
    assert.deepEqual([...new Set(violations)], []);
  });

  test("what the plugin stores is labelled with this host", async () => {
    const titled = archive
      .filter((request) => request.family === "ingest")
      .flatMap((request) => JSON.parse(request.form.memories || "[]"))
      .filter((item) => /^(manual-memory|claude-session):/.test(item.source_id || ""));
    assert.ok(titled.length > 0, "no note or session memory was recorded");
    for (const item of titled) {
      const sessionId = /^claude-session:(.*):memory$/.exec(item.source_id)?.[1];
      assert.equal(item.title, sessionId ? sessionTitle(sessionId) : NOTE_TITLE);
    }
    await isolated("labels", { HYDRADB_INGESTION_MODE: "knowledge", HYDRADB_SEARCH_MODE: "knowledge" }, async ({ sim, sb }) => {
      await sb.writeFile("CLAUDE.md", "# P\nUse pnpm.\n");
      const run = await sb.run(["ingest", "--json"]);
      assert.equal(run.code, 0, run.stderr);
      const knowledge = sim.requests.filter((request) => request.family === "ingest").flatMap((request) => JSON.parse(request.form.app_knowledge || "[]"));
      assert.deepEqual(knowledge.map((item) => item.source), [HOST.source]);
    });
  });

  test("the plugin never sends the harness marker header", () => {
    const marked = archive.filter((request) => request.headers[HARNESS_HEADER.toLowerCase()] !== undefined);
    assert.equal(marked.length, 0);
  });

  test("npm run check sends no request from a configured shell", async () =>
    isolated("check-env", {}, async ({ sim }) => {
      // A developer shell configured for HydraDB; check.mjs passes it to its subprocesses.
      const run = await runProcess(process.execPath, [path.join(PLUGIN_ROOT, HOST.check)], {
        cwd: PLUGIN_ROOT,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          HYDRADB_E2E_NESTED_CHECK: "1",
          HYDRADB_API_KEY: KEY,
          HYDRADB_DATABASE: "developer-db",
          HYDRADB_COLLECTION: "",
          HYDRADB_BASE_URL: sim.url,
          HYDRADB_REQUEST_TIMEOUT_MS: "1000"
        }
      });
      const sent = sim.requests.map((request) => `${request.method} ${request.path} database=${request.json?.database}`);
      assert.deepEqual(sent, [], "the unit checks reached the configured API");
      assert.equal(run.code, 0, run.stderr.slice(0, 400));
    })
  );
});
