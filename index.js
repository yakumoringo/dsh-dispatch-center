/**
 * dsh-dispatch — dispatch a one-shot prompt to any provider/model route that is
 * configured in DSH settings, and list the routes that are available.
 *
 * The plugin is deliberately dependency-free: it talks to the runtime through
 * `ctx.llm` (the provider-neutral streaming service) and `ctx.tools` (tool
 * registration), plus the optional `ctx.jobs` service that turns each dispatch
 * into a background-job row — so it keeps loading when the profile's package
 * graph changes. Requests built here are hand-built one-shot requests, not
 * agent-loop requests, so they are not subject to a Session's child
 * model-selection policy; the tool call and its result still land in the
 * session log, which keeps the dispatched prompt and reply reconstructable.
 */

/** Default wall-clock budget for one dispatch, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
/** How long one provider's advertised model list stays cached, in milliseconds. */
const CATALOG_TTL_MS = 60_000
/** A catalog listing must not stall on one unreachable route, in milliseconds. */
const CATALOG_TIMEOUT_MS = 8_000

export const name = 'dsh-dispatch'
export const inject = ['llm', 'tools']

import { createPoolState, normalizePool } from './pool.js'
import { extractDsml } from './lib/dsml.js'
import { classifyRouteOwner, ROUTE_OWNER_PLUGIN, ROUTE_OWNER_POOL } from './lib/route-owner.js'
import { createModelAdmin } from './lib/model-settings.js'
import { createThrottle, ThrottleCoolingError } from './lib/throttle.js'
import { resolveCliRoute, cliTaskText, runCliTransport, cliFailureText } from './lib/cli-transport.js'
import { readStore, sanitizeNotes, sanitizeRoutePolicy, sanitizeToolAllow, updateNote, updatePricing, updateRouteOwner, updateSpeed, writeStore, storePath, runtimePath } from './store.js'
import { startUiServer } from './ui/server.js'
import { applyRoleToMessages, findRole, renderRoleRoster, sanitizeRoles } from './lib/roles.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

/** Per-provider model-list cache: provider route -> { at, models }. */
const catalogCache = new Map()

/** One text content block, the only block kind this plugin renders. */
function textBlock(text) {
  return [{ type: 'text', text }]
}

/** Reject a promise that settles later than `ms`, so a hung route cannot hold the call. */
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    // Not unref'd: the deadline must still fire when the call is the only pending work.
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

/** Read one required non-empty string argument. */
function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`argument "${field}" must be a non-empty string`)
  }
  return value
}

/** Read an optional finite number argument inside a closed range. */
function optionalNumber(value, field, min, max) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`argument "${field}" must be a number`)
  }
  if (value < min || value > max) {
    throw new Error(`argument "${field}" must be between ${min} and ${max}`)
  }
  return value
}

/** Like optionalNumber, but rejects fractions: these arguments count rounds or tokens. */
function optionalInteger(value, field, min, max) {
  const number = optionalNumber(value, field, min, max)
  if (number !== undefined && !Number.isInteger(number)) {
    throw new Error(`argument "${field}" must be an integer`)
  }
  return number
}

/** Race one stage against the dispatch deadline. */
function withDeadline(deadline, work) {
  return Promise.race([work, deadline])
}

/**
 * Normalize one history entry's content into text blocks.
 * A plain string is the common case; an array of text parts is accepted too.
 */
function normalizeContent(content, field) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (Array.isArray(content)) {
    if (content.length === 0) throw new Error(`argument "${field}" must not be an empty array`)
    return content.map((part, index) => {
      if (part === null || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') {
        throw new Error(`argument "${field}[${index}]" must be a { type: "text", text } part`)
      }
      return { type: 'text', text: part.text }
    })
  }
  throw new Error(`argument "${field}" must be a string or an array of text parts`)
}

/**
 * Normalize a caller-supplied conversation into adapter messages.
 * @param messages - the caller's turns, in order.
 * @param source - model identity every assistant turn must carry.
 */
function normalizeHistory(messages, source) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('argument "messages" must be a non-empty array')
  }
  return messages.map((message, index) => {
    const field = `messages[${index}]`
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new Error(`argument "${field}" must be an object with "role" and "content"`)
    }
    const role = message.role
    if (role !== 'user' && role !== 'assistant') {
      throw new Error(`argument "${field}.role" must be "user" or "assistant"`)
    }
    const content = normalizeContent(message.content, `${field}.content`)
    if (role === 'user' && content.every(part => part.text.trim() === '')) {
      throw new Error(`argument "${field}.content" must not be empty for a user turn`)
    }
    return role === 'assistant' ? { role, content, source } : { role, content }
  })
}

/** A failure raised before the stream starts, or by a terminal finish chunk. */
/** Errors and messages that usually mean "slow down", not "this route is broken". */
const RATE_LIMIT_PATTERN = /(?:^|[^0-9])429(?:[^0-9]|$)|rate[ _-]?limit|too many requests|\bquota\b|\btpm\b|\brpm\b/i
const RETRY_AFTER_PATTERN = /retry[- ]?after[^\d]{0,6}(\d+(?:\.\d+)?)\s*(ms|s)?/i

/** Classify one failed request as a rate limit, with the advertised retry delay. */
function classifyRateLimit(failure) {
  const text = failureText(failure)
  if (!RATE_LIMIT_PATTERN.test(text)) return undefined
  let retryAfterMs
  const structured = failure !== null && typeof failure === 'object'
    && typeof failure.retryAfterMs === 'number' && Number.isFinite(failure.retryAfterMs)
    ? failure.retryAfterMs
    : undefined
  if (structured !== undefined) {
    // An adapter that already parsed Retry-After may hand back the delay itself.
    retryAfterMs = Math.max(0, structured)
  } else {
    const match = RETRY_AFTER_PATTERN.exec(text)
    if (match !== null) {
      const value = Number(match[1])
      retryAfterMs = String(match[2] ?? '').toLowerCase() === 'ms' ? Math.max(500, value) : Math.max(1000, value * 1000)
    }
  }
  return { text, retryAfterMs }
}

function failureText(failure) {
  if (failure === undefined || failure === null) return 'unknown failure'
  if (typeof failure === 'string') return failure
  const code = typeof failure.code === 'string' ? failure.code : 'UNKNOWN'
  const message = typeof failure.message === 'string' ? failure.message : ''
  // Adapters often carry the HTTP status outside the message; keep it in the
  // text so a bare 429 still classifies as a rate limit.
  const status = typeof failure.status === 'number' || typeof failure.status === 'string'
    ? String(failure.status)
    : typeof failure.statusCode === 'number' || typeof failure.statusCode === 'string' ? String(failure.statusCode) : ''
  const head = status === '' ? code : `${code} (status ${status})`
  return message === '' ? head : `${head}: ${message}`
}

/**
 * Combine caller cancellation with a wall-clock deadline.
 * @param outer - the tool execution's cancellation signal.
 * @param timeoutMs - the deadline budget in milliseconds.
 */
function createDeadline(outer, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  let abortError
  let rejectDeadline
  const deadline = new Promise((_, reject) => { rejectDeadline = reject })
  // The deadline may lose a race; mark it handled so it never surfaces as unhandled.
  deadline.catch(() => {})
  const onAbort = () => {
    // Cancellation must wake the deadline itself: an adapter that ignores the
    // abort signal would otherwise hold the call until the timeout and report
    // a timeout instead of an abort.
    const error = new Error(`dispatch aborted by the session — ${failureText(outer?.reason)}`)
    error.code = 'DISPATCH_ABORTED'
    abortError = error
    controller.abort(outer?.reason ?? error)
    rejectDeadline(error)
  }
  if (outer?.aborted) onAbort()
  else outer?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`dispatch timed out after ${timeoutMs} ms`))
    rejectDeadline(new Error(`dispatch timed out after ${timeoutMs} ms`))
  }, timeoutMs)
  return {
    signal: controller.signal,
    deadline,
    timedOut: () => timedOut,
    abortError: () => abortError,
    dispose() {
      clearTimeout(timer)
      outer?.removeEventListener?.('abort', onAbort)
    },
  }
}

/**
 * Drain one model stream into text, usage, and the terminal finish reason.
 * Races every read against the deadline so a silent adapter cannot hang the tool.
 */
async function readStream(stream, deadline) {
  const iterator = stream[Symbol.asyncIterator]()
  const deltas = []
  const blocks = []
  const toolCalls = []
  const slots = new Map()
  let usage
  let finish

  /** One accumulating tool call, keyed by the stream block index. */
  const slotFor = (index, id, name) => {
    let slot = slots.get(index)
    if (slot === undefined) {
      slot = { id: '', name: '', arguments: '' }
      slots.set(index, slot)
      toolCalls.push(slot)
    }
    if (slot.id === '' && typeof id === 'string' && id !== '') slot.id = id
    if (slot.name === '' && typeof name === 'string' && name !== '') slot.name = name
    return slot
  }

  try {
    for (;;) {
      const step = await Promise.race([iterator.next(), deadline])
      if (step === undefined || step.done === true) break
      const chunk = step.value
      switch (chunk?.type) {
        case 'text-delta':
          deltas.push(chunk.text)
          break
        case 'reasoning-delta':
          break
        case 'tool-call-delta': {
          const slot = slotFor(chunk.index ?? toolCalls.length, chunk.id, chunk.name)
          if (typeof chunk.argumentsDelta === 'string') slot.arguments += chunk.argumentsDelta
          break
        }
        case 'block-end': {
          const block = chunk.block
          if (block?.type === 'text' && typeof block.text === 'string') {
            // Fallback for adapters that only close blocks without emitting deltas.
            blocks.push(block.text)
          } else if (block?.type === 'tool-call') {
            const slot = slotFor(chunk.index ?? toolCalls.length, block.id, block.name)
            if (slot.arguments === '' && typeof block.arguments === 'string') slot.arguments = block.arguments
          }
          break
        }
        case 'usage':
          usage = chunk.usage
          break
        case 'finish':
          finish = chunk.reason
          break
        default:
          break
      }
      if (finish !== undefined) break
    }
  } finally {
    // Stop an early-bailed producer without waiting on a stuck adapter.
    void Promise.resolve(iterator.return?.()).catch(() => {})
  }
  const native = toolCalls.filter(call => call.id !== '' && call.name !== '')
  // A relay may forward DSML tool syntax as plain text instead of structured
  // calls; recover them here so the loop runs them exactly as usual.
  const parsed = extractDsml(deltas.join('') || blocks.join(''))
  return {
    text: parsed.text,
    usage,
    finish,
    toolCalls: native.length > 0 ? native : parsed.calls,
    viaDsml: native.length === 0 && parsed.calls.length > 0,
  }
}

