// ─────────────────────────────────────────────────────────────
// Edge Function: send-alert — the alert hub
//
// Background alerts from other projects (Zenfyp coach builds and Worker, the
// TikTok data API) are POSTed here and emailed to the owner through the
// owner's own connected Gmail account (google_connections), so they land in
// the inbox without a sending domain.
//
//   POST /send-alert
//     header x-alert-key: <ALERT_API_KEY>
//     body   { source, title, message?, severity?, key?, cooldown_minutes? }
//     →      { ok, status: 'sent' | 'suppressed' | 'failed', reason?, channel? }
//
//   POST /send-alert?task=reconnect-check      (hourly, from pg_cron)
//     From day ALERT_RECONNECT_AFTER_DAYS (6) after Google issued the sender's
//     refresh token, emails a "reconnect Gmail" reminder (at most every 12 h).
//     While the Google OAuth app is in Testing mode the token dies on day 7.
//
// Who gets the email is fixed by secrets (ALERT_EMAIL_TO), never by the
// request, so even a leaked key cannot mail anyone else.
//
// Keeping both inboxes quiet (state in public.alert_events):
//   - one email per alert key per cooldown (ALERT_KEY_COOLDOWN_MIN, default
//     60; a caller may ask for longer, never shorter than 15). Repeats inside
//     the cooldown are recorded and summed up in the next email of that key.
//   - at most ALERT_MAX_PER_HOUR (6) and ALERT_MAX_PER_DAY (30) problem emails
//     (error / warning / resolved) in all, whatever the key; 'info' notices
//     (new subscriber, feedback, reports) have their own caps
//     (ALERT_INFO_MAX_PER_HOUR 30, ALERT_INFO_MAX_PER_DAY 200).
//   Each request first records its row, then looks only at OLDER rows, so two
//   identical alerts arriving together still send one email.
//
// If Gmail cannot send (token expired, quota), it falls back to Resend from
// alerts@RESEND_FROM_DOMAIN when RESEND_API_KEY is set.
//
// Secrets: ALERT_API_KEY, ALERT_SENDER_USER_ID, ALERT_EMAIL_TO,
//   optional ALERT_SENDER_EMAIL, ALERT_FROM_NAME, ALERT_KEY_COOLDOWN_MIN,
//   ALERT_MAX_PER_HOUR, ALERT_MAX_PER_DAY, ALERT_RECONNECT_AFTER_DAYS,
//   plus the shared SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GOOGLE_CLIENT_ID,
//   GOOGLE_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY, RESEND_API_KEY, RESEND_FROM_DOMAIN.
// Deploy: supabase functions deploy send-alert --no-verify-jwt
// ─────────────────────────────────────────────────────────────

import { createClient } from 'npm:@supabase/supabase-js@2'
import { decryptToken, encryptToken } from '../send-tick/crypto.ts'
import { refreshAccessToken, sendEmail } from '../send-tick/gmail.ts'
import { sendViaResend, formatFrom } from '../domain-send-tick/resend.ts'
import { normalizeAlert, cooldownMinutes, reminderDue, composeEmail, type Alert } from './logic.ts'

const env = (k: string) => (Deno.env.get(k) ?? '').trim()
const num = (k: string, d: number) => {
  const v = Number(env(k))
  return env(k) !== '' && Number.isFinite(v) && v > 0 ? v : d
}

const SUPABASE_URL = env('SUPABASE_URL')
const SERVICE_ROLE_KEY = env('SUPABASE_SERVICE_ROLE_KEY')
const GOOGLE_CLIENT_ID = env('GOOGLE_CLIENT_ID')
const GOOGLE_CLIENT_SECRET = env('GOOGLE_CLIENT_SECRET')
const TOKEN_ENCRYPTION_KEY = env('TOKEN_ENCRYPTION_KEY')

const ALERT_API_KEY = env('ALERT_API_KEY')
const SENDER_USER_ID = env('ALERT_SENDER_USER_ID')
const ALERT_TO = env('ALERT_EMAIL_TO').split(',').map((s) => s.trim()).filter(Boolean)
const FROM_NAME = env('ALERT_FROM_NAME') || 'Zenfyp alerts'
const DEFAULT_COOLDOWN_MIN = num('ALERT_KEY_COOLDOWN_MIN', 60)
const MAX_PER_HOUR = num('ALERT_MAX_PER_HOUR', 6)
const MAX_PER_DAY = num('ALERT_MAX_PER_DAY', 30)
// 'info' notices (new subscriber, feedback, daily report) have their own, larger
// caps, so a busy sales day never uses up the budget for failure alerts.
const INFO_MAX_PER_HOUR = num('ALERT_INFO_MAX_PER_HOUR', 30)
const INFO_MAX_PER_DAY = num('ALERT_INFO_MAX_PER_DAY', 200)
const INFO = ['info']
const PROBLEMS = ['error', 'warning', 'resolved']
const RECONNECT_AFTER_DAYS = num('ALERT_RECONNECT_AFTER_DAYS', 6)
const RESEND_API_KEY = env('RESEND_API_KEY')
const RESEND_FROM_DOMAIN = env('RESEND_FROM_DOMAIN')

