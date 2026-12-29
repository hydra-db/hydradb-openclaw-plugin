#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

import { formatStatus, loadConfig, PROJECT_CONFIG_FILES } from "./lib/config.mjs";
import { HOST } from "./lib/host.mjs";
import { buildHydraContextBlock } from "./lib/context-format.mjs";
import {
  combineRecallErrors,
  DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
  HydraClient
} from "./lib/hydra-client.mjs";
import { extractVisibleText, redactSecrets, wasRedacted } from "./lib/sanitize.mjs";
import { addTurn, dropPart, lastTurnOf, markPartSaved, sessionIdOfPart, sessionParts } from "./lib/session-parts.mjs";
import {
  addPendingSyncPaths,
  forgetPendingIngest,
  LockBusyError,
  markAccepted,
  markMissing,
  markRejected,
  markUnsent,
  readPendingIngest,
  readState,
  selectSession,
  takePendingSyncPaths,
  withWorkspaceSyncLock,
  writeState
} from "./lib/state.mjs";
import { extractPathsFromToolInput, syncWorkspace } from "./lib/workspace-sync.mjs";

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Tracked files a reconciling sync confirmed gone. writeState merges `files` with
// what is on disk, so these have to be named explicitly or they come straight
// back and the next sync tries to delete them again.
function removedPaths(summary) {
  return (summary?.deletedFiles || []).map((entry) => entry.filePath).filter(Boolean);
}

// Host-aware inline data dir. Each host lays the manifest out differently and
// keeps inline data under its own home dir; try every known layout so the same
// engine works on Claude Code, Codex, and Cursor.
const INLINE_MANIFEST_LAYOUTS = [
  { manifest: [".claude-plugin", "plugin.json"], home: ".claude" },
  { manifest: ["plugin.json"], home: ".codex" },
  { manifest: [".codex-plugin", "plugin.json"], home: ".codex" },
  { manifest: [".cursor-plugin", "plugin.json"], home: ".cursor" }
];

async function inferInlinePluginDataDir() {
  const pluginRoot =
    process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || process.env.CURSOR_PLUGIN_ROOT;
  if (!pluginRoot) {
    return "";
  }

  for (const layout of INLINE_MANIFEST_LAYOUTS) {
    try {
      const manifestPath = path.join(pluginRoot, ...layout.manifest);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      const pluginName =
        manifest && typeof manifest.name === "string" && manifest.name.trim()
          ? manifest.name.trim()
          : "";
      if (!pluginName) {
        continue;
      }

      const dataDir = path.join(os.homedir(), layout.home, "plugins", "data", `${pluginName}-inline`);
      if (await pathExists(dataDir)) {
        return dataDir;
      }
    } catch {
      // try the next layout
    }
  }

  return "";
}

async function fallbackDataDir(cwd) {
  if (process.env.CLAUDE_PLUGIN_DATA) {
    return process.env.CLAUDE_PLUGIN_DATA;
  }

  const inlineDataDir = await inferInlinePluginDataDir();
  if (inlineDataDir) {
    return inlineDataDir;
  }

  return path.join(cwd, ".hydradb-plugin-data");
}

function emitJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function emitHookContext(hookEventName, additionalContext) {
  // Cursor reads a flat { additional_context } field; Claude/Codex read the
  // nested hookSpecificOutput shape. Only sessionStart/postToolUse can inject on
  // Cursor, so any other event emits nothing there.
  if (process.env.HYDRADB_HOOK_FORMAT === "cursor") {
    if (additionalContext) {
      emitJson({ additional_context: additionalContext });
    }
    return;
  }

  emitJson({
    hookSpecificOutput: {
      hookEventName,
      additionalContext
    }
  });
}

