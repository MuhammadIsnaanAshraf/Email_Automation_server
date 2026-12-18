import { supabase } from '../lib/supabase.js'
import { GMAIL_FORMATS } from '../../supabase/functions/_shared/gmailMime.js'
import { env, clampGapSeconds } from '../config/env.js'
import { extractVariables } from '../lib/personalize.js'
import { computeSendTimes, frequencyToIntervalSeconds } from '../lib/scheduleSends.js'
import { getListForUser, getRecipients } from './lists.js'
import { getTemplateForUser } from './templates.js'
import { getValidAccessToken } from './connections.js'
import { partitionSuppressed } from './suppressions.js'
import { loadVerifications, verificationStats, isFlagged, verifyReason, normEmail } from './emailVerify.js'
import { parseRowRange, hasRange, describeRange, applyRowRange } from '../lib/rowRange.js'
import { ISSUE_LABELS } from '../lib/validateRecipients.js'

export class CampaignError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'CampaignError'
    this.status = status
  }
}

/* Create a campaign = pair a template (or freshly-written subject/body) with an
   uploaded list. The template content is SNAPSHOTTED onto the campaign so later
   edits/deletes to the template don't mutate an already-created campaign.

   Input: { name?, templateId?, subject?, body?, listId, scheduledAt?, frequency?,
            trackOpens?, trackClicks? }
   - If templateId is given, its subject/body are used (unless subject/body are
     also explicitly provided, which override — e.g. the user tweaked a loaded
     template before scheduling).
   - The list must belong to the user and have at least one valid recipient.
   - `trackOpens` / `trackClicks` switch on the open pixel and link redirects
     for this campaign's sends. Both default to ON, like every major platform;
     pass false to send the body untouched (replies are tracked either way —
     they need no instrumentation).
   - `scheduledAt` (ISO instant) books the campaign in the same step: the send
     timeline is materialized immediately, exactly as if the user had created a
     draft and then pressed play with that time. Omit it for a plain draft.

   Booking is all-or-nothing. Scheduling can legitimately fail after the row
   exists (Gmail disconnected, list emptied), and a campaign left sitting at
   status 'scheduled' with an empty outbox would never send and never complete —
   it would just lie in the queue forever. So a failed booking deletes the row it
   just created and rethrows: the caller either gets a scheduled campaign or gets
   an error, never a half-made one. */
export async function createCampaign(userId, input = {}) {
  const { templateId = null, listId, scheduledAt = null, frequency = {} } = input
  console.log("🚀 ~ createCampaign ~ frequency:", frequency)
  console.log("🚀 ~ createCampaign ~ scheduledAt:", scheduledAt)
  console.log("🚀 ~ createCampaign ~ listId:", listId)
  console.log("🚀 ~ createCampaign ~ templateId:", templateId)

  if (!listId) throw new CampaignError('A recipient list is required.', 422)

  // Optional slice of the sheet: "rows 10 to 40" (spreadsheet row numbers).
  // No range = the whole list, exactly as before.
  const range = parseRowRange(input.rowFrom, input.rowTo, (m) => new CampaignError(m, 422))
  const ranged = hasRange(range)
  const skipPreviouslySent = input.skipPreviouslySent === true
  // Email-check filter: leave out rows the verifier marked invalid, except
  // the ones the user ticked back in. Written only when used, so plain
  // campaigns never depend on migration 20240204000000.
  const verifyFilter = input.verifyFilter === true
  const includeFlagged = Array.isArray(input.includeFlagged)
    ? [...new Set(input.includeFlagged.map(String))].filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 50000)
    : []

  // Reject a bad time before creating anything, so an unusable timestamp can't
  // leave a stray campaign behind. Also tells us whether this is a real booking
  // or just "now", which is the same as no schedule at all.
  const { isScheduled: wantsSchedule } = normalizeStartAt(scheduledAt)

  const list = await getListForUser(userId, listId)
  if (!list) throw new CampaignError('Recipient list not found.', 404)
  if (list.status === 'archived') throw new CampaignError('That list has been archived.', 422)
  if (!list.valid_rows || list.valid_rows < 1) {
    throw new CampaignError('That list has no valid recipients to send to.', 422)
  }

  let totalRecipients = list.valid_rows
  if (ranged) {
    const { count, error: countErr } = await applyRowRange(
      supabase.from('recipients').select('id', { count: 'exact', head: true }).eq('list_id', listId).eq('is_valid', true),
      range
    )
    if (countErr) throw countErr
    if (!count) throw new CampaignError(`There are no valid recipients in ${describeRange(range)} of that list.`, 422)
    totalRecipients = count
  }

  // Resolve the content: explicit fields win, else fall back to the template.
  let subject = input.subject
  let body = input.body
  let template = null
  if (templateId) {
    template = await getTemplateForUser(userId, templateId)
    if (!template) throw new CampaignError('Template not found.', 404)
    if (subject === undefined) subject = template.subject
    if (body === undefined) body = template.body
  }
  subject = String(subject ?? '').trim()
  body = String(body ?? '')
  // How the email goes out (rich / text / html): explicit input wins, else
  // the template's. Snapshotted like subject/body.
  const format = GMAIL_FORMATS.includes(input.format) ? input.format : template?.format || 'rich'
  if (!subject) throw new CampaignError('A subject line is required.', 422)
  if (!body.trim()) throw new CampaignError('A message body is required.', 422)

  const name =
    String(input.name || '').trim() ||
    `${template?.name || 'Campaign'} → ${list.name}${ranged ? ` (${describeRange(range)})` : ''}`

  // Always born a draft. scheduleCampaign below is what promotes it, and only
  // once the outbox actually exists to back the promise.
  const status = 'draft'

  const { data, error } = await supabase
    .from('campaigns')
    .insert({
      user_id: userId,
      name,
      template_id: templateId,
      list_id: listId,
      subject,
      body,
      variables: extractVariables(subject, body),
      total_recipients: totalRecipients,
      status,
      scheduled_at: null,
      frequency: frequency && typeof frequency === 'object' ? frequency : {},
      track_opens: input.trackOpens !== false,
      track_clicks: input.trackClicks !== false,
      // Only written when not the default, so a rich campaign never depends
      // on the formats migration (20240131000000).
      ...(format !== 'rich' ? { format } : {}),
      // Only written when used, so creating a plain campaign never depends on
      // these newer columns (20240129000000_gmail_row_ranges.sql).
      ...(ranged ? { row_from: range.from, row_to: range.to } : {}),
      ...(skipPreviouslySent ? { skip_previously_sent: true } : {}),
      ...(verifyFilter ? { verify_filter: true, include_flagged_ids: includeFlagged } : {}),
    })
    .select()
    .single()
  if (error) throw error

  if (!wantsSchedule) return data

  try {
    const { campaign } = await scheduleCampaign(userId, data.id, {
      startAt: scheduledAt,
      frequency,
      // What the user reviewed on screen; scheduling refuses if it changed.
      expectedCount: input.expectedCount,
    })
    return campaign
  } catch (err) {
    // Undo the create so the user retries a clean form instead of collecting
    // orphaned drafts every time Gmail is disconnected.
    await supabase.from('campaigns').delete().eq('id', data.id).eq('user_id', userId)
    throw err
  }
}

