import { readFileSync } from 'node:fs'
import { supabase } from '../lib/supabase.js'
import { env } from '../config/env.js'
import { ApifyError, PoolExhaustedError, isConfigured, runToCompletion } from '../lib/apify.js'
import { cleanEmail } from '../lib/emails.js'
import { createDraftFromData, confirmList } from './lists.js'

/* Agency finder: web / app / AI / software development agencies in a chosen
   location → their founders, executives and HR people, each with an email.

   The provider is a B2B contact database. One search = one pass per selected
   role group, because the provider ANDs seniority with job function (asking
   for "C-suite OR HR" in a single pass returns only C-suite HR people). Passes
   run one after another on the shared key pool; a key running dry mid-pass
   hands over to the next one (runToCompletion). The UI polls the search row.

   Only contacts with an email are kept — outreach is the whole point. The user
   never sees provider names or provider errors. */

export class AgencyFinderError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'AgencyFinderError'
    this.status = status
  }
}

/* ── Search vocabulary ───────────────────────────────────────── */

/* What the agency sells → company keywords sent to the provider. Keywords are
   OR'd with each other and AND'd with the industries below, so "AI" alone
   can't pull in every company that merely mentions AI. */
export const SERVICES = {
  web: {
    label: 'Web development',
    keywords: ['web development', 'website development', 'web design', 'web application development', 'wordpress development', 'shopify development'],
    industries: ['design', 'graphic design'],
  },
  app: {
    label: 'Mobile app development',
    keywords: ['mobile app development', 'app development', 'ios development', 'android development', 'flutter', 'react native'],
    industries: [],
  },
  ai: {
    label: 'AI & machine learning',
    keywords: ['artificial intelligence', 'machine learning', 'ai development', 'generative ai', 'ai solutions', 'chatbot development'],
    industries: [],
  },
  software: {
    label: 'Custom software',
    keywords: ['software development', 'custom software development', 'software engineering', 'saas development', 'it outsourcing', 'software house'],
    industries: [],
  },
}

// Industries every agency search is limited to.
const BASE_INDUSTRIES = [
  'information technology & services',
  'computer software',
  'internet',
  'program development',
  'outsourcing/offshoring',
]

/* Who to reach → provider filters. Each group is its own pass. */
export const ROLES = {
  leadership: {
    label: 'Founders & C-suite',
    filter: { seniority_level: ['founder', 'owner', 'c_suite', 'partner'] },
  },
  management: {
    label: 'Directors, VPs & heads',
    filter: { seniority_level: ['director', 'vp', 'head'] },
  },
  hr: {
    label: 'HR & recruiting',
    filter: { functional_level: ['human_resources'] },
  },
}

export const SIZES = ['1-10', '11-20', '21-50', '51-100', '101-200', '201-500', '501-1000', '1001-2000', '2001-5000', '5001-10000', '10001-20000', '20001-50000', '50000+']

/* The provider only accepts its own location vocabulary: countries, states /
   regions ("punjab, pakistan", "california, us") and a few blocs. */
export const LOCATIONS = JSON.parse(readFileSync(new URL('../data/leadLocations.json', import.meta.url), 'utf8'))
const LOCATION_SET = new Set(LOCATIONS)

const MAX_KEYWORDS = 10
const MAX_LOCATIONS = 20
const MAX_CITIES = 20
const MAX_TERM_LENGTH = 80
const UPSERT_CHUNK = 500
const LOOKUP_CHUNK = 200
const LIST_EXPORT_LIMIT = 10_000

const SEARCH_COLUMNS =
  'id, services, keywords, locations, cities, roles, sizes, verified_only, requested_count, status, role_index, ' +
  'result_count, new_count, company_count, error, created_at, finished_at'

const UNAVAILABLE_MESSAGE = 'Agency search is temporarily unavailable. Please try again later.'

/* ── Validation ──────────────────────────────────────────────── */

