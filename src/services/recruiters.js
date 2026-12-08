import { readFileSync } from 'node:fs'
import { supabase } from '../lib/supabase.js'
import { env } from '../config/env.js'
import { ApifyError, PoolExhaustedError, isConfigured, runToCompletion } from '../lib/apify.js'
import { cleanEmail } from '../lib/emails.js'
import { createDraftFromData, confirmList } from './lists.js'

/* Recruiter finder: job titles ("Technical Recruiter", "Talent Acquisition",
   "HR Manager"…) + location / industry / company size in, LinkedIn people out,
   each with an email search. Built for job seekers sending their resume to
   the people who hire.

   The provider runs LinkedIn's own people search (no LinkedIn account
   needed), opens each profile and looks for a work email, confirming it over
   SMTP. Not every profile gets one; those that don't are still stored (the
   LinkedIn link is useful) but the UI and list export default to people with
   an email.

   One provider run per search, on the shared key pool. If a key runs dry
   mid-run, runToCompletion hands over to the next key and we carry on from
   the next LinkedIn search page (`last_page`) so nobody is paid for twice. */

export class RecruiterError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'RecruiterError'
    this.status = status
  }
}

/* LinkedIn's company headcount codes. */
export const HEADCOUNTS = [
  { value: 'B', label: '1-10' },
  { value: 'C', label: '11-50' },
  { value: 'D', label: '51-200' },
  { value: 'E', label: '201-500' },
  { value: 'F', label: '501-1,000' },
  { value: 'G', label: '1,001-5,000' },
  { value: 'H', label: '5,001-10,000' },
  { value: 'I', label: '10,001+' },
]
const HEADCOUNT_CODES = HEADCOUNTS.map((h) => h.value)

/* LinkedIn's industry taxonomy (id + label), from HarvestAPI's published list. */
export const INDUSTRIES = JSON.parse(readFileSync(new URL('../data/linkedinIndustries.json', import.meta.url), 'utf8'))
const INDUSTRY_IDS = new Set(INDUSTRIES.map((i) => i.id))

// LinkedIn function id for "Human Resources".
export const HR_FUNCTION_ID = '12'

export const SUGGESTED_TITLES = [
  'Technical Recruiter',
  'IT Recruiter',
  'Talent Acquisition Specialist',
  'Talent Acquisition Manager',
  'Head of Talent Acquisition',
  'Recruiter',
  'Senior Recruiter',
  'HR Manager',
  'HR Business Partner',
  'Head of HR',
  'People Operations Manager',
  'Engineering Manager',
  'CTO',
]

const MAX_TITLES = 10
const MAX_LOCATIONS = 10
const MAX_INDUSTRIES = 15
const MAX_COMPANIES = 20
const MAX_TERM_LENGTH = 100
const PAGE_SIZE = 25
const UPSERT_CHUNK = 500
const LOOKUP_CHUNK = 200
const LIST_EXPORT_LIMIT = 10_000

const SEARCH_COLUMNS =
  'id, job_titles, query, locations, industry_ids, headcounts, companies, hr_only, requested_count, status, ' +
  'result_count, email_count, new_count, error, created_at, finished_at'

const UNAVAILABLE_MESSAGE = 'Recruiter search is temporarily unavailable. Please try again later.'

/* ── Validation ──────────────────────────────────────────────── */

function cleanTerms(value, { label, max, required = false }) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const term = String(raw ?? '').trim().replace(/\s+/g, ' ')
    if (!term) continue
    if (term.length > MAX_TERM_LENGTH) throw new RecruiterError(`"${term.slice(0, 30)}…" is too long.`)
    if (seen.has(term.toLowerCase())) continue
    seen.add(term.toLowerCase())
    out.push(term)
  }
  if (required && out.length === 0) throw new RecruiterError(`Add at least one ${label}.`)
  if (out.length > max) throw new RecruiterError(`Use at most ${max} ${label}s per search.`)
  return out
}