/* All of a user's campaigns, newest first, enriched with the (current) template
   and list names for display. Uses a PostgREST embed via the FKs. */
export async function getCampaignsForUser(userId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('*, template:templates(id,name), list:recipient_lists(id,name,valid_rows)')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data
}

const CAMPAIGN_SORTABLE = new Set(['name', 'status', 'total_recipients', 'sent_count', 'created_at'])

export async function getCampaignsForUserPaginated(userId, { page = 1, pageSize = 50, filter = 'all', search = '', sort = 'created_at', dir = 'desc' } = {}) {
  const sortCol = CAMPAIGN_SORTABLE.has(sort) ? sort : 'created_at'
  const sortDir = dir === 'desc' ? { ascending: false } : { ascending: true }

  let query = supabase
    .from('campaigns')
    .select('*, template:templates(id,name), list:recipient_lists(id,name,valid_rows)', { count: 'exact' })
    .eq('user_id', userId)

  if (filter !== 'all') {
    query = query.eq('status', filter)
  }
  if (search) {
    query = query.ilike('name', `%${search}%`)
  }

  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  const { data, error, count } = await query
    .order(sortCol, sortDir)
    .range(from, to)

  if (error) throw error
  return { campaigns: data || [], total: count || 0, page, pageSize, filter, search, sort, dir }
}

export async function getCampaignForUser(userId, campaignId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('*, template:templates(id,name), list:recipient_lists(id,name,valid_rows)')
    .eq('id', campaignId)
    .eq('user_id', userId)
    .single()
  if (error) return null
  return data
}

/* The valid recipients a campaign will actually send to — the handoff the
   sending module consumes (campaign snapshot + these rows). */
export async function getCampaignRecipients(userId, campaignId, { page = 1, pageSize = 200 } = {}) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)
  if (!campaign.list_id) return { campaign, recipients: [], total: 0 }
  const range = { from: campaign.row_from ?? null, to: campaign.row_to ?? null }
  const { recipients, total } = await getRecipients(campaign.list_id, {
    filter: 'valid', page, pageSize, range: hasRange(range) ? range : null,
  })
  return { campaign, recipients, total }
}

const ALLOWED_STATUS = new Set(['draft', 'scheduled', 'sending', 'paused', 'completed', 'failed', 'canceled'])

/* Status transition — used by the frontend (pause/schedule) and, later, the
   sending module (sending → sent/failed). Stamps started_at / completed_at. */
export async function updateCampaignStatus(userId, campaignId, status) {
  if (!ALLOWED_STATUS.has(status)) throw new CampaignError('Unknown campaign status.', 422)
  const existing = await getCampaignForUser(userId, campaignId)
  if (!existing) throw new CampaignError('Campaign not found.', 404)

  /* Cancelling a campaign has to take its outbox with it.

     This lives HERE rather than only in cancelCampaign() because
     PATCH /campaigns/:id/status is a public route that accepts 'canceled'
     directly — and that is the path the queue's stop button actually took.
     Flipping the campaign row alone left every unsent row in campaign_sends
     still 'scheduled', so the tick kept claiming them and the emails kept
     going out from a campaign the user had cancelled.

     Order matters: the sends go first. Cancel them after flipping the campaign
     and there's a window where the UI says "canceled" while the queue is still
     live — the exact lie this is fixing. If the outbox can't be cleared we
     throw and leave the status alone, rather than claim a cancel that didn't
     happen. */
  if (status === 'canceled') {
    const { error: sendsErr } = await supabase
      .from('campaign_sends')
      .update({ status: 'canceled', locked_at: null, updated_at: new Date().toISOString() })
      .eq('campaign_id', campaignId)
      // Already sent/failed rows are history and stay as they are. 'sending'
      // rows are released too: one may already be mid-flight at Gmail, but any
      // that were merely claimed stop here instead of being retried later.
      .in('status', ['scheduled', 'sending'])
    if (sendsErr) throw sendsErr
  }

  const patch = { status, updated_at: new Date().toISOString() }
  if (status === 'sending' && !existing.started_at) patch.started_at = new Date().toISOString()
  if (status === 'completed' || status === 'failed' || status === 'canceled') {
    patch.completed_at = new Date().toISOString()
  }

  const { data, error } = await supabase
    .from('campaigns')
    .update(patch)
    .eq('id', campaignId)
    .eq('user_id', userId)
    .select()
    .single()
  if (error) throw error
  return data
}

