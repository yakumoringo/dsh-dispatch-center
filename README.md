# dsh-dispatch-center

Send a prompt or a whole conversation to any provider/model route configured in DSH settings, manage the 模型号池 (model pool) that decides which station serves a model, and list the routes that are available.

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

## What it adds

| Surface | Purpose |
| --- | --- |
| `dispatch_catalog` | Lists every configured provider route and the models it advertises. |
| `dispatch_model` | Sends one prompt or a conversation to a chosen route and returns the reply, usage, and timing. `provider` is optional: without it the 模型号池 decides. |
| `dispatch_ui_status` | Reports the Web UI URL and the pool it currently holds. |
| `dispatch_open_ui` | Opens the 模型号池 page in the default browser. |
| `dispatch_permissions` | Lists the tool presets a dispatch can request, with the exact tools each resolves to in this Session. |
| Web UI | `http://127.0.0.1:8791/` — manage the pool by model, sort it by name, toggle stations, edit UI settings, and view or edit the models DSH's settings hold. |

Every dispatch goes through `ctx.llm.stream()` on a hand-built request: it honours the route's endpoint, credential reference, retry policy, and model capability metadata from settings, but it is not an agent-loop request, so this Session's model-selection policy does not apply.

## Dispatcher session mode

The package ships the **调度中心** mode from its [`center/`](center/README.md) subpath (`dsh-dispatch-center/center`): preset id `dispatcher`, roster order 5, declared by the same `dsh.bundle.patch` that mounts `dispatch` at the Host layer, so one `link:` dependency and one bundle entry cover both. A session opened in that mode is a dispatch hub — it splits a goal into verifiable tasks, sends each one through `dispatch_model`, and only reads, checks and reports. The delegation group (`tool-subagent`, `tool-subagent-fork`, `tool-workflow`) is deliberately **not** mounted, so `dispatch_model` is the single delegation path. The preset keeps bash/pwsh/fs because worker tool loops resolve against the session's visible tools (`ctx.tools.schemas(exec?.agent)`), so a session without write tools could only hand out `read` workers. `dispatch_*` tools are registered by this plugin at the Host layer and stay visible in every preset; the mode does not mount it a second time.

## Tool loop and permission presets

`dispatch_model` can hand the worker a bounded tool loop instead of a single turn.
Pass `tools` as a preset name, or as an explicit array of tool names, and the
worker streams, calls those tools, reads their results, and continues until it
answers or hits `max_steps` (default 8, max 8 — the cap was 16 before 0.20.0). The last round always runs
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

### Global dispatch tool allowlist (introduced in 0.18.0)

Set `toolAllow` (for example, `["read", "grep", "glob"]`) to cap which tools any dispatch may use. Set it via `PUT /api/settings` with a `toolAllow` array; `GET /api/state` returns the saved list. Plugin configuration `toolAllow` seeds an empty saved list on startup; to keep the cap disabled across reloads, remove that seed as well. An empty list imposes no extra restriction.

Presets (`none`, `read`, `write`, `full`) are narrowed to the allowed tools. An explicit `tools` array containing a visible, non-forbidden tool outside the allowlist rejects the entire dispatch; invisible tools are skipped and forbidden tools are never admitted. The session sandbox and approval policy still apply. `dispatch_permissions` reports the allowlist and effective count per preset, and successful dispatches include `tools_allowlist` when the list is nonempty.

## 模型号池 and priority

The pool groups stations by **model**, not by site: one model can be served by several provider routes, and the order inside the group is the priority.

- `dispatch_model` with `model` only walks that model's group top-down, skipping disabled stations, and uses the first station that actually advertises that model id. A pool row is a preference, not a promise: a station whose advertised list has no such model is passed over, and a station whose list cannot be read is tried only after every readable one.
- With no matching pool entry (or no station that can serve it) it falls back to the first configured route that advertises the model.
- An explicit `provider` always wins over the pool.

The pool is stored at `~/.dsh/dsh-dispatch/store.json` and reloaded on startup, so ordering survives restarts without rewriting the profile.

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

## Usage

```json
{ "provider": "zzz678", "model": "gpt-6.2-sol", "prompt": "Reply with exactly: pong" }
```

```json
{ "model": "gpt-6.2-sol", "prompt": "Reply with exactly: pong" }
```

For a conversation, pass `messages` instead of `prompt` — oldest turn first:

```json
{
  "model": "gpt-6.2-sol",
  "messages": [
    { "role": "user", "content": "My name is Lin." },
    { "role": "assistant", "content": "Noted, Lin." },
    { "role": "user", "content": "What is my name? Answer with the name only." }
  ]
}
```

`dispatch_model` parameters:

