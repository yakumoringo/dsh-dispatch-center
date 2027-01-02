/**
 * Optional DSH CLI transport: hand a dispatch to `dsh --profile headless --json`
 * instead of calling ctx.llm.stream() in-process. Disabled by default; only a
 * provider listed under store.cli.providers uses it when store.cli.enabled is true.
 *
 * The CLI is a full DSH agent turn: its own system prompt/tools/AGENTS context
 * run inside the child process. This transport therefore does not run the
 * plugin's in-process tool loop; pooled providers still participate in the
 * dispatch-center concurrency/RPM throttle, while the CLI may also run its own
 * request-level retries/limits. It validates unsupported per-call parameters up
 * front and rejects them instead of silently ignoring them.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

export const CLI_DEFAULTS = Object.freeze({
  enabled: false,
  command: 'dsh',
  profile: 'headless',
  providers: {},
})

export const CLI_PERMISSION_BY_PRESET = Object.freeze({
  read: 'read-only',
  write: 'workspace-write',
  full: 'danger-full-access',
})

const MAX_TEXT = 1024
const MAX_PROVIDERS = 100
const MAX_MODEL_MAP = 500
const MAX_PATCHES = 10
const MAX_EXTRA_ARGS = 30
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

function cleanString(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '' || text.length > max || text.includes('\0')) return undefined
  return text
}

function cleanStringList(raw, maxItems, maxLength = MAX_TEXT) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  for (const value of raw) {
    const text = cleanString(value, maxLength)
    if (text === undefined) continue
    if (/[\r\n]/.test(text)) continue
    out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

/**
 * Keep a bounded, explicit CLI configuration. Anything malformed is dropped,
 * so an old or hand-edited store.json still reads as direct-only dispatch.
 */
export function sanitizeCliConfig(raw) {
  const base = CLI_DEFAULTS
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...base, providers: {} }
  }
  const providers = {}
  if (raw.providers !== null && typeof raw.providers === 'object' && !Array.isArray(raw.providers)) {
    let count = 0
    for (const [key, value] of Object.entries(raw.providers)) {
      if (count >= MAX_PROVIDERS) break
      const provider = cleanString(key, 200)
      // "__proto__" would rewrite this map's prototype instead of adding a route.
      if (provider === undefined || provider === '__proto__' || value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const entry = {}
      const command = cleanString(value.command, MAX_TEXT)
      if (command !== undefined) entry.command = command
      const profile = cleanString(value.profile, 200)
      if (profile !== undefined) entry.profile = profile
      const commandArgs = cleanStringList(value.commandArgs, MAX_EXTRA_ARGS, 500)
      if (commandArgs !== undefined && commandArgs.length > 0) entry.commandArgs = commandArgs
      const extraArgs = cleanStringList(value.extraArgs, MAX_EXTRA_ARGS, 500)
      if (extraArgs !== undefined && extraArgs.length > 0) entry.extraArgs = extraArgs
      const patches = cleanStringList(Array.isArray(value.patches) ? value.patches : value.patch === undefined ? [] : [value.patch], MAX_PATCHES, MAX_TEXT)
      if (patches !== undefined && patches.length > 0) entry.patches = patches
      const approvalPolicy = value.approvalPolicy === 'ask' || value.approvalPolicy === 'never' ? value.approvalPolicy : undefined
      if (approvalPolicy !== undefined) entry.approvalPolicy = approvalPolicy
      const sessionId = cleanString(value.sessionId, 200)
      if (sessionId !== undefined) entry.sessionId = sessionId
      if (value.modelMap !== null && typeof value.modelMap === 'object' && !Array.isArray(value.modelMap)) {
        const modelMap = {}
        let models = 0
        for (const [modelKey, mapped] of Object.entries(value.modelMap)) {
          if (models >= MAX_MODEL_MAP) break
          const from = cleanString(modelKey, 200)
          const to = cleanString(mapped, 200)
          if (from === undefined || to === undefined) continue
          modelMap[from] = to
          models += 1
        }
        if (Object.keys(modelMap).length > 0) entry.modelMap = modelMap
      }
      if (value.permissionModes !== null && typeof value.permissionModes === 'object' && !Array.isArray(value.permissionModes)) {
        const permissionModes = {}
        for (const preset of Object.keys(CLI_PERMISSION_BY_PRESET)) {
          const mode = cleanString(value.permissionModes[preset], 100)
          if (mode !== undefined) permissionModes[preset] = mode
        }
        if (Object.keys(permissionModes).length > 0) entry.permissionModes = permissionModes
      }
      providers[provider] = entry
      count += 1
    }
  }
  return {
    enabled: raw.enabled === true,
    command: cleanString(raw.command, MAX_TEXT) ?? base.command,
    profile: cleanString(raw.profile, 200) ?? base.profile,
    providers,
  }
}

