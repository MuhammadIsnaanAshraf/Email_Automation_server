// ─────────────────────────────────────────────────────────────
// Zenviqo — Domain sender tick (Supabase Edge Function)
//
// Sends due rows of `domain_sends` through Resend from the platform's own
// verified domain. Invoked every minute by pg_cron
// (migrations/20240127000001_domain_send_cron.sql). Completely separate from
// the Gmail `send-tick`: different queue, claim function, transport.
//
// Each run:
//   1. claim_domain_sends() hands over a small batch of due rows atomically
//      (FOR UPDATE SKIP LOCKED — overlapping ticks never share a row) and has
//      already removed suppressed addresses.
//   2. Each row is rendered with the SAME template engine the admin previewed
//      (../_shared/domainTemplate.js) from the campaign's template snapshot and
//      the row's own field snapshot, then sent with Idempotency-Key = row id.
//   3. Requests are spaced to DOMAIN_SEND_RATE_PER_SECOND (Resend's API limit
//      defaults to 2/s), within a time budget well under the 60s cron period.
//   4. Touched campaigns are rolled up (counters, sending → completed).
//
// Transactional email: no tracking pixel, no link rewriting, no marketing
// headers. Plain-text templates go out as text only; HTML templates carry a
// generated plain-text alternative.
// ─────────────────────────────────────────────────────────────

import { createClient } from 'npm:@supabase/supabase-js@2'
import { renderTemplate } from '../_shared/domainTemplate.js'
import { sendViaResend, formatFrom, type EmailPayload, type Outcome } from './resend.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || ''
const FROM_DOMAIN = (Deno.env.get('RESEND_FROM_DOMAIN') || '').trim().toLowerCase()
const TICK_SECRET = Deno.env.get('DOMAIN_SEND_TICK_SECRET') || Deno.env.get('SEND_TICK_SECRET') || ''

const RATE_PER_SECOND = clamp(Number(Deno.env.get('DOMAIN_SEND_RATE_PER_SECOND') ?? '2'), 0.1, 50)
const MAX_PER_TICK = clamp(Number(Deno.env.get('DOMAIN_SEND_MAX_PER_TICK') ?? '80'), 1, 1000)
const MAX_ATTEMPTS = clamp(Number(Deno.env.get('DOMAIN_SEND_MAX_ATTEMPTS') ?? '5'), 1, 20)
// Stop claiming new work after this long so a tick always finishes (and
// releases what it holds) before the next one starts.
const TIME_BUDGET_MS = clamp(Number(Deno.env.get('DOMAIN_SEND_TIME_BUDGET_MS') ?? '45000'), 5000, 55000)
const BATCH = 10

function clamp(n: number, lo: number, hi: number) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : lo
}

console.log('[domain-send-tick] module init; env present:', {
  SUPABASE_URL: !!SUPABASE_URL,
  SERVICE_ROLE: !!SERVICE_ROLE,
  RESEND_API_KEY: !!RESEND_API_KEY,
  RESEND_FROM_DOMAIN: FROM_DOMAIN || null,
  TICK_SECRET: !!TICK_SECRET,
})

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
})

interface Send {
  id: string
  campaign_id: string
  user_id: string
  email: string
  normalized_email: string
  fields: Record<string, unknown> | null
  template_position: number
  attempts: number
}

interface CampaignTemplate {
  position: number
  subject: string
  format: 'text' | 'html'
  body: string
}

