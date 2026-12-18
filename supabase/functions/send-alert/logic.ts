// Pure helpers for the send-alert function (no I/O), so they can be tested.

export type Severity = 'error' | 'warning' | 'info' | 'resolved'
export interface Alert {
  source: string
  key: string
  severity: Severity
  title: string
  message: string | null
  cooldownMinutes: number | null
}

const SEVERITIES: Severity[] = ['error', 'warning', 'info', 'resolved']
/** Never quieter than this per key, whatever the caller asks. */
export const MIN_COOLDOWN_MIN = 15
const MAX_COOLDOWN_MIN = 7 * 24 * 60

const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, max)

/** Validates a request body. Returns the alert, or { error }. */
export function normalizeAlert(body: unknown): Alert | { error: string } {
  if (!body || typeof body !== 'object') return { error: 'JSON body required' }
  const b = body as Record<string, unknown>
  const source = clean(b.source, 40).toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(source)) return { error: 'source: letters, digits, - or _ (e.g. "coach", "data-api")' }
  const title = clean(b.title, 200)
  if (!title) return { error: 'title required' }
  const severity = (SEVERITIES.includes(b.severity as Severity) ? b.severity : 'error') as Severity
  const rawKey = clean(b.key, 120)
  const key = rawKey && /^[A-Za-z0-9:._\/-]+$/.test(rawKey)
    ? (rawKey.startsWith(`${source}:`) ? rawKey : `${source}:${rawKey}`)
    : `${source}:${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80)}`
  const message = b.message == null ? null : String(b.message).slice(0, 5000)
  const cd = Number(b.cooldown_minutes)
  return { source, key, severity, title, message, cooldownMinutes: Number.isFinite(cd) && cd > 0 ? cd : null }
}

/** The cooldown to use: the caller's if given, clamped; else the default. */
export function cooldownMinutes(requested: number | null, fallback: number): number {
  const v = requested ?? fallback
  return Math.min(MAX_COOLDOWN_MIN, Math.max(MIN_COOLDOWN_MIN, v))
}

/** Is the "reconnect Gmail" reminder due? Google ends Testing-mode refresh tokens after 7 days. */
export function reminderDue(issuedAt: string | null, now: number, afterDays: number) {
  const issued = issuedAt ? Date.parse(issuedAt) : NaN
  if (!Number.isFinite(issued)) return { due: false, expired: false, ageDays: 0, expiresAt: 0 }
  const ageDays = (now - issued) / 86400_000
  const expiresAt = issued + 7 * 86400_000
  return { due: ageDays >= afterDays, expired: now >= expiresAt, ageDays, expiresAt }
}

const ICON: Record<Severity, string> = { error: '🔴', warning: '⚠️', info: 'ℹ️', resolved: '✅' }

export function composeEmail(a: Alert, o: { heldBack: number; heldSince: string | null; at: string }) {
  const subject = `${ICON[a.severity]} [${a.source}] ${a.title}`.slice(0, 250)
  const lines = [a.title, '', a.message ?? '', '']
  if (o.heldBack > 0) {
    lines.push(`Also: ${o.heldBack} more alert${o.heldBack === 1 ? '' : 's'} like this came in${o.heldSince ? ` since ${o.heldSince.replace('T', ' ').slice(0, 16)} UTC` : ''} and were held back to keep your inbox quiet.`, '')
  }
  lines.push('—', `Source: ${a.source} · alert key: ${a.key} · ${o.at.replace('T', ' ').slice(0, 19)} UTC`,
    'Repeats of this alert are held back for a while, so you get one email, not one per failure.')
  return { subject, text: lines.join('\n').replace(/\n{3,}/g, '\n\n') }
}