/** One short line from an error result, for the progress trace. */
function failureDetail(content) {
  const text = Array.isArray(content)
    ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join(' ')
    : typeof content === 'string' ? content : ''
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > 160 ? `${line.slice(0, 157)}…` : line
}

/** Project a provider-neutral usage record into the tool's snake_case value. */
function projectUsage(usage) {
  if (usage === undefined || usage === null) return undefined
  const projected = {}
  if (typeof usage.inputTokens === 'number') projected.input_tokens = usage.inputTokens
  if (typeof usage.outputTokens === 'number') projected.output_tokens = usage.outputTokens
  if (typeof usage.totalTokens === 'number') projected.total_tokens = usage.totalTokens
  if (typeof usage.cacheReadTokens === 'number') projected.cache_read_tokens = usage.cacheReadTokens
  if (typeof usage.cacheWriteTokens === 'number') projected.cache_write_tokens = usage.cacheWriteTokens
  if (typeof usage.reasoningTokens === 'number') projected.reasoning_tokens = usage.reasoningTokens
  return Object.keys(projected).length === 0 ? undefined : projected
}

/** List one provider's advertised models, cached briefly and bounded in time. */
async function listModels(ctx, provider) {
  const cached = catalogCache.get(provider)
  if (cached !== undefined && Date.now() - cached.at < CATALOG_TTL_MS) return cached.models
  const models = await withTimeout(ctx.llm.listModels(provider), CATALOG_TIMEOUT_MS)
  catalogCache.set(provider, { at: Date.now(), models })
  return models
}

/** The model-facing output declaration shared by both tools. */
const dispatchOutput = {
  schema: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      model: { type: 'string' },
      reply: { type: 'string' },
      finish_reason: { type: 'string' },
      elapsed_ms: { type: 'integer' },
      usage: {
        type: 'object',
        properties: {
          input_tokens: { type: 'integer' },
          output_tokens: { type: 'integer' },
          total_tokens: { type: 'integer' },
          cache_read_tokens: { type: 'integer' },
          cache_write_tokens: { type: 'integer' },
          reasoning_tokens: { type: 'integer' },
        },
      },
      model_note: {
        type: 'string',
        description: 'Operator-written note for this model (from the 模型号池 page); present only when one is saved.',
      },
      expect_matched: { type: 'boolean' },
      job_row: {
        type: 'string',
        description: 'Whether this dispatch was registered as a background-job row: "recorded", or "no-jobs-service" when the host composes no job registry.',
      },
      route_owner: {
        type: 'string',
        enum: [ROUTE_OWNER_POOL, ROUTE_OWNER_PLUGIN],
        description: 'Who scheduled this route: "pool" for a route the 模型号池 transports itself, "plugin" for a route whose owning plugin runs its own transport and retry policy. Absent when the host exposes no provider descriptors.',
      },
      owner_label: {
        type: 'string',
        description: 'Human label for route_owner: 号池托管 or 插件自有.',
      },
      owner_ns: {
        type: 'string',
        description: 'The settings namespace of the plugin that owns a plugin-owned route.',
      },
      steps: {
        type: 'integer',
        description: 'Model rounds used when a tool loop ran; omitted for a plain reply.',
      },
      tool_calls: {
        type: 'integer',
        description: 'Tool calls the worker executed during the loop.',
      },
      tools_used: {
        type: 'array',
        items: { type: 'string' },
        description: 'Tool names the loop was allowed to call, in preset order.',
      },
      tools_missing: {
        type: 'array',
        items: { type: 'string' },
        description: 'Requested tools this Session could not see; they were skipped.',
      },
      tools_allowlist: {
        type: 'array',
        items: { type: 'string' },
        description: 'The configured global dispatch tool ceiling, omitted when unrestricted.',
      },
      cli_transport: {
        type: 'boolean',
        description: 'True when this dispatch was handed to the DSH CLI transport instead of ctx.llm.stream.',
      },
      cli_session_id: {
        type: 'string',
        description: 'The DSH headless session id reported by the CLI transport (pass it as session_id to continue).',
      },
      cli_permission_mode: {
        type: 'string',
        description: 'The permission mode passed to the DSH CLI for this dispatch.',
      },
      role: {
        type: 'string',
        description: 'Role name this dispatch ran as, present only when the caller passed "role".',
      },
    },
    required: ['provider', 'model', 'reply', 'finish_reason', 'elapsed_ms'],
    additionalProperties: false,
  },
  render(args, value) {
    const usage = value.usage
    const usageText = usage === undefined
      ? ''
      : ` · in ${usage.input_tokens ?? '?'} / out ${usage.output_tokens ?? '?'} tokens`
    const loopText = value.steps === undefined
      ? ''
      : ` · ${value.steps} step${value.steps === 1 ? '' : 's'}${value.tool_calls === undefined ? '' : ` · ${value.tool_calls} tool calls`}`
    const head = `${value.provider}/${value.model} · ${value.finish_reason} · ${value.elapsed_ms} ms${usageText}${loopText}`
      + (value.route_owner === ROUTE_OWNER_PLUGIN ? ` · ${value.owner_label ?? '插件自有'}（该插件自行调度）` : '')
      + (value.cli_transport === true ? ` · CLI${value.cli_permission_mode ? ` (${value.cli_permission_mode})` : ''}` : '')
      + (value.role === undefined ? '' : ` · 角色 ${value.role}`)
    const mismatch = value.expect_matched === false
      ? `\n\n[the expected text was not found in this reply: ${String(args?.expect ?? '').slice(0, 120)}]`
      : ''
    const note = typeof value.model_note === 'string' && value.model_note !== ''
      ? `\n\n[model note] ${value.model_note}`
      : ''
    return textBlock(`${head}\n\n${value.reply}${mismatch}${note}`)
  },
}

/**
 * Pick the route for a model when the caller named no provider.
 *
 * The 模型号池 order decides first, but a station only wins when it actually advertises the
 * model: a pool entry is a preference, not a promise that the provider accepts that id. A
 * station whose advertised list has no such model is skipped and the next one is tried; a
 * station whose list cannot be read is kept as a last resort, because a failing catalog
 * endpoint says nothing about the chat route itself. When no enabled pool station serves
 * the model, the dispatch fails; it never falls back to routes outside the enabled pool.
 * A plugin-owned route that advertises
 * no models at all is accepted for its configured id: an empty GUI catalog is a statement
 * about the catalog, not about what the route can serve.
 * @param ctx - plugin context.
 * @param state - the in-memory pool.
 * @param model - model id being dispatched.
 */
/** Pool entries the operator left enabled: the only dispatchable targets. */
export function enabledPool(state) {
  return (state?.entries ?? []).filter(entry => entry.enabled !== false)
}

/** Refuse a provider/model pair the 号池 settings do not have enabled. */
export function assertEnabledTarget(state, provider, model) {
  if (enabledPool(state).some(item => item.provider === provider && item.model === model)) return
  const known = enabledPool(state).map(item => `${item.provider}/${item.model}`).join(', ') || 'none'
  throw new Error(
    `model "${provider}/${model}" is not enabled in the 号池 settings; enabled targets: ${known}. `
    + 'Enable it on the pool page (or dispatch an enabled pair).',
  )
}

/**
 * Host-declared descriptors for configurable providers, keyed by route id.
 *
 * `undefined` means this host does not expose `listConfigurableProviders()` (or
 * it threw): no route can be classified, so every route keeps the pool scheduler
 * and nothing gets annotated — exactly the behaviour before 0.17.0. A host that
 * exposes it but omits a provider still yields a map, and that provider falls
 * through the classifier to 号池托管.
 */
export function configurableRoutes(ctx) {
  let listed
  try {
    listed = ctx?.llm?.listConfigurableProviders?.()
  } catch {
    return undefined
  }
  if (!Array.isArray(listed)) return undefined
  const map = new Map()
  for (const item of listed) {
    const id = typeof item?.provider === 'string' ? item.provider.trim() : ''
    if (id !== '') map.set(id, item)
  }
  return map
}

/** Classify one route from host descriptors plus the operator's overrides. */
export function routeOwnerOf(provider, descriptors, routePolicy) {
  return classifyRouteOwner({
    provider,
    descriptor: descriptors?.get(provider),
    hostSupported: descriptors !== undefined,
    routePolicy,
  })
}

/**
 * @param route - optional `{ descriptors, routePolicy }` so a caller that already
 *                read both does not repeat the host call or the store read.
 */
