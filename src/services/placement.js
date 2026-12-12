import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { supabase } from '../lib/supabase.js'
import { env, GMAIL_READ_SCOPE } from '../config/env.js'
import { encrypt, decrypt } from '../lib/crypto.js'
import { makeOAuthClient, refreshAccessToken } from '../lib/google.js'
import { getValidAccessToken } from './connections.js'
import { getTemplateForUser } from './templates.js'
import { renderTemplate as renderGmailTemplate } from '../lib/personalize.js'
import { renderTemplate as renderDomainTemplate } from '../lib/domainTemplate.js'
import { sendEmail as resendSend, formatFrom, ResendError } from '../lib/resend.js'
import { gmailParts, mimeContent } from '../../supabase/functions/_shared/gmailMime.js'
import { FALLBACK_SAMPLE, domainFormat, requireConfigured, resolveSender } from './domainSending.js'

/* ─────────────────────────────────────────────────────────────
   Inbox placement tests — which Gmail tab does a template land in?

   A sender cannot see where a real recipient's copy went: Gmail exposes the
   tab only to the mailbox owner, and neither the Gmail send API nor Resend
   reports it. So we measure it on SEED inboxes: Gmail accounts the user owns
   and connects read-only. A test sends each chosen template, exactly as a
   campaign would send it, to every seed, then reads the labels Gmail applied:

     SPAM                    → spam
     CATEGORY_PROMOTIONS     → promotions   (also SOCIAL / UPDATES / FORUMS)
     INBOX / CATEGORY_PERSONAL → primary
     anything else           → other (archived by a filter, trashed, …)

   It is a sample, not a census: Gmail personalises placement per recipient,
   so treat the numbers as a signal for comparing templates.

   Fully separate from campaigns — no campaign table, counter or suppression
   list is read or written here.
   ───────────────────────────────────────────────────────────── */

export class PlacementError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message)
    this.name = 'PlacementError'
    this.status = status
    this.code = code
  }
}

export const PLACEMENTS = ['primary', 'promotions', 'social', 'updates', 'forums', 'spam', 'other']

const MAX_SEEDS = 25
const MAX_TEMPLATES_PER_TEST = 10
const STATE_TTL_MS = 15 * 60 * 1000
// After this long, a copy that never showed up in a seed counts as not found
// (blocked, rejected or still delayed — either way it did not reach the inbox).
const NOT_FOUND_AFTER_MS = 30 * 60 * 1000
const CHECK_DELAYS_MS = [20e3, 60e3, 120e3, 240e3, 480e3, 900e3, 1500e3, NOT_FOUND_AFTER_MS + 60e3]
const MIN_CHECK_INTERVAL_MS = 15e3
// Spacing between test emails. A burst of identical mail is itself a spam
// signal, which would skew the very thing being measured.
const SEND_GAP_MS = { gmail: 1500, domain: 600 }
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lower = (s) => String(s || '').trim().toLowerCase()

// ── Label → tab ───────────────────────────────────────────────

export function placementFromLabels(labelIds = []) {
  const labels = new Set(labelIds || [])
  if (labels.has('SPAM')) return 'spam'
  if (labels.has('TRASH')) return 'other'
  // Category labels first: a Promotions message ALSO carries INBOX.
  if (labels.has('CATEGORY_PROMOTIONS')) return 'promotions'
  if (labels.has('CATEGORY_SOCIAL')) return 'social'
  if (labels.has('CATEGORY_UPDATES')) return 'updates'
  if (labels.has('CATEGORY_FORUMS')) return 'forums'
  if (labels.has('CATEGORY_PERSONAL') || labels.has('INBOX')) return 'primary'
  return 'other'
}

// ── Seed connection (OAuth, read-only) ────────────────────────

const SEED_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  GMAIL_READ_SCOPE,
]

/* Signed with its own key label, so a seed ticket can never be replayed as
   an agency-attach ticket (or vice versa) on the shared Google callback. */
function stateKey() {
  return createHmac('sha256', env.tokenEncryptionKey).update('placement-seed-state').digest()
}

function signState(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = createHmac('sha256', stateKey()).update(body).digest('base64url')
  return `${body}.${sig}`
}

function readState(state) {
  const [body, sig] = String(state || '').split('.')
  if (!body || !sig) return null
  const expected = createHmac('sha256', stateKey()).update(body).digest('base64url')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString())
    return payload.k === 'seed' && payload.exp > Date.now() ? payload : null
  } catch {
    return null
  }
}

