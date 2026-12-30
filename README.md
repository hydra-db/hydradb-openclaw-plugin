# HydraDB OpenClaw plugin

The HydraDB plugin gives [OpenClaw](https://docs.openclaw.ai/plugins/manifest) persistent memory
that lasts across sessions. It stores memory in [HydraDB](https://hydradb.com).

The plugin does three things:

- It recalls relevant memory before each prompt and adds it to the prompt.
- It saves each completed conversation turn as memory.
- It syncs the Markdown documents in your workspace into HydraDB.

The plugin also has three functions that control what is saved:

- `hydradb.ingestion.pause` stops saving. Use it instead of `memory.setCapture({ enabled: false })`.
- `hydradb.ingestion.resume` starts saving again. Use it instead of
  `memory.setCapture({ enabled: true })`.
- `hydradb.ingestion.awaitCompletion` waits until HydraDB has finished processing everything the
  plugin saved. Use it instead of `memory.awaitIngestion()`.

Each function is an OpenClaw gateway method. [HydraDB functions](#hydradb-functions) describes them
in full, and
[Save a conversation, then ask questions about it](#save-a-conversation-then-ask-questions-about-it)
shows all three in use. Read [Limits](#limits) before you save a large amount of data.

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
searchable, and longer to be fully processed. `hydradb.ingestion.awaitCompletion` waits for that
processing to finish.

Saving is on when the gateway starts. `hydradb.ingestion.pause` stops everything the plugin
saves by itself: the turns, the workspace sync at session start, and the file sync after tool
calls. Recall keeps working. A skill that you run yourself, such as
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
recalled or saved, and the three functions answer `unknown method`. OpenClaw logs no warning,
and `openclaw plugins list` still shows the plugin as enabled.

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

### Check that the plugin is loaded

```bash
openclaw gateway call hydradb.ingestion.resume --json
```

The reply is `{ "ok": true, "paused": false }`. If the gateway answers `unknown method`, see
[Troubleshooting](#troubleshooting).

### Update the plugin

Use version 0.2.3 or later. On OpenClaw 2026.12, earlier versions can return `timeout` from
`hydradb.ingestion.awaitCompletion` although everything is processed, and they add the same memory
to a conversation again on every turn.

```bash
openclaw plugins update hydradb
openclaw gateway restart
```

If OpenClaw asks for `--accept-capabilities`, run the update again with that option. The restart
turns saving on again, so call `hydradb.ingestion.pause` again if saving was paused.

An update does not change what is already saved. Version 0.2.1 and earlier could lose turns from
search when the turns of a conversation came quickly one after another. Save such a conversation
again, in a new database so that it is not stored twice.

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
- `HYDRADB_CAPTURE_MODE` is how turns are saved. `session-upsert` saves a session as one memory for
  every 50 turns, and updates the newest one after each turn. `turn` saves one memory per turn.
  `both` does both, and `off` saves no turns. The default is `session-upsert`.
- `HYDRADB_INGESTION_MODE` is how workspace files are synced: `memory`, `knowledge`, or `auto`.
  The default is `memory`.
- `HYDRADB_AUTO_RECALL` turns recall before each prompt on or off. The default is `true`.
- `HYDRADB_AUTO_INGEST` turns workspace file sync on or off. The default is `true`.
- `HYDRADB_MAX_MEMORY_RESULTS` is the largest number of memories that recall adds to a prompt. The
  default is `6`.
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
Recall runs before each prompt. When OpenClaw keeps the recalled text in the history of the
conversation, as 2026.12.23 does, a memory that is still in the history is not added again until the
history fills half of the model's context window. Capture saves each turn after the reply. A turn
whose agent run failed is not saved.

### Skills

The plugin ships these skills for manual work:

- `query` searches HydraDB.
- `ingest` syncs the workspace documents now, instead of waiting for the next automatic sync.
- `doctor` shows the plugin configuration, settings, and sync state. Use it when recall or sync
  does not work.
- `setup` helps you create or fix the plugin configuration.
- `last-recall` shows what the last recall added to the prompt.

### Pause saving and wait for ingestion

Call `hydradb.ingestion.pause` before you ask questions that must not become memory. Call
`hydradb.ingestion.awaitCompletion` to wait until HydraDB has processed what the plugin saved, so
that your next question can find it.

[HydraDB functions](#hydradb-functions) shows the calls.

## HydraDB functions

Call the functions with `openclaw gateway call` or any gateway client that has the `operator.write`
scope.

Whether saving is paused belongs to one gateway process. Send the agent turns through that same
gateway, and do not use `openclaw agent --local`.

If a call fails, see [Troubleshooting](#troubleshooting).

### `hydradb.ingestion.pause` and `hydradb.ingestion.resume`

These functions stop saving and start it again, for the running gateway.

```bash
openclaw gateway call hydradb.ingestion.pause --json
openclaw gateway call hydradb.ingestion.resume --json
```

- Params: none. The functions ignore any params.
- Reply: `{ "ok": true, "paused": true }` after `hydradb.ingestion.pause`, and
  `{ "ok": true, "paused": false }` after `hydradb.ingestion.resume`.

Saving is on by default. A gateway restart turns it on again. Making the same call twice is safe.

The plugin decides whether to save a turn by the setting at the moment it built that turn's
prompt. A turn that started while saving was on is saved, even if you pause saving before its reply
finishes. A turn that started while saving was paused is never saved, not by a retry and not by a
later session update.

### `hydradb.ingestion.awaitCompletion`

This function waits until everything the plugin saved is fully processed by HydraDB, or until the
time limit passes.

```bash
openclaw gateway call hydradb.ingestion.awaitCompletion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

`openclaw gateway call` stops waiting after 10 seconds by default. Set `--timeout` longer than
`timeoutMs`, or the command stops before the function replies.

- Params: `{ "timeoutMs": <positive integer> }`. `timeoutMs` is optional. The default is `600000`,
  which is 10 minutes. The function ignores unknown keys. A `timeoutMs` that is not a positive
  integer returns `INVALID_REQUEST`.
- Reply: `{ "ok", "status", "message", "pending", "completed", "failed", "errors", "waitedMs" }`.

HydraDB needs more time for long messages. In our tests, a conversation of 36 long messages was
ready about 5 to 6.5 minutes after the last reply, and a conversation of 120 short messages was
ready after 1 to 1.5 minutes. Keep `timeoutMs` at `600000` or higher, and make the call again when
`status` is `timeout`.

The function does these steps within one time limit:

1. It waits for turns that started while saving was on and have not ended yet. A turn that has
   still not ended when the time limit passes is pending. The function stops waiting for a turn,
   and does not count it, in three cases. A turn that ends later is still saved.
   - An attempt ended without an answer, and OpenClaw did not try the turn again within about 10
     seconds.
   - The next turn of the same session started more than about 10 seconds ago. OpenClaw runs the
     turns of a session one after another, so the earlier turn is over.
   - The turn started more than an hour ago.
2. It waits for the saves and workspace syncs that run in the background.
3. It sends saves that failed again. After a network error, or a 429 or 5xx answer from HydraDB, it
   tries until the time limit passes. Any other 4xx answer is final. A workspace sync that failed
   runs again too, and is a failure when it still cannot be completed. It then sends the current
   files, also while saving is paused.
4. It checks the processing status of each saved item in HydraDB every second. An item is done
   only when its status is `completed`. When a session was saved again before HydraDB had finished
   its previous save, the function also searches for its last turn. If search does not find it, or
   the save failed, the function saves that memory once more and waits for it.

One workspace sync sends at most 25 changed files. The next sync sends the others, and the function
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
- HydraDB answers a save or a status check with 401, 402, or 403. After 402, which means that the
  account has no credit left, the plugin keeps the unsaved turns and sends them again later.
- HydraDB answers a status check with another 4xx, for example because the database does not exist.
- The plugin's own process stopped without an answer.

A finished or failed item is reported once and is not in the next reply. If the caller disconnects
before the reply, the next call reports it. You can run several calls at the same time. Each of
them reports every item that it covers.

An example reply:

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

#### Step 1: Resume saving

Call `hydradb.ingestion.resume`. Saving is on when the gateway starts, but it may still be paused
from an earlier run.

```bash
openclaw gateway call hydradb.ingestion.resume --json
```

#### Step 2: Send the messages you want to save

Send each message to OpenClaw, in order. Use the same session id for the whole conversation. The
plugin saves each message together with the reply.

```bash
openclaw agent --session-id conversation-1 --message "My team ships the billing service on Thursdays."
openclaw agent --session-id conversation-1 --message "We moved the billing database to Postgres 16 last month."
```

A conversation can have any number of turns. A turn is one message and its reply. The plugin saves
the first 50 turns as one memory and then starts the next one. Each new memory repeats the last 2
turns of the one before it: turns 1 to 50, 49 to 98, 97 to 146, and so on. Recall searches all of
them.

#### Step 3: Wait until the conversation is ready

Call `hydradb.ingestion.awaitCompletion`.

```bash
openclaw gateway call hydradb.ingestion.awaitCompletion --params '{"timeoutMs": 600000}' --timeout 630000 --json
```

Go to the next step when `status` is `completed`. If `status` is `timeout`, HydraDB is still
working. Run the same command again to keep waiting.

#### Step 4: Pause saving

Call `hydradb.ingestion.pause`. From here on, the plugin does not save your messages.

```bash
openclaw gateway call hydradb.ingestion.pause --json
```

#### Step 5: Ask your questions

Use a new session id for each question. OpenClaw then cannot see the earlier messages, so the
answer comes from the memory.

```bash
openclaw agent --session-id question-1 --message "Which day does my team ship the billing service?"
```

To save another conversation, start again with step 1.

All conversations in one HydraDB database share one memory. Use a separate database for each
conversation if they must not mix. To change the database, set `HYDRADB_DATABASE` in
`~/.openclaw/.env` and restart the gateway.

#### Run the steps from a script

This Bash script does all five steps. It takes two text files with one message on each line: the
messages to save, and the questions to ask. It waits again when the status is `timeout`, and it
stops when a step fails.

```bash
#!/usr/bin/env bash
# Usage: bash ask-from-memory.sh messages.txt questions.txt
set -euo pipefail

conversation="conversation-$(date +%s)"

# Step 1: Resume saving.
openclaw gateway call hydradb.ingestion.resume --json

# Step 2: Send the messages.
while IFS= read -r message || [ -n "$message" ]; do
  openclaw agent --session-id "$conversation" --message "$message" < /dev/null
done < "$1"

# Step 3: Wait until the conversation is ready, for at most three times 10 minutes.
for attempt in 1 2 3; do
  reply=$(openclaw gateway call hydradb.ingestion.awaitCompletion \
    --params '{"timeoutMs": 600000}' --timeout 630000 --json)
  status=$(node -p 'JSON.parse(process.argv[1]).status' "$reply")
  if [ "$status" != timeout ]; then break; fi
done
if [ "$status" != completed ]; then
  echo "The conversation is not ready: $reply" >&2
  exit 1
fi

# Step 4: Pause saving.
openclaw gateway call hydradb.ingestion.pause --json

# Step 5: Ask each question in a new session.
number=0
while IFS= read -r question || [ -n "$question" ]; do
  number=$((number + 1))
  openclaw agent --session-id "$conversation-question-$number" --message "$question" < /dev/null
done < "$2"
```

Keep `< /dev/null` after `openclaw agent`, so that the command cannot read the rest of the file.
Saving stays paused when the script ends.

## Limits

Some of these limits have a setting. Set it in `~/.openclaw/.env` and restart the gateway.

### What is saved

- The plugin saves text only. It does not save images, audio, or video. To make their content part
  of the memory, describe it in the text of the message.
- The plugin replaces text that looks like a credential, for example an API key or a password,
  before it sends anything to HydraDB. This applies to messages, replies, files, and search queries.
- A message that starts with `/` is a command for OpenClaw. The plugin does not save it.
- One workspace sync sends at most 25 changed files, and a file can have at most 50 MB.
  `HYDRADB_MAX_FILES_PER_SYNC` and `HYDRADB_MAX_FILE_SIZE_BYTES` change these limits. If you want
  only conversations in the memory, set `HYDRADB_AUTO_INGEST=false`.

### What is recalled

- Recall adds at most 6 memories to a prompt. If a memory is saved but often missing from the
  recalled text, set `HYDRADB_MAX_MEMORY_RESULTS` to a higher number, for example `10`.
- The recalled text has no length limit by default. In our tests with long messages it had about
  20,000 to 30,000 characters for each question. If your model has a small context window, set
  `HYDRADB_MAX_CONTEXT_CHARS`. The lowest value is `512`.

### Waiting and pausing

- `timeoutMs` can be at most 24 hours. A higher value counts as 24 hours.
- A pause ends when the gateway restarts.

## Troubleshooting

### The gateway answers `unknown method: hydradb.ingestion.pause`

The gateway did not load the plugin, or it loaded an older version without these functions. First
check that `plugins.entries.hydradb.hooks.allowConversationAccess` is `true`, as described in
[Allow conversation access](#allow-conversation-access). Then
[update the plugin](#update-the-plugin) and restart the gateway.

### The installation stops in a script

Without a terminal, OpenClaw cannot ask for a confirmation. It stops and names the option that it
needs, `--force` or `--accept-capabilities`. Run the command again with that option. OpenClaw can
ask for one option after the other.

### `openclaw gateway call` stops with `pairing required`

`openclaw gateway call` asks the gateway for more scopes than `openclaw agent` does. On some
OpenClaw versions, for example 2026.6.35, the call then stops with
`pairing required: device is asking for more scopes than currently approved` on a machine where
`openclaw agent` ran first. To avoid this, run `openclaw gateway call` once before the first
`openclaw agent`.

If you already see the error, run `openclaw dashboard` and approve the pending device on the Nodes
page. `openclaw devices approve` does not help here, because that command replaces the pending
request with a new one.

### `openclaw gateway call` stops before the function replies

The command has its own time limit of 10 seconds. Set `--timeout` higher than `timeoutMs`.

### The status is `timeout`

HydraDB is still working. Nothing is lost. Make the same call again to keep waiting.

### The status is `failed`

`errors` gives the reason for each item that was not saved. Correct the cause and send those
messages again.

### A question was saved although saving was paused

The turn did not run in the gateway in which you paused saving.

- `openclaw agent --local` runs a turn in its own process. That process does not see the setting,
  and `awaitCompletion` does not wait for its reply.
- Some OpenClaw versions, for example 2026.6.35, also run a turn in the `openclaw agent` process
  when the gateway cannot be reached. To notice this, call `openclaw agent` with `--json` and check
  the reply. For such a turn, `meta.transport` is `embedded` and `meta.fallbackFrom` is `gateway`.
- A gateway restart turns saving on again.

### The answers do not use the memory

1. Check that `hydradb.ingestion.awaitCompletion` returned `completed` before you asked.
2. Check that the gateway still uses the `HYDRADB_DATABASE` in which the conversation was saved.
3. Set `HYDRADB_MAX_MEMORY_RESULTS` to a higher number, for example `10`, and restart the gateway.

## Compatibility

The plugin was tested against OpenClaw 2026.6.35 and 2026.12.23. On both versions it installs and
loads, recalled HydraDB context reaches the model, completed turns are saved, and the three
functions answer. On 2026.6.35, a live `openclaw agent` turn with the Claude provider also answered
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