export async function deleteCampaign(userId, campaignId) {
  const { error } = await supabase
    .from('campaigns')
    .delete()
    .eq('id', campaignId)
    .eq('user_id', userId)
  if (error) throw error
}

// ─────────────────────────────────────────────────────────────
// Module 4: Scheduling — materialize per-recipient send times
// ─────────────────────────────────────────────────────────────

const SENDS_INSERT_CHUNK = 1000

/* Both pacing knobs for an account in one round-trip. `gapSeconds` falls back
   to the platform default when the account has no override on file (NULL),
   so callers always get a concrete, usable number. */
export async function getUserSendSettings(userId) {
  const { data } = await supabase
    .from('user_settings')
    .select('daily_send_limit, send_gap_seconds')
    .eq('user_id', userId)
    .maybeSingle()

  return {
    dailyLimit: data?.daily_send_limit > 0 ? data.daily_send_limit : 400,
    gapSeconds: data?.send_gap_seconds != null
      ? clampGapSeconds(data.send_gap_seconds, env.sending.defaultGapSeconds)
      : env.sending.defaultGapSeconds,
    // Whether the gap above came from this account's own override or the
    // platform default — the admin UI shows the difference.
    gapIsCustom: data?.send_gap_seconds != null,
    platformDefaultGapSeconds: env.sending.defaultGapSeconds,
  }
}

/* A frequency object only counts as "explicitly requested" if it actually
   carries a number. `{}` (which is what a campaign created without one
   stores) is an object too, so a plain truthiness check would treat it as a
   real request and silently pin the campaign to the library default instead
   of falling through to the account's configured gap. */
function pickExplicitFrequency(frequency) {
  if (!frequency || typeof frequency !== 'object') return null
  const hasEvery = Number(frequency.every) > 0
  const hasCount = Number(frequency.count) > 0
  return hasEvery || hasCount ? frequency : null
}

/* How far behind "now" a requested start time may sit before we reject it.
   The browser computes the instant from the user's own clock, which can
   legitimately run a little behind the server's. Anything past this window is
   a real mistake — a stale form left open overnight, a mistyped year — and
   must never quietly become "blast the entire list immediately", which is
   what an unchecked past timestamp would do. */
export const START_AT_PAST_TOLERANCE_MS = 5 * 60 * 1000

/* Upper bound on how far ahead a campaign can be booked. Guards against a
   fat-fingered year (2026 → 2062) parking a list in the outbox forever. */
export const START_AT_MAX_HORIZON_MS = 365 * 24 * 60 * 60 * 1000

/* Resolve the requested start time into the instant the first email goes out.
   Omitted / empty means "start now", which is the behaviour every campaign had
   before scheduling existed — that path must stay exactly as it was.

   Returns { startAt, isScheduled } where isScheduled distinguishes a genuine
   future booking from an immediate start, so callers can tell the user which
   one they got. Pure and clock-injectable so it can be tested. */
export function normalizeStartAt(startAt, now = new Date()) {
  if (startAt == null || startAt === '') {
    return { startAt: new Date(now.getTime()), isScheduled: false }
  }

  const date = startAt instanceof Date ? new Date(startAt.getTime()) : new Date(startAt)
  if (Number.isNaN(date.getTime())) {
    throw new CampaignError('That send time isn\'t a valid date.', 422)
  }

  const drift = date.getTime() - now.getTime()
  if (drift < -START_AT_PAST_TOLERANCE_MS) {
    throw new CampaignError(
      'That send time has already passed. Pick a time in the future, or start sending now.',
      422
    )
  }
  if (drift > START_AT_MAX_HORIZON_MS) {
    throw new CampaignError('That send time is more than a year away.', 422)
  }

  // Inside the tolerance window but marginally behind us: clamp to now so the
  // pacing starts from a clean instant instead of making every send due at once.
  return { startAt: drift < 0 ? new Date(now.getTime()) : date, isScheduled: drift > 0 }
}

/* The pacing decision, isolated from all I/O so it can be reasoned about (and
   tested) on its own. Priority: an explicit per-schedule frequency, then the
   one the campaign was created with, then the account's configured gap.
   Returns both the interval to space sends by and the frequency object to
   persist — which always describes the gap ACTUALLY used, so a campaign
   record stays truthful even if the account's gap changes later. */
export function resolveSendInterval({ optsFrequency, campaignFrequency, userGapSeconds }) {
  const explicit = pickExplicitFrequency(optsFrequency) || pickExplicitFrequency(campaignFrequency)
  const intervalSeconds = explicit ? frequencyToIntervalSeconds(explicit) : userGapSeconds
  return {
    intervalSeconds,
    frequency: explicit || { count: 1, every: intervalSeconds, unit: 'seconds' },
  }
}

/* Page through every VALID recipient of a list (the ones that actually get
   emailed — invalid rows were flagged in Module 2 and are skipped here). */