/* Cheap check for the shared callback route: is this a seed ticket? */
export function isSeedState(state) {
  return !!readState(state)
}

export async function buildSeedConnectUrl(userId, { seedId = null } = {}) {
  let loginHint
  if (seedId) {
    const seed = await getSeedRow(userId, seedId)
    if (!seed) throw new PlacementError('Seed inbox not found.', 404)
    loginHint = seed.email
  } else {
    const { count } = await supabase
      .from('placement_seeds')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
    if ((count || 0) >= MAX_SEEDS) {
      throw new PlacementError(`You can connect up to ${MAX_SEEDS} seed inboxes.`, 409, 'limit_reached')
    }
  }
  const state = signState({
    k: 'seed',
    u: userId,
    s: seedId,
    n: randomBytes(8).toString('hex'),
    exp: Date.now() + STATE_TTL_MS,
  })
  return makeOAuthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent select_account',
    scope: SEED_SCOPES,
    state,
    login_hint: loginHint,
  })
}

/* Google's redirect for a seed. Never throws for an expected failure. */
export async function completeSeedConnect({ code, state, error: oauthError }) {
  const ticket = readState(state)
  if (!ticket) return { error: 'expired', message: 'That link expired. Please try again.' }
  if (oauthError || !code) return { error: 'denied', message: 'Google access was not granted.' }

  const client = makeOAuthClient()
  let tokens
  let profile
  try {
    ;({ tokens } = await client.getToken(code))
    const info = await client.verifyIdToken({ idToken: tokens.id_token, audience: env.google.clientId })
    profile = info.getPayload()
  } catch (err) {
    console.error('[placement] seed token exchange failed:', err?.response?.data || err?.message || err)
    return { error: 'google_failed', message: 'Google sign-in could not be completed. Please try again.' }
  }

  const email = lower(profile?.email)
  if (!email || profile.email_verified === false) {
    return { error: 'unverified', message: 'That Google account has no verified email address.' }
  }
  if (!String(tokens.scope || '').split(' ').includes(GMAIL_READ_SCOPE)) {
    return {
      error: 'missing_scope',
      email,
      message: 'Permission to read the inbox was not granted. Tick the Gmail box on the Google screen and try again.',
    }
  }
  if (!tokens.refresh_token) {
    return { error: 'google_failed', email, message: 'Google did not grant offline access. Please try again.' }
  }

  if (ticket.s) {
    const seed = await getSeedRow(ticket.u, ticket.s)
    if (!seed) return { error: 'not_found', email, message: 'That seed inbox was removed.' }
    if (seed.email !== email) {
      return { error: 'wrong_account', email, message: `You signed in as ${email}, not ${seed.email}.` }
    }
  }

  const { error } = await supabase.from('placement_seeds').upsert(
    {
      user_id: ticket.u,
      email,
      name: profile.name || null,
      refresh_token: encrypt(tokens.refresh_token),
      access_token: tokens.access_token ? encrypt(tokens.access_token) : null,
      token_expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
      status: 'active',
      last_error: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,email' }
  )
  if (error) {
    console.error('[placement] could not save seed:', error)
    return { error: 'internal', email, message: 'Something went wrong. Please try again.' }
  }
  return { email, reconnected: !!ticket.s }
}

// ── Seeds ─────────────────────────────────────────────────────

const SEED_PUBLIC = 'id, email, name, status, last_error, last_checked_at, created_at'

async function getSeedRow(userId, seedId) {
  const { data, error } = await supabase
    .from('placement_seeds')
    .select('*')
    .eq('id', seedId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function listSeeds(userId) {
  const { data, error } = await supabase
    .from('placement_seeds')
    .select(SEED_PUBLIC)
    .eq('user_id', userId)
    .order('created_at', { ascending: true })
  if (error) throw error
  return data || []
}

export async function deleteSeed(userId, seedId) {
  const { data, error } = await supabase
    .from('placement_seeds')
    .delete()
    .eq('id', seedId)
    .eq('user_id', userId)
    .select('id, refresh_token')
  if (error) throw error
  if (!data?.length) throw new PlacementError('Seed inbox not found.', 404)
  // Best-effort: also revoke the grant at Google, so the read-only access
  // doesn't outlive the seed.
  const token = decrypt(data[0].refresh_token)
  if (token) {
    fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' }).catch(() => {})
  }
}

/* Access token for a seed, refreshed when due. Marks the seed revoked when
   Google says the grant is gone, so the UI can prompt a reconnect. */
async function seedAccessToken(seed) {
  const expiry = seed.token_expiry ? new Date(seed.token_expiry).getTime() : 0
  if (seed.access_token && expiry - 60_000 > Date.now()) return decrypt(seed.access_token)

  const refreshToken = decrypt(seed.refresh_token)
  try {
    const creds = await refreshAccessToken(refreshToken)
    const patch = {
      access_token: encrypt(creds.access_token),
      token_expiry: creds.expiry_date ? new Date(creds.expiry_date).toISOString() : null,
      status: 'active',
      last_error: null,
      updated_at: new Date().toISOString(),
    }
    await supabase.from('placement_seeds').update(patch).eq('id', seed.id)
    Object.assign(seed, patch)
    return creds.access_token
  } catch (err) {
    const code = err?.response?.data?.error
    if (code === 'network_error') throw err
    const revoked = code === 'invalid_grant'
    await supabase
      .from('placement_seeds')
      .update({
        status: revoked ? 'revoked' : 'error',
        last_error: revoked ? 'Google access was revoked. Reconnect this inbox.' : String(err.message || 'refresh failed').slice(0, 300),
        updated_at: new Date().toISOString(),
      })
      .eq('id', seed.id)
    const e = new PlacementError('Seed inbox disconnected.', 409, 'seed_disconnected')
    e.seedDisconnected = true
    throw e
  }
}

async function gmailGet(accessToken, path) {
  const res = await fetch(`${GMAIL_API}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const err = new Error(`Gmail API ${res.status}: ${body.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

// ── Content: identical to what a campaign sends ───────────────

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// Same scheme as send-tick/tracking.ts, so the links look exactly like a
// real campaign's. The id is the result id — not a campaign send — so a hit
// on it is ignored by the track function (send_not_found).
function trackSign(message) {
  const key = Buffer.from(`zenviqo-tracking-v1:${env.tracking.secret}`, 'utf8')
  return base64Url(createHmac('sha256', key).update(message).digest().subarray(0, 16))
}
function escapeAttr(v) {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function decodeAttr(v) {
  return v
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}
function isTrackableUrl(value) {
  try {
    const u = new URL(value)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function instrumentLikeCampaign(html, id, { opens = true, clicks = true } = {}) {
  if (!env.tracking.secret || !env.tracking.baseUrl.startsWith('http')) return html
  const base = env.tracking.baseUrl
  let out = html
  if (clicks) {
    out = out.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])([\s\S]*?)\2/gi, (whole, prefix, _q, raw) => {
      const target = decodeAttr(raw.trim())
      if (!isTrackableUrl(target) || target.startsWith(base)) return whole
      const url = `${base}/c/${id}/${trackSign(`c:${id}:${target}`)}?u=${encodeURIComponent(target)}`
      return `${prefix}"${escapeAttr(url)}"`
    })
  }
  if (opens) {
    const img =
      `<img src="${escapeAttr(`${base}/o/${id}/${trackSign(`o:${id}`)}.gif`)}" width="1" height="1" alt="" ` +
      `style="display:block;width:1px;height:1px;border:0;margin:0;padding:0;overflow:hidden" />`
    const close = out.search(/<\/body\s*>/i)
    out = close === -1 ? out + img : out.slice(0, close) + img + out.slice(close)
  }
  return out
}

function encodeHeader(value) {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7F]*$/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

// Same MIME as send-tick/gmail.ts — both use _shared/gmailMime.js.
function buildGmailRaw({ from, to, subject, html, text }) {
  const content = mimeContent({ html: html ?? null, text: text ?? null })
  const head = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${encodeHeader(String(subject).replace(/[\r\n]+/g, ' '))}`,
    'MIME-Version: 1.0',
    ...content.headers,
  ]
  return base64Url(Buffer.from(`${head.join('\r\n')}\r\n\r\n${content.body}`, 'utf8'))
}

function seedContext(seed) {
  const name = seed.name || ''
  const parts = name.trim().split(/\s+/).filter(Boolean)
  return { email: seed.email, name, first_name: parts[0], last_name: parts.length > 1 ? parts.at(-1) : undefined }
}

function renderFor(test, tpl, seed) {
  if (test.channel === 'gmail') {
    const r = renderGmailTemplate({ subject: tpl.subject, body: tpl.body }, seedContext(seed))
    return { subject: r.subject, ...gmailParts(tpl.format, r.body) }
  }
  const ctx = { ...FALLBACK_SAMPLE, email: seed.email, email_domain: seed.email.split('@')[1] }
  const own = seedContext(seed)
  if (own.name) Object.assign(ctx, { name: own.name, full_name: own.name, first_name: own.first_name, last_name: own.last_name || '' })
  const r = renderDomainTemplate({ subject: tpl.subject, body: tpl.body, format: tpl.format }, ctx)
  return { subject: r.subject, html: r.html, text: r.text }
}

// ── Creating a test ───────────────────────────────────────────

async function loadTemplates(userId, channel, ids) {
  const out = []
  for (const id of ids) {
    // One template library for both channels (Email Compose).
    const t = await getTemplateForUser(userId, id)
    if (!t) throw new PlacementError('One of the selected templates no longer exists.', 404)
    if (!String(t.subject || '').trim()) throw new PlacementError(`Template "${t.name}" has no subject.`, 422)
    out.push({
      position: out.length,
      template_id: t.id,
      name: t.name,
      subject: t.subject,
      body: t.body || '',
      // Domain: how Resend sends it (rich → html). Gmail: the template's own format.
      format: channel === 'domain' ? domainFormat(t.format) : t.format || 'rich',
    })
  }
  return out
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uniqueIds(raw) {
  if (!Array.isArray(raw)) return []
  return [...new Set(raw.map(String).filter((id) => UUID_RE.test(id)))]
}

export async function createPlacementTest(user, input = {}) {
  const channel = input.channel === 'domain' ? 'domain' : 'gmail'
  if (channel === 'domain' && user.role !== 'admin') {
    throw new PlacementError('Domain placement tests are for admins only.', 403)
  }

  const templateIds = uniqueIds(input.templateIds)
  if (!templateIds.length) throw new PlacementError('Pick at least one template.', 422)
  if (templateIds.length > MAX_TEMPLATES_PER_TEST) {
    throw new PlacementError(`Pick at most ${MAX_TEMPLATES_PER_TEST} templates per test.`, 422)
  }

  let seeds = (await listSeeds(user.id)).filter((s) => s.status === 'active')
  const seedIds = uniqueIds(input.seedIds)
  if (seedIds.length) seeds = seeds.filter((s) => seedIds.includes(s.id))
  if (!seeds.length) throw new PlacementError('Connect at least one seed inbox first.', 422, 'no_seeds')

  let sender
  if (channel === 'gmail') {
    const token = await getValidAccessToken(user.id)
    if (!token.accessToken) {
      throw new PlacementError('Your Gmail account needs to be reconnected before it can send.', 409, 'reconnect')
    }
    const { data: profile } = await supabase.from('profiles').select('email, name').eq('id', user.id).maybeSingle()
    const email = lower(profile?.email || user.email)
    if (!email) throw new PlacementError('Could not determine your sending address.', 409)
    sender = { fromEmail: email, fromName: profile?.name || null, replyTo: null }
    // Mail you send to yourself never goes through Gmail's tab classifier.
    seeds = seeds.filter((s) => s.email !== email)
    if (!seeds.length) {
      throw new PlacementError('Your only seed inbox is the account you send from. Connect a different Gmail account.', 422)
    }
  } else {
    requireConfigured()
    sender = resolveSender(input)
  }

  const templates = await loadTemplates(user.id, channel, templateIds)
  const name =
    String(input.name || '').trim().slice(0, 200) ||
    `${channel === 'gmail' ? 'Gmail' : 'Domain'} test · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`

  const { data: test, error } = await supabase
    .from('placement_tests')
    .insert({
      user_id: user.id,
      channel,
      name,
      status: 'sending',
      from_email: sender.fromEmail,
      from_name: sender.fromName,
      reply_to: sender.replyTo,
      templates: templates.map((t) => ({ ...t, track: channel === 'gmail' ? trackOptions(input) : undefined })),
      template_count: templates.length,
      seed_count: seeds.length,
      total: templates.length * seeds.length,
    })
    .select('*')
    .single()
  if (error) throw error

  // Templates interleaved per seed, so a slow inbox doesn't see one template
  // arrive long after the others.
  const rows = []
  for (const seed of seeds) {
    for (const t of templates) {
      rows.push({
        test_id: test.id,
        user_id: user.id,
        seed_id: seed.id,
        seed_email: seed.email,
        template_position: t.position,
        template_id: t.template_id,
        template_name: t.name,
      })
    }
  }
  const { error: rErr } = await supabase.from('placement_results').insert(rows)
  if (rErr) {
    await supabase.from('placement_tests').delete().eq('id', test.id)
    throw rErr
  }

  runTest(test.id).catch((err) => console.error('[placement] run failed:', err))
  return test
}

function trackOptions(input) {
  return { opens: input.trackOpens !== false, clicks: input.trackClicks !== false }
}

// ── Sending ───────────────────────────────────────────────────

const running = new Set()

async function runTest(testId) {
  if (running.has(testId)) return
  running.add(testId)
  try {
    const { data: test } = await supabase.from('placement_tests').select('*').eq('id', testId).maybeSingle()
    if (!test || test.status !== 'sending') return

    const { data: results } = await supabase
      .from('placement_results')
      .select('id, seed_id, seed_email, template_position')
      .eq('test_id', testId)
      .eq('status', 'queued')
      .order('created_at', { ascending: true })

    const seeds = new Map()
    const seedIds = [...new Set((results || []).map((r) => r.seed_id).filter(Boolean))]
    if (seedIds.length) {
      const { data } = await supabase.from('placement_seeds').select('id, email, name').in('id', seedIds)
      for (const s of data || []) seeds.set(s.id, s)
    }
    const templates = new Map((test.templates || []).map((t) => [t.position, t]))

    let gmailToken = null
    let first = true
    for (const r of results || []) {
      // Claim it: only a 'queued' row is sent, so a restart never sends twice.
      const { data: claimed } = await supabase
        .from('placement_results')
        .update({ status: 'sending' })
        .eq('id', r.id)
        .eq('status', 'queued')
        .select('id')
      if (!claimed?.length) continue

      if (!first) await sleep(SEND_GAP_MS[test.channel])
      first = false

      const seed = seeds.get(r.seed_id) || { email: r.seed_email, name: null }
      const tpl = templates.get(r.template_position)
      try {
        const content = renderFor(test, tpl, seed)
        if (!content.subject) throw new PlacementError('The subject is empty after filling in variables.')
        let sent
        if (test.channel === 'gmail') {
          if (!gmailToken) {
            const t = await getValidAccessToken(test.user_id)
            if (!t.accessToken) throw new PlacementError('Gmail account disconnected.', 409, 'reconnect')
            gmailToken = t.accessToken
          }
          sent = await sendViaGmail(gmailToken, test, tpl, r.id, seed.email, content)
        } else {
          sent = await sendViaResend(test, r.id, seed.email, content)
        }
        await supabase
          .from('placement_results')
          .update({
            status: 'sent',
            subject: content.subject,
            provider_id: sent.providerId,
            message_id: sent.messageId,
            sent_at: new Date().toISOString(),
          })
          .eq('id', r.id)
      } catch (err) {
        if (err?.status === 401) gmailToken = null
        await supabase
          .from('placement_results')
          .update({ status: 'failed', error: String(err?.message || 'send failed').slice(0, 500) })
          .eq('id', r.id)
      }
    }

    const counts = await statusCounts(testId)
    const anySent = (counts.sent || 0) + (counts.found || 0) > 0
    await supabase
      .from('placement_tests')
      .update(
        anySent
          ? { status: 'checking', sent_at: new Date().toISOString() }
          : { status: 'failed', last_error: 'No test email could be sent.', completed_at: new Date().toISOString() }
      )
      .eq('id', testId)
      .eq('status', 'sending')
    if (anySent) scheduleChecks(testId)
  } finally {
    running.delete(testId)
  }
}

async function sendViaGmail(accessToken, test, tpl, resultId, to, content) {
  const from = test.from_name ? `${String(test.from_name).replace(/["\\<>\r\n]/g, '')} <${test.from_email}>` : test.from_email
  // Plain-text templates carry no tracking, exactly like a real send.
  const html = content.html != null ? instrumentLikeCampaign(content.html, resultId, tpl.track || {}) : null
  const res = await fetch(`${GMAIL_API}/messages/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: buildGmailRaw({ from, to, subject: content.subject, html, text: content.text }) }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const err = new Error(`Gmail refused the email (${res.status}): ${body.slice(0, 200)}`)
    err.status = res.status
    throw err
  }
  const data = await res.json()
  // Gmail rewrites Message-ID, so read it back; that is what lets the seed
  // side find this exact copy. Needs gmail.readonly — without it we fall back
  // to matching by subject.
  let messageId = null
  try {
    const meta = await gmailGet(accessToken, `/messages/${data.id}?format=metadata&metadataHeaders=Message-ID`)
    messageId = header(meta, 'message-id')
  } catch {
    /* best effort */
  }
  return { providerId: data.id || null, messageId }
}

async function sendViaResend(test, resultId, to, content) {
  try {
    const res = await resendSend({
      from: formatFrom(test.from_name, test.from_email),
      to,
      subject: content.subject,
      text: content.text || ' ',
      html: content.html || undefined,
      replyTo: test.reply_to || undefined,
      // Same header a campaign send carries; here it is also our match key.
      headers: { 'X-Entity-Ref-ID': resultId },
      idempotencyKey: `placement/${resultId}`,
    })
    return { providerId: res?.id || null, messageId: null }
  } catch (err) {
    if (err instanceof ResendError) throw new Error(`Resend refused the email: ${err.message}`)
    throw err
  }
}

function header(message, name) {
  const h = (message?.payload?.headers || []).find((x) => lower(x.name) === name)
  return h?.value?.trim() || null
}

const normMsgId = (v) => lower(v).replace(/^<|>$/g, '')

async function statusCounts(testId) {
  const { data } = await supabase.from('placement_results').select('status').eq('test_id', testId)
  const out = {}
  for (const r of data || []) out[r.status] = (out[r.status] || 0) + 1
  return out
}

// ── Checking the seed inboxes ─────────────────────────────────

const checking = new Map() // testId → promise
const timers = new Map()

function scheduleChecks(testId) {
  if (timers.has(testId)) return
  const handles = CHECK_DELAYS_MS.map((ms) => {
    const h = setTimeout(() => checkTest(testId).catch((err) => console.error('[placement] check failed:', err)), ms)
    h.unref?.()
    return h
  })
  timers.set(testId, handles)
  const cleanup = setTimeout(() => timers.delete(testId), CHECK_DELAYS_MS.at(-1) + 5_000)
  cleanup.unref?.()
}

export function checkTest(testId, { force = false } = {}) {
  if (checking.has(testId)) return checking.get(testId)
  const p = doCheck(testId, { force }).finally(() => checking.delete(testId))
  checking.set(testId, p)
  return p
}

async function doCheck(testId, { force }) {
  const { data: test } = await supabase.from('placement_tests').select('*').eq('id', testId).maybeSingle()
  if (!test || test.status !== 'checking') return
  if (!force && test.last_checked_at && Date.now() - new Date(test.last_checked_at).getTime() < MIN_CHECK_INTERVAL_MS) return

  const { data: pending } = await supabase
    .from('placement_results')
    .select('id, seed_id, subject, message_id, sent_at')
    .eq('test_id', testId)
    .eq('status', 'sent')

  const bySeed = new Map()
  for (const r of pending || []) {
    if (!bySeed.has(r.seed_id)) bySeed.set(r.seed_id, [])
    bySeed.get(r.seed_id).push(r)
  }

  for (const [seedId, rows] of bySeed) {
    const { data: seed } = seedId
      ? await supabase.from('placement_seeds').select('*').eq('id', seedId).maybeSingle()
      : { data: null }
    if (!seed) {
      await failResults(rows, 'Seed inbox was removed.')
      continue
    }
    try {
      const token = await seedAccessToken(seed)
      const matches = await findCopies(token, test, rows)
      const now = new Date().toISOString()
      for (const [resultId, msg] of matches) {
        await supabase
          .from('placement_results')
          .update({
            status: 'found',
            placement: placementFromLabels(msg.labelIds),
            labels: msg.labelIds || [],
            found_at: now,
          })
          .eq('id', resultId)
          .eq('status', 'sent')
      }
      await supabase.from('placement_seeds').update({ last_checked_at: now }).eq('id', seed.id)
    } catch (err) {
      if (err?.seedDisconnected) {
        await failResults(rows, 'Seed inbox disconnected — reconnect it and run the test again.')
      } else {
        console.error(`[placement] checking seed ${seed.email} failed:`, err?.message || err)
      }
    }
  }

  const done = test.sent_at && Date.now() - new Date(test.sent_at).getTime() > NOT_FOUND_AFTER_MS
  if (done) {
    await supabase.from('placement_results').update({ status: 'not_found' }).eq('test_id', testId).eq('status', 'sent')
  }
  const counts = await statusCounts(testId)
  const open = (counts.sent || 0) + (counts.sending || 0) + (counts.queued || 0)
  await supabase
    .from('placement_tests')
    .update({
      last_checked_at: new Date().toISOString(),
      ...(open === 0 ? { status: 'completed', completed_at: new Date().toISOString() } : {}),
    })
    .eq('id', testId)
}

async function failResults(rows, message) {
  if (!rows.length) return
  await supabase
    .from('placement_results')
    .update({ status: 'failed', error: message })
    .in('id', rows.map((r) => r.id))
    .eq('status', 'sent')
}

/* Find each pending copy in one seed mailbox. Returns Map(resultId → message).
   Matching, most exact first:
     domain → our X-Entity-Ref-ID header (= result id)
     gmail  → the RFC 822 Message-ID read back after sending
     else   → same sender + same subject, earliest unclaimed copy */
async function findCopies(token, test, rows) {
  const earliest = Math.min(...rows.map((r) => new Date(r.sent_at || Date.now()).getTime()))
  const after = Math.floor(earliest / 1000) - 120
  const q = `from:${test.from_email} after:${after}`
  const list = await gmailGet(
    token,
    `/messages?includeSpamTrash=true&maxResults=100&q=${encodeURIComponent(q)}`
  )

  const metas = []
  const ids = (list.messages || []).map((m) => m.id)
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(
      ids.slice(i, i + 5).map((id) =>
        gmailGet(
          token,
          `/messages/${id}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=X-Entity-Ref-ID&metadataHeaders=Subject`
        ).catch(() => null)
      )
    )
    metas.push(...batch.filter(Boolean))
  }
  metas.sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0))

  const found = new Map()
  const used = new Set()
  const take = (r, m) => {
    found.set(r.id, m)
    used.add(m.id)
  }

  for (const r of rows) {
    const m =
      test.channel === 'domain'
        ? metas.find((x) => !used.has(x.id) && lower(header(x, 'x-entity-ref-id')) === r.id)
        : r.message_id
          ? metas.find((x) => !used.has(x.id) && normMsgId(header(x, 'message-id')) === normMsgId(r.message_id))
          : null
    if (m) take(r, m)
  }
  // Fallback for copies without an exact key (Gmail sender lacking read scope).
  for (const r of rows) {
    if (found.has(r.id) || test.channel === 'domain' || r.message_id) continue
    const sentAt = new Date(r.sent_at || 0).getTime()
    const m = metas.find(
      (x) =>
        !used.has(x.id) &&
        header(x, 'subject') === r.subject &&
        Number(x.internalDate || 0) >= sentAt - 120_000
    )
    if (m) take(r, m)
  }
  return found
}

// ── Reading tests ─────────────────────────────────────────────

function tally(rows) {
  const t = { total: rows.length, found: 0, notFound: 0, failed: 0, pending: 0 }
  for (const p of PLACEMENTS) t[p] = 0
  for (const r of rows) {
    if (r.status === 'found') {
      t.found++
      t[r.placement || 'other']++
    } else if (r.status === 'not_found') t.notFound++
    else if (r.status === 'failed') t.failed++
    else t.pending++
  }
  return t
}

export async function listTests(userId, { channel = null, page = 1, pageSize = 20 } = {}) {
  let q = supabase
    .from('placement_tests')
    .select('id, channel, name, status, from_email, template_count, seed_count, total, created_at, completed_at, last_error', {
      count: 'exact',
    })
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .range((page - 1) * pageSize, page * pageSize - 1)
  if (channel) q = q.eq('channel', channel)
  const { data, error, count } = await q
  if (error) throw error

  const ids = (data || []).map((t) => t.id)
  const byTest = new Map(ids.map((id) => [id, []]))
  if (ids.length) {
    const { data: rows } = await supabase
      .from('placement_results')
      .select('test_id, status, placement')
      .in('test_id', ids)
    for (const r of rows || []) byTest.get(r.test_id)?.push(r)
  }
  return {
    tests: (data || []).map((t) => ({ ...t, tally: tally(byTest.get(t.id) || []) })),
    total: count || 0,
    page,
    pageSize,
  }
}

export async function getTest(userId, testId) {
  const { data: test, error } = await supabase
    .from('placement_tests')
    .select('*')
    .eq('id', testId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!test) throw new PlacementError('Test not found.', 404)

  // Reading a test that is still waiting for copies is also a nudge to look
  // again — so results keep coming in even after a backend restart.
  if (test.status === 'checking') {
    const stale = !test.last_checked_at || Date.now() - new Date(test.last_checked_at).getTime() > MIN_CHECK_INTERVAL_MS
    if (stale) checkTest(test.id).catch((err) => console.error('[placement] check failed:', err))
  }

  const { data: results } = await supabase
    .from('placement_results')
    .select('id, seed_email, template_position, template_name, subject, status, placement, labels, error, sent_at, found_at')
    .eq('test_id', testId)
    .order('template_position', { ascending: true })
    .order('seed_email', { ascending: true })

  const templates = (test.templates || []).map((t) => {
    const rows = (results || []).filter((r) => r.template_position === t.position)
    return { position: t.position, templateId: t.template_id, name: t.name, subject: t.subject, tally: tally(rows) }
  })
  const { templates: _snapshot, ...rest } = test
  return { test: { ...rest, tally: tally(results || []) }, templates, results: results || [] }
}

export async function recheckTest(userId, testId) {
  const { data } = await supabase.from('placement_tests').select('id, status').eq('id', testId).eq('user_id', userId).maybeSingle()
  if (!data) throw new PlacementError('Test not found.', 404)
  if (data.status === 'checking') await checkTest(testId, { force: true })
  return getTest(userId, testId)
}

export async function deleteTest(userId, testId) {
  const { data, error } = await supabase
    .from('placement_tests')
    .delete()
    .eq('id', testId)
    .eq('user_id', userId)
    .neq('status', 'sending')
    .select('id')
  if (error) throw error
  if (!data?.length) throw new PlacementError('Test not found, or still sending.', 404)
  for (const h of timers.get(testId) || []) clearTimeout(h)
  timers.delete(testId)
}

/* Per-template placement across every finished result of the last 90 days:
   the number that answers "which template reaches Primary?". */
export async function placementSummary(userId, channel) {
  const since = new Date(Date.now() - 90 * 86400e3).toISOString()
  const { data, error } = await supabase
    .from('placement_results')
    .select('template_id, template_name, status, placement, test_id, test:placement_tests!inner(channel)')
    .eq('user_id', userId)
    .eq('test.channel', channel === 'domain' ? 'domain' : 'gmail')
    .in('status', ['found', 'not_found'])
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(20000)
  if (error) throw error

  const groups = new Map()
  for (const r of data || []) {
    const key = r.template_id || r.template_name
    if (!groups.has(key)) groups.set(key, { templateId: r.template_id, name: r.template_name, rows: [], tests: new Set() })
    const g = groups.get(key)
    g.rows.push(r)
    g.tests.add(r.test_id)
  }
  return [...groups.values()]
    .map((g) => ({ templateId: g.templateId, name: g.name, tests: g.tests.size, tally: tally(g.rows) }))
    .sort((a, b) => b.tally.total - a.tally.total)
}

// ── Startup ───────────────────────────────────────────────────

/* A restart interrupts in-flight tests. A row caught mid-send can't be known
   to have gone out (Gmail has no idempotency key), so it is marked failed
   instead of risking a duplicate; queued rows resume; checks are rescheduled. */
export async function resumePlacementTests() {
  const { data } = await supabase.from('placement_tests').select('id, status').in('status', ['sending', 'checking'])
  for (const t of data || []) {
    if (t.status === 'sending') {
      await supabase
        .from('placement_results')
        .update({ status: 'failed', error: 'Interrupted by a server restart.' })
        .eq('test_id', t.id)
        .eq('status', 'sending')
      runTest(t.id).catch((err) => console.error('[placement] resume failed:', err))
    } else {
      scheduleChecks(t.id)
    }
  }
}