export async function resolveProvider(ctx, state, model, throttle, route = {}) {
  const descriptors = route.descriptors !== undefined ? route.descriptors : configurableRoutes(ctx)
  const routePolicy = route.routePolicy ?? {}
  // Every enabled station that lists this model, in pool order — not just the first row.
  const candidates = (state.entries ?? []).filter(entry => entry.enabled !== false && entry.model === model)
  // A plugin-owned route carries its own cooling: a window recorded here (from a
  // period when the route was pool-scheduled, or by a probe) must not make the
  // pool skip a route it no longer schedules at all.
  const isCooling = provider => routeOwnerOf(provider, descriptors, routePolicy).owner === ROUTE_OWNER_PLUGIN
    ? false
    : (throttle?.view?.(provider)?.coolingUntil ?? 0) > Date.now()
  const notAdvertised = []
  let unknown = undefined
  let coolingPooled = undefined
  // Two passes over the pool: a station that is not cooling is preferred, while a
  // cooling one is only remembered — the configured routes get their chance first.
  for (const pass of ['ready', 'cooling']) {
    for (const entry of candidates) {
      const cooling = isCooling(entry.provider)
      if ((pass === 'ready') === cooling) continue
      try {
        const models = await listModels(ctx, entry.provider)
        // A plugin-owned route schedules itself, and the host's core routing accepts
        // model ids the adapter never announced: the GUI catalog is a picker, not an
        // admission list. So both an empty catalog and one that lists other ids are
        // served here. A pool-owned route keeps the old rule: it must announce the id.
        const pluginOwned = routeOwnerOf(entry.provider, descriptors, routePolicy).owner === ROUTE_OWNER_PLUGIN
        if (pluginOwned || models.some(item => item.id === model)) {
          if (pass === 'ready') return entry.provider
          coolingPooled ??= entry.provider
          continue
        }
        if (pass === 'ready') notAdvertised.push(entry.provider)
      } catch {
        // The station may still serve the model when only its catalog listing is down.
        if (pass === 'ready') unknown ??= entry.provider
      }
    }
  }
  const routes = ctx.llm.listProviders()
  // A station whose listing failed is only worth its last-resort attempt while its route
  // still exists: a pool entry outlives a removed provider, and dispatching into it would
  // fail with a route error instead of naming the model.
  if (unknown !== undefined && routes.some(route => route.id === unknown)) return unknown
  if (coolingPooled !== undefined) return coolingPooled
  if (candidates.length === 0) {
    const known = enabledPool(state).map(item => `${item.provider}/${item.model}`).join(', ') || 'none'
    throw new Error(`model "${model}" is not enabled in the 号池 settings; enabled targets: ${known}`)
  }
  const pooled = notAdvertised.length === 0
    ? ''
    : `; the 模型号池 lists ${notAdvertised.join(', ')} for it, but ${notAdvertised.length === 1 ? 'that provider does' : 'those providers do'} not advertise that model id`
  throw new Error(
    `no configured route serves model "${model}"${routes.length === 0 ? ' (no routes configured)' : ''}${pooled}; `
    + 'add a station that advertises it or pass "provider" explicitly',
  )
}

/** Shorten one dispatch's request text into a row-label preview. */
function dispatchPreview(prompt, history) {
  const turns = Array.isArray(history) ? history : []
  let source = typeof prompt === 'string' ? prompt : ''
  if (source.trim() === '') {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index]
      if (turn?.role !== 'user') continue
      if (typeof turn.content === 'string') {
        source = turn.content
        break
      }
      if (Array.isArray(turn.content)) {
        source = turn.content.map(block => (typeof block?.text === 'string' ? block.text : '')).join(' ')
        break
      }
    }
  }
  const flat = source.replace(/\s+/g, ' ').trim()
  return flat.length > 60 ? flat.slice(0, 57) + '…' : flat
}

/** One-line job label: the route plus the request preview, like a bash command. */
function dispatchLabel({ provider, model, prompt, history, role }) {
  const preview = dispatchPreview(prompt, history)
  const route = provider + ' / ' + model + (role === undefined ? '' : ' · 角色 ' + role)
  return preview === '' ? route : route + ' · ' + preview
}

/** One short terminal reason for a job settlement. */
function jobReason(error) {
  const text = String(error?.message ?? error ?? 'unknown failure').replace(/\s+/g, ' ').trim()
  return text.length > 200 ? text.slice(0, 197) + '…' : text
}

/** Tool names a dispatch may never call: this plugin's own tools, and code mode. */
const DISPATCH_FORBIDDEN_TOOLS = [
  'dispatch_model',
  'dispatch_catalog',
  'dispatch_ui_status',
  'dispatch_open_ui',
  'dispatch_permissions',
  'run_code',
]

/** Tools a read-only worker may call, when this session actually exposes them. */
const DISPATCH_READ_TOOLS = [
  'read',
  'grep',
  'glob',
  'glob_list',
  'web_fetch',
  'web_search',
  'platform_search',
  'multi_search',
  'advanced_search',
  'domain_search',
  'research',
  'cache_search',
  'video_search',
  'weather',
  'free_search_test',
  'ops_inspect_local_file',
  'ops_grep',
  'ops_glob',
  'ops_status',
  'job_list',
  'job_output',
  'context',
  'conversation_search',
  'search_context',
  'memory_search',
  'memory_read_scene',
  'memory_search_graph',
]

/** Extra tools the write preset adds on top of the read preset. */
const DISPATCH_WRITE_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'ops_bash',
  'ops_write_file',
  'ops_edit_file',
  'ops_replace',
  'ops_copy',
  'ops_move',
  'ops_remove',
  'job_kill',
]

/**
 * The permission presets one dispatch may request.
 *
 * A preset is only a tool allowlist: execution still runs through this session's
 * own tool executor, so its sandbox mode and its approval policy decide what a
 * permitted tool may actually do. `allow: null` means "everything visible".
 */
const TOOL_PRESETS = {
  none: {
    summary: 'No tools: one plain reply, the pre-loop behaviour.',
    allow: [],
  },
  read: {
    summary: 'Inspection only: file reads, searches, listings, web fetches, status and job views.',
    allow: DISPATCH_READ_TOOLS,
  },
  write: {
    summary: 'Inspection plus file writes, shell commands and job control.',
    allow: [...DISPATCH_READ_TOOLS, ...DISPATCH_WRITE_TOOLS],
  },
  full: {
    summary: "Every tool this session can see, except this plugin's own dispatch tools and run_code.",
    allow: null,
  },
}

/** The default ceiling on model rounds for one dispatch, including its answer round. */
const DEFAULT_MAX_STEPS = 8

/** The standing instruction a tool-enabled worker runs under. */
const DEFAULT_WORKER_SYSTEM = [
  'You are a background worker dispatched by the DSH model pool.',
  'Use the provided tools when they help; each result comes back to you before you continue.',
  'When you have the answer, reply with plain text and stop calling tools.',
  'Only call tool names listed in the provided schemas; never invent or alias a tool name.',
].join(' ')

/**
 * Resolve the tool allowlist for one dispatch against what this session exposes.
 * @param ctx - the plugin context, for the tools service.
 * @param exec - the tool execution whose Session owns the call.
 * @param spec - a preset name, an explicit array of tool names, or undefined.
 * @param options - `allow` is the configured tool ceiling; an empty list is unrestricted.
 * @returns the selected names and schemas, missing and narrowed names, the ceiling, and a label.
 */
export function resolveDispatchTools(ctx, exec, spec, { allow = [] } = {}) {
  const visible = typeof ctx?.tools?.schemas === 'function' ? ctx.tools.schemas(exec?.agent) : []
  const byName = new Map(visible.map(schema => [schema.name, schema]))
  let requested
  let label
  if (spec === undefined || spec === null) {
    requested = []
    label = 'none'
  } else if (typeof spec === 'string') {
    const preset = Object.hasOwn(TOOL_PRESETS, spec) ? TOOL_PRESETS[spec] : undefined
    if (preset === undefined) {
      throw new Error(
        `unknown tools preset "${spec}"; use one of ${Object.keys(TOOL_PRESETS).join(', ')}, or an array of tool names`,
      )
    }
    requested = preset.allow === null ? visible.map(schema => schema.name) : preset.allow
    label = spec
  } else if (Array.isArray(spec)) {
    requested = spec.map((name, index) => {
      if (typeof name !== 'string' || name.trim() === '') {
        throw new Error(`argument "tools[${index}]" must be a non-empty tool name`)
      }
      return name
    })
    label = requested.length === 0 ? 'none' : requested.join(', ')
  } else {
    throw new Error('argument "tools" must be a preset name or an array of tool names')
  }
  let names = []
  const missing = []
  for (const name of requested) {
    if (DISPATCH_FORBIDDEN_TOOLS.includes(name)) continue
    if (byName.has(name)) {
      if (!names.includes(name)) names.push(name)
    } else if (!missing.includes(name)) {
      missing.push(name)
    }
  }
  let narrowed = []
  if (allow.length > 0) {
    const allowed = new Set(allow)
    narrowed = names.filter(name => !allowed.has(name))
    if (Array.isArray(spec) && narrowed.length > 0) {
      const preview = allow.length > 20 ? [...allow.slice(0, 20), '…'] : allow
      throw new Error(`tools ${JSON.stringify(narrowed)} are outside the dispatch tool allowlist (allowed: ${preview.join(', ')})`)
    }
    names = names.filter(name => allowed.has(name))
  }
  return { label, names, missing, schemas: names.map(name => byName.get(name)), allow, narrowed }
}

/** Sum two provider-neutral usage records, keeping the fields either one carries. */
function addUsage(total, next) {
  if (next === undefined || next === null) return total
  const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
  const merged = { ...(total ?? {}) }
  for (const field of fields) {
    if (typeof next[field] === 'number') merged[field] = (merged[field] ?? 0) + next[field]
  }
  return merged
}

/**
 * Register one dispatch as a background-job row on the calling Session.
 *
 * The runtime writes the job/registered and job/settled events itself and owns
 * the row's identity, lifecycle and output ring, so nothing here appends session
 * events by hand — hand-written catalog rows are what made stored sessions
 * corrupt. The row shows up in the session's job list the way a background bash
 * command does, and this producer settles it when the reply arrives or the call
 * fails.
 */
