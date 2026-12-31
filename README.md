<p align="center">
  <img src="./icon.svg" width="96" alt="dsh-dispatch-center icon">
</p>

<h1 align="center">dsh-dispatch-center</h1>

<p align="center">
  <strong>One dispatch center for your models.</strong>
</p>

<p align="center">
  A DeepSeek Harness (DSH) plugin for model dispatch — with a local model pool UI and a ledger-backed Dispatcher session mode.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <code>v0.22.0</code> · <code>MIT</code> · <code>Node.js ESM</code> · <code>266 tests</code>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> · <a href="#model-pool">Model Pool</a> · <a href="#dispatcher-mode">Dispatcher Mode</a> · <a href="#tools-at-a-glance">Tools</a> · <a href="./docs/DETAIL.md">Technical Reference</a>
</p>

![The local Model Pool UI showing demo routes, model notes, price stars and latency probes](./docs/assets/screenshots/model-pool-overview.png)

<p align="center"><sub>The local Model Pool UI (demo data; interface shown in Chinese).</sub></p>

## Manage your models. Dispatch your tasks.

In DeepSeek Harness, you can send one question to a chosen model — or let a model work through a task within explicit tool permissions and step limits.

`dsh-dispatch-center` brings model discovery, task dispatch, and local model-pool management into one plugin. When the job needs to be broken down, the built-in **Dispatcher Mode** turns the goal into a validated dispatch plan and tracks dispatch attempts and results in a local working ledger.

- **See your options before dispatching.** Browse configured routes, models, and model notes with `dispatch_catalog`.
- **Go from one request to a bounded tool-use loop.** Dispatch prompts or conversations with configurable inference settings, tool permissions, and step limits through `dispatch_model`.
- **Manage your model pool locally.** Set station priorities, enable or disable routes, write model notes, rate prices, and measure time-to-first-token — all on `http://127.0.0.1:8791/`.
- **Control outbound traffic.** Concurrency and RPM caps per station, with exponential cooldowns for HTTP 429 responses.
- **Keep multi-task dispatch traceable.** Use the `dispatcher` session mode to draft and validate dispatch plans, record results, and reconcile completed work.

## How it works

![Architecture diagram: DSH sessions and Dispatcher Mode both call dispatch_model, which targets a configured provider/model route; the local Model Pool UI configures routes and limits](./docs/assets/diagrams/architecture.en.svg)

`dispatch_model` streams a hand-built request through DSH's provider-neutral LLM service. The route keeps its configured endpoint, credential reference, retry policy, and model capability metadata; it is not an agent-loop request, so the session's own model-selection policy does not apply.

When the host exposes its jobs service, every dispatch also registers one **background-job row** on the calling session, so long runs are visible, observable, and cancellable. With `tools` omitted or set to `"none"`, the call is a single plain turn. When tool use is enabled, it becomes a bounded tool-use loop whose final round runs without tools.

## Quick Start

### 1. Prepare your DSH environment

`dsh-dispatch-center` is a DeepSeek Harness (DSH) plugin and runs inside the DSH host. Have this repository checked out locally, and make sure DSH has at least one usable `provider/model` route configured.

### 2. Install the plugin

Choose either route.

**Option A — DSH Plugin Manager.** Use `install_bundle` and point the target at the absolute path of this repository's root:

```text
/absolute/path/to/dsh-dispatch-center
```

**Option B — Profile configuration.** Add the dependency and bundle entry to your profile's `package.json`, keeping existing dependencies and bundles:

```json
{
  "dependencies": {
    "dsh-dispatch-center": "link:/absolute/path/to/dsh-dispatch-center"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-dispatch-center"]
    }
  }
}
```

Replace the example path with the actual repository root.

### 3. See what is available

Once the plugin is loaded, ask your agent in a DSH session:

> Use `dispatch_catalog` to list the available routes and models, including their model notes.

Open the local Model Pool with `dispatch_open_ui`, or check it with `dispatch_ui_status`. The default address is <http://127.0.0.1:8791/> (an occupied port falls back to a random free one for that run).

### 4. Dispatch your first task

Pick a provider/model pair from the catalog that is enabled in the Model Pool, then ask:

> Use `dispatch_model` to send the following question to my selected model. Do not use tools. Return only the model's answer: Explain request rate limiting in three sentences.