/* LinkedIn company page URLs only; the provider rejects anything else. */
function cleanCompanies(value) {
  const list = cleanTerms(value, { label: 'company', max: MAX_COMPANIES })
  return list.map((raw) => {
    const s = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    let u
    try {
      u = new URL(s)
    } catch {
      u = null
    }
    const slug = u && /(^|\.)linkedin\.com$/i.test(u.hostname) ? u.pathname.match(/^\/company\/([^/]+)/i)?.[1] : null
    if (!slug) {
      throw new RecruiterError(`"${raw.slice(0, 40)}" is not a LinkedIn company page. Use links like linkedin.com/company/google.`)
    }
    return `https://www.linkedin.com/company/${slug}/`
  })
}

/* ── Mapping provider items ──────────────────────────────────── */

function text(value) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

/* Best email on a profile: an SMTP-confirmed one first, then a catch-all
   domain's guess. Returns { email, status } or nulls. */
export function pickEmail(item) {
  const candidates = []
  for (const e of Array.isArray(item.emails) ? item.emails : []) {
    const addr = cleanEmail(typeof e === 'string' ? e : e?.email).email
    if (!addr) continue
    const status = typeof e === 'object' ? String(e.status || '').toLowerCase() : ''
    const rank = e?.deliverable === true && !status.includes('catch')
      ? 0
      : status.includes('catch') ? 1 : 2
    candidates.push({ email: addr, rank, score: Number(e?.qualityScore) || 0 })
  }
  const single = cleanEmail(item.email).email
  if (single) candidates.push({ email: single, rank: 2, score: 0 })
  if (!candidates.length) return { email: null, status: null }
  candidates.sort((a, b) => a.rank - b.rank || b.score - a.score)
  const best = candidates[0]
  return { email: best.email, status: ['valid', 'catch_all', 'unknown'][best.rank] }
}

export function mapItem(item) {
  const publicId = text(item.publicIdentifier)
  const sourceId = text(item.id) || (publicId ? `u:${publicId.toLowerCase()}` : null)
  if (!sourceId) return null

  const current = Array.isArray(item.currentPosition) ? item.currentPosition[0] : null
  const latest = Array.isArray(item.experience) ? item.experience[0] : null
  // The latest experience is the current job only while it has no end date.
  const end = latest?.endDate
  const job = latest && (!end || !end.year || /present/i.test(end.text || '')) ? latest : null

  const first = text(item.firstName)
  const last = text(item.lastName)
  const parsed = item.location?.parsed || {}
  const { email, status } = pickEmail(item)

  return {
    source_id: sourceId,
    first_name: first,
    last_name: last,
    full_name: [first, last].filter(Boolean).join(' ') || null,
    headline: text(item.headline)?.slice(0, 500) || null,
    job_title: text(job?.position) || text(item.headline)?.slice(0, 200) || null,
    company_name: text(current?.companyName) || text(job?.companyName),
    company_linkedin_url: text(current?.companyLinkedinUrl) || text(job?.companyLinkedinUrl),
    linkedin_url: text(item.linkedinUrl) || (publicId ? `https://www.linkedin.com/in/${publicId}` : null),
    photo_url: text(item.photo) || text(item.profilePicture?.url),
    location: text(item.location?.linkedinText) || text(parsed.text),
    city: text(parsed.city),
    country: text(parsed.country),
    hiring: item.hiring === true,
    email,
    email_status: status,
  }
}

export function pageOf(item) {
  const n = Number(item?._meta?.pagination?.pageNumber)
  return Number.isInteger(n) ? n : 0
}

/* ── Storing ─────────────────────────────────────────────────── */

/* Upsert profiles. Rows with an email are written apart from rows without,
   so finding someone again without an email never wipes the one an earlier
   search found. Returns how many are new to this user. */