function startDispatchJob(ctx, exec, request) {
  let registry
  try {
    registry = typeof ctx?.get === 'function' ? ctx.get('jobs') : undefined
  } catch {
    registry = undefined
  }
  const owner = exec?.agent?.id
  if (registry === undefined || typeof registry.start !== 'function' || owner === undefined) return undefined

  let handle
  let id
  let resolveDone
  let settled = false
  const done = new Promise((resolve) => { resolveDone = resolve })
  const controller = new AbortController()
  const toolCall = exec?.callId === undefined
    ? undefined
    : { callId: exec.callId, rootCallId: exec.rootCallId ?? exec.callId }

  try {
    id = registry.start({
      kind: 'dispatch',
      label: dispatchLabel(request),
      owner,
      ...toolCall === undefined ? {} : { toolCall },
      run(job) {
        handle = job
        job.updateProgress('starting')
        return {
          cancel(reason) {
            controller.abort(new Error(typeof reason === 'string' && reason !== '' ? reason : 'killed'))
          },
          done,
        }
      },
    })
    // Hold a live waiter while the call runs. The registry then reports this
    // settlement as `awaited`, so the controller does not deliver a second
    // completion notice for a result this tool call already carries — the row
    // itself stays in the job list, exactly like a finished background command.
    void Promise.resolve(registry.wait(id, 3_600_000, owner)).catch(() => {})
  } catch {
    return undefined
  }

  return {
    id,
    signal: controller.signal,
    progress(line) {
      if (settled) return
      try { handle?.updateProgress(line) } catch {}
    },
    append(text) {
      if (settled || text === '') return
      try { handle?.append(text) } catch {}
    },
    settle(status, detail) {
      if (settled) return
      settled = true
      try { resolveDone(detail === undefined ? { status } : { status, detail }) } catch {}
    },
  }
}