## From a single request to a dispatch plan

**Get another model's perspective.** A plain `dispatch_model` call with `tools: "none"` — one prompt or a whole conversation, no session history attached.

**Run a read-only analysis.** Check `dispatch_permissions` first, then dispatch with `tools: "read"`. The worker can inspect what this session can see, without being able to write.

**Let a model work through a task.** Pass `tools: "write"` (or an explicit array of tool names) and cap the loop with `max_steps`. Every tool call goes through this session's own executor, so the active sandbox and approval policy still apply.

**Coordinate related tasks.** Switch to the `dispatcher` session preset and let the scheduling loop produce a dispatch plan, run it, and reconcile the results.

```json
{
  "model": "nova-pro",
  "prompt": "Read README.md and list its top-level sections. Do not edit anything.",
  "tools": "read",
  "max_steps": 4
}
```

The result reports `provider`, `model`, `reply`, `finish_reason`, `elapsed_ms`, optional `usage` and `expect_matched`; a tool loop also reports `steps`, `tool_calls`, `tools_used`, and `tools_missing`. Ask your agent to call `dispatch_model` with the arguments above — the JSON describes the call; it is not a standalone CLI.

## Model Pool

A model name is only part of the picture. Different stations and routes can have different prices, response characteristics, and limits. The local Model Pool UI (`http://127.0.0.1:8791/`, loopback only) gives you four tabs: **号池 (Pool)**, **模型 (Models)**, **设置 (Settings)**, and **工具库 (Tool Library)**.

| Capability | Details |
| --- | --- |
| Stations and routes | Manage station/provider priorities per model; enable or disable routes |
| Model notes | Up to 2,000 characters per model, for up to 500 models |
| Pricing and latency | Per-station 1–5 star price ratings (higher = more expensive) and time-to-first-token probes |
| Request limits | Concurrency 1–64 (default 2), RPM 1–6,000 (default 30 in a 60 s window) |
| HTTP 429 cooldown | 60 s, doubling on consecutive limits, capped at 15 minutes |
| Route source | Automatic, plugin-owned, or pool-managed |

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/screenshots/model-pool-settings.png" alt="Model Pool settings tab: startup, network, outbound throttle, dispatch tool allowlist and store location">
    </td>
    <td width="50%">
      <img src="./docs/assets/screenshots/model-pool-tools.png" alt="Model Pool tool library tab: searchable tool reference grouped by task">
    </td>
  </tr>
  <tr>
    <td align="center"><sub>Settings — throttle, global tool allowlist, port</sub></td>
    <td align="center"><sub>Tool Library — a searchable, offline reference</sub></td>
  </tr>
</table>

- **Priority is a preference, not a promise.** With only `model`, dispatch walks that model's pool group top-down, skipping disabled stations, and uses the first station that actually advertises the id. An explicit `provider` overrides automatic station selection, but the provider/model pair must still be enabled in the Model Pool.
- **Notes travel with the model.** The note you write appears on the pool page, comes back as `note` from `dispatch_catalog`, and is attached to `dispatch_model` results as `model_note`. Notes are advisory: they never change routing on their own.
- **Plugin-owned routes stay exempt from the pool scheduler.** Some routes ship their own transport, retry policy, and account rotation. Their source can be corrected per row (自动 / 插件自有 / 号池托管), or forced through `routePolicy` in `store.json`.
- **Pool state lives at `~/.dsh/dsh-dispatch/store.json`** and reloads at startup, so ordering and settings survive restarts without rewriting your profile.

The full rule set — model listing cache, plugin-owned routing, migration of legacy pricing rows, and every API endpoint — is in the [technical reference](./docs/DETAIL.md).

## Dispatcher Mode

When a job needs to be broken into multiple tasks, switch to the `dispatcher` session preset (selectable from the mode picker in a new DSH session).

![Dispatcher Mode flow: decompose, dispatch plan, validate, dispatch, record, reconcile, summarize; the working ledger lives under .dispatch-center/](./docs/assets/diagrams/dispatcher-flow.en.svg)

Dispatcher Mode turns a goal into a strict JSON **dispatch plan** of at most six tasks. After `center_validate` accepts it, tasks are delegated through `dispatch_model`, each attempt is recorded with `center_record`, gaps are found with `center_status`, and the session closes with an evidence-first summary.