async function appendDebugLog(dataDir, enabled, event, payload) {
  if (!enabled) {
    return;
  }

  try {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.appendFile(
      path.join(dataDir, "debug.log"),
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        event,
        payload
      })}\n`,
      "utf8"
    );
  } catch {
    // Best-effort logging only.
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// Every accepted ingest is recorded in pending-ingest.json, and an item the plugin deletes is
// taken out, so scripts/lib/ingestion.mjs knows what to wait for.
function createClient(configResult, dataDir) {
  const { config } = configResult;
  const scope = ingestScope(config);
  return new HydraClient({
    baseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    tenantId: config.tenantId,
    subTenantId: config.subTenantId,
    requestTimeoutMs: config.requestTimeoutMs,
    writeTimeoutMs: config.writeTimeoutMs,
    onAccepted: (ids, memories) => markAccepted(dataDir, scope, ids, sessionTexts(memories)),
    onDeleted: (ids) => forgetPendingIngest(dataDir, scope, ids)
  });
}

/** The { title, text } of each memory of a session in `memories`, by id. */
function sessionTexts(memories) {
  return new Map(memories.filter((memory) => sessionIdOfPart(memory.source_id)).map(({ source_id: id, title, text }) => [id, { title, text }]));
}

function ingestScope(config) {
  return { database: config.tenantId || "", collection: config.subTenantId ?? "" };
}

async function getRuntimeWithoutState() {
  const cwd = process.cwd();
  const dataDir = await fallbackDataDir(cwd);
  const configResult = await loadConfig(cwd, dataDir);
  const client = configResult.configured ? createClient(configResult, dataDir) : null;

  return {
    cwd,
    dataDir,
    configResult,
    client
  };
}

async function getRuntime() {
  const runtime = await getRuntimeWithoutState();
  return { ...runtime, state: await readState(runtime.dataDir) };
}

function currentSessionState(state, sessionId) {
  const existing = state.sessions[sessionId];
  if (existing && typeof existing === "object") {
    return existing;
  }
  const created = {};
  state.sessions[sessionId] = created;
  return created;
}

function resolveSessionId(args, state) {
  const explicit = args.find((arg) => !arg.startsWith("--")) || "";
  return explicit || state.lastSessionId || "";
}

async function performRecall(client, config, query) {
  const tasks = [];

  if (config.searchMode === "memory" || config.searchMode === "both") {
    tasks.push(
      client.recallMemories(query, {
        maxResults: config.maxMemoryResults,
        mode: config.recallMode,
        graphContext: config.graphContext
      })
    );
  }

  if (config.searchMode === "knowledge" || config.searchMode === "both") {
    tasks.push(
      client.recallKnowledge(query, {
        maxResults: config.maxKnowledgeResults,
        mode: config.recallMode,
        graphContext: config.graphContext
      })
    );
  }

  const settled = await Promise.allSettled(tasks);
  let nextIndex = 0;

  const memory =
    config.searchMode === "memory" || config.searchMode === "both"
      ? settled[nextIndex++]
      : {
          status: "fulfilled",
          value: { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} }
        };
  const knowledge =
    config.searchMode === "knowledge" || config.searchMode === "both"
      ? settled[nextIndex++]
      : {
          status: "fulfilled",
          value: { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} }
        };

  return {
    searchMode: config.searchMode,
    memory:
      memory.status === "fulfilled"
        ? memory.value
        : { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} },
    knowledge:
      knowledge.status === "fulfilled"
        ? knowledge.value
        : { chunks: [], queryPaths: [], graphContext: {}, additionalContext: {} },
    errors: combineRecallErrors([memory, knowledge])
  };
}

/**
 * Throw when an ingest reported items the server did not accept so the caller retries.
 * @param result object - { acceptedIds, failedIds } from a client ingest call
 * @param label string - short description used in the thrown message
 */
function assertIngestAccepted(result, label) {
  const failedIds = result && Array.isArray(result.failedIds) ? result.failedIds : [];
  if (failedIds.length) {
    throw new Error(`${label}: ${failedIds.length} item(s) not accepted`);
  }
}

// The async sync hooks report a sync that left files unstored on stderr with a
// non-zero exit, as they do when a request throws. Async hooks never block.
function assertSyncComplete(summary) {
  if (summary.errors.length) {
    throw new Error(`workspace sync incomplete: ${summary.errors.join(" | ")}`);
  }
}

async function autoCaptureTurn({ client, configResult, sessionId, userPrompt, assistantText, sourceId }) {
  const result = await client.addConversationMemory(userPrompt, assistantText, {
    userName: configResult.config.userName || undefined,
    customInstructions:
      configResult.config.memoryCustomInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId: sourceId || `claude-turn:${sessionId}:${Date.now()}`
  });
  assertIngestAccepted(result, "conversation capture");
}

async function sendSessionText({ client, configResult }, { id, title, text }) {
  const result = await client.addTextMemory(text, {
    infer: true,
    isMarkdown: true,
    title,
    userName: configResult.config.userName || undefined,
    customInstructions:
      configResult.config.memoryCustomInstructions || DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId: id
  });
  assertIngestAccepted(result, "session save");
}

async function sendPart(runtime, session, part) {
  await sendSessionText(runtime, part);
  markPartSaved(session, part);
}

/**
 * Send parts of a session, each as its own memory. What HydraDB does not accept is kept and can
 * be sent again, except a full part that it rejects for good: that one never changes.
 * @returns the error of each part that was not accepted
 */
async function sendParts(runtime, session, parts) {
  const sends = await Promise.allSettled(parts.map((part) => sendPart(runtime, session, part)));
  const errors = [];
  for (const [index, { reason }] of sends.entries()) {
    if (!reason) continue;
    errors.push(reason);
    if (!parts[index].isCurrent && isRejection(reason)) await rejectSource(runtime, session, parts[index].id, reason);
  }
  return errors;
}

const MAX_PENDING_CAPTURES = 50;

/**
 * Append a turn to the session's retry queue, trimming the oldest past the cap.
 * @param session object - the per-session state record
 * @param capture object - the turn to retry later
 */
function queuePendingCapture(session, capture) {
  if (!Array.isArray(session.pendingCaptures)) {
    session.pendingCaptures = [];
  }
  if (session.pendingCapture) {
    session.pendingCaptures.unshift(session.pendingCapture);
    session.pendingCapture = null;
  }
  session.pendingCaptures.push(capture);
  if (session.pendingCaptures.length > MAX_PENDING_CAPTURES) {
    session.pendingCaptures = session.pendingCaptures.slice(-MAX_PENDING_CAPTURES);
  }
}

async function sendPendingCapture({ client, configResult, session, pending }) {
  await autoCaptureTurn({ client, configResult, ...pending });
  if (pending.captureHash) {
    session.lastCaptureHash = pending.captureHash;
    session.lastCaptureUpdatedAt = new Date().toISOString();
  }
}

/**
 * Flush queued turn captures oldest first, keeping failures so a stuck turn never blocks newer replies.
 * @param client object - the Hydra client wrapper
 * @param configResult object - the resolved plugin configuration
 * @param session object - the per-session state record whose queue drains
 */
async function flushPendingCaptures({ client, configResult, session }) {
  if (!Array.isArray(session.pendingCaptures) || !session.pendingCaptures.length) {
    return;
  }
  const remaining = [];
  for (const pending of session.pendingCaptures) {
    try {
      await sendPendingCapture({ client, configResult, session, pending });
    } catch {
      // Keep the turn queued so a transient failure retries on a later stop; the
      // queue is bounded by MAX_PENDING_CAPTURES, which evicts the oldest turns.
      remaining.push(pending);
    }
  }
  session.pendingCaptures = remaining;
}

async function handleSessionStart() {
  const runtime = await getRuntime();
  const { configResult, dataDir } = runtime;
  const lines = ["<hydradb-status>"];

  if (!configResult.configured) {
    lines.push("HydraDB plugin is installed but not configured.");
    lines.push(
      `Set HYDRADB_API_KEY and HYDRADB_DATABASE, or add one of ${PROJECT_CONFIG_FILES.join(
        ", "
      )} to the workspace.`
    );
  } else {
    lines.push(`HydraDB is active for workspace "${configResult.workspaceName}".`);
    lines.push(`sub-tenant: ${configResult.config.subTenantId}`);
    lines.push(
      `auto-recall=${configResult.config.autoRecall} auto-ingest=${configResult.config.autoIngest}`
    );
    lines.push(
      `capture-mode=${configResult.config.captureMode} search-mode=${configResult.config.searchMode} ingestion-mode=${configResult.config.ingestionMode}`
    );
    lines.push("Relevant HydraDB context will be recalled automatically on each user prompt.");
  }

  if (configResult.errors.length) {
    lines.push(`config-notes: ${configResult.errors.join(" | ")}`);
  }

  lines.push("</hydradb-status>");
  const additionalContext = lines.join("\n");
  await appendDebugLog(dataDir, configResult.config.debug, "session-start", {
    configured: configResult.configured,
    emitted: true,
    errorCount: configResult.errors.length
  });
  emitHookContext("SessionStart", additionalContext);
}

// One workspace sync from the state the previous sync recorded. Call it only while holding the
// workspace-sync lock: overlapping syncs (session start, file edits, a manual ingest) could
// otherwise upload an older version of a file last, or delete chunks another sync just uploaded.
async function syncFromState(runtime, options = {}) {
  const state = await readState(runtime.dataDir);
  const summary = await syncWorkspace({
    client: runtime.client,
    config: runtime.configResult.config,
    projectRoot: runtime.configResult.projectRoot,
    workspaceName: runtime.configResult.workspaceName,
    state,
    ...options
  });
  await writeState(runtime.dataDir, state, { removedFilePaths: removedPaths(summary) });
  return summary;
}

// Sync the files of this project edited while another sync held its lock. The lock holder does
// this before it lets go, so an edit is never left out. Paths go back on the queue when their
// sync fails, or when the batch limit defers them; deferred paths are synced in the next batch.
async function syncPendingEdits(runtime, summary) {
  const { dataDir, configResult } = runtime;
  for (;;) {
    const queued = await takePendingSyncPaths(dataDir, configResult.projectRoot);
    if (!queued.length) {
      return summary;
    }
    // A file deleted or renamed since it was queued has nothing to upload; the next full sync
    // reconciles it. Keeping it would fail every later drain.
    const paths = (await Promise.all(queued.map(async (file) => ((await pathExists(file)) ? file : null)))).filter(Boolean);
    if (!paths.length) {
      continue;
    }
    let edits;
    try {
      edits = await syncFromState(runtime, { candidatePaths: paths });
    } catch (error) {
      await addPendingSyncPaths(dataDir, configResult.projectRoot, paths);
      throw error;
    }
    summary.errors.push(...edits.errors);
    if (edits.errors.length) {
      // Keep them for the next sync rather than retrying in a loop against a failing API.
      await addPendingSyncPaths(dataDir, configResult.projectRoot, paths);
      return summary;
    }
    const deferred = edits.skippedFiles
      .filter((entry) => entry.reason === "deferred")
      .map((entry) => path.join(configResult.projectRoot, entry.path));
    if (deferred.length) {
      await addPendingSyncPaths(dataDir, configResult.projectRoot, deferred);
    }
  }
}

async function syncWorkspaceLocked(runtime, options = {}, lockOptions = {}) {
  return withWorkspaceSyncLock(
    runtime.dataDir,
    async () => syncPendingEdits(runtime, await syncFromState(runtime, options)),
    lockOptions
  );
}

// A hook does not wait long behind another sync: the holder takes queued edits before it lets go.
const HOOK_SYNC_WAIT_MS = 2000;

async function handleSessionSyncHook() {
  const runtime = await getRuntime();
  const { client, configResult } = runtime;

  if (!client || !configResult.config.autoIngest) {
    return;
  }

  try {
    assertSyncComplete(await syncWorkspaceLocked(runtime, {}, { waitMs: HOOK_SYNC_WAIT_MS }));
  } catch (error) {
    // Another sync is running; the next session start syncs the workspace again.
    if (!(error instanceof LockBusyError)) throw error;
  }
}

/** A prompt as the plugin uses it: trimmed, redacted, and why capture leaves it out ("" when it does not). */
function readPrompt(value, config) {
  const rawPrompt = typeof value === "string" ? value.trim() : "";
  const prompt = redactSecrets(rawPrompt).trim();
  const skipReason = !rawPrompt
    ? "empty-prompt"
    : rawPrompt.startsWith("/")
      ? "slash-command"
      : config.ignoreMarker && rawPrompt.includes(config.ignoreMarker)
        ? "ignore-marker"
        : !prompt
          ? "empty-after-redaction"
          : "";
  return { rawPrompt, prompt, skipReason };
}

async function handleUserPromptSubmit() {
  const input = await readStdinJson();
  const runtime = await getRuntime();
  const { client, configResult, state, dataDir } = runtime;
  const session = currentSessionState(state, input.session_id || "unknown");
  const { rawPrompt, prompt, skipReason } = readPrompt(input.prompt, configResult.config);
  const now = new Date().toISOString();
  const isSlashCommand = skipReason === "slash-command";
  // `ingestion_paused`: ingestion was paused when this turn started, so it is never saved.
  const skipCapture = Boolean(skipReason) || input.ingestion_paused === true;

  session.pendingPrompt = skipCapture ? "" : prompt;
  session.pendingPromptUpdatedAt = now;
  session.updatedAt = now;
  selectSession(state, input.session_id || "unknown");
  await writeState(dataDir, state);

  if (isSlashCommand) {
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: skipReason,
      preservedLastRecall: Boolean(state.lastRecall)
    });
    return;
  }

  if (!client || !configResult.config.autoRecall) {
    state.lastRecall = {
      sessionId: input.session_id || "unknown",
      query: prompt || rawPrompt,
      searchMode: configResult.config.searchMode,
      skipped: true,
      reason: client ? "auto-recall-disabled" : "not-configured",
      updatedAt: now
    };
    await writeState(dataDir, state);
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: client ? "auto-recall-disabled" : "not-configured"
    });
    return;
  }

  if (!rawPrompt || !prompt) {
    state.lastRecall = {
      sessionId: input.session_id || "unknown",
      query: prompt || rawPrompt,
      searchMode: configResult.config.searchMode,
      skipped: true,
      reason: skipReason,
      updatedAt: now
    };
    await writeState(dataDir, state);
    await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
      sessionId: input.session_id || "unknown",
      skipped: true,
      reason: skipReason
    });
    return;
  }

  const recall = await performRecall(client, configResult.config, prompt);

  const additionalContext = buildHydraContextBlock({
    query: prompt,
    memory: recall.memory,
    knowledge: recall.knowledge,
    errors: recall.errors,
    maxContextChars: configResult.config.maxContextChars,
    earlierContext: input.earlier_context
  });

  state.lastRecall = {
    sessionId: input.session_id || "unknown",
    query: prompt,
    searchMode: recall.searchMode,
    skipped: false,
    emitted: Boolean(additionalContext),
    memoryCount: recall.memory.chunks.length,
    knowledgeCount: recall.knowledge.chunks.length,
    memoryGraphPathCount:
      recall.memory.graphContext?.queryPathsDetailed?.length || recall.memory.queryPaths.length,
    knowledgeGraphPathCount:
      recall.knowledge.graphContext?.queryPathsDetailed?.length || recall.knowledge.queryPaths.length,
    errors: recall.errors,
    additionalContext,
    updatedAt: now
  };
  if (configResult.config.debug) {
    state.lastRecall.memory = recall.memory;
    state.lastRecall.knowledge = recall.knowledge;
  }
  await writeState(dataDir, state);
  await appendDebugLog(dataDir, configResult.config.debug, "user-prompt-submit", {
    sessionId: input.session_id || "unknown",
    query: prompt,
    emitted: Boolean(additionalContext),
    memoryCount: recall.memory.chunks.length,
    knowledgeCount: recall.knowledge.chunks.length,
    errorCount: recall.errors.length
  });

  if (additionalContext) {
    emitHookContext("UserPromptSubmit", additionalContext);
  }
}

// The prompt of the turn that ended. A host whose turns can overlap in one session sends it with
// the stop (`turn_prompt`); for the others it is the last prompt the session recorded.
function turnPrompt(input, session, config) {
  if (typeof input.turn_prompt === "string") {
    const { prompt, skipReason } = readPrompt(input.turn_prompt, config);
    return skipReason ? "" : prompt;
  }
  return typeof session.pendingPrompt === "string" ? session.pendingPrompt.trim() : "";
}

async function handleStop() {
  const input = await readStdinJson();
  const runtime = await getRuntime();
  const { client, configResult, state, dataDir } = runtime;

  if (input.stop_hook_active) {
    return;
  }

  const sessionId = input.session_id || "unknown";
  const session = currentSessionState(state, sessionId);
  const userPrompt = turnPrompt(input, session, configResult.config);
  const rawAssistantText = extractVisibleText(input.last_assistant_message);
  const assistantText = redactSecrets(rawAssistantText).trim();
  const now = new Date().toISOString();
  // The marker is looked for in the reply before redaction: redaction can remove it (for example
  // from `API_TOKEN=hydra-ignore-...`), and the turn must still be skipped.
  const hasIgnoreMarker = Boolean(
    configResult.config.ignoreMarker &&
      (userPrompt.includes(configResult.config.ignoreMarker) ||
        rawAssistantText.includes(configResult.config.ignoreMarker))
  );

  session.pendingPrompt = "";
  session.pendingPromptUpdatedAt = now;
  session.updatedAt = now;
  selectSession(state, sessionId);

  if (!userPrompt || !assistantText) {
    await writeState(dataDir, state);
    return;
  }

  const combined = `${userPrompt}\n---\n${assistantText}`;
  const captureHash = digest(combined);
  if (hasIgnoreMarker) {
    await writeState(dataDir, state);
    return;
  }

  const { workspaceName } = configResult;
  const turn = { user: userPrompt, assistant: assistantText, savedAt: now };
  const droppedParts = addTurn(sessionId, session, turn, workspaceName);

  const { captureMode } = configResult.config;
  const saves = Boolean(client) && captureMode !== "off";
  const capturesTurn = saves && (captureMode === "turn" || captureMode === "both");
  const upsertsSession = saves && (captureMode === "session-upsert" || captureMode === "both");
  const shouldSkipTurnCapture = userPrompt.length < 24 && assistantText.length < 24;
  if (capturesTurn && !shouldSkipTurnCapture && session.lastCaptureHash !== captureHash) {
    queuePendingCapture(session, {
      sessionId,
      sourceId: `claude-turn:${sessionId}:${Date.now()}`,
      userPrompt,
      assistantText,
      captureHash
    });
  }

  // Persist the completed exchange and its queued capture before any network call, so a failed
  // API call, a stop timeout or a killed hook leaves them on disk for retry. This is the last step
  // that can fail the run: a stop that fails has recorded nothing, so its host can start it again.
  await writeState(dataDir, state);
  if (!saves) {
    return;
  }

  const unsavedParts = upsertsSession ? sessionParts(sessionId, session, workspaceName).filter((part) => !part.isSaved) : [];
  try {
    const scope = ingestScope(configResult.config);
    await markUnsent(dataDir, scope, [
      ...(capturesTurn ? (session.pendingCaptures || []).map((pending) => pending.sourceId) : []),
      ...unsavedParts.map((part) => part.id)
    ]);
    for (const id of upsertsSession ? droppedParts : []) {
      await markRejected(dataDir, scope, id, { code: "SAVE_FAILED", message: "HydraDB did not accept it, and too many newer turns of the session are waiting" });
    }
  } catch {
    // the saves below still run; only awaitCompletion() cannot retry them
  }
  try {
    if (capturesTurn) {
      await flushPendingCaptures({ client, configResult, session });
    }
    await sendParts(runtime, session, unsavedParts);
  } catch {
    // keep the remaining pending captures so the next stop retries them
  }
  try {
    await writeState(dataDir, state);
  } catch {
    // the queue on disk still holds what was sent; sending it again under its id is harmless
  }
}

async function handlePostToolUse() {
  const input = await readStdinJson();
  const runtime = await getRuntime();
  const { client, configResult } = runtime;

  if (!client || !configResult.config.autoIngest) {
    return;
  }

  const paths = extractPathsFromToolInput(input.tool_input, input.cwd || runtime.cwd);
  if (!paths.length) {
    return;
  }

  // Queue the edit first. If another sync holds the lock, it syncs the queued edit before it
  // lets go; otherwise this hook syncs it.
  await addPendingSyncPaths(runtime.dataDir, configResult.projectRoot, paths);
  try {
    const summary = await withWorkspaceSyncLock(
      runtime.dataDir,
      async () => syncPendingEdits(runtime, { errors: [] }),
      { waitMs: HOOK_SYNC_WAIT_MS }
    );
    assertSyncComplete(summary);
  } catch (error) {
    if (!(error instanceof LockBusyError)) throw error;
  }
}

// ---- the steps of awaitCompletion() in scripts/lib/ingestion.mjs --------------------------
//
// Each run is one step: it reads { op, ... } from stdin and prints one JSON line. The caller keeps
// the time and decides what comes next. { unavailable } means HydraDB cannot be used at all.

const isRetryableError = (error) => error.status == null || error.status === 429 || error.status >= 500;
/** HydraDB refuses the whole account: a wrong key, or no credit left (402). The same save can work later. */
const isRefusedAccount = (error) => [401, 402, 403].includes(error.status);
/** HydraDB will not accept this source, however often it is sent. */
const isRejection = (error) => !isRetryableError(error) && !isRefusedAccount(error);

/** The session a source id belongs to; null for a synced file or a note. */
function sessionIdOf(sourceId) {
  return sessionIdOfPart(sourceId) ?? /^claude-turn:(.*):\d+$/.exec(sourceId)?.[1] ?? null;
}

/** Every id the plugin was asked to save and has not seen finished. */
async function listSources({ dataDir, configResult }) {
  const entries = await readPendingIngest(dataDir, ingestScope(configResult.config));
  return {
    items: entries.map((entry) => ({
      id: entry.id,
      session: sessionIdOf(entry.id),
      since: Date.parse(entry.since ?? entry.acceptedAt),
      changedAt: Date.parse(entry.updatedAt ?? entry.acceptedAt),
      ...(entry.error ? { result: "failed", seenAt: Date.now(), ...entry.error } : {})
    }))
  };
}

const STATUS_BATCH_CHARS = 1500;
const STATUS_BATCHES_AT_ONCE = 8;

/** The status of each id; ids of a batch that failed with a retryable error are left out. */
async function readStatuses(client, ids, timeoutMs) {
  const batches = [];
  for (const id of ids) {
    const last = batches.at(-1);
    if (last && last.join(",").length + id.length < STATUS_BATCH_CHARS) last.push(id);
    else batches.push([id]);
  }
  const statuses = new Map();
  while (batches.length) {
    const reads = batches.splice(0, STATUS_BATCHES_AT_ONCE).map((batch) => client.ingestionStatus(batch, { timeoutMs }));
    for (const read of await Promise.allSettled(reads)) {
      if (read.status === "fulfilled") {
        for (const [id, status] of read.value) statuses.set(id, status);
      } else if (!isRetryableError(read.reason)) {
        throw read.reason;
      }
    }
  }
  return statuses;
}

// HydraDB can answer FILE_NOT_FOUND for an id it accepted a moment ago.
const NOT_FOUND_GRACE_MS = 30000;

/** What one status read at `seenAt` says about an id: { result }, or undefined while it is in processing. */
function judgeStatus(entry, status, seenAt) {
  const state = status?.indexing_status;
  const isMissing = state === "errored" && status.error_code === "FILE_NOT_FOUND";
  if (state === "completed" && !entry) return { result: "completed" };
  // Another call saw it finish, or the plugin deleted the item meanwhile.
  if (!entry && (isMissing || state !== "errored")) return { result: "deleted" };
  const age = entry ? seenAt - Date.parse(entry.acceptedAt) : 0;
  // Accepted again after this read began, or too new for HydraDB to find it.
  if (age < 0 || (isMissing && age < NOT_FOUND_GRACE_MS)) return undefined;
  if (state === "completed") return { result: "completed" };
  if (state !== "errored") return undefined;
  return {
    result: "failed",
    code: status.error_code || "ERRORED",
    message: redactSecrets(status.error_message || status.message || "indexing failed")
  };
}

const SEARCHES_AT_ONCE = 8;
// How much of a turn to search for, and how much of its start tells that a chunk has it.
const SEARCH_CHARS = 500;
const MATCH_CHARS = 100;

/** Whether `chunk` has the start of `turn`. HydraDB splits a text at its headings, so a chunk can end right after `## Turn 7`. */
function hasStartOf(turn, chunk) {
  if (chunk.includes(turn.slice(0, MATCH_CHARS))) return true;
  // HydraDB adds this line to the text of every chunk.
  const text = chunk.split("\n\nExtra context:")[0].trimEnd();
  const at = text.lastIndexOf(turn.split("\n", 1)[0]);
  return at >= 0 && turn.startsWith(text.slice(at));
}

