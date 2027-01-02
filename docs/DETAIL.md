# Model dispatch

Model dispatch lets a session hand a prompt, or a whole conversation, to any provider or model route configured in Settings instead of the route the session itself is running on, and serves a local page for managing the 模型号池 that decides which station serves a model.

## Model notes

Every model group in the 模型号池 page carries an **添加介绍** button. The note you
write there ("good at long-form writing, medium speed, weak at short Q&A") is
stored in `store.json` under `notes` and read back on three surfaces:

- the pool page shows a three-line preview under the model name;
- `dispatch_catalog` returns it as `note` on each model, so an agent choosing a
  route sees what each model is for;
- `dispatch_model` attaches it to the result as `model_note` and repeats it at
  the end of the rendered reply, so a caller reusing the result keeps the
  operator's guidance in view.

A note is capped at 2000 characters per model and 500 models; empty text deletes
it. Notes are advisory only: they never change routing on their own.

## What it does

- **`dispatch_catalog`** lists the configured provider routes and the models each route advertises.
- **`dispatch_model`** sends a prompt or conversation to a chosen route; `provider` is optional and the pool picks the station when it is omitted.
- **`dispatch_ui_status`** reports the page URL and the pool it currently holds.
- **`dispatch_open_ui`** opens the pool page in the default browser.
- **`dispatch_permissions`** lists the presets and the exact tool names each preset resolves to in this Session.
- **Web UI** at `http://127.0.0.1:8791/`: manage stations by model, drag to reorder, toggle, add, delete, and edit the page's own settings.

Every dispatch is a hand-built one-shot request streamed through the harness's provider-neutral LLM service, so the route keeps its configured endpoint, credential reference, retry policy, and model capability metadata; only the session's model-selection policy does not apply.

## Tool loop and permission presets

`dispatch_model` can hand the worker a bounded tool loop instead of a single turn.
Pass `tools` as a preset name, or as an explicit array of tool names, and the
worker streams, calls those tools, reads their results, and continues until it
answers or hits `max_steps` (default 8, max 8). The last round always runs
without tools, so a worker that keeps asking for calls still has to reply, and a
worker that never writes text returns its tool trace instead of an empty reply.

| Preset | What the worker may call |
| --- | --- |
| `none` | Nothing; one plain reply, exactly the pre-loop behaviour. |
| `read` | Inspection only: `read`, `grep`, `glob`, web fetch/search, status and job views. |
| `write` | Inspection plus `write`, `edit`, `apply_patch`, shell commands and `job_kill`. |
| `full` | Every tool this Session can see, except this plugin's own dispatch tools and `run_code`. |

- A preset is only a tool allowlist: execution still runs through this Session's
  own tool executor, so the sandbox mode and the approval policy decide what a
  permitted tool may actually do. A denied call comes back to the worker as an
  error result and the loop continues.
- A requested tool the Session cannot see is skipped and reported in
  `tools_missing`; `tools_used` lists what the loop actually had.
- Calls are executed as one batch per round through `ctx.tools.execute()`, with
  the dispatch's `AbortSignal`, so killing the background row also aborts a
  running tool.
- **Relayed DSML text** — some OpenAI-compatible relays forward DeepSeek's native `<|DSML| …>` tool syntax as plain text instead of structured `tool_calls`. The plugin recovers those calls from the text (`lib/dsml.js`), strips the markup from the reply, and runs the loop exactly as if the relay had translated them; the background row notes `▸ relayed DSML text recovered into tool calls`. A route that emits the markup still answers instead of returning protocol text.
- **Failure reasons in the trace** — a failed call now shows its cause inline (`▸ read ✗ — unknown tool "read"`) instead of a bare cross, and the worker instruction requires tool names from the provided schemas, so a name the model invented is visible as an error rather than a silent dead end.
- **Fresh admission per batch** — each tool batch asks for its own `ctx.tools.resolve()` admission and disposes it afterwards. One admission is single-use, so reusing it made a tool that ran in round one fail in round two with `unknown tool`.
- `dispatch_permissions` reports each preset and the exact tool names it resolves
  to right now, which is the quickest way to see whether a preset can reach a
  given tool in this Session.

### Global dispatch tool allowlist (0.18.0)

Set `toolAllow` (for example, `["read", "grep", "glob"]`) to cap which tools any dispatch may use. Set it via `PUT /api/settings` with a `toolAllow` array; `GET /api/state` returns the saved list. Plugin configuration `toolAllow` seeds an empty saved list on startup; to keep the cap disabled across reloads, remove that seed as well. An empty list imposes no extra restriction.