interface Campaign {
  id: string
  status: string
  from_name: string
  from_email: string
  reply_to: string | null
  missing_policy: 'block' | 'skip' | 'blank'
  daily_limit: number
  templates: Map<number, CampaignTemplate>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const nowIso = () => new Date().toISOString()

// ── Outcome writers ──────────────────────────────────────────
async function markSent(id: string, resendId: string) {
  const { error } = await supabase
    .from('domain_sends')
    .update({ status: 'sent', sent_at: nowIso(), resend_id: resendId, error: null, locked_at: null })
    .eq('id', id)
  if (error) console.error('[domain-send-tick] markSent failed — will be recovered by idempotent retry:', { id, error })
}

async function markFailed(id: string, error: string) {
  await supabase.from('domain_sends').update({ status: 'failed', error: error.slice(0, 1000), locked_at: null }).eq('id', id)
}

async function markSkipped(id: string, error: string) {
  await supabase.from('domain_sends').update({ status: 'skipped', error: error.slice(0, 1000), locked_at: null }).eq('id', id)
}

async function markCanceled(id: string) {
  await supabase.from('domain_sends').update({ status: 'canceled', locked_at: null }).eq('id', id)
}

/* Hand a claimed row back to the queue. `countAttempt: false` undoes the
   increment claim_domain_sends made — used when the row was never really
   tried (paused campaign, account-level problem, rate limit, time budget). */
async function release(send: Send, delayMs: number, error: string | null, countAttempt = false) {
  await supabase
    .from('domain_sends')
    .update({
      status: 'scheduled',
      locked_at: null,
      scheduled_at: new Date(Date.now() + Math.max(0, delayMs)).toISOString(),
      attempts: countAttempt ? send.attempts : Math.max(0, send.attempts - 1),
      ...(error ? { error: error.slice(0, 1000) } : {}),
    })
    .eq('id', send.id)
    .eq('status', 'sending')
}

async function retryOrFail(send: Send, message: string) {
  if (send.attempts >= MAX_ATTEMPTS) {
    await markFailed(send.id, `${message} (gave up after ${send.attempts} attempts)`)
    return 'failed'
  }
  // 1, 2, 4, 8 … minutes, capped at 30.
  const backoff = Math.min(30, 2 ** Math.max(0, send.attempts - 1)) * 60_000
  await release(send, backoff, message, true)
  return 'retry'
}

async function setCampaignError(campaignId: string, message: string | null) {
  await supabase.from('domain_campaigns').update({ last_error: message }).eq('id', campaignId)
}

// ── Campaign cache (one load per campaign per tick) ──────────
const campaignCache = new Map<string, Campaign | null>()

async function loadCampaigns(ids: string[]) {
  const missing = ids.filter((id) => !campaignCache.has(id))
  if (!missing.length) return
  const [{ data: rows, error }, { data: tpls, error: tErr }] = await Promise.all([
    supabase.from('domain_campaigns').select('id, status, from_name, from_email, reply_to, missing_policy, daily_limit').in('id', missing),
    supabase.from('domain_campaign_templates').select('campaign_id, position, subject, format, body').in('campaign_id', missing),
  ])
  if (error || tErr) throw error || tErr
  for (const id of missing) campaignCache.set(id, null)
  for (const r of rows || []) {
    campaignCache.set(r.id, { ...r, templates: new Map() } as Campaign)
  }
  for (const t of tpls || []) {
    campaignCache.get(t.campaign_id)?.templates.set(t.position, t as CampaignTemplate)
  }
}

// ── Daily limit (enforced at send time) ──────────────────────
/* The schedule is built to respect the campaign's daily limit, but retries,
   a resume after a pause, or a throttled hour can bunch sends together. This
   is the guarantee: at most daily_limit emails per campaign per UTC day. */
const sentToday = new Map<string, number>()

function nextUtcMidnight(): Date {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1))
}

async function countSentToday(campaignId: string): Promise<number> {
  if (sentToday.has(campaignId)) return sentToday.get(campaignId)!
  const d = new Date()
  const midnight = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString()
  const { count, error } = await supabase
    .from('domain_sends')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .eq('status', 'sent')
    .gte('sent_at', midnight)
  if (error) throw error
  sentToday.set(campaignId, count || 0)
  return count || 0
}

/* Day is full: move the campaign's remaining queue to the next UTC day
   (spacing kept) and hand this row back. */