async function loadAllValidRecipients(listId, range = null) {
  const pageSize = 1000
  const all = []
  for (let page = 1; ; page++) {
    const { recipients } = await getRecipients(listId, { filter: 'valid', page, pageSize, range })
    all.push(...recipients)
    if (recipients.length < pageSize) break
  }
  return all
}

/* Schedule a campaign: assign every valid recipient its own send time UP FRONT
   and write them to `campaign_sends`, then flip the campaign to 'scheduled'.
   This is the moment the whole timeline is decided; the background tick just
   sends whatever is due. Idempotent-guarded: refuses if sends already exist.

   `startAt` is what makes a campaign SCHEDULED rather than immediate: pass an
   ISO instant (the browser converts the user's chosen local day + time for us)
   and the first email goes out then, with the rest paced after it. Omit it and
   sending begins right away, which is what every campaign did before this
   existed. Nothing else about the pipeline changes — a future timeline is just
   a set of campaign_sends rows whose turn hasn't come yet, and the tick already
   ignores rows that aren't due.

   opts: { startAt?, frequency?, dailyLimit?, replace? } — all optional. The gap between
   sends is resolved in priority order: an explicit `frequency` here → the one
   stored on the campaign at create time → the account's configured
   send_gap_seconds → SEND_DEFAULT_GAP_SECONDS. dailyLimit likewise falls back
   to the account's cap. */