```text
workspace/
└── .dispatch-center/
    ├── 总指挥.md
    ├── 能力清单.md
    ├── 派发单.md
    └── runs/
        └── <timestamp>/
```

- **One delegation path.** The preset deliberately does not mount `tool-subagent`, `tool-subagent-fork`, or `tool-workflow`; every worker dispatch goes through `dispatch_model`.
- **Workers get explicit permissions.** Each task asks for `read`, `write`, or `full`; the worker's tools are resolved against this session's visible tools.
- **The ledger is local and inspectable.** `总指挥.md`, `能力清单.md`, `派发单.md`, and `runs/<timestamp>/` are plain Markdown/JSON files under the workspace ledger directory (`DSH_DISPATCH_CENTER_DIR` can override the root).

[Read the Dispatcher guide (中文) →](./center/README.md)

## Tools at a glance

| Tool | What it does |
| --- | --- |
| `dispatch_catalog` | Lists configured routes and models, including model notes and route owner annotations |
| `dispatch_model` | Sends a prompt or conversation — optionally with a bounded tool loop — to a route |
| `dispatch_permissions` | Shows the exact tool names the `read` / `write` / `full` presets resolve to in this session |
| `dispatch_ui_status` | Reports the local Model Pool URL and the pool it currently holds |
| `dispatch_open_ui` | Opens the Model Pool page in the default browser |
| `center_prepare` | Opens a Dispatcher ledger run and records the goal and capability snapshot |
| `center_validate` | Validates a dispatch plan's strict JSON structure |
| `center_record` | Records one dispatched task attempt — success or failure |
| `center_status` | Reconciles the ledger and reports gaps and the current run state |

### Optional CLI transport (off by default)

Providers listed under `cli.providers` in `~/.dsh/dsh-dispatch/store.json` can dispatch through **DSH's own headless CLI** (`dsh --profile headless --json -`) instead of `ctx.llm.stream`. Defaults stay direct; set `cli.enabled: true` and list only the providers that should use the CLI. The settings page exposes the `cli.enabled` master switch (the settings API accepts only `cli: { enabled: boolean }` and merges it with the on-disk provider config).

```json
{
  "cli": {
    "enabled": true,
    "command": "dsh",
    "profile": "headless",
    "providers": {
      "ali": {
        "patch": ["C:/path/to/ali-provider-overlay.yml"],
        "modelMap": { "deepseek-v4.1-flash-1214": "deepseek-v4.1-flash-1214" },
        "permissionModes": { "read": "read-only", "write": "workspace-write", "full": "danger-full-access" },
        "approvalPolicy": "never"
      }
    }
  }
}
```

- `command` must resolve to an executable or be on PATH; if `dsh` is not on PATH, set the full path (on Windows, e.g. `C:/Users/<you>/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd`).
- `patch` adds `llm-pi-ai` provider definitions to the headless profile (see `docs/examples/dsh-cli-providers.example.yml`); each call also generates a temporary overlay pinning `agent-default-model` and feeds the task over stdin.
- Provider fields: `command`, `profile`, `patch`/`patches`, `commandArgs`, `extraArgs`, `modelMap`, `permissionModes`, `approvalPolicy`, `sessionId`.
- CLI mode is a full agent turn and cannot guarantee a tool-less request: `tools` must be explicitly `read`, `write` or `full` (mapped to `read-only`, `workspace-write`, `danger-full-access`). Omitted `tools`, `tools:"none"`, explicit `tools` arrays, `temperature`, `max_tokens`, `reasoning_effort`, `max_steps`, and a non-empty global `toolAllow` are rejected instead of silently ignored.
- Results carry `cli_transport: true`, `cli_session_id`, and `cli_permission_mode`; pass `session_id` to continue a persisted CLI session. CLI calls still take a pool concurrency permit per provider, but one CLI process counts as one permit even if it makes several internal model calls.
- Each call spawns a DSH headless process (about 5 s and 8,434 input tokens for a simple `pong` probe here), so this transport is off by default. `measureSpeed` still measures the direct route, not CLI latency.
- Settings → CLI dispatch shows the master switch and configured provider names; the settings API only returns `{enabled, providers:[names]}` and never ships command/session details to the page.

## WorkBuddy MCP bridge (dsh_dispatch)