async function deferToTomorrow(send: Send) {
  const until = nextUtcMidnight()
  const { error } = await supabase.rpc('defer_domain_sends', { p_campaign_id: send.campaign_id, p_until: until.toISOString() })
  // Function missing (migration not run yet): this row alone waits.
  if (error) console.error('[domain-send-tick] defer_domain_sends failed; deferring one row', error)
  await release(send, until.getTime() - Date.now(), null)
}

async function refreshStatus(campaignId: string): Promise<string | null> {
  const { data } = await supabase.from('domain_campaigns').select('status').eq('id', campaignId).maybeSingle()
  return data?.status ?? null
}

// ── One send ─────────────────────────────────────────────────
type Result = 'sent' | 'failed' | 'skipped' | 'retry' | 'released' | 'stop'

async function processSend(send: Send, successCampaigns: Set<string>): Promise<Result> {
  const campaign = campaignCache.get(send.campaign_id)
  if (!campaign) {
    await markFailed(send.id, 'campaign_missing')
    return 'failed'
  }

  // Paused / canceled between claim and now (re-read: cache may be stale).
  const status = await refreshStatus(send.campaign_id)
  if (status === 'canceled') {
    await markCanceled(send.id)
    return 'released'
  }
  if (status !== 'scheduled' && status !== 'sending') {
    await release(send, 0, null)
    return 'released'
  }

  // Defence in depth: never send as a domain other than the configured one.
  const fromDomain = campaign.from_email.split('@').pop()?.toLowerCase()
  // Only THIS campaign is affected, so the rest of the tick carries on.
  if (!FROM_DOMAIN || fromDomain !== FROM_DOMAIN) {
    const msg = `Sender ${campaign.from_email} is not on the configured domain (${FROM_DOMAIN || 'RESEND_FROM_DOMAIN unset'}).`
    await setCampaignError(send.campaign_id, msg)
    await release(send, 5 * 60_000, msg)
    return 'released'
  }

  if ((await countSentToday(send.campaign_id)) >= (campaign.daily_limit || Infinity)) {
    await deferToTomorrow(send)
    return 'released'
  }

  // Suppressed in the seconds since the claim (webhook ran concurrently)?
  const { data: sup } = await supabase
    .from('domain_suppressions')
    .select('reason')
    .eq('user_id', send.user_id)
    .eq('normalized_email', send.normalized_email)
    .maybeSingle()
  if (sup) {
    await markSkipped(send.id, `suppressed_${sup.reason}`)
    return 'skipped'
  }

  const template = campaign.templates.get(send.template_position)
  if (!template) {
    await markFailed(send.id, `template_missing (position ${send.template_position})`)
    return 'failed'
  }

  const rendered = renderTemplate(template, (send.fields || {}) as Record<string, string>)
  if (rendered.missing.length && campaign.missing_policy !== 'blank') {
    // The create-time check makes this unreachable; kept so a gap can never
    // go out as a half-filled email.
    await markSkipped(send.id, `missing_variables: ${rendered.missing.join(', ')}`)
    return 'skipped'
  }
  if (!rendered.subject) {
    await markFailed(send.id, 'empty_subject')
    return 'failed'
  }

  const payload: EmailPayload = {
    from: formatFrom(campaign.from_name, campaign.from_email),
    to: [send.email],
    subject: rendered.subject,
    text: rendered.text || ' ',
    // Unique per email: stops Gmail collapsing separate transactional emails
    // with the same subject into one thread.
    headers: { 'X-Entity-Ref-ID': send.id },
    tags: [
      { name: 'campaign_id', value: send.campaign_id },
      { name: 'send_id', value: send.id },
    ],
  }
  if (rendered.html) payload.html = rendered.html
  if (campaign.reply_to) payload.reply_to = campaign.reply_to

  let outcome: Outcome = await sendViaResend(RESEND_API_KEY, payload, `domain-send/${send.id}`)

  // A short per-second throttle: wait it out once and retry the same email.
  if (outcome.kind === 'throttled' && !outcome.stopTick && outcome.retryInMs <= 5_000) {
    await sleep(outcome.retryInMs)
    outcome = await sendViaResend(RESEND_API_KEY, payload, `domain-send/${send.id}`)
  }

  switch (outcome.kind) {
    case 'sent':
      await markSent(send.id, outcome.id)
      successCampaigns.add(send.campaign_id)
      sentToday.set(send.campaign_id, (sentToday.get(send.campaign_id) || 0) + 1)
      return 'sent'
    case 'permanent':
      await markFailed(send.id, outcome.message)
      return 'failed'
    case 'transient':
      return await retryOrFail(send, outcome.message) as Result
    case 'throttled':
      await release(send, outcome.retryInMs, outcome.message)
      if (outcome.stopTick) await setCampaignError(send.campaign_id, outcome.message)
      return outcome.stopTick ? 'stop' : 'released'
    case 'account':
      await release(send, outcome.retryInMs, outcome.message)
      await setCampaignError(send.campaign_id, outcome.message)
      return 'stop'
  }
}

