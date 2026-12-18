import { supabase } from '../lib/supabase.js'
import { env } from '../config/env.js'
import { runToCompletion, PoolExhaustedError } from '../lib/apify.js'
import { parseRowRange, describeRange } from '../lib/rowRange.js'

/* Mailbox verification before a campaign (Gmail or domain).

   Flow: in a campaign form the admin picks a sheet + row range and presses
   "Check emails". startVerifyJob() collects the VALID addresses of that range,
   drops the ones already checked recently (cache), and runs the Apify email
   verifier over the rest in batches, in this backend process. Each finished
   batch is written to:
     - email_verifications (per user + address: the cache every preflight reads)
     - recipients.apify_invalid / apify_status / apify_reason of that sheet
   A restart resumes the job (resumeVerifyJobs) from its saved batch / run id.

   The campaign preflights then mark rows whose address came back `invalid`
   as "mailbox doesn't exist" and leave them out, unless the admin ticks them
   back in. Only `invalid` excludes; risky / catch-all / unknown still send.

   Everything degrades to "no verification data" when the migration
   20240204000000 hasn't run, so no existing flow depends on it. */

const CHUNK = 500
const running = new Set() // job ids with a runner in this process

export class VerifyError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'VerifyError'
    this.status = status
  }
}

export function isVerifyConfigured() {
  return env.emailVerify.tokens.length > 0
}

export function normEmail(e) {
  return String(e || '').trim().toLowerCase()
}

/* The verifier's verdict that keeps a row out of a campaign. */
export function isFlagged(v) {
  return String(v?.status || '').toLowerCase() === 'invalid'
}

export function verifyReason(v) {
  return v?.reason || (isFlagged(v) ? 'Mailbox does not exist' : v?.status || '')
}

function missingTable(error) {
  const text = `${error?.code || ''} ${error?.message || ''}`
  return /42P01|PGRST205|PGRST204|42703|email_verifications|apify_/.test(text)
}

/* Cached results for these addresses → { map: email → row, available }.
   available = false when the verification tables don't exist yet. */
export async function loadVerifications(userId, emails) {
  const map = new Map()
  const list = [...new Set((emails || []).map(normEmail).filter(Boolean))]
  for (let i = 0; i < list.length; i += CHUNK) {
    const { data, error } = await supabase
      .from('email_verifications')
      .select('email, status, reason, score, is_catch_all, is_disposable, is_role_based, risk_type, checked_at')
      .eq('user_id', userId)
      .in('email', list.slice(i, i + CHUNK))
    if (error) {
      if (missingTable(error)) return { map: new Map(), available: false }
      throw error
    }
    for (const row of data || []) map.set(row.email, row)
  }
  return { map, available: true }
}

/* Counts for the "Check emails" panel, over the valid addresses of a selection. */
export function verificationStats(emails, map, available) {
  const unique = [...new Set((emails || []).map(normEmail).filter(Boolean))]
  let checked = 0
  let invalid = 0
  let risky = 0
  for (const e of unique) {
    const v = map.get(e)
    if (!v) continue
    checked++
    if (isFlagged(v)) invalid++
    else if (String(v.status).toLowerCase() !== 'valid') risky++
  }
  return {
    configured: isVerifyConfigured(),
    available,
    addresses: unique.length,
    checked,
    unchecked: unique.length - checked,
    invalid,
    risky,
  }
}

/* ── Jobs ─────────────────────────────────────────────────────────────── */

function publicJob(job) {
  if (!job) return null
  return {
    id: job.id,
    listId: job.list_id,
    rowFrom: job.row_from,
    rowTo: job.row_to,
    status: job.status,
    total: job.total,
    checked: job.checked,
    invalid: job.invalid_count,
    error: job.error,
    createdAt: job.created_at,
    finishedAt: job.finished_at,
  }
}

async function patchJob(id, patch) {
  const { error } = await supabase
    .from('email_verify_jobs')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
  if (error) console.warn(`[verify] could not update job ${id}: ${error.message}`)
}

/* Valid addresses of the sheet's range, in sheet order, de-duplicated. */
async function rangeEmails(userId, listId, range) {
  const out = []
  const seen = new Set()
  for (let from = 0; ; from += 1000) {
    let q = supabase
      .from('recipients')
      .select('email')
      .eq('list_id', listId)
      .eq('is_valid', true)
    if (range.from != null) q = q.gte('sheet_row', range.from)
    if (range.to != null) q = q.lte('sheet_row', range.to)
    const { data, error } = await q
      .order('row_number', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + 999)
    if (error) throw error
    for (const r of data || []) {
      const e = normEmail(r.email)
      if (e && !seen.has(e)) {
        seen.add(e)
        out.push(e)
      }
    }
    if (!data || data.length < 1000) break
  }
  return out
}