/**
 * Which of `verdicts` HydraDB has with their newest text: those whose last turn a search finds.
 * One it does not find for 3 rounds is unsent again, and so is one with its first error; a second
 * error counts. One whose search failed is looked for again in the next round.
 */
async function checkNewest({ dataDir, configResult }, verdicts, entries, { deadline, poll_ms: pollMs }) {
  const found = verdicts.filter((verdict) => verdict.result === "failed" && entries.get(verdict.id).hadError);
  const missing = [];
  const finished = verdicts.filter((verdict) => verdict.result === "completed");
  const failed = verdicts.filter((verdict) => verdict.result === "failed" && !found.includes(verdict)).map((verdict) => entries.get(verdict.id));
  const client = createClient(configResult, dataDir);
  for (let at = 0; at < finished.length && Date.now() < deadline; at += SEARCHES_AT_ONCE) {
    const timeoutMs = Math.max(1000, Math.min(configResult.config.requestTimeoutMs, deadline - Date.now()));
    const search = async (verdict) => {
      const { id, newest, missedAt } = entries.get(verdict.id);
      const turn = lastTurnOf(newest.text);
      try {
        // Sessions with the same last turn can take the first places.
        const chunks = await client.findInMemory(id, turn.slice(0, SEARCH_CHARS), { maxResults: missedAt ? 50 : 10, timeoutMs });
        if (chunks.some((chunk) => hasStartOf(turn, chunk))) found.push(verdict);
        else missing.push(entries.get(id));
      } catch (error) {
        // When HydraDB refuses the search itself, the status is all there is to go by.
        if (!isRetryableError(error)) found.push(verdict);
      }
    };
    await Promise.all(finished.slice(at, at + SEARCHES_AT_ONCE).map(search));
  }
  for (const [lost, options] of [[missing, { graceMs: 3 * pollMs }], [failed, { hadError: true }]]) {
    // When the ledger is busy, the next round tries again.
    if (lost.length) await markMissing(dataDir, ingestScope(configResult.config), lost, options).catch(() => {});
  }
  return found;
}

