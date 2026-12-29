import path from "node:path"
import { fileURLToPath } from "node:url"
import { createEngineRunner } from "./scripts/lib/engine-runner.mjs"

const ROOT = path.dirname(fileURLToPath(import.meta.url))

function engineEnv(config = {}) {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: ROOT }
  const set = (key, value) => {
    if (value != null && value !== "" && (env[key] == null || env[key] === "")) env[key] = String(value)
  }
  set("HYDRADB_API_KEY", config.api_key)
  set("HYDRADB_DATABASE", config.database)
  set("HYDRADB_COLLECTION", config.collection)
  set("HYDRADB_BASE_URL", config.base_url)
  return env
}

/**
 * What every registry in this gateway process shares. OpenClaw can call the default export more
 * than once, and can load this module more than once, so it lives on globalThis.
 * - engine: the HydraDB engine, started without blocking the gateway: recall is awaited (with a
 *   time limit), capture and sync run in the background. One session's recall and capture run in
 *   order; other sessions and channels are not held up.
 * - capture: the memory.setCapture switch. A gateway restart turns it on again.
 * - turns: per session (or run), the turn whose agent_end has not arrived, and whether its prompt
 *   was built with capture on. OpenClaw runs agent_end after the reply, so the switch is read when
 *   the prompt is built.
 * - sessions: sessions with a captured turn, whose failed saves memory.awaitIngestion retries.
 */
const shared = (globalThis[Symbol.for("hydradb.openclaw")] ??= {
  engine: createEngineRunner(),
  capture: true,
  turns: new Map(),
  sessions: new Set(),
})
const { engine } = shared
const turnLane = (sessionId) => `turn:${sessionId}`
/** A prompt whose recall time ran out is still recorded for its turn's capture, without recall. */
const SKIP_RECALL = { HYDRADB_AUTO_RECALL: "false" }

function parseContext(out) {
  for (const line of String(out).trim().split("\n")) {
    try {
      const parsed = JSON.parse(line)
      const ctx = parsed?.hookSpecificOutput?.additionalContext ?? parsed?.additional_context
      if (ctx) return ctx
    } catch {
      continue
    }
  }
  return ""
}

/** Find the last assistant-authored message object in a message list. */
function lastAssistantMessage(messages = []) {
  if (!Array.isArray(messages)) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if ((m?.role ?? m?.source?.kind) === "assistant") return m
  }
  return null
}

/**
 * OpenClaw plugin entry: registers typed hooks over the shared HydraDB engine.
 *
 * - before_prompt_build: recall relevant memory and prepend it to the prompt.
 * - after_tool_call: incremental workspace sync after file-writing tools.
 * - agent_end: capture the completed turn.
 * - session_start: sync workspace docs into HydraDB.
 * - gateway methods memory.setCapture and memory.awaitIngestion, on a host that has them.
 *
 * Credentials resolve from plugin config or the HYDRADB_* / HYDRA_OPENCLAW_* env.
 */
export default function hydradb(api) {
  const config = (api && (api.config || (typeof api.getConfig === "function" && api.getConfig()))) || {}

  if (typeof api.registerGatewayMethod === "function") {
    api.registerGatewayMethod("memory.setCapture", setCapture, { scope: "operator.write" })
    api.registerGatewayMethod("memory.awaitIngestion", (request) => awaitIngestion(request, config), {
      scope: "operator.write",
    })
  }

  api.on("before_prompt_build", async (event, ctx) => {
    const prompt = event?.prompt ?? ""
    if (!prompt) return undefined
    const sessionId = ctx?.sessionId ?? ctx?.runId ?? "openclaw"
    const captured = shared.capture
    shared.turns.set(sessionId, { captured, startedAt: Date.now() })
    if (captured) shared.sessions.add(sessionId)
    const input = { session_id: sessionId, prompt, ...(captured ? {} : { capture: false }) }
    const recalled = parseContext(
      await engine.run("user-prompt-submit", JSON.stringify(input), {
        lane: turnLane(sessionId),
        env: engineEnv(config),
        late: SKIP_RECALL,
      })
    )
    return recalled ? { prependContext: recalled } : undefined
  })

  api.on("after_tool_call", async (event) => {
    if (!shared.capture) return
    const toolName = String(event?.toolName ?? "")
    if (!/write|edit|create|save|apply/i.test(toolName)) return
    const params = event?.params ?? {}
    const file = params.file_path ?? params.path ?? params.file
    engine.start("post-tool-use", JSON.stringify({ tool_input: { file_path: file } }), { env: engineEnv(config) })
  })

  api.on("agent_end", async (event, ctx) => {
    // Resolve the session id as before_prompt_build does (sessionId then runId)
    // so the save targets the session holding the pending prompt.
    const sessionId = ctx?.sessionId ?? event?.sessionId ?? ctx?.runId ?? event?.runId ?? "openclaw"
    const turn = shared.turns.get(sessionId)
    shared.turns.delete(sessionId)
    if (turn && !turn.captured) return
    const assistant =
      event?.response ?? event?.message ?? event?.output ?? event?.result ?? lastAssistantMessage(event?.messages)
    engine.start("stop", JSON.stringify({ session_id: sessionId, last_assistant_message: assistant }), {
      lane: turnLane(sessionId),
      env: engineEnv(config),
    })
  })

  api.on("session_start", async () => {
    if (!shared.capture) return
    engine.start("session-sync-hook", "{}", { env: engineEnv(config) })
  })
}

