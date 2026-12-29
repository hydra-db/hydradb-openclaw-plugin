# HydraDB OpenClaw plugin

The HydraDB plugin gives [OpenClaw](https://docs.openclaw.ai/plugins/manifest) persistent memory
that lasts across sessions. It stores memory in [HydraDB](https://hydradb.com).

The plugin does three things:

- It recalls relevant memory before each prompt and adds it to the prompt.
- It saves each completed conversation turn as memory.
- It syncs the Markdown documents in your workspace into HydraDB.

The plugin also adds two OpenClaw gateway methods. `memory.setCapture` turns saving on and off at
runtime. `memory.awaitIngestion` waits until HydraDB has finished processing
everything the plugin saved. Together they let a script load a conversation into memory, wait for
it, and then ask questions without saving the questions. Evaluation and benchmark harnesses use
this sequence.

## How it works

The plugin registers four OpenClaw hooks:

- `before_prompt_build` searches HydraDB and adds the results to the start of the prompt.
- `agent_end` saves the completed turn, which is the user prompt and the assistant reply.
- `session_start` syncs the workspace documents into HydraDB.
- `after_tool_call` syncs a file again after a tool whose name contains `write`, `edit`, `create`,
  `save`, or `apply`.

Recall runs before the model answers. Saving and sync run in the background, so they do not delay
a reply.

OpenClaw gives the `agent_end` hook the conversation messages only when you allow it. Without
`plugins.entries.hydradb.hooks.allowConversationAccess: true`, the plugin saves no turns. Recall
and workspace sync work without it. The [Install](#install) section shows how to set it.

HydraDB processes saved memory after it accepts it. A saved turn can take some time to become
searchable, and longer to be fully processed. The `memory.awaitIngestion` method waits for that
processing to finish.

Capture is on when the gateway starts. When you turn capture off with `memory.setCapture`, the
plugin stops everything it saves by itself: turn capture, the workspace sync at session start,
and the file sync after tool calls. Recall keeps working. A skill that you run yourself, such as
`ingest`, still saves.

## Prerequisites

- Node.js 18 or later.
- OpenClaw 2026.6.0 or later. Check with `openclaw --version`.
- A HydraDB API key and database. If you have no account, run
  `npx -y @hydradb/setup@latest init -y --agent openclaw --claimable` in your project. It creates a
  claimable database and a key, which you can claim later to keep. You can also sign up at
  [hydradb.com](https://hydradb.com).

## Install

### Install the plugin

```bash
openclaw plugins install npm:@hydradb/openclaw
```

Keep the `npm:` prefix. Recent OpenClaw versions look up a name with no prefix only on ClawHub,
and this plugin is not on ClawHub.

OpenClaw asks you to confirm the npm source. Newer versions also ask you to confirm the plugin
capabilities. In a script or CI job with no terminal, add `--force`. Also add
`--accept-capabilities` when `openclaw plugins install --help` lists it. OpenClaw 2026.12.1 lists
it, and OpenClaw 2026.6.35 rejects it.

### Set your credentials

Put your credentials in `~/.openclaw/.env`. The gateway reads this file when it starts, however
it is started.

```bash
cat >> ~/.openclaw/.env <<'EOF'
HYDRADB_API_KEY=your-api-key
HYDRADB_DATABASE=your-database
EOF
```

The plugin does not read credentials from the OpenClaw plugin config block
(`plugins.entries.hydradb.config`). Use the environment.

### Allow turn capture

Turn capture needs conversation access. Without this setting, the plugin saves no turns.

```bash
openclaw config set plugins.entries.hydradb.hooks.allowConversationAccess true --strict-json
```

The command writes this block to `~/.openclaw/openclaw.json`. You can also add it by hand.

```json
{
  "plugins": {
    "entries": {
      "hydradb": {
        "hooks": {
          "allowConversationAccess": true
        }
      }
    }
  }
}
```

### Restart the gateway

```bash
openclaw gateway restart
```

### Install from a local checkout

```bash
git clone https://github.com/hydra-db/hydradb-openclaw-plugin.git
openclaw plugins install ./hydradb-openclaw-plugin
```

### Upgrade from `@hydradb/openclaw` 0.0.1

Version 0.0.1 came from the retired
[openclaw-hydradb](https://github.com/hydra-db/openclaw-hydradb) repository. It installed with the
plugin id `openclaw`, which OpenClaw now reserves. After an OpenClaw upgrade, every
`openclaw plugins` and `openclaw config` command stops with
"plugin manifest id "openclaw" is reserved by OpenClaw core". `openclaw doctor --fix` does not
repair it. Do these steps once:

1. In `~/.openclaw/openclaw.json`, remove `plugins.entries.openclaw`. Also remove
   `plugins.slots.memory` if it is `"openclaw"`, and the `memory-core` and `memory-lancedb`
   entries that 0.0.1 disabled.
2. Delete the old plugin files with `rm -rf ~/.openclaw/extensions/openclaw`.
3. Run `openclaw config validate`, then install as described above.
4. Put your credentials in `~/.openclaw/.env` as described above. The plugin does not read the
   0.0.1 config keys `apiKey` and `tenantId`.

## Configuration

### Environment variables

Set these in `~/.openclaw/.env` or in the gateway's own environment. Restart the gateway after a
change.

- `HYDRADB_API_KEY` is your HydraDB API key. Required.
- `HYDRADB_DATABASE` is the database to read and write. Required.
- `HYDRADB_COLLECTION` is a collection inside the database. Optional.
- `HYDRADB_BASE_URL` is the API base URL. The default is `https://api.hydradb.com`.
- `HYDRADB_SEARCH_MODE` is what recall searches: `memory`, `knowledge`, or `both`. The default is
  `memory`.
- `HYDRADB_CAPTURE_MODE` is how turns are saved. `session-upsert` keeps one memory per session,
  with its last 50 turns, and updates it after each turn. `turn` saves one memory per turn. `both`
  does both, and `off` saves no turns. The default is `session-upsert`.
- `HYDRADB_INGESTION_MODE` is how workspace files are synced: `memory`, `knowledge`, or `auto`.
  The default is `memory`.
- `HYDRADB_AUTO_RECALL` turns recall before each prompt on or off. The default is `true`.
- `HYDRADB_AUTO_INGEST` turns workspace file sync on or off. The default is `true`.
- `HYDRADB_PLUGIN_CONFIG` is the path to a JSON configuration file. Use an absolute path.

The OpenClaw-prefixed names `HYDRA_OPENCLAW_API_KEY` and `HYDRA_OPENCLAW_TENANT_ID` also work.
They are older names for `HYDRADB_API_KEY` and `HYDRADB_DATABASE`. The `HYDRADB_*` name wins when
both are set.

### Search mode

The default search mode is `memory`. Workspace files sync as memory by default too, so recall
finds both your conversations and your synced documents. If you set
`HYDRADB_INGESTION_MODE=knowledge` or `auto`, also set `HYDRADB_SEARCH_MODE=both` so that recall
searches the synced knowledge.

### Configuration file

For settings beyond the environment variables, write a JSON file and point
`HYDRADB_PLUGIN_CONFIG` at it. [`config.example.json`](config.example.json) lists every key with
an example value. Environment variables override the file. The keys, environment overrides, and
modes are the same as in the other HydraDB plugins, and [`CONTRACT.md`](CONTRACT.md) defines them.

## Usage

### Automatic recall and capture

After you install and restart the gateway, every agent turn uses the plugin. Recall runs before
each prompt. Capture saves each turn after the reply, when conversation access is allowed.

### Skills

The plugin ships these skills for manual work:

- `query` searches HydraDB.
- `ingest` syncs the workspace documents now, instead of waiting for the next automatic sync.
- `doctor` shows the plugin configuration, settings, and sync state. Use it when recall or sync
  does not work.
- `setup` helps you create or fix the plugin configuration.
- `last-recall` shows what the last recall added to the prompt.

The canonical slash commands are `/hydradb-query`, `/hydradb-ingest`, `/hydradb-list`,
`/hydradb-inspect`, and `/hydradb-delete`.

### Control capture and wait for ingestion

A script can control the plugin through the gateway. Call
`memory.setCapture` to stop saving while you ask questions that must not become memory. Call
`memory.awaitIngestion` to wait until HydraDB has processed what the plugin saved, so that a
question asked right after a replay can find it.

```bash
openclaw gateway call memory.setCapture --params '{"enabled": false}' --json
openclaw gateway call memory.awaitIngestion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

The [Gateway methods](#gateway-methods) section describes both methods in full.

## Gateway methods

The plugin adds two gateway methods. Call them with `openclaw gateway call` or any gateway client
that has the `operator.write` scope.

If the gateway answers `unknown method: memory.setCapture`, the installed plugin is an older
version without these methods. Run `openclaw plugins update hydradb` and restart the gateway.

The setting belongs to one gateway process. Send the agent turns through that same gateway. A turn
that `openclaw agent --local` runs in its own process does not see the setting, and
`memory.awaitIngestion` does not wait for its reply.

### `memory.setCapture`

`memory.setCapture` turns capture on or off for the running gateway.

- Params: `{ "enabled": boolean }`. The method ignores unknown keys. If `enabled` is missing or is
  not a boolean, the method returns `INVALID_REQUEST` with a message that shows the expected shape.
- Reply: `{ "ok": true, "enabled": <new value>, "previous": <old value> }`.

Capture is on by default. A gateway restart turns it on again. Calling the method twice with the
same value is safe.

The plugin decides whether to save a turn by the setting at the moment it built that turn's
prompt. A turn that started while capture was on is saved, even if you turn capture off before
its reply finishes. A turn that started while capture was off is never saved, not by a retry and
not by a later session update.

```bash
openclaw gateway call memory.setCapture --params '{"enabled": false}' --json
```

```json
{ "ok": true, "enabled": false, "previous": true }
```

### `memory.awaitIngestion`

`memory.awaitIngestion` waits until everything the plugin saved is fully processed by HydraDB, or
until the time limit passes.

- Params: `{ "timeoutMs": <positive integer> }`. `timeoutMs` is optional. The default is `600000`,
  which is 10 minutes. The method ignores unknown keys. A `timeoutMs` that is not a positive
  integer returns `INVALID_REQUEST`.
- Reply: `{ "ok", "status", "message", "pending", "completed", "failed", "errors", "waitedMs" }`.

The method does these steps within one time limit:

1. It waits for turns that started with capture on and whose reply has not reached the plugin yet.
   If a reply does not arrive within about 10 seconds, the method counts that turn as failed. The
   usual cause is a missing `plugins.entries.hydradb.hooks.allowConversationAccess: true`.
2. It waits for the background saves that started before the call.
3. It retries conversation saves that failed earlier and are still queued, for the sessions that
   had a turn in this gateway process. A workspace file that failed to sync is not retried here
   and is not counted. The next workspace sync sends it again.
4. It checks the processing status of each saved item in HydraDB every second. An item is done
   only when its status is `completed`.

When the params are valid, the plugin is configured, and HydraDB accepts the key, the call itself
always succeeds. Read `status` to learn the result:

- `completed` means everything is processed. `ok` is `true`, `pending` is `0`, and `message` is
  `"Ingestion successful"`. A call with nothing to wait for also returns `completed`.
- `failed` means nothing is pending, but at least one item failed or could not be saved. `errors`
  lists each one as `{ "id", "code", "message" }`.
- `timeout` means the time limit passed first. `pending` counts the items left. The next call
  waits for them again, also after a gateway restart.

A call returns an error with code `UNAVAILABLE` when the plugin has no API key or database, or
when HydraDB answers the status check with 401 or 403. If HydraDB already rejected the key when
the plugin saved a turn, the reply has the status `failed`, and `errors` contains the HydraDB
error.

An item that HydraDB finished, successfully or with an error, is reported once and is not in the
next reply. A conversation save that failed stays queued. The next call retries it, and reports it
again if it still fails. You can run several calls at the same time. Each finished item is then
counted in only one of the replies.

`openclaw gateway call` stops waiting after 10 seconds by default. Set `--timeout` longer than
`timeoutMs`, or the command stops before the method replies.

```bash
openclaw gateway call memory.awaitIngestion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

```json
{
  "ok": true,
  "status": "completed",
  "message": "Ingestion successful",
  "pending": 0,
  "completed": 12,
  "failed": 0,
  "errors": [],
  "waitedMs": 41870
}
```

### Replay a conversation and then ask questions

This sequence loads a conversation into memory and then asks questions about it without saving
the questions. Turn conversation access on before you start.

1. Replay the conversation through the gateway. Capture is on, so the plugin saves each turn.
2. Call `memory.awaitIngestion` and check that `status` is `completed`. If it is `timeout`, call
   it again.
3. Call `memory.setCapture` with `enabled` set to `false`.
4. Ask the questions. Recall still works, so the answers can use the replayed conversation.
5. Call `memory.setCapture` with `enabled` set to `true` before the next conversation.

```bash
# 1. Replay the conversation. Send each turn of the conversation in order.
openclaw agent --session-id replay-1 --message "My team ships the billing service on Thursdays."
openclaw agent --session-id replay-1 --message "We moved the billing database to Postgres 16 last month."

# 2. Wait until HydraDB has processed the replayed turns.
openclaw gateway call memory.awaitIngestion --params '{"timeoutMs": 600000}' --timeout 630000 --json

# 3. Stop saving.
openclaw gateway call memory.setCapture --params '{"enabled": false}' --json

# 4. Ask the questions.
openclaw agent --session-id question-1 --message "Which day does my team ship the billing service?"

# 5. Save again before the next conversation.
openclaw gateway call memory.setCapture --params '{"enabled": true}' --json
```

## Compatibility

The plugin was tested against OpenClaw 2026.6.35. It installs and loads, the
`before_prompt_build`, `after_tool_call`, and `session_start` hooks register, and a live
`openclaw agent` turn with the Claude provider answered from recalled HydraDB context. Turn
capture through `agent_end` needs the `allowConversationAccess` setting described in
[Install](#install).

## HydraDB API

The plugin calls the HydraDB v2 API. For the API reference, see
[docs.hydradb.com/api-reference/v2](https://docs.hydradb.com/api-reference/v2).

## License

[Apache 2.0](LICENSE). Copyright (c) 2026 HydraDB.

## Development

This section is for contributors to the plugin.

- `openclaw.plugin.json` is the OpenClaw manifest: the plugin id, the config schema, UI hints, and
  the skill directories.
- `index.js` is the runtime module. `package.json` declares it in `openclaw.extensions`. OpenClaw
  calls its default export with the plugin `api`, and it registers the hooks and the gateway
  methods over the shared engine.
- `scripts/plugin.mjs` is the shared engine, the same one the HydraDB Claude Code, Codex, and Grok
  plugins use. Everything under `scripts/`, the config, the API docs, and the conformance vectors
  are shared with those plugins as they are.
- `skills/` holds the shared HydraDB skills.
- The plugin reads the canonical `HYDRADB_*` environment names and the `HYDRA_OPENCLAW_*` prefix,
  as `CONTRACT.md` defines.

Run the query and metadata regression tests with Node.js:

```bash
node --test tests/openapi-query.test.mjs
```
