import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createEngineRunner } from "./scripts/lib/engine-runner.mjs"
import { createIngestion, turnLane } from "./scripts/lib/ingestion.mjs"

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), "scripts", "run-plugin.sh")

function engineEnv(config = {}) {
  const env = { ...process.env }
  // Without them, run-plugin.sh runs the engine of the plugin copy it belongs to.
  delete env.CLAUDE_PLUGIN_ROOT
  delete env.PLUGIN_ROOT
  const set = (key, value) => {
    if (value != null && value !== "" && (env[key] == null || env[key] === "")) env[key] = String(value)
  }
  set("HYDRADB_API_KEY", config.api_key)
  set("HYDRADB_DATABASE", config.database)
  set("HYDRADB_COLLECTION", config.collection)
  set("HYDRADB_BASE_URL", config.base_url)
  return env
}

function createShared() {
  const runners = []
  const engine = createEngineRunner({ runner: () => runners.findLast((file) => existsSync(file)) })
  return { runners, engine, ingestion: createIngestion({ engine }) }
}

/**
 * What every registry in this gateway process shares. OpenClaw can call the default export more
 * than once, and can load this module more than once, so it lives on globalThis.
 * - runners: scripts/run-plugin.sh of each copy of the plugin that was loaded. OpenClaw can load
 *   the plugin from a temporary copy that it removes after the next load, so a run uses the
 *   newest one that still exists.
 * - engine: the HydraDB engine, started without blocking the gateway: recall is awaited (with a
 *   time limit), capture and sync run in the background. One session's recall and capture run in
 *   order; other sessions and channels are not held up.
 * - ingestion: what the plugin saves by itself: whether it does, the turns whose agent_end has
 *   not arrived, and the saves in the background.
 */
const { runners, engine, ingestion } = (globalThis[Symbol.for("hydradb.openclaw")] ??= createShared())
runners.push(RUNNER)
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

/**
 * Whether a run is one OpenClaw started for itself, for example to review a long conversation for
 * skills. It is not a turn of the user, and OpenClaw does not always report its end.
 */
const isInternalRun = (ctx) => /^agent:[^:]+:internal-session-effects:/i.test(ctx?.sessionKey ?? "")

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
 * The recalled text of earlier turns that the model gets again with `prompt`. OpenClaw 2026.12.23
 * keeps what a plugin adds to a prompt in the session's history, beside the user's own text, until a
 * compaction. 2026.6.35 does not, so there it is "".
 *
 * OpenClaw can shorten the history after this hook, before it sends the request: when the request
 * fills 75% to 85% of the context window, and in a session of 150,000 tokens that was idle. So it is
 * "" as well when the history is not far below that, or when the size of the window is not known.
 */
function earlierContext(messages, prompt, contextWindow) {
  if (!Array.isArray(messages)) return ""
  // A retry can have its own prompt as the last message, so only turns with a reply count.
  const lastReply = messages.findLastIndex((m) => m?.role === "assistant")
  const texts = messages.slice(0, lastReply + 1).map((m) => m?.__openclaw?.modelPromptProjection?.text ?? JSON.stringify(m?.content ?? ""))
  const tokens = Math.max(messages[lastReply]?.usage?.totalTokens ?? 0, Buffer.byteLength(texts.join("") + prompt) / BYTES_PER_TOKEN)
  if (!(tokens < Math.min(contextWindow / 2, 140_000))) return ""
  return texts.flatMap((text) => text.match(/<hydradb-context>[\s\S]*?<\/hydradb-context>/g) ?? []).join("\n")
}

// A low estimate, so that the count above is not too small.
const BYTES_PER_TOKEN = 3

/**
 * OpenClaw plugin entry: registers typed hooks over the shared HydraDB engine.
 *
 * - before_prompt_build: recall relevant memory and prepend it to the prompt.
 * - after_tool_call: incremental workspace sync after file-writing tools.
 * - agent_end: capture the completed turn.
 * - session_start: sync workspace docs into HydraDB.
 * - gateway_stop: a gateway that restarts in this process ingests again.
 * - gateway methods hydradb.ingestion.pause, .resume and .awaitCompletion, on a host that has them.
 *   memory.setCapture and memory.awaitIngestion run the same functions, for scripts that call those.
 *
 * Credentials resolve from plugin config or the HYDRADB_* / HYDRA_OPENCLAW_* env.
 */