export async function scheduleCampaign(userId, campaignId, opts = {}) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)
  if (!campaign.list_id) throw new CampaignError('Campaign has no recipient list.', 422)
  if (['sending', 'completed'].includes(campaign.status)) {
    throw new CampaignError(`Campaign is already ${campaign.status}.`, 409)
  }

  // Validate the requested time FIRST: everything below this line either costs
  // a round-trip or mutates state (a reschedule clears the existing outbox), so
  // a bad timestamp has to be rejected while there's still nothing to undo.
  // Empty startAt keeps the original behaviour: start pacing from right now.
  const { startAt, isScheduled } = normalizeStartAt(opts.startAt)

  // Mint (or refresh) a Gmail access token now, up front, rather than letting
  // the send-tick cron discover a dead connection later. This also means the
  // token is already cached in google_connections by the time the first send
  // is due, so the tick can reuse it instead of paying for a refresh itself.
  const token = await getValidAccessToken(userId)
  console.log("🚀 ~ scheduleCampaign ~ token:", token)
  if (token.error === 'network_error') {
    throw new CampaignError('Could not reach Google right now. Try scheduling again in a moment.', 503)
  }
  if (token.error) {
    throw new CampaignError('Gmail is not connected. Reconnect your account before scheduling.', 409)
  }

  // Don't double-schedule: a campaign's sends are created exactly once. The one
  // exception is an explicit reschedule (opts.replace), which has already proven
  // nothing has gone out and is deliberately rewriting the timeline — it clears
  // the old outbox further down, once there's a new one ready to take its place.
  if (!opts.replace) {
    const { count: existing } = await supabase
      .from('campaign_sends')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaignId)
    if (existing && existing > 0) {
      throw new CampaignError('Campaign is already scheduled.', 409)
    }
  }

  // The campaign's own slice of the list ("rows 10 to 40"), if it has one.
  // Campaigns without one (row_from/row_to null or not present) send the
  // whole list, as they always did.
  const range = { from: campaign.row_from ?? null, to: campaign.row_to ?? null }
  const ranged = hasRange(range)
  let allRecipients = await loadAllValidRecipients(campaign.list_id, ranged ? range : null)
  if (allRecipients.length === 0) {
    throw new CampaignError(
      ranged
        ? `There are no valid recipients in ${describeRange(range)} of that list.`
        : 'That list has no valid recipients to send to.',
      422
    )
  }

  // Leave out rows another campaign of this list already emailed or has
  // queued — only when the campaign asked for it.
  let previouslySentCount = 0
  if (campaign.skip_previously_sent) {
    const history = await loadListHistory(userId, campaign.list_id, { excludeCampaignId: campaignId })
    const before = allRecipients.length
    allRecipients = allRecipients.filter((r) => !history.byRecipient.has(r.id))
    previouslySentCount = before - allRecipients.length
    if (allRecipients.length === 0) {
      throw new CampaignError(
        `Everyone in ${describeRange(range)} was already emailed (or is queued) by another campaign of this list.`,
        422
      )
    }
  }

  /* Drop addresses on the account's do-not-send list before the timeline is
     computed. Booking them and skipping them later would work — claim_due_sends
     removes suppressed rows from the queue regardless — but it would also hand
     every one of them a slot in the pacing schedule, so a list that is half
     bounced addresses would take twice as long to deliver to the half that is
     still good. Filtering here keeps the schedule honest.

     This is a convenience, not the safeguard: a list uploaded after an address
     was suppressed, or an address suppressed tomorrow by a bounce that hasn't
     arrived yet, is still caught by the queue. */
  const { mailable, suppressed } = await partitionSuppressed(userId, allRecipients)
  let recipients = mailable
  // Rows the email check said don't exist — only for campaigns that asked.
  if (campaign.verify_filter) {
    const keep = new Set((campaign.include_flagged_ids || []).map(String))
    const { map } = await loadVerifications(userId, recipients.map((r) => r.email))
    recipients = recipients.filter((r) => keep.has(String(r.id)) || !isFlagged(map.get(normEmail(r.email))))
  }
  // The user approved a specific number of emails on screen. If anything
  // changed since (an address was suppressed, another campaign took rows),
  // stop before booking a different set than the one they saw.
  if (opts.expectedCount != null && opts.expectedCount !== '' && Number(opts.expectedCount) !== recipients.length) {
    throw new CampaignError(
      `The selection changed since you reviewed it (${opts.expectedCount} → ${recipients.length} emails). Review it again.`,
      409
    )
  }
  if (recipients.length === 0) {
    throw new CampaignError(
      suppressed.length
        ? `Every address on this list has bounced or been blocked before, so there is nobody left to email. ` +
          `Check the suppressed list if you think that's wrong.`
        : 'That list has no valid recipients to send to.',
      422
    )
  }

  // Gap resolution: explicit request → campaign's own → account's configured
  // gap → platform default (the last two already collapsed into gapSeconds).
  const settings = await getUserSendSettings(userId)
  const { intervalSeconds, frequency } = resolveSendInterval({
    optsFrequency: opts.frequency,
    campaignFrequency: campaign.frequency,
    userGapSeconds: settings.gapSeconds,
  })
  const dailyLimit = Number(opts.dailyLimit) > 0 ? Number(opts.dailyLimit) : settings.dailyLimit

  const times = computeSendTimes(recipients.length, { startAt, intervalSeconds, dailyLimit })

  const rows = recipients.map((r, i) => ({
    campaign_id: campaignId,
    user_id: userId,
    recipient_id: r.id,
    email: r.email,
    name: r.name,
    // Recipients expose the mapped column as `website`; campaign_sends keeps
    // the historical `company` column, so map website → company on snapshot.
    company: r.website || r.company,
    cc: r.cc || null,
    bcc: r.bcc || null,
    // Recipient rows store the extra columns as `extra_data`; the send snapshot
    // column is `extra`. Read the former (falling back to `extra`) so {{token}}
    // personalization from unmapped columns actually survives into the send.
    extra: r.extra_data || r.extra || {},
    scheduled_at: times[i].toISOString(),
    status: 'scheduled',
  }))

  // Rescheduling swaps the timeline: the old outbox goes only now, with the
  // replacement rows already built. Everything that could fail — validation, the
  // Gmail check, loading recipients — has happened by this point, so a booked
  // campaign is never left with an empty outbox.
  if (opts.replace) {
    const { error: clearErr } = await supabase
      .from('campaign_sends')
      .delete()
      .eq('campaign_id', campaignId)
    if (clearErr) throw clearErr
  }

  // Insert the outbox in chunks; roll back all of it if any chunk fails so we
  // never leave a campaign half-scheduled.
  try {
    for (let i = 0; i < rows.length; i += SENDS_INSERT_CHUNK) {
      const { error } = await supabase
        .from('campaign_sends')
        .insert(rows.slice(i, i + SENDS_INSERT_CHUNK))
      if (error) throw error
    }
  } catch (err) {
    await supabase.from('campaign_sends').delete().eq('campaign_id', campaignId)
    // A first-time schedule is still a draft at this point, so unwinding the
    // outbox is enough. A reschedule, though, is already marked 'scheduled' —
    // and its previous outbox is gone. Put it back to draft rather than leave
    // the queue claiming a booking that has nothing behind it.
    if (opts.replace) {
      await supabase
        .from('campaigns')
        .update({ status: 'draft', scheduled_at: null, updated_at: new Date().toISOString() })
        .eq('id', campaignId)
        .eq('user_id', userId)
    }
    throw err
  }

  const { data: updated, error: updErr } = await supabase
    .from('campaigns')
    .update({
      status: 'scheduled',
      scheduled_at: startAt.toISOString(),
      frequency,
      total_recipients: recipients.length,
      sent_count: 0,
      failed_count: 0,
      completed_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', campaignId)
    .eq('user_id', userId)
    .select()
    .single()
  if (updErr) throw updErr

  return {
    campaign: updated,
    totalScheduled: rows.length,
    intervalSeconds,
    dailyLimit,
    isScheduled,
    firstSendAt: times[0].toISOString(),
    lastSendAt: times[times.length - 1].toISOString(),
    // Addresses left out because they're suppressed. Surfaced so the UI can say
    // "scheduled 480 of 500 — 20 previously bounced" instead of quietly
    // shrinking the campaign.
    suppressedCount: suppressed.length,
    previouslySentCount,
    suppressedSample: suppressed.slice(0, 20).map((r) => ({
      email: r.email,
      reason: r.suppressionReason,
    })),
  }
}

// ─────────────────────────────────────────────────────────────
// Row ranges — history + preflight
// ─────────────────────────────────────────────────────────────

const HISTORY_CHUNK = 1000

/* What earlier campaigns of this list already did: recipient id → 'sent' |
   'queued'. Canceled / failed / skipped sends don't count — nobody received
   those. `excludeCampaignId` leaves out the campaign being (re)scheduled. */
export async function loadListHistory(userId, listId, { excludeCampaignId = null } = {}) {
  const byRecipient = new Map()
  let maxEmailedRow = null
  let q = supabase.from('campaigns').select('id').eq('user_id', userId).eq('list_id', listId)
  if (excludeCampaignId) q = q.neq('id', excludeCampaignId)
  const { data: campaigns, error } = await q
  if (error) throw error
  const ids = (campaigns || []).map((c) => c.id)
  if (!ids.length) return { byRecipient, emailedCount: 0, queuedCount: 0, maxEmailedRow }

  for (let from = 0; ; from += HISTORY_CHUNK) {
    const { data, error: sErr } = await supabase
      .from('campaign_sends')
      .select('recipient_id, status, recipient:recipients(sheet_row)')
      .in('campaign_id', ids)
      .in('status', ['sent', 'scheduled', 'sending'])
      .not('recipient_id', 'is', null)
      .order('id', { ascending: true })
      .range(from, from + HISTORY_CHUNK - 1)
    if (sErr) throw sErr
    for (const s of data || []) {
      const state = s.status === 'sent' ? 'sent' : 'queued'
      if (byRecipient.get(s.recipient_id) !== 'sent') byRecipient.set(s.recipient_id, state)
      const row = s.recipient?.sheet_row
      if (row != null && (maxEmailedRow == null || row > maxEmailedRow)) maxEmailedRow = row
    }
    if (!data || data.length < HISTORY_CHUNK) break
  }
  let emailedCount = 0
  let queuedCount = 0
  for (const v of byRecipient.values()) v === 'sent' ? emailedCount++ : queuedCount++
  return { byRecipient, emailedCount, queuedCount, maxEmailedRow }
}

const SELECTION_CAP = 5000

/* Before creating a campaign: exactly which rows of the list are selected and
   what will happen to each one — will send / invalid / suppressed / already
   emailed. Nothing is written. */
export async function preflightCampaign(userId, input = {}) {
  const list = await getListForUser(userId, input.listId)
  if (!list) throw new CampaignError('Recipient list not found.', 404)
  const range = parseRowRange(input.rowFrom, input.rowTo, (m) => new CampaignError(m, 422))
  const skipPreviouslySent = input.skipPreviouslySent === true
  const includeFlagged = new Set((Array.isArray(input.includeFlagged) ? input.includeFlagged : []).map(String))

  const inRange = []
  for (let from = 0; ; from += HISTORY_CHUNK) {
    const { data, error } = await applyRowRange(
      supabase
        .from('recipients')
        .select('id, row_number, sheet_row, email, name, is_valid, errors')
        .eq('list_id', list.id),
      range
    )
      .order('row_number', { ascending: true })
      .range(from, from + HISTORY_CHUNK - 1)
    if (error) throw error
    inRange.push(...(data || []))
    if (!data || data.length < HISTORY_CHUNK) break
  }

  const bound = async (ascending) => {
    const { data } = await supabase
      .from('recipients')
      .select('sheet_row')
      .eq('list_id', list.id)
      .not('sheet_row', 'is', null)
      .order('sheet_row', { ascending })
      .limit(1)
      .maybeSingle()
    return data?.sheet_row ?? null
  }
  const [firstRow, lastRow, history] = await Promise.all([bound(true), bound(false), loadListHistory(userId, list.id)])

  if (inRange.length === 0) {
    const span = firstRow != null ? ` This list has rows ${firstRow}–${lastRow}.` : ''
    throw new CampaignError(`There are no rows in ${describeRange(range)}.${span}`, 422)
  }

  const valid = inRange.filter((r) => r.is_valid)
  const candidates = skipPreviouslySent ? valid.filter((r) => !history.byRecipient.has(r.id)) : valid
  const { suppressed } = await partitionSuppressed(userId, candidates)
  const suppressedById = new Map(suppressed.map((r) => [r.id, r.suppressionReason]))
  const { map: verified, available: verifyAvailable } = await loadVerifications(userId, valid.map((r) => r.email))

  const rowOf = (r) => r.sheet_row ?? r.row_number
  const selection = inRange.map((r) => {
    const base = { id: r.id, row: rowOf(r), email: r.email, name: r.name }
    if (!r.is_valid) return { ...base, state: 'invalid', note: ISSUE_LABELS[r.errors?.[0]] || 'Invalid email' }
    const prior = history.byRecipient.get(r.id)
    if (prior && skipPreviouslySent) {
      return { ...base, state: 'already_sent', note: prior === 'sent' ? 'Already emailed from this list' : 'Already queued in another campaign' }
    }
    if (suppressedById.has(r.id)) return { ...base, state: 'suppressed', note: `Suppressed (${suppressedById.get(r.id)})` }
    const verdict = verified.get(normEmail(r.email))
    if (isFlagged(verdict)) {
      const flag = { flagged: true, verify: { status: verdict.status, reason: verifyReason(verdict) } }
      if (!includeFlagged.has(String(r.id))) {
        return { ...base, ...flag, state: 'mailbox_invalid', note: `Email check: ${verifyReason(verdict)}` }
      }
      return { ...base, ...flag, state: 'send', note: `Email check: ${verifyReason(verdict)} — sending anyway (you ticked it)` }
    }
    return {
      ...base,
      state: 'send',
      note: prior ? (prior === 'sent' ? 'Emailed before — sending again' : 'Also queued in another campaign') : null,
    }
  })
  const sending = selection.filter((r) => r.state === 'send')

  return {
    list: { id: list.id, name: list.name, firstRow, lastRow },
    range: { from: range.from, to: range.to, label: describeRange(range) },
    skipPreviouslySent,
    history: {
      emailedCount: history.emailedCount,
      queuedCount: history.queuedCount,
      maxEmailedRow: history.maxEmailedRow,
      nextRow: history.maxEmailedRow != null && lastRow != null && history.maxEmailedRow < lastRow ? history.maxEmailedRow + 1 : null,
    },
    totals: {
      inRange: inRange.length,
      valid: valid.length,
      invalid: inRange.length - valid.length,
      alreadySent: selection.filter((r) => r.state === 'already_sent').length,
      suppressed: selection.filter((r) => r.state === 'suppressed').length,
      mailboxInvalid: selection.filter((r) => r.state === 'mailbox_invalid').length,
      flaggedIncluded: sending.filter((r) => r.flagged).length,
      willSend: sending.length,
      firstSendRow: sending.length ? sending[0].row : null,
      lastSendRow: sending.length ? sending[sending.length - 1].row : null,
    },
    verification: verificationStats(valid.map((r) => r.email), verified, verifyAvailable),
    // Every row that won't be emailed is listed; only sending rows are capped.
    selection: (() => {
      let shown = 0
      const rows = selection.filter((r) => r.state !== 'send' || shown++ < SELECTION_CAP)
      return { rows, total: selection.length, truncated: rows.length < selection.length }
    })(),
  }
}

/* Live progress for a campaign, computed from the outbox. */
export async function getSendProgress(userId, campaignId) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)

  // 'skipped' = suppressed before its turn came up. Counted here so the totals
  // add up to the campaign's recipient count; excluded from `remaining` below
  // because it is terminal, not pending.
  const statuses = ['scheduled', 'sending', 'sent', 'failed', 'canceled', 'skipped']
  const counts = {}
  await Promise.all(
    statuses.map(async (status) => {
      const { count } = await supabase
        .from('campaign_sends')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .eq('status', status)
      counts[status] = count || 0
    })
  )

  // Next upcoming send time, for a "resumes at …" hint in the UI.
  const { data: next } = await supabase
    .from('campaign_sends')
    .select('scheduled_at')
    .eq('campaign_id', campaignId)
    .eq('status', 'scheduled')
    .order('scheduled_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  const total = statuses.reduce((sum, s) => sum + counts[s], 0)
  return {
    campaign,
    total,
    counts,
    remaining: counts.scheduled + counts.sending,
    nextSendAt: next?.scheduled_at || null,
  }
}

