/**
 * The 模型号池 Web UI: a loopback-only HTTP server owned by the plugin.
 *
 * The page is plain HTML served from disk, so editing it needs only a browser
 * refresh. Every request is answered from this process, which is where the pool
 * and the provider catalog already live.
 */

import { createServer } from 'node:http'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizePool, stationKey } from '../pool.js'
import { sanitizeToolAllow } from '../store.js'
import { validateRoles } from '../lib/roles.js'
import { TOOL_LIBRARY } from './tool-library.js'

const INDEX_PATH = fileURLToPath(new URL('./index.html', import.meta.url))
// The role table may carry 50 roles with 2000-character prompts each, so the
// JSON body cap has room for the whole table plus envelope.
const MAX_BODY_BYTES = 1024 * 1024
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
// Ports WHATWG fetch and browsers refuse to connect to. The ephemeral range on
// some hosts includes them, so an OS-assigned port must be checked before use.
const BROWSER_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
])

/** Read a JSON request body, bounded so one client cannot exhaust memory. */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('request body is too large')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    const error = new Error('request body is not valid JSON')
    error.code = 'BAD_JSON'
    throw error
  }
}

/** The settings page only needs the master switch and provider names, not command/session detail. */
function cliSettingsView(cli) {
  return {
    enabled: cli?.enabled === true,
    providers: Object.keys(cli?.providers ?? {}),
  }
}

/** Send one JSON response. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * The text a DSH model step would see for this tool value: the tool's own
 * output.render when it has one, otherwise a readable JSON fallback. The MCP
 * bridge returns exactly this string, so WorkBuddy reads what DSH reads.
 */
function renderToolText(tool, args, value) {
  const output = tool?.output
  if (output !== undefined && typeof output.render === 'function') {
    const blocks = output.render(args, value)
    if (typeof blocks === 'string') return blocks
    if (Array.isArray(blocks)) {
      const text = blocks
        .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('\n')
      if (text !== '') return text
    }
  }
  return typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2)
}

/** Strict same-origin check: http scheme, loopback host, the running port. */
function sameOrigin(origin, port) {
  try {
    const url = new URL(origin)
    const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1'
    return url.protocol === 'http:' && loopback && url.port === String(port)
  } catch {
    return false
  }
}

/**
 * Start the UI server.
 * @param options.store - the durable store (readStore/writeStore from store.js).
 * @param options.state - the live pool state shared with the dispatch tool.
 * @param options.catalog - async () => configured provider routes.
 * @param options.models - the 模型 page service: { list, save } over DSH settings.
 * @param options.preferredPort - requested port; falls back to any free port.
 * @param options.throttle - outbound limiter, for the pool cooling view.
 * @param options.speedTest - async ({ model, provider }) => { ms, provider };
 *                             measures one round trip for the speed column.
 * @param options.dispatch - optional WorkBuddy bridge: { tools, runtimeFile }.
 *                            tools maps tool name -> DSH tool definition
 *                            (execute(args, exec)); GET /api/dispatch/ping and
 *                            POST /api/dispatch expose them behind the same
 *                            loopback token, and runtimeFile receives the
 *                            port/token/tool-schema snapshot for the MCP layer.
 */