/**
 * Read the status of `ids` every `poll_ms` until every one is finished, one has to be sent
 * first, or `timeout_ms` has passed. A memory whose newest text HydraDB can have dropped is finished
 * when search finds that text.
 * @returns { settled: [{ id, seenAt, result, code, message }], unsent: [id] }
 */
async function pollSources(runtime, input) {
  const { dataDir, configResult } = runtime;
  const deadline = Date.now() + input.timeout_ms;
  const host = process.ppid;
  const settled = [];
  let open = input.ids;
  for (;;) {
    const entries = new Map((await readPendingIngest(dataDir, ingestScope(configResult.config))).map((entry) => [entry.id, entry]));
    const seenAt = Date.now();
    const settle = (results) => {
      settled.push(...results.map((result) => ({ seenAt, ...result })));
      open = open.filter((id) => !results.some((result) => result.id === id));
    };
    settle(open.filter((id) => entries.get(id)?.error).map((id) => ({ id, result: "failed", ...entries.get(id).error })));
    const unsent = open.filter((id) => entries.get(id)?.unsent);
    if (unsent.length || !open.length) return { settled, unsent };

    // A fresh client each round: one that failed to connect fails every later call at once.
    const timeoutMs = Math.max(1000, Math.min(configResult.config.requestTimeoutMs, deadline - seenAt));
    let statuses;
    try {
      statuses = await readStatuses(createClient(configResult, dataDir), open, timeoutMs);
    } catch (error) {
      // HydraDB refuses to answer for this database: the key, or a database that does not exist.
      return { unavailable: redactSecrets(error.message) };
    }
    const verdicts = open
      .filter((id) => statuses.has(id))
      .map((id) => ({ id, ...judgeStatus(entries.get(id), statuses.get(id), seenAt) }))
      .filter((verdict) => verdict.result);
    const isUnsure = ({ id }) => entries.get(id)?.newest;
    settle(verdicts.filter((verdict) => !isUnsure(verdict)));
    settle(await checkNewest(runtime, verdicts.filter(isUnsure), entries, { deadline, poll_ms: input.poll_ms }));
    const left = deadline - Date.now();
    // When the host process is gone, nobody reads the answer.
    if (!open.length || left <= 0 || process.ppid !== host) return { settled, unsent: [] };
    await sleep(Math.min(input.poll_ms, left));
  }
}