/* Pause a campaign — whether it's mid-flight or still waiting for a future
   send date. claim_due_sends only claims rows whose campaign is 'scheduled' or
   'sending' (see 20240117000000_scheduled_campaigns.sql), so pausing stops
   delivery without touching the rows themselves: each keeps its own
   scheduled_at and becomes eligible again the moment the campaign resumes. */
export async function pauseCampaign(userId, campaignId) {
  return updateCampaignStatus(userId, campaignId, 'paused')
}

export async function resumeCampaign(userId, campaignId) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)
  if (campaign.status !== 'paused') {
    throw new CampaignError('Only a paused campaign can be resumed.', 409)
  }
  return updateCampaignStatus(userId, campaignId, 'scheduled')
}

/* Move a booked campaign to a different day/time before it has sent anything.
   The whole per-recipient timeline was computed from the old start instant, so
   there is nothing to shift — the outbox is discarded and rebuilt from the new
   one, which also picks up any change to pacing.

   Refused the moment a single email has gone out (or is in flight): from then
   on the timeline is history, and rewriting it would either mail someone twice
   or silently drop them. Pause is the tool for that case, not reschedule. */
export async function rescheduleCampaign(userId, campaignId, opts = {}) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)
  if (!['draft', 'scheduled', 'paused'].includes(campaign.status)) {
    throw new CampaignError(`A ${campaign.status} campaign can't be rescheduled.`, 409)
  }

  const { count: touched, error: countErr } = await supabase
    .from('campaign_sends')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId)
    .in('status', ['sent', 'sending', 'failed'])
  if (countErr) throw countErr
  if (touched && touched > 0) {
    throw new CampaignError(
      'This campaign has already started sending, so its schedule is locked. Pause it instead.',
      409
    )
  }

  // replace:true clears the old outbox; scheduleCampaign rebuilds it and puts
  // the campaign back into 'scheduled' — which also re-arms a paused one.
  return scheduleCampaign(userId, campaignId, { ...opts, replace: true })
}

