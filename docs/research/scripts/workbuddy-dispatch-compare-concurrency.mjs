import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
const configured = JSON.parse(await fs.readFile(path.join(os.homedir(), '.workbuddy', 'models.json'), 'utf8'))
const prompt = '只回复：pong'
function normalize(raw) { const t=String(raw??'').trim(); const q=t.search(/[?#]/); const suffix=q>=0?t.slice(q):''; let base=(q>=0?t.slice(0,q):t).replace(/\/+$/,''); while(base.endsWith('/chat/completions')) base=base.slice(0,-17).replace(/\/+$/,''); return base+'/chat/completions'+suffix }
async function one(model, tag, t0) {
  const url = model.useCustomProtocol ? String(model.url).trim() : normalize(model.url)
  const headers = { 'Content-Type':'application/json', Accept:'text/event-stream, application/json', Authorization:'Bearer '+String(model.apiKey).trim() }
  const body = { model: model.id, messages:[{role:'user',content:prompt}], stream:true }
  const started = Math.round(performance.now()-t0)
  const ctrl = new AbortController(); const timer = setTimeout(()=>ctrl.abort(new Error('timeout')), 120000)
  let ttfbMs=null, firstAt=null, error=null, status=null, content='', finish=null
  try {
    const res = await fetch(url, { method:'POST', headers, body:JSON.stringify(body), redirect:'error', signal:ctrl.signal }); status=res.status
    if (!res.ok) throw new Error('HTTP '+res.status)
    const reader=res.body.getReader(); const dec=new TextDecoder(); let buf=''
    const ev = (text) => { const lines=text.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()); if(!lines.length) return; const d=lines.join('\n'); if(d==='[DONE]') return; let o; try{o=JSON.parse(d)}catch{return}; const c=o?.choices?.[0]; if(!c) return; const delta=c.delta??c.message??{}; if((typeof delta.content==='string'&&delta.content.length>0)||(typeof delta.reasoning_content==='string'&&delta.reasoning_content.length>0)){ if(ttfbMs===null){ttfbMs=Math.round((performance.now()-t0)*10)/10; firstAt=Math.round(performance.now()-t0)}}; if(typeof delta.content==='string') content+=delta.content; if(c.finish_reason) finish=c.finish_reason }
    while(true){ const {value,done}=await reader.read(); if(done)break; buf+=dec.decode(value,{stream:true}); while(true){ const m=buf.match(/\r?\n\r?\n/); if(!m)break; const i=m.index; const e=buf.slice(0,i); buf=buf.slice(i+m[0].length); ev(e) } }
    buf+=dec.decode(); if(buf.trim()) ev(buf)
  } catch(e) { error=e?.message??String(e) } finally { clearTimeout(timer) }
  const ended = Math.round(performance.now()-t0)
  return { tag, started, ended, wallMs: ended-started, ttfbMs, firstAt, totalAt: ended, status, replyPreview: content.slice(0,20), finish, error }
}
const out = { meta: { ticket:'wayfinder #6', executedAt:new Date().toISOString(), prompt, concurrentRequestsPerModel:3, note:'WorkBuddy custom model direct HTTP replay; 3 concurrent fetches per model' }, groups: [] }
for (const id of ['deepseek-v4.1-flash-1214','gpt-6.3-astra']) {
  const model = configured.find(x=>x.id===id); if (!model) throw new Error('missing '+id)
  const t0 = performance.now()
  const runs = await Promise.all([1,2,3].map(i => one(model, i, t0)))
  const wall = Math.round(performance.now()-t0)
  out.groups.push({ model:id, wallMs:wall, runs })
  console.log('CONCURRENT', id, 'wall', wall, JSON.stringify(runs))
}
await fs.writeFile(path.resolve(process.cwd(),'docs/research/workbuddy-dispatch-compare-workbuddy-concurrency.json'), JSON.stringify(out,null,2)+'\n')