export default function hydradb(api) {
  const config = (api && (api.config || (typeof api.getConfig === "function" && api.getConfig()))) || {}

  if (typeof api.registerGatewayMethod === "function") {
    const register = (name, handler) =>
      api.registerGatewayMethod(name, (request) => handler(request, { name, config }), { scope: "operator.write" })
    register("hydradb.ingestion.pause", pause)
    register("hydradb.ingestion.resume", resume)
    register("hydradb.ingestion.awaitCompletion", awaitCompletion)
    register("memory.setCapture", setCapture)
    register("memory.awaitIngestion", awaitCompletion)
  }

  api.on("before_prompt_build", async (event, ctx) => {
    const prompt = event?.prompt ?? ""
    if (!prompt || isInternalRun(ctx)) return undefined
    const sessionId = ctx?.sessionId ?? ctx?.runId ?? "openclaw"
    const ingested = ingestion.startTurn({ sessionId, runId: ctx?.runId, prompt })
    const input = {
      session_id: sessionId,
      prompt,
      earlier_context: earlierContext(event?.messages, prompt, ctx?.contextTokenBudget),
      ...(ingested ? {} : { ingestion_paused: true }),
    }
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
    const toolName = String(event?.toolName ?? "")
    if (!/write|edit|create|save|apply/i.test(toolName)) return
    const params = event?.params ?? {}
    ingestion.syncFile(params.file_path ?? params.path ?? params.file, { env: engineEnv(config) })
  })

  api.on("agent_end", async (event, ctx) => {
    if (isInternalRun(ctx)) return
    // Resolve the session id as before_prompt_build does (sessionId then runId)
    // so the save targets the session holding the pending prompt.
    const sessionId = ctx?.sessionId ?? event?.sessionId ?? ctx?.runId ?? event?.runId ?? "openclaw"
    // A failed run has no reply of its own: the last assistant message is the one before it.
    const reply =
      event?.success === false
        ? null
        : event?.response ?? event?.message ?? event?.output ?? event?.result ?? lastAssistantMessage(event?.messages)
    ingestion.endTurn({ sessionId, runId: ctx?.runId ?? event?.runId, reply, env: engineEnv(config) })
  })

  api.on("session_start", async () => {
    ingestion.syncWorkspace({ env: engineEnv(config) })
  })

  api.on("gateway_stop", async (event) => {
    // The host also sends this when it loads the plugin again in a gateway that keeps running.
    if (event?.reason !== "plugin replacement") ingestion.restart()
  })
}

const INVALID_REQUEST = "INVALID_REQUEST"

function pause({ respond }) {
  ingestion.pause()
  respond(true, { ok: true, paused: true })
}

function resume({ respond }) {
  ingestion.resume()
  respond(true, { ok: true, paused: false })
}

function setCapture({ params, respond }) {
  if (typeof params?.enabled !== "boolean") {
    respond(false, undefined, {
      code: INVALID_REQUEST,
      message: 'memory.setCapture expects { "enabled": true } or { "enabled": false }',
    })
    return
  }
  const previous = !ingestion.paused
  if (params.enabled) ingestion.resume()
  else ingestion.pause()
  respond(true, { ok: true, enabled: params.enabled, previous })
}

async function awaitCompletion({ params, respond, client }, { name, config }) {
  const timeoutMs = params?.timeoutMs
  const isObjectOrAbsent = params == null || (typeof params === "object" && !Array.isArray(params))
  if (!isObjectOrAbsent || (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs > 0))) {
    respond(false, undefined, {
      code: INVALID_REQUEST,
      message: `${name} expects {} or { "timeoutMs": <positive integer> }`,
    })
    return
  }
  const { status, message, ...counts } = await ingestion.awaitCompletion({
    timeoutMs,
    env: engineEnv(config),
    // The gateway keeps running a method whose caller disconnected (WebSocket readyState 2 and 3).
    isCallerGone: () => client?.socket?.readyState > 1,
  })
  if (status === "unavailable") {
    respond(false, undefined, { code: "UNAVAILABLE", message })
    return
  }
  const hint = status === "timeout" ? ` Call ${name} again to keep waiting.` : ""
  respond(true, { ok: status === "completed", status, message: message + hint, ...counts })
}
