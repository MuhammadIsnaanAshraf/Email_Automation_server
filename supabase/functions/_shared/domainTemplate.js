// ─────────────────────────────────────────────────────────────
// Domain sender — template engine (SHARED)
//
// One file, imported by BOTH:
//   • the Express backend  (backend/src/lib/domainTemplate.js re-exports it)
//     for previews, the pre-send variable check and test emails, and
//   • the domain-send-tick Edge Function for the real send.
// So what the admin previews is exactly what is delivered — there is no second
// implementation to drift out of sync. Plain JS, no dependencies, so it runs
// unchanged in Node and Deno.
//
// Syntax
//   {{ username }}               value, or "" when the recipient has none
//   {{ category | creators }}    value, or the fallback text when empty
// Token names are case-insensitive; spaces, dots and hyphens count as "_", so
// {{First Name}}, {{first_name}} and {{FIRST-NAME}} are the same variable.
//
// Safety
//   • HTML templates: every substituted value is HTML-escaped, so a sheet cell
//     can never inject markup or break the layout. The template's own HTML is
//     the admin's and is sent as written.
//   • Subjects: CR/LF are collapsed to spaces (no header injection, no
//     multi-line subjects).
// ─────────────────────────────────────────────────────────────

// {{ token }} or {{ token | fallback }}. The fallback may not contain braces.
const TOKEN_RE = /\{\{\s*([A-Za-z0-9_][\w\s.-]*?)\s*(?:\|\s*([^{}]*?)\s*)?\}\}/g

export const TEMPLATE_FORMATS = ['text', 'html']

export function normalizeToken(token) {
  return String(token ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s.-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
}

/* Every variable used across the given strings, first-seen order.
   → [{ name, hasFallback }] — a token is "required" only if at least one of
   its uses has no fallback. */
export function extractVariables(...texts) {
  const byName = new Map()
  for (const text of texts) {
    if (!text) continue
    for (const m of String(text).matchAll(TOKEN_RE)) {
      const name = normalizeToken(m[1])
      if (!name) continue
      const hasFallback = m[2] !== undefined
      const prev = byName.get(name)
      if (!prev) byName.set(name, { name, hasFallback })
      else if (!hasFallback) prev.hasFallback = false
    }
  }
  return [...byName.values()]
}

export function variableNames(...texts) {
  return extractVariables(...texts).map((v) => v.name)
}

/* Variables a recipient MUST have a value for (used without a fallback). */
export function requiredVariables(...texts) {
  return extractVariables(...texts).filter((v) => !v.hasFallback).map((v) => v.name)
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function hasValue(ctx, key) {
  return Object.prototype.hasOwnProperty.call(ctx, key) && String(ctx[key] ?? '').trim() !== ''
}

/* Fill every {{token}} in `text`.
   mode 'text' | 'html' | 'subject' decides escaping.
   keepUnknown → leave unresolved tokens visible (previews). */
export function renderString(text, ctx = {}, { mode = 'text', keepUnknown = false, missing } = {}) {
  if (!text) return ''
  return String(text).replace(TOKEN_RE, (whole, raw, fallback) => {
    const key = normalizeToken(raw)
    let value
    if (hasValue(ctx, key)) value = String(ctx[key]).trim()
    else if (fallback !== undefined) value = fallback
    else {
      if (missing) missing.add(key)
      if (keepUnknown) return whole
      value = ''
    }
    if (mode === 'html') return escapeHtml(value)
    if (mode === 'subject') return value.replace(/[\r\n]+/g, ' ')
    return value
  })
}

/* Render one template for one recipient.
   template: { subject, body, format }   ctx: the recipient's `fields` map.
   → { subject, text, html, missing[] }
   - format 'text': html is null — the email goes out as plain text only.
   - format 'html': html is the filled document; text is derived from it so
     the message carries a proper plain-text alternative. */
export function renderTemplate(template, ctx = {}, { keepUnknown = false } = {}) {
  // 'rich' (the shared Email Compose editor) is HTML too.
  const format = template?.format === 'html' || template?.format === 'rich' ? 'html' : 'text'
  const missing = new Set()

  const subject = renderString(template?.subject || '', ctx, { mode: 'subject', keepUnknown, missing })
    .replace(/\s+/g, ' ')
    .trim()

  if (format === 'html') {
    const html = ensureHtmlDocument(renderString(template?.body || '', ctx, { mode: 'html', keepUnknown, missing }))
    return { subject, html, text: htmlToText(html), format, missing: [...missing] }
  }

  const text = normalizeNewlines(renderString(template?.body || '', ctx, { mode: 'text', keepUnknown, missing }))
  return { subject, html: null, text, format, missing: [...missing] }
}

function normalizeNewlines(s) {
  return String(s).replace(/\r\n?/g, '\n')
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, ent) => {
    const lower = ent.toLowerCase()
    if (lower in ENTITIES) return ENTITIES[lower]
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : whole
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : whole
    }
    return whole
  })
}

/* Readable plain-text version of an HTML email: keeps paragraphs, line breaks,
   list items and link targets; drops head/style/script and all markup. */
export function htmlToText(html) {
  if (!html) return ''
  let s = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]*\n[ \t]*/g, ' ')

  // Links: "label (https://…)" unless the label already is the URL.
  s = s.replace(/<a\b[^>]*?href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a\s*>/gi, (_w, _q, href, inner) => {
    const label = decodeEntities(inner.replace(/<[^>]+>/g, '')).trim()
    const url = decodeEntities(href).trim()
    if (!url || /^(#|mailto:|javascript:)/i.test(url)) return label
    if (!label || label === url || label.replace(/^https?:\/\//, '') === url.replace(/^https?:\/\//, '')) return url
    return `${label} (${url})`
  })

  s = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|h[1-6]|li|tr|table|ul|ol|blockquote|section|article|header|footer)\s*>/gi, '\n')
    .replace(/<(p|div|h[1-6]|tr|table|ul|ol|blockquote|section|article|header|footer)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<hr\b[^>]*>/gi, '\n----------\n')
    .replace(/<[^>]+>/g, '')

  s = decodeEntities(s)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return s
}

/* Wrap a bare HTML fragment into a full document for email clients. A body
   that already has <html> is sent as written. */
export function ensureHtmlDocument(html) {
  const s = String(html || '')
  if (/<html[\s>]/i.test(s)) return s
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1"></head>' +
    `<body>${s}</body></html>`
  )
}