/** Report a rejected source once, and do not send it again. */
async function rejectSource({ dataDir, configResult }, session, id, error) {
  await markRejected(dataDir, ingestScope(configResult.config), id, { code: "SAVE_FAILED", message: redactSecrets(error.message) });
  session.pendingCaptures = session.pendingCaptures?.filter((capture) => capture.sourceId !== id);
  dropPart(session, id);
}

/** Send a queued turn or a part of a session, by its entry in pending-ingest.json. */
async function sendSource({ client, configResult, state }, sessionId, { id, resend, newest }) {
  const session = state.sessions[sessionId];
  const pending = session?.pendingCaptures?.find((capture) => capture.sourceId === id);
  if (pending) {
    await sendPendingCapture({ client, configResult, session, pending });
    session.pendingCaptures = session.pendingCaptures.filter((capture) => capture !== pending);
    return;
  }
  const part = sessionParts(sessionId, session, configResult.workspaceName).find((candidate) => candidate.id === id);
  // What the session holds is never older than `newest`.
  if (part && (!part.isSaved || resend)) {
    await sendPart({ client, configResult }, session, part);
    return;
  }
  if (resend && newest) {
    await sendSessionText({ client, configResult }, { id, ...newest });
    return;
  }
  // Its text was sent before, or is not kept here any more. The next status read tells.
  await client.accepted({ acceptedIds: [id] });
}