/** The dispatch tool: one hand-built one-shot request to a chosen route. */
export function dispatchModelTool(ctx, state, throttle) {
  return {
    name: 'dispatch_model',
    description: [
      'Send a prompt, or a whole conversation, to a provider/model route configured in DSH settings and return its reply.',
      'Pass "role" (a role name from the 默认角色分配 page of the 模型号池 UI) to dispatch as that default role: the role supplies provider and model, and its duty and short prompt are prepended to the worker prompt; omit provider/model, or repeat the role\'s own pair.',
      'Use dispatch_catalog first to learn the configured provider ids and model ids.',
      'Only pairs enabled on the 号池 page may be dispatched; a disabled or unlisted pair is refused.',
      'Give either "prompt" for one user turn or "messages" for multi-turn history, never both.',
      'The call is a separate request that carries only the turns you pass, and it is not routed through this session\'s model selection.',
      'Pass "tools" to run a bounded tool loop first: a preset ("read", "write", "full") or an explicit array of tool names;',
      'the worker then streams, calls those tools through this session\'s own executor and approval policy, and answers when it stops calling them.',
      'Providers configured under store.cli.providers (with cli.enabled=true) instead run the DSH CLI headless agent: that mode requires an explicit tools preset ("read", "write", "full") mapped to CLI permission modes, is a full CLI agent rather than a tool-less request, does not run this plugin\'s tool loop, and rejects omitted/"none" tools, temperature/max_tokens/reasoning_effort/max_steps and explicit tools arrays.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description: 'Optional role name from the 默认角色分配 page. The role supplies provider and model, and its duty and short prompt are prepended to the worker prompt; omit provider and model, or repeat the role\'s own pair.',
        },
        provider: {
          type: 'string',
          description: 'Optional provider route id from settings. Omit it to let the 模型号池 pick the most preferred enabled station that serves this model; when no enabled pool station serves it, the dispatch fails rather than falling back to a route outside the pool.',
        },
        model: {
          type: 'string',
          description: 'Model id the route accepts, for example gpt-6.2-sol.',
        },
        prompt: {
          type: 'string',
          description: 'One user turn. Use this or "messages" — never both. This prompt is the whole conversation unless "messages" is given.',
        },
        messages: {
          type: 'array',
          description: 'Multi-turn conversation to continue, oldest first. Use this or "prompt" — never both. Each entry is { role: "user" | "assistant", content: "text" }; content may also be an array of { type: "text", text } parts.',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              content: {
                description: 'Message text, or an array of { type: "text", text } parts.',
                oneOf: [
                  { type: 'string' },
                  {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        type: { type: 'string', enum: ['text'] },
                        text: { type: 'string' },
                      },
                      required: ['type', 'text'],
                      additionalProperties: false,
                    },
                  },
                ],
              },
            },
            required: ['role', 'content'],
            additionalProperties: false,
          },
        },
        system: { type: 'string', description: 'Optional system prompt placed ahead of the prompt.' },
        reasoning_effort: {
          type: 'string',
          description: 'Optional adapter-owned reasoning effort id; omit to use the route default.',
        },
        temperature: { type: 'number', description: 'Optional sampling temperature between 0 and 2.' },
        max_tokens: { type: 'integer', description: 'Optional output token cap; omit to use the route default.' },
        expect: {
          type: 'string',
          description: 'Optional text the reply must contain; the result reports expect_matched.',
        },
        timeout_ms: {
          type: 'integer',
          description: `Optional wall-clock budget in milliseconds (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}).`,
        },
        tools: {
          description: 'Optional permission preset, or an explicit array of tool names, for a tool loop before the answer. Presets: "none" (no tools, direct transport only), "read" (inspect only), "write" (inspect, write, shell), "full" (every visible tool except this plugin\'s own and run_code). CLI transport requires "read", "write" or "full" and runs a full CLI agent. A requested tool the Session cannot see is skipped and reported in tools_missing. If a global dispatch tool allowlist is configured, presets are narrowed to it and explicit lists containing visible, non-forbidden tools outside it are rejected.',
          oneOf: [
            { type: 'string', enum: ['none', 'read', 'write', 'full'] },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        max_steps: {
          type: 'integer',
          minimum: 1,
          maximum: DEFAULT_MAX_STEPS,
          description: `Optional ceiling on model rounds for the tool loop, including the final answer round (default ${DEFAULT_MAX_STEPS}, max ${DEFAULT_MAX_STEPS}). The last round always runs without tools so the worker has to answer.`,
        },
        session_id: {
          type: 'string',
          description: 'CLI transport only: adopt this persisted DSH headless session id (passed as --session-id). The session must belong to the same cwd/profile.',
        },
      },
      // No top-level required: a call names either "model" or "role" (the role
      // supplies the model); execute() refuses a call that names neither.
      additionalProperties: false,
    },
    output: dispatchOutput,
    isConcurrencySafe: () => true,
    presentCall(args) {
      const role = typeof args?.role === 'string' && args.role.trim() !== '' ? args.role.trim() : undefined
      const model = typeof args?.model === 'string' ? args.model : (role ?? 'a configured model')
      const route = typeof args?.provider === 'string' ? `${args.provider}/${model}` : model
      const prompt = typeof args?.prompt === 'string' ? args.prompt.replace(/\s+/g, ' ').slice(0, 80) : undefined
      const turns = Array.isArray(args?.messages) ? args.messages.length : undefined
      const rawInput = turns === undefined ? prompt : `${turns} messages`
      return { card: 'generic', title: `Dispatch to ${route}`, kind: 'execute', rawInput }
    },
    async execute(args, exec) {
      const roleName = args?.role === undefined ? undefined : requireString(args.role, 'role')
      const explicitProvider = args?.provider === undefined ? undefined : requireString(args.provider, 'provider').trim()
      // Read the overrides once: route selection and the scheduling decision must
      // see the same table, and a store read is cheap next to a model round.
      // Fail closed when the store cannot be read: the stored tool allowlist is
      // a hard cap, so an unreadable store must not be mistaken for "no cap".
      // This runs before the job and deadline exist, so nothing is left behind.
      let stored
      try {
        stored = await readStore()
      } catch (error) {
        throw new Error(
          `cannot read the model-pool settings, so the dispatch tool allowlist is unknown; dispatch refused: ${error?.message ?? error}`,
        )
      }
      const routePolicy = sanitizeRoutePolicy(stored?.routePolicy)
      const descriptors = configurableRoutes(ctx)
      // A role fixes its own station and model: a conflicting explicit value is
      // refused rather than silently overridden, so the log says what ran.
      const roles = sanitizeRoles(stored?.roles)
      const role = roleName === undefined ? undefined : findRole(roles, roleName)
      if (roleName !== undefined && role === undefined) {
        const available = roles.map(item => item.name).join(', ') || 'none'
        throw new Error(`unknown role "${roleName}"; available roles: ${available}`)
      }
      const explicitModel = args?.model === undefined ? undefined : requireString(args.model, 'model').trim()
      if (role === undefined && explicitModel === undefined) {
        throw new Error('argument "model" must be a non-empty string (or pass "role")')
      }
      if (role !== undefined && explicitModel !== undefined && explicitModel !== role.model) {
        throw new Error(`role "${role.name}" binds model "${role.model}"; conflicting explicit model "${explicitModel}"`)
      }
      if (role !== undefined && explicitProvider !== undefined && explicitProvider !== role.provider) {
        throw new Error(`role "${role.name}" binds provider "${role.provider}"; conflicting explicit provider "${explicitProvider}"`)
      }
      const model = explicitModel ?? role.model
      const provider = explicitProvider ?? role?.provider ?? (await resolveProvider(ctx, state, model, throttle, { descriptors, routePolicy }))
      // Red line: a dispatch may only use a pair the 号池 settings have enabled.
      assertEnabledTarget(state, provider, model)
      // Who schedules this route: the pool wraps the routes it transports itself; a
      // route registered by another plugin ships its own transport, retry policy and
      // account rotation, so that plugin schedules the call instead.
      const owner = routeOwnerOf(provider, descriptors, routePolicy)
      const pooled = owner.owner === ROUTE_OWNER_POOL
      const prompt = args?.prompt === undefined ? undefined : requireString(args.prompt, 'prompt')
      const history = args?.messages === undefined
        ? undefined
        : normalizeHistory(args.messages, { kind: 'model', provider, model })
      if ((prompt === undefined) === (history === undefined)) {
        throw new Error('give exactly one of "prompt" (one user turn) or "messages" (a conversation)')
      }
      const bareMessages = history ?? [{ role: 'user', content: textBlock(prompt) }]
      if (role !== undefined && !bareMessages.some(message => message.role === 'user')) {
        throw new Error(`role "${role.name}" needs at least one user turn in "messages" so its duty and prompt can be applied`)
      }
      // The role's duty and short prompt travel ahead of the first user turn;
      // the raw prompt stays as it was for the job label and the row preview.
      const messages = role === undefined ? bareMessages : applyRoleToMessages(role, bareMessages)
      const system = args?.system === undefined ? undefined : requireString(args.system, 'system')
      const reasoningEffort = args?.reasoning_effort === undefined
        ? undefined
        : requireString(args.reasoning_effort, 'reasoning_effort')
      const temperature = optionalNumber(args?.temperature, 'temperature', 0, 2)
      const maxTokens = optionalInteger(args?.max_tokens, 'max_tokens', 1, 1_000_000)
      const expect = args?.expect === undefined ? undefined : requireString(args.expect, 'expect')
      const timeoutMs = optionalInteger(args?.timeout_ms, 'timeout_ms', 1_000, MAX_TIMEOUT_MS) ?? DEFAULT_TIMEOUT_MS

      const routes = ctx.llm.listProviders()
      if (!routes.some(route => route.id === provider)) {
        const known = routes.map(route => `${route.id} (${route.name})`).join(', ') || 'none'
        throw new Error(`provider route "${provider}" is not configured; configured routes: ${known}`)
      }

      const cliRoute = resolveCliRoute(stored?.cli, provider)
      if (cliRoute !== undefined) {
        if (Array.isArray(args?.tools)) {
          throw new Error('CLI transport does not support an explicit tools array; use tools: "read", "write" or "full"')
        }
        if (args?.tools === undefined || args.tools === 'none') {
          throw new Error('CLI transport runs a full CLI agent with tools and cannot guarantee a tool-less dispatch; pass tools: "read", "write" or "full", or use direct transport for tools "none"/omitted')
        }
        const preset = args.tools
        if (!Object.prototype.hasOwnProperty.call(cliRoute.permissionModes, preset)) {
          throw new Error(`CLI transport does not support tools preset "${preset}"`)
        }
        if (reasoningEffort !== undefined) throw new Error('CLI transport does not support "reasoning_effort"')
        if (temperature !== undefined) throw new Error('CLI transport does not support "temperature"')
        if (maxTokens !== undefined) throw new Error('CLI transport does not support "max_tokens"')
        if (args?.max_steps !== undefined) throw new Error('CLI transport does not support "max_steps"')
        if ((stored?.toolAllow ?? []).length > 0) {
          throw new Error('CLI transport cannot enforce the global dispatch tool allowlist; clear toolAllow or use direct dispatch')
        }
        const cliSessionArg = args?.session_id === undefined ? undefined : requireString(args.session_id, 'session_id')
        const permissionMode = cliRoute.permissionModes[preset]
        const task = cliTaskText(messages, system)
        const cliStartedAt = Date.now()
        const cliJob = startDispatchJob(ctx, exec, { provider, model, prompt, history: args?.messages, role: role?.name })
        // The deadline wakes for either cancellation source, including a cancelled
        // job row whose adapter ignores AbortSignal.
        const cliOuter = cliJob === undefined
          ? exec.signal
          : exec.signal === undefined ? cliJob.signal : AbortSignal.any([exec.signal, cliJob.signal])
        const cliGate = createDeadline(cliOuter, timeoutMs)
        const cliSignal = cliGate.signal
        cliJob?.progress(`waiting for the CLI agent · ${permissionMode}`)
        let cliRelease
        let cliReported = false
        const reportCli = outcome => {
          if (!pooled || cliReported) return
          cliReported = true
          throttle.report(provider, outcome)
        }
        try {
          // A signal cancelled before the gate was built must not spawn a CLI.
          if (cliGate.abortError() !== undefined) throw cliGate.abortError()
          if (pooled) {
            try {
              cliRelease = await throttle.acquire(provider, { signal: cliSignal })
            } catch (error) {
              if (error instanceof ThrottleCoolingError) {
                throw new Error(`${provider} is cooling down after a rate limit — retry in ${Math.max(1, Math.ceil(error.retryAfterMs / 1000))} s`)
              }
              if (cliGate.timedOut()) throw new Error(`dispatch timed out after ${timeoutMs} ms`)
              if (cliJob?.signal?.aborted === true) throw new Error('CLI dispatch aborted by the session')
              throw error
            }
          }
          let result
          try {
            result = await runCliTransport({
              provider, model, route: cliRoute, task, permissionMode, sessionId: cliSessionArg, signal: cliSignal,
            })
          } catch (error) {
            reportCli({ ok: false })
            if (error?.code === 'CLI_TERMINATION_FAILED') throw error
            if (cliGate.timedOut()) throw new Error(`dispatch timed out after ${timeoutMs} ms`)
            if (cliJob?.signal?.aborted === true) throw new Error('CLI dispatch aborted by the session')
            throw error
          }
          if (result.finish?.kind === 'error') {
            const limited = classifyRateLimit(result.finish.failure ?? cliFailureText(result.finish))
            reportCli(limited === undefined ? { ok: false } : { rateLimited: true, retryAfterMs: limited.retryAfterMs })
            throw new Error(`CLI dispatch failed — ${cliFailureText(result.finish)}`)
          }
          if (result.finish?.kind === 'aborted') {
            if (cliGate.timedOut()) throw new Error(`dispatch timed out after ${timeoutMs} ms`)
            throw new Error('CLI dispatch aborted by the session')
          }
          const reply = result.text.trim()
          const trace = Array.isArray(result.trace) ? result.trace : []
          if (reply === '' && trace.length === 0) {
            throw new Error(`CLI dispatch returned no text (finish: ${result.finish?.kind ?? 'none'})`)
          }
          const value = {
            provider,
            model,
            ...(role === undefined ? {} : { role: role.name }),
            reply: reply === ''
              ? [`(no text answer after ${result.toolCalls} tool call${result.toolCalls === 1 ? '' : 's'}; trace follows)`, ...trace].join('\n')
              : reply,
            finish_reason: result.finish?.kind ?? 'unknown',
            elapsed_ms: Date.now() - cliStartedAt,
            cli_transport: true,
            cli_permission_mode: permissionMode,
          }
          if (result.sessionId !== undefined) value.cli_session_id = result.sessionId
          const projected = projectUsage(result.usage)
          if (projected !== undefined) value.usage = projected
          if (result.steps > 0) value.steps = result.steps
          if (result.toolCalls > 0) value.tool_calls = result.toolCalls
          if (result.toolNames.length > 0) value.tools_used = result.toolNames
          if (expect !== undefined) value.expect_matched = reply.includes(expect)
          value.job_row = cliJob === undefined ? 'no-jobs-service' : 'recorded'
          annotateOwner(value, owner)
          const note = sanitizeNotes((await readStore().catch(() => null))?.notes)[model]
          if (note !== undefined) value.model_note = note
          for (const line of trace) cliJob?.append(line)
          cliJob?.append(value.reply)
          reportCli({ ok: true })
          cliJob?.settle('completed', `${value.elapsed_ms} ms · ${permissionMode} · ${value.reply.length} 字`)
          return value
        } catch (error) {
          reportCli({ ok: false })
          cliJob?.settle(cliJob?.signal?.aborted === true ? 'killed' : 'failed', jobReason(error))
          throw error
        } finally {
          cliRelease?.()
          cliGate.dispose()
        }
      }

      if (args?.session_id !== undefined) {
        throw new Error('"session_id" is only supported by the CLI transport')
      }

      // Parameter validation happens before the job and deadline exist, so a bad
      // "tools"/"max_steps" cannot leave a registered job that never settles.
      const selection = resolveDispatchTools(ctx, exec, args?.tools, { allow: stored?.toolAllow })
      const useTools = selection.schemas.length > 0
      // One dispatch is a bounded batch: eight rounds is the ceiling, and a
      // caller asking for more is told to split the job instead.
      const maxSteps = optionalInteger(args?.max_steps, 'max_steps', 1, DEFAULT_MAX_STEPS) ?? DEFAULT_MAX_STEPS

      const startedAt = Date.now()
      const job = startDispatchJob(ctx, exec, { provider, model, prompt, history: args?.messages, role: role?.name })
      // The deadline wakes for either cancellation source, including a cancelled
      // job row whose adapter ignores AbortSignal.
      const outer = job === undefined
        ? exec.signal
        : exec.signal === undefined ? job.signal : AbortSignal.any([exec.signal, job.signal])
      const gate = createDeadline(outer, timeoutMs)
      const signal = gate.signal
      // One stable affinity id for the whole dispatch. The job row already has one;
      // a plugin-owned adapter derives its session affinity from this field, so it
      // must not change between rounds.
      // The fallback needs entropy too: two dispatches started in the same
      // millisecond without a jobs service would otherwise share one affinity.
      const sessionId = job?.id ?? `dispatch-${startedAt.toString(36)}-${randomUUID().slice(0, 8)}`
      const systemText = system === undefined && useTools ? DEFAULT_WORKER_SYSTEM : system

      // One admission covers exactly one batch, so every batch asks for a fresh
      // tool set: a disposed admission would hide conditionally admitted tools
      // and a name that worked one round earlier would come back "unknown tool".
      const resolveToolSet = async () => {
        if (!useTools || typeof ctx.tools.resolve !== 'function') return undefined
        try {
          return await ctx.tools.resolve({
            agent: exec.agent,
            modelSelection: {
              provider,
              model,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            },
            signal,
          })
        } catch {
          return undefined
        }
      }
      const conversation = [...messages]
      let steps = 0
      let toolCalls = 0
      const trace = []
      let text = ''
      let finish
      let usage

      const callArguments = calls => calls.map(call => ({
        type: 'tool-call',
        id: call.id,
        name: call.name,
        arguments: call.arguments === '' ? '{}' : call.arguments,
      }))

      job?.progress(useTools ? `waiting for the route · tools: ${selection.label}` : 'waiting for the route')
      try {
        for (let round = 1; round <= maxSteps; round += 1) {
          // A signal cancelled before the gate was built must not start a request.
          if (gate.abortError() !== undefined) throw gate.abortError()
          if (gate.timedOut()) throw new Error(`dispatch timed out after ${timeoutMs} ms`)
          // The final round always omits tools, so the worker has to answer instead
          // of asking for another call it cannot run.
          const admitTools = useTools && round < maxSteps
          job?.progress(useTools
            ? `step ${round}/${maxSteps} · ${admitTools ? 'model + tools' : 'final answer'}`
            : 'waiting for the answer')
          const request = { provider, model, messages: conversation, signal }
          if (systemText !== undefined) request.system = systemText
          if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort
          if (temperature !== undefined) request.temperature = temperature
          if (maxTokens !== undefined) request.maxTokens = maxTokens
          if (admitTools) request.tools = selection.schemas
          // A plugin-owned adapter routes by session and tags its own traffic; the
          // pool scheduler leaves those fields alone on the routes it transports.
          if (!pooled) {
            request.sessionId = sessionId
            request.purpose = 'dispatch'
          }
          let release
          if (pooled) {
            try {
              release = await throttle.acquire(provider, { signal })
            } catch (error) {
              if (error instanceof ThrottleCoolingError) {
                throw new Error(`${provider} is cooling down after a rate limit — retry in ${Math.max(1, Math.ceil(error.retryAfterMs / 1000))} s`)
              }
              throw error
            }
          }
          // Classify and report while the permit is still held: releasing first would
          // let the next queued request through before the 429 cooling takes effect.
          // reportOnce guards the catch path, which would otherwise report twice if
          // report() itself threw. A plugin-owned route is never reported: its own
          // adapter owns retries and cooling, and the pool must not double-count it.
          let reported = false
          const reportOnce = outcome => {
            if (!pooled || reported) return
            reported = true
            throttle.report(provider, outcome)
          }
          let read
          try {
            read = await readStream(ctx.llm.stream(request), gate.deadline)
            if (read.finish?.kind === 'error') {
              const limited = classifyRateLimit(read.finish.failure)
              if (limited !== undefined) reportOnce({ rateLimited: true, retryAfterMs: limited.retryAfterMs })
              else reportOnce({ ok: false })
            } else if (read.finish === undefined
              ? !signal.aborted && read.text.trim() !== ''
              : read.finish.kind !== 'aborted') {
              // A clean EOF without a finish chunk still counts as a successful round.
              reportOnce({ ok: true })
            }
          } catch (error) {
            // Some adapters reject instead of yielding finish.error; treat it the same.
            const limited = classifyRateLimit(error)
            if (limited !== undefined) reportOnce({ rateLimited: true, retryAfterMs: limited.retryAfterMs })
            else reportOnce({ ok: false })
            throw error
          } finally {
            release?.()
          }
          steps = round
          finish = read.finish
          usage = addUsage(usage, read.usage)
          text = read.text.trim()
          if (read.viaDsml === true) job?.append('▸ relayed DSML text recovered into tool calls')
          if (read.finish?.kind === 'error' || read.finish?.kind === 'aborted') break
          const calls = admitTools ? read.toolCalls : []
          if (calls.length === 0) break

          const assistantContent = []
          if (text !== '') assistantContent.push({ type: 'text', text })
          for (const block of callArguments(calls)) assistantContent.push(block)
          conversation.push({
            role: 'assistant',
            source: { kind: 'model', provider, model },
            content: assistantContent,
          })
          job?.progress(`step ${round}/${maxSteps} · running ${calls.length} tool${calls.length === 1 ? '' : 's'}`)

          // The model's own names go through the same admission list: a tool
          // that was never offered must not run just because the model asked.
          const refused = calls.filter(call => !selection.names.includes(call.name))
          const admitted = calls.filter(call => selection.names.includes(call.name))
          // Only admitted calls reach the executor; a refused name is not an
          // executed tool call.
          toolCalls += admitted.length
          const batchResults = []
          for (const call of refused) {
            batchResults.push({
              callId: call.id,
              result: { content: textBlock(`tool "${call.name}" is not admitted in this dispatch`), isError: true },
            })
          }
          let batch
          if (admitted.length > 0) {
            let batchSet
            const pendingTools = resolveToolSet()
            try {
              batchSet = await withDeadline(gate.deadline, pendingTools)
              batch = await withDeadline(gate.deadline, ctx.tools.execute({
                calls: callArguments(admitted),
                signal,
                ...(exec.agent === undefined ? {} : { agent: exec.agent }),
                ...(batchSet === undefined ? {} : { toolSet: batchSet }),
              }))
            } finally {
              // One admission per batch: the step's tool set is not reusable.
              // A late admission that lost the deadline race is disposed when it
              // finally arrives, so a timeout cannot leak it.
              if (batchSet !== undefined) batchSet?.dispose?.()
              else void pendingTools.then(set => set?.dispose?.(), () => {}).catch(() => {})
            }
            batchResults.push(...batch.results)
          }
          const answered = new Set(batchResults.map(item => item.callId))
          for (const call of calls) {
            if (answered.has(call.id)) continue
            batchResults.push({ callId: call.id, result: { content: textBlock('no result for this call'), isError: true } })
          }
          const concluded = batch?.concluded === true
          for (const item of batchResults) {
            conversation.push({
              role: 'tool',
              source: { kind: 'tool', callId: item.callId },
              toolCallId: item.callId,
              content: item.result.content,
              isError: item.result.isError === true,
            })
            const name = calls.find(call => call.id === item.callId)?.name ?? 'tool'
            const failed = item.result.isError === true
            const detail = failed ? failureDetail(item.result.content) : ''
            const line = `▸ ${name} ${failed ? '✗' : '✓'}${detail === '' ? '' : ` — ${detail}`}`
            trace.push(line)
            job?.append(line)
          }
          if (concluded === true) break
        }
      } catch (error) {
        job?.settle(job?.signal?.aborted === true ? 'killed' : 'failed', jobReason(error))
        throw error
      } finally {
        gate.dispose()
      }

      try {
        if (finish?.kind === 'error') {
          throw new Error(`model request failed — ${failureText(finish.failure)}`)
        }
        if (finish?.kind === 'aborted') {
          if (gate.timedOut()) throw new Error(`dispatch timed out after ${timeoutMs} ms`)
          throw new Error(`dispatch aborted by the session — ${failureText(finish.failure)}`)
        }
        // A worker that spent its rounds on tools but never wrote an answer still
        // returns its trace, so the work is visible instead of being thrown away.
        const reply = text === '' && trace.length > 0
          ? [`(no text answer after ${toolCalls} tool call${toolCalls === 1 ? '' : 's'}; trace follows)`, ...trace].join('\n')
          : text
        if (reply === '') {
          throw new Error(`model returned no text (finish: ${finish?.kind ?? 'none'})`)
        }

        const projected = projectUsage(usage)
        const value = {
          provider,
          model,
          ...(role === undefined ? {} : { role: role.name }),
          reply,
          finish_reason: finish?.kind ?? 'unknown',
          elapsed_ms: Date.now() - startedAt,
        }
        if (projected !== undefined) value.usage = projected
        if (useTools) {
          value.steps = steps
          value.tools_used = selection.names
          if (toolCalls > 0) value.tool_calls = toolCalls
        }
        // Report missing tools even when none of them was visible: that is exactly
        // when the caller most needs to know the requested tools were not granted.
        if (selection.missing.length > 0) value.tools_missing = selection.missing
        if (selection.allow.length > 0) value.tools_allowlist = selection.allow
        const note = sanitizeNotes((await readStore().catch(() => null))?.notes)[model]
        if (note !== undefined) value.model_note = note
        if (expect !== undefined) value.expect_matched = reply.includes(expect)
        value.job_row = job === undefined ? 'no-jobs-service' : 'recorded'
        annotateOwner(value, owner)
        job?.append(reply)
        job?.settle(
          'completed',
          `${value.elapsed_ms} ms${useTools ? ` · ${steps} step${steps === 1 ? '' : 's'} · ${toolCalls} tool calls` : ''} · ${reply.length} 字`,
        )
        return value
      } catch (error) {
        job?.settle(job?.signal?.aborted === true ? 'killed' : 'failed', jobReason(error))
        throw error
      }
    },
  }
}