const INVALID_REQUEST = "INVALID_REQUEST"
const isObject = (value) => value != null && typeof value === "object" && !Array.isArray(value)

function setCapture({ params, respond }) {
  if (!isObject(params) || typeof params.enabled !== "boolean" || Object.keys(params).length !== 1) {
    respond(false, undefined, {
      code: INVALID_REQUEST,
      message: 'memory.setCapture expects { "enabled": true } or { "enabled": false }',
    })
    return
  }
  const previous = shared.capture
  shared.capture = params.enabled
  respond(true, { ok: true, enabled: shared.capture, previous })
}

const DEFAULT_AWAIT_TIMEOUT_MS = 600000
// Test-only overrides, so the suites need not wait the real intervals.
const POLL_MS = Number(process.env.HYDRADB_AWAIT_POLL_MS) || 1000
const TURN_GRACE_MS = Number(process.env.HYDRADB_AWAIT_TURN_GRACE_MS) || 10000
// Time the engine needs to start and to finish the status read it is in when its deadline passes.
const ENGINE_MARGIN_MS = 20000
const NO_AGENT_END =
  "The reply's agent_end hook never ran, so this turn was not saved. Set plugins.entries.hydradb.hooks.allowConversationAccess: true in the OpenClaw config."

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/** Wait for `promise`, at most `ms`. */
async function within(promise, ms) {
  let timer
  await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))])
  clearTimeout(timer)
}

/** Wait until the captured turns open now have ended, or `until`; return the ones that did not. */
async function waitForOpenTurns(until) {
  const open = [...shared.turns].filter(([, turn]) => turn.captured)
  while (Date.now() < until && open.some(([key, turn]) => shared.turns.get(key) === turn)) await delay(50)
  const missing = open.filter(([key, turn]) => shared.turns.get(key) === turn)
  for (const [key] of missing) shared.turns.delete(key)
  return missing.map(([key]) => ({ id: key, code: "AGENT_END_MISSING", message: NO_AGENT_END }))
}

async function awaitIngestion({ params, respond }, config) {
  const timeoutMs = isObject(params) && params.timeoutMs !== undefined ? params.timeoutMs : DEFAULT_AWAIT_TIMEOUT_MS
  if ((params != null && !isObject(params)) || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    respond(false, undefined, {
      code: INVALID_REQUEST,
      message: "memory.awaitIngestion expects {} or { \"timeoutMs\": <positive integer> }",
    })
    return
  }
  const started = Date.now()
  // Timers take at most 2^31-1 ms; a day is the longest wait.
  const deadline = started + Math.min(timeoutMs, 86400000)
  const missing = await waitForOpenTurns(Math.min(deadline, started + TURN_GRACE_MS))
  await within(engine.settled(), deadline - Date.now())

  const remaining = Math.max(0, deadline - Date.now())
  const input = { session_ids: [...shared.sessions], timeout_ms: remaining, poll_ms: POLL_MS }
  const out = await engine.run("await-ingestion", JSON.stringify(input), {
    env: engineEnv(config),
    timeoutMs: remaining + ENGINE_MARGIN_MS,
  })
  let result
  try {
    result = JSON.parse(String(out).trim().split("\n").pop())
  } catch {
    result = { pending: 1, completed: 0, failed: 0, errors: [], stalled: true }
  }
  if (result.error) {
    respond(false, undefined, { code: "UNAVAILABLE", message: result.message })
    return
  }
  const errors = [...missing, ...result.errors]
  const status = result.pending > 0 ? "timeout" : errors.length ? "failed" : "completed"
  const message = {
    completed: "Ingestion successful",
    failed: `${errors.length} item(s) failed or could not be saved; the first: ${errors[0]?.id}: ${errors[0]?.message}`,
    timeout: result.stalled
      ? "The ingestion check did not finish in time. Call memory.awaitIngestion again to keep waiting."
      : `${result.pending} item(s) are still being processed. Call memory.awaitIngestion again to keep waiting.`,
  }[status]
  respond(true, {
    ok: status === "completed",
    status,
    message,
    pending: result.pending,
    completed: result.completed,
    failed: missing.length + result.failed,
    errors,
    waitedMs: Date.now() - started,
  })
}