/** Resolve the effective CLI route for one provider, or undefined for direct dispatch. */
export function resolveCliRoute(cliConfig, provider) {
  const cli = sanitizeCliConfig(cliConfig)
  if (!cli.enabled) return undefined
  // Own routes only: inherited names like "constructor" must not turn an
  // unconfigured provider into a CLI route.
  if (typeof provider !== 'string' || !Object.hasOwn(cli.providers, provider)) return undefined
  const route = cli.providers[provider]
  if (route === undefined) return undefined
  return {
    command: route.command ?? cli.command,
    profile: route.profile ?? cli.profile,
    commandArgs: route.commandArgs ?? [],
    extraArgs: route.extraArgs ?? [],
    patches: route.patches ?? [],
    approvalPolicy: route.approvalPolicy ?? 'never',
    sessionId: route.sessionId,
    modelMap: route.modelMap ?? {},
    permissionModes: { ...CLI_PERMISSION_BY_PRESET, ...(route.permissionModes ?? {}) },
  }
}

/** Concatenate the text blocks of one normalized message. */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Flatten the plugin's messages/system into the single task string the
 * headless CLI accepts. A lone user turn without a system prompt stays
 * byte-for-byte identical; anything richer becomes a labeled transcript.
 */
export function cliTaskText(messages, system) {
  const textOf = message => contentText(message?.content)
  if (system === undefined && Array.isArray(messages) && messages.length === 1 && messages[0]?.role === 'user') {
    return textOf(messages[0])
  }
  const parts = []
  if (system !== undefined) parts.push(`[System]\n${system}`)
  parts.push('[Conversation]')
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : String(message?.role ?? 'user')
    parts.push(`${role}: ${textOf(message)}`)
  }
  return parts.join('\n\n')
}

/** Build the overlay that pins the default model for one CLI run. */
export function modelOverlayYaml(provider, model) {
  return [
    "- id: agent-default-model",
    "  name: '@deepseek-ai/dsh-agent-default-model'",
    "  config:",
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
    "",
  ].join('\n')
}

/** Quote one argv token for cmd.exe (paths may contain spaces). */
function quoteWindowsArg(value) {
  const text = String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
  return `"${text}"`
}

/** Resolve a bare Windows command through PATH/PATHEXT so npm .cmd shims work without a shell. */
export function resolveExecutable(command, { env = process.env, platform = process.platform, exists = existsSync } = {}) {
  if (platform !== 'win32') return command
  if (typeof command !== 'string' || command.trim() === '') return command
  if (/\.(?:cmd|bat|exe|com)$/i.test(command)) return command
  if (path.extname(command) !== '') return command
  const pathext = typeof env.PATHEXT === 'string' && env.PATHEXT.trim() !== ''
    ? env.PATHEXT.split(';').map(item => item.trim()).filter(Boolean)
    : ['.COM', '.EXE', '.BAT', '.CMD']
  const pathVar = env.PATH ?? env.Path ?? ''
  const dirs = String(pathVar).split(';').map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean)
  const bases = /[\\/]/.test(command) ? [command] : dirs.map(dir => path.join(dir, command))
  for (const base of bases) {
    for (const ext of pathext) {
      const candidate = `${base}${ext}`
      if (exists(candidate)) return candidate
    }
  }
  return command
}

/** Build the argv after the command/commandArgs prefix. */
export function cliArgs({ route, provider, model, permissionMode, overlayPath, sessionId }) {
  const args = [...(route.commandArgs ?? [])]
  args.push('--profile', route.profile)
  for (const patchPath of route.patches ?? []) args.push('--patch', patchPath)
  args.push('--patch', overlayPath, '--json')
  if (sessionId !== undefined) args.push('--session-id', sessionId)
  if (permissionMode !== undefined) args.push('--permission-mode', permissionMode)
  if (route.approvalPolicy !== undefined) args.push('--approval-policy', route.approvalPolicy)
  for (const extra of route.extraArgs ?? []) args.push(extra)
  args.push('-')
  return args
}