/** The catalog tool: configured routes and the models each one advertises. */
const catalogParameters = {
  type: 'object',
  properties: {
    provider: {
      type: 'string',
      description: 'Optional route id to inspect; omit to list every configured route.',
    },
    refresh: {
      type: 'boolean',
      description: 'Re-read the advertised model lists instead of using the short-lived cache.',
    },
  },
  additionalProperties: false,
}

const catalogOutput = {
  schema: {
    type: 'object',
    properties: {
      providers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            provider: { type: 'string' },
            name: { type: 'string' },
            error: { type: 'string' },
            // Present only when the host exposes provider descriptors and the
            // route could be classified; absent means "treated as 号池托管".
            route_owner: { type: 'string', enum: [ROUTE_OWNER_POOL, ROUTE_OWNER_PLUGIN] },
            owner_label: { type: 'string' },
            owner_ns: { type: 'string' },
            models: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  name: { type: 'string' },
                  description: { type: 'string' },
                  note: { type: 'string' },
                  enabled: { type: 'boolean' },
                  route_owner: { type: 'string', enum: [ROUTE_OWNER_POOL, ROUTE_OWNER_PLUGIN] },
                  owner_label: { type: 'string' },
                  owner_ns: { type: 'string' },
                },
                required: ['id'],
                additionalProperties: false,
              },
            },
          },
          required: ['provider'],
          additionalProperties: false,
        },
      },
    },
    required: ['providers'],
    additionalProperties: false,
  },
  render(_args, value) {
    const lines = value.providers.map(entry => {
      const suffix = entry.route_owner === ROUTE_OWNER_PLUGIN ? ` [${entry.owner_label ?? '插件自有'}]` : ''
      if (entry.error !== undefined) return `${entry.provider} (${entry.name ?? 'error'}) — unavailable: ${entry.error}${suffix}`
      const models = entry.models ?? []
      if (models.length === 0) return `${entry.provider} (${entry.name ?? entry.provider}): no advertised models${suffix}`
      return `${entry.provider} (${entry.name ?? entry.provider}): ${models.map(model => {
        const label = model.note === undefined ? model.id : `${model.id} — note: ${model.note.length > 80 ? model.note.slice(0, 77) + '…' : model.note}`
        return model.enabled === false ? `${label} [not enabled — pool page]` : label
      }).join(', ')}`
    })
    return textBlock(lines.join('\n'))
  },
}