async function storeProfiles(userId, searchId, items) {
  const bySource = new Map()
  for (const item of items) {
    const row = mapItem(item)
    if (row) bySource.set(row.source_id, row)
  }
  const rows = [...bySource.values()]
  if (!rows.length) return 0

  const ids = rows.map((r) => r.source_id)
  const existing = new Set()
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('recruiters')
      .select('source_id')
      .eq('user_id', userId)
      .in('source_id', ids.slice(i, i + LOOKUP_CHUNK))
    if (error) throw error
    for (const r of data || []) existing.add(r.source_id)
  }

  const shape = (r) => ({ ...r, user_id: userId, search_id: searchId })
  const withEmail = rows.filter((r) => r.email).map(shape)
  const without = rows
    .filter((r) => !r.email)
    .map(({ email, email_status, ...r }) => shape(r))

  for (const group of [withEmail, without]) {
    for (let i = 0; i < group.length; i += UPSERT_CHUNK) {
      const { error } = await supabase
        .from('recruiters')
        .upsert(group.slice(i, i + UPSERT_CHUNK), { onConflict: 'user_id,source_id' })
      if (error) throw error
    }
  }
  return rows.filter((r) => !existing.has(r.source_id)).length
}

async function countSearch(searchId, { withEmail = false } = {}) {
  let q = supabase.from('recruiters').select('id', { count: 'exact', head: true }).eq('search_id', searchId)
  if (withEmail) q = q.not('email', 'is', null)
  const { count, error } = await q
  if (error) throw error
  return count || 0
}

/* ── Running a search ────────────────────────────────────────── */

async function updateSearch(id, patch) {
  const { error } = await supabase.from('recruiter_searches').update(patch).eq('id', id)
  if (error) console.error('[recruiters] failed to update search', id, error)
}

export function buildInput(search, { startPage = 1, maxItems = search.requested_count } = {}) {
  const input = {
    profileScraperMode: 'Full + email search',
    currentJobTitles: search.job_titles,
    maxItems,
    startPage,
    takePages: Math.min(100, Math.ceil(maxItems / PAGE_SIZE)),
  }
  if (search.query) input.searchQuery = search.query
  if (search.locations?.length) input.locations = search.locations
  if (search.industry_ids?.length) input.industryIds = search.industry_ids
  if (search.headcounts?.length) input.companyHeadcount = search.headcounts
  if (search.companies?.length) input.currentCompanies = search.companies
  if (search.hr_only) input.functionIds = [HR_FUNCTION_ID]
  return input
}

/* Drive one search to completion. Safe to call for one already in flight
   (after a restart): it resumes that run instead of starting another.
   Never throws — every outcome ends on the row. */