- `model` — model id the route accepts (required).
- `provider` — optional route id; omit to let the pool pick.
- `prompt` — one user turn; or `messages` — the conversation, each entry `{ "role": "user" | "assistant", "content": "text" }`, where `content` may also be an array of `{ "type": "text", "text": "..." }` parts. Give one, never both.
- `system`, `reasoning_effort`, `temperature`, `max_tokens`, `expect`, `timeout_ms` — all optional; `expect` reports `expect_matched`, `timeout_ms` defaults to 120000 and caps at 600000.
- `tools`, `max_steps` — optional; `tools` is a preset (`none`, `read`, `write`, `full`) or an array of tool names, and `max_steps` (1–8, default 8) caps the loop. Without `tools` the call is one plain turn, as before.

The result carries `provider`, `model`, `reply`, `finish_reason`, `elapsed_ms`, optional `usage`, and optional `expect_matched`. With a tool loop it also carries `steps`, `tool_calls`, `tools_used`, and `tools_missing`.

## Web UI

The page starts with the plugin, on loopback only, and holds the page token in the served HTML.

- **号池** — add a model/station pair, drag a row inside its model group to raise or lower its priority, toggle a station off without deleting it, delete a row, then save. Nothing is written until 保存; 还原 drops unsaved edits. **按名称排序** switches the group order between the pool order and the model name (the pool itself keeps its order, so saving is unchanged; dragging is disabled in name order — switch back to 按优先级排序 to raise or lower a row).
_(0.20.0)_ - **模型** — the same models DSH's 设置 → 模型 holds, without leaving the page. **按站点管理** groups the rows by route (station) instead of by model id; the search box filters by model id, display name, description, station or the 设置/目录 source. Each row carries its 设置/目录 source and lets you edit the display name and description (written back to the owning settings namespace, with the revision guard) or enable/disable it on the pool. Rows that only exist in the pool are shown as 目录 and can only be toggled. The tab loads from `GET /api/models` and saves through `PUT /api/models/entry`, so a settings change made in DSH shows up after 刷新. The editor pins the revision it opened on: if the same model was changed elsewhere meanwhile, saving answers 409 and the draft stays in the form instead of overwriting the other edit; a reload (刷新, a tab switch or a toggle) keeps an open editor and its draft, and a toggle during saving never discards text typed after the request started.
- **设置** — auto-open the page at startup, and the preferred port. A port change is reported as `restartRequired` and takes effect on the next DSH start; an occupied port falls back to a random free one for the current run.
- **工具库** — a read-only reference tab: every tool a dispatch can reach, grouped by job and searchable, each row carrying its arguments, a copy-ready example, and a caveat where one matters. The list ships in `ui/tool-library.js` and is served by `GET /api/tools`, so the tab needs no network and no model.

Auto-open fires at most once per host process, so reloading the plugin does not stack tabs. Headless callers (tests, scripts) set `DSH_DISPATCH_NO_UI=1`, or pass `ui: false` in the plugin config, to skip the server entirely.

Every `/api/*` call requires the `x-dispatch-token` header that the page was served with, and the server rejects foreign `Host`/`Origin` values, so another local page cannot read or rewrite the pool.

## Behavior and limits

- Errors are real tool failures: an unknown provider names the configured routes, a terminal `error` finish reports the provider failure code and message, a timeout and a session cancellation are reported separately.
- The request carries no session history: it carries exactly the turns you pass. Tools are opt-in per call via `tools`, and a tool loop is bounded by `max_steps` with a tool-free final round.
- The prompt and reply are visible in the session log, so the dispatched request stays reconstructable.
- The model list is cached for 60 seconds and each listing is bounded to 8 seconds so one unreachable route cannot stall a dispatch.
- No credentials are read or logged by this plugin; provider authentication stays with the provider adapter.
- A requested tool that the Session lists but cannot actually execute (for example an alias only reachable through another path) fails at call time; that error goes back to the worker as a tool result instead of aborting the dispatch.


## Pool red line (0.14.1)

- A dispatch may only use a provider/model pair that is enabled on the 号池 page. Both auto-selection and an explicit `provider` go through `assertEnabledTarget`: a disabled entry, a pair that is not in the pool, and an empty pool all fail with a message naming the enabled targets and pointing at the pool page.
- Auto-selection now considers every enabled pool entry that lists the model (not just the first row), skips cooling stations, and never falls back to routes outside the pool.
- `dispatch_catalog` marks each advertised model with `enabled`; models that are not on the pool are labelled "[not enabled — pool page]" in the rendered list.
- Subagent dispatch is unchanged otherwise: tools, presets, and `max_steps` still work for every enabled pair.

## Plugin-owned routes (0.17.0)

