import { env } from '../config/env.js'

/* Minimal Resend client for the backend: test emails + domain status.
   Real campaign sends happen in the domain-send-tick Edge Function. The API key
   never leaves this process and never appears in a response or a log. */

const RESEND_API = 'https://api.resend.com'
const TIMEOUT_MS = 20_000

export class ResendError extends Error {
  constructor(message, { status = 0, name = 'resend_error' } = {}) {
    super(message)
    this.name = 'ResendError'
    this.status = status
    this.code = name
  }
}

async function call(path, { method = 'GET', body, headers = {} } = {}) {
  if (!env.resend.apiKey) throw new ResendError('Resend is not configured.', { status: 0, name: 'not_configured' })
  let res
  try {
    res = await fetch(`${RESEND_API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.resend.apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'zenviqo-backend',
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    throw new ResendError('Could not reach Resend. Try again in a moment.', { status: 0, name: 'network_error' })
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) {
    throw new ResendError(data?.message || `Resend request failed (${res.status}).`, {
      status: res.status,
      name: data?.name || 'resend_error',
    })
  }
  return data
}

/* Display name quoted only when RFC 5322 needs it. The name has already been
   stripped of quotes / angle brackets / line breaks by the caller. */
export function formatFrom(name, email) {
  const clean = String(name || '').replace(/["\\<>\r\n]/g, '').trim()
  if (!clean) return email
  return /[,;:@()[\]]/.test(clean) ? `"${clean}" <${email}>` : `${clean} <${email}>`
}

export async function sendEmail({ from, to, subject, text, html, replyTo, headers, tags, idempotencyKey }) {
  const payload = { from, to: Array.isArray(to) ? to : [to], subject, text }
  if (html) payload.html = html
  if (replyTo) payload.reply_to = replyTo
  if (headers) payload.headers = headers
  if (tags?.length) payload.tags = tags
  return call('/emails', {
    method: 'POST',
    body: payload,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {},
  })
}

/* Verification state of the configured sending domain. Cached briefly: the
   page polls it and it changes only when DNS does. A "sending access" key is
   not allowed to list domains — that is reported as 'unknown', not an error. */
let cache = { at: 0, value: null }
const CACHE_MS = 5 * 60 * 1000

export async function getDomainStatus({ fresh = false } = {}) {
  if (!env.resend.configured) return { status: 'not_configured' }
  if (!fresh && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value

  let value
  try {
    const data = await call('/domains')
    const domains = Array.isArray(data?.data) ? data.data : []
    const match = domains.find((d) => String(d.name || '').toLowerCase() === env.resend.fromDomain)
    value = match
      ? { status: match.status || 'unknown', region: match.region || null }
      : { status: 'not_found' }
  } catch (err) {
    if (err instanceof ResendError && (err.status === 401 || err.code === 'restricted_api_key')) {
      value = err.code === 'restricted_api_key' ? { status: 'unknown' } : { status: 'invalid_key' }
    } else {
      return { status: 'unknown' } // transient — don't cache
    }
  }
  cache = { at: Date.now(), value }
  return value
}