/**
 * Send the ids of one session that are still unsent.
 * @returns { retry: [{ id, message }] } the ids that failed and can be tried again. An id HydraDB
 *   rejected for good keeps its error in pending-ingest.json.
 */
async function saveSources({ client, dataDir, configResult }, { session_id: sessionId, ids }) {
  const scope = ingestScope(configResult.config);
  const unsent = new Map((await readPendingIngest(dataDir, scope)).filter((entry) => entry.unsent).map((entry) => [entry.id, entry]));
  const state = await readState(dataDir);
  const before = JSON.stringify(state.sessions[sessionId]);
  const retry = [];
  let unavailable;
  for (const id of ids.filter((candidate) => unsent.has(candidate))) {
    try {
      await sendSource({ client, configResult, state }, sessionId, unsent.get(id));
    } catch (error) {
      const message = redactSecrets(error.message);
      if (isRefusedAccount(error)) {
        unavailable = message;
        break;
      }
      if (isRetryableError(error)) {
        retry.push({ id, message });
        continue;
      }
      await rejectSource({ dataDir, configResult }, state.sessions[sessionId] ?? {}, id, error);
    }
  }
  if (JSON.stringify(state.sessions[sessionId]) !== before) {
    await writeState(dataDir, state);
  }
  return unavailable ? { unavailable } : { retry };
}

/** Sync the workspace after a sync failed. */
async function resyncWorkspace(runtime) {
  const summary = await syncWorkspaceLocked(runtime, {}, { waitMs: HOOK_SYNC_WAIT_MS });
  return summary.errors.length ? { failure: { message: redactSecrets(summary.errors.join(" | ")) } } : {};
}

/** Forget ids whose result a caller was told. */
async function forgetSources({ dataDir, configResult }, { items }) {
  await forgetPendingIngest(dataDir, ingestScope(configResult.config), items.map((item) => item.id), new Map(items.map((item) => [item.id, item.seenAt])));
  return {};
}

const INGESTION_STEPS = { list: listSources, poll: pollSources, save: saveSources, sync: resyncWorkspace, forget: forgetSources };

async function handleIngestion() {
  const input = await readStdinJson();
  const runtime = await getRuntimeWithoutState();
  if (!runtime.client) {
    emitJson({ unavailable: "HydraDB is not configured: set HYDRADB_API_KEY and HYDRADB_DATABASE" });
    return;
  }
  try {
    emitJson(await INGESTION_STEPS[input.op](runtime, input));
  } catch (error) {
    const message = redactSecrets(error.message);
    emitJson(isRefusedAccount(error) ? { unavailable: message } : { failure: { message, final: !isRetryableError(error) } });
  }
}

function usage() {
  process.stderr.write(
    [
      "Usage:",
      "  node scripts/plugin.mjs session-start",
      "  node scripts/plugin.mjs session-sync-hook",
      "  node scripts/plugin.mjs user-prompt-submit",
      "  node scripts/plugin.mjs post-tool-use",
      "  node scripts/plugin.mjs stop",
      "  node scripts/plugin.mjs query [--json] <query>",
      "  node scripts/plugin.mjs ingest [--json] [--force]            (sync workspace)",
      "  node scripts/plugin.mjs ingest --note [--json] <text>        (store a memory)",
      "  node scripts/plugin.mjs ingest --session [--json] [id]       (upsert session)",
      "  node scripts/plugin.mjs doctor [--json]",
      "  node scripts/plugin.mjs last-recall [--json]",
      "  node scripts/plugin.mjs ingestion                            (one step of scripts/lib/ingestion.mjs, from stdin)",
      "",
      "  Deprecated aliases (still work, one warning): search|recall -> query,",
      "  status -> doctor, remember|save-session|sync-workspace|reindex -> ingest"
    ].join("\n")
  );
}