export async function getActiveVerifyJob(userId) {
  const { data, error } = await supabase
    .from('email_verify_jobs')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'running')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) {
    if (missingTable(error) || /email_verify_jobs/.test(error.message || '')) return null
    throw error
  }
  return publicJob(data)
}

export async function getVerifyJob(userId, id) {
  const { data, error } = await supabase
    .from('email_verify_jobs')
    .select('*')
    .eq('id', id)
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new VerifyError('Check not found.', 404)
  // Nudge: a running job with no runner here (e.g. after a crash) restarts.
  if (data.status === 'running' && !running.has(data.id)) runJob(data)
  return publicJob(data)
}

/* Start checking the valid addresses of a sheet's row range. Addresses
   checked within EMAIL_VERIFY_CACHE_DAYS are skipped unless `recheck`. */
export async function startVerifyJob(userId, input = {}) {
  if (!isVerifyConfigured()) {
    throw new VerifyError('Email checking is not set up on the server (APIFY_VERIFY_TOKENS).', 503)
  }
  const { data: list, error: listErr } = await supabase
    .from('recipient_lists')
    .select('id, name')
    .eq('id', input.listId || '')
    .eq('user_id', userId)
    .maybeSingle()
  if (listErr) throw listErr
  if (!list) throw new VerifyError('Sheet not found.', 404)

  const range = parseRowRange(input.rowFrom, input.rowTo, (m) => new VerifyError(m, 422))

  const active = await getActiveVerifyJob(userId)
  if (active) return { job: active, alreadyRunning: true }

  const emails = await rangeEmails(userId, list.id, range)
  if (!emails.length) throw new VerifyError(`There are no valid email addresses in ${describeRange(range)}.`, 422)

  const { map, available } = await loadVerifications(userId, emails)
  if (!available) {
    throw new VerifyError('Email checking needs the database update 20240204000000_email_verification.sql.', 503)
  }
  const freshAfter = Date.now() - env.emailVerify.cacheDays * 86_400_000
  const pending = input.recheck
    ? emails
    : emails.filter((e) => {
        const v = map.get(e)
        return !v || new Date(v.checked_at).getTime() < freshAfter
      })
  if (!pending.length) {
    return { job: null, total: emails.length, pending: 0, message: 'Every address in this selection was checked recently.' }
  }
  if (pending.length > env.emailVerify.maxPerJob) {
    throw new VerifyError(
      `That is ${pending.length.toLocaleString()} addresses to check; one check can cover at most ` +
        `${env.emailVerify.maxPerJob.toLocaleString()}. Pick a smaller row range.`,
      422
    )
  }

  const { data: job, error } = await supabase
    .from('email_verify_jobs')
    .insert({
      user_id: userId,
      list_id: list.id,
      row_from: range.from,
      row_to: range.to,
      emails: pending,
      total: pending.length,
    })
    .select()
    .single()
  if (error) {
    // Lost a race with another start: hand back the job that won.
    if (error.code === '23505') {
      const winner = await getActiveVerifyJob(userId)
      if (winner) return { job: winner, alreadyRunning: true }
    }
    throw error
  }
  runJob(job)
  return { job: publicJob(job), total: emails.length, pending: pending.length }
}

/* ── Runner ───────────────────────────────────────────────────────────── */

function bool(v) {
  return typeof v === 'boolean' ? v : null
}