// ── Tick ─────────────────────────────────────────────────────
async function tick() {
  const started = Date.now()
  const gapMs = Math.ceil(1000 / RATE_PER_SECOND)
  const touched = new Set<string>()
  const successCampaigns = new Set<string>()
  const summary: Record<string, number> = { sent: 0, failed: 0, skipped: 0, retry: 0, released: 0 }
  let processed = 0
  let stopped = false
  campaignCache.clear()
  sentToday.clear()

  while (!stopped && processed < MAX_PER_TICK && Date.now() - started < TIME_BUDGET_MS) {
    const { data: batch, error } = await supabase.rpc('claim_domain_sends', {
      p_limit: Math.min(BATCH, MAX_PER_TICK - processed),
    })
    if (error) throw error
    const sends = (batch || []) as Send[]
    if (!sends.length) break

    await loadCampaigns([...new Set(sends.map((s) => s.campaign_id))])

    for (let i = 0; i < sends.length; i++) {
      const send = sends[i]
      if (stopped || Date.now() - started >= TIME_BUDGET_MS) {
        // Out of time (or told to stop): give back what we're still holding.
        await Promise.all(sends.slice(i).map((s) => release(s, 0, null)))
        break
      }
      const t0 = Date.now()
      touched.add(send.campaign_id)
      let result: Result
      try {
        result = await processSend(send, successCampaigns)
      } catch (err) {
        console.error('[domain-send-tick] unexpected error for send', send.id, err)
        result = (await retryOrFail(send, `internal: ${String((err as Error)?.message || err)}`)) as Result
      }
      processed++
      if (result === 'stop') {
        stopped = true
        summary.released++
      } else {
        summary[result] = (summary[result] || 0) + 1
      }
      const wait = gapMs - (Date.now() - t0)
      if (wait > 0 && result === 'sent') await sleep(wait)
    }
  }

  // Clear a stale account-level error once the campaign sends again.
  await Promise.all([...successCampaigns].map((id) => setCampaignError(id, null)))
  await Promise.all(
    [...touched].map(async (id) => {
      const { error } = await supabase.rpc('refresh_domain_campaign', { p_campaign_id: id })
      if (error) console.error('[domain-send-tick] refresh failed', id, error)
    })
  )

  return { ...summary, processed, campaigns: touched.size, ms: Date.now() - started, stopped }
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method_not_allowed', { status: 405 })
  const secret = req.headers.get('x-tick-secret') || ''
  if (!TICK_SECRET || !timingSafeEqual(secret, TICK_SECRET)) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
  }
  if (!RESEND_API_KEY || !FROM_DOMAIN) {
    console.error('[domain-send-tick] RESEND_API_KEY / RESEND_FROM_DOMAIN not set — nothing sent')
    return new Response(JSON.stringify({ error: 'not_configured' }), { status: 503 })
  }
  try {
    const result = await tick()
    if (result.processed) console.log('[domain-send-tick] done', result)
    return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } })
  } catch (err) {
    console.error('[domain-send-tick] tick failed', err)
    return new Response(JSON.stringify({ error: 'tick_failed' }), { status: 500 })
  }
})
