import { supabase } from '../lib/supabase.js'
import { env, clampGapSeconds } from '../config/env.js'
import { computeSendTimes } from '../lib/scheduleSends.js'
import { normalizeStartAt } from './campaigns.js'
import { renderTemplate, requiredVariables, variableNames } from '../lib/domainTemplate.js'
import { ISSUE_LABELS, domainFields, sheetFieldKeys, sheetTokens, isValidEmail, dedupeColumns, dedupeValue } from '../lib/domainRecipients.js'
import { sendEmail, formatFrom, getDomainStatus, ResendError } from '../lib/resend.js'
import { parseRowRange, describeRange } from '../lib/rowRange.js'
import { loadVerifications, verificationStats, isFlagged, verifyReason } from './emailVerify.js'

/* ─────────────────────────────────────────────────────────────
   Domain sender (Resend) — campaigns over the SHARED sheets and templates.

   Sheets (recipient_lists / recipients) and templates (templates) are the
   same ones the Gmail sender uses: upload once on "Upload Email Sheet", write
   once in "Email Compose", send through either channel. This module only
   READS them; what it owns is the Resend side — campaigns, the ordered
   template snapshot, the outbox (domain_sends), suppressions and events.

   Row ranges: a campaign can take a slice of a sheet — "rows 10 to 40" —
   using the spreadsheet's own row numbers. Upload once, send in slices; rows
   already emailed by the domain sender from the same sheet are skipped by
   default.

   Template rotation: a campaign carries an ORDERED list of N templates. The
   k-th valid recipient of the selection (0-based, in sheet order) gets
   template k mod N — with 40 rows and 7 templates, the first 7 get templates
   1–7, the 8th gets template 1 again, … The assignment is computed once at
   create time and stored on every outbox row, so it can't shift.
   ───────────────────────────────────────────────────────────── */

export class DomainError extends Error {
  constructor(message, status = 400, details = undefined) {
    super(message)
    this.name = 'DomainError'
    this.status = status
    this.details = details
  }
}

const CHUNK = 1000
const MAX_TEMPLATES_PER_CAMPAIGN = 50
export const FALLBACK_SAMPLE = {
  email: 'jordan@example.com',
  name: 'Jordan Lee',
  full_name: 'Jordan Lee',
  first_name: 'Jordan',
  last_name: 'Lee',
  website: 'https://example.com',
  username: 'jordanlee',
  handle: '@jordanlee',
  category: 'Beauty',
  niche: 'Beauty',
  profile_link: 'https://www.tiktok.com/@jordanlee',
  profile_url: 'https://www.tiktok.com/@jordanlee',
  profile: 'https://www.tiktok.com/@jordanlee',
  email_domain: 'example.com',
}

function escapeLike(term) {
  return String(term || '').replace(/[,()]/g, ' ').replace(/[%_\\]/g, '\\$&').trim().slice(0, 200)
}

export function requireConfigured() {
  if (!env.resend.configured) {
    throw new DomainError(
      'Domain sending is not configured. Set RESEND_API_KEY and RESEND_FROM_DOMAIN on the backend.',
      503
    )
  }
}

// ── Status / settings ─────────────────────────────────────────

export async function getDomainSettings({ fresh = false } = {}) {
  const domain = env.resend.configured ? await getDomainStatus({ fresh }) : { status: 'not_configured' }
  return {
    configured: env.resend.configured,
    fromDomain: env.resend.fromDomain || null,
    defaultFromName: env.resend.defaultFromName || '',
    defaultFromLocal: env.resend.defaultFromLocal || 'hello',
    defaultReplyTo: env.resend.defaultReplyTo || '',
    defaultGapSeconds: env.resend.defaultGapSeconds,
    defaultDailyLimit: env.resend.defaultDailyLimit,
    domain,
  }
}

// ── Templates (shared with Gmail; read-only here) ─────────────

/* A shared template's format → how Resend sends it. "rich" (the Email
   Compose editor) is HTML, exactly like Gmail sends it; "text" stays plain
   text; "html" is HTML. Older rows without a format are rich. */
export function domainFormat(format) {
  return format === 'text' ? 'text' : 'html'
}

function shapeTemplate(t) {
  if (!t) return t
  const format = ['rich', 'text', 'html'].includes(t.format) ? t.format : 'rich'
  return { ...t, format, send_format: domainFormat(format) }
}

