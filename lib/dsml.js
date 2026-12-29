/**
 * Text-level rescue for relayed DeepSeek models.
 *
 * Some OpenAI-compatible relays forward DeepSeek's native DSML tool syntax as
 * plain assistant text instead of translating it into structured `tool_calls`.
 * The plugin's tool loop would then see an answer with no calls, and after the
 * final round the reply would be raw protocol markup. These helpers recover the
 * calls from that text and strip the markup, so the loop behaves the same as
 * with a relay that translates correctly.
 *
 * The syntax handled here (both ASCII `|` and full-width `｜` variants, and with
 * extra attributes such as a stray `string="3"` trailing the name):
 *
 *   <|DSML| calls>
 *     <|DSML| invoke name="ops_bash">
 *       <|DSML| parameter name="command">ls -d .</|DSML| parameter>
 *     </|DSML| invoke>
 *   </|DSML| calls>
 */

/** Whether the text carries any DSML marker at all. */
export function looksLikeDsml(text) {
  return typeof text === 'string' && /[|｜]DSML[|｜]/i.test(text)
}

/** Read one `key="value"` attribute; absent attributes read as an empty string. */
function attribute(attrs, key) {
  const found = new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)
  return found === null ? '' : found[1]
}

/** Turn a parameter body into the JSON value a tool schema expects. */
function parameterValue(raw) {
  const value = raw.trim()
  if (value === '') return ''
  try {
    return JSON.parse(value)
  } catch {
    // A bare string (a shell command, a path) is not JSON; keep its trimmed text.
    return value
  }
}

/**
 * Split DSML text into structured calls and the prose left around them.
 * The input is returned unchanged when it carries no marker.
 */
export function extractDsml(text) {
  if (!looksLikeDsml(text)) return { text, calls: [], stripped: false }
  const invoke = /<[|｜]DSML[|｜]\s*invoke\b([^>]*)>([\s\S]*?)<\/[|｜]DSML[|｜]\s*invoke\s*>/gi
  const parameter = /<[|｜]DSML[|｜]\s*parameter\b([^>]*)>([\s\S]*?)<\/[|｜]DSML[|｜]\s*parameter\s*>/gi
  const emptyParameter = /<[|｜]DSML[|｜]\s*parameter\b([^>]*?)\/>/gi
  const anyTag = /<\/?[|｜]DSML[|｜][^>]*>/gi

  const calls = []
  for (const match of text.matchAll(invoke)) {
    const name = attribute(match[1], 'name')
    if (name === '') continue
    const args = {}
    for (const item of match[2].matchAll(parameter)) {
      const key = attribute(item[1], 'name')
      if (key !== '') args[key] = parameterValue(item[2])
    }
    for (const item of match[2].matchAll(emptyParameter)) {
      const key = attribute(item[1], 'name')
      if (key !== '' && !(key in args)) args[key] = ''
    }
    calls.push({
      id: `dsml-${calls.length + 1}`,
      name,
      arguments: JSON.stringify(args),
    })
  }

  // A stream truncated mid-call leaves an invoke open with no closing tag.
  // Recover only the invokes that begin after the last closed one, so a mix of
  // complete and truncated calls still yields every call.
  let lastClosedEnd = 0
  for (const match of text.matchAll(invoke)) {
    lastClosedEnd = Math.max(lastClosedEnd, match.index + match[0].length)
  }
  const open = /<[|｜]DSML[|｜]\s*invoke\b([^>]*)>/gi
  const starts = [...text.matchAll(open)].filter(start => start.index >= lastClosedEnd)
  starts.forEach((start, index) => {
    const name = attribute(start[1], 'name')
    if (name === '') return
    const from = start.index + start[0].length
    const to = index + 1 < starts.length ? starts[index + 1].index : text.length
    const body = text.slice(from, to)
    const args = {}
    for (const item of body.matchAll(parameter)) {
      const key = attribute(item[1], 'name')
      if (key !== '') args[key] = parameterValue(item[2])
    }
    for (const item of body.matchAll(emptyParameter)) {
      const key = attribute(item[1], 'name')
      if (key !== '' && !(key in args)) args[key] = ''
    }
    calls.push({
      id: `dsml-${calls.length + 1}`,
      name,
      arguments: JSON.stringify(args),
    })
  })

  let cleaned = text.replace(invoke, ' ').replace(parameter, ' ').replace(emptyParameter, ' ')
  cleaned = cleaned.replace(anyTag, ' ')
  cleaned = cleaned.replace(/[ \t]{2,}/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  return { text: cleaned, calls, stripped: true }
}