function addUsage(total, next) {
  if (next === null || typeof next !== 'object' || Array.isArray(next)) return total
  const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']
  const merged = { ...(total ?? {}) }
  for (const field of fields) {
    if (typeof next[field] === 'number' && Number.isFinite(next[field])) merged[field] = (merged[field] ?? 0) + next[field]
  }
  return Object.keys(merged).length === 0 ? undefined : merged
}

/** Map a headless turn-end reason into the plugin's finish shape. */
function normalizeFinish(reason) {
  if (reason === null || reason === undefined) return { kind: 'unknown' }
  const kind = typeof reason === 'object' && typeof reason.kind === 'string' ? reason.kind : String(reason)
  if (kind === 'completed' || kind === 'ok' || kind === 'stop') return { kind: 'stop' }
  if (kind === 'aborted' || kind === 'cancelled') return { kind: 'aborted' }
  if (kind === 'error' || kind === 'failed') {
    const message = typeof reason?.message === 'string' && reason.message.trim() !== '' ? reason.message : undefined
    return { kind: 'error', failure: message === undefined ? undefined : { code: 'CLI_ERROR', message } }
  }
  return { kind }
}

function failureCandidates(reason) {
  if (reason === null || typeof reason !== 'object') return {}
  for (const key of ['error', 'failure']) {
    const raw = reason[key]
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return { structured: raw }
  }
  for (const key of ['error', 'failure']) {
    const raw = reason[key]
    if (typeof raw === 'string' && raw.trim() !== '') return { text: raw }
  }
  return {}
}

/** Parse the NDJSON stream written by `dsh --json`. */
export function parseCliEvents(stdout) {
  const events = []
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    let parsed
    try { parsed = JSON.parse(line) } catch { throw new Error(`CLI emitted malformed JSON event: ${line.slice(0, 160)}`) }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    events.push(parsed)
  }
  let usage
  let finish
  let sessionId
  let finalText
  let errorMessage
  let structuredFailure
  let stringFailure
  let hadTerminalError = false
  let terminalErrorFailure
  let hadTerminalAbort = false
  let terminalNonError
  let hadTerminal = false
  let steps = 0
  const texts = []
  const toolNames = []
  const trace = []
  const toolCallIds = new Map()
  let toolCalls = 0
  const recordTerminal = reason => {
    hadTerminal = true
    const candidates = failureCandidates(reason)
    if (candidates.structured !== undefined) {
      if (structuredFailure === undefined) structuredFailure = candidates.structured
      return
    }
    if (candidates.text !== undefined) {
      if (stringFailure === undefined) stringFailure = candidates.text
      return
    }
    const normalized = normalizeFinish(reason)
    if (normalized.kind === 'error') {
      if (terminalErrorFailure === undefined) terminalErrorFailure = normalized.failure
      hadTerminalError = true
    } else if (normalized.kind === 'aborted') hadTerminalAbort = true
    else terminalNonError = normalized
  }
  for (const event of events) {
    if (event.type === 'session' && typeof event.sessionId === 'string') sessionId = event.sessionId
    if (event.type === 'error' && typeof event.message === 'string') errorMessage = event.message
    if (event.type === 'thinking' && typeof event.text === 'string' && event.text !== '') {
      // Keep thinking out of the answer; it is only diagnostic context.
    }
    if (event.type === 'text' && typeof event.text === 'string') texts.push(event.text)
    if (event.type === 'tool_call') {
      toolCalls += 1
      const name = typeof event.tool === 'string' && event.tool !== '' ? event.tool : 'tool'
      if (!toolNames.includes(name)) toolNames.push(name)
      if (typeof event.callId === 'string') toolCallIds.set(event.callId, name)
    }
    if (event.type === 'tool_result') {
      const name = toolCallIds.get(event.callId) ?? 'tool'
      const failed = event.status === 'error'
      const detail = failed && typeof event.error === 'string' ? ` — ${event.error.slice(0, 160)}` : ''
      trace.push(`▸ ${name} ${failed ? '✗' : '✓'}${detail}`)
    }
    if (event.type === 'status' && event.phase === 'step_end') {
      steps += 1
      usage = addUsage(usage, event.usage)
    }
    if (event.type === 'status' && event.phase === 'turn_end') {
      recordTerminal(event.reason)
    }
    if (event.type === 'final') {
      if (typeof event.sessionId === 'string') sessionId = event.sessionId
      if (typeof event.text === 'string') finalText = event.text
      if (event.reason !== undefined && event.reason !== null) {
        recordTerminal(event.reason)
      }
    }
  }
  let failureOrigin
  if (structuredFailure !== undefined) {
    finish = { kind: 'error', failure: structuredFailure }
    failureOrigin = 'cli'
  } else if (stringFailure !== undefined) {
    finish = { kind: 'error', failure: { code: 'CLI_ERROR', message: stringFailure } }
    failureOrigin = 'cli'
  } else if (hadTerminalAbort) {
    finish = { kind: 'aborted' }
  } else if (hadTerminalError) {
    finish = {
      kind: 'error',
      failure: terminalErrorFailure ?? {
        code: 'CLI_ERROR',
        message: errorMessage !== undefined ? errorMessage : 'CLI turn failed',
      },
    }
    failureOrigin = 'cli'
  } else if (terminalNonError !== undefined) {
    finish = terminalNonError
  } else if (errorMessage !== undefined) {
    finish = { kind: 'error', failure: { code: 'CLI_ERROR', message: errorMessage } }
    failureOrigin = 'error-event'
  } else {
    finish = { kind: 'error', failure: { code: 'CLI_NO_FINAL', message: 'CLI exited without a turn-end event' } }
  }
  const text = finalText !== undefined ? finalText : texts.join('\n')
  return { text, usage, finish, sessionId, steps, toolCalls, toolNames, trace, failureOrigin, hadTerminal, errorEventMessage: errorMessage }
}

function waitFor(promise, ms) {
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), ms)
  })
  return Promise.race([promise.then(() => true), timeout]).finally(() => clearTimeout(timer))
}

function hasExited(child) {
  return (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined)
}

/** Terminate the child tree (Windows taskkill /T /F), then wait for the real close event. */
async function terminateChild(child, closePromise, { graceMs = 1500, taskkillTimeoutMs = 2000 } = {}) {
  if (!child) return true
  if (!hasExited(child)) {
    if (process.platform === 'win32' && child.pid) {
      let killerProcess
      const killerDone = new Promise(resolve => {
        try {
          killerProcess = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
          killerProcess.once('error', () => resolve())
          killerProcess.once('close', () => resolve())
        } catch {
          resolve()
        }
      })
      const finished = await waitFor(killerDone, taskkillTimeoutMs)
      if (!finished) {
        try { killerProcess?.kill() } catch {}
      }
    } else {
      try { child.kill('SIGTERM') } catch {}
    }
  }
  if (await waitFor(closePromise, graceMs)) return true
  if (!hasExited(child)) {
    try { child.kill('SIGKILL') } catch {}
  }
  return waitFor(closePromise, graceMs)
}

/** Keep CLI diagnostics useful without carrying obvious credentials into errors/jobs. */
function sanitizeDiagnostic(raw) {
  return String(raw ?? '').trim()
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi, '$1<redacted>')
    .replace(/\b(?:sk|wbbm)[-_][A-Za-z0-9_-]{8,}\b/g, '<redacted>')
    .slice(-1200)
}

/**
 * Run one DSH CLI dispatch. `spawnImpl` is injectable for tests; production
 * uses child_process.spawn. The prompt goes over stdin, never argv, so no
 * prompt text is interpreted by a Windows shell. Resolves only after the
 * child's close event fires and the JSON event stream is parsed.
 */