export async function listDomainTemplates(userId, { search = '', page = 1, pageSize = 50 } = {}) {
  let q = supabase.from('templates').select('*', { count: 'exact' }).eq('user_id', userId)
  const term = escapeLike(search)
  if (term) q = q.or(`name.ilike.%${term}%,subject.ilike.%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('updated_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  const templates = (data || []).map((t) => {
    const s = shapeTemplate(t)
    // The list view doesn't need whole bodies; the variables are what matter.
    const { body, ...rest } = s
    return { ...rest, variables: variableNames(t.subject, body) }
  })
  return { templates, total: count || 0, page, pageSize }
}

export async function getDomainTemplate(userId, id) {
  const { data, error } = await supabase
    .from('templates')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return shapeTemplate(data)
}

/* An unsaved template from the request body (preview / test of a draft). */
function inlineTemplate(input) {
  const subject = String(input.subject ?? '').replace(/[\r\n]+/g, ' ').trim()
  const body = String(input.body ?? '').replace(/\r\n?/g, '\n')
  if (!subject) throw new DomainError('A subject line is required.', 422)
  if (!body.trim()) throw new DomainError('The email body is empty.', 422)
  return shapeTemplate({ name: 'test', subject, body, format: input.format })
}

/* Sample recipient: a specific row, else the sheet's first valid row, else a
   built-in example. */
async function sampleContext(userId, { listId, recipientId } = {}) {
  const pick = async (q) => {
    const { data } = await q.limit(1).maybeSingle()
    return data
  }
  let row = null
  if (recipientId) {
    row = await pick(
      supabase.from('recipients').select('list_id, row_number, sheet_row, email, name, company, extra_data').eq('id', recipientId).eq('user_id', userId)
    )
  }
  if (!row && listId) {
    row = await pick(
      supabase
        .from('recipients')
        .select('list_id, row_number, sheet_row, email, name, company, extra_data')
        .eq('list_id', listId)
        .eq('user_id', userId)
        .eq('is_valid', true)
        .order('row_number', { ascending: true })
    )
  }
  if (row) {
    const list = await getDomainList(userId, row.list_id)
    return { source: 'row', row: row.sheet_row ?? row.row_number, email: row.email, ctx: domainFields(row, sheetFieldKeys(list)) }
  }
  return { source: 'sample', row: null, email: FALLBACK_SAMPLE.email, ctx: FALLBACK_SAMPLE }
}

async function resolveTemplate(userId, input) {
  if (input.templateId) {
    const t = await getDomainTemplate(userId, input.templateId)
    if (!t) throw new DomainError('Template not found.', 404)
    return t
  }
  return inlineTemplate(input)
}

export async function previewDomainTemplate(userId, input = {}) {
  const template = input.templateId
    ? await resolveTemplate(userId, input)
    : shapeTemplate({ subject: String(input.subject ?? ''), body: String(input.body ?? ''), format: input.format })
  const sample = await sampleContext(userId, input)
  const rendered = renderTemplate(
    { subject: template.subject, body: template.body, format: template.send_format },
    sample.ctx,
    { keepUnknown: true }
  )
  return {
    source: sample.source,
    row: sample.row,
    email: sample.email,
    name: template.name || null,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    format: template.format,
    sendFormat: template.send_format,
    missing: rendered.missing,
    variables: variableNames(template.subject, template.body),
    availableTokens: Object.keys(sample.ctx),
  }
}

// ── From address ──────────────────────────────────────────────

const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/i

export function resolveSender(input = {}) {
  const local = String(input.fromLocal ?? env.resend.defaultFromLocal ?? '').trim().toLowerCase()
  if (!LOCAL_RE.test(local) || local.includes('..')) {
    throw new DomainError('The "from" address name may use letters, numbers, dots, dashes and underscores only.', 422)
  }
  const fromName = String(input.fromName ?? env.resend.defaultFromName ?? '')
    .replace(/["\\<>\r\n]/g, '')
    .trim()
    .slice(0, 100)
  if (!fromName) throw new DomainError('A sender name is required.', 422)

  let replyTo = String(input.replyTo ?? '').trim()
  if (replyTo && !isValidEmail(replyTo)) throw new DomainError('The reply-to address is not valid.', 422)

  return { fromName, fromEmail: `${local}@${env.resend.fromDomain}`, replyTo: replyTo || null }
}

/* Test email: render a template (saved or unsaved) against a sample row and
   send it to one address now, outside any campaign. */
export async function sendDomainTest(userId, input = {}) {
  requireConfigured()
  const to = String(input.to || '').trim()
  if (!isValidEmail(to)) throw new DomainError('Enter a valid address to send the test to.', 422)

  const template = await resolveTemplate(userId, input)
  const sender = resolveSender(input)
  const sample = await sampleContext(userId, input)
  const r = renderTemplate({ subject: template.subject, body: template.body, format: template.send_format }, sample.ctx)

  try {
    const res = await sendEmail({
      from: formatFrom(sender.fromName, sender.fromEmail),
      to,
      subject: `[TEST] ${r.subject}`,
      text: r.text,
      html: r.html || undefined,
      replyTo: sender.replyTo || undefined,
    })
    return { id: res?.id || null, to, from: sender.fromEmail, missing: r.missing }
  } catch (err) {
    if (err instanceof ResendError) throw new DomainError(`Resend refused the test email: ${err.message}`, 502)
    throw err
  }
}

// ── Sheets (shared with Gmail; read-only here) ────────────────

function decorateRecipient(r) {
  return {
    ...r,
    issues: [...(r.errors || []), ...(r.warnings || [])].map((code) => ({
      code,
      label: ISSUE_LABELS[code] || code,
      severity: (r.errors || []).includes(code) ? 'error' : 'warning',
    })),
  }
}

/* Every sheet the admin uploaded (any channel), newest first. Archived
   sheets are hidden, as on the Gmail side. */
export async function listDomainLists(userId, { search = '', page = 1, pageSize = 50 } = {}) {
  let q = supabase
    .from('recipient_lists')
    .select('*', { count: 'exact' })
    .eq('user_id', userId)
    .neq('status', 'archived')
  const term = escapeLike(search)
  if (term) q = q.or(`name.ilike.%${term}%,source_filename.ilike.%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('created_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  const lists = (data || []).map((l) => ({ ...l, tokens: sheetTokens(l), dedupe_columns: dedupeColumns(l) }))
  return { lists, total: count || 0, page, pageSize }
}

export async function getDomainList(userId, id) {
  if (!id) return null
  const { data, error } = await supabase
    .from('recipient_lists')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return data
}

/* A sheet's rows, with what the DOMAIN sender already did to each. */
export async function getDomainListRecipients(
  userId,
  listId,
  { filter = 'all', search = '', page = 1, pageSize = 50, rowFrom = null, rowTo = null } = {}
) {
  const list = await getDomainList(userId, listId)
  if (!list) throw new DomainError('Sheet not found.', 404)
  const range = normalizeRowRange(rowFrom, rowTo)
  let q = supabase
    .from('recipients')
    .select('id, row_number, sheet_row, email, name, company, extra_data, is_valid, errors, warnings', { count: 'exact' })
    .eq('list_id', listId)
    .eq('user_id', userId)
  if (filter === 'valid') q = q.eq('is_valid', true)
  if (filter === 'invalid') q = q.eq('is_valid', false)
  if (range.from != null) q = q.gte('sheet_row', range.from)
  if (range.to != null) q = q.lte('sheet_row', range.to)
  const term = escapeLike(search)
  if (term) q = q.or(`email.ilike.%${term}%,name.ilike.%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('row_number', { ascending: true }).range(from, from + pageSize - 1)
  if (error) throw error

  // Which of these rows the domain sender already emailed / has queued.
  const ids = (data || []).map((r) => r.id)
  const history = new Map()
  if (ids.length) {
    const { data: sends, error: sErr } = await supabase
      .from('domain_sends')
      .select('recipient_id, status, sent_at, scheduled_at')
      .in('recipient_id', ids)
      .in('status', ['sent', 'scheduled', 'sending'])
    if (sErr) throw sErr
    for (const s of sends || []) {
      const prev = history.get(s.recipient_id)
      // "sent" outranks "queued" for the badge.
      if (!prev || (s.status === 'sent' && prev.status !== 'sent')) history.set(s.recipient_id, s)
    }
  }
  const recipients = (data || []).map((r) => {
    const h = history.get(r.id)
    return {
      ...decorateRecipient(r),
      website: r.company,
      emailed: h ? (h.status === 'sent' ? 'sent' : 'queued') : null,
      emailed_at: h ? h.sent_at || h.scheduled_at : null,
    }
  })
  return { list, recipients, total: count || 0, page, pageSize, rowFrom: range.from, rowTo: range.to }
}

// ── Suppressions ──────────────────────────────────────────────

async function loadSuppressedSet(userId) {
  const set = new Map()
  for (let from = 0; ; from += CHUNK) {
    const { data, error } = await supabase
      .from('domain_suppressions')
      .select('normalized_email, reason')
      .eq('user_id', userId)
      .range(from, from + CHUNK - 1)
    if (error) throw error
    for (const row of data || []) set.set(row.normalized_email, row.reason)
    if (!data || data.length < CHUNK) break
  }
  return set
}

export async function listDomainSuppressions(userId, { search = '', page = 1, pageSize = 50 } = {}) {
  let q = supabase.from('domain_suppressions').select('*', { count: 'exact' }).eq('user_id', userId)
  const term = escapeLike(search)
  if (term) q = q.ilike('normalized_email', `%${term.toLowerCase()}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('created_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  return { suppressions: data || [], total: count || 0, page, pageSize }
}

export async function addDomainSuppression(userId, email) {
  const normalized = String(email || '').trim().toLowerCase()
  if (!isValidEmail(normalized)) throw new DomainError('Enter a valid email address.', 422)
  const { error } = await supabase
    .from('domain_suppressions')
    .upsert({ user_id: userId, normalized_email: normalized, reason: 'manual' }, { onConflict: 'user_id,normalized_email', ignoreDuplicates: true })
  if (error) throw error
}

export async function removeDomainSuppression(userId, email) {
  const { error } = await supabase
    .from('domain_suppressions')
    .delete()
    .eq('user_id', userId)
    .eq('normalized_email', String(email || '').trim().toLowerCase())
  if (error) throw error
}

// ── Campaign planning ─────────────────────────────────────────

export function normalizeRowRange(fromRaw, toRaw) {
  return parseRowRange(fromRaw, toRaw, (m) => new DomainError(m, 422))
}
export { describeRange }

/* Every row of the sheet inside the range — valid and invalid, so the admin
   sees the whole slice they picked — in sheet order. */
async function loadRangeRecipients(userId, list, range, dedupeBy = null) {
  const keys = sheetFieldKeys(list)
  const out = []
  for (let from = 0; ; from += CHUNK) {
    let q = supabase
      .from('recipients')
      .select('id, row_number, sheet_row, email, normalized_email, name, company, extra_data, is_valid, errors')
      .eq('list_id', list.id)
      .eq('user_id', userId)
    if (range.from != null) q = q.gte('sheet_row', range.from)
    if (range.to != null) q = q.lte('sheet_row', range.to)
    const { data, error } = await q
      .order('row_number', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + CHUNK - 1)
    if (error) throw error
    for (const r of data || []) {
      const email = String(r.email || '').trim()
      // The shared uploader already validated the row; the Resend path is
      // stricter about the address itself, so re-check it here.
      const emailOk = isValidEmail(email)
      out.push({
        id: r.id,
        row_number: r.row_number,
        sheet_row: r.sheet_row ?? r.row_number,
        email: email || null,
        normalized_email: (r.normalized_email || email).trim().toLowerCase() || null,
        name: r.name,
        fields: domainFields(r, keys),
        // The value duplicates are compared on ('' = blank, never a duplicate).
        dedupe_key: dedupeBy ? dedupeValue(r, dedupeBy) : '',
        is_valid: Boolean(r.is_valid) && emailOk,
        errors: r.is_valid && !emailOk ? ['invalid_email'] : r.errors || [],
      })
    }
    if (!data || data.length < CHUNK) break
  }
  return out
}

/* First and last spreadsheet row of a sheet, for "this sheet has rows 2–501". */
async function sheetRowBounds(listId) {
  const pick = async (ascending) => {
    const { data } = await supabase
      .from('recipients')
      .select('sheet_row')
      .eq('list_id', listId)
      .not('sheet_row', 'is', null)
      .order('sheet_row', { ascending })
      .limit(1)
      .maybeSingle()
    return data?.sheet_row ?? null
  }
  const [first, last] = await Promise.all([pick(true), pick(false)])
  return { first, last }
}

/* What earlier campaigns of this sheet already did: recipient → 'sent' |
   'queued' (scheduled / in flight). Canceled, failed and skipped rows don't
   count — nobody received those. */
async function loadSheetHistory(userId, listId) {
  const byRecipient = new Map()
  let maxEmailedRow = null
  const { data: campaigns, error } = await supabase
    .from('domain_campaigns')
    .select('id')
    .eq('user_id', userId)
    .eq('list_id', listId)
  if (error) throw error
  const ids = (campaigns || []).map((c) => c.id)
  if (!ids.length) return { byRecipient, emailedCount: 0, queuedCount: 0, maxEmailedRow }

  for (let from = 0; ; from += CHUNK) {
    const { data, error: sErr } = await supabase
      .from('domain_sends')
      .select('recipient_id, status, recipient:recipients(sheet_row)')
      .in('campaign_id', ids)
      .in('status', ['sent', 'scheduled', 'sending'])
      .not('recipient_id', 'is', null)
      .order('id', { ascending: true })
      .range(from, from + CHUNK - 1)
    if (sErr) throw sErr
    for (const s of data || []) {
      const state = s.status === 'sent' ? 'sent' : 'queued'
      if (byRecipient.get(s.recipient_id) !== 'sent') byRecipient.set(s.recipient_id, state)
      const row = s.recipient?.sheet_row
      if (row != null && (maxEmailedRow == null || row > maxEmailedRow)) maxEmailedRow = row
    }
    if (!data || data.length < CHUNK) break
  }
  let emailedCount = 0
  let queuedCount = 0
  for (const v of byRecipient.values()) v === 'sent' ? emailedCount++ : queuedCount++
  return { byRecipient, emailedCount, queuedCount, maxEmailedRow }
}

/* Templates in the EXACT order the admin picked them. The same template may
   appear twice (it then takes two slots in the rotation). */
async function loadOrderedTemplates(userId, templateIds) {
  if (!Array.isArray(templateIds) || templateIds.length === 0) {
    throw new DomainError('Pick at least one template.', 422)
  }
  if (templateIds.length > MAX_TEMPLATES_PER_CAMPAIGN) {
    throw new DomainError(`A campaign can rotate at most ${MAX_TEMPLATES_PER_CAMPAIGN} templates.`, 422)
  }
  const unique = [...new Set(templateIds.map(String))]
  const { data, error } = await supabase
    .from('templates')
    .select('*')
    .eq('user_id', userId)
    .in('id', unique)
  if (error) throw error
  const byId = new Map((data || []).map((t) => [t.id, shapeTemplate(t)]))
  return templateIds.map((id, position) => {
    const t = byId.get(String(id))
    if (!t) throw new DomainError('One of the selected templates no longer exists.', 404)
    if (!String(t.subject || '').trim()) throw new DomainError(`Template "${t.name}" has no subject line.`, 422)
    if (!String(t.body || '').replace(/<[^>]*>/g, '').trim()) throw new DomainError(`Template "${t.name}" has an empty body.`, 422)
    return {
      id: t.id,
      name: t.name,
      subject: t.subject,
      body: t.body,
      // What Resend sends (text | html); rich templates go out as HTML.
      format: t.send_format,
      source_format: t.format,
      position,
      required: requiredVariables(t.subject, t.body),
    }
  })
}

/* Pure: decide, for every VALID row of the selection (sheet order), its
   template and whether it will be sent.

   Template = k mod N where k counts the valid rows of the SELECTION — so the
   first row of "rows 10–40" gets template 1. Rows that end up excluded
   (suppressed, already emailed, missing data) keep their slot, so one row
   being left out never shifts which template its neighbours get.

   → { decisions, planned, excluded, perTemplate }
     decision.state: 'send' | 'duplicate' | 'suppressed' | 'already_sent' | 'mailbox_invalid' | 'missing'

   'mailbox_invalid': the email verifier said the address doesn't exist
   (verified: email → verdict). Left out unless the admin ticked the row back
   in (includeFlagged: Set of recipient ids) — then it sends, marked flagged.

   'duplicate': only when the admin chose a column to find duplicates by
   (dedupeBy): a row whose value in that column already appeared on an
   earlier row of the selection is left out, and the decision names that
   earlier row (duplicateOf). Blank values never count as duplicates. No
   column chosen → nothing is treated as a duplicate. */
export function planSends(
  recipients,
  templates,
  {
    suppressed = new Map(),
    missingPolicy = 'block',
    previously = new Map(),
    skipPreviouslySent = false,
    dedupeBy = null,
    verified = new Map(),
    includeFlagged = new Set(),
  } = {}
) {
  const n = templates.length
  const decisions = []
  const excluded = { suppressed: [], missing: [], alreadySent: [], duplicates: [], mailboxInvalid: [] }
  let flaggedIncluded = 0
  const seen = new Map() // dedupe value → sheet row where it first appeared
  const perTemplate = templates.map((t) => ({ position: t.position, name: t.name, assigned: 0, sending: 0, missing: {} }))

  recipients.forEach((r, k) => {
    const position = k % n
    const t = templates[position]
    const slot = perTemplate[position]
    slot.assigned++
    const prior = previously.get(r.id) || null
    const base = { recipient: r, position, previously: prior }

    if (dedupeBy && r.dedupe_key) {
      if (seen.has(r.dedupe_key)) {
        const duplicateOf = seen.get(r.dedupe_key)
        excluded.duplicates.push({ row: r.sheet_row, email: r.email, duplicateOf })
        decisions.push({ ...base, state: 'duplicate', duplicateOf })
        return
      }
      seen.set(r.dedupe_key, r.sheet_row)
    }

    const reason = suppressed.get(r.normalized_email)
    if (reason) {
      excluded.suppressed.push({ row: r.sheet_row, email: r.email, reason })
      decisions.push({ ...base, state: 'suppressed', note: reason })
      return
    }
    if (prior && skipPreviouslySent) {
      excluded.alreadySent.push({ row: r.sheet_row, email: r.email, previously: prior })
      decisions.push({ ...base, state: 'already_sent', note: prior })
      return
    }

    const verdict = verified.get(r.normalized_email)
    if (verdict && isFlagged(verdict)) {
      base.verify = verdict
      if (!includeFlagged.has(String(r.id))) {
        excluded.mailboxInvalid.push({ row: r.sheet_row, email: r.email, reason: verifyReason(verdict) })
        decisions.push({ ...base, state: 'mailbox_invalid' })
        return
      }
      base.flaggedIncluded = true
      flaggedIncluded++
    }

    const ctx = r.fields || {}
    const missing = t.required.filter((v) => String(ctx[v] ?? '').trim() === '')
    if (missing.length) {
      for (const v of missing) slot.missing[v] = (slot.missing[v] || 0) + 1
      excluded.missing.push({ row: r.sheet_row, email: r.email, position, template: t.name, missing })
      if (missingPolicy !== 'blank') {
        decisions.push({ ...base, state: 'missing', missing })
        return
      }
    }

    slot.sending++
    decisions.push({ ...base, state: 'send', missing })
  })

  const planned = decisions.filter((d) => d.state === 'send')
  return { decisions, planned, excluded, perTemplate, flaggedIncluded }
}

function normalizeMissingPolicy(v) {
  return ['block', 'skip', 'blank'].includes(v) ? v : 'block'
}

async function buildPlan(userId, input) {
  const list = await getDomainList(userId, input.listId)
  if (!list) throw new DomainError('Sheet not found.', 404)
  const range = normalizeRowRange(input.rowFrom, input.rowTo)
  const skipPreviouslySent = input.skipPreviouslySent !== false
  const missingPolicy = normalizeMissingPolicy(input.missingPolicy)
  const dedupeOptions = dedupeColumns(list)
  const dedupeBy = input.dedupeBy ? String(input.dedupeBy) : null
  const dedupe = dedupeBy ? dedupeOptions.find((o) => o.key === dedupeBy) : null
  if (dedupeBy && !dedupe) {
    throw new DomainError('The column chosen for finding duplicates is not in this sheet. Pick another one.', 422)
  }

  const [templates, inRange, bounds, history, suppressed] = await Promise.all([
    loadOrderedTemplates(userId, input.templateIds),
    loadRangeRecipients(userId, list, range, dedupeBy),
    sheetRowBounds(list.id),
    loadSheetHistory(userId, list.id),
    loadSuppressedSet(userId),
  ])

  const sheetSpan = bounds.first != null ? `This sheet has rows ${bounds.first}–${bounds.last}.` : ''
  if (inRange.length === 0) {
    throw new DomainError(`There are no rows in ${describeRange(range)}. ${sheetSpan}`.trim(), 422)
  }
  const recipients = inRange.filter((r) => r.is_valid)
  if (recipients.length === 0) {
    throw new DomainError(`None of ${describeRange(range)} has a valid email address.`, 422)
  }

  const emails = recipients.map((r) => r.normalized_email)
  const { map: verified, available: verifyAvailable } = await loadVerifications(userId, emails)
  const includeFlagged = new Set((Array.isArray(input.includeFlagged) ? input.includeFlagged : []).map(String))

  const plan = planSends(recipients, templates, {
    suppressed,
    missingPolicy,
    previously: history.byRecipient,
    skipPreviouslySent,
    dedupeBy,
    verified,
    includeFlagged,
  })
  const verification = verificationStats(emails, verified, verifyAvailable)
  return { list, range, skipPreviouslySent, templates, inRange, recipients, bounds, history, missingPolicy, dedupe, dedupeOptions, verification, ...plan }
}

const SELECTION_CAP = 5000

function invalidReason(r) {
  const labels = (r.errors || []).map((c) => ISSUE_LABELS[c] || c).filter(Boolean)
  if (!r.email) labels.unshift('No email address')
  return [...new Set(labels)].join('; ') || 'Invalid email address'
}

function planSummary({ list, range, skipPreviouslySent, templates, inRange, recipients, bounds, history, missingPolicy, dedupe, dedupeOptions, verification, decisions, planned, excluded, perTemplate, flaggedIncluded = 0 }) {
  const byPosition = new Map(templates.map((t) => [t.position, t]))

  // First rows of the rotation, rendered, so the admin sees exactly who gets
  // what before anything is booked.
  const rotation = decisions.slice(0, Math.max(20, templates.length * 2)).map((d) => {
    const t = byPosition.get(d.position)
    const rendered = renderTemplate(t, d.recipient.fields || {}, { keepUnknown: true })
    return {
      row: d.recipient.sheet_row,
      email: d.recipient.email,
      position: t.position,
      template: t.name,
      subject: rendered.subject,
      missing: rendered.missing,
      state: d.state,
    }
  })

  // Every row of the selection — including invalid ones — with what will
  // happen to it. This is the "these rows are selected" list.
  const decisionById = new Map(decisions.map((d) => [d.recipient.id, d]))
  // Rows that will NOT be emailed are always listed (with their reason), even
  // past the cap — those are the ones the admin needs to check in the sheet.
  const dupLabel = dedupe?.key === 'email' ? 'email address' : `"${dedupe?.label}"`
  let shownSend = 0
  const selection = []
  for (const r of inRange) {
    const d = decisionById.get(r.id)
    if (d?.state === 'send') {
      if (shownSend >= SELECTION_CAP) continue
      shownSend++
    }
    selection.push(describeRow(r, d))
  }
  function describeRow(r, d) {
    if (!d) {
      return {
        id: r.id,
        row: r.sheet_row,
        email: r.email,
        name: r.name,
        position: null,
        state: 'invalid',
        note: invalidReason(r),
      }
    }
    return {
      id: r.id,
      row: r.sheet_row,
      email: r.email,
      name: r.name,
      position: d.position,
      state: d.state,
      // Rows the email check said don't exist (left out, or ticked back in).
      flagged: Boolean(d.verify),
      verify: d.verify ? { status: d.verify.status, reason: verifyReason(d.verify) } : null,
      note:
        d.state === 'mailbox_invalid' ? `Email check: ${verifyReason(d.verify)}` :
        d.flaggedIncluded ? `Email check: ${verifyReason(d.verify)} — sending anyway (you ticked it)` :
        d.state === 'missing' ? `Missing ${d.missing.map((v) => `{{${v}}}`).join(', ')}` :
        d.state === 'suppressed' ? `Suppressed (${d.note})` :
        d.state === 'duplicate' ? `Same ${dupLabel} as row ${d.duplicateOf} — only that row is emailed` :
        d.state === 'already_sent' ? (d.note === 'sent' ? 'Already emailed from this sheet' : 'Already queued in another campaign') :
        d.missing?.length ? `Sends with blank ${d.missing.map((v) => `{{${v}}}`).join(', ')}` :
        d.previously ? (d.previously === 'sent' ? 'Emailed before — sending again' : 'Also queued in another campaign') :
        null,
    }
  }

  const sendRows = planned.map((d) => d.recipient.sheet_row)
  return {
    list: { id: list.id, name: list.name, sheet_name: list.sheet_name || null, valid_rows: list.valid_rows, firstRow: bounds.first, lastRow: bounds.last },
    range: { from: range.from, to: range.to, label: describeRange(range) },
    skipPreviouslySent,
    missingPolicy,
    dedupe: { by: dedupe?.key || null, label: dedupe?.label || null, options: dedupeOptions },
    history: {
      emailedCount: history.emailedCount,
      queuedCount: history.queuedCount,
      maxEmailedRow: history.maxEmailedRow,
      nextRow: history.maxEmailedRow != null && bounds.last != null && history.maxEmailedRow < bounds.last ? history.maxEmailedRow + 1 : null,
    },
    totals: {
      inRange: inRange.length,
      invalid: inRange.length - recipients.length,
      valid: recipients.length,
      willSend: planned.length,
      suppressed: excluded.suppressed.length,
      alreadySent: excluded.alreadySent.length,
      duplicates: excluded.duplicates.length,
      missingVariables: excluded.missing.length,
      mailboxInvalid: excluded.mailboxInvalid.length,
      flaggedIncluded,
      firstSendRow: sendRows.length ? sendRows[0] : null,
      lastSendRow: sendRows.length ? sendRows[sendRows.length - 1] : null,
    },
    verification,
    perTemplate,
    rotation,
    selection: { rows: selection, total: inRange.length, truncated: selection.length < inRange.length },
    missingSample: excluded.missing.slice(0, 50),
    suppressedSample: excluded.suppressed.slice(0, 20),
  }
}

export async function preflightDomainCampaign(userId, input = {}) {
  return planSummary(await buildPlan(userId, input))
}

// ── Campaigns ─────────────────────────────────────────────────

export async function createDomainCampaign(userId, input = {}) {
  requireConfigured()
  const name = String(input.name || '').trim().slice(0, 200)
  if (!name) throw new DomainError('Give the campaign a name.', 422)
  const sender = resolveSender(input)
  // normalizeStartAt is shared with Gmail campaigns and throws their error
  // type; translate it so the admin sees the real reason, not a 500.
  let startAt
  try {
    ;({ startAt } = normalizeStartAt(input.startAt || null))
  } catch (err) {
    throw new DomainError(err.message || 'That send time is not valid.', err.status || 422)
  }
  const gapSeconds = clampGapSeconds(input.gapSeconds, env.resend.defaultGapSeconds)
  const dailyLimit = Math.max(1, Math.min(Math.floor(Number(input.dailyLimit) || env.resend.defaultDailyLimit), 1_000_000))

  const plan = await buildPlan(userId, input)
  const summary = planSummary(plan)

  // The admin confirmed a specific number of emails on screen. If the sheet's
  // history changed since (another campaign was created meanwhile), refuse
  // rather than send a different set than the one they approved.
  if (input.expectedCount != null && Number(input.expectedCount) !== plan.planned.length) {
    throw new DomainError(
      `The selection changed since you reviewed it (${input.expectedCount} → ${plan.planned.length} emails). Review it again.`,
      409,
      { code: 'selection_changed', summary }
    )
  }
  if (plan.missingPolicy === 'block' && plan.excluded.missing.length > 0) {
    throw new DomainError(
      `${plan.excluded.missing.length} recipient(s) are missing a value a template needs. ` +
        'Fix the sheet, add a fallback like {{first_name | there}}, or choose to skip them.',
      422,
      { code: 'missing_variables', summary }
    )
  }
  if (plan.planned.length === 0) {
    throw new DomainError(`Nobody in ${describeRange(plan.range)} is left to email.`, 422, { summary })
  }

  const times = computeSendTimes(plan.planned.length, { startAt, intervalSeconds: gapSeconds, dailyLimit })

  const { data: campaign, error } = await supabase
    .from('domain_campaigns')
    .insert({
      user_id: userId,
      list_id: plan.list.id,
      name,
      from_name: sender.fromName,
      from_email: sender.fromEmail,
      reply_to: sender.replyTo,
      // Born paused: the sender only claims rows of scheduled/sending
      // campaigns, so nothing can go out while the outbox is still being
      // written in chunks. Activated below once every row exists.
      status: 'paused',
      scheduled_at: startAt.toISOString(),
      gap_seconds: gapSeconds,
      daily_limit: dailyLimit,
      missing_policy: plan.missingPolicy,
      template_count: plan.templates.length,
      total_recipients: plan.planned.length,
      row_from: plan.range.from,
      row_to: plan.range.to,
      skip_previously_sent: plan.skipPreviouslySent,
    })
    .select()
    .single()
  if (error) throw error

  try {
    const { error: tErr } = await supabase.from('domain_campaign_templates').insert(
      plan.templates.map((t) => ({
        campaign_id: campaign.id,
        position: t.position,
        template_id: t.id,
        name: t.name,
        subject: t.subject,
        format: t.format,
        body: t.body,
      }))
    )
    if (tErr) throw tErr

    const rows = plan.planned.map(({ recipient: r, position }, seq) => ({
      campaign_id: campaign.id,
      user_id: userId,
      recipient_id: r.id,
      seq,
      // Spreadsheet row, as shown everywhere in the UI.
      row_number: r.sheet_row ?? r.row_number,
      email: r.email,
      normalized_email: r.normalized_email,
      fields: r.fields || {},
      template_position: position,
      scheduled_at: times[seq].toISOString(),
      status: 'scheduled',
    }))
    for (let i = 0; i < rows.length; i += CHUNK) {
      const { error: sErr } = await supabase.from('domain_sends').insert(rows.slice(i, i + CHUNK))
      if (sErr) throw sErr
    }

    const { error: aErr } = await supabase
      .from('domain_campaigns')
      .update({ status: 'scheduled' })
      .eq('id', campaign.id)
      .eq('status', 'paused')
    if (aErr) throw aErr
    campaign.status = 'scheduled'
  } catch (err) {
    // All-or-nothing: never leave a campaign with half an outbox.
    await supabase.from('domain_campaigns').delete().eq('id', campaign.id)
    throw err
  }

  return {
    campaign,
    summary,
    firstSendAt: times[0].toISOString(),
    lastSendAt: times[times.length - 1].toISOString(),
  }
}

const CAMPAIGN_FILTERS = new Set(['all', 'scheduled', 'sending', 'paused', 'completed', 'failed', 'canceled'])

export async function listDomainCampaigns(userId, { filter = 'all', search = '', page = 1, pageSize = 25 } = {}) {
  let q = supabase
    .from('domain_campaigns')
    .select('*, list:recipient_lists(id,name)', { count: 'exact' })
    .eq('user_id', userId)
  if (CAMPAIGN_FILTERS.has(filter) && filter !== 'all') q = q.eq('status', filter)
  const term = escapeLike(search)
  if (term) q = q.ilike('name', `%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('created_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  return { campaigns: data || [], total: count || 0, page, pageSize }
}

async function getCampaignRow(userId, id) {
  const { data, error } = await supabase
    .from('domain_campaigns')
    .select('*, list:recipient_lists(id,name)')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new DomainError('Campaign not found.', 404)
  return data
}

async function countSends(campaignId, column, values) {
  const out = {}
  await Promise.all(
    values.map(async (v) => {
      const { count, error } = await supabase
        .from('domain_sends')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .eq(column, v)
      if (error) throw error
      out[v] = count || 0
    })
  )
  return out
}

export async function getDomainCampaign(userId, id) {
  const campaign = await getCampaignRow(userId, id)
  const [{ data: templates, error: tErr }, status, delivery, next] = await Promise.all([
    supabase
      .from('domain_campaign_templates')
      .select('position, template_id, name, subject, format')
      .eq('campaign_id', id)
      .order('position'),
    countSends(id, 'status', ['scheduled', 'sending', 'sent', 'failed', 'skipped', 'canceled']),
    countSends(id, 'delivery_status', ['delivered', 'delayed', 'bounced', 'complained', 'failed']),
    supabase
      .from('domain_sends')
      .select('scheduled_at')
      .eq('campaign_id', id)
      .eq('status', 'scheduled')
      .order('scheduled_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])
  if (tErr) throw tErr
  return {
    campaign,
    templates: templates || [],
    counts: status,
    delivery,
    nextSendAt: next.data?.scheduled_at || null,
  }
}

/* Template body of a campaign slot — for "view what this recipient got". */
export async function getDomainSendPreview(userId, campaignId, sendId) {
  await getCampaignRow(userId, campaignId)
  const { data: send, error } = await supabase
    .from('domain_sends')
    .select('id, email, fields, template_position')
    .eq('id', sendId)
    .eq('campaign_id', campaignId)
    .maybeSingle()
  if (error) throw error
  if (!send) throw new DomainError('Send not found.', 404)
  const { data: t, error: tErr } = await supabase
    .from('domain_campaign_templates')
    .select('name, subject, format, body, position')
    .eq('campaign_id', campaignId)
    .eq('position', send.template_position)
    .maybeSingle()
  if (tErr) throw tErr
  if (!t) throw new DomainError('Template snapshot missing.', 404)
  const r = renderTemplate(t, send.fields || {})
  return { email: send.email, template: t.name, position: t.position, format: t.format, subject: r.subject, text: r.text, html: r.html }
}

const SEND_FILTERS = new Set(['all', 'scheduled', 'sending', 'sent', 'failed', 'skipped', 'canceled', 'delivered', 'bounced', 'complained'])

export async function getDomainCampaignSends(userId, campaignId, { filter = 'all', search = '', page = 1, pageSize = 50 } = {}) {
  await getCampaignRow(userId, campaignId)
  let q = supabase
    .from('domain_sends')
    .select(
      'id, seq, row_number, email, template_position, scheduled_at, status, attempts, sent_at, resend_id, error, delivery_status, delivery_detail, delivery_at',
      { count: 'exact' }
    )
    .eq('campaign_id', campaignId)
  if (SEND_FILTERS.has(filter) && filter !== 'all') {
    q = ['delivered', 'bounced', 'complained'].includes(filter) ? q.eq('delivery_status', filter) : q.eq('status', filter)
  }
  const term = escapeLike(search)
  if (term) q = q.ilike('email', `%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('seq', { ascending: true }).range(from, from + pageSize - 1)
  if (error) throw error
  return { sends: data || [], total: count || 0, page, pageSize }
}

async function refresh(campaignId) {
  const { error } = await supabase.rpc('refresh_domain_campaign', { p_campaign_id: campaignId })
  if (error) throw error
}

export async function pauseDomainCampaign(userId, id) {
  const c = await getCampaignRow(userId, id)
  if (!['scheduled', 'sending'].includes(c.status)) throw new DomainError(`A ${c.status} campaign can't be paused.`, 409)
  const { data, error } = await supabase
    .from('domain_campaigns')
    .update({ status: 'paused' })
    .eq('id', id)
    .eq('user_id', userId)
    .in('status', ['scheduled', 'sending'])
    .select()
    .maybeSingle()
  if (error) throw error
  return data || c
}

export async function resumeDomainCampaign(userId, id) {
  requireConfigured()
  const c = await getCampaignRow(userId, id)
  if (c.status !== 'paused') throw new DomainError('Only a paused campaign can be resumed.', 409)
  // Shift overdue sends forward first so resuming never fires a backlog at once.
  const { error: shiftErr } = await supabase.rpc('shift_domain_sends', { p_campaign_id: id })
  if (shiftErr) throw shiftErr
  const { error } = await supabase
    .from('domain_campaigns')
    .update({ status: c.started_at ? 'sending' : 'scheduled', last_error: null })
    .eq('id', id)
    .eq('user_id', userId)
    .eq('status', 'paused')
  if (error) throw error
  await refresh(id)
  return getCampaignRow(userId, id)
}

/* Cancel takes the outbox with it — sends first, then the campaign, so the
   queue never keeps sending for a campaign that reads "canceled". */
export async function cancelDomainCampaign(userId, id) {
  const c = await getCampaignRow(userId, id)
  if (!['scheduled', 'sending', 'paused'].includes(c.status)) {
    throw new DomainError(`A ${c.status} campaign can't be canceled.`, 409)
  }
  const { error: sErr } = await supabase
    .from('domain_sends')
    .update({ status: 'canceled', locked_at: null })
    .eq('campaign_id', id)
    .eq('status', 'scheduled')
  if (sErr) throw sErr
  const { error } = await supabase
    .from('domain_campaigns')
    .update({ status: 'canceled', completed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('user_id', userId)
  if (error) throw error
  await refresh(id)
  return getCampaignRow(userId, id)
}

export async function deleteDomainCampaign(userId, id) {
  const c = await getCampaignRow(userId, id)
  if (['scheduled', 'sending'].includes(c.status)) {
    throw new DomainError('Pause or cancel the campaign before deleting it.', 409)
  }
  const { error } = await supabase.from('domain_campaigns').delete().eq('id', id).eq('user_id', userId)
  if (error) throw error
}
