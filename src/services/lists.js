import { supabase } from '../lib/supabase.js'
import { parseSheet, MAX_ROWS } from '../lib/parseSheet.js'
import {
  buildColumnMap,
  describeColumnMap,
  validateRows,
} from '../lib/validateRecipients.js'
import { BLOCKED_REFERENCE_STATUSES } from './templates.js'
import { applyRowRange } from '../lib/rowRange.js'

/* Batch-insert size for the recipients table. Supabase/PostgREST handles large
   inserts, but we chunk to keep request payloads reasonable. */
const INSERT_CHUNK = 1000

/* A sheet row can expand into several recipients (multiple address columns), so
   the row limit enforced at parse time isn't a bound on what gets inserted.
   Both entry points funnel through insertDraftList, so this is the one place
   that has to hold the line. */
const MAX_RECIPIENTS = MAX_ROWS

export class ListError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'ListError'
    this.status = status
  }
}

/* The spreadsheet row a recipient came from — what "send rows 10 to 40"
   matches against. The browser sends `sheet_row` (it knows where the header
   and blank lines were). Older clients send only `source_row` (1 = first data
   line), which is header-on-row-1 → +1. Lists built from finder results have
   neither and fall back to their position (`row_number`), which is also what
   the database trigger does. */
function sheetRowOf(r) {
  const ok = (n) => Number.isInteger(n) && n >= 1 && n <= 10_000_000
  if (ok(r.sheet_row)) return r.sheet_row
  if (ok(r.source_row)) return r.source_row + 1
  return ok(r.row_number) ? r.row_number : null
}

/* PostgREST reports an unknown column as PGRST204 (schema cache) or the
   Postgres code 42703. */
export function isMissingColumn(error, column) {
  return (error?.code === 'PGRST204' || error?.code === '42703') && String(error?.message || '').includes(column)
}

/* Common logic to persist a draft list + recipients after parsing/validation.
   Used by both createDraftFromSheet (server-side parse) and createDraftFromData
   (client-side parse). */
async function insertDraftList({ userId, listName, filename, sheetName = null, recipients, headers, columnMap }) {
  if (recipients.length > MAX_RECIPIENTS) {
    throw new ListError(
      `This file produces ${recipients.length.toLocaleString()} recipients, which is over the ` +
        `${MAX_RECIPIENTS.toLocaleString()} limit. Rows containing several email addresses become ` +
        'one recipient each, so a wide sheet can expand well past its row count. Split it and upload in parts.',
      422
    )
  }

  const columnMapDescription = describeColumnMap(headers, columnMap)
  const validCount = recipients.filter((r) => r.is_valid).length
  const invalidCount = recipients.length - validCount

  const listRow = {
    user_id: userId,
    name: listName || filename || 'Untitled list',
    source_filename: filename || null,
    status: 'draft',
    column_map: columnMapDescription,
    detected_headers: headers,
    total_rows: recipients.length,
    valid_rows: validCount,
    invalid_rows: invalidCount,
    // The workbook tab this list came from — written only for multi-tab
    // files, so a plain upload never depends on the sheet-tabs migration.
    ...(sheetName ? { sheet_name: sheetName } : {}),
  }
  let { data: list, error: listErr } = await supabase.from('recipient_lists').insert(listRow).select().single()
  if (listErr && sheetName && isMissingColumn(listErr, 'sheet_name')) {
    // Migration not run yet: keep the tab in the list name instead.
    const { sheet_name: _s, ...rest } = listRow
    ;({ data: list, error: listErr } = await supabase.from('recipient_lists').insert(rest).select().single())
  }
  if (listErr) throw listErr

  try {
    for (let i = 0; i < recipients.length; i += INSERT_CHUNK) {
      const chunk = recipients.slice(i, i + INSERT_CHUNK).map((r) => ({
        list_id: list.id,
        user_id: userId,
        email: r.email,
        normalized_email: r.email ? r.email.toLowerCase().trim() : '',
        name: r.name || null,
        // Frontend now labels the mapped column "website"; the DB column stays
        // `company`, so map website → company on save.
        company: r.website || r.company || null,
        cc: r.cc || null,
        bcc: r.bcc || null,
        row_number: r.row_number,
        sheet_row: sheetRowOf(r),
        is_valid: r.is_valid,
        errors: r.errors || [],
        warnings: r.warnings || [],
        extra_data: r.extra || r.extra_data || {},
      }))
      let { error } = await supabase.from('recipients').insert(chunk)
      // Backend deployed before migration 20240129000000 (no sheet_row column
      // yet): store the list without it rather than fail the upload.
      if (error && isMissingColumn(error, 'sheet_row')) {
        ;({ error } = await supabase.from('recipients').insert(chunk.map(({ sheet_row: _s, ...rest }) => rest)))
      }
      if (error) throw error
    }
  } catch (err) {
    await supabase.from('recipient_lists').delete().eq('id', list.id)
    throw err
  }

  /* Flag any address on this sheet that this account has already burned
     through. The sheet is where the user looks, so an address that bounced
     twice during last month's campaign should show as bounced the moment it is
     re-uploaded — not stay clean until its first send is silently skipped.

     Best-effort: a failure here leaves the list intact and unmarked rather than
     throwing away a good import. The send queue enforces suppression either
     way, so the consequence is a stale badge, not a wrong email. */
  const { error: syncErr } = await supabase.rpc('sync_list_suppressions', {
    p_user_id: userId,
    p_list_id: list.id,
  })
  if (syncErr) console.error('[lists] sync_list_suppressions failed:', syncErr)

  return list.id
}

