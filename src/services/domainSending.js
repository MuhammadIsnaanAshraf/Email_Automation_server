import { supabase } from '../lib/supabase.js'
import { env, clampGapSeconds } from '../config/env.js'
import { computeSendTimes } from '../lib/scheduleSends.js'
import { normalizeStartAt } from './campaigns.js'
import {
  TEMPLATE_FORMATS,
  renderTemplate,
  requiredVariables,
  variableNames,
} from '../lib/domainTemplate.js'
import {
  MAX_ROWS,
  MAX_COLUMNS,
  ISSUE_LABELS,
  buildRecipients,
  sanitizeColumnMap,
  suggestColumnMap,
  columnTokens,
  isValidEmail,
} from '../lib/domainRecipients.js'
import { sendEmail, formatFrom, getDomainStatus, ResendError } from '../lib/resend.js'
import { parseRowRange, describeRange } from '../lib/rowRange.js'

/* ─────────────────────────────────────────────────────────────
   Domain sender (Resend) — templates, contact sheets, campaigns.

   Entirely separate from the Gmail pipeline (services/campaigns.js etc.): own
   tables, own queue, own Edge Function. Only scheduling helpers are shared
   (computeSendTimes / normalizeStartAt are pure functions).

   Row ranges: a campaign can take a slice of a sheet — "rows 10 to 40" —
   using the spreadsheet's own row numbers. Upload once, send in slices; rows
   already emailed from the same sheet are skipped by default.

   Template rotation: a campaign carries an ORDERED list of N templates. The
   k-th valid row of the selection (0-based, in sheet order) gets template
   k mod N — with 40 rows and 7 templates, the first 7 get templates 1–7, the
   8th gets template 1 again, the 9th template 2, … The assignment is computed
   once at create time and stored on every outbox row, so it can't shift.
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

// ── Templates ─────────────────────────────────────────────────

function cleanTemplate(input, { partial = false } = {}) {
  const out = {}
  if (!partial || input.name !== undefined) {
    out.name = String(input.name ?? '').trim()
    if (!out.name) throw new DomainError('Template name is required.', 422)
    if (out.name.length > 200) throw new DomainError('Template name is too long (max 200).', 422)
  }
  if (!partial || input.subject !== undefined) {
    out.subject = String(input.subject ?? '').replace(/[\r\n]+/g, ' ').trim()
    if (!out.subject) throw new DomainError('A subject line is required.', 422)
    if (out.subject.length > 500) throw new DomainError('Subject line is too long (max 500).', 422)
  }
  if (!partial || input.format !== undefined) {
    out.format = TEMPLATE_FORMATS.includes(input.format) ? input.format : 'text'
  }
  if (!partial || input.body !== undefined) {
    out.body = String(input.body ?? '').replace(/\r\n?/g, '\n')
    if (!out.body.trim()) throw new DomainError('The email body is empty.', 422)
    if (out.body.length > 200_000) throw new DomainError('The email body is too long (max 200,000 characters).', 422)
  }
  return out
}

export async function listDomainTemplates(userId, { search = '', page = 1, pageSize = 50 } = {}) {
  let q = supabase
    .from('domain_templates')
    .select('id, name, subject, format, variables, created_at, updated_at', { count: 'exact' })
    .eq('user_id', userId)
  const term = escapeLike(search)
  if (term) q = q.or(`name.ilike.%${term}%,subject.ilike.%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('updated_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  return { templates: data || [], total: count || 0, page, pageSize }
}

export async function getDomainTemplate(userId, id) {
  const { data, error } = await supabase
    .from('domain_templates')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function createDomainTemplate(userId, input = {}) {
  const t = cleanTemplate(input)
  const { data, error } = await supabase
    .from('domain_templates')
    .insert({ user_id: userId, ...t, variables: variableNames(t.subject, t.body) })
    .select()
    .single()
  if (error) throw error
  return data
}

export async function updateDomainTemplate(userId, id, input = {}) {
  const existing = await getDomainTemplate(userId, id)
  if (!existing) throw new DomainError('Template not found.', 404)
  const patch = cleanTemplate(input, { partial: true })
  const next = { ...existing, ...patch }
  const { data, error } = await supabase
    .from('domain_templates')
    .update({ ...patch, variables: variableNames(next.subject, next.body) })
    .eq('id', id)
    .eq('user_id', userId)
    .select()
    .single()
  if (error) throw error
  return data
}

/* Campaigns hold their own snapshot of every template, so deleting one never
   changes a campaign that already exists. */
export async function deleteDomainTemplate(userId, id) {
  const { error, count } = await supabase
    .from('domain_templates')
    .delete({ count: 'exact' })
    .eq('id', id)
    .eq('user_id', userId)
  if (error) throw error
  if (!count) throw new DomainError('Template not found.', 404)
}

