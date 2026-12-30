import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const args = Object.fromEntries(process.argv.slice(2).map(a => { const m = a.match(/^--([^=]+)=(.*)$/); return m ? [m[1], m[2]] : [a.replace(/^--/, ''), 'true'] }))
const measuredCount = Number(args.samples ?? 8)
const warmupCount = Number(args.warmup ?? 1)
const timeoutMs = Number(args.timeoutMs ?? 120000)
const gapMs = Number(args.gapMs ?? 300)
const prompt = args.prompt ?? '只回复：pong'
const outRel = args.out ?? 'docs/research/workbuddy-custom-model-baseline.json'
const outPath = path.resolve(process.cwd(), outRel)
const targetIds = (args.models ?? 'deepseek-v4.1-flash-1214,gpt-6.3-astra').split(',').map(s => s.trim()).filter(Boolean)
const modelsPath = path.join(os.homedir(), '.workbuddy', 'models.json')
const configured = JSON.parse(await fs.readFile(modelsPath, 'utf8'))
if (!Array.isArray(configured)) throw new Error('models.json is not an array')
const targets = targetIds.map(id => { const m = configured.find(x => x.id === id); if (!m) throw new Error(`missing model ${id} in models.json`); if (!m.url || !m.apiKey) throw new Error(`model ${id} missing url or apiKey`); return m })