/** A 'pending' row older than this belongs to a run that died; it no longer holds the slot. */
const PENDING_STALE_MS = 5 * 60_000
const TOKEN_EXPIRY_BUFFER_MS = 2 * 60_000

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } })

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function sameKey(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  if (x.length !== y.length) return false
  let d = 0
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]
  return d === 0
}

const iso = (ms: number) => new Date(ms).toISOString()

/** Rows older than `id` that still hold a sending slot: sent, or pending and alive. */
function holding(q: any, id: number, now: number) {
  return q.lt('id', id).or(`status.eq.sent,and(status.eq.pending,created_at.gt.${iso(now - PENDING_STALE_MS)})`)
}

async function decide(id: number, key: string, severity: string, cooldownMin: number, now: number): Promise<string | null> {
  const info = severity === 'info'
  const cls = info ? INFO : PROBLEMS
  const recent = await holding(
    supabase.from('alert_events').select('id', { count: 'exact', head: true }).eq('alert_key', key).gt('created_at', iso(now - cooldownMin * 60_000)),
    id, now,
  )
  if (recent.error) throw recent.error
  if ((recent.count ?? 0) > 0) return 'cooldown'
  const hour = await holding(supabase.from('alert_events').select('id', { count: 'exact', head: true }).in('severity', cls).gt('created_at', iso(now - 3600_000)), id, now)
  if (hour.error) throw hour.error
  if ((hour.count ?? 0) >= (info ? INFO_MAX_PER_HOUR : MAX_PER_HOUR)) return 'hourly_cap'
  const day = await holding(supabase.from('alert_events').select('id', { count: 'exact', head: true }).in('severity', cls).gt('created_at', iso(now - 86400_000)), id, now)
  if (day.error) throw day.error
  if ((day.count ?? 0) >= (info ? INFO_MAX_PER_DAY : MAX_PER_DAY)) return 'daily_cap'
  return null
}

/** Repeats of this key held back since its last email: { count, since }. */
async function heldBack(key: string, id: number): Promise<{ count: number; since: string | null }> {
  const last = await supabase.from('alert_events').select('created_at').eq('alert_key', key).eq('status', 'sent').lt('id', id)
    .order('id', { ascending: false }).limit(1).maybeSingle()
  let q = supabase.from('alert_events').select('created_at').eq('alert_key', key).eq('status', 'suppressed').lt('id', id)
  if (last.data?.created_at) q = q.gt('created_at', last.data.created_at)
  const rows = await q.order('id', { ascending: true }).limit(1000)
  const list = rows.data ?? []
  return { count: list.length, since: list[0]?.created_at ?? null }
}

async function senderConnection() {
  const { data, error } = await supabase.from('google_connections')
    .select('refresh_token, access_token, token_expiry, status, connected_at, refresh_token_at')
    .eq('user_id', SENDER_USER_ID).maybeSingle()
  if (error) throw error
  return data
}

async function senderEmail(): Promise<string> {
  if (env('ALERT_SENDER_EMAIL')) return env('ALERT_SENDER_EMAIL')
  const { data, error } = await supabase.auth.admin.getUserById(SENDER_USER_ID)
  if (error || !data?.user?.email) throw new Error('alert sender has no email (set ALERT_SENDER_EMAIL)')
  return data.user.email
}

async function gmailAccessToken(): Promise<string> {
  const conn = await senderConnection()
  if (!conn) throw new Error('the alert sender has no Gmail connection')
  const expiry = conn.token_expiry ? new Date(conn.token_expiry).getTime() : 0
  const cached = conn.access_token ? await decryptToken(conn.access_token, TOKEN_ENCRYPTION_KEY) : null
  if (cached && expiry - TOKEN_EXPIRY_BUFFER_MS > Date.now()) return cached
  const refreshToken = await decryptToken(conn.refresh_token ?? null, TOKEN_ENCRYPTION_KEY)
  if (!refreshToken) throw new Error('the alert sender has no refresh token: reconnect Gmail')
  try {
    const r = await refreshAccessToken(refreshToken, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET)
    await supabase.from('google_connections').update({
      access_token: await encryptToken(r.accessToken, TOKEN_ENCRYPTION_KEY),
      token_expiry: new Date(r.expiresAt).toISOString(),
      status: 'connected', last_error: null, updated_at: new Date().toISOString(),
    }).eq('user_id', SENDER_USER_ID)
    return r.accessToken
  } catch (err) {
    const code = (err as { code?: string }).code
    await supabase.from('google_connections').update({
      status: code === 'revoked' ? 'revoked' : 'error', last_error: String(err).slice(0, 500), updated_at: new Date().toISOString(),
    }).eq('user_id', SENDER_USER_ID)
    throw err
  }
}