export async function startUiServer({ store, state, catalog, models, preferredPort, throttle, speedTest, dispatch }) {
  const token = randomBytes(16).toString('hex')
  const dispatchTools = dispatch?.tools
  const dispatchRuntimeFile = typeof dispatch?.runtimeFile === 'string' && dispatch.runtimeFile !== '' ? dispatch.runtimeFile : undefined
  const dispatchStartedAt = new Date().toISOString()
  const dispatchVersion = dispatchTools === undefined
    ? undefined
    : await readFile(new URL('../package.json', import.meta.url), 'utf8')
      .then(text => JSON.parse(text).version)
      .catch(() => undefined)
  let port = 0
  /**
   * One speed probe at a time per model. Two tabs (or a batch plus a manual
   * click) must not race: an older failed probe would otherwise delete the
   * newer successful sample on the same station.
   */
  const speedChains = new Map()
  const serializeSpeed = (model, work) => {
    const previous = speedChains.get(model) ?? Promise.resolve()
    const run = previous.then(work, work)
    const tail = run.then(() => undefined, () => undefined)
    speedChains.set(model, tail)
    void tail.then(() => {
      if (speedChains.get(model) === tail) speedChains.delete(model)
    })
    return run
  }

  const server = createServer(async (req, res) => {
    req.on('error', () => {})
    res.on('error', () => {})
    try {
      const host = String(req.headers.host ?? '')
      if (!LOOPBACK_HOST.test(host)) {
        sendJson(res, 403, { error: 'loopback access only' })
        return
      }
      const origin = req.headers.origin
      if (typeof origin === 'string' && origin !== '' && !sameOrigin(origin, port)) {
        sendJson(res, 403, { error: 'cross-origin request refused' })
        return
      }
      const url = new URL(req.url ?? '/', `http://${host}`)
      const route = url.pathname

      if (route === '/' || route === '/index.html') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
        const html = await readFile(INDEX_PATH, 'utf8')
        const body = html.replaceAll('__DISPATCH_TOKEN__', token)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'cache-control': 'no-store',
        })
        res.end(body)
        return
      }

      if (route === '/favicon.ico' && req.method === 'GET') {
        res.writeHead(204)
        res.end()
        return
      }

      if (route.startsWith('/api/')) {
        if (req.headers['x-dispatch-token'] !== token) {
          sendJson(res, 403, { error: 'missing or stale token; reload the page' })
          return
        }
        // WorkBuddy bridge: the same five dispatch tools DSH registers, run in
        // this process so ctx.llm, the pool throttle and the store are shared.
        if (dispatchTools !== undefined && route === '/api/dispatch/ping' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, pid: process.pid, version: dispatchVersion, startedAt: dispatchStartedAt })
          return
        }
        if (dispatchTools !== undefined && route === '/api/dispatch' && req.method === 'POST') {
          const body = await readBody(req)
          const name = typeof body?.tool === 'string' ? body.tool : ''
          const tool = Object.hasOwn(dispatchTools, name) ? dispatchTools[name] : undefined
          if (tool === undefined || typeof tool.execute !== 'function') {
            sendJson(res, 200, { ok: false, text: `unknown dispatch tool "${name}"` })
            return
          }
          const args = body?.args ?? {}
          if (args === null || typeof args !== 'object' || Array.isArray(args)) {
            sendJson(res, 200, { ok: false, text: 'argument "args" must be an object' })
            return
          }
          const controller = new AbortController()
          const onClose = () => {
            if (!res.writableEnded) controller.abort(new Error('client closed the request'))
          }
          res.on('close', onClose)
          try {
            const value = await tool.execute(args, { signal: controller.signal })
            sendJson(res, 200, { ok: true, text: renderToolText(tool, args, value) })
          } catch (error) {
            sendJson(res, 200, { ok: false, text: String(error?.message ?? error) })
          } finally {
            res.off('close', onClose)
          }
          return
        }
        if (route === '/api/state' && req.method === 'GET') {
          const stored = await store.read()
          sendJson(res, 200, {
            port,
            pool: state.entries,
            settings: stored.ui,
            notes: stored.notes,
            pricing: stored.pricing,
            speed: stored.speed,
            throttle: stored.throttle,
            routePolicy: stored.routePolicy ?? {},
            toolAllow: stored.toolAllow ?? [],
            roles: stored.roles ?? [],
            cli: cliSettingsView(stored.cli),
            throttleView: throttle?.viewAll() ?? {},
          })
          return
        }
        if (route === '/api/catalog' && req.method === 'GET') {
          sendJson(res, 200, await catalog())
          return
        }
        if (route === '/api/models' && req.method === 'GET') {
          if (models === undefined || typeof models.list !== 'function') {
            sendJson(res, 503, { error: '模型页需要 DSH 的设置服务（settings），这个宿主上没有' })
            return
          }
          try {
            sendJson(res, 200, await models.list())
          } catch (error) {
            sendJson(res, Number(error?.statusCode) || 500, { error: String(error?.message ?? error) })
          }
          return
        }
        if (route === '/api/models/entry' && req.method === 'PUT') {
          if (models === undefined || typeof models.save !== 'function') {
            sendJson(res, 503, { error: '模型页需要 DSH 的设置服务（settings），这个宿主上没有' })
            return
          }
          const body = await readBody(req)
          if (typeof body?.provider !== 'string' || body.provider.trim() === '') {
            sendJson(res, 400, { error: 'provider must be a non-empty string' })
            return
          }
          if (typeof body?.model !== 'string' || body.model.trim() === '') {
            sendJson(res, 400, { error: 'model must be a non-empty string' })
            return
          }
          if (body.name !== undefined && typeof body.name !== 'string') {
            sendJson(res, 400, { error: 'name must be a string' })
            return
          }
          if (body.description !== undefined && typeof body.description !== 'string') {
            sendJson(res, 400, { error: 'description must be a string' })
            return
          }
          if (body.revision !== undefined && !Number.isInteger(body.revision)) {
            sendJson(res, 400, { error: 'revision must be an integer' })
            return
          }
          try {
            const saved = await models.save({
              provider: body.provider,
              model: body.model,
              name: body.name,
              description: body.description,
              revision: body.revision,
            })
            sendJson(res, 200, saved)
          } catch (error) {
            const status = Number(error?.statusCode) || 500
            if (status === 500) throw error
            sendJson(res, status, { error: String(error?.message ?? error) })
          }
          return
        }
        if (route === '/api/tools' && req.method === 'GET') {
          const count = TOOL_LIBRARY.reduce((sum, group) => sum + group.tools.length, 0)
          sendJson(res, 200, { groups: TOOL_LIBRARY, count, generatedAt: new Date().toISOString() })
          return
        }
        if (route === '/api/roles' && req.method === 'GET') {
          const stored = await store.read()
          sendJson(res, 200, { roles: stored.roles ?? [] })
          return
        }
        if (route === '/api/roles' && req.method === 'PUT') {
          const body = await readBody(req)
          const checked = validateRoles(body?.roles)
          if (!checked.ok) {
            sendJson(res, 400, { error: checked.error })
            return
          }
          const saved = await store.write({ roles: checked.roles })
          sendJson(res, 200, { ok: true, roles: saved.roles ?? [] })
          return
        }
        if (route === '/api/notes' && req.method === 'PUT') {
          const body = await readBody(req)
          const model = typeof body?.model === 'string' ? body.model.trim() : ''
          if (model === '') {
            sendJson(res, 400, { error: 'model must be a non-empty string' })
            return
          }
          if (typeof body?.text !== 'string') {
            sendJson(res, 400, { error: 'text must be a string' })
            return
          }
          if (body.text.length > 2000) {
            sendJson(res, 400, { error: 'text must be at most 2000 characters' })
            return
          }
          const text = body.text.trim()
          const saved = await store.updateNote(model, text === '' ? null : text)
          sendJson(res, 200, { notes: saved.notes })
          return
        }
        if (route === '/api/pricing' && req.method === 'PUT') {
          const body = await readBody(req)
          const model = typeof body?.model === 'string' ? body.model.trim() : ''
          if (model === '') {
            sendJson(res, 400, { error: 'model must be a non-empty string' })
            return
          }
          if (body?.provider !== undefined && typeof body.provider !== 'string') {
            sendJson(res, 400, { error: 'provider must be a string when present' })
            return
          }
          const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
          const stars = body?.stars
          if (!(Number.isInteger(stars) && stars >= 0 && stars <= 5)) {
            sendJson(res, 400, { error: 'stars must be an integer between 0 and 5' })
            return
          }
          try {
            const saved = await store.updatePricing({ provider, model }, stars)
            sendJson(res, 200, { pricing: saved.pricing })
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message ?? error) })
          }
          return
        }
        if (route === '/api/speed-test' && req.method === 'POST') {
          const body = await readBody(req)
          const model = typeof body?.model === 'string' ? body.model.trim() : ''
          if (model === '') {
            sendJson(res, 400, { error: 'model must be a non-empty string' })
            return
          }
          if (typeof speedTest !== 'function') {
            sendJson(res, 503, { error: 'speed test is unavailable in this host' })
            return
          }
          if (body?.provider !== undefined && typeof body.provider !== 'string') {
            sendJson(res, 400, { error: 'provider must be a string when present' })
            return
          }
          const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
          const result = await serializeSpeed(model, async () => {
            let sample
            try {
              sample = await speedTest({ model, provider: provider === '' ? undefined : provider })
            } catch (error) {
              const reason = String(error?.message ?? error)
              const station = provider !== '' ? provider : error?.provider
              let cleanupError
              if (typeof station === 'string' && station !== '') {
                try {
                  await store.updateSpeed({ provider: station, model }, null)
                } catch (failure) {
                  cleanupError = String(failure?.message ?? failure)
                }
              }
              return { status: 502, body: { error: reason, ...(cleanupError ? { cleanupError } : {}) } }
            }
            // A request without a station is measured on the first enabled one;
            // the sample says which, so the write lands on that station only.
            const station = provider !== '' ? provider : (typeof sample?.provider === 'string' ? sample.provider : '')
            // Persistence failures are not measurement failures: they must not
            // delete the station's previous valid sample. The outer handler
            // answers them as an internal error instead.
            const saved = await store.updateSpeed({ provider: station, model }, sample)
            return { status: 200, body: { speed: saved.speed[stationKey(station, model)] ?? null, provider: station } }
          })
          sendJson(res, result.status, result.body)
          return
        }
        if (route === '/api/route-owner' && req.method === 'PUT') {
          const body = await readBody(req)
          const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
          if (provider === '') {
            sendJson(res, 400, { error: 'provider must be a non-empty string' })
            return
          }
          if (provider.length > 200) {
            sendJson(res, 400, { error: 'provider must be at most 200 characters' })
            return
          }
          const owner = body?.owner
          if (!(owner === null || owner === undefined || owner === 'pool' || owner === 'plugin')) {
            sendJson(res, 400, { error: 'owner must be "pool", "plugin" or null' })
            return
          }
          try {
            // null (or a missing owner) drops the override: no route-owner key is
            // written at all, which leaves the automatic decision in charge.
            const saved = await store.updateRouteOwner(provider, owner === undefined ? null : owner)
            sendJson(res, 200, { routePolicy: saved.routePolicy ?? {} })
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message ?? error) })
          }
          return
        }
        if (route === '/api/pool' && req.method === 'PUT') {
          const body = await readBody(req)
          if (!Array.isArray(body?.entries)) {
            sendJson(res, 400, { error: 'entries must be an array' })
            return
          }
          if (body.entries.length > 200) {
            sendJson(res, 400, { error: 'entries must be at most 200 rows' })
            return
          }
          for (let index = 0; index < body.entries.length; index += 1) {
            const entry = body.entries[index]
            if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
              sendJson(res, 400, { error: `entries[${index}] must be an object` })
              return
            }
            if (typeof entry.provider !== 'string' || entry.provider.trim() === '') {
              sendJson(res, 400, { error: `entries[${index}].provider must be a non-empty string` })
              return
            }
            if (typeof entry.model !== 'string' || entry.model.trim() === '') {
              sendJson(res, 400, { error: `entries[${index}].model must be a non-empty string` })
              return
            }
            if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
              sendJson(res, 400, { error: `entries[${index}].enabled must be a boolean` })
              return
            }
          }
          const entries = normalizePool(body.entries)
          if (entries.length !== body.entries.length) {
            // normalizePool drops malformed rows and dedupes; silently writing
            // the remainder would clear or shrink the pool on a bad request.
            sendJson(res, 400, { error: 'entries contains duplicate provider/model stations' })
            return
          }
          await store.write({ pool: entries })
          state.entries = entries
          sendJson(res, 200, { pool: state.entries })
          return
        }
        if (route === '/api/settings' && req.method === 'PUT') {
          const body = await readBody(req)
          const current = (await store.read()).ui
          // Only fields this request supplied go into the patch: the store
          // merges it against the freshest copy, so two concurrent partial
          // saves cannot overwrite each other with a stale full snapshot.
          const ui = {}
          if (typeof body?.autoOpen === 'boolean') ui.autoOpen = body.autoOpen
          const rawPort = body?.port
          const wanted = rawPort === undefined ? undefined : Number(rawPort)
          if (wanted !== undefined && !(Number.isInteger(wanted) && wanted >= 1024 && wanted <= 65535)) {
            sendJson(res, 400, { error: 'port must be an integer between 1024 and 65535' })
            return
          }
          if (wanted !== undefined) ui.port = wanted
          let nextThrottle
          if (body?.throttle !== undefined) {
            const concurrency = body.throttle?.concurrency
            const rpm = body.throttle?.rpm
            if (!(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 64)) {
              sendJson(res, 400, { error: 'throttle.concurrency must be an integer between 1 and 64' })
              return
            }
            if (!(Number.isInteger(rpm) && rpm >= 1 && rpm <= 6000)) {
              sendJson(res, 400, { error: 'throttle.rpm must be an integer between 1 and 6000' })
              return
            }
            nextThrottle = { concurrency, rpm }
          }
          const patch = { ui }
          if (nextThrottle !== undefined) patch.throttle = nextThrottle
          if (body?.toolAllow !== undefined) {
            if (!Array.isArray(body.toolAllow)) {
              sendJson(res, 400, { error: 'toolAllow must be an array' })
              return
            }
            if (body.toolAllow.some(entry => typeof entry !== 'string')) {
              sendJson(res, 400, { error: 'toolAllow entries must be strings' })
              return
            }
            const cleaned = sanitizeToolAllow(body.toolAllow)
            if (body.toolAllow.length > 0 && cleaned.length === 0) {
              sendJson(res, 400, { error: 'toolAllow must contain at least one non-empty tool name' })
              return
            }
            patch.toolAllow = cleaned
          }
          if (body?.cli !== undefined) {
            if (body.cli === null || typeof body.cli !== 'object' || Array.isArray(body.cli) || typeof body.cli.enabled !== 'boolean') {
              sendJson(res, 400, { error: 'cli must be an object with a boolean enabled field' })
              return
            }
            const extraKeys = Object.keys(body.cli).filter(key => key !== 'enabled')
            if (extraKeys.length > 0) {
              sendJson(res, 400, { error: 'cli settings API only accepts { enabled: boolean }; edit store.json for provider/command fields' })
              return
            }
            patch.cli = { enabled: body.cli.enabled }
          }
          const next = await store.write(patch)
          if (nextThrottle !== undefined && throttle !== undefined) throttle.setLimits(nextThrottle)
          sendJson(res, 200, {
            settings: next.ui,
            throttle: next.throttle,
            toolAllow: next.toolAllow ?? [],
            cli: cliSettingsView(next.cli),
            // Only a changed persisted preference asks for a restart; a runtime
            // port fallback (stored 8791, listening elsewhere) must not make
            // every unrelated save look like a port change.
            restartRequired: wanted !== undefined && wanted !== current.port,
          })
          return
        }
        sendJson(res, 404, { error: `unknown route ${route}` })
        return
      }

      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      const status = error?.code === 'BODY_TOO_LARGE' ? 413 : error?.code === 'BAD_JSON' ? 400 : 500
      if (status === 500) {
        const id = randomBytes(6).toString('hex')
        console.error(`[dsh-dispatch] request failed (${id}):`, error)
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error', id })
        return
      }
      if (!res.headersSent) sendJson(res, status, { error: String(error?.message ?? error) })
    }
  })

  // A single dispatch may run for up to 600 s; Node's default 300 s request
  // timeout would cut the bridge off mid-dispatch.
  if (dispatchTools !== undefined) server.requestTimeout = 660_000

  /** Listen once on the preferred port, then on any free port. */
  const listen = (wanted) => new Promise((resolve, reject) => {
    const onError = (error) => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(wanted, '127.0.0.1')
  })

  const wanted = Number.isInteger(preferredPort) ? preferredPort : 0
  let autoPort = wanted === 0
  try {
    await listen(wanted)
  } catch (error) {
    if (error?.code !== 'EADDRINUSE' && error?.code !== 'EACCES') throw error
    await listen(0)
    autoPort = true
  }
  if (autoPort) {
    for (let attempt = 0; attempt < 8 && BROWSER_BLOCKED_PORTS.has(server.address().port); attempt += 1) {
      // A blocked port makes the loopback page and fetch clients unreachable:
      // ask the OS for another ephemeral port instead of serving on it.
      await new Promise((resolve) => server.close(resolve))
      await listen(0)
    }
  }
  port = server.address().port

  if (dispatchTools !== undefined && dispatchRuntimeFile !== undefined) {
    const record = {
      pid: process.pid,
      port,
      url: `http://127.0.0.1:${port}/`,
      token,
      version: dispatchVersion,
      startedAt: dispatchStartedAt,
      updatedAt: new Date().toISOString(),
      tools: Object.values(dispatchTools).map(tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters ?? { type: 'object', properties: {} },
      })),
    }
    try {
      // The file carries the loopback API token: request owner-only modes for
      // a new directory (0700) and the temp file (0600), and publish it by
      // atomic rename so a reader never sees a half-written record.
      await mkdir(dirname(dispatchRuntimeFile), { recursive: true, mode: 0o700 })
      const temporary = `${dispatchRuntimeFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 })
        await rename(temporary, dispatchRuntimeFile)
      } catch (writeError) {
        await rm(temporary, { force: true }).catch(() => {})
        throw writeError
      }
    } catch (error) {
      console.error('[dsh-dispatch] dispatch bridge runtime file not written:', error)
    }
  }

  return {
    port,
    url: `http://127.0.0.1:${port}/`,
    async close() {
      if (dispatchTools !== undefined && dispatchRuntimeFile !== undefined) {
        // A reload starts a new server with a new token; only remove the file
        // when it still belongs to this instance.
        try {
          const current = JSON.parse(await readFile(dispatchRuntimeFile, 'utf8'))
          if (current?.token === token) await rm(dispatchRuntimeFile, { force: true })
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}