Some configured routes are carried by the pool itself (the host's built-in account
transports, and pure-configuration providers that `llm-pi-ai` moves); others are
registered by another plugin that ships its own transport, retry policy, account
rotation and session-affinity routing. The pool owns the first kind and must not
schedule the second, or the two limiters fight and a plugin that publishes no GUI
catalog gets its model ids rejected.

The decision is made per route from `ctx.llm.listConfigurableProviders()`, first
match wins:

1. an explicit `routePolicy[provider]` override in `store.json`;
2. `deepseek-official` / `deepseek-account` → **号池托管** (built-in account transport);
3. `settingsNs` is a configuration carrier (`llm-pi-ai` and equivalents) → **号池托管**;
4. `defaultBaseURL` is loopback (`127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`) → **插件自有** (the provider is a local shim the plugin owns);
5. `settingsNs` carries a plugin marker (`dsh-connect-*`, or `workbuddy`/`trae`/`qoder`) → **插件自有**;
6. anything else → **号池托管**. An unrecognised route is never guessed into an exemption.

For a route classified **插件自有**, one dispatch:

- does not call the pool's `throttle.acquire()`/`report()`, so no pool concurrency slot, RPM window or 429 cooldown applies — the plugin's adapter owns retries and cooling;
- still passes the `AbortSignal`, so timeout and session cancellation cancel the call as before;
- accepts the configured model id whether the adapter advertises an empty model list **or** a non-empty list that simply does not contain that id: the GUI catalog is a picker, and the host's core routing accepts unlisted model ids (a pool-owned route still refuses an id it does not advertise);
- sends `sessionId` (the dispatch job row's id, or one stable id for the whole call) and `purpose: 'dispatch'`, so the plugin's internal routing and affinity see the dispatch;
- still returns real failures unchanged — a 429 from the route reaches the caller exactly as before. Only the pool scheduler is waived, not the error.
- a speed probe (the read-only latency box and 一键测速) follows the same rule: it skips `throttle.acquire()`/`report()` for a plugin-owned route and keeps them for a pool-owned one, so measuring something the dispatch already bypasses is not blocked by a pool cooldown.

The enabled red line is unchanged on purpose: a pair the 号池 page has disabled is still refused, whichever plugin owns it. Exemption means "the pool does not schedule it", not "the operator's disable switch stops working".

`purpose: 'dispatch'` is not a member the host declares in `LlmRequestPurposeMap`; the dispatch relies on the adapter being permissive about an unknown purpose string rather than on a host guarantee.

`dispatch_catalog` annotates each route and each of its models with `route_owner`
(`pool` / `plugin`), `owner_label` and — for a plugin-owned route — `owner_ns`;
`dispatch_model` carries the same three fields on its result, and the pool page
shows a 插件自有 badge plus a small source switch on such a row (see below).

### Override and fallback

- `store.json` accepts `"routePolicy": { "<provider>": "pool" | "plugin" }`. It is
  optional, empty by default, and sanitised on read: unknown keys and values other
  than those two strings are dropped, so an older or hand-edited file still loads.
- An override beats the automatic decision in both directions: force a plugin
  route back onto the pool gate, or exempt a route the classifier kept.
- Clear `routePolicy` (set it to `{}`) to return to the automatic decision, and
  set a provider back to `"pool"` to restore the old behaviour for that one route.
- On a host without `listConfigurableProviders()`, or one that throws when asked,
  nothing is classified: no annotation is written and every route keeps the pool
  scheduler — exactly the pre-0.17.0 behaviour.
- A classification that lands wrong can be corrected in the UI without editing
  `store.json` by hand: each pool row carries a 自动 / 插件自有 / 号池托管 selector,
  which writes the same override through `PUT /api/route-owner`
  (`{ provider, owner: "pool" | "plugin" | null }`; `null` deletes the override, so
  the row returns to 自动). The endpoint uses the page token like every other write,
  validates `provider` (non-empty string, ≤200 chars) and `owner`, merges only that
  one key, and the row's badge updates as soon as the catalog refetches.

## Per-station price tiers and speed probes (0.16.0)

- Price tier and latency belong to a **station**, not a model: the same model id is often resold by stations of very different cost and speed. Each station row on the pool page therefore carries its own 1–5 star tier (higher stars = more expensive; clicking the current star clears it) and its own read-only speed box.
- A probe on a **plugin-owned** route (see above) skips the pool throttle entirely; a probe on a pool-owned route waits for the permit and reports its verdict exactly as before.
- Both tables are keyed by `provider/model` in `store.json` — `pricing: { "provider/model": 1..5 }` and `speed: { "provider/model": { ms, at } }`. The station is the key, so a sample no longer needs (and no longer stores) a separate `provider` field.
- A 0.15.0 file keyed by model id still loads: a model-wide row is fanned out over every station that serves that model, which reproduces the old behaviour until the operator adjusts each station. A legacy speed row that carries its own `provider` named the station it was actually measured on, so it lands there alone; if that station is gone and the model has only one station left the row still applies, otherwise it is dropped rather than attributed to a host it never touched. Rows whose station no longer exists are dropped on the next write, so removing a station also removes its orphaned rating.
- The speed box is deliberately not editable. Clicking it (or pressing Enter/Space while focused) probes **that station only** — one minimal request, a single-word answer, `maxTokens: 8` — and records time-to-first-token; the probe is abandoned after 30 s. A probe still waits for the station's throttle permit and reports its verdict through the same limiter the dispatch loop uses, so measuring does not bypass the concurrency and RPM limits.
- 一键测速 in the pool toolbar walks every **enabled station** (not every model), one probe at a time, updating each box as it goes; failures are counted and the first error is surfaced in a toast.
- Endpoints: `PUT /api/pricing` `{ provider, model, stars }`, `POST /api/speed-test` `{ provider, model }` and `PUT /api/route-owner` `{ provider, owner }`. An empty `provider` on pricing means "every station of that model" (a 0.15.0 page still open in a tab keeps working); a speed request without a station measures the first enabled one and stores the sample on the station the probe actually reached. Both merge one station key against the freshest store copy.
- Invalid input is refused rather than coerced: stars outside 0..5 or non-integers answer 400, a key without both halves is dropped, speed samples must be 1..600000 ms, and a probe on a station that is not in the pool answers 400/502 with that reason instead of writing a row nothing can display.

## Outbound throttle (0.14.0)

- Every dispatch request now goes through a per-station gate in `lib/throttle.js`: concurrency is capped (default 2), and a 60-second sliding window caps requests per minute (default 30). Excess requests queue instead of firing; an aborted or cancelled dispatch leaves the queue immediately.
- A rate-limit answer (HTTP 429, `rate limit`, `too many requests`, quota/TPM/RPM markers) starts a cooldown for that station: 60 s, doubling on consecutive limits, capped at 15 minutes. A cooldown is never shortened by a request that started earlier, and the next dispatch fails fast with the remaining seconds instead of re-hitting the endpoint.
- Requests are classified and reported while the slot is still held, so the next queued request cannot slip through between a 429 and its cooldown.
- Automatic station selection skips a cooling station when another candidate advertises the model; an explicitly requested provider still reports the cooldown.
- `GET /api/state` returns the limits plus a live per-station snapshot (inflight, waiting, rpmUsed, coolingUntil); `PUT /api/settings` accepts `throttle: { concurrency, rpm }` and applies it without a restart. The settings tab exposes both numbers, and a cooling station shows a badge on the pool page.
- The same http patch is used for both limits: values outside 1..64 (concurrency) or 1..6000 (rpm) are rejected with 400 and never partially written.

## UI theme (0.13.2)

- The page is restyled around a single token layer (`--bg/--panel/--line/--accent/--s*`): cooler neutral surface, one accent, a 4 px spacing ladder, and card elevation that only appears on hover.
- Model notes read as a quoted block with an accent rule, so a group's description scans before its station rows.
- The save bar is a translucent sticky layer; focus rings, scrollbars, and reduced-motion handling are explicit.
- `#pool`, `#settings`, and `#tools` deep-link into a tab, and switching tabs rewrites the hash so a refresh keeps the tab.
- The palette in `ui/index.html` is the only edited surface: `ui/index.html` remains a single self-contained file with no network dependencies.

## Hardening (0.13.1)

- Store writes are serialized, use a unique temp file with fsync, and merge field-wise; an unparsable `store.json` is moved aside as `store.json.corrupt-<ts>.json` and reported on stderr instead of being replaced by defaults. Notes merge per model key, so two open pages cannot overwrite each other.
- `PUT /api/pool` requires an array of at most 200 entries; a malformed body answers 400 instead of clearing the pool.
- Origin checks compare the exact scheme/host/port of the running server; API failures return a generic 500 body with a request id.
- The tool loop verifies every model-chosen tool name against the admitted list before execution, so a name outside `tools` is refused with an error tool result instead of being run.
- The dispatch deadline also covers tool admission and execution; `max_steps`, `max_tokens`, and `timeout_ms` must be integers.
- A relayed DSML stream that mixes complete and truncated calls recovers the trailing call; bare-string parameters are trimmed.
- The notes editor keeps its draft across re-renders, disables the save button while a request is in flight, and rejects a refresh or page close with unsaved edits.

## License

[MIT](./LICENSE) © 2026 yakumoringo