export async function runCliTransport({
  provider, model, route, task, permissionMode, sessionId, signal, cwd,
}, io = {}) {
  const spawnImpl = io.spawn ?? spawn
  const graceMs = Number.isInteger(io.terminationGraceMs) && io.terminationGraceMs >= 1 ? io.terminationGraceMs : 1500
  const taskkillTimeoutMs = Number.isInteger(io.taskkillTimeoutMs) && io.taskkillTimeoutMs >= 1 ? io.taskkillTimeoutMs : 2000
  const abortError = () => signal?.reason instanceof Error ? signal.reason : new Error('CLI dispatch aborted')
  if (signal?.aborted) throw abortError()
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-dispatch-cli-'))
  let child
  let closePromise
  let termination
  let removeAbortListener
  let spawnFailed = false
  let started = false
  const terminate = () => {
    if (child === undefined || closePromise === undefined) return Promise.resolve(true)
    if (termination === undefined) termination = terminateChild(child, closePromise, { graceMs, taskkillTimeoutMs })
    return termination
  }
  try {
    if (signal?.aborted) throw abortError()
    const overlayPath = path.join(dir, 'agent-default-model.yml')
    const mappedModel = Object.prototype.hasOwnProperty.call(route.modelMap ?? {}, model) ? route.modelMap[model] : model
    await writeFile(overlayPath, modelOverlayYaml(provider, mappedModel), 'utf8')
    if (signal?.aborted) throw abortError()
    const args = cliArgs({ route, provider, model, permissionMode, overlayPath, sessionId: sessionId ?? route.sessionId })
    const command = resolveExecutable(route.command)
    const useCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)
    const spawnOptions = {
      cwd: cwd ?? process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
    if (useCmd) {
      // cmd.exe /s /c strips one outer quote pair; quote every argument
      // (including the command path) and pass one verbatim command line so
      // paths with spaces survive without shell:true argument concatenation.
      const line = `"${[command, ...args].map(quoteWindowsArg).join(' ')}"`
      child = spawnImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
        ...spawnOptions,
        windowsVerbatimArguments: true,
      })
    } else {
      child = spawnImpl(command, args, spawnOptions)
    }
    closePromise = new Promise(resolve => {
      child.once('close', () => resolve(true))
    })
    child.once('spawn', () => { started = true })
    return await new Promise((resolve, reject) => {
      let settled = false
      let pendingFailure
      let stdinFailure
      let outputLimitExceeded = false
      const stdoutChunks = []
      const stderrChunks = []
      let stdoutBytes = 0
      let stderrBytes = 0
      const cleanup = () => {
        if (removeAbortListener !== undefined) {
          signal?.removeEventListener?.('abort', removeAbortListener)
          removeAbortListener = undefined
        }
      }
      const done = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
      }
      const failAfterStop = async (error) => {
        if (settled || pendingFailure !== undefined) return
        pendingFailure = error
        const stopped = await terminate()
        if (!stopped) {
          const failure = new Error(`CLI process did not exit after termination (${error?.message ?? error})`)
          failure.code = 'CLI_TERMINATION_FAILED'
          failure.cause = error
          done(reject, failure)
          return
        }
        done(reject, error)
      }
      const onAbort = () => {
        if (settled) return
        void failAfterStop(abortError())
      }
      removeAbortListener = onAbort
      signal?.addEventListener?.('abort', onAbort, { once: true })
      child.on('error', error => {
        if (settled) return
        if (!started) {
          spawnFailed = true
          done(reject, new Error(`failed to start CLI "${command}": ${error?.message ?? error}. Check cli.providers.<provider>.command; on Windows use the full path to dsh.cmd if dsh is not on PATH.`))
        } else {
          void failAfterStop(new Error(`CLI process error: ${error?.message ?? error}`))
        }
      })
      child.stdout?.on('data', chunk => {
        if (settled || outputLimitExceeded) return
        stdoutBytes += chunk.length
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          outputLimitExceeded = true
          void failAfterStop(new Error(`CLI output exceeded ${MAX_OUTPUT_BYTES} bytes`))
          return
        }
        stdoutChunks.push(chunk)
      })
      child.stderr?.on('data', chunk => {
        if (settled) return
        stderrChunks.push(chunk)
        stderrBytes += chunk.length
        while (stderrBytes > 1_000_000 && stderrChunks.length > 0) {
          const excess = stderrBytes - 1_000_000
          const first = stderrChunks[0]
          if (first.length <= excess) {
            stderrChunks.shift()
            stderrBytes -= first.length
          } else {
            stderrChunks[0] = first.subarray(excess)
            stderrBytes -= excess
          }
        }
      })
      child.stdout?.on('error', error => {
        if (settled) return
        void failAfterStop(new Error(`CLI stdout stream error: ${error?.message ?? error}`))
      })
      child.stderr?.on('error', error => {
        if (settled) return
        void failAfterStop(new Error(`CLI stderr stream error: ${error?.message ?? error}`))
      })
      child.on('close', (code, signalName) => {
        if (settled || pendingFailure !== undefined) return
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        let parsed
        try { parsed = parseCliEvents(stdout) } catch (error) { done(reject, error); return }
        if (parsed.failureOrigin === 'cli') {
          // Preserve the CLI's native structured failure.
        } else if (parsed.finish?.kind === 'aborted') {
          // Preserve an explicit aborted termination reason.
        } else if (code !== 0 && code !== null) {
          const detail = sanitizeDiagnostic(stderr) || parsed.errorEventMessage || parsed.finish?.failure?.message || (stdinFailure !== undefined ? `failed to send task to CLI stdin: ${stdinFailure?.message ?? stdinFailure}` : '')
          parsed.finish = {
            kind: 'error',
            failure: {
              code: 'CLI_EXIT',
              message: `CLI exited with code ${code}${signalName ? ` (${signalName})` : ''}${detail === '' ? '' : `: ${detail}`}`,
            },
          }
          parsed.failureOrigin = 'exit'
        } else if (code === null) {
          const detail = sanitizeDiagnostic(stderr) || parsed.errorEventMessage || ''
          parsed.finish = {
            kind: 'error',
            failure: { code: 'CLI_EXIT', message: `CLI terminated by signal ${signalName ?? 'unknown'}${detail === '' ? '' : `: ${detail}`}` },
          }
          parsed.failureOrigin = 'exit'
        } else if (parsed.finish?.kind === 'error' && parsed.failureOrigin === undefined && parsed.finish?.failure?.code === 'CLI_NO_FINAL') {
          const detail = sanitizeDiagnostic(stderr) || (stdinFailure !== undefined ? `failed to send task to CLI stdin: ${stdinFailure?.message ?? stdinFailure}` : '')
          if (detail !== '') {
            parsed.finish = {
              kind: 'error',
              failure: { ...parsed.finish.failure, message: `${parsed.finish.failure.message}: ${detail}` },
            }
          }
        }
        done(resolve, parsed)
      })
      if (signal?.aborted) {
        onAbort()
        return
      }
      const onStdinError = error => {
        if (settled || pendingFailure !== undefined) return
        const code = error?.code
        // A CLI that exits before consuming its stdin closes the pipe; its own
        // exit code, stderr and stdout must decide the outcome. Any other stdin
        // write failure is a real transport error and stops the child now.
        if (code === 'EPIPE' || code === 'EOF' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED') {
          stdinFailure ??= error
          return
        }
        void failAfterStop(new Error(`failed to send task to CLI stdin: ${error?.message ?? error}`))
      }
      try {
        if (child.stdin?.on) child.stdin.on('error', onStdinError)
        child.stdin?.end(task, 'utf8')
      } catch (error) {
        onStdinError(error)
      }
    })
  } catch (error) {
    if (!spawnFailed) await terminate()
    throw error
  } finally {
    if (removeAbortListener !== undefined) signal?.removeEventListener?.('abort', removeAbortListener)
    if (spawnFailed) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    } else {
      const stopped = await terminate()
      if (stopped) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      } else if (closePromise !== undefined) {
        // Never delete an overlay under a live child; finish cleanup when it finally closes.
        void closePromise.then(() => rm(dir, { recursive: true, force: true }).catch(() => {}))
      }
    }
  }
}

/** Whether a CLI finish represents a failed run. */
export function cliFailureText(finish) {
  if (finish?.kind !== 'error') return undefined
  const failure = finish.failure
  if (typeof failure === 'string') return failure
  if (failure !== null && typeof failure === 'object') {
    const code = typeof failure.code === 'string' ? failure.code : 'CLI_ERROR'
    const message = typeof failure.message === 'string' ? failure.message : ''
    return message === '' ? code : `${code}: ${message}`
  }
  return 'CLI_ERROR'
}