/* Paginated campaign sends with server-side search, filter, and sort.
   Used by the campaign detail page to show per-recipient send status. */
export const ENGAGEMENT_FILTERS = new Set(['all', 'opened', 'clicked', 'replied', 'unopened'])

export async function getCampaignSends(userId, campaignId, { page = 1, pageSize = 50, filter = 'all', engagement = 'all', search = '', sort = 'scheduled_at', dir = 'asc' } = {}) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)

  const ALLOWED_SORTS = new Set([
    'email', 'name', 'status', 'scheduled_at', 'sent_at', 'attempts',
    'open_count', 'click_count', 'first_opened_at', 'replied_at',
  ])
  const sortCol = ALLOWED_SORTS.has(sort) ? sort : 'scheduled_at'
  const sortDir = dir === 'desc' ? { ascending: false } : { ascending: true }

  let query = supabase
    .from('campaign_sends')
    .select('*', { count: 'exact' })
    .eq('campaign_id', campaignId)

  if (filter !== 'all') {
    query = query.eq('status', filter)
  }
  // Engagement is independent of the status filter, so the two combine.
  if (engagement === 'opened') query = query.not('first_opened_at', 'is', null)
  else if (engagement === 'clicked') query = query.not('first_clicked_at', 'is', null)
  else if (engagement === 'replied') query = query.not('replied_at', 'is', null)
  else if (engagement === 'unopened') query = query.eq('status', 'sent').is('first_opened_at', null)
  if (search) {
    query = query.or(`email.ilike.%${search}%,name.ilike.%${search}%`)
  }

  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  const { data, error, count } = await query
    // Engagement columns are mostly null; keep the engaged rows on top either way.
    .order(sortCol, { ...sortDir, nullsFirst: false })
    .range(from, to)

  if (error) throw error
  return { sends: data || [], total: count || 0, page, pageSize, filter, engagement, search, sort, dir }
}