function cleanTerms(value, { label, max, required = false, lower = false }) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    let term = String(raw ?? '').trim().replace(/\s+/g, ' ')
    if (lower) term = term.toLowerCase()
    if (!term) continue
    if (term.length > MAX_TERM_LENGTH) throw new AgencyFinderError(`"${term.slice(0, 30)}…" is too long.`)
    if (seen.has(term.toLowerCase())) continue
    seen.add(term.toLowerCase())
    out.push(term)
  }
  if (required && out.length === 0) throw new AgencyFinderError(`Add at least one ${label}.`)
  if (out.length > max) throw new AgencyFinderError(`Use at most ${max} ${label}s per search.`)
  return out
}

function pick(value, allowed, { label, required = true }) {
  const list = Array.isArray(value) ? value : []
  const out = [...new Set(list.map(String))].filter((v) => allowed.includes(v))
  if (required && out.length === 0) throw new AgencyFinderError(`Choose at least one ${label}.`)
  return out
}

/* ── Mapping provider items ──────────────────────────────────── */

function text(value) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

function int(value) {
  const n = Number(value)
  return value == null || value === '' || !Number.isFinite(n) ? null : Math.round(n)
}

function url(value) {
  const s = text(value)
  if (!s) return null
  const withScheme = /^https?:\/\//i.test(s) ? s : `https://${s}`
  return withScheme.replace(/^http:\/\//i, 'https://').replace(/\/+$/, '')
}

function list(value) {
  if (Array.isArray(value)) {
    const out = value.map(text).filter(Boolean)
    return out.length ? out.slice(0, 50) : null
  }
  const s = text(value)
  if (!s) return null
  const out = s.split(',').map((x) => x.trim()).filter(Boolean)
  return out.length ? out.slice(0, 50) : null
}

/* A provider row → an agency_leads row, or null when it has no usable email. */
export function mapItem(item, roleGroup) {
  const work = cleanEmail(item.email).email
  const personal = work ? null : cleanEmail(item.personal_email).email
  const email = work || personal
  if (!email) return null

  const linkedin = url(item.linkedin || item.linkedin_url)
  const first = text(item.first_name)
  const last = text(item.last_name)
  return {
    source_id: linkedin ? `li:${linkedin.toLowerCase()}` : `m:${email}`,
    role_group: roleGroup,
    first_name: first,
    last_name: last,
    full_name: text(item.full_name) || [first, last].filter(Boolean).join(' ') || null,
    job_title: text(item.job_title) || text(item.headline),
    seniority: text(item.seniority_level),
    department: text(item.functional_level),
    email,
    email_kind: work ? 'work' : 'personal',
    phone: text(item.mobile_number),
    linkedin_url: linkedin,
    city: text(item.city),
    state: text(item.state),
    country: text(item.country),
    company_name: text(item.company_name),
    company_domain: text(item.company_domain),
    company_website: url(item.company_website || item.company_domain),
    company_linkedin_url: url(item.company_linkedin),
    company_size: text(item.company_size),
    company_industry: text(item.industry),
    company_description: text(item.company_description)?.slice(0, 2000) || null,
    company_phone: text(item.company_phone),
    company_city: text(item.company_city),
    company_country: text(item.company_country),
    company_founded_year: int(item.company_founded_year),
    company_keywords: list(item.keywords),
  }
}

/* ── Storing ─────────────────────────────────────────────────── */

/* Upsert this pass's items. Returns how many are new to this user. */
async function storeLeads(userId, searchId, roleGroup, items) {
  const bySource = new Map()
  for (const item of items) {
    const row = mapItem(item, roleGroup)
    if (row) bySource.set(row.source_id, row)
  }
  const rows = [...bySource.values()]
  if (!rows.length) return 0

  const ids = rows.map((r) => r.source_id)
  const existing = new Set()
  for (let i = 0; i < ids.length; i += LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('agency_leads')
      .select('source_id')
      .eq('user_id', userId)
      .in('source_id', ids.slice(i, i + LOOKUP_CHUNK))
    if (error) throw error
    for (const r of data || []) existing.add(r.source_id)
  }

  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const chunk = rows.slice(i, i + UPSERT_CHUNK).map((r) => ({ ...r, user_id: userId, search_id: searchId }))
    const { error } = await supabase.from('agency_leads').upsert(chunk, { onConflict: 'user_id,source_id' })
    if (error) throw error
  }
  return rows.filter((r) => !existing.has(r.source_id)).length
}