function formatStatusText(summary) {
  return [
    `configured: ${summary.configured}`,
    `workspace: ${summary.workspaceName}`,
    `projectRoot: ${summary.projectRoot}`,
    `dataDir: ${summary.dataDir}`,
    `configSources: ${summary.configSources.length ? summary.configSources.join(", ") : "(none)"}`,
    `dataConfigPath: ${summary.dataConfigPath}`,
    `apiBaseUrl: ${summary.resolvedConfig.apiBaseUrl}`,
    `tenantId: ${summary.resolvedConfig.tenantId || "(missing)"}`,
    `subTenantId: ${summary.resolvedConfig.subTenantId}`,
    `autoRecall: ${summary.resolvedConfig.autoRecall}`,
    `autoIngest: ${summary.resolvedConfig.autoIngest}`,
    `captureMode: ${summary.resolvedConfig.captureMode}`,
    `searchMode: ${summary.resolvedConfig.searchMode}`,
    `ingestionMode: ${summary.resolvedConfig.ingestionMode}`,
    `recallMode: ${summary.resolvedConfig.recallMode}`,
    `graphContext: ${summary.resolvedConfig.graphContext}`,
    `maxContextChars: ${summary.resolvedConfig.maxContextChars ?? "(no limit)"}`,
    `requestTimeoutMs: ${summary.resolvedConfig.requestTimeoutMs}`,
    `writeTimeoutMs: ${summary.resolvedConfig.writeTimeoutMs}`,
    `maxMemoryCharsPerChunk: ${summary.resolvedConfig.maxMemoryCharsPerChunk}`,
    `maxMemoryChunksPerFile: ${summary.resolvedConfig.maxMemoryChunksPerFile}`,
    `ignoreMarker: ${summary.resolvedConfig.ignoreMarker}`,
    `trackedFiles: ${summary.stateSummary.trackedFiles}`,
    `trackedSessions: ${summary.stateSummary.trackedSessions}`,
    summary.errors.length ? `errors: ${summary.errors.join(" | ")}` : "errors: none"
  ].join("\n");
}

async function handleStatus(args) {
  const runtime = await getRuntime();
  const summary = formatStatus(runtime.configResult, runtime.state);
  if (args.includes("--json")) {
    emitJson(summary);
    return;
  }
  process.stdout.write(`${formatStatusText(summary)}\n`);
}

function formatLastRecallText(lastRecall) {
  const lines = [
    `sessionId: ${lastRecall.sessionId || "unknown"}`,
    `updatedAt: ${lastRecall.updatedAt || "(unknown)"}`,
    `searchMode: ${lastRecall.searchMode || "(unknown)"}`,
    `skipped: ${Boolean(lastRecall.skipped)}`
  ];

  if (lastRecall.skipped) {
    lines.push(`reason: ${lastRecall.reason || "unknown"}`);
    return lines.join("\n");
  }

  lines.push(`emitted: ${Boolean(lastRecall.emitted)}`);
  lines.push(`memoryCount: ${lastRecall.memoryCount ?? 0}`);
  lines.push(`knowledgeCount: ${lastRecall.knowledgeCount ?? 0}`);
  lines.push(
    `memoryGraphPathCount: ${lastRecall.memoryGraphPathCount ?? 0}`
  );
  lines.push(
    `knowledgeGraphPathCount: ${lastRecall.knowledgeGraphPathCount ?? 0}`
  );
  lines.push(lastRecall.errors?.length ? `errors: ${lastRecall.errors.join(" | ")}` : "errors: none");
  return lines.join("\n");
}

async function handleLastRecall(args) {
  const jsonMode = args.includes("--json");
  const runtime = await getRuntime();
  const lastRecall = runtime.state.lastRecall;

  if (!lastRecall) {
    throw new Error("no auto-recall payload has been recorded yet");
  }

  if (jsonMode) {
    emitJson(lastRecall);
    return;
  }

  process.stdout.write(`${formatLastRecallText(lastRecall)}\n`);
}