/* Cache + sheet flags for one batch of verifier results. */
async function storeResults(job, items) {
  const rows = []
  for (const it of items || []) {
    const email = normEmail(it?.email)
    if (!email || !it?.status) continue
    rows.push({
      user_id: job.user_id,
      email,
      status: String(it.status).toLowerCase().slice(0, 40),
      score: Number.isFinite(Number(it.score)) ? Math.round(Number(it.score)) : null,
      reason: it.reason ? String(it.reason).slice(0, 300) : null,
      is_disposable: bool(it.is_disposable),
      is_role_based: bool(it.is_role_based),
      is_catch_all: bool(it.is_catch_all),
      is_free_provider: bool(it.is_free_provider),
      risk_type: it.risk_type ? String(it.risk_type).slice(0, 60) : null,
      verified_at: it.verified_at && !Number.isNaN(Date.parse(it.verified_at)) ? it.verified_at : null,
      checked_at: new Date().toISOString(),
    })
  }
  if (!rows.length) return rows

  for (let i = 0; i < rows.length; i += CHUNK) {
    const { error } = await supabase
      .from('email_verifications')
      .upsert(rows.slice(i, i + CHUNK), { onConflict: 'user_id,email' })
    if (error) throw error
  }

  // The sheet's own flag. Grouped by verdict so it's a handful of updates.
  if (job.list_id) {
    const groups = new Map()
    for (const r of rows) {
      const key = `${r.status}\u0000${r.reason || ''}`
      if (!groups.has(key)) groups.set(key, { status: r.status, reason: r.reason, emails: [] })
      groups.get(key).emails.push(r.email)
    }
    for (const g of groups.values()) {
      for (let i = 0; i < g.emails.length; i += CHUNK) {
        const { error } = await supabase
          .from('recipients')
          .update({ apify_invalid: g.status === 'invalid', apify_status: g.status, apify_reason: g.reason })
          .eq('list_id', job.list_id)
          .in('normalized_email', g.emails.slice(i, i + CHUNK))
        if (error) {
          console.warn(`[verify] could not flag sheet rows: ${error.message}`)
          return rows
        }
      }
    }
  }
  return rows
}

async function runJob(job) {
  if (running.has(job.id)) return
  running.add(job.id)
  try {
    const emails = Array.isArray(job.emails) ? job.emails : []
    const size = env.emailVerify.batchSize
    let cursor = job.cursor || 0
    let checked = job.checked || 0
    let invalid = job.invalid_count || 0
    let resume = job.run_id && job.run_fingerprint ? { fingerprint: job.run_fingerprint, runId: job.run_id } : null

    while (cursor < emails.length) {
      const batch = emails.slice(cursor, cursor + size)
      const got = new Set()
      const last = await runToCompletion(
        env.emailVerify.actorId,
        async () => {
          const rest = batch.filter((e) => !got.has(e))
          return rest.length ? { emails: rest, skipInvalidSyntax: true } : null
        },
        {
          pool: 'verify',
          resume,
          maxItems: batch.length + 50,
          onStart: async ({ fingerprint, runId }) => {
            await patchJob(job.id, { run_fingerprint: fingerprint, run_id: runId, cursor })
          },
          onItems: async (items) => {
            const stored = await storeResults(job, items)
            for (const r of stored) {
              if (!batch.includes(r.email) || got.has(r.email)) continue
              got.add(r.email)
              if (r.status === 'invalid') invalid++
            }
          },
        }
      )
      resume = null
      if (last && last.status !== 'SUCCEEDED' && got.size === 0) {
        throw new Error(`verifier run ended ${last.status}${last.statusMessage ? `: ${last.statusMessage}` : ''}`)
      }
      // Addresses the verifier skipped (e.g. syntax it rejects) count as
      // checked with no verdict; they aren't cached, so they stay sendable.
      checked += batch.length
      cursor += batch.length
      await patchJob(job.id, { cursor, checked, invalid_count: invalid, run_id: null, run_fingerprint: null })
    }

    await patchJob(job.id, { status: 'completed', finished_at: new Date().toISOString() })
  } catch (err) {
    console.error(`[verify] job ${job.id} failed:`, err.message)
    const message =
      err instanceof PoolExhaustedError
        ? 'The email-check key has no credit left (or is not valid). Results so far are kept.'
        : 'The email check stopped before finishing. Results so far are kept — run the check again for the rest.'
    await patchJob(job.id, { status: 'failed', error: message, finished_at: new Date().toISOString(), run_id: null, run_fingerprint: null })
  } finally {
    running.delete(job.id)
  }
}

/* On boot: carry on with checks a restart interrupted; give up on very old ones. */
export async function resumeVerifyJobs() {
  const { data, error } = await supabase.from('email_verify_jobs').select('*').eq('status', 'running')
  if (error) {
    if (!/email_verify_jobs|42P01|PGRST205/.test(`${error.code} ${error.message}`)) {
      console.error('[verify] resume failed:', error.message)
    }
    return
  }
  const staleBefore = Date.now() - 6 * 3_600_000
  for (const job of data || []) {
    if (new Date(job.updated_at).getTime() < staleBefore) {
      await patchJob(job.id, { status: 'failed', error: 'The check was interrupted. Run it again.', finished_at: new Date().toISOString() })
    } else if (isVerifyConfigured()) {
      runJob(job)
    }
  }
}
