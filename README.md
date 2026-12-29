# HydraDB OpenClaw plugin

The HydraDB plugin gives [OpenClaw](https://docs.openclaw.ai/plugins/manifest) persistent memory
that lasts across sessions. It stores memory in [HydraDB](https://hydradb.com).

The plugin does three things:

- It recalls relevant memory before each prompt and adds it to the prompt.
- It saves each completed conversation turn as memory.
- It syncs the Markdown documents in your workspace into HydraDB.

The plugin also adds two OpenClaw gateway methods, so that a script can control the memory:

- `memory.awaitIngestion` waits until HydraDB has finished processing everything the plugin saved.
- `memory.setCapture` turns saving off and on.

## How it works

The plugin registers these OpenClaw hooks:

- `before_prompt_build` searches HydraDB and adds the results to the start of the prompt.
- `agent_end` saves the completed turn, which is the user prompt and the assistant reply.
- `session_start` syncs the workspace documents into HydraDB.
- `after_tool_call` syncs a file again after a tool whose name contains `write`, `edit`, `create`,
  `save`, or `apply`.
- `gateway_stop` turns capture on again for a gateway that restarts in the same process.

Recall runs before the model answers. Saving and sync run in the background, so they do not delay
a reply.

The plugin needs the OpenClaw setting
`plugins.entries.hydradb.hooks.allowConversationAccess: true`. Without it, OpenClaw does not load
the plugin when the gateway starts, so nothing is recalled, saved, or synced. The
[Install](#install) section shows how to set it.

The workspace is the folder in which the gateway was started. The sync uploads the Markdown
documents of that folder, so start the gateway in your project and not in your home folder.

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

### Allow conversation access

This setting is required. The plugin reads your prompts and the replies, and OpenClaw loads such a
plugin at gateway start only when you allow it.

```bash
openclaw config set plugins.entries.hydradb.hooks.allowConversationAccess true --strict-json
```

Without this setting, OpenClaw does not load the plugin when the gateway starts. Nothing is
recalled or saved, and `memory.setCapture` and `memory.awaitIngestion` answer `unknown method`.
OpenClaw logs no warning, and `openclaw plugins list` still shows the plugin as enabled.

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
- `HYDRADB_MAX_CONTEXT_CHARS` limits the length of the recalled text, in characters. There is no
  limit by default.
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

After you allow conversation access and restart the gateway, every agent turn uses the plugin.
Recall runs before each prompt. Capture saves each turn after the reply. A turn whose agent run
failed is not saved.

### Skills

The plugin ships these skills for manual work:

- `query` searches HydraDB.
- `ingest` syncs the workspace documents now, instead of waiting for the next automatic sync.
- `doctor` shows the plugin configuration, settings, and sync state. Use it when recall or sync
  does not work.
- `setup` helps you create or fix the plugin configuration.
- `last-recall` shows what the last recall added to the prompt.

### Control capture and wait for ingestion

A script can control the plugin through the gateway. Call
`memory.setCapture` to stop saving while you ask questions that must not become memory. Call
`memory.awaitIngestion` to wait until HydraDB has processed what the plugin saved, so that your
next question can find it.

```bash
openclaw gateway call memory.setCapture --params '{"enabled": false}' --json
openclaw gateway call memory.awaitIngestion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

The [Gateway methods](#gateway-methods) section describes both methods in full.

## Gateway methods

The plugin adds two gateway methods. Call them with `openclaw gateway call` or any gateway client
that has the `operator.write` scope.

Each method runs a function of the plugin's `hydradb.ingestion` layer, which is in
`scripts/lib/ingestion.mjs`:

- `memory.setCapture` with `{"enabled": false}` runs `hydradb.ingestion.pause()`.
- `memory.setCapture` with `{"enabled": true}` runs `hydradb.ingestion.resume()`.
- `memory.awaitIngestion` runs `hydradb.ingestion.awaitCompletion()`.

A script that already calls the two `memory.*` methods needs no change. The `hydradb.ingestion`
functions are internal. They are not gateway methods, so the gateway answers `unknown method` if a
script calls them by name.

If the gateway answers `unknown method: memory.setCapture`, it did not load the plugin, or it
loaded an older version without these methods. First check that
`plugins.entries.hydradb.hooks.allowConversationAccess` is `true`, as described in
[Install](#install). Then run `openclaw plugins update hydradb` and restart the gateway.

`openclaw gateway call` asks the gateway for more scopes than `openclaw agent` does. On some
OpenClaw versions, for example 2026.6.35, the call then stops with
`pairing required: device is asking for more scopes than currently approved` on a machine where
`openclaw agent` ran first. To avoid this, run `openclaw gateway call` once before the first
`openclaw agent`. If you already see the error, run `openclaw dashboard` and approve the pending
device on the Nodes page. `openclaw devices approve` does not help here, because that command
replaces the pending request with a new one.

The capture setting belongs to one gateway process. Send the agent turns through that same
gateway. A turn that `openclaw agent --local` runs in its own process does not see the setting, so
it is saved also when capture is off, and `memory.awaitIngestion` does not wait for its reply.

Some OpenClaw versions, for example 2026.6.35, also run a turn in the `openclaw agent` process
when the gateway cannot be reached. A question can then be saved although capture is off. To notice
this, call `openclaw agent` with `--json` and check the reply. For such a turn, `meta.transport` is
`embedded` and `meta.fallbackFrom` is `gateway`.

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

1. It waits for turns that started with capture on and have not ended yet. A turn that has still
   not ended when the time limit passes is pending. The method stops waiting for a turn, and does
   not count it, in three cases: about 10 seconds after an attempt that ended without an answer,
   unless OpenClaw tries the turn again; about 10 seconds after the next turn of the same session
   started; and one hour after the turn started. A turn that ends later is still saved.
2. It waits for the saves and workspace syncs that run in the background.
3. It sends saves that failed again. After a network error, or a 429 or 5xx answer from HydraDB, it
   tries until the time limit passes. Any other 4xx answer is final. A workspace sync that failed
   runs again too, and is a failure when it still cannot be completed. It then sends the current
   files, also when capture is off.
4. It checks the processing status of each saved item in HydraDB every second. An item is done
   only when its status is `completed`.

One workspace sync sends at most 25 changed files. The next sync sends the others, and the method
does not wait for those. `HYDRADB_MAX_FILES_PER_SYNC` changes the limit.

A call covers what the plugin was asked to save before the call. Turns that other sessions start
later do not make it longer. The reply comes at most about 2 seconds after the time limit.

When the params are valid and HydraDB can be used, the call itself always succeeds. Read `status`
to learn the result:

- `completed` means everything is processed. `ok` is `true`, `pending` is `0`, and `message` is
  `"Ingestion successful"`. A call with nothing to wait for also returns `completed`.
- `failed` means nothing is pending, but at least one item failed or could not be saved. `errors`
  lists each one as `{ "id", "code", "message" }`.
- `timeout` means the time limit passed first. `pending` counts everything that is not known to be
  finished: items in processing, saves that did not work yet, and turns that have not ended. The
  next call waits for them again. Saves and items in processing are kept for 24 hours, also across
  a gateway restart.

A call returns an error with code `UNAVAILABLE` when HydraDB cannot be used:

- The plugin has no API key or database.
- HydraDB answers a save or a status check with 401 or 403.
- HydraDB answers a status check with another 4xx, for example because the database does not exist.
- The plugin's own process stopped without an answer.

A finished or failed item is reported once and is not in the next reply. If the caller disconnects
before the reply, the next call reports it. You can run several calls at the same time. Each of
them reports every item that it covers.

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
  "completed": 1,
  "failed": 0,
  "errors": [],
  "waitedMs": 41870
}
```

### Save a conversation, then ask questions about it

This example saves a short conversation, waits until it is ready, and then asks a question that is
not saved.

#### Step 1: Turn saving on

Saving is on when the gateway starts. Run this command anyway, because saving may still be off from
an earlier run. The call runs `hydradb.ingestion.resume()`.

```bash
openclaw gateway call memory.setCapture --params '{"enabled": true}' --json
```

#### Step 2: Send the messages you want to save

Send each message to OpenClaw, in order. Use the same session id for the whole conversation. The
plugin saves each message together with the reply.

```bash
openclaw agent --session-id conversation-1 --message "My team ships the billing service on Thursdays."
openclaw agent --session-id conversation-1 --message "We moved the billing database to Postgres 16 last month."
```

The plugin keeps the latest 50 turns of each session. A turn is one message and its reply. If a
conversation is longer, start a new session id after every 50 turns, for example `conversation-1b`.
Recall searches all sessions in the database.

#### Step 3: Wait until the conversation is ready

This call runs `hydradb.ingestion.awaitCompletion()`.

```bash
openclaw gateway call memory.awaitIngestion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

Go to the next step when `status` is `completed`. If `status` is `timeout`, HydraDB is still
working. Run the same command again to keep waiting.

#### Step 4: Turn saving off

This call runs `hydradb.ingestion.pause()`. From here on, the plugin does not save your messages.

```bash
openclaw gateway call memory.setCapture --params '{"enabled": false}' --json
```

#### Step 5: Ask your questions

Use a new session id for each question. OpenClaw then cannot see the earlier messages, so the
answer comes from the memory.

```bash
openclaw agent --session-id question-1 --message "Which day does my team ship the billing service?"
```

To save another conversation, start again with step 1.

All conversations in one HydraDB database share one memory. Use a separate database for each
conversation if they must not mix.

## Compatibility

The plugin was tested against OpenClaw 2026.6.35 and 2026.12.23. On both versions it installs and
loads, recalled HydraDB context reaches the model, completed turns are saved, and the two gateway
methods answer. On 2026.6.35, a live `openclaw agent` turn with the Claude provider also answered
from recalled HydraDB context. The plugin needs the `allowConversationAccess` setting described in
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