/**
 * Build the catalog payload shared by the tool and the 模型号池 dialog.
 * @param ctx - plugin context.
 * @param wanted - optional single route id.
 */
/** How long one speed probe may take before it is abandoned. */
const SPEED_TEST_TIMEOUT_MS = 30_000

/**
 * Measure one round trip for a model: time to the first streamed token.
 * The probe asks for a one-word answer, so it costs almost nothing, and it is
 * aborted at SPEED_TEST_TIMEOUT_MS so one dead station cannot stall the queue.
 * @param ctx - plugin context (owns the llm service).
 * @param state - live pool state.
 * @param options.model - model id as it appears on the pool page.
 * @param options.provider - optional station; defaults to the first enabled one.
 * @param options.timeoutMs - optional probe budget in ms; defaults to SPEED_TEST_TIMEOUT_MS.
 */
export async function measureSpeed(ctx, state, throttle, { model, provider, timeoutMs = SPEED_TEST_TIMEOUT_MS }) {
  const entries = (state?.entries ?? []).filter(entry => entry != null && entry.enabled !== false && entry.model === model)
  const picked = provider === undefined ? entries[0] : entries.find(entry => entry.provider === provider)
  if (picked === undefined) {
    throw new Error(provider === undefined
      ? `model "${model}" has no enabled station on the pool page`
      : `station "${provider}/${model}" is not an enabled pool entry`)
  }
  if (typeof ctx.llm?.stream !== 'function') {
    throw new Error('the host does not expose a streaming llm service')
  }
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : SPEED_TEST_TIMEOUT_MS
  const controller = new AbortController()
  let rejectDeadline
  const deadline = new Promise((_, reject) => { rejectDeadline = reject })
  // The deadline may lose the race; mark it handled so it never surfaces as unhandled.
  deadline.catch(() => {})
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    const error = new Error(`speed probe timed out after ${budget} ms`)
    // Reject the deadline before aborting: a throttle abort callback may resolve
    // a pending acquire synchronously, and the deadline must still win the race.
    rejectDeadline(error)
    controller.abort(error)
  }, budget)
  const checkAborted = () => {
    if (!controller.signal.aborted) return
    if (timedOut) throw new Error(`speed probe timed out after ${budget} ms`)
    throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error('speed probe aborted')
  }
  let pooled = false
  let release
  let iterator
  let firstTextMs
  let firstReasoningMs
  let upstreamFailure
  let outcome
  try {
    // The store read and owner classification run under the same probe budget:
    // a stalled disk read must not hold the probe past its deadline (or leak its timer).
    const stored = await Promise.race([readStore().catch(() => null), deadline])
    checkAborted()
    // A probe follows the same rule as a dispatch: on a route the pool transports it
    // waits for that station's permit and reports through the same limiter, while a
    // route another plugin schedules is probed without touching the pool's gate —
    // otherwise a dispatch can run while its own speed test sits in a cooling window.
    const owner = routeOwnerOf(picked.provider, configurableRoutes(ctx), sanitizeRoutePolicy(stored?.routePolicy))
    pooled = owner.owner === ROUTE_OWNER_POOL
    if (pooled) {
      const pending = throttle.acquire(picked.provider, { signal: controller.signal })
      try {
        release = await Promise.race([pending, deadline])
      } catch (error) {
        // A permit that arrives after the deadline must not leak.
        void pending.then(lateRelease => lateRelease?.()).catch(() => {})
        throw timedOut ? new Error(`speed probe timed out after ${budget} ms`) : error
      }
    }
    // An abort callback can resolve a pending acquire while settling the abort:
    // never send the request after the probe was cancelled or timed out.
    checkAborted()
    // "首字延迟" is the station's first-token latency, not local store I/O or time
    // spent waiting in the pool's rate-limit queue: start the clock once the probe
    // holds its permit and is about to send the request.
    const started = Date.now()
    // Only a probe that actually reaches for the upstream reports to the limiter.
    outcome = { ok: false }
    try {
      iterator = ctx.llm.stream({
        provider: picked.provider,
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with the single word: ok' }] }],
        system: 'You are a latency probe. Answer with exactly one short word.',
        maxTokens: 24,
        signal: controller.signal,
      })[Symbol.asyncIterator]()
      for (;;) {
        // Race every read against the deadline: an adapter that ignores the abort
        // signal must not turn one dead station into a probe that never returns.
        const step = await Promise.race([iterator.next(), deadline])
        checkAborted()
        if (step.done === true) break
        const chunk = step.value
        if (chunk?.type === 'finish') {
          if (chunk.reason?.kind === 'error') {
            upstreamFailure = chunk.reason.failure
            // Keep the failure code as well as its message: "RATE_LIMITED" with no
            // message must still classify as a rate limit below.
            const detail = upstreamFailure === undefined || upstreamFailure === null
              ? 'stream finished with error'
              : typeof upstreamFailure === 'string' ? upstreamFailure : failureText(upstreamFailure)
            throw new Error(`speed probe failed: ${detail}`)
          }
          if (chunk.reason?.kind === 'aborted') throw new Error('speed probe aborted')
        }
        // Keep first-text latency, but validate the remaining stream before success.
        if (firstTextMs === undefined && chunk?.type === 'text-delta'
          && typeof chunk.text === 'string' && chunk.text.trim() !== '') {
          firstTextMs = Math.max(1, Date.now() - started)
        }
        // A reasoning model may spend the whole probe budget thinking: the stream
        // is demonstrably alive, so bank the first reasoning delta as a fallback.
        if (firstReasoningMs === undefined && chunk?.type === 'reasoning-delta'
          && typeof chunk.text === 'string' && chunk.text.trim() !== '') {
          firstReasoningMs = Math.max(1, Date.now() - started)
        }
      }
      const ms = firstTextMs ?? firstReasoningMs
      if (ms === undefined) throw new Error('speed probe ended without non-empty text')
      outcome = { ok: true }
      return { ms, provider: picked.provider }
    } catch (error) {
      // Report through the same rate-limit classifier a dispatch uses, so a probe
      // that hits a 429 opens the station's cooldown and holds queued disposals.
      const limited = timedOut ? undefined : classifyRateLimit(upstreamFailure ?? error)
      const failure = new Error(timedOut ? `speed probe timed out after ${budget} ms` : String(error?.message ?? error))
      if (limited !== undefined) outcome = { rateLimited: true, retryAfterMs: limited.retryAfterMs }
      // The API can invalidate exactly this station's previous success sample.
      failure.provider = picked.provider
      throw failure
    }
  } finally {
    clearTimeout(timer)
    if (iterator !== undefined) Promise.resolve().then(() => iterator.return?.()).catch(() => {})
    try {
      if (pooled && outcome !== undefined) throttle.report(picked.provider, outcome)
    } finally {
      release?.()
    }
  }
}

/** Attach the owner annotation to one catalog row, when the host let us decide. */
function annotateOwner(target, owner) {
  if (owner?.decided !== true) return target
  target.route_owner = owner.owner
  target.owner_label = owner.label
  if (owner.ownerNs !== undefined) target.owner_ns = owner.ownerNs
  return target
}

export async function buildCatalog(ctx, wanted) {
  const stored = await readStore().catch(() => null)
  const notes = sanitizeNotes(stored?.notes)
  const routePolicy = sanitizeRoutePolicy(stored?.routePolicy)
  const descriptors = configurableRoutes(ctx)
  // The store deliberately keeps the raw pool rows (hand edits / older files may
  // contain malformed entries); normalize before touching their fields.
  const enabled = new Set(
    normalizePool(stored?.pool ?? []).filter(item => item.enabled !== false).map(item => `${item.provider}/${item.model}`),
  )
  if (wanted === undefined) {
    const routes = ctx.llm.listProviders()
    const providers = []
    for (const route of routes) {
      const owner = routeOwnerOf(route.id, descriptors, routePolicy)
      const entry = annotateOwner({ provider: route.id, name: route.name }, owner)
      try {
        entry.models = projectModels(await listModels(ctx, route.id), notes, enabled, route.id, owner)
      } catch (error) {
        entry.error = error instanceof Error ? error.message : String(error)
      }
      providers.push(entry)
    }
    return { providers }
  }
  const routes = ctx.llm.listProviders()
  if (!routes.some(route => route.id === wanted)) {
    throw new Error(`provider route "${wanted}" is not configured; configured routes: ${routes.map(route => route.id).join(', ') || 'none'}`)
  }
  const route = routes.find(item => item.id === wanted)
  const owner = routeOwnerOf(wanted, descriptors, routePolicy)
  const entry = annotateOwner({ provider: wanted, name: route?.name }, owner)
  try {
    entry.models = projectModels(await listModels(ctx, wanted), notes, enabled, wanted, owner)
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error)
  }
  return { providers: [entry] }
}

function projectModels(models, notes = {}, enabled = new Set(), provider = '', owner = undefined) {
  return models.map(model => {
    const projected = annotateOwner({ id: model.id }, owner)
    projected.enabled = enabled.has(`${provider}/${model.id}`)
    const note = notes[model.id]
    if (typeof note === 'string' && note !== '') projected.note = note
    if (typeof model.name === 'string' && model.name !== model.id) projected.name = model.name
    if (typeof model.description === 'string' && model.description !== '') projected.description = model.description
    return projected
  })
}

function catalogTool(ctx) {
  return {
    name: 'dispatch_catalog',
    description: [
      'List the provider routes configured in DSH settings and the models each route advertises.',
      'Call this before dispatch_model to learn valid provider ids and model ids.',
    ].join(' '),
    parameters: catalogParameters,
    output: catalogOutput,
    isConcurrencySafe: () => true,
    presentCall(args) {
      const title = typeof args?.provider === 'string' ? `Inspect route ${args.provider}` : 'List dispatch routes'
      return { card: 'generic', title, kind: 'read' }
    },
    async execute(args) {
      const wanted = args?.provider === undefined ? undefined : requireString(args.provider, 'provider')
      if (args?.refresh === true) catalogCache.clear()
      return buildCatalog(ctx, wanted)
    },
  }
}