/** Gmail first; Resend when Gmail cannot. Returns the channel used. */
async function deliver(id: number, subject: string, text: string): Promise<'gmail' | 'resend'> {
  let gmailError = ''
  try {
    const token = await gmailAccessToken()
    await sendEmail(token, { from: formatFrom(FROM_NAME, await senderEmail()), to: ALERT_TO.join(', '), subject, text })
    return 'gmail'
  } catch (err) {
    gmailError = String((err as Error)?.message || err).slice(0, 300)
    console.error('[send-alert] Gmail failed:', gmailError)
  }
  if (!RESEND_API_KEY || !RESEND_FROM_DOMAIN) throw new Error(`Gmail failed (${gmailError}); no Resend fallback set`)
  const out = await sendViaResend(RESEND_API_KEY, {
    from: formatFrom(FROM_NAME, `alerts@${RESEND_FROM_DOMAIN}`),
    to: ALERT_TO,
    subject,
    text: `${text}\n\n(Sent by Resend: the Gmail sender failed: ${gmailError})`,
  }, `alert-${id}`)
  if (out.kind !== 'sent') throw new Error(`Gmail failed (${gmailError}); Resend: ${'message' in out ? out.message : out.kind}`)
  return 'resend'
}

async function raise(a: Alert): Promise<{ status: 'sent' | 'suppressed' | 'failed'; reason?: string; channel?: string; id?: number }> {
  const now = Date.now()
  const ins = await supabase.from('alert_events').insert({
    source: a.source, alert_key: a.key, severity: a.severity, title: a.title, message: a.message, status: 'pending',
  }).select('id').single()
  if (ins.error) throw ins.error
  const id = ins.data.id as number
  try {
    const reason = await decide(id, a.key, a.severity, cooldownMinutes(a.cooldownMinutes, DEFAULT_COOLDOWN_MIN), now)
    if (reason) {
      await supabase.from('alert_events').update({ status: 'suppressed', reason }).eq('id', id)
      return { status: 'suppressed', reason, id }
    }
    const held = await heldBack(a.key, id)
    const mail = composeEmail(a, { heldBack: held.count, heldSince: held.since, at: iso(now) })
    const channel = await deliver(id, mail.subject, mail.text)
    await supabase.from('alert_events').update({ status: 'sent', channel }).eq('id', id)
    return { status: 'sent', channel, id }
  } catch (err) {
    const reason = String((err as Error)?.message || err).slice(0, 500)
    await supabase.from('alert_events').update({ status: 'failed', reason }).eq('id', id)
    return { status: 'failed', reason, id }
  }
}

async function reconnectCheck() {
  const conn = await senderConnection()
  if (!conn) return { checked: true, due: false, note: 'no Gmail connection for ALERT_SENDER_USER_ID' }
  const issued = conn.refresh_token_at || conn.connected_at
  const r = reminderDue(issued, Date.now(), RECONNECT_AFTER_DAYS)
  if (!r.due) return { checked: true, due: false, age_days: r.ageDays }
  const result = await raise({
    source: 'system',
    key: 'system:gmail-reconnect',
    severity: 'warning',
    title: r.expired ? 'Gmail sign-in for alerts has probably expired: reconnect it' : 'Reconnect Gmail for alerts: the sign-in expires within a day',
    message: [
      `The Gmail account that sends your alerts was signed in on ${new Date(issued).toUTCString()} (${r.ageDays.toFixed(1)} days ago).`,
      'The Google sign-in app is in Testing mode, so Google ends the sign-in 7 days after it is given,',
      `which is about ${new Date(r.expiresAt).toUTCString()}.`,
      '',
      'What to do: open the email automation app, sign in, and reconnect Gmail (Connect Gmail again).',
      'That starts a fresh 7 days. This reminder repeats every 12 hours until you do.',
      '',
      'To stop this for good: in Google Cloud Console → OAuth consent screen, set the app to "In production".',
    ].join('\n'),
    cooldownMinutes: 720,
  })
  return { checked: true, due: true, age_days: r.ageDays, ...result }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'POST only' })
  if (!ALERT_API_KEY || !SENDER_USER_ID || !ALERT_TO.length) {
    return json(503, { ok: false, error: 'alert hub not configured (ALERT_API_KEY, ALERT_SENDER_USER_ID, ALERT_EMAIL_TO)' })
  }
  if (!sameKey(req.headers.get('x-alert-key') ?? '', ALERT_API_KEY)) return json(401, { ok: false, error: 'bad key' })

  try {
    if (new URL(req.url).searchParams.get('task') === 'reconnect-check') return json(200, { ok: true, ...(await reconnectCheck()) })
    const body = await req.json().catch(() => null)
    const parsed = normalizeAlert(body)
    if ('error' in parsed) return json(400, { ok: false, error: parsed.error })
    const out = await raise(parsed)
    // 'suppressed' is a success for the caller: it must NOT fall back to another sender.
    return json(out.status === 'failed' ? 502 : 200, { ok: out.status !== 'failed', ...out })
  } catch (err) {
    console.error('[send-alert]', err)
    return json(500, { ok: false, status: 'failed', error: String((err as Error)?.message || err).slice(0, 300) })
  }
})