function normalizeChatCompletionsUrl(raw) {
  const t = String(raw ?? '').trim()
  const q = t.search(/[?#]/)
  const suffix = q >= 0 ? t.slice(q) : ''
  let base = (q >= 0 ? t.slice(0, q) : t).replace(/\/+$/, '')
  while (base.endsWith('/chat/completions')) base = base.slice(0, -17).replace(/\/+$/, '')
  return `${base}/chat/completions${suffix}`
}

function percentile(sorted, p) {
  if (!sorted.length) return null
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]
}
function stats(values) {
  if (!values.length) return { n: 0, min: null, p50: null, p90: null, max: null, mean: null }
  const s = [...values].sort((a, b) => a - b)
  return { n: s.length, min: s[0], p50: percentile(s, 0.5), p90: percentile(s, 0.9), max: s[s.length - 1], mean: s.reduce((a, b) => a + b, 0) / s.length }
}
function safeUrlShape(raw) {
  try { const u = new URL(raw); return { protocol: u.protocol, host: u.host, pathname: u.pathname, hasQuery: Boolean(u.search), hasHash: Boolean(u.hash) } } catch { return { error: 'malformed-url' } }
}

async function runOnce(model, phase, index) {
  const normalized = model.useCustomProtocol ? String(model.url).trim() : normalizeChatCompletionsUrl(model.url)
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', Authorization: `Bearer ${String(model.apiKey).trim()}` }
  const body = { model: model.id, messages: [{ role: 'user', content: prompt }], stream: true }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
  const t0 = performance.now()
  let status = null, statusText = null, headersMs = null, firstChunkMs = null, firstTokenMs = null, totalMs = null
  let content = '', reasoning = '', finishReason = null, usage = null, chunkCount = 0, sseEvents = 0, sawDone = false
  let error = null, rawErrorBody = null
  try {
    const res = await fetch(normalized, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: controller.signal })
    status = res.status; statusText = res.statusText; headersMs = performance.now() - t0
    if (!res.ok) {
      try { rawErrorBody = (await res.text()).slice(0, 500) } catch {}
      throw new Error(`HTTP ${status}${statusText ? ' ' + statusText : ''}`)
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const processEvent = (eventText) => {
      const dataLines = []
      for (const line of eventText.split(/\r?\n/)) {
        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
      if (!dataLines.length) return
      const data = dataLines.join('\n')
      if (data === '[DONE]') { sawDone = true; return }
      sseEvents++
      let obj
      try { obj = JSON.parse(data) } catch { return }
      if (obj?.error) { error = typeof obj.error === 'string' ? obj.error : (obj.error.message ?? JSON.stringify(obj.error)); return }
      if (obj?.usage) usage = obj.usage
      const choice = Array.isArray(obj?.choices) ? obj.choices[0] : null
      if (!choice) return
      const delta = choice.delta ?? choice.message ?? {}
      const now = performance.now() - t0
      let tokenSeen = false
      if (typeof delta.content === 'string' && delta.content.length > 0) { content += delta.content; tokenSeen = true }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) { reasoning += delta.reasoning_content; tokenSeen = true }
      if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) { reasoning += delta.reasoning; tokenSeen = true }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) tokenSeen = true
      if (tokenSeen && firstTokenMs === null) firstTokenMs = now
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (firstChunkMs === null) firstChunkMs = performance.now() - t0
      chunkCount++
      buffer += decoder.decode(value, { stream: true })
      while (true) {
        const m = buffer.match(/\r?\n\r?\n/)
        if (!m) break
        const idx = m.index
        const eventText = buffer.slice(0, idx)
        buffer = buffer.slice(idx + m[0].length)
        processEvent(eventText)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) processEvent(buffer)
    totalMs = performance.now() - t0
  } catch (e) {
    totalMs = performance.now() - t0
    error = e?.name === 'AbortError' ? `aborted: ${e.message}` : (e?.message ?? String(e))
  } finally {
    clearTimeout(timer)
  }
  const success = !error && status !== null && status >= 200 && status < 300 && (content.length > 0 || reasoning.length > 0) && (Boolean(finishReason) || sawDone)
  return {
    model: model.id, modelName: model.name, phase, runIndex: index, startedAt: new Date().toISOString(),
    success, httpStatus: status, httpStatusText: statusText,
    headersMs: headersMs === null ? null : Math.round(headersMs * 10) / 10,
    firstChunkMs: firstChunkMs === null ? null : Math.round(firstChunkMs * 10) / 10,
    ttfbMs: firstTokenMs === null ? null : Math.round(firstTokenMs * 10) / 10,
    totalMs: totalMs === null ? null : Math.round(totalMs * 10) / 10,
    chunkCount, sseEvents, sawDone, finishReason, usage,
    contentChars: content.length, reasoningChars: reasoning.length,
    replyPreview: content.slice(0, 120), reasoningPreview: reasoning.slice(0, 120),
    error, rawErrorBody,
    request: { url: safeUrlShape(normalized), bodyKeys: Object.keys(body), headersSent: ['Content-Type', 'Accept', 'Authorization'] }
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const runs = []
console.log(`targets=${targets.map(m => m.id).join(',')} warmup=${warmupCount} measured=${measuredCount} prompt=${JSON.stringify(prompt)}`)
for (const model of targets) {
  const totalRuns = warmupCount + measuredCount
  for (let i = 0; i < totalRuns; i++) {
    const phase = i < warmupCount ? 'warmup' : 'measured'
    const run = await runOnce(model, phase, phase === 'warmup' ? i + 1 : i - warmupCount + 1)
    runs.push(run)
    console.log(`${run.model} ${run.phase} #${run.runIndex}: success=${run.success} status=${run.httpStatus} ttfbMs=${run.ttfbMs} totalMs=${run.totalMs} finish=${run.finishReason} err=${run.error ?? ''}`)
    if (gapMs > 0) await sleep(gapMs)
  }
}
const measuredRuns = runs.filter(r => r.phase === 'measured')
const summary = {}
for (const model of targets) {
  const rows = measuredRuns.filter(r => r.model === model.id)
  const ok = rows.filter(r => r.success)
  summary[model.id] = {
    total: rows.length,
    success: ok.length,
    successRate: rows.length ? ok.length / rows.length : null,
    statusCounts: rows.reduce((acc, r) => { const k = String(r.httpStatus ?? 'none'); acc[k] = (acc[k] || 0) + 1; return acc }, {}),
    ttfbMs: stats(ok.map(r => r.ttfbMs).filter(v => v !== null)),
    totalMs: stats(ok.map(r => r.totalMs).filter(v => v !== null)),
    errors: rows.filter(r => !r.success).map(r => ({ runIndex: r.runIndex, httpStatus: r.httpStatus, error: r.error, rawErrorBody: r.rawErrorBody }))
  }
}
const out = {
  meta: {
    ticket: 'wayfinder #5',
    executedAt: new Date().toISOString(),
    timezone: 'Asia/Shanghai',
    nodeVersion: process.version,
    workbuddyVersion: '5.13.2',
    measurementEntry: 'WorkBuddy 自定义模型同构最小请求复放（直接 HTTP SSE；不经 WorkBuddy UI/CLI agent 进程）',
    consistencyBoundary: [
      '使用 ~/.workbuddy/models.json 中同一批 model id、baseURL、apiKey 与 useCustomProtocol=false 语义；URL 按 WorkBuddy normalizeChatCompletionsUrl 规则归一化。',
      '请求头按 WorkBuddy requestHeaders：Content-Type/Accept/Authorization Bearer；不发送 tools/system/历史消息，不发送 store 或 stream_options。',
      '请求体为 WorkBuddy buildRequest 的最小形状：model + messages（单条 user 文本，prompt 固定）+ stream:true；未设置 max_tokens/temperature/reasoning_effort（与 DSH dispatch_model 默认不传 reasoning_effort 的口径对齐）。',
      '单次尝试：不包含 WorkBuddy CLI 的 8 次重试、20 分钟超时与客户端事件循环开销；失败率是单次请求的首尝失败率，不是 WorkBuddy 最终失败率。',
      '首字延迟 ttfbMs=从发起 fetch 到首个含非空 content/reasoning_content 的 SSE 事件到达；totalMs=从 fetch 开始到流结束；不是 UI 渲染延迟。',
    ],
    prompt, serial: true, gapMs, timeoutMs, warmupRuns: warmupCount, measuredRuns: measuredCount,
    models: targets.map(m => ({ id: m.id, name: m.name, vendor: m.vendor, urlShape: safeUrlShape(m.useCustomProtocol ? m.url : normalizeChatCompletionsUrl(m.url)), useCustomProtocol: m.useCustomProtocol ?? null, reasoningConfig: m.reasoning ?? null })),
  },
  summary,
  runs
}
await fs.mkdir(path.dirname(outPath), { recursive: true })
await fs.writeFile(outPath, JSON.stringify(out, null, 2) + '\n')
console.log('wrote', outPath)
console.log('summary', JSON.stringify(summary, null, 2))