Presets (`none`, `read`, `write`, `full`) are narrowed to the allowed tools. An explicit `tools` array containing a visible, non-forbidden tool outside the allowlist rejects the entire dispatch; invisible tools are skipped and forbidden tools are never admitted. When `store.json` cannot be read (an I/O error, not bad JSON), the allowlist is unknown and the dispatch is refused (fail closed) instead of running as if no cap existed. The session sandbox and approval policy still apply. `dispatch_permissions` reports the allowlist and effective count per preset, and successful dispatches include `tools_allowlist` when the list is nonempty.

## Pool and priority

The pool groups stations by **model**, not by site: one model can be served by several routes, and the order inside the group is the priority.

- `dispatch_model` with `model` only walks that group top-down, skipping disabled stations, and uses the first station that actually advertises that model id. A pool row is a preference, not a promise: a station that does not advertise the id is passed over, and one whose list cannot be read is tried only after every readable station.
- With no usable entry (or no enabled pool station that serves it), the dispatch fails and lists the enabled targets; it never falls back to a route outside the pool.
- An explicit `provider` always wins.

The pool lives in `~/.dsh/dsh-dispatch/store.json`, reloaded at startup, so ordering survives restarts without rewriting the profile.

## Watching a dispatch as a background task

Every dispatch registers one **background-job row** on the calling Session — the
same list a background `bash` command shows up in — through the runtime's `jobs`
service (`ctx.jobs`). The harness writes the `job/registered` and `job/settled`
events itself; the plugin never appends session events by hand, so a dispatch can
never damage the stored session log.

- Kind `dispatch`, label `provider / model · first ~60 characters of the request`.
- Progress is published while the call waits and streams, the reply is appended to
  the job output, and the row settles as `completed` (elapsed ms and reply length),
  `failed` (the error text), or `killed`.
- Killing the row aborts the in-flight request: the job's `cancel` aborts the same
  `AbortSignal` the provider call is chained to.
- When the host composes no `jobs` service the dispatch still runs; the result
  reports `job_row: "no-jobs-service"` and no row appears.

Earlier versions wrote a `subagent/catalog` row plus a seeded child Session. That
path is gone on purpose: hand-written catalog events corrupted stored sessions (a
duplicate child name is a hard `SessionFormatError` that refuses to load the whole
session), and a dispatch was never a steerable child agent to begin with. Use
`subagent` when you want a child that accepts messages.

## How to use it

1. Call `dispatch_catalog` (optionally with `provider`) to read the configured ids, or open the page to manage the pool.
2. Call `dispatch_model` with `model` and `prompt`, or with `messages` for a conversation.
3. Optionally pass `provider`, `system`, `reasoning_effort`, `temperature`, `max_tokens`, `expect`, `timeout_ms`, and — for a tool loop — `tools` (a preset or an array of names) plus `max_steps`.
4. Call `dispatch_permissions` when you need to know which tools a preset actually reaches in this Session.

## Per-station price tiers and speed probes

