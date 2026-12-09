// Resend transport for the domain sender + error classification.
//
// Every request carries the send id as its Idempotency-Key. If a tick dies
// after Resend accepted a message but before we recorded it, the retry gets
// the ORIGINAL email back from Resend instead of delivering a second copy —
// that is what makes retries (and stale-lock recovery) safe.

const RESEND_API = 'https://api.resend.com/emails'
const TIMEOUT_MS = 20_000

export type Outcome =
  | { kind: 'sent'; id: string }
  // Bad key, unverified domain, forbidden sender — every send would fail the
  // same way. Stop the tick, don't burn the send's attempts.
  | { kind: 'account'; message: string; retryInMs: number }
  // Too fast, or a quota is used up. Not the recipient's fault.
  | { kind: 'throttled'; message: string; retryInMs: number; stopTick: boolean }
  // Resend says this particular email can never be sent (bad address, …).
  | { kind: 'permanent'; message: string }
  // Network / 5xx / timeout — retry with backoff.
  | { kind: 'transient'; message: string }

export interface EmailPayload {
  from: string
  to: string[]
  subject: string
  text: string
  html?: string
  reply_to?: string
  headers?: Record<string, string>
  tags?: { name: string; value: string }[]
}

export function formatFrom(name: string | null, email: string): string {
  const clean = String(name || '').replace(/["\\<>\r\n]/g, '').trim()
  if (!clean) return email
  return /[,;:@()[\]]/.test(clean) ? `"${clean}" <${email}>` : `${clean} <${email}>`
}

export function classify(status: number, body: { name?: string; message?: string } | null, retryAfter: string | null): Outcome {
  const name = String(body?.name || '')
  const message = String(body?.message || `HTTP ${status}`).slice(0, 500)

  if (status === 429) {
    if (/quota/i.test(name)) {
      return { kind: 'throttled', message: `Resend quota reached: ${message}`, retryInMs: 60 * 60 * 1000, stopTick: true }
    }
    const secs = Number(retryAfter)
    const wait = Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, 60_000) : 2_000
    return { kind: 'throttled', message, retryInMs: wait, stopTick: false }
  }
  if (status === 401 || status === 403 || /api_key|invalid_access|invalid_from_address/.test(name)) {
    return { kind: 'account', message: `Resend rejected the request: ${message}`, retryInMs: 5 * 60 * 1000 }
  }
  if (status === 409 && name === 'concurrent_idempotent_requests') {
    return { kind: 'throttled', message, retryInMs: 30_000, stopTick: false }
  }
  if (status >= 500 || status === 0) return { kind: 'transient', message }
  // 400 / 404 / 409 (invalid_idempotent_request) / 422 — this email won't go.
  return { kind: 'permanent', message: `${name || 'rejected'}: ${message}` }
}

export async function sendViaResend(apiKey: string, payload: EmailPayload, idempotencyKey: string): Promise<Outcome> {
  let res: Response
  try {
    res = await fetch(RESEND_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        'User-Agent': 'zenviqo-domain-send-tick',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch (err) {
    // Timeout or network failure: outcome unknown. Retrying is safe because
    // of the idempotency key.
    return { kind: 'transient', message: `network: ${String((err as Error)?.message || err).slice(0, 300)}` }
  }

  const body = await res.json().catch(() => null)
  if (res.ok && body?.id) return { kind: 'sent', id: String(body.id) }
  if (res.ok) return { kind: 'transient', message: 'Resend returned no message id' }
  return classify(res.status, body, res.headers.get('retry-after'))
}