/** The Web UI handle filled in by apply; tools report and reopen it. */
let uiState = { url: undefined, port: undefined, error: undefined }

/** Whether this process already opened a browser tab for the pool page. */
let autoOpenedOnce = false

/** Open a URL in the user's default browser without blocking the host. */
function openInBrowser(url) {
  try {
    const platform = process.platform
    const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open'
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url]
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

/** Read the durable store through the faces the UI server needs. */
const storeFace = {
  read: () => readStore(),
  write: patch => writeStore(patch),
  updateNote: (model, text) => updateNote(model, text),
  // targets are { provider, model } station pairs, carried through unchanged.
  updatePricing: (target, stars) => updatePricing(target, stars),
  updateSpeed: (target, record) => updateSpeed(target, record),
  updateRouteOwner: (provider, owner) => updateRouteOwner(provider, owner),
}

/**
 * Inject the default-role roster into every session that loads this plugin.
 *
 * It rides the same `agent/pre-step` waterfall that `dsh-time-context` and
 * `dsh-agent-instructions` use: the roster is appended as one durable user
 * message to the step's messages. The block is sent again only when the table
 * changed since the last block for that agent, so an edit lands on the very
 * next step while an unchanged roster costs nothing after the first step.
 * @param ctx - the plugin's Cordis context.
 */
function installRoleRoster(ctx) {
  if (typeof ctx?.on !== 'function') return
  const lastByAgent = new WeakMap()
  const listener = async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || signal?.aborted === true) return decision
    try {
      const stored = await readStore()
      const text = renderRoleRoster(sanitizeRoles(stored?.roles))
      if (text === '' || lastByAgent.get(agent) === text) return decision
      lastByAgent.set(agent, text)
      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'dispatch-roles', form: 'snapshot', sections: [{ name: 'default-roles', text }] },
      }
      return { ...decision, messages: [...decision.messages, message] }
    } catch {
      return decision
    }
  }
  const register = () => ctx.on('agent/pre-step', listener, { prepend: true })
  if (typeof ctx.effect === 'function') ctx.effect(register)
  else register()
}

/**
 * Register the dispatch tools and the 模型号池 routes.
 * @param ctx - the plugin's Cordis context.
 * @param config - the plugin config row, which holds the persisted 模型号池.
 */
export async function apply(ctx, config = {}) {
  const legacyPool = Array.isArray(config?.pool) && config.pool.length > 0 ? { pool: config.pool } : undefined
  const stored = await readStore(legacyPool)
  if (stored.toolAllow.length === 0 && Array.isArray(config?.toolAllow) && config.toolAllow.length > 0) {
    const toolAllow = sanitizeToolAllow(config.toolAllow)
    if (toolAllow.length > 0) await writeStore({ toolAllow })
  }
  const state = createPoolState(stored.pool)
  const throttle = createThrottle(stored.throttle)
  // One set of tool objects serves both DSH sessions and the WorkBuddy bridge,
  // so the two surfaces cannot drift apart.
  const dispatchTools = {
    dispatch_model: dispatchModelTool(ctx, state, throttle),
    dispatch_catalog: catalogTool(ctx),
    dispatch_permissions: permissionsTool(ctx),
    dispatch_ui_status: uiStatusTool(state),
    dispatch_open_ui: openUiTool(),
  }
  // A hot reload must not leave the old queue able to admit into the next instance.
  ctx.effect(() => () => throttle.dispose())

  // DSH_DISPATCH_NO_UI=1 keeps headless callers (tests, scripts) from binding a
  // port and from opening browser tabs; config.ui === false does the same for a host.
  const skipUi = process.env.DSH_DISPATCH_NO_UI === '1' || config?.ui === false
  if (skipUi) {
    uiState = { url: undefined, port: undefined, error: 'disabled by config' }
  } else {
    try {
      const server = await startUiServer({
        store: storeFace,
        state,
        catalog: () => buildCatalog(ctx),
        models: createModelAdmin(ctx, { readPool: () => storeFace.read() }),
        throttle,
        speedTest: options => measureSpeed(ctx, state, throttle, options),
        preferredPort: stored.ui.port,
        dispatch: { tools: dispatchTools, runtimeFile: runtimePath() },
      })
      uiState = { url: server.url, port: server.port, error: undefined }
      ctx.effect(() => () => {
        void server.close()
      })
      ctx.logger?.info?.(`dsh-dispatch: 模型号池 UI on ${server.url}`)
      // Reloading the plugin inside one host process must not stack tabs.
      if (stored.ui.autoOpen && !autoOpenedOnce) {
        autoOpenedOnce = true
        openInBrowser(server.url)
      }
    } catch (error) {
      uiState = { url: undefined, port: undefined, error: String(error?.message ?? error) }
      ctx.logger?.warn?.(`dsh-dispatch: 模型号池 UI 未启动：${uiState.error}`)
    }
  }

  if (ctx.tools === undefined || typeof ctx.tools.register !== 'function') {
    ctx.logger?.warn?.('dsh-dispatch: the tools service is unavailable; dispatch tools were not registered')
    return
  }
  ctx.effect(() => ctx.tools.register(dispatchTools.dispatch_model, 'dsh-dispatch dispatch_model tool'))
  ctx.effect(() => ctx.tools.register(dispatchTools.dispatch_catalog, 'dsh-dispatch dispatch_catalog tool'))
  ctx.effect(() => ctx.tools.register(dispatchTools.dispatch_ui_status, 'dsh-dispatch dispatch_ui_status tool'))
  ctx.effect(() => ctx.tools.register(dispatchTools.dispatch_open_ui, 'dsh-dispatch dispatch_open_ui tool'))
  ctx.effect(() => ctx.tools.register(dispatchTools.dispatch_permissions, 'dsh-dispatch dispatch_permissions tool'))
  installRoleRoster(ctx)
}

/** The permissions tool: which tools each preset resolves to in this Session. */
function permissionsTool(ctx) {
  return {
    name: 'dispatch_permissions',
    description: [
      'List the tool permission presets a dispatch can request, with the exact tool names each one resolves to in this Session.',
      'Use it before dispatch_model when you need to know whether a preset can actually reach a tool here.',
    ].join(' '),
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          presets: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                summary: { type: 'string' },
                tools: { type: 'array', items: { type: 'string' } },
                count: { type: 'integer' },
              },
              required: ['name', 'summary', 'tools', 'count'],
              additionalProperties: false,
            },
          },
          excluded: { type: 'array', items: { type: 'string' } },
          allowlist: { type: 'array', items: { type: 'string' } },
          note: { type: 'string' },
        },
        required: ['presets', 'excluded', 'allowlist'],
        additionalProperties: false,
      },
      render(args, value) {
        const lines = value.presets.map(preset => `${preset.name} (${preset.count}): ${preset.tools.join(', ') || 'none'}`)
        return textBlock([
          `excluded: ${value.excluded.join(', ')}`,
          `allowlist: ${value.allowlist.join(', ') || 'unrestricted'}`,
          ...lines,
        ].join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const { toolAllow: allowlist } = await readStore()
      const presets = Object.entries(TOOL_PRESETS).map(([name, preset]) => {
        const resolved = resolveDispatchTools(ctx, exec, name, { allow: allowlist })
        return {
          name,
          summary: preset.summary,
          tools: resolved.names,
          count: resolved.names.length,
        }
      })
      return {
        presets,
        excluded: DISPATCH_FORBIDDEN_TOOLS,
        allowlist,
        note: 'Presets only choose tools; the Session sandbox and approval policy still decide what a tool may do.',
      }
    },
  }
}

/** Report where the 模型号池 page is and what it currently holds. */
function uiStatusTool(state) {
  return {
    name: 'dispatch_ui_status',
    description: 'Report whether the 模型号池 Web UI is running, its URL, and how many stations the pool holds.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          port: { type: 'integer' },
          error: { type: 'string' },
          pool: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                provider: { type: 'string' },
                model: { type: 'string' },
                enabled: { type: 'boolean' },
              },
              required: ['provider', 'model'],
            },
          },
          store: { type: 'string' },
        },
        required: ['pool', 'store'],
      },
      render: (_args, value) => {
        const lines = []
        lines.push(value.url === undefined
          ? `模型号池 UI 未运行${value.error === undefined ? '' : `：${value.error}`}`
          : `模型号池 UI：${value.url}`)
        lines.push(`号池条目：${value.pool.length}`)
        for (const entry of value.pool) {
          lines.push(`  ${entry.provider} / ${entry.model}${entry.enabled === false ? '（已停用）' : ''}`)
        }
        lines.push(`数据文件：${value.store}`)
        return textBlock(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      return {
        ...(uiState.url === undefined ? {} : { url: uiState.url, port: uiState.port }),
        ...(uiState.error === undefined ? {} : { error: uiState.error }),
        pool: state.entries.map(entry => ({ provider: entry.provider, model: entry.model, enabled: entry.enabled !== false })),
        store: storePath(),
      }
    },
  }
}

/** Open the 模型号池 page in the default browser. */
function openUiTool() {
  return {
    name: 'dispatch_open_ui',
    description: 'Open the 模型号池 Web UI in the default browser and return its URL.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: { opened: { type: 'boolean' }, url: { type: 'string' }, error: { type: 'string' } },
        required: ['opened'],
      },
      render: (_args, value) => {
        if (value.url === undefined) return textBlock(`模型号池 UI 不可用${value.error === undefined ? '' : `：${value.error}`}`)
        return textBlock(value.opened ? `已在浏览器打开 ${value.url}` : `URL：${value.url}（浏览器未能自动打开）`)
      },
    },
    isConcurrencySafe: () => true,
    async execute() {
      if (uiState.url === undefined) {
        return { opened: false, ...(uiState.error === undefined ? {} : { error: uiState.error }) }
      }
      return { opened: openInBrowser(uiState.url), url: uiState.url }
    },
  }
}
