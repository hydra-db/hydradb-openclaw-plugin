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
 * The shared HydraDB engine, started without blocking the gateway: recall is awaited (with a time
 * limit), capture and sync run in the background. One session's recall and capture run in order;
 * other sessions and channels are not held up.
 */
const engine = createEngineRunner()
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
 *
 * Credentials resolve from plugin config or the HYDRADB_* / HYDRA_OPENCLAW_* env.
 */
export default function hydradb(api) {
  const config = (api && (api.config || (typeof api.getConfig === "function" && api.getConfig()))) || {}

  api.on("before_prompt_build", async (event, ctx) => {
    const prompt = event?.prompt ?? ""
    if (!prompt) return undefined
    const sessionId = ctx?.sessionId ?? ctx?.runId ?? "openclaw"
    const recalled = parseContext(
      await engine.run("user-prompt-submit", JSON.stringify({ session_id: sessionId, prompt }), {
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
    const file = params.file_path ?? params.path ?? params.file
    engine.start("post-tool-use", JSON.stringify({ tool_input: { file_path: file } }), { env: engineEnv(config) })
  })

  api.on("agent_end", async (event, ctx) => {
    // Resolve the session id as before_prompt_build does (sessionId then runId)
    // so the save targets the session holding the pending prompt.
    const sessionId = ctx?.sessionId ?? event?.sessionId ?? ctx?.runId ?? event?.runId ?? "openclaw"
    const assistant =
      event?.response ?? event?.message ?? event?.output ?? event?.result ?? lastAssistantMessage(event?.messages)
    engine.start("stop", JSON.stringify({ session_id: sessionId, last_assistant_message: assistant }), {
      lane: turnLane(sessionId),
      env: engineEnv(config),
    })
  })

  api.on("session_start", async () => {
    engine.start("session-sync-hook", "{}", { env: engineEnv(config) })
  })
}
