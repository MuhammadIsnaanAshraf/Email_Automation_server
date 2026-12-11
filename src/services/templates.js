import { supabase } from '../lib/supabase.js'
import { extractVariables } from '../lib/personalize.js'
import { GMAIL_FORMATS } from '../../supabase/functions/_shared/gmailMime.js'

/* Writes a templates row; if the formats migration (20240131000000) hasn't
   run yet, retries without `format` so saving keeps working — a rich
   template then behaves exactly as before. */
function withoutFormat(row) {
  const { format: _f, ...rest } = row
  return rest
}
function formatColumnMissing(error) {
  return (error?.code === 'PGRST204' || error?.code === '42703') && String(error?.message || '').includes('format')
}
async function writeTemplate(run, row) {
  let res = await run(row)
  if (res.error && formatColumnMissing(res.error)) {
    if (row.format && row.format !== 'rich') {
      throw new TemplateError('Plain-text and HTML templates need the latest database migration. Ask your admin to run it.', 503)
    }
    res = await run(withoutFormat(row))
  }
  if (res.error) throw res.error
  return res.data
}

export class TemplateError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'TemplateError'
    this.status = status
  }
}

const MAX_SUBJECT = 500
const MAX_BODY = 100_000

/* Normalize + validate incoming template fields. Both subject and body are
   optional individually, but a template must have at least one of them so we
   never save an entirely empty draft. */
function cleanFields({ name, subject, body, format }, { requireName = true } = {}) {
  const out = {}
  if (format !== undefined) {
    if (!GMAIL_FORMATS.includes(format)) throw new TemplateError('Unknown template format.', 422)
    out.format = format
  }
  if (name !== undefined) out.name = String(name).trim()
  if (subject !== undefined) out.subject = String(subject ?? '')
  if (body !== undefined) out.body = String(body ?? '')

  if (requireName && !out.name) throw new TemplateError('Template name is required.', 422)
  if (out.subject && out.subject.length > MAX_SUBJECT)
    throw new TemplateError('Subject line is too long.', 422)
  if (out.body && out.body.length > MAX_BODY)
    throw new TemplateError('Message body is too long.', 422)

  return out
}

export async function createTemplate(userId, fields) {
  const clean = cleanFields(fields, { requireName: true })
  const subject = clean.subject || ''
  const body = clean.body || ''
  if (!subject.trim() && !body.trim()) {
    throw new TemplateError('A template needs a subject or a body.', 422)
  }

  return writeTemplate(
    (row) => supabase.from('templates').insert(row).select().single(),
    {
      user_id: userId,
      name: clean.name,
      subject,
      body,
      format: clean.format || 'rich',
      variables: extractVariables(subject, body),
    }
  )
}

export async function getTemplatesForUser(userId) {
  const { data, error } = await supabase
    .from('templates')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
  if (error) throw error
  return data
}

const TEMPLATE_SORTABLE = new Set(['name', 'subject', 'updated_at', 'created_at'])

export async function getTemplatesForUserPaginated(userId, { page = 1, pageSize = 50, search = '', sort = 'updated_at', dir = 'asc' } = {}) {
  const sortCol = TEMPLATE_SORTABLE.has(sort) ? sort : 'updated_at'
  const sortDir = dir === 'desc' ? { ascending: false } : { ascending: true }

  let query = supabase
    .from('templates')
    .select('*', { count: 'exact' })
    .eq('user_id', userId)

  if (search) {
    query = query.or(`name.ilike.%${search}%,subject.ilike.%${search}%`)
  }

  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  const { data, error, count } = await query
    .order(sortCol, sortDir)
    .range(from, to)

  if (error) throw error
  return { templates: data || [], total: count || 0, page, pageSize, search, sort, dir }
}

export async function getTemplateForUser(userId, templateId) {
  const { data, error } = await supabase
    .from('templates')
    .select('*')
    .eq('id', templateId)
    .eq('user_id', userId)
    .single()
  if (error) return null
  return data
}

/* Partial update. Recomputes `variables` from the resulting subject+body so the
   denormalized list always matches the content. */
export async function updateTemplate(userId, templateId, fields) {
  const existing = await getTemplateForUser(userId, templateId)
  if (!existing) throw new TemplateError('Template not found.', 404)

  const clean = cleanFields(fields, { requireName: false })
  const next = {
    name: clean.name ?? existing.name,
    subject: clean.subject ?? existing.subject,
    body: clean.body ?? existing.body,
  }
  if (!next.name?.trim()) throw new TemplateError('Template name is required.', 422)
  if (!next.subject.trim() && !next.body.trim()) {
    throw new TemplateError('A template needs a subject or a body.', 422)
  }

  return writeTemplate(
    (row) => supabase.from('templates').update(row).eq('id', templateId).eq('user_id', userId).select().single(),
    {
      name: next.name,
      subject: next.subject,
      body: next.body,
      format: clean.format ?? existing.format ?? 'rich',
      variables: extractVariables(next.subject, next.body),
      updated_at: new Date().toISOString(),
    }
  )
}

export async function deleteTemplate(userId, templateId) {
  const { error } = await supabase
    .from('templates')
    .delete()
    .eq('id', templateId)
    .eq('user_id', userId)
  if (error) throw error
}

/* Campaign statuses that pin a template in place: as long as a campaign is
   scheduled, sending, or completed, deleting the template it was built from is
   blocked. Draft/paused/canceled campaigns keep their own snapshot of the
   subject+body, so they don't lock the template. */
export const BLOCKED_REFERENCE_STATUSES = ['scheduled', 'sending', 'completed']

/* How the user's campaigns reference this template, grouped by status, plus
   whether any of them pin it (blocking deletion). Used by the delete flow to
   explain — and by the backend DELETE to enforce. */
export async function getTemplateUsage(userId, templateId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('status')
    .eq('template_id', templateId)
    .eq('user_id', userId)
  if (error) throw error

  const byStatus = {}
  let blockedCount = 0
  for (const c of data || []) {
    byStatus[c.status] = (byStatus[c.status] || 0) + 1
    if (BLOCKED_REFERENCE_STATUSES.includes(c.status)) blockedCount++
  }
  return { byStatus, blockedCount, blocked: blockedCount > 0 }
}