The five dispatch tools also work inside WorkBuddy. The repo ships a dependency-free stdio MCP adapter (`mcp/server.js`) that forwards each call to the running DSH plugin's loopback endpoint, where the same tool objects execute — pool, throttle, roles and error text match a DSH session.

Prerequisite: DSH is running with this plugin loaded. On start the plugin writes its port, per-process token and a tool-schema snapshot to `~/.dsh/dsh-dispatch/runtime.json`.

1. Add an entry under `mcpServers` in `~/.workbuddy/mcp.json` (use your real paths):

```json
{
  "mcpServers": {
    "dsh_dispatch": {
      "type": "stdio",
      "command": "C:/Users/<you>/AppData/Local/Programs/nodejs/node.exe",
      "args": ["E:/path/to/dsh-dispatch-center/mcp/server.js"]
    }
  }
}
```

2. Restart WorkBuddy so it reloads MCP. Tools appear as `mcp__dsh_dispatch__dispatch_model` and so on, with the same names, arguments and returned text as in DSH.
3. Start DSH before opening the WorkBuddy session: the tool list is the snapshot written at plugin start. Without DSH the list is empty and calls return an actionable `dsh-dispatch bridge unavailable: …` error.

Notes:

- New plugin routes: `GET /api/dispatch/ping` and `POST /api/dispatch`, behind the same loopback `x-dispatch-token` as the pool UI; `DSH_DISPATCH_NO_UI=1` or `ui: false` disables the whole bridge.
- Only the five dispatch tools are exposed — no pool-management writes and no role-table edits. Roles work through `dispatch_model({ role })`; WorkBuddy has no `agent/pre-step` hook, so `<default-roles>` is never injected there.
- A WorkBuddy-originated dispatch has no DSH session: no DSH job row is recorded, and tool-loop visibility resolves through `ctx.tools` the same way (the current DSH host offers no session-scoped visibility without a session).
- `notifications/cancelled` aborts the in-flight dispatch; `timeout_ms` still defaults to 120 s and caps at 600 s.

## Permissions and limits

- **Tool presets** — `none` (plain reply), `read` (inspection only), `write` (inspection plus writes, patches, shell and `job_kill`), `full` (everything this session can see, except this plugin's dispatch tools and `run_code`). `max_steps` defaults to 8 and caps at 8; the final round is always tool-free.
- **Allowlists narrow the loop** — a global `toolAllow` list caps what any dispatch may use; a preset is narrowed to it, and an explicit list requesting a disallowed visible tool rejects the whole call.
- **Allowlist is not a sandbox** — execution still runs through this session's executor; sandbox mode, approval policy, and tool availability decide what actually happens.
- **Honest boundary** — the plugin dispatches to configured model routes; available models, tool permissions, and execution capabilities depend on the DSH session and the selected provider.
- **Local UI, remote inference** — the management UI is served only on loopback; model requests are still sent to the selected configured route.
- **Provider credentials stay with the adapter** — the plugin does not read or log provider credentials; authentication is handled by the provider adapter.
- **Enabled pairs only** — only provider/model pairs enabled on the Model Pool page may be dispatched; an explicit disabled or unlisted pair fails with the enabled targets named.
- **Explicit context only** — no session history is attached; every call is independent, and a conversation is whatever `messages` you pass.

## Documentation

- [Technical reference (English)](./docs/DETAIL.md) — full behavior, endpoints, limits, and hardening notes
- [技术参考（中文）](./docs/DETAIL.zh.md)
- [调度中心指南（中文）](./center/README.md)
- [Model notes and architecture details](./docs/DETAIL.md#model-notes)
- [MIT License](./LICENSE)

## Development and verification

Requires Node.js (ESM). There is no build step and no runtime dependency beyond the DSH host.

```bash
# 266 unit tests: store, pool, throttle, route ownership, UI server, dispatcher ledger, CLI transport, roles
node --test "test/*.test.mjs" "center/test/*.test.mjs"

# Live acceptance (reads your local DSH profile and store read-only; writes temp dirs)
node center/test/live/live-acceptance.mjs
```

The live acceptance script checks the real DSH profile link and preset wiring; run it after mounting this repository's `dsh-dispatch-center` package in a profile.

## License

[MIT](./LICENSE) © 2026 yakumoringo