async function handleRemember(args) {
  const jsonMode = args.includes("--json");
  const text = args.filter((arg) => arg !== "--json").join(" ").trim();
  if (!text) {
    throw new Error("remember requires text");
  }

  const runtime = await getRuntime();
  if (!runtime.client) {
    throw new Error("HydraDB is not configured");
  }

  const sanitizedText = redactSecrets(text).trim();
  if (!sanitizedText) {
    throw new Error("remember content was empty after redaction");
  }

  const sourceId = `manual-memory:${Date.now()}`;
  const remembered = await runtime.client.addTextMemory(sanitizedText, {
    infer: true,
    isMarkdown: /[#*_`>-]/.test(sanitizedText),
    title: `${HOST.name} manual memory`,
    userName: runtime.configResult.config.userName || undefined,
    customInstructions:
      runtime.configResult.config.memoryCustomInstructions ||
      DEFAULT_MEMORY_CAPTURE_INSTRUCTIONS,
    sourceId
  });
  assertIngestAccepted(remembered, "remember");

  if (jsonMode) {
    emitJson({ sourceId, redacted: wasRedacted(text, sanitizedText) });
    return;
  }

  process.stdout.write(
    wasRedacted(text, sanitizedText)
      ? "Stored memory in HydraDB after redacting sensitive tokens.\n"
      : "Stored memory in HydraDB.\n"
  );
}

async function handleSaveSession(args) {
  const jsonMode = args.includes("--json");
  const runtime = await getRuntime();
  if (!runtime.client) {
    throw new Error("HydraDB is not configured");
  }

  const sessionId = resolveSessionId(args.filter((arg) => arg !== "--json"), runtime.state);
  if (!sessionId) {
    throw new Error("save-session requires a known session id");
  }

  const session = runtime.state.sessions[sessionId];
  const parts = sessionParts(sessionId, session, runtime.configResult.workspaceName);
  if (!parts.length) {
    throw new Error(`no stored turns found for session ${sessionId}`);
  }

  const [error] = await sendParts(runtime, session, parts);
  await writeState(runtime.dataDir, runtime.state);
  if (error) {
    throw error;
  }

  const { id: sourceId, lastTurn: turnCount } = parts.at(-1);
  if (jsonMode) {
    emitJson({ sessionId, turnCount, sourceId });
    return;
  }

  const what = parts.length > 1 ? `${parts.length} upserted memories` : "one upserted memory";
  const which = parts[0].firstTurn > 1 ? `turns ${parts[0].firstTurn}-${turnCount}` : `${turnCount} turns`;
  process.stdout.write(`Stored session ${sessionId} in HydraDB as ${what} with ${which}.\n`);
}

function renderRecallText(result) {
  const lines = [];

  if (result.searchMode === "memory" || result.searchMode === "both") {
    lines.push("Memories:");
    if (result.memory.chunks.length) {
      for (const chunk of result.memory.chunks) {
        lines.push(`- ${chunk.title || "Memory"}: ${chunk.text}`);
      }
    } else {
      lines.push("- none");
    }
  }

  if (result.searchMode === "both") {
    lines.push("");
  }

  if (result.searchMode === "knowledge" || result.searchMode === "both") {
    lines.push("Knowledge:");
    if (result.knowledge.chunks.length) {
      for (const chunk of result.knowledge.chunks) {
        lines.push(`- ${chunk.title || "Knowledge"}: ${chunk.text}`);
      }
    } else {
      lines.push("- none");
    }
  }

  if (result.errors.length) {
    lines.push("");
    lines.push(`errors: ${result.errors.join(" | ")}`);
  }

  return lines.join("\n");
}

async function handleRecall(args, commandName = "recall") {
  const jsonMode = args.includes("--json");
  const rawQuery = args.filter((arg) => arg !== "--json").join(" ").trim();
  const query = redactSecrets(rawQuery).trim();
  if (!query) {
    throw new Error(`${commandName} requires a query`);
  }

  const runtime = await getRuntime();
  if (!runtime.client) {
    throw new Error("HydraDB is not configured");
  }

  const payload = {
    query,
    ...(await performRecall(runtime.client, runtime.configResult.config, query))
  };

  if (jsonMode) {
    emitJson(payload);
    return;
  }

  process.stdout.write(`${renderRecallText(payload)}\n`);
}

async function handleSyncWorkspace(args) {
  const jsonMode = args.includes("--json");
  const force = args.includes("--force");
  const runtime = await getRuntime();

  if (!runtime.client) {
    throw new Error("HydraDB is not configured");
  }

  const summary = await syncWorkspaceLocked(runtime, { force });

  if (jsonMode) {
    emitJson(summary);
    return;
  }

  process.stdout.write(
    [
      `scanned: ${summary.scanned}`,
      `synced: ${summary.synced}`,
      `skipped: ${summary.skipped}`,
      `memory: ${summary.syncedAs.memory}`,
      `knowledge: ${summary.syncedAs.knowledge}`,
      summary.errors.length ? `errors: ${summary.errors.join(" | ")}` : "errors: none"
    ].join("\n") + "\n"
  );
}

async function handleSearch(args) {
  await handleRecall(args, "search");
}

// Canonical write umbrella (CONTRACT §3): `ingest` covers the three prior write
// actions. `--note <text>` stores a memory (was `remember`); `--session [id]`
// upserts the session (was `save-session`); with neither it syncs the workspace
// (was `sync-workspace`/`reindex`). This lets the plugin's own skills call the
// canonical command directly instead of the deprecated names.
async function handleIngest(args) {
  if (args.includes("--session")) {
    await handleSaveSession(args.filter((arg) => arg !== "--session"));
    return;
  }
  const noteIndex = args.indexOf("--note");
  if (noteIndex !== -1) {
    await handleRemember([...args.slice(0, noteIndex), ...args.slice(noteIndex + 1)]);
    return;
  }
  await handleSyncWorkspace(args);
}

// User-facing command names aligned to the shared contract (CONTRACT §3). Every
// prior name keeps working as a deprecated alias that emits exactly one stderr
// warning naming its canonical replacement. The warning goes to stderr so it
// never corrupts the `--json` stdout that marketplace skill files parse.
const DEPRECATED_COMMANDS = {
  search: "query",
  recall: "query",
  status: "doctor",
  remember: "ingest",
  "save-session": "ingest",
  "sync-workspace": "ingest",
  reindex: "ingest"
};

function warnDeprecatedCommand(name) {
  process.stderr.write(
    `[hydradb] "${name}" is deprecated; use "${DEPRECATED_COMMANDS[name]}" instead.\n`
  );
}

async function main() {
  const [, , command, ...args] = process.argv;

  if (command && Object.prototype.hasOwnProperty.call(DEPRECATED_COMMANDS, command)) {
    warnDeprecatedCommand(command);
  }

  switch (command) {
    case "session-start":
      await handleSessionStart();
      return;
    case "session-sync-hook":
      await handleSessionSyncHook();
      return;
    case "user-prompt-submit":
      await handleUserPromptSubmit();
      return;
    case "post-tool-use":
      await handlePostToolUse();
      return;
    case "stop":
      await handleStop();
      return;
    // Canonical user-facing commands.
    case "query":
      await handleRecall(args, "query");
      return;
    case "ingest":
      await handleIngest(args);
      return;
    case "doctor":
      await handleStatus(args);
      return;
    case "last-recall":
      await handleLastRecall(args);
      return;
    case "ingestion":
      await handleIngestion();
      return;
    // Deprecated aliases - still fully functional (warned above).
    case "status":
      await handleStatus(args);
      return;
    case "remember":
      await handleRemember(args);
      return;
    case "save-session":
      await handleSaveSession(args);
      return;
    case "search":
      await handleSearch(args);
      return;
    case "recall":
      await handleRecall(args, "recall");
      return;
    case "sync-workspace":
    case "reindex":
      await handleSyncWorkspace(args);
      return;
    default:
      usage();
      process.exitCode = 1;
  }
}

// Exit once the command is done and its output is written. Waiting for the event loop to empty
// is not enough: the vendored SDK clears its request timer only when fetch resolves, so a refused
// or unresolvable connection left the timer armed and every hook alive for the full request
// timeout.
function exitWhenFlushed() {
  const flushed = [process.stdout, process.stderr].map(
    (stream) => new Promise((resolve) => stream.write("", () => resolve()))
  );
  Promise.all(flushed).then(() => process.exit());
}

main()
  .catch((error) => {
    process.stderr.write(`${redactSecrets(error.message)}\n`);
    process.exitCode = 1;
  })
  .finally(exitWhenFlushed);