async function countSearch(searchId, roleGroup = null) {
  let q = supabase.from('agency_leads').select('id', { count: 'exact', head: true }).eq('search_id', searchId)
  if (roleGroup) q = q.eq('role_group', roleGroup)
  const { count, error } = await q
  if (error) throw error
  return count || 0
}

/* Distinct companies on a search (by domain, else name). */
async function countCompanies(searchId) {
  const seen = new Set()
  const page = 1000
  for (let from = 0; ; from += page) {
    const { data, error } = await supabase
      .from('agency_leads')
      .select('company_domain, company_name')
      .eq('search_id', searchId)
      .range(from, from + page - 1)
    if (error) throw error
    for (const r of data || []) {
      const key = (r.company_domain || r.company_name || '').toLowerCase()
      if (key) seen.add(key)
    }
    if (!data || data.length < page) break
  }
  return seen.size
}

/* ── Running a search ────────────────────────────────────────── */

async function updateSearch(id, patch) {
  const { error } = await supabase.from('agency_lead_searches').update(patch).eq('id', id)
  if (error) console.error('[agency-finder] failed to update search', id, error)
}

/* Contacts each pass should find. The total is split evenly across passes. */
function perPass(search) {
  return Math.max(1, Math.ceil(search.requested_count / search.roles.length))
}

export function buildInput(search, roleGroup, fetchCount) {
  const keywords = new Set(search.keywords.map((k) => k.toLowerCase()))
  const industries = new Set(BASE_INDUSTRIES)
  for (const s of search.services) {
    for (const k of SERVICES[s]?.keywords || []) keywords.add(k)
    for (const i of SERVICES[s]?.industries || []) industries.add(i)
  }
  const input = {
    fetch_count: fetchCount,
    file_name: 'Agency prospects',
    company_industry: [...industries],
    company_keywords: [...keywords],
    contact_location: search.locations,
    email_status: search.verified_only ? ['validated'] : ['validated', 'unknown'],
    ...ROLES[roleGroup].filter,
  }
  if (search.cities?.length) input.contact_city = search.cities
  if (search.sizes?.length) input.size = search.sizes
  return input
}

function resumeOf(search, index) {
  return search.role_index === index && search.provider_run_id && search.key_fingerprint
    ? { fingerprint: search.key_fingerprint, runId: search.provider_run_id }
    : null
}

/* Drive a search through each role pass. Safe to call for one already in
   flight (after a restart): it resumes the current pass's run instead of
   starting another. Never throws — every outcome ends on the row. */
