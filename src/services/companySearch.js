import { supabase } from '../lib/supabase.js'
import { env } from '../config/env.js'
import { ApifyError, PoolExhaustedError, isConfigured, runToCompletion } from '../lib/apify.js'
import { createDraftFromData, confirmList } from './lists.js'
import { HR_FUNCTION_ID, INDUSTRIES, SUGGESTED_TITLES, mapItem as mapProfile, pageOf } from './recruiters.js'
import { linkedinSlug, normalizeName } from './agencyPipeline.js'

/* Company → People search.

     companies  LinkedIn company search: keywords + locations + company size
                (+ industry) → real companies with their LinkedIn page,
                website, headcount and HQ. Runs on the 'companies' key pool.
     select     the user ticks the companies they want.
     people     live LinkedIn people search with currentCompanies = the ticked
                companies (20 per run, the provider's limit), HR function
                and/or job titles, plus an email search per profile. Runs on
                the 'people' key pool.

   Both pools are budget-capped per key (lib/apify.js); when one key reaches
   its cap mid-search the next key in the pool carries on. The agency → HR
   pipeline (agencyPipeline.js) is the older flow and is left as it was. */

export class CompanySearchError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'CompanySearchError'
    this.status = status
  }
}

export const COMPANY_SIZES = [
  { value: '1-10', label: '1-10' },
  { value: '11-50', label: '11-50' },
  { value: '51-200', label: '51-200' },
  { value: '201-500', label: '201-500' },
  { value: '501-1000', label: '501-1,000' },
  { value: '1001-5000', label: '1,001-5,000' },
  { value: '5001-10000', label: '5,001-10,000' },
  { value: '10001+', label: '10,001+' },
]
const SIZE_VALUES = COMPANY_SIZES.map((s) => s.value)
const INDUSTRY_IDS = new Set(INDUSTRIES.map((i) => i.id))

const COMPANY_PAGE_SIZE = 50 // companies per LinkedIn search page
const COMPANY_MAX_PAGE = 20 // LinkedIn stops at page 20 (1,000 companies)
const PEOPLE_PAGE_SIZE = 25
const COMPANIES_PER_BATCH = 20
const MAX_KEYWORDS = 10
const MAX_LOCATIONS = 10
const MAX_INDUSTRIES = 15
const MAX_TITLES = 10
const MAX_TERM_LENGTH = 100
const UPSERT_CHUNK = 500
const LIST_EXPORT_LIMIT = 10_000

const SEARCH_COLUMNS =
  'id, keywords, locations, sizes, industry_ids, company_count, job_titles, hr_only, per_company, stage, status, ' +
  'batch_total, batch_done, found_count, people_count, email_count, error, created_at, finished_at'

const UNAVAILABLE_MESSAGE = 'Search is temporarily unavailable. Please try again later.'
const OUT_OF_BUDGET_MESSAGE = 'Search credit for this month has run out. Results found so far are kept.'

/* ── Helpers ─────────────────────────────────────────────────── */

function text(value) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

function int(value) {
  const n = Number(value)
  return value == null || value === '' || !Number.isFinite(n) ? null : Math.round(n)
}

function httpsUrl(value) {
  const s = text(value)
  if (!s) return null
  return (/^https?:\/\//i.test(s) ? s : `https://${s}`).replace(/^http:\/\//i, 'https://').replace(/\/+$/, '')
}

function cleanTerms(value, { label, max, required = false }) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const term = String(raw ?? '').trim().replace(/\s+/g, ' ').replace(/"/g, '')
    if (!term || seen.has(term.toLowerCase())) continue
    if (term.length > MAX_TERM_LENGTH) throw new CompanySearchError(`"${term.slice(0, 30)}…" is too long.`)
    seen.add(term.toLowerCase())
    out.push(term)
  }
  if (required && !out.length) throw new CompanySearchError(`Add at least one ${label}.`)
  if (out.length > max) throw new CompanySearchError(`Use at most ${max} ${label}s.`)
  return out
}