- Each **station row** carries its own 1–5 star price tier and a read-only speed box; the model group head no longer holds them. Stars are operator knowledge, not a computed value: clicking the current star clears it.
- Both tables are keyed by `provider/model`: `pricing` maps a station to 1..5, `speed` maps a station to `{ ms, at }`. The same model id can be sold by several stations at different prices, so a model-wide key would be a lie. A 0.15.0 file keyed by model id is migrated on read by fanning each row out over that model's stations; a station row that already exists wins over the legacy row. A legacy speed row carries the `provider` it measured, so it lands on that one station only — and if that station was removed while the model still has exactly one station, the row still applies there; otherwise it is dropped.
- The speed box measures time-to-first-token for that station: one probe with a single-word prompt and `maxTokens: 24`, abandoned after 30 s when no first token arrives. The clock starts after the station's throttle permit is granted, so local reads and queue waiting do not count as model latency. The probe reports through the same rate-limit classification as a dispatch, so it cannot bypass the concurrency/RPM limits or skip a 429 cooldown.
- 一键测速 iterates every enabled station, sequentially, so a shared endpoint is not hit by a burst of parallel probes. The server also serializes speed probes per model, so two tabs (or a batch plus a manual click) cannot race the same station's sample. Progress and failure counts show in `#speed-state`.
- Endpoints: `PUT /api/pricing` ({ provider, model, stars }; integer 0..5, 0 clears; an empty provider applies to every station of the model) and `POST /api/speed-test` ({ provider, model }). Both merge one station key against the freshest store copy; invalid values answer 400, and a failed probe answers 502 without storing a new sample (it clears that station's previous sample instead). `POST /api/speed-test` returns `{ speed, provider }` so the page knows which station the sample landed on.

## The page

- **号池**: pick a model and a station, add it, drag `⠿` inside the model's group to change priority, toggle a station off without deleting it. Nothing is written until 保存; 还原 discards unsaved edits. **按名称排序** switches the group order between the pool order and the model name; the pool keeps its own order, so saving is unchanged. Rows cannot be dragged in this view — switch back to 按优先级排序 to raise or lower one.
- **模型**: the same models DSH's 设置 → 模型 holds, without leaving the page. **按站点管理** groups rows by route (station) instead of model id; the search box filters by model id, display name, description, station or source (设置/目录). Each row shows its source and lets you edit the display name and description (written back to the owning settings namespace, with the revision guard) or enable/disable it on the pool. Rows that only exist in the pool show as 目录 and can only be toggled. The tab reads `GET /api/models` and writes `PUT /api/models/entry`, so a settings change made in DSH shows up after 刷新. The editor pins the revision it opened on: if the same model was changed elsewhere meanwhile, saving answers 409 and the draft stays in the form instead of overwriting the other edit; a reload (刷新, a tab switch or a toggle) keeps an open editor and its draft, and a toggle during saving never discards text typed after the request started.
- **设置**: auto-open the page at startup and the preferred port. A port change reports `restartRequired` and applies on the next DSH start; an occupied port falls back to a random free one for the current run.
- **工具库**: a read-only reference tab. A curated, fixed list of common tools is grouped by job, with a one-line summary, its arguments, a copy-ready example, and a caveat where one matters; the search box filters on name, summary, arguments and example. It is an offline reference, not a live inventory of the current host or session. The list ships in `ui/tool-library.js` and the page reads it from `GET /api/tools`, so the tab calls no model.

The server binds loopback only, requires the `x-dispatch-token` header on `/api/*`, and validates `Host`/`Origin`, so another local page can neither read nor rewrite the pool.

## CLI dispatch transport (optional)

`store.json`'s `cli` block hands selected providers to `dsh --profile headless --json -` instead of `ctx.llm.stream`. It is off by default (`enabled:false`, empty `providers`); only providers listed under `cli.providers` while `enabled===true` use it. Config is sanitized in `lib/cli-transport.js`.

- Global: `enabled`, `command` (default `dsh`), `profile` (default `headless`), `providers`. Provider: `command`, `profile`, `patch`/`patches`, `commandArgs`, `extraArgs`, `modelMap`, `permissionModes`, `approvalPolicy` (`ask`/`never`, default `never`), `sessionId`.
- Each call writes a temp overlay pinning `agent-default-model` and runs `[...commandArgs, '--profile', profile, '--patch', ...patches, '--patch', overlay, '--json', '--session-id'?, '--permission-mode', ..., '--approval-policy', ..., ...extraArgs, '-']` with the task on stdin. On Windows a bare command is resolved through `PATH`/`PATHEXT` to the real executable/`.cmd`; `.cmd`/`.bat` goes through `cmd.exe /d /s /c` with per-arg quoting (no `shell:true` concatenation).
- `session_id` maps to `--session-id`; results include `cli_session_id`, `cli_permission_mode`, `cli_transport:true`. `messages`/`system` are flattened to a labeled transcript (a lone user turn without system stays verbatim).
- CLI runs a full agent and cannot guarantee a tool-less turn: `tools` must be explicitly `read`, `write` or `full` (mapped to `read-only`, `workspace-write`, `danger-full-access`, overridable via `permissionModes`). Omitted `tools`, `tools:"none"`, explicit arrays, `temperature`, `max_tokens`, `reasoning_effort`, `max_steps`, and non-empty `toolAllow` are rejected because CLI cannot honor them equivalently.
- `--json` NDJSON is parsed for `session`, `status(step_end/turn_end)`, `text`, `thinking`, `tool_call`, `tool_result`, `final`. Error priority is structured `turn_end`/`final` failure > error event > exit code/stderr (sanitized) > `CLI_NO_FINAL`. stdout/stderr are buffered as bytes then decoded as UTF-8 once so split multibyte chunks cannot corrupt text. Usage accumulates each `step_end`.
- CLI calls still acquire/report through the provider's pool throttle (plugin-owned routes exempt); one CLI process takes one permit. CLI owns in-process request retries/20-minute timeouts; `dispatch_model.timeout_ms` still aborts the child. On abort/limit/timeout the whole child process is reclaimed (bounded; `taskkill /T /F` on Windows) before the permit is released or the temp directory removed. `measureSpeed` still probes direct `ctx.llm.stream`, not CLI latency.
- The settings page exposes a `cli.enabled` master toggle and configured provider names; `PUT /api/settings` accepts only `cli: {enabled: boolean}` and merges it with the on-disk provider config, while `GET /api/state` returns only `{enabled, providers: [names]}` (no command/session detail). Full provider config remains in `store.json`.
- Fail closed: bad/missing overlay, spawn failure, malformed NDJSON, timeout/abort or nonzero exit fails the dispatch and settles the job row; it never falls back to direct dispatch and double-bills.

## WorkBuddy MCP bridge (0.22.0)

WorkBuddy reaches the same five dispatch tools through the repo's stdio MCP adapter (`mcp/server.js`); calls execute inside the DSH process and share the pool, throttle and role table with DSH sessions.

- Plugin endpoints (both behind the `/api/*` `x-dispatch-token`, loopback only): `GET /api/dispatch/ping` returns `{ ok, pid, version, startedAt }`; `POST /api/dispatch` takes `{ tool, args }`, admits only the five `dispatch_*` tools, runs `tool.execute(args, { signal })` and returns `{ ok: true, text }` (the `output.render` text a DSH model would see) or `{ ok: false, text }` (original error). A dropped client aborts the in-flight dispatch; the server's `requestTimeout` is raised to 660 s to cover the 600 s dispatch cap.
- Discovery file: written on plugin start/reload to `~/.dsh/dsh-dispatch/runtime.json` (`pid`, `port`, `url`, `token`, `version`, `startedAt`, `updatedAt`, `tools` snapshot) and removed on close only if the token still matches; `DSH_DISPATCH_NO_UI=1` or `ui:false` starts neither the endpoint nor the file. `DSH_DISPATCH_RUNTIME` overrides the path (tests).
- MCP layer: newline-delimited JSON-RPC 2.0 over stdio with `initialize`, `ping`, `tools/list` (schema snapshot from the discovery file), `tools/call` and `notifications/cancelled`; the discovery file is re-read before every call, with one re-read/retry on 403; when the plugin is unreachable `tools/call` returns an actionable `dsh-dispatch bridge unavailable: …` error.
- Differences from a DSH session: no DSH session context (`exec` carries only `signal`); no DSH job row is recorded (`job_row` is `no-jobs-service`); roles work via `dispatch_model({ role })`, and `<default-roles>` is not injected on the WorkBuddy side.

## Limits

- **No session history.** The request carries exactly the turns passed in `prompt` or `messages`. Tools are opt-in: without `tools` the worker gets one plain turn, with it the loop is bounded by `max_steps` and always ends with a tool-free round.
- **One request per call.** Every call is independent; continuation means passing the turns again.
- **Routes only.** Credentials are never read by this plugin; a route whose credential reference is unset fails in its provider adapter.
- **Advertised models only in the catalog.** A route that does not advertise a catalog still accepts any model id its endpoint serves.
## Pool red line

- Only provider/model pairs enabled on the pool page may be dispatched: auto-selection and an explicit `provider` both pass `assertEnabledTarget`; a disabled entry, an unlisted pair, or an empty pool fails with the enabled targets listed.
- Auto-selection walks every enabled pool entry that lists the model, skips cooling stations, and never falls back to routes outside the pool.
- `dispatch_catalog` marks models with `enabled`; unlisted models render as "[not enabled — pool page]".
- Subagent dispatch still supports tools, presets, and `max_steps` for every enabled pair.

## Outbound throttle

- Every request passes a per-station gate in `lib/throttle.js`: a concurrency cap (default 2) and a 60-second sliding-window RPM cap (default 30). Excess waits in a queue; abort removes the waiter.
- A rate-limit result (429, rate limit, too many requests, quota/TPM/RPM) opens a cooldown on that station: 60 s, doubling per consecutive limit, capped at 15 min. An in-flight success cannot lift a newer cooldown, and a later limit only extends the window.
- Classification and `report()` run while the slot is still held, so a queued request cannot start between a 429 and its cooldown. Adapters that throw instead of yielding a finish error are classified the same way.
- Automatic selection prefers a station that is not cooling; an explicit `provider` still reports the cooldown with its remaining seconds.
- `GET /api/state` exposes limits and a live snapshot; `PUT /api/settings` takes `throttle: { concurrency, rpm }` (1..64 / 1..6000) and applies it live. The pool page badges a cooling station.

## Plugin-owned routes (0.17.0)

- A configured route is carried either by the pool (the host's built-in account transports and pure-configuration providers such as `llm-pi-ai`) or by another plugin that registers it with its own transport, retry policy, account rotation and session affinity. Wrapping the second kind in the pool gate double-schedules it and wrongly rejects model ids when that plugin publishes no GUI catalog.
- Detection runs per route from `ctx.llm.listConfigurableProviders()`, first match wins: a `routePolicy` override in `store.json`; `deepseek-official` / `deepseek-account` → pool (built-in account); a `settingsNs` of `llm-pi-ai` or an equivalent → pool; a loopback `defaultBaseURL` (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`) → plugin; a `settingsNs` carrying `dsh-connect-*` / `workbuddy` / `trae` / `qoder` → plugin; everything else → pool. An undecidable route is never guessed into an exemption.
- A plugin-owned dispatch does not call the pool's `throttle.acquire()`/`report()`, so no pool concurrency slot, RPM window or 429 cooldown applies; the `AbortSignal` still travels; the configured id is accepted both when the advertised catalog is empty **and** when it is non-empty but omits that id (the host's core routing takes unlisted ids; a pool-owned route still refuses one it does not advertise); the request carries `sessionId` (the job row id, else one stable id for the call) and `purpose: 'dispatch'`; and real failures such as a 429 still reach the caller unchanged.
- A speed probe follows the same split: it skips the pool throttle on a plugin-owned route and keeps waiting for/reporting the permit on a pool-owned one.
- The enabled red line is intentionally not exempted: a disabled pair is refused whichever plugin owns it. Exemption means "the pool does not schedule it", not "the operator's disable switch stops working".
- `purpose: 'dispatch'` is not declared in the host's `LlmRequestPurposeMap`; the dispatch relies on the adapter accepting an unknown purpose rather than on a host guarantee.
- `dispatch_catalog` annotates each route and model with `route_owner` (`pool` / `plugin`), `owner_label` and, for plugin-owned routes, `owner_ns`; `dispatch_model` carries the same fields; the pool page shows a 插件自有 badge on the row plus a small source switch.
- `routePolicy: { "<provider>": "pool" | "plugin" }` in `store.json` overrides in both directions and is sanitised on read (unknown keys and other values are dropped, so older or hand-edited files still load). Clearing it returns to the automatic decision; `"pool"` restores the old gate for one route.
- The automatic verdict can be corrected from the UI: each pool row has 自动 / 插件自有 / 号池托管, which writes that same override through `PUT /api/route-owner` (`{ provider, owner: "pool" | "plugin" | null }`, `null` deletes it). The endpoint checks the page token like every other write, validates `provider` (non-empty, ≤200 chars) and `owner`, and merges only that key.
- On a host without `listConfigurableProviders()`, or when it throws, nothing is classified: no annotation, no exemption, and every route keeps the old pool scheduling.

- **Invisible or unreachable tools surface as results.** A requested tool the Session does not list is reported in `tools_missing`; one it lists but cannot execute fails at call time and that error goes back to the worker.

## UI theme and hardening

- The page is restyled around a single token layer (`--bg/--panel/--line/--accent/--s*`): cooler neutral surface, one accent, a 4 px spacing ladder, and card elevation that only appears on hover. Model notes read as a quoted block with an accent rule. The save bar is a translucent sticky layer; focus rings, scrollbars, and reduced-motion handling are explicit. `#pool`, `#models`, `#settings`, and `#tools` deep-link into a tab. `ui/index.html` remains a single self-contained file with no network dependencies.
- Store writes are serialized, use a unique temp file with fsync, and merge field-wise; an unparsable `store.json` is moved aside as `store.json.corrupt-<ts>.json` and reported on stderr instead of being replaced by defaults. Read errors that are not JSON parse failures (EISDIR/EACCES, …) are rethrown as-is: nothing is moved aside and no defaults are substituted. Notes merge per model key, so two open pages cannot overwrite each other.
- `PUT /api/pool` requires an array of at most 200 entries; a malformed body answers 400 instead of clearing the pool.
- Origin checks compare the exact scheme/host/port of the running server; API failures return a generic 500 body with a request id.
- The tool loop verifies every model-chosen tool name against the admitted list before execution, so a name outside `tools` is refused with an error tool result instead of being run.
- The dispatch deadline also covers tool admission and execution; `max_steps`, `max_tokens`, and `timeout_ms` must be integers.
- A relayed DSML stream that mixes complete and truncated calls recovers the trailing call; bare-string parameters are trimmed.
- The notes editor keeps its draft across re-renders, disables the save button while a request is in flight, and rejects a refresh or page close with unsaved edits.