/* Accept already-parsed-and-validated data from the frontend
   (client-side XLSX parsing). The data must already be in recipient shape. */
export async function createDraftFromData({ userId, recipients, headers, columnMap, listName, filename = null, sheetName = null }) {
  const validCount = recipients.filter((r) => r.is_valid).length
  if (validCount < 1) {
    throw new ListError('This list has no valid recipients.', 422)
  }

  return insertDraftList({
    userId,
    listName,
    filename: filename || listName || null,
    sheetName,
    recipients,
    headers,
    columnMap,
  })
}

/* Parse + validate an uploaded sheet and persist it as a DRAFT list plus its
   recipient rows. Returns the created list id. Throws ListError with a clear
   message (e.g. no email column) so the route can 4xx instead of half-saving. */
export async function createDraftFromSheet({ userId, buffer, filename, mimetype, listName }) {
  const { headers, rows } = await parseSheet(buffer, filename, mimetype)
  console.log("🚀 ~ createDraftFromSheet ~ rows:", rows)

  const columnMap = buildColumnMap(headers)
  console.log("🚀 ~ createDraftFromSheet ~ columnMap:", columnMap)
  if (columnMap.email == null) {
    throw new ListError(
      'Could not find an email column. Make sure one column is labeled "email" (or similar). ' +
        `Detected columns: ${headers.join(', ')}`,
      422
    )
  }

  const recipients = validateRows(headers, rows, columnMap)
  console.log("🚀 ~ createDraftFromSheet ~ recipients:", recipients)
  const validCount = recipients.filter((r) => r.is_valid).length

  return insertDraftList({
    userId,
    listName,
    filename,
    recipients,
    headers,
    columnMap,
  })
}

/* All lists for a user, newest first (metadata only — no recipient rows). */
export async function getListsForUser(userId) {
  const { data, error } = await supabase
    .from('recipient_lists')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return data
}

const LIST_SORTABLE = new Set(['name', 'status', 'valid_rows', 'invalid_rows', 'created_at'])

export async function getListsForUserPaginated(userId, { page = 1, pageSize = 50, search = '', sort = 'created_at', dir = 'desc' } = {}) {
  const sortCol = LIST_SORTABLE.has(sort) ? sort : 'created_at'
  const sortDir = dir === 'desc' ? { ascending: false } : { ascending: true }

  let query = supabase
    .from('recipient_lists')
    .select('*', { count: 'exact' })
    .eq('user_id', userId)

  if (search) {
    query = query.or(`name.ilike.%${search}%,source_filename.ilike.%${search}%`)
  }

  const from = (page - 1) * pageSize
  const to = from + pageSize - 1

  const { data, error, count } = await query
    .order(sortCol, sortDir)
    .range(from, to)

  if (error) throw error
  return { lists: data || [], total: count || 0, page, pageSize, search, sort, dir }
}

/* A single list, scoped to its owner. Returns null if not found / not theirs. */
export async function getListForUser(userId, listId) {
  const { data, error } = await supabase
    .from('recipient_lists')
    .select('*')
    .eq('id', listId)
    .eq('user_id', userId)
    .single()
  if (error) return null
  return data
}

/* Columns the client is allowed to sort by, mapped to real DB columns. */
const SORTABLE_COLUMNS = {
  row_number: 'row_number',
  email: 'email',
  name: 'name',
  website: 'company',
  company: 'company',
  status: 'is_valid',
  is_valid: 'is_valid',
  delivery_state: 'delivery_state',
}

/* Escape a user search term for use inside a PostgREST `.or(...)` filter.
   Commas and parentheses are the operator delimiters, so they'd otherwise
   corrupt the expression; `%` and `_` are ilike wildcards. */