/* Sample recipient: a specific row, else the sheet's first valid row, else a
   built-in example. */
async function sampleContext(userId, { listId, recipientId } = {}) {
  if (recipientId) {
    const { data } = await supabase
      .from('domain_recipients')
      .select('row_number, email, fields')
      .eq('id', recipientId)
      .eq('user_id', userId)
      .maybeSingle()
    if (data) return { source: 'row', row: data.row_number, email: data.email, ctx: data.fields || {} }
  }
  if (listId) {
    const { data } = await supabase
      .from('domain_recipients')
      .select('row_number, email, fields')
      .eq('list_id', listId)
      .eq('user_id', userId)
      .eq('is_valid', true)
      .order('row_number', { ascending: true })
      .limit(1)
      .maybeSingle()
    if (data) return { source: 'row', row: data.row_number, email: data.email, ctx: data.fields || {} }
  }
  return { source: 'sample', row: null, email: FALLBACK_SAMPLE.email, ctx: FALLBACK_SAMPLE }
}

export async function previewDomainTemplate(userId, input = {}) {
  const format = TEMPLATE_FORMATS.includes(input.format) ? input.format : 'text'
  const subject = String(input.subject ?? '')
  const body = String(input.body ?? '')
  const sample = await sampleContext(userId, input)
  const rendered = renderTemplate({ subject, body, format }, sample.ctx, { keepUnknown: true })
  return {
    source: sample.source,
    row: sample.row,
    email: sample.email,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    format,
    missing: rendered.missing,
    variables: variableNames(subject, body),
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

  let template
  if (input.templateId) {
    template = await getDomainTemplate(userId, input.templateId)
    if (!template) throw new DomainError('Template not found.', 404)
  } else {
    template = cleanTemplate({ name: 'test', ...input })
  }
  const sender = resolveSender(input)
  const sample = await sampleContext(userId, input)
  const r = renderTemplate(template, sample.ctx)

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

// ── Contact sheets ────────────────────────────────────────────

function cleanSheet({ headers, rows }) {
  if (!Array.isArray(headers) || headers.length === 0) throw new DomainError('The sheet has no header row.', 422)
  if (headers.length > MAX_COLUMNS) throw new DomainError(`The sheet has more than ${MAX_COLUMNS} columns.`, 422)
  if (!Array.isArray(rows) || rows.length === 0) throw new DomainError('The sheet has no data rows.', 422)
  if (rows.length > MAX_ROWS) {
    throw new DomainError(`The sheet has ${rows.length.toLocaleString()} rows; the limit is ${MAX_ROWS.toLocaleString()}.`, 422)
  }
  const cleanHeaders = headers.map((h) => String(h ?? '').trim().slice(0, 200))
  const cleanRows = rows.map((r) => (Array.isArray(r) ? r.slice(0, cleanHeaders.length).map((c) => (c == null ? '' : String(c))) : []))
  return { headers: cleanHeaders, rows: cleanRows }
}

/* Auto-detected column mapping + a validated preview, before anything is saved. */
export function inspectSheet(input = {}) {
  const { headers, rows } = cleanSheet(input)
  const columnMap = input.columnMap ? sanitizeOrThrow(input.columnMap, headers.length) : suggestColumnMap(headers)
  const result = columnMap.email == null ? null : buildRecipients(headers, rows, columnMap, input.rowNumbers)
  return {
    headers,
    columnMap,
    columnTokens: columnTokens(headers),
    tokens: result?.tokens || [],
    totals: result
      ? {
          total: result.recipients.length,
          valid: result.recipients.filter((r) => r.is_valid).length,
          invalid: result.recipients.filter((r) => !r.is_valid).length,
        }
      : null,
    sample: (result?.recipients || []).slice(0, 25).map(decorateRecipient),
    issueLabels: ISSUE_LABELS,
  }
}

function sanitizeOrThrow(columnMap, headerCount) {
  try {
    return sanitizeColumnMap(columnMap, headerCount)
  } catch (err) {
    throw new DomainError(err.message, 422)
  }
}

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

export async function createDomainList(userId, input = {}) {
  const { headers, rows } = cleanSheet(input)
  const columnMap = sanitizeOrThrow(input.columnMap, headers.length)
  const { recipients, tokens } = buildRecipients(headers, rows, columnMap, input.rowNumbers)
  const valid = recipients.filter((r) => r.is_valid).length
  if (valid === 0) throw new DomainError('No row in this sheet has a valid email address.', 422)

  const name = String(input.name || input.filename || 'Untitled sheet').trim().slice(0, 200) || 'Untitled sheet'
  const described = Object.fromEntries(
    Object.entries(columnMap).map(([field, idx]) => [field, idx == null ? null : headers[idx] || `Column ${idx + 1}`])
  )

  // The workbook tab this sheet came from (multi-tab files only).
  const sheetName = typeof input.sheetName === 'string' ? input.sheetName.trim().slice(0, 200) || null : null
  const row = {
    user_id: userId,
    name,
    source_filename: input.filename ? String(input.filename).slice(0, 255) : null,
    headers,
    column_map: described,
    tokens,
    total_rows: recipients.length,
    valid_rows: valid,
    invalid_rows: recipients.length - valid,
    ...(sheetName ? { sheet_name: sheetName } : {}),
  }
  let { data: list, error } = await supabase.from('domain_lists').insert(row).select().single()
  if (error && sheetName && (error.code === 'PGRST204' || error.code === '42703') && String(error.message).includes('sheet_name')) {
    // Sheet-tabs migration not run yet: the tab still shows in the name.
    const { sheet_name: _s, ...rest } = row
    ;({ data: list, error } = await supabase.from('domain_lists').insert(rest).select().single())
  }
  if (error) throw error

  try {
    for (let i = 0; i < recipients.length; i += CHUNK) {
      const chunk = recipients.slice(i, i + CHUNK).map((r) => ({ ...r, list_id: list.id, user_id: userId }))
      const { error: insErr } = await supabase.from('domain_recipients').insert(chunk)
      if (insErr) throw insErr
    }
  } catch (err) {
    await supabase.from('domain_lists').delete().eq('id', list.id)
    throw err
  }
  return list
}

export async function listDomainLists(userId, { search = '', page = 1, pageSize = 50 } = {}) {
  let q = supabase.from('domain_lists').select('*', { count: 'exact' }).eq('user_id', userId)
  const term = escapeLike(search)
  if (term) q = q.ilike('name', `%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('created_at', { ascending: false }).range(from, from + pageSize - 1)
  if (error) throw error
  return { lists: data || [], total: count || 0, page, pageSize }
}

export async function getDomainList(userId, id) {
  const { data, error } = await supabase
    .from('domain_lists')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function getDomainListRecipients(
  userId,
  listId,
  { filter = 'all', search = '', page = 1, pageSize = 50, rowFrom = null, rowTo = null } = {}
) {
  const list = await getDomainList(userId, listId)
  if (!list) throw new DomainError('Sheet not found.', 404)
  const range = normalizeRowRange(rowFrom, rowTo)
  let q = supabase
    .from('domain_recipients')
    .select('id, row_number, sheet_row, email, name, username, category, profile_link, fields, is_valid, errors, warnings', { count: 'exact' })
    .eq('list_id', listId)
  if (filter === 'valid') q = q.eq('is_valid', true)
  if (filter === 'invalid') q = q.eq('is_valid', false)
  if (range.from != null) q = q.gte('sheet_row', range.from)
  if (range.to != null) q = q.lte('sheet_row', range.to)
  const term = escapeLike(search)
  if (term) q = q.or(`email.ilike.%${term}%,name.ilike.%${term}%,username.ilike.%${term}%,category.ilike.%${term}%`)
  const from = (page - 1) * pageSize
  const { data, error, count } = await q.order('row_number', { ascending: true }).range(from, from + pageSize - 1)
  if (error) throw error

  // Which of these rows were already emailed / are queued by a campaign.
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
      emailed: h ? (h.status === 'sent' ? 'sent' : 'queued') : null,
      emailed_at: h ? h.sent_at || h.scheduled_at : null,
    }
  })
  return { list, recipients, total: count || 0, page, pageSize, rowFrom: range.from, rowTo: range.to }
}

export async function renameDomainList(userId, id, name) {
  const clean = String(name || '').trim().slice(0, 200)
  if (!clean) throw new DomainError('Name is required.', 422)
  const { data, error } = await supabase
    .from('domain_lists')
    .update({ name: clean })
    .eq('id', id)
    .eq('user_id', userId)
    .select()
    .maybeSingle()
  if (error) throw error
  if (!data) throw new DomainError('Sheet not found.', 404)
  return data
}

/* Safe at any time: campaigns snapshot their recipients. */
export async function deleteDomainList(userId, id) {
  const { error, count } = await supabase
    .from('domain_lists')
    .delete({ count: 'exact' })
    .eq('id', id)
    .eq('user_id', userId)
  if (error) throw error
  if (!count) throw new DomainError('Sheet not found.', 404)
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
async function loadRangeRecipients(userId, listId, range) {
  const out = []
  for (let from = 0; ; from += CHUNK) {
    let q = supabase
      .from('domain_recipients')
      .select('id, row_number, sheet_row, email, normalized_email, name, fields, is_valid, errors')
      .eq('list_id', listId)
      .eq('user_id', userId)
    if (range.from != null) q = q.gte('sheet_row', range.from)
    if (range.to != null) q = q.lte('sheet_row', range.to)
    const { data, error } = await q.order('row_number', { ascending: true }).range(from, from + CHUNK - 1)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < CHUNK) break
  }
  return out
}

/* First and last spreadsheet row of a sheet, for "this sheet has rows 2–501". */
async function sheetRowBounds(listId) {
  const pick = async (ascending) => {
    const { data } = await supabase
      .from('domain_recipients')
      .select('sheet_row')
      .eq('list_id', listId)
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
      .select('recipient_id, status, recipient:domain_recipients(sheet_row)')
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
    .from('domain_templates')
    .select('id, name, subject, format, body')
    .eq('user_id', userId)
    .in('id', unique)
  if (error) throw error
  const byId = new Map((data || []).map((t) => [t.id, t]))
  return templateIds.map((id, position) => {
    const t = byId.get(String(id))
    if (!t) throw new DomainError('One of the selected templates no longer exists.', 404)
    return { ...t, position, required: requiredVariables(t.subject, t.body) }
  })
}

/* Pure: decide, for every VALID row of the selection (sheet order), its
   template and whether it will be sent.

   Template = k mod N where k counts the valid rows of the SELECTION — so the
   first row of "rows 10–40" gets template 1. Rows that end up excluded
   (suppressed, already emailed, missing data) keep their slot, so one row
   being left out never shifts which template its neighbours get.

   → { decisions, planned, excluded, perTemplate }
     decision.state: 'send' | 'suppressed' | 'already_sent' | 'missing' */
export function planSends(
  recipients,
  templates,
  { suppressed = new Map(), missingPolicy = 'block', previously = new Map(), skipPreviouslySent = false } = {}
) {
  const n = templates.length
  const decisions = []
  const excluded = { suppressed: [], missing: [], alreadySent: [] }
  const perTemplate = templates.map((t) => ({ position: t.position, name: t.name, assigned: 0, sending: 0, missing: {} }))

  recipients.forEach((r, k) => {
    const position = k % n
    const t = templates[position]
    const slot = perTemplate[position]
    slot.assigned++
    const prior = previously.get(r.id) || null
    const base = { recipient: r, position, previously: prior }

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
  return { decisions, planned, excluded, perTemplate }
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

  const [templates, inRange, bounds, history, suppressed] = await Promise.all([
    loadOrderedTemplates(userId, input.templateIds),
    loadRangeRecipients(userId, list.id, range),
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

  const plan = planSends(recipients, templates, {
    suppressed,
    missingPolicy,
    previously: history.byRecipient,
    skipPreviouslySent,
  })
  return { list, range, skipPreviouslySent, templates, inRange, recipients, bounds, history, missingPolicy, ...plan }
}

const SELECTION_CAP = 5000

function planSummary({ list, range, skipPreviouslySent, templates, inRange, recipients, bounds, history, missingPolicy, decisions, planned, excluded, perTemplate }) {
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
  const selection = inRange.slice(0, SELECTION_CAP).map((r) => {
    const d = decisionById.get(r.id)
    if (!d) {
      return {
        row: r.sheet_row,
        email: r.email,
        name: r.name,
        position: null,
        state: 'invalid',
        note: ISSUE_LABELS[r.errors?.[0]] || 'Invalid row',
      }
    }
    return {
      row: r.sheet_row,
      email: r.email,
      name: r.name,
      position: d.position,
      state: d.state,
      note:
        d.state === 'missing' ? `Missing ${d.missing.map((v) => `{{${v}}}`).join(', ')}` :
        d.state === 'suppressed' ? `Suppressed (${d.note})` :
        d.state === 'already_sent' ? (d.note === 'sent' ? 'Already emailed from this sheet' : 'Already queued in another campaign') :
        d.missing?.length ? `Sends with blank ${d.missing.map((v) => `{{${v}}}`).join(', ')}` :
        d.previously ? (d.previously === 'sent' ? 'Emailed before — sending again' : 'Also queued in another campaign') :
        null,
    }
  })

  const sendRows = planned.map((d) => d.recipient.sheet_row)
  return {
    list: { id: list.id, name: list.name, valid_rows: list.valid_rows, firstRow: bounds.first, lastRow: bounds.last },
    range: { from: range.from, to: range.to, label: describeRange(range) },
    skipPreviouslySent,
    missingPolicy,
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
      missingVariables: excluded.missing.length,
      firstSendRow: sendRows.length ? sendRows[0] : null,
      lastSendRow: sendRows.length ? sendRows[sendRows.length - 1] : null,
    },
    perTemplate,
    rotation,
    selection: { rows: selection, total: inRange.length, truncated: inRange.length > SELECTION_CAP },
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
        'Fix the sheet, add a fallback like {{username | there}}, or choose to skip them.',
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
    .select('*, list:domain_lists(id,name)', { count: 'exact' })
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
    .select('*, list:domain_lists(id,name)')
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