async function updateSearch(id, patch) {
  const { error } = await supabase.from('company_searches').update(patch).eq('id', id)
  if (error) console.error('[company-search] failed to update search', id, error)
}

async function count(table, filters, { withEmail = false } = {}) {
  let q = supabase.from(table).select('id', { count: 'exact', head: true })
  for (const [col, val] of Object.entries(filters)) q = q.eq(col, val)
  if (withEmail) q = q.not('email', 'is', null)
  const { count: n, error } = await q
  if (error) throw error
  return n || 0
}

function providerMessage(err) {
  if (err instanceof PoolExhaustedError) return OUT_OF_BUDGET_MESSAGE
  if (err instanceof ApifyError && err.status === 400) return 'These search settings were not accepted. Try different filters.'
  return 'The search could not be completed. Please try again.'
}

/* ── Step 1: companies ───────────────────────────────────────── */

/* LinkedIn search operators: "web development" OR "app development". */
export function buildQuery(keywords) {
  return keywords.map((k) => (/\s/.test(k) ? `"${k}"` : k)).join(' OR ')
}

/* Which of the keywords this company actually mentions (for the UI). */
function matchedKeyword(company, keywords) {
  const hay = [company.name, company.tagline, company.description, ...(company.specialities || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return keywords.find((k) => hay.includes(k.toLowerCase())) || null
}

export function mapCompany(item, keywords = []) {
  const slug = text(item.universalName)?.toLowerCase() || linkedinSlug(item.linkedinUrl || item.url)
  const id = text(item.id)
  if (!slug && !id) return null
  const name = text(item.name)
  if (!name) return null

  const range = item.employeeCountRange || {}
  const sizeRange = range.start != null ? (range.end ? `${range.start}-${range.end}` : `${range.start}+`) : text(item.employeeCountRange)
  const locs = Array.isArray(item.locations) ? item.locations : []
  const hq = locs.find((l) => l?.headquarter) || locs[0] || null
  const industry = Array.isArray(item.industries) ? text(item.industries[0]?.name) : text(item.industry)

  const row = {
    company_key: id ? `id:${id}` : `li:${slug}`,
    linkedin_id: id,
    linkedin_slug: slug,
    linkedin_url: slug ? `https://www.linkedin.com/company/${slug}/` : httpsUrl(item.linkedinUrl),
    name,
    tagline: text(item.tagline)?.slice(0, 300) || null,
    website: httpsUrl(item.website),
    logo_url: text(item.logo),
    employee_count: int(item.employeeCount),
    size_range: sizeRange || null,
    industry,
    hq_city: text(hq?.parsed?.city) || text(hq?.city),
    hq_country: text(hq?.parsed?.country) || text(hq?.country),
    founded_year: int(item.foundedOn?.year),
    follower_count: int(item.followerCount),
    description: text(item.description)?.slice(0, 1500) || null,
  }
  row.matched_keyword = matchedKeyword({ ...row, description: item.description, specialities: item.specialities }, keywords)
  return row
}

async function storeCompanies(search, items) {
  const byKey = new Map()
  for (const item of items) {
    const row = mapCompany(item, search.keywords)
    if (row && !byKey.has(row.company_key)) byKey.set(row.company_key, row)
  }
  const rows = [...byKey.values()].map((r) => ({ ...r, search_id: search.id, user_id: search.user_id }))
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const { error } = await supabase
      .from('company_search_companies')
      .upsert(rows.slice(i, i + UPSERT_CHUNK), { onConflict: 'search_id,company_key', ignoreDuplicates: true })
    if (error) throw error
  }
}

export function companiesInput(search, { found = 0, missing = search.company_count } = {}) {
  const startPage = Math.min(COMPANY_MAX_PAGE, Math.floor(found / COMPANY_PAGE_SIZE) + 1)
  const input = {
    scraperMode: 'full',
    searchQuery: buildQuery(search.keywords),
    maxItems: missing,
    startPage,
    takePages: Math.max(1, Math.min(COMPANY_MAX_PAGE - startPage + 1, Math.ceil(missing / COMPANY_PAGE_SIZE))),
  }
  if (search.locations?.length) input.locations = search.locations
  if (search.sizes?.length) input.companySize = search.sizes
  if (search.industry_ids?.length) input.industryIds = search.industry_ids
  return input
}

async function executeCompanies(search) {
  const resume = search.provider_run_id && search.key_fingerprint
    ? { fingerprint: search.key_fingerprint, runId: search.provider_run_id }
    : null
  let message = null
  try {
    const last = await runToCompletion(
      env.companySearch.actorId,
      async () => {
        const found = await count('company_search_companies', { search_id: search.id })
        const missing = search.company_count - found
        // Past page 20 LinkedIn has nothing more for this query.
        if (missing <= 0 || Math.floor(found / COMPANY_PAGE_SIZE) + 1 > COMPANY_MAX_PAGE) return null
        return companiesInput(search, { found, missing })
      },
      {
        pool: 'companies',
        resume,
        onStart: (r) => updateSearch(search.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
        onItems: async (items) => {
          await storeCompanies(search, items)
          await updateSearch(search.id, { found_count: await count('company_search_companies', { search_id: search.id }) })
        },
        maxItems: search.company_count,
      }
    )
    if (last && last.status !== 'SUCCEEDED') {
      console.error(`[company-search] ${search.id} companies run ended ${last.status}: ${last.statusMessage}`)
      message = 'Stopped early: fewer companies than requested.'
    }
  } catch (err) {
    console.error(`[company-search] ${search.id} companies stage failed:`, err)
    message = providerMessage(err)
  }

  const found = await count('company_search_companies', { search_id: search.id }).catch(() => 0)
  await updateSearch(search.id, {
    stage: found > 0 ? 'select' : 'companies',
    status: found > 0 ? 'idle' : 'failed',
    found_count: found,
    provider_run_id: null,
    key_fingerprint: null,
    error: found > 0 ? message : message || 'No companies matched. Try other keywords, a bigger location or more sizes.',
    finished_at: found > 0 ? null : new Date().toISOString(),
  })
}

export async function createSearch(userId, body = {}) {
  if (!isConfigured('companies') || !isConfigured('people')) throw new CompanySearchError(UNAVAILABLE_MESSAGE, 503)

  const keywords = cleanTerms(body.keywords, { label: 'keyword', max: MAX_KEYWORDS, required: true })
  const locations = cleanTerms(body.locations, { label: 'location', max: MAX_LOCATIONS })
  const sizes = [...new Set((Array.isArray(body.sizes) ? body.sizes : []).map(String))].filter((s) => SIZE_VALUES.includes(s))
  const industryIds = [...new Set((Array.isArray(body.industryIds) ? body.industryIds : []).map(String))]
  if (industryIds.some((id) => !INDUSTRY_IDS.has(id))) throw new CompanySearchError('Pick industries from the list.')
  if (industryIds.length > MAX_INDUSTRIES) throw new CompanySearchError(`Use at most ${MAX_INDUSTRIES} industries.`)
  const companyCount = Number(body.companyCount)
  if (!Number.isInteger(companyCount) || companyCount < 1 || companyCount > env.companySearch.maxCompanies) {
    throw new CompanySearchError(`Companies must be a whole number between 1 and ${env.companySearch.maxCompanies}.`)
  }

  const { data, error } = await supabase
    .from('company_searches')
    .insert({
      user_id: userId,
      keywords,
      locations,
      sizes,
      industry_ids: industryIds,
      company_count: companyCount,
      stage: 'companies',
      status: 'running',
    })
    .select('*')
    .single()
  if (error) {
    if (error.code === '23505') throw new CompanySearchError('A company search is already running. Wait for it to finish first.', 409)
    throw error
  }

  executeCompanies(data) // background
  return visible(data)
}

/* ── Step 3: people at the chosen companies ──────────────────── */

/* Which chosen company a profile works at: LinkedIn id / slug of a current
   job first, then the company name. Returns a company id or null. */
export function matchCompany(item, companies) {
  if (companies.length === 1) return companies[0].id
  const byKey = new Map()
  const byName = new Map()
  for (const c of companies) {
    if (c.linkedin_slug) byKey.set(c.linkedin_slug.toLowerCase(), c.id)
    if (c.linkedin_id) byKey.set(String(c.linkedin_id), c.id)
    const n = normalizeName(c.name)
    if (n) byName.set(n, c.id)
  }

  const current = Array.isArray(item.currentPosition) ? item.currentPosition : []
  const ongoing = (Array.isArray(item.experience) ? item.experience : [])
    .filter((e) => !e.endDate || !e.endDate.year || /present/i.test(e.endDate.text || ''))
  const positions = [...current, ...ongoing]

  for (const pos of positions) {
    for (const key of [linkedinSlug(pos.companyLinkedinUrl), text(pos.companyId), text(pos.companyUniversalName)?.toLowerCase()]) {
      if (key && byKey.has(key)) return byKey.get(key)
    }
  }
  for (const pos of positions) {
    const n = normalizeName(pos.companyName)
    if (n && byName.has(n)) return byName.get(n)
  }
  for (const pos of positions) {
    const n = normalizeName(pos.companyName)
    if (!n || n.length < 4) continue
    for (const [cn, id] of byName) if (cn.length >= 4 && (cn.includes(n) || n.includes(cn))) return id
  }
  return null
}

export function peopleInput(search, companies, { startPage = 1, maxItems }) {
  const input = {
    profileScraperMode: 'Full + email search',
    currentCompanies: companies.map((c) => c.linkedin_url),
    maxItems,
    startPage,
    takePages: Math.min(100, Math.ceil(maxItems / PEOPLE_PAGE_SIZE)),
  }
  if (search.job_titles?.length) input.currentJobTitles = search.job_titles
  if (search.hr_only) input.functionIds = [HR_FUNCTION_ID]
  return input
}

async function storePeople(search, companies, items) {
  const bySource = new Map()
  for (const item of items) {
    const row = mapProfile(item)
    if (row) bySource.set(row.source_id, { ...row, company_id: matchCompany(item, companies) })
  }
  const rows = [...bySource.values()]
  if (!rows.length) return 0

  const shape = (r) => ({ ...r, search_id: search.id, user_id: search.user_id })
  // Never let a re-find without an email wipe one found earlier.
  const withEmail = rows.filter((r) => r.email).map(shape)
  const without = rows.filter((r) => !r.email).map(({ email, email_status, ...r }) => shape(r))
  for (const group of [withEmail, without]) {
    for (let i = 0; i < group.length; i += UPSERT_CHUNK) {
      const { error } = await supabase
        .from('company_search_people')
        .upsert(group.slice(i, i + UPSERT_CHUNK), { onConflict: 'search_id,source_id' })
      if (error) throw error
    }
  }
  return rows.length
}

async function refreshCompanyCounts(companies) {
  for (const c of companies) {
    const [people, emails] = await Promise.all([
      count('company_search_people', { company_id: c.id }),
      count('company_search_people', { company_id: c.id }, { withEmail: true }),
    ])
    const { error } = await supabase
      .from('company_search_companies')
      .update({ people_count: people, email_count: emails, people_status: 'done' })
      .eq('id', c.id)
    if (error) throw error
  }
}

async function refreshSearchCounts(search) {
  const [people, emails] = await Promise.all([
    count('company_search_people', { search_id: search.id }),
    count('company_search_people', { search_id: search.id }, { withEmail: true }),
  ])
  await updateSearch(search.id, { people_count: people, email_count: emails })
}

/* Run every queued batch in order; resumes the current batch's run after a
   restart. Never throws — every outcome ends on the rows. */
async function executePeople(search) {
  let note = null
  let lastPage = search.last_page || 0
  let resume = search.provider_run_id && search.key_fingerprint
    ? { fingerprint: search.key_fingerprint, runId: search.provider_run_id }
    : null

  for (let batch = search.batch_done; batch < search.batch_total; batch++) {
    const { data: companies, error } = await supabase
      .from('company_search_companies')
      .select('id, name, linkedin_url, linkedin_slug, linkedin_id')
      .eq('search_id', search.id)
      .eq('batch_index', batch)
    if (error) {
      console.error(`[company-search] ${search.id} could not load batch ${batch}:`, error)
      note = 'Some companies could not be searched.'
      continue
    }
    if (!companies?.length) continue

    await supabase.from('company_search_companies').update({ people_status: 'searching' }).in('id', companies.map((c) => c.id))
    const target = companies.length * search.per_company
    let stored = 0

    try {
      const last = await runToCompletion(
        env.companySearch.peopleActorId,
        async () => {
          const missing = target - stored
          return missing > 0 ? peopleInput(search, companies, { startPage: lastPage + 1, maxItems: missing }) : null
        },
        {
          pool: 'people',
          resume,
          onStart: (r) => updateSearch(search.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
          onItems: async (items) => {
            stored += await storePeople(search, companies, items)
            lastPage = Math.max(lastPage, ...items.map(pageOf))
            await updateSearch(search.id, { last_page: lastPage })
            await refreshSearchCounts(search)
          },
          maxItems: target,
        }
      )
      if (last && last.status !== 'SUCCEEDED') {
        console.error(`[company-search] ${search.id} batch ${batch} ended ${last.status}: ${last.statusMessage}`)
        note = 'Some companies could not be fully searched.'
      }
    } catch (err) {
      console.error(`[company-search] ${search.id} batch ${batch} failed:`, err)
      if (err instanceof PoolExhaustedError || (err instanceof ApifyError && err.status === 400)) {
        // No later batch would fare better: count what this batch found and
        // put the companies not yet searched back to "not searched".
        await refreshCompanyCounts(companies).catch(() => {})
        await supabase
          .from('company_search_companies')
          .update({ people_status: 'idle', batch_index: null })
          .eq('search_id', search.id)
          .gt('batch_index', batch)
        await refreshSearchCounts(search).catch(() => {})
        await updateSearch(search.id, {
          stage: 'done',
          status: 'idle',
          batch_total: batch + 1,
          batch_done: batch + 1,
          last_page: 0,
          provider_run_id: null,
          key_fingerprint: null,
          error: providerMessage(err),
          finished_at: new Date().toISOString(),
        })
        return
      }
      note = 'Some companies could not be searched.'
    }

    await refreshCompanyCounts(companies).catch((err) => console.error('[company-search] company counts:', err))
    lastPage = 0
    resume = null
    await updateSearch(search.id, { batch_done: batch + 1, last_page: 0, provider_run_id: null, key_fingerprint: null })
  }

  await refreshSearchCounts(search).catch(() => {})
  await updateSearch(search.id, { stage: 'done', status: 'idle', error: note, finished_at: new Date().toISOString() })
}

/* body: { companyIds?: uuid[], all?: true, jobTitles?, hrOnly?, perCompany } */
export async function startPeople(userId, searchId, body = {}) {
  if (!isConfigured('people')) throw new CompanySearchError(UNAVAILABLE_MESSAGE, 503)
  const search = await loadSearch(userId, searchId)
  if (search.status === 'running') throw new CompanySearchError('This search is still running.', 409)
  if (!['select', 'done'].includes(search.stage)) throw new CompanySearchError('Find companies first.', 409)

  const jobTitles = cleanTerms(body.jobTitles, { label: 'job title', max: MAX_TITLES })
  const hrOnly = body.hrOnly !== false
  if (!jobTitles.length && !hrOnly) throw new CompanySearchError('Add a job title or keep "HR department only" on.')
  const perCompany = Number(body.perCompany)
  if (!Number.isInteger(perCompany) || perCompany < 1 || perCompany > env.companySearch.maxPerCompany) {
    throw new CompanySearchError(`People per company must be between 1 and ${env.companySearch.maxPerCompany}.`)
  }

  let q = supabase
    .from('company_search_companies')
    .select('id')
    .eq('search_id', search.id)
    .eq('people_status', 'idle')
    .not('linkedin_url', 'is', null)
    .order('created_at', { ascending: true })
  if (body.all !== true) {
    const ids = [...new Set((Array.isArray(body.companyIds) ? body.companyIds : []).map(String))].slice(0, 1000)
    if (!ids.length) throw new CompanySearchError('Select at least one company.')
    q = q.in('id', ids)
  }
  const { data: chosen, error } = await q
  if (error) throw error
  if (!chosen?.length) throw new CompanySearchError('None of the selected companies can be searched (already searched).')

  // Claim the search before queuing so two clicks can't both start it.
  const batches = Math.ceil(chosen.length / COMPANIES_PER_BATCH)
  const { data: claimed, error: claimErr } = await supabase
    .from('company_searches')
    .update({
      stage: 'people',
      status: 'running',
      job_titles: jobTitles,
      hr_only: hrOnly,
      per_company: perCompany,
      batch_total: search.batch_done + batches,
      last_page: 0,
      provider_run_id: null,
      key_fingerprint: null,
      error: null,
      finished_at: null,
    })
    .eq('id', search.id)
    .eq('status', search.status)
    .select('*')
    .maybeSingle()
  if (claimErr) {
    if (claimErr.code === '23505') throw new CompanySearchError('Another company search is already running. Wait for it to finish first.', 409)
    throw claimErr
  }
  if (!claimed) throw new CompanySearchError('This search is already running.', 409)

  for (let b = 0; b < batches; b++) {
    const ids = chosen.slice(b * COMPANIES_PER_BATCH, (b + 1) * COMPANIES_PER_BATCH).map((c) => c.id)
    const { error: qErr } = await supabase
      .from('company_search_companies')
      .update({ people_status: 'queued', batch_index: search.batch_done + b })
      .in('id', ids)
    if (qErr) {
      await updateSearch(search.id, { status: 'idle', stage: search.stage, batch_total: search.batch_total })
      throw qErr
    }
  }

  executePeople(claimed) // background
  return visible(claimed)
}

/* ── Restart recovery ────────────────────────────────────────── */

export async function resumeRunningSearches() {
  const { data, error } = await supabase.from('company_searches').select('*').eq('status', 'running')
  if (error) {
    console.error('[company-search] could not load running searches:', error)
    return
  }
  for (const s of data || []) {
    if (s.stage === 'companies') {
      if (s.provider_run_id && s.key_fingerprint) {
        console.log(`[company-search] resuming ${s.id} (companies)`)
        executeCompanies(s)
      } else {
        await updateSearch(s.id, {
          status: s.found_count > 0 ? 'idle' : 'failed',
          stage: s.found_count > 0 ? 'select' : 'companies',
          error: s.found_count > 0 ? null : 'The search was interrupted. Please run it again.',
        })
      }
    } else if (s.stage === 'people') {
      console.log(`[company-search] resuming ${s.id} (people, batch ${s.batch_done + 1}/${s.batch_total})`)
      executePeople(s)
    }
  }
}

/* ── Reads ───────────────────────────────────────────────────── */

function visible(row) {
  const { key_fingerprint, provider_run_id, last_page, user_id, updated_at, ...rest } = row
  return rest
}

async function loadSearch(userId, id) {
  const { data, error } = await supabase
    .from('company_searches')
    .select('*')
    .eq('user_id', userId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new CompanySearchError('Search not found.', 404)
  return data
}

export function options() {
  return {
    sizes: COMPANY_SIZES,
    industries: INDUSTRIES,
    suggestedTitles: SUGGESTED_TITLES,
    maxCompanies: env.companySearch.maxCompanies,
    maxPerCompany: env.companySearch.maxPerCompany,
    companiesPerBatch: COMPANIES_PER_BATCH,
    available: isConfigured('companies') && isConfigured('people'),
  }
}

export async function listSearches(userId, { limit = 20 } = {}) {
  const { data, error } = await supabase
    .from('company_searches')
    .select(SEARCH_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

export async function getSearch(userId, id) {
  return visible(await loadSearch(userId, id))
}

function escapeTerm(raw) {
  return String(raw || '').replace(/[,()]/g, ' ').replace(/[%_]/g, '\\$&').trim()
}

const COMPANY_COLUMNS =
  'id, name, tagline, website, logo_url, linkedin_url, employee_count, size_range, industry, hq_city, hq_country, ' +
  'founded_year, follower_count, matched_keyword, people_status, people_count, email_count, created_at'

/* status: '' (all) | 'searchable' | 'searched' */
export async function listCompanies(userId, searchId, { page = 1, pageSize = 50, search = '', status = '' } = {}) {
  await loadSearch(userId, searchId)
  let q = supabase
    .from('company_search_companies')
    .select(COMPANY_COLUMNS, { count: 'exact' })
    .eq('search_id', searchId)
  if (status === 'searchable') q = q.eq('people_status', 'idle').not('linkedin_url', 'is', null)
  else if (status === 'searched') q = q.neq('people_status', 'idle')
  const term = escapeTerm(search)
  if (term) q = q.or(['name', 'tagline', 'industry', 'hq_city', 'hq_country'].map((c) => `${c}.ilike.%${term}%`).join(','))

  const from = (page - 1) * pageSize
  const { data, error, count: total } = await q
    .order('email_count', { ascending: false })
    .order('created_at', { ascending: true })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { companies: data || [], total: total || 0, page, pageSize }
}

const PERSON_COLUMNS =
  'id, company_id, full_name, first_name, headline, job_title, company_name, linkedin_url, photo_url, location, ' +
  'hiring, email, email_status, created_at'

function filteredPeople(q, { search = '', companyId = null, emailFilter = 'any' } = {}) {
  if (companyId) q = q.eq('company_id', companyId)
  if (emailFilter === 'valid') q = q.eq('email_status', 'valid')
  else if (emailFilter !== 'all') q = q.not('email', 'is', null)
  const term = escapeTerm(search)
  if (term) q = q.or(['full_name', 'email', 'job_title', 'company_name'].map((c) => `${c}.ilike.%${term}%`).join(','))
  return q
}

export async function listPeople(userId, searchId, { page = 1, pageSize = 25, ...filters } = {}) {
  await loadSearch(userId, searchId)
  const from = (page - 1) * pageSize
  const { data, error, count: total } = await filteredPeople(
    supabase.from('company_search_people').select(PERSON_COLUMNS, { count: 'exact' }).eq('search_id', searchId),
    filters
  )
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { people: data || [], total: total || 0, page, pageSize }
}

/* People with an email → a ready recipient list. Tokens: {{first_name}},
   {{company_name}}, {{job_title}}, {{website}} (the company's site). */
export async function saveToList(userId, searchId, { name, ...filters } = {}) {
  await loadSearch(userId, searchId)
  const listName = String(name || '').trim().slice(0, 120)
  if (!listName) throw new CompanySearchError('Give the list a name.')
  const emailFilter = filters.emailFilter === 'valid' ? 'valid' : 'any'

  const rows = []
  const page = 1000
  while (rows.length < LIST_EXPORT_LIMIT) {
    const { data, error } = await filteredPeople(
      supabase
        .from('company_search_people')
        .select('email, full_name, first_name, job_title, company_name, linkedin_url, company:company_search_companies(name, website)')
        .eq('search_id', searchId),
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
      website: r.company?.website || null,
      row_number: recipients.length + 1,
      is_valid: true,
      errors: [],
      warnings: [],
      extra: {
        first_name: r.first_name || '',
        company_name: r.company?.name || r.company_name || '',
        job_title: r.job_title || '',
        linkedin_url: r.linkedin_url || '',
      },
    })
  }
  if (!recipients.length) throw new CompanySearchError('No one matching these filters has an email.', 422)

  const listId = await createDraftFromData({
    userId,
    recipients,
    headers: ['email', 'name', 'website', 'first_name', 'company_name', 'job_title', 'linkedin_url'],
    columnMap: { email: 0, name: 1, website: 2 },
    listName,
  })
  await confirmList(userId, listId)
  return { listId, count: recipients.length }
}