function sanitizeSearch(raw) {
  return String(raw)
    .replace(/[,()]/g, ' ')
    .replace(/[%_]/g, '\\$&')
    .trim()
}

/* Paginated + filterable + searchable + sortable recipients for a list.
   filter = 'all' | 'valid' | 'invalid'
   search = free text matched against email / name / company (ilike)
   sort   = one of SORTABLE_COLUMNS keys;  dir = 'asc' | 'desc'
   All of it runs in Postgres so large lists stay fast. */
export async function getRecipients(
  listId,
  { filter = 'all', page = 1, pageSize = 50, search = '', sort = 'row_number', dir = 'asc', range = null } = {},
) {
  const from = (page - 1) * pageSize
  const to = from + pageSize - 1
  const sortColumn = SORTABLE_COLUMNS[sort] || 'row_number'
  const ascending = dir !== 'desc'

  let query = supabase
    .from('recipients')
    .select('*', { count: 'exact' })
    .eq('list_id', listId)
    .order(sortColumn, { ascending, nullsFirst: false })
    // Stable secondary + tiebreak ordering so pages never overlap or drop rows.
    .order('row_number', { ascending: true })
    .range(from, to)

  if (filter === 'valid') query = query.eq('is_valid', true)
  else if (filter === 'invalid') query = query.eq('is_valid', false)
  // Suppression is orthogonal to validation: a suppressed address is perfectly
  // well-formed, it just can't be mailed. 'mailable' is what a campaign will
  // actually send to — valid AND not suppressed.
  else if (filter === 'suppressed') query = query.not('suppressed_at', 'is', null)
  else if (filter === 'mailable') query = query.eq('is_valid', true).is('suppressed_at', null)

  // Optional "rows 10 to 40" slice (spreadsheet rows). No range → unchanged.
  query = applyRowRange(query, range)

  const term = sanitizeSearch(search)
  if (term) {
    query = query.or(`email.ilike.%${term}%,name.ilike.%${term}%,company.ilike.%${term}%`)
  }

  const { data, error, count } = await query
  if (error) throw error
  // DB column is `company`; expose it as `website` so the UI/personalization
  // reads one name everywhere.
  const recipients = (data || []).map((r) => ({ ...r, website: r.website || r.company }))
  return { recipients, total: count ?? 0, page, pageSize }
}

/* Confirm a draft → 'ready'. Refuses if there isn't at least one valid row,
   so a user can't finalize a list that would email nobody. */
export async function confirmList(userId, listId) {
  const list = await getListForUser(userId, listId)
  if (!list) throw new ListError('List not found.', 404)
  if (list.status === 'ready') return list // idempotent
  if (list.valid_rows < 1) {
    throw new ListError('This list has no valid recipients to send to.', 422)
  }

  const { data, error } = await supabase
    .from('recipient_lists')
    .update({ status: 'ready', confirmed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', listId)
    .eq('user_id', userId)
    .select()
    .single()
  if (error) throw error
  return data
}

export async function renameList(userId, listId, name) {
  const { data, error } = await supabase
    .from('recipient_lists')
    .update({ name, updated_at: new Date().toISOString() })
    .eq('id', listId)
    .eq('user_id', userId)
    .select()
    .single()
  if (error) return null
  return data
}

export async function deleteList(userId, listId) {
  // recipients cascade-delete via the FK.
  const { error } = await supabase
    .from('recipient_lists')
    .delete()
    .eq('id', listId)
    .eq('user_id', userId)
  if (error) throw error
}

/* How the user's campaigns reference this list, grouped by status, plus whether
   any of them pin it (blocking deletion). Unlike templates, campaigns hold a
   LIVE reference to the list (list_id, on delete cascade), so deleting a list
   would silently take its campaigns and send history down with it. */
export async function getListUsage(userId, listId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('status')
    .eq('list_id', listId)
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

/* One representative recipient from a user's list, for template previews —
   prefers the first VALID row (that's what actually gets sent), falling back to
   the first row of any kind. Returns null if the list is empty / not theirs. */
export async function getSampleRecipient(userId, listId) {
  const list = await getListForUser(userId, listId)
  if (!list) return null

  const pick = async (validOnly) => {
    let q = supabase
      .from('recipients')
      .select('*')
      .eq('list_id', listId)
      .order('row_number', { ascending: true })
      .limit(1)
    if (validOnly) q = q.eq('is_valid', true)
    const { data } = await q
    return data?.[0] || null
  }

  return (await pick(true)) || (await pick(false))
}