async function execute(search) {
  let newCount = search.new_count || 0
  let lastPage = search.last_page || 0
  const resume = search.provider_run_id && search.key_fingerprint
    ? { fingerprint: search.key_fingerprint, runId: search.provider_run_id }
    : null

  try {
    const last = await runToCompletion(
      env.recruiters.actorId,
      async () => {
        // A handover to another key: ask only for what's still missing,
        // starting after the last page already stored.
        const missing = search.requested_count - (await countSearch(search.id))
        if (missing <= 0) return null
        return buildInput(search, { startPage: lastPage + 1, maxItems: missing })
      },
      {
        resume,
        onStart: (r) => updateSearch(search.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
        onItems: async (items) => {
          newCount += await storeProfiles(search.user_id, search.id, items)
          lastPage = Math.max(lastPage, ...items.map(pageOf))
          const [resultCount, emailCount] = await Promise.all([
            countSearch(search.id),
            countSearch(search.id, { withEmail: true }),
          ])
          await updateSearch(search.id, { result_count: resultCount, email_count: emailCount, new_count: newCount, last_page: lastPage })
        },
        maxItems: search.requested_count,
      }
    )
    const found = await countSearch(search.id)
    if (last && last.status !== 'SUCCEEDED') {
      console.error(`[recruiters] search ${search.id} ended ${last.status}: ${last.statusMessage}`)
    }
    await finish(search, found === 0
      ? (last?.status === 'SUCCEEDED'
          ? { failed: false, message: 'Nobody matched. Try broader job titles, a bigger location or fewer filters.' }
          : { failed: true, message: 'The search could not be completed. Please try again.' })
      : last && last.status !== 'SUCCEEDED'
        ? { failed: false, message: `Stopped early: found ${found} of ${search.requested_count}.` }
        : null)
  } catch (err) {
    console.error(`[recruiters] search ${search.id} failed:`, err)
    const found = await countSearch(search.id).catch(() => 0)
    let message = 'The search could not be completed. Please try again.'
    if (err instanceof PoolExhaustedError) message = UNAVAILABLE_MESSAGE
    else if (err instanceof ApifyError && err.status === 400) {
      message = 'These search settings were not accepted. Try different job titles or locations.'
    }
    await finish(search, found > 0
      ? { failed: false, message: `Stopped early: found ${found} of ${search.requested_count}.` }
      : { failed: true, message })
  }
}

async function finish(search, outcome) {
  const [resultCount, emailCount] = await Promise.all([
    countSearch(search.id).catch(() => null),
    countSearch(search.id, { withEmail: true }).catch(() => null),
  ])
  const patch = {
    status: outcome?.failed ? 'failed' : 'succeeded',
    error: outcome?.message || null,
    finished_at: new Date().toISOString(),
    provider_run_id: null,
    key_fingerprint: null,
  }
  if (resultCount != null) patch.result_count = resultCount
  if (emailCount != null) patch.email_count = emailCount
  await updateSearch(search.id, patch)
}

export async function createSearch(userId, body = {}) {
  if (!isConfigured()) throw new RecruiterError(UNAVAILABLE_MESSAGE, 503)

  const jobTitles = cleanTerms(body.jobTitles, { label: 'job title', max: MAX_TITLES, required: true })
  const locations = cleanTerms(body.locations, { label: 'location', max: MAX_LOCATIONS })
  const companies = cleanCompanies(body.companies)
  const query = String(body.query || '').trim().replace(/\s+/g, ' ').slice(0, 200) || null

  const industryIds = [...new Set((Array.isArray(body.industryIds) ? body.industryIds : []).map(String))]
  if (industryIds.some((id) => !INDUSTRY_IDS.has(id))) throw new RecruiterError('Pick industries from the list.')
  if (industryIds.length > MAX_INDUSTRIES) throw new RecruiterError(`Use at most ${MAX_INDUSTRIES} industries per search.`)
  const headcounts = [...new Set((Array.isArray(body.headcounts) ? body.headcounts : []).map(String))]
    .filter((h) => HEADCOUNT_CODES.includes(h))

  const count = Number(body.count)
  if (!Number.isInteger(count) || count < 1 || count > env.recruiters.maxPerSearch) {
    throw new RecruiterError(`People must be a whole number between 1 and ${env.recruiters.maxPerSearch}.`)
  }

  const { data, error } = await supabase
    .from('recruiter_searches')
    .insert({
      user_id: userId,
      job_titles: jobTitles,
      query,
      locations,
      industry_ids: industryIds,
      headcounts,
      companies,
      hr_only: body.hrOnly === true,
      requested_count: count,
      status: 'running',
    })
    .select('*')
    .single()
  if (error) {
    if (error.code === '23505') {
      throw new RecruiterError('A recruiter search is already running. Wait for it to finish before starting another.', 409)
    }
    throw error
  }

  execute(data) // background; outcome lands on the row
  const { key_fingerprint, provider_run_id, last_page, user_id, ...visible } = data
  return visible
}

/* Pick up searches this process was running when it last stopped. */
export async function resumeRunningSearches() {
  const { data, error } = await supabase.from('recruiter_searches').select('*').eq('status', 'running')
  if (error) {
    console.error('[recruiters] could not load running searches:', error)
    return
  }
  for (const search of data || []) {
    if (search.provider_run_id && search.key_fingerprint) {
      console.log(`[recruiters] resuming search ${search.id}`)
      execute(search)
    } else if (search.result_count > 0) {
      // Between key handovers: nothing in flight, but something stored.
      await finish(search, { failed: false, message: `Stopped early: found ${search.result_count} of ${search.requested_count}.` })
    } else {
      await updateSearch(search.id, {
        status: 'failed',
        error: 'The search was interrupted. Please run it again.',
        finished_at: new Date().toISOString(),
      })
    }
  }
}

/* ── Reads ───────────────────────────────────────────────────── */

export function options() {
  return {
    headcounts: HEADCOUNTS,
    industries: INDUSTRIES,
    suggestedTitles: SUGGESTED_TITLES,
    maxPerSearch: env.recruiters.maxPerSearch,
  }
}

export async function listSearches(userId, { limit = 20 } = {}) {
  const { data, error } = await supabase
    .from('recruiter_searches')
    .select(SEARCH_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

export async function getSearch(userId, id) {
  const { data, error } = await supabase
    .from('recruiter_searches')
    .select(SEARCH_COLUMNS)
    .eq('user_id', userId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new RecruiterError('Search not found.', 404)
  return data
}

const PERSON_COLUMNS =
  'id, search_id, full_name, first_name, headline, job_title, company_name, company_linkedin_url, linkedin_url, ' +
  'photo_url, location, city, country, hiring, email, email_status, created_at'

/* emailFilter: 'valid' (SMTP-confirmed only) | 'any' (any email) | 'all'. */
function filtered(query, { search = '', searchId = null, emailFilter = 'any', hiringOnly = false } = {}) {
  if (searchId) query = query.eq('search_id', searchId)
  if (emailFilter === 'valid') query = query.eq('email_status', 'valid')
  else if (emailFilter !== 'all') query = query.not('email', 'is', null)
  if (hiringOnly) query = query.eq('hiring', true)
  const term = String(search).replace(/[,()]/g, ' ').replace(/[%_]/g, '\\$&').trim()
  if (term) {
    query = query.or(
      ['full_name', 'email', 'job_title', 'company_name', 'location']
        .map((c) => `${c}.ilike.%${term}%`)
        .join(',')
    )
  }
  return query
}

export async function listPeople(userId, { page = 1, pageSize = 25, ...filters } = {}) {
  const from = (page - 1) * pageSize
  const { data, error, count } = await filtered(
    supabase.from('recruiters').select(PERSON_COLUMNS, { count: 'exact' }).eq('user_id', userId),
    filters
  )
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { people: data || [], total: count || 0, page, pageSize }
}

/* Save the people matching these filters (who have an email) as a ready
   recipient list. Extra fields become template tokens: {{first_name}},
   {{company_name}}, {{job_title}}, {{location}}. */
export async function saveToList(userId, { name, ...filters } = {}) {
  const listName = String(name || '').trim().slice(0, 120)
  if (!listName) throw new RecruiterError('Give the list a name.')
  const emailFilter = filters.emailFilter === 'valid' ? 'valid' : 'any'

  const rows = []
  const page = 1000
  while (rows.length < LIST_EXPORT_LIMIT) {
    const { data, error } = await filtered(
      supabase
        .from('recruiters')
        .select('email, full_name, first_name, job_title, company_name, location, linkedin_url')
        .eq('user_id', userId),
      { ...filters, emailFilter }
    )
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(rows.length, rows.length + page - 1)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < page) break
  }

  const seen = new Set()
  const recipients = []
  for (const r of rows) {
    if (!r.email || seen.has(r.email)) continue
    seen.add(r.email)
    recipients.push({
      email: r.email,
      name: r.full_name,
      website: null,
      row_number: recipients.length + 1,
      is_valid: true,
      errors: [],
      warnings: [],
      extra: {
        first_name: r.first_name || '',
        company_name: r.company_name || '',
        job_title: r.job_title || '',
        location: r.location || '',
        linkedin_url: r.linkedin_url || '',
      },
    })
  }
  if (!recipients.length) throw new RecruiterError('No one matching these filters has an email.', 422)

  const listId = await createDraftFromData({
    userId,
    recipients,
    headers: ['email', 'name', 'website', 'first_name', 'company_name', 'job_title', 'location', 'linkedin_url'],
    columnMap: { email: 0, name: 1, website: 2 },
    listName,
  })
  await confirmList(userId, listId)
  return { listId, count: recipients.length }
}