/* Aggregate stats across all of a user's campaigns. */
export async function getCampaignStats(userId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('*')
    .eq('user_id', userId)

  if (error) throw error

  let totalSent = 0
  let totalFailed = 0
  let totalPending = 0
  let totalOpened = 0
  let totalClicked = 0
  let totalReplied = 0
  const statusCounts = {}

  for (const c of data || []) {
    totalSent += c.sent_count || 0
    totalFailed += c.failed_count || 0
    totalOpened += c.opened_count || 0
    totalClicked += c.clicked_count || 0
    totalReplied += c.replied_count || 0
    if (['scheduled', 'sending', 'paused'].includes(c.status)) {
      totalPending += Math.max(0, (c.total_recipients || 0) - (c.sent_count || 0) - (c.failed_count || 0))
    }
    statusCounts[c.status] = (statusCounts[c.status] || 0) + 1
  }

  return {
    totalCampaigns: data?.length || 0,
    totalSent,
    totalFailed,
    totalPending,
    totalOpened,
    totalClicked,
    totalReplied,
    totalRecipients: data?.reduce((s, c) => s + (c.total_recipients || 0), 0) || 0,
    statusCounts,
  }
}

/* Cancel a campaign and drop any of its sends that haven't gone out yet.
   Already-sent emails obviously stay sent. The outbox teardown lives in
   updateCampaignStatus so that setting the status by any route does the same
   thing; this stays as the named, intention-revealing entry point. */
export async function cancelCampaign(userId, campaignId) {
  return updateCampaignStatus(userId, campaignId, 'canceled')
}

// ─────────────────────────────────────────────────────────────
// Engagement: opens, clicks, replies
// ─────────────────────────────────────────────────────────────

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0)

async function countSends(campaignId, apply) {
  const { count, error } = await apply(
    supabase.from('campaign_sends').select('id', { count: 'exact', head: true }).eq('campaign_id', campaignId)
  )
  if (error) throw error
  return count || 0
}

/* The campaign's engagement report. Rates use DELIVERED sends as the
   denominator (sent minus bounced/blocked) — a message that never arrived
   can't be opened, and counting it would understate every rate.

   Opens and clicks are unique recipients from counted hits only. The hits the
   filters set aside (scanners, Apple Mail Privacy Protection, prefetches,
   autoresponders) are reported separately so the numbers can be trusted
   without hiding anything. */
export async function getCampaignEngagement(userId, campaignId) {
  const campaign = await getCampaignForUser(userId, campaignId)
  if (!campaign) throw new CampaignError('Campaign not found.', 404)

  const [sent, failedDelivery, autoReplied, totals, links, filtered] = await Promise.all([
    countSends(campaignId, (q) => q.eq('status', 'sent')),
    countSends(campaignId, (q) => q.eq('status', 'sent').in('delivery_state', ['bounced', 'blocked'])),
    countSends(campaignId, (q) => q.not('auto_replied_at', 'is', null)),
    supabase.rpc('campaign_engagement_totals', { p_user_id: userId, p_campaign_id: campaignId }),
    supabase.rpc('campaign_link_stats', { p_user_id: userId, p_campaign_id: campaignId, p_limit: 25 }),
    supabase.rpc('campaign_filtered_engagement', { p_user_id: userId, p_campaign_id: campaignId }),
  ])
  if (totals.error) throw totals.error
  if (links.error) throw links.error
  if (filtered.error) throw filtered.error
  const hitTotals = totals.data?.[0] || {}

  const delivered = Math.max(0, sent - failedDelivery)
  const opened = campaign.opened_count || 0
  const clicked = campaign.clicked_count || 0
  const replied = campaign.replied_count || 0

  return {
    tracking: { opens: !!campaign.track_opens, clicks: !!campaign.track_clicks, replies: true },
    sent,
    delivered,
    bounced: failedDelivery,
    opened,
    clicked,
    replied,
    autoReplied,
    totalOpens: Number(hitTotals.total_opens || 0),
    totalClicks: Number(hitTotals.total_clicks || 0),
    rates: {
      open: pct(opened, delivered),
      click: pct(clicked, delivered),
      reply: pct(replied, delivered),
      // Of the people who opened, how many clicked — the content's pull,
      // independent of the subject line's.
      clickToOpen: pct(clicked, opened),
    },
    links: (links.data || []).map((l) => ({
      url: l.url,
      clicks: Number(l.clicks),
      uniqueClicks: Number(l.unique_clicks),
    })),
    filtered: (filtered.data || []).map((f) => ({
      kind: f.kind,
      reason: f.filter_reason,
      hits: Number(f.hits),
    })),
  }
}

/* One recipient's activity: the send row plus every hit, newest first,
   including the ones that were filtered out (flagged, so the UI can show them
   dimmed). */
export async function getSendEngagement(userId, campaignId, sendId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sendId))) throw new CampaignError('Send not found.', 404)
  const { data: send, error } = await supabase
    .from('campaign_sends')
    .select('*')
    .eq('id', sendId)
    .eq('campaign_id', campaignId)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!send) throw new CampaignError('Send not found.', 404)

  const { data: events, error: evErr } = await supabase
    .from('email_engagement_events')
    .select('id, kind, url, counted, filter_reason, user_agent, from_email, snippet, occurred_at')
    .eq('send_id', sendId)
    .eq('user_id', userId)
    .order('occurred_at', { ascending: false })
    .limit(200)
  if (evErr) throw evErr

  return { send, events: events || [] }
}