async function execute(search) {
  const target = perPass(search)
  let newCount = search.new_count || 0
  let note = null

  for (let index = search.role_index; index < search.roles.length; index++) {
    const roleGroup = search.roles[index]
    if (index !== search.role_index) {
      await updateSearch(search.id, { role_index: index, provider_run_id: null, key_fingerprint: null })
    }
    try {
      const last = await runToCompletion(
        env.agencyFinder.actorId,
        // On a key handover, ask only for what this pass still lacks.
        async () => {
          const missing = target - (await countSearch(search.id, roleGroup))
          return missing > 0 ? buildInput(search, roleGroup, missing) : null
        },
        {
          resume: resumeOf(search, index),
          onStart: (r) => updateSearch(search.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
          onItems: async (items) => {
            newCount += await storeLeads(search.user_id, search.id, roleGroup, items)
            await updateSearch(search.id, { result_count: await countSearch(search.id), new_count: newCount })
          },
          maxItems: target,
        }
      )
      if (last && last.status !== 'SUCCEEDED') {
        console.error(`[agency-finder] search ${search.id} pass ${roleGroup} ended ${last.status}: ${last.statusMessage}`)
        note = 'Some contacts could not be fetched.'
      }
    } catch (err) {
      console.error(`[agency-finder] search ${search.id} pass ${roleGroup} failed:`, err)
      if (err instanceof PoolExhaustedError) {
        // No key will work for the remaining passes either.
        await finish(search, UNAVAILABLE_MESSAGE)
        return
      }
      if (err instanceof ApifyError && err.status === 400) {
        // Same filters every pass — the next one would be rejected too.
        await finish(search, 'These search settings were not accepted. Try a different location or fewer filters.')
        return
      }
      note = 'Some contacts could not be fetched.'
    }
  }

  await finish(search, note)
}

async function finish(search, note) {
  const [resultCount, companyCount] = await Promise.all([
    countSearch(search.id).catch(() => null),
    countCompanies(search.id).catch(() => null),
  ])
  const found = resultCount || 0
  const patch = {
    status: found > 0 || !note ? 'succeeded' : 'failed',
    finished_at: new Date().toISOString(),
    provider_run_id: null,
    key_fingerprint: null,
    error: found > 0
      ? note
      : note || 'No contacts matched. Try a broader location, more company sizes or more roles.',
  }
  if (resultCount != null) patch.result_count = resultCount
  if (companyCount != null) patch.company_count = companyCount
  await updateSearch(search.id, patch)
}

/* Which agencies: services, keywords, location, cities, size. Shared with the
   agency → HR pipeline, which finds agencies with the same filters. */
export function parseAgencyFilters(body = {}) {
  const services = pick(body.services, Object.keys(SERVICES), { label: 'service' })
  const sizes = pick(body.sizes, SIZES, { label: 'company size', required: false })
  const keywords = cleanTerms(body.keywords, { label: 'keyword', max: MAX_KEYWORDS, lower: true })
  const locations = cleanTerms(body.locations, { label: 'location', max: MAX_LOCATIONS, required: true, lower: true })
  const unknown = locations.find((l) => !LOCATION_SET.has(l))
  if (unknown) throw new AgencyFinderError(`"${unknown}" is not a supported location. Pick one from the suggestions.`)
  const cities = cleanTerms(body.cities, { label: 'city', max: MAX_CITIES, lower: true })
  return { services, sizes, keywords, locations, cities }
}

export async function createSearch(userId, body = {}) {
  if (!isConfigured()) throw new AgencyFinderError(UNAVAILABLE_MESSAGE, 503)

  const { services, sizes, keywords, locations, cities } = parseAgencyFilters(body)
  const roles = pick(body.roles, Object.keys(ROLES), { label: 'role' })

  const count = Number(body.count)
  if (!Number.isInteger(count) || count < roles.length || count > env.agencyFinder.maxPerSearch) {
    throw new AgencyFinderError(`Contacts must be a whole number between ${roles.length} and ${env.agencyFinder.maxPerSearch}.`)
  }

  const { data, error } = await supabase
    .from('agency_lead_searches')
    .insert({
      user_id: userId,
      services,
      keywords,
      locations,
      cities,
      roles,
      sizes,
      verified_only: body.verifiedOnly !== false,
      requested_count: count,
      status: 'running',
      role_index: 0,
    })
    .select('*')
    .single()
  if (error) {
    if (error.code === '23505') {
      throw new AgencyFinderError('An agency search is already running. Wait for it to finish before starting another.', 409)
    }
    throw error
  }

  execute(data) // background; outcome lands on the row
  const { key_fingerprint, provider_run_id, user_id, ...visible } = data
  return visible
}

/* Pick up searches this process was running when it last stopped. */
export async function resumeRunningSearches() {
  const { data, error } = await supabase.from('agency_lead_searches').select('*').eq('status', 'running')
  if (error) {
    console.error('[agency-finder] could not load running searches:', error)
    return
  }
  for (const search of data || []) {
    // First pass never got a run started: nothing to resume, nothing spent.
    if (search.role_index === 0 && !search.provider_run_id && !search.result_count) {
      await updateSearch(search.id, {
        status: 'failed',
        error: 'The search was interrupted. Please run it again.',
        finished_at: new Date().toISOString(),
      })
    } else {
      console.log(`[agency-finder] resuming search ${search.id} (pass ${search.role_index + 1}/${search.roles.length})`)
      execute(search)
    }
  }
}

/* ── Reads ───────────────────────────────────────────────────── */

export function options() {
  return {
    services: Object.entries(SERVICES).map(([value, s]) => ({ value, label: s.label })),
    roles: Object.entries(ROLES).map(([value, r]) => ({ value, label: r.label })),
    sizes: SIZES,
    locations: LOCATIONS,
    maxPerSearch: env.agencyFinder.maxPerSearch,
  }
}

export async function listSearches(userId, { limit = 20 } = {}) {
  const { data, error } = await supabase
    .from('agency_lead_searches')
    .select(SEARCH_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

export async function getSearch(userId, id) {
  const { data, error } = await supabase
    .from('agency_lead_searches')
    .select(SEARCH_COLUMNS)
    .eq('user_id', userId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new AgencyFinderError('Search not found.', 404)
  return data
}

const LEAD_COLUMNS =
  'id, search_id, role_group, full_name, first_name, job_title, seniority, department, email, email_kind, ' +
  'linkedin_url, city, state, country, company_name, company_domain, company_website, company_linkedin_url, ' +
  'company_size, company_industry, created_at'

function filtered(query, { search = '', searchId = null, role = null } = {}) {
  if (searchId) query = query.eq('search_id', searchId)
  if (role && ROLES[role]) query = query.eq('role_group', role)
  const term = String(search).replace(/[,()]/g, ' ').replace(/[%_]/g, '\\$&').trim()
  if (term) {
    query = query.or(
      ['full_name', 'email', 'job_title', 'company_name', 'company_domain', 'city', 'country']
        .map((c) => `${c}.ilike.%${term}%`)
        .join(',')
    )
  }
  return query
}

export async function listLeads(userId, { page = 1, pageSize = 25, ...filters } = {}) {
  const from = (page - 1) * pageSize
  const { data, error, count } = await filtered(
    supabase.from('agency_leads').select(LEAD_COLUMNS, { count: 'exact' }).eq('user_id', userId),
    filters
  )
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { leads: data || [], total: count || 0, page, pageSize }
}

/* Turn the contacts matching the current filters into a ready recipient list
   the campaign flow can send to. Extra fields become template tokens:
   {{first_name}}, {{company_name}}, {{job_title}}, {{city}}, {{country}}. */
export async function saveToList(userId, { name, ...filters } = {}) {
  const listName = String(name || '').trim().slice(0, 120)
  if (!listName) throw new AgencyFinderError('Give the list a name.')

  const rows = []
  const page = 1000
  while (rows.length < LIST_EXPORT_LIMIT) {
    const { data, error } = await filtered(
      supabase
        .from('agency_leads')
        .select('email, full_name, first_name, job_title, company_name, company_website, city, country, linkedin_url')
        .eq('user_id', userId),
      filters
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
      website: r.company_website,
      row_number: recipients.length + 1,
      is_valid: true,
      errors: [],
      warnings: [],
      extra: {
        first_name: r.first_name || '',
        company_name: r.company_name || '',
        job_title: r.job_title || '',
        city: r.city || '',
        country: r.country || '',
        linkedin_url: r.linkedin_url || '',
      },
    })
  }
  if (!recipients.length) throw new AgencyFinderError('No contacts match these filters.', 422)

  const headers = ['email', 'name', 'website', 'first_name', 'company_name', 'job_title', 'city', 'country', 'linkedin_url']
  const listId = await createDraftFromData({
    userId,
    recipients,
    headers,
    columnMap: { email: 0, name: 1, website: 2 },
    listName,
  })
  await confirmList(userId, listId)
  return { listId, count: recipients.length }
}
