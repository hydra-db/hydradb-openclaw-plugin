# HydraDB OpenClaw Plugin

Persistent, cross-session memory for [OpenClaw](https://docs.openclaw.ai/plugins/manifest),
powered by [HydraDB](https://hydradb.com).

It recalls relevant context at prompt time, syncs your workspace docs into
HydraDB, and captures conversations as durable memory, over the same shared
engine (`scripts/plugin.mjs`) as the HydraDB Claude Code / Codex / Grok plugins.

## What's OpenClaw-specific here

- **Manifest:** `openclaw.plugin.json` at the repo root (plugin id, config schema,
  UI hints, and the shipped skill directories).
- **Runtime module:** `index.js`, declared via `package.json` `openclaw.extensions`.
  OpenClaw loads it and calls the default export with the plugin `api`; it
  registers typed `api.on` hooks (see below) over the shared engine.
- **Env prefix:** per the shared client contract, this client reads the canonical
  `HYDRADB_*` names plus the `HYDRA_OPENCLAW_*` prefix (see `CONTRACT.md`).
- **Skills:** the shared HydraDB skills under `skills/` for manual recall/ingest.

## Hooks

| OpenClaw typed hook | Engine action |
|---|---|
| `before_prompt_build` | recall relevant memory/knowledge and **prepend it to the prompt** (`prependContext`) |
| `after_tool_call` (file-writing tools) | incremental workspace sync |
| `agent_end` | capture the completed turn |
| `session_start` | sync workspace docs into HydraDB |

Prompt-time auto-recall (`before_prompt_build`) and workspace sync work out of the
box. **Turn capture (`agent_end`) reads conversation messages**, which OpenClaw
gates for non-bundled plugins: enable it with

```
plugins.entries.hydradb.hooks.allowConversationAccess: true
```

Everything else (`scripts/`, config, API docs, conformance vectors) is shared as-is.

## Prerequisites

- Node.js >= 18
- A HydraDB account: API key + database ([hydradb.com](https://hydradb.com))
- OpenClaw

## Install

Requires OpenClaw 2026.6.0 or later (`openclaw --version`).

> **Release status.** This README is for version 0.1.0. Version 0.1.0 is not
> on npm yet. `npm:@hydradb/openclaw` gets 0.0.1, the retired package with
> the plugin id `openclaw` (see
> [Upgrade from 0.0.1](#upgrade-from-hydradbopenclaw-001)). On OpenClaw
> 2026.12.1 that install fails with "package install requires compiled runtime
> output". Until 0.1.0 is on npm, install from a local checkout:

```bash
git clone https://github.com/hydra-db/hydradb-openclaw-plugin.git
openclaw plugins install ./hydradb-openclaw-plugin
```

When 0.1.0 is on npm, install it from npm instead:

```bash
openclaw plugins install npm:@hydradb/openclaw
```

Keep the `npm:` prefix. Recent OpenClaw versions look up a name with no prefix
only on ClawHub, and this plugin is not on ClawHub. OpenClaw asks you to confirm
the npm source (and, on newer versions, the plugin capabilities). In a script or
CI (no terminal), add `--force`. Also add `--accept-capabilities` when
`openclaw plugins install --help` lists it (2026.12.1 does; 2026.6.35 rejects it).

Put your credentials in `~/.openclaw/.env`. The gateway reads this file when it
starts, however it is started. Then restart the gateway:

```bash
cat >> ~/.openclaw/.env <<'EOF'
HYDRADB_API_KEY=your-api-key
HYDRADB_DATABASE=your-database
EOF
openclaw gateway restart
```

Optional: `HYDRADB_COLLECTION` and `HYDRADB_BASE_URL`. The same names also work
when they are set in the gateway's own environment. The OpenClaw-prefixed names
`HYDRA_OPENCLAW_API_KEY` and `HYDRA_OPENCLAW_TENANT_ID` also work.

Version 0.1.0 does not read credentials from the OpenClaw plugin config block
(`plugins.entries.hydradb.config`). Use the environment.

The default search mode is `memory`; set `HYDRADB_SEARCH_MODE=both` if you also
want synced workspace knowledge to auto-recall.

### Upgrade from `@hydradb/openclaw` 0.0.1

Version 0.0.1 came from the retired
[openclaw-hydradb](https://github.com/hydra-db/openclaw-hydradb) repository. It
installed with the plugin id `openclaw`, which OpenClaw now reserves, so after an
OpenClaw upgrade every `openclaw plugins` and `openclaw config` command stops
with "plugin manifest id "openclaw" is reserved by OpenClaw core".
`openclaw doctor --fix` does not repair it. Do these steps once:

1. In `~/.openclaw/openclaw.json`, remove `plugins.entries.openclaw`. Also remove
   `plugins.slots.memory` if it is `"openclaw"`, and the `memory-core` and
   `memory-lancedb` entries that 0.0.1 disabled.
2. Delete the old plugin files: `rm -rf ~/.openclaw/extensions/openclaw`.
3. Run `openclaw config validate`, then install as above (from a local
   checkout until 0.1.0 is on npm).
4. Put your credentials in `~/.openclaw/.env` as above. The 0.0.1 config keys
   (`apiKey`, `tenantId`) are not read.

## Usage

- **Automatic recall** runs before each turn via `before_prompt_build` and
  prepends relevant memory/knowledge to the prompt.
- The shared skills provide manual `query` / `ingest` / `doctor` / `setup` /
  `last-recall` actions; the contract's canonical slash form is `/hydradb-query`,
  `/hydradb-ingest`, `/hydradb-list`, `/hydradb-inspect`, `/hydradb-delete`.

## Configuration

Config keys, environment overrides, and capture/search/ingest modes are identical
to the other HydraDB plugins - see `config.example.json` and `CONTRACT.md`.

## Verified

Tested against OpenClaw 2026.6.35: the plugin installs and loads, `before_prompt_build`
/ `after_tool_call` / `session_start` register cleanly, and a live `openclaw agent`
turn (Claude provider) answered from recalled HydraDB context resolved via the
`HYDRA_OPENCLAW_*` env prefix. Turn capture (`agent_end`) requires the
`hooks.allowConversationAccess` opt-in above.

## HydraDB API

The plugin calls the HydraDB v2 API. For the API reference, see
[docs.hydradb.com/api-reference/v2](https://docs.hydradb.com/api-reference/v2).

## License

[Apache 2.0](LICENSE) - Copyright (c) 2026 HydraDB

## Offline behavioral tests

Run the query and metadata regression tests with Node.js:

```bash
node --test tests/openapi-query.test.mjs
```
