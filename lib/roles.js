/**
 * Default-role roster: one role is { name, duty, prompt, provider, model }.
 * The table lives in store.json under `roles`. It is rendered into every
 * session's context (renderRoleRoster) and read again by dispatch_model when a
 * caller passes `role` (findRole / roleTaskPrefix).
 */

/** Length limits shared by the store, the UI API and the roster block. */
export const ROLE_LIMITS = Object.freeze({
  count: 50,
  name: 40,
  duty: 500,
  prompt: 2000,
  roster: 8000,
})

/** Trimmed text clamped to `max`; anything that is not a string reads as ''. */
function trimmed(raw, max) {
  if (typeof raw !== 'string') return ''
  const text = raw.trim()
  return text.length > max ? text.slice(0, max) : text
}

/**
 * Store-level clean: drop rows without a name, provider or model, keep the
 * first row of any repeated name, clamp lengths and the row count. Unknown
 * fields are dropped, so a hand-edited store.json still loads.
 */
export function sanitizeRoles(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (out.length >= ROLE_LIMITS.count) break
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const name = trimmed(item.name, ROLE_LIMITS.name)
    const provider = trimmed(item.provider, 200)
    const model = trimmed(item.model, 200)
    if (name === '' || provider === '' || model === '') continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      duty: trimmed(item.duty, ROLE_LIMITS.duty),
      prompt: trimmed(item.prompt, ROLE_LIMITS.prompt),
      provider,
      model,
    })
  }
  return out
}

/**
 * API-level check for a whole-table PUT. Returns the trimmed table or one
 * error string; a rejected request must leave the store untouched.
 */
export function validateRoles(raw) {
  if (!Array.isArray(raw)) return { ok: false, error: 'roles must be an array' }
  if (raw.length > ROLE_LIMITS.count) {
    return { ok: false, error: `roles must be at most ${ROLE_LIMITS.count} entries` }
  }
  const out = []
  const seen = new Set()
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index]
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `roles[${index}] must be an object` }
    }
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name === '') return { ok: false, error: `roles[${index}].name must be a non-empty string` }
    if (name.length > ROLE_LIMITS.name) {
      return { ok: false, error: `roles[${index}].name must be at most ${ROLE_LIMITS.name} characters` }
    }
    for (const [field, max] of [['duty', ROLE_LIMITS.duty], ['prompt', ROLE_LIMITS.prompt]]) {
      const value = item[field]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') return { ok: false, error: `roles[${index}].${field} must be a string` }
      if (value.trim().length > max) {
        return { ok: false, error: `roles[${index}].${field} must be at most ${max} characters` }
      }
    }
    const provider = typeof item.provider === 'string' ? item.provider.trim() : ''
    if (provider === '') return { ok: false, error: `roles[${index}].provider must be a non-empty string` }
    if (provider.length > 200) return { ok: false, error: `roles[${index}].provider must be at most 200 characters` }
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    if (model === '') return { ok: false, error: `roles[${index}].model must be a non-empty string` }
    if (model.length > 200) return { ok: false, error: `roles[${index}].model must be at most 200 characters` }
    if (seen.has(name)) return { ok: false, error: `duplicate role name "${name}"` }
    seen.add(name)
    out.push({
      name,
      duty: trimmed(item.duty, ROLE_LIMITS.duty),
      prompt: trimmed(item.prompt, ROLE_LIMITS.prompt),
      provider,
      model,
    })
  }
  return { ok: true, roles: out }
}

/** Exact name lookup (trimmed, case-sensitive); undefined when absent. */
export function findRole(roles, name) {
  const wanted = typeof name === 'string' ? name.trim() : ''
  if (wanted === '' || !Array.isArray(roles)) return undefined
  return roles.find(role => role !== null && typeof role === 'object' && role.name === wanted)
}

/**
 * The text block put ahead of the worker prompt: the role's name, then its
 * duty and short prompt when they are not empty.
 */
export function roleTaskPrefix(role) {
  const lines = [`[角色: ${role.name}]`]
  if (typeof role.duty === 'string' && role.duty !== '') lines.push(`职责: ${role.duty}`)
  if (typeof role.prompt === 'string' && role.prompt !== '') lines.push(`提示词: ${role.prompt}`)
  return `${lines.join('\n')}\n\n`
}

/**
 * Prepend the role block to the first user message of a dispatch conversation.
 * The first text part absorbs the prefix so the worker still reads one turn;
 * a content that starts with something else gets a fresh leading text block.
 */
export function applyRoleToMessages(role, messages) {
  if (!Array.isArray(messages)) return messages
  const prefix = roleTaskPrefix(role)
  const index = messages.findIndex(message => message !== null && typeof message === 'object' && message.role === 'user')
  if (index === -1) return messages
  return messages.map((message, position) => {
    if (position !== index) return message
    const content = Array.isArray(message.content) ? message.content : []
    const [first, ...rest] = content
    const merged = first !== undefined && first.type === 'text'
      ? [{ ...first, text: prefix + first.text }, ...rest]
      : [{ type: 'text', text: prefix }, ...content]
    return { ...message, content: merged }
  })
}

/**
 * The `<default-roles>` block injected into every session's context.
 * Empty when no role is configured. Bounded to ROLE_LIMITS.roster characters:
 * whole role lines are kept in order and the rest is reported as truncated.
 */
export function renderRoleRoster(roles) {
  const list = (Array.isArray(roles) ? roles : []).filter(role => role !== null && typeof role === 'object')
  if (list.length === 0) return ''
  const header = [
    '<default-roles>',
    '下面是用户配置的默认角色表（如与之前注入的版本不一致，以本块为准）。每行的部分依次是 角色名 | 职责 | 站点/模型 | 简短提示词。',
    '当用户说「派发模型…」时，先对照本表挑最匹配的角色，调用 dispatch_model 时传 role=<角色名>（省略 provider 与 model，由角色决定）；没有合适的角色就按原流程从 dispatch_catalog 选路由，不要硬套。',
  ]
  const footer = '</default-roles>'
  const lines = []
  let length = header.join('\n').length + footer.length + 2
  for (const role of list) {
    const parts = [`- 角色名: ${role.name}`]
    if (typeof role.duty === 'string' && role.duty !== '') parts.push(`职责: ${role.duty}`)
    parts.push(`站点/模型: ${role.provider}/${role.model}`)
    if (typeof role.prompt === 'string' && role.prompt !== '') parts.push(`提示词: ${role.prompt}`)
    const line = parts.join(' | ')
    if (length + line.length + 1 > ROLE_LIMITS.roster) break
    lines.push(line)
    length += line.length + 1
  }
  const render = kept => {
    const body = [...header, ...kept]
    const omitted = list.length - kept.length
    if (omitted > 0) body.push(`（已截断 ${omitted} 个角色）`)
    body.push(footer)
    return body.join('\n')
  }
  let text = render(lines)
  // The truncation notice is inside the same budget: drop whole role lines
  // until the complete block (header + lines + notice + footer) fits.
  while (text.length > ROLE_LIMITS.roster && lines.length > 0) {
    lines.pop()
    text = render(lines)
  }
  return text
}
