import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
const prompt = 'Reply with the single word: ok'
const system = 'You are a latency probe. Answer with exactly one short word.'
const maxTokens = 24
const measuredCount = 8, warmupCount = 1, gapMs = 300, timeoutMs = 120000
const targets = ['deepseek-v4.1-flash-1214', 'gpt-6.3-astra']
const configured = JSON.parse(await fs.readFile(path.join(os.homedir(), '.workbuddy', 'models.json'), 'utf8'))
if (!Array.isArray(configured)) throw new Error('models.json is not an array')
const models = targets.map(id => { const m = configured.find(x => x.id === id); if (!m) throw new Error('missing model ' + id); if (!m.url || !m.apiKey) throw new Error('missing url/apiKey ' + id); return m })
function normalizeChatCompletionsUrl(raw) {
  const t = String(raw ?? '').trim(); const q = t.search(/[?#]/); const suffix = q >= 0 ? t.slice(q) : '';
  let base = (q >= 0 ? t.slice(0, q) : t).replace(/\/+$/, '');
  while (base.endsWith('/chat/completions')) base = base.slice(0, -17).replace(/\/+$/, '');
  return base + '/chat/completions' + suffix
}
async function runOnce(model, phase, index) {
  const url = model.useCustomProtocol ? String(model.url).trim() : normalizeChatCompletionsUrl(model.url)
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', Authorization: 'Bearer ' + String(model.apiKey).trim() }
  const body = { model: model.id, messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }], stream: true, max_tokens: maxTokens }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout after ' + timeoutMs + 'ms')), timeoutMs)
  const t0 = performance.now()
  let status = null, httpStatusText = null, ttfbMs = null, totalMs = null, content = '', reasoning = '', finishReason = null, usage = null, error = null, rawErrorBody = null, sawDone = false, sseEvents = 0
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: controller.signal })
    status = res.status; httpStatusText = res.statusText
    if (!res.ok) { try { rawErrorBody = (await res.text()).slice(0, 500) } catch {} ; throw new Error('HTTP ' + status + ' ' + httpStatusText) }
    const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = ''
    const processEvent = (eventText) => {
      const dataLines = []
      for (const line of eventText.split(/\r?\n/)) if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      if (!dataLines.length) return
      const data = dataLines.join('\n')
      if (data === '[DONE]') { sawDone = true; return }
      sseEvents++
      let obj; try { obj = JSON.parse(data) } catch { return }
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
      if (tokenSeen && ttfbMs === null) ttfbMs = Math.round(now * 10) / 10
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
    while (true) {
      const { value, done } = await reader.read(); if (done) break
      buffer += decoder.decode(value, { stream: true })
      while (true) { const m = buffer.match(/\r?\n\r?\n/); if (!m) break; const idx = m.index; const ev = buffer.slice(0, idx); buffer = buffer.slice(idx + m[0].length); processEvent(ev) }
    }
    buffer += decoder.decode(); if (buffer.trim()) processEvent(buffer)
    totalMs = Math.round((performance.now() - t0) * 10) / 10
  } catch (e) { totalMs = Math.round((performance.now() - t0) * 10) / 10; error = e?.name === 'AbortError' ? 'aborted: ' + e.message : (e?.message ?? String(e)) } finally { clearTimeout(timer) }
  const success = !error && status !== null && status >= 200 && status < 300 && (content.length > 0 || reasoning.length > 0) && (Boolean(finishReason) || sawDone)
  return { model: model.id, modelName: model.name, phase, runIndex: index, startedAt: new Date().toISOString(), success, httpStatus: status, httpStatusText, ttfbMs, totalMs, sseEvents, sawDone, finishReason, usage, contentChars: content.length, reasoningChars: reasoning.length, replyPreview: content.slice(0, 120), reasoningPreview: reasoning.slice(0, 120), error, rawErrorBody, request: { normalizedPath: (() => { try { const u = new URL(url); return { protocol: u.protocol, host: u.host, pathname: u.pathname } } catch { return { error: 'malformed-url' } } })(), bodyKeys: Object.keys(body) } }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const runs = []
for (const model of models) {
  for (let i = 0; i < warmupCount + measuredCount; i++) {
    const phase = i < warmupCount ? 'warmup' : 'measured'
    const run = await runOnce(model, phase, phase === 'warmup' ? i + 1 : i - warmupCount + 1)
    runs.push(run)
    console.log(`${run.model} ${run.phase} #${run.runIndex}: success=${run.success} status=${run.httpStatus} ttfbMs=${run.ttfbMs} totalMs=${run.totalMs} finish=${run.finishReason} err=${run.error ?? ''}`)
    if (gapMs > 0) await sleep(gapMs)
  }
}
function stats(v) { if (!v.length) return null; const s=[...v].sort((a,b)=>a-b); const pct=p=>s[Math.max(0,Math.min(s.length-1,Math.ceil(p*s.length)-1))]; return { n:s.length, min:s[0], p50:pct(0.5), p90:pct(0.9), max:s[s.length-1], mean:Math.round(s.reduce((a,b)=>a+b,0)/s.length*10)/10 } }
const measured = runs.filter(r => r.phase === 'measured')
const summary = {}
for (const model of models) {
  const rows = measured.filter(r => r.model === model.id); const ok = rows.filter(r => r.success)
  summary[model.id] = { total: rows.length, success: ok.length, successRate: rows.length ? ok.length / rows.length : null, statusCounts: rows.reduce((a,r)=>{const k=String(r.httpStatus ?? 'none'); a[k]=(a[k]||0)+1; return a},{}), ttfbMs: stats(ok.map(r => r.ttfbMs).filter(v => v !== null)), totalMs: stats(ok.map(r => r.totalMs).filter(v => v !== null)), errors: rows.filter(r => !r.success).map(r => ({ runIndex: r.runIndex, httpStatus: r.httpStatus, error: r.error, rawErrorBody: r.rawErrorBody })) }
}
const out = { meta: { ticket: 'wayfinder #6', executedAt: new Date().toISOString(), timezone: 'Asia/Shanghai', method: 'WorkBuddy 同构 probe 复放（与 DSH speed-test 相同 prompt/system/max_tokens；直接 HTTP SSE）', probeShape: { prompt, system, maxTokens }, serial: true, gapMs, warmupRunsPerModel: warmupCount, measuredRunsPerModel: measuredCount, consistencyBoundary: ['使用 ~/.workbuddy/models.json 的同一批 model id/baseURL/apiKey 与 useCustomProtocol=false 语义。','请求体：model + messages(system,user) + stream:true + max_tokens:24；不发送 store/stream_options/tools；无 reasoning_effort。','首字 ttfbMs=从 fetch 发起至首个非空 content/reasoning_content/tool_calls delta 到达。','单次尝试，无 WorkBuddy CLI 重试/超时/事件循环开销。'] }, summary, runs }
await fs.writeFile(path.resolve(process.cwd(), 'docs/research/workbuddy-dispatch-compare-workbuddy-ttfb.json'), JSON.stringify(out, null, 2) + '\n')
console.log('SUMMARY', JSON.stringify(summary, null, 2))