import { supabase } from '../lib/supabase.js'
import { env } from '../config/env.js'
import { ApifyError, PoolExhaustedError, isConfigured, runToCompletion } from '../lib/apify.js'
import { createDraftFromData, confirmList } from './lists.js'
import {
  AgencyFinderError,
  SERVICES,
  SIZES,
  LOCATIONS,
  parseAgencyFilters,
  buildInput as buildAgencyInput,
} from './agencyFinder.js'
import {
  HR_FUNCTION_ID,
  SUGGESTED_TITLES,
  mapItem as mapProfile,
  pageOf,
} from './recruiters.js'

/* Agency → HR pipeline: find agencies, pick the ones you want, then find the
   HR people / recruiters who work at exactly those companies.

     companies  B2B database search with the agency filters (services,
                location, size). We only want the companies here, so we ask
                for founders — nearly every agency has one or two — and keep
                each distinct company that has a LinkedIn page.
     select     waiting on the user to tick agencies.
     people     live LinkedIn people search with currentCompanies = the
                ticked agencies (20 per run, the provider's limit), HR
                function and/or job titles, plus an email search per profile.

   Both stages run in the background of this process on the shared key pool;
   the row holds the in-flight run so a restart resumes it. The user never
   sees provider names or provider errors. */

export class PipelineError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'PipelineError'
    this.status = status
  }
}

// The provider accepts at most this many companies per people search.
const COMPANIES_PER_BATCH = 20
// Founder rows fetched per agency wanted. Most agencies list 1–3.
const ROWS_PER_AGENCY = 3
const MAX_FETCH = 5000
const MAX_TITLES = 10
const MAX_TITLE_LENGTH = 100
const PAGE_SIZE = 25
const UPSERT_CHUNK = 500
const LIST_EXPORT_LIMIT = 10_000

const PIPELINE_COLUMNS =
  'id, services, keywords, locations, cities, sizes, agency_count, job_titles, hr_only, per_company, stage, status, ' +
  'batch_total, batch_done, company_count, people_count, email_count, error, created_at, finished_at'

const UNAVAILABLE_MESSAGE = 'Search is temporarily unavailable. Please try again later.'

/* ── Small helpers ───────────────────────────────────────────── */

function text(value) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

function httpsUrl(value) {
  const s = text(value)
  if (!s) return null
  return (/^https?:\/\//i.test(s) ? s : `https://${s}`).replace(/^http:\/\//i, 'https://').replace(/\/+$/, '')
}

/* The company slug (or numeric id) out of any LinkedIn company URL. */
export function linkedinSlug(value) {
  const s = text(value)
  if (!s) return null
  const m = s.match(/linkedin\.com\/(?:company|school|showcase)\/([^/?#]+)/i)
  return m ? decodeURIComponent(m[1]).toLowerCase() : null
}

/* Company names as people write them differ in case, punctuation and legal
   suffix ("Acme Technologies (Pvt) Ltd" vs "Acme Technologies"). */
export function normalizeName(value) {
  const s = text(value)
  if (!s) return null
  const n = s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(private|pvt|limited|ltd|llc|l\.l\.c|inc|incorporated|corp|corporation|gmbh|co|plc|smc)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, '')
  return n || null
}

async function updatePipeline(id, patch) {
  const { error } = await supabase.from('agency_pipelines').update(patch).eq('id', id)
  if (error) console.error('[pipeline] failed to update pipeline', id, error)
}

async function count(table, filters, { withEmail = false } = {}) {
  let q = supabase.from(table).select('id', { count: 'exact', head: true })
  for (const [col, val] of Object.entries(filters)) q = Array.isArray(val) ? q.in(col, val) : q.eq(col, val)
  if (withEmail) q = q.not('email', 'is', null)
  const { count: n, error } = await q
  if (error) throw error
  return n || 0
}

function providerMessage(err) {
  if (err instanceof PoolExhaustedError) return UNAVAILABLE_MESSAGE
  if (err instanceof ApifyError && err.status === 400) return 'These search settings were not accepted. Try different filters.'
  return 'The search could not be completed. Please try again.'
}

/* ── Stage 1: companies ──────────────────────────────────────── */

/* A database row → the company it belongs to, or null without a name. */
export function mapCompany(item) {
  const name = text(item.company_name)
  if (!name) return null
  const slug = linkedinSlug(item.company_linkedin)
  const domain = text(item.company_domain)?.toLowerCase().replace(/^www\./, '') || null
  return {
    company_key: slug ? `li:${slug}` : domain ? `d:${domain}` : `n:${normalizeName(name) || name.toLowerCase()}`,
    name,
    domain,
    website: httpsUrl(item.company_website || item.company_domain),
    linkedin_slug: slug,
    linkedin_url: slug ? `https://www.linkedin.com/company/${slug}/` : null,
    size: text(item.company_size),
    industry: text(item.industry),
    city: text(item.company_city) || text(item.city),
    country: text(item.company_country) || text(item.country),
    description: text(item.company_description)?.slice(0, 1000) || null,
  }
}

/* Add new companies from these rows, up to the pipeline's agency_count.
   Companies with a LinkedIn page come first: they're the ones step 3 can use. */
async function storeCompanies(pipeline, items) {
  const byKey = new Map()
  for (const item of items) {
    const row = mapCompany(item)
    if (row && !byKey.has(row.company_key)) byKey.set(row.company_key, row)
  }
  if (!byKey.size) return

  const { data: existing, error } = await supabase
    .from('agency_pipeline_companies')
    .select('company_key')
    .eq('pipeline_id', pipeline.id)
  if (error) throw error
  const have = new Set((existing || []).map((r) => r.company_key))

  const fresh = [...byKey.values()]
    .filter((r) => !have.has(r.company_key))
    .sort((a, b) => Number(Boolean(b.linkedin_url)) - Number(Boolean(a.linkedin_url)))
    .slice(0, Math.max(0, pipeline.agency_count - have.size))
    .map((r) => ({ ...r, pipeline_id: pipeline.id, user_id: pipeline.user_id }))

  for (let i = 0; i < fresh.length; i += UPSERT_CHUNK) {
    const { error: upErr } = await supabase
      .from('agency_pipeline_companies')
      .upsert(fresh.slice(i, i + UPSERT_CHUNK), { onConflict: 'pipeline_id,company_key', ignoreDuplicates: true })
    if (upErr) throw upErr
  }
}

function companiesInput(pipeline, missing) {
  // Founders & C-suite: one or two per agency, so each row is close to one
  // new company. Email status is irrelevant here — we only want the company.
  const input = buildAgencyInput({ ...pipeline, verified_only: false }, 'leadership', Math.min(MAX_FETCH, missing * ROWS_PER_AGENCY))
  delete input.email_status
  return input
}

async function executeCompanies(pipeline) {
  const resume = pipeline.provider_run_id && pipeline.key_fingerprint
    ? { fingerprint: pipeline.key_fingerprint, runId: pipeline.provider_run_id }
    : null
  let message = null
  try {
    const last = await runToCompletion(
      env.agencyFinder.actorId,
      async () => {
        const missing = pipeline.agency_count - (await count('agency_pipeline_companies', { pipeline_id: pipeline.id }))
        return missing > 0 ? companiesInput(pipeline, missing) : null
      },
      {
        resume,
        onStart: (r) => updatePipeline(pipeline.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
        onItems: async (items) => {
          await storeCompanies(pipeline, items)
          await updatePipeline(pipeline.id, { company_count: await count('agency_pipeline_companies', { pipeline_id: pipeline.id }) })
        },
        maxItems: Math.min(MAX_FETCH, pipeline.agency_count * ROWS_PER_AGENCY),
      }
    )
    if (last && last.status !== 'SUCCEEDED') {
      console.error(`[pipeline] ${pipeline.id} companies run ended ${last.status}: ${last.statusMessage}`)
      message = 'Stopped early: fewer agencies than requested.'
    }
  } catch (err) {
    console.error(`[pipeline] ${pipeline.id} companies stage failed:`, err)
    message = providerMessage(err)
  }

  const found = await count('agency_pipeline_companies', { pipeline_id: pipeline.id }).catch(() => 0)
  const searchable = await count('agency_pipeline_companies', { pipeline_id: pipeline.id, people_status: 'idle' }).catch(() => 0)
  await updatePipeline(pipeline.id, {
    stage: found > 0 ? 'select' : 'companies',
    status: found > 0 ? 'idle' : 'failed',
    company_count: found,
    provider_run_id: null,
    key_fingerprint: null,
    error: found > 0
      ? (message && message.startsWith('Stopped') ? message : null)
      : message || 'No agencies matched. Try a broader location, more services or more company sizes.',
    finished_at: found > 0 ? null : new Date().toISOString(),
  })
  if (found > 0 && searchable === 0) console.warn(`[pipeline] ${pipeline.id}: no company has a LinkedIn page`)
}

export async function createPipeline(userId, body = {}) {
  if (!isConfigured()) throw new PipelineError(UNAVAILABLE_MESSAGE, 503)

  let filters
  try {
    filters = parseAgencyFilters(body)
  } catch (err) {
    if (err instanceof AgencyFinderError) throw new PipelineError(err.message, err.status)
    throw err
  }
  const agencyCount = Number(body.agencyCount)
  if (!Number.isInteger(agencyCount) || agencyCount < 1 || agencyCount > env.pipeline.maxAgencies) {
    throw new PipelineError(`Agencies must be a whole number between 1 and ${env.pipeline.maxAgencies}.`)
  }

  const { data, error } = await supabase
    .from('agency_pipelines')
    .insert({ user_id: userId, ...filters, agency_count: agencyCount, stage: 'companies', status: 'running' })
    .select('*')
    .single()
  if (error) {
    if (error.code === '23505') throw new PipelineError('A search is already running. Wait for it to finish first.', 409)
    throw error
  }

  executeCompanies(data) // background
  return visible(data)
}

/* ── Stage 3: people at the chosen companies ─────────────────── */

/* Which chosen company a profile works at. Tries the LinkedIn slug / id of
   the current job, then the company name. Returns a company id or null. */
export function matchCompany(item, companies) {
  if (companies.length === 1) return companies[0].id
  const bySlug = new Map()
  const byName = new Map()
  for (const c of companies) {
    if (c.linkedin_slug) bySlug.set(c.linkedin_slug, c.id)
    const n = normalizeName(c.name)
    if (n) byName.set(n, c.id)
  }

  const current = Array.isArray(item.currentPosition) ? item.currentPosition : []
  const ongoing = (Array.isArray(item.experience) ? item.experience : [])
    .filter((e) => !e.endDate || !e.endDate.year || /present/i.test(e.endDate.text || ''))

  for (const pos of [...current, ...ongoing]) {
    for (const s of [linkedinSlug(pos.companyLinkedinUrl), text(pos.companyUniversalName)?.toLowerCase()]) {
      if (s && bySlug.has(s)) return bySlug.get(s)
    }
  }
  for (const pos of [...current, ...ongoing]) {
    const n = normalizeName(pos.companyName)
    if (n && byName.has(n)) return byName.get(n)
  }
  // Last resort: one name containing the other ("Acme" vs "Acme Digital").
  for (const pos of [...current, ...ongoing]) {
    const n = normalizeName(pos.companyName)
    if (!n || n.length < 4) continue
    for (const [cn, id] of byName) {
      if (cn.length >= 4 && (cn.includes(n) || n.includes(cn))) return id
    }
  }
  return null
}

function peopleInput(pipeline, companies, { startPage = 1, maxItems }) {
  const input = {
    profileScraperMode: 'Full + email search',
    currentCompanies: companies.map((c) => c.linkedin_url),
    maxItems,
    startPage,
    takePages: Math.min(100, Math.ceil(maxItems / PAGE_SIZE)),
  }
  if (pipeline.job_titles?.length) input.currentJobTitles = pipeline.job_titles
  if (pipeline.hr_only) input.functionIds = [HR_FUNCTION_ID]
  return input
}

async function storePeople(pipeline, companies, items) {
  const bySource = new Map()
  for (const item of items) {
    const row = mapProfile(item)
    if (row) bySource.set(row.source_id, { ...row, company_id: matchCompany(item, companies) })
  }
  const rows = [...bySource.values()]
  if (!rows.length) return 0

  const shape = (r) => ({ ...r, pipeline_id: pipeline.id, user_id: pipeline.user_id })
  // As in recruiters.js: never let a re-find without an email wipe one.
  const withEmail = rows.filter((r) => r.email).map(shape)
  const without = rows.filter((r) => !r.email).map(({ email, email_status, ...r }) => shape(r))
  for (const group of [withEmail, without]) {
    for (let i = 0; i < group.length; i += UPSERT_CHUNK) {
      const { error } = await supabase
        .from('agency_pipeline_people')
        .upsert(group.slice(i, i + UPSERT_CHUNK), { onConflict: 'pipeline_id,source_id' })
      if (error) throw error
    }
  }
  return rows.length
}

async function refreshCompanyCounts(companies) {
  for (const c of companies) {
    const [people, emails] = await Promise.all([
      count('agency_pipeline_people', { company_id: c.id }),
      count('agency_pipeline_people', { company_id: c.id }, { withEmail: true }),
    ])
    const { error } = await supabase
      .from('agency_pipeline_companies')
      .update({ people_count: people, email_count: emails, people_status: 'done' })
      .eq('id', c.id)
    if (error) throw error
  }
}

async function refreshPipelineCounts(pipeline) {
  const [people, emails] = await Promise.all([
    count('agency_pipeline_people', { pipeline_id: pipeline.id }),
    count('agency_pipeline_people', { pipeline_id: pipeline.id }, { withEmail: true }),
  ])
  await updatePipeline(pipeline.id, { people_count: people, email_count: emails })
}

/* Run every queued batch, one after another. Resumes the current batch's run
   after a restart. Never throws — every outcome ends on the rows. */
async function executePeople(pipeline) {
  let note = null
  let batch = pipeline.batch_done
  let lastPage = pipeline.last_page || 0
  let resume = pipeline.provider_run_id && pipeline.key_fingerprint
    ? { fingerprint: pipeline.key_fingerprint, runId: pipeline.provider_run_id }
    : null

  for (; batch < pipeline.batch_total; batch++) {
    const { data: companies, error } = await supabase
      .from('agency_pipeline_companies')
      .select('id, name, linkedin_url, linkedin_slug')
      .eq('pipeline_id', pipeline.id)
      .eq('batch_index', batch)
    if (error) {
      console.error(`[pipeline] ${pipeline.id} could not load batch ${batch}:`, error)
      note = 'Some agencies could not be searched.'
      continue
    }
    if (!companies?.length) continue

    await supabase.from('agency_pipeline_companies').update({ people_status: 'searching' }).in('id', companies.map((c) => c.id))
    const target = companies.length * pipeline.per_company
    let stored = 0

    try {
      const last = await runToCompletion(
        env.recruiters.actorId,
        // Key handover: carry on from the next search page, asking only for
        // what this batch still lacks.
        async () => {
          const missing = target - stored
          return missing > 0 ? peopleInput(pipeline, companies, { startPage: lastPage + 1, maxItems: missing }) : null
        },
        {
          resume,
          onStart: (r) => updatePipeline(pipeline.id, { key_fingerprint: r.fingerprint, provider_run_id: r.runId }),
          onItems: async (items) => {
            stored += await storePeople(pipeline, companies, items)
            lastPage = Math.max(lastPage, ...items.map(pageOf))
            await updatePipeline(pipeline.id, { last_page: lastPage })
            await refreshPipelineCounts(pipeline)
          },
          maxItems: target,
        }
      )
      if (last && last.status !== 'SUCCEEDED') {
        console.error(`[pipeline] ${pipeline.id} batch ${batch} ended ${last.status}: ${last.statusMessage}`)
        note = 'Some agencies could not be fully searched.'
      }
    } catch (err) {
      console.error(`[pipeline] ${pipeline.id} batch ${batch} failed:`, err)
      if (err instanceof PoolExhaustedError || (err instanceof ApifyError && err.status === 400)) {
        // No later batch would fare better. Put the unsearched agencies back.
        await supabase
          .from('agency_pipeline_companies')
          .update({ people_status: 'idle', batch_index: null })
          .eq('pipeline_id', pipeline.id)
          .gte('batch_index', batch)
        await refreshPipelineCounts(pipeline).catch(() => {})
        await updatePipeline(pipeline.id, {
          stage: 'done',
          status: 'idle',
          batch_total: batch,
          batch_done: batch,
          last_page: 0,
          provider_run_id: null,
          key_fingerprint: null,
          error: providerMessage(err),
          finished_at: new Date().toISOString(),
        })
        return
      }
      note = 'Some agencies could not be searched.'
    }

    await refreshCompanyCounts(companies).catch((err) => console.error('[pipeline] company counts:', err))
    lastPage = 0
    resume = null
    await updatePipeline(pipeline.id, { batch_done: batch + 1, last_page: 0, provider_run_id: null, key_fingerprint: null })
  }

  await refreshPipelineCounts(pipeline).catch(() => {})
  await updatePipeline(pipeline.id, {
    stage: 'done',
    status: 'idle',
    error: note,
    finished_at: new Date().toISOString(),
  })
}

function cleanTitles(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const t = String(raw ?? '').trim().replace(/\s+/g, ' ')
    if (!t || seen.has(t.toLowerCase())) continue
    if (t.length > MAX_TITLE_LENGTH) throw new PipelineError(`"${t.slice(0, 30)}…" is too long.`)
    seen.add(t.toLowerCase())
    out.push(t)
  }
  if (out.length > MAX_TITLES) throw new PipelineError(`Use at most ${MAX_TITLES} job titles.`)
  return out
}

/* POST …/people — queue the chosen agencies and start searching them.
   body: { companyIds?: uuid[], all?: true, jobTitles?, hrOnly?, perCompany } */
export async function startPeople(userId, pipelineId, body = {}) {
  if (!isConfigured()) throw new PipelineError(UNAVAILABLE_MESSAGE, 503)
  const pipeline = await loadPipeline(userId, pipelineId)
  if (pipeline.status === 'running') throw new PipelineError('This pipeline is still searching.', 409)
  if (!['select', 'done'].includes(pipeline.stage)) throw new PipelineError('Find agencies first.', 409)

  const jobTitles = cleanTitles(body.jobTitles)
  const hrOnly = body.hrOnly !== false
  if (!jobTitles.length && !hrOnly) throw new PipelineError('Add a job title or keep "HR department only" on.')
  const perCompany = Number(body.perCompany)
  if (!Number.isInteger(perCompany) || perCompany < 1 || perCompany > env.pipeline.maxPerCompany) {
    throw new PipelineError(`People per agency must be between 1 and ${env.pipeline.maxPerCompany}.`)
  }

  // Only agencies with a LinkedIn page, not already searched or queued.
  let q = supabase
    .from('agency_pipeline_companies')
    .select('id')
    .eq('pipeline_id', pipeline.id)
    .eq('people_status', 'idle')
    .not('linkedin_url', 'is', null)
    .order('created_at', { ascending: true })
  if (body.all !== true) {
    const ids = [...new Set((Array.isArray(body.companyIds) ? body.companyIds : []).map(String))].slice(0, 2000)
    if (!ids.length) throw new PipelineError('Select at least one agency.')
    q = q.in('id', ids)
  }
  const { data: chosen, error } = await q
  if (error) throw error
  if (!chosen?.length) throw new PipelineError('None of the selected agencies can be searched (already searched or no LinkedIn page).')

  // Claim the pipeline before queuing, so two clicks can't both start it.
  const batches = Math.ceil(chosen.length / COMPANIES_PER_BATCH)
  const { data: claimed, error: claimErr } = await supabase
    .from('agency_pipelines')
    .update({
      stage: 'people',
      status: 'running',
      job_titles: jobTitles,
      hr_only: hrOnly,
      per_company: perCompany,
      batch_total: pipeline.batch_done + batches,
      last_page: 0,
      provider_run_id: null,
      key_fingerprint: null,
      error: null,
      finished_at: null,
    })
    .eq('id', pipeline.id)
    .eq('status', pipeline.status)
    .select('*')
    .maybeSingle()
  if (claimErr) {
    if (claimErr.code === '23505') throw new PipelineError('Another search is already running. Wait for it to finish first.', 409)
    throw claimErr
  }
  if (!claimed) throw new PipelineError('This pipeline is already searching.', 409)

  for (let b = 0; b < batches; b++) {
    const ids = chosen.slice(b * COMPANIES_PER_BATCH, (b + 1) * COMPANIES_PER_BATCH).map((c) => c.id)
    const { error: qErr } = await supabase
      .from('agency_pipeline_companies')
      .update({ people_status: 'queued', batch_index: pipeline.batch_done + b })
      .in('id', ids)
    if (qErr) {
      await updatePipeline(pipeline.id, { status: 'idle', stage: pipeline.stage, batch_total: pipeline.batch_total })
      throw qErr
    }
  }

  executePeople(claimed) // background
  return visible(claimed)
}

/* ── Restart recovery ────────────────────────────────────────── */

export async function resumeRunningPipelines() {
  const { data, error } = await supabase.from('agency_pipelines').select('*').eq('status', 'running')
  if (error) {
    console.error('[pipeline] could not load running pipelines:', error)
    return
  }
  for (const p of data || []) {
    if (p.stage === 'companies') {
      if (p.provider_run_id && p.key_fingerprint) {
        console.log(`[pipeline] resuming ${p.id} (agencies)`)
        executeCompanies(p)
      } else {
        await updatePipeline(p.id, {
          status: p.company_count > 0 ? 'idle' : 'failed',
          stage: p.company_count > 0 ? 'select' : 'companies',
          error: p.company_count > 0 ? null : 'The search was interrupted. Please run it again.',
        })
      }
    } else if (p.stage === 'people') {
      console.log(`[pipeline] resuming ${p.id} (people, batch ${p.batch_done + 1}/${p.batch_total})`)
      executePeople(p)
    }
  }
}

/* ── Reads ───────────────────────────────────────────────────── */

function visible(row) {
  const { key_fingerprint, provider_run_id, last_page, user_id, updated_at, ...rest } = row
  return rest
}

async function loadPipeline(userId, id) {
  const { data, error } = await supabase
    .from('agency_pipelines')
    .select('*')
    .eq('user_id', userId)
    .eq('id', id)
    .maybeSingle()
  if (error) throw error
  if (!data) throw new PipelineError('Pipeline not found.', 404)
  return data
}

export function options() {
  return {
    services: Object.entries(SERVICES).map(([value, s]) => ({ value, label: s.label })),
    sizes: SIZES,
    locations: LOCATIONS,
    suggestedTitles: SUGGESTED_TITLES,
    maxAgencies: env.pipeline.maxAgencies,
    maxPerCompany: env.pipeline.maxPerCompany,
    companiesPerBatch: COMPANIES_PER_BATCH,
  }
}

export async function listPipelines(userId, { limit = 20 } = {}) {
  const { data, error } = await supabase
    .from('agency_pipelines')
    .select(PIPELINE_COLUMNS)
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit)
  if (error) throw error
  return data || []
}

export async function getPipeline(userId, id) {
  return visible(await loadPipeline(userId, id))
}

function escapeTerm(raw) {
  return String(raw || '').replace(/[,()]/g, ' ').replace(/[%_]/g, '\\$&').trim()
}

const COMPANY_COLUMNS =
  'id, name, domain, website, linkedin_url, size, industry, city, country, people_status, people_count, email_count, created_at'

/* status: '' (all) | 'searchable' (idle with LinkedIn) | 'searched' | 'no_linkedin' */
export async function listCompanies(userId, pipelineId, { page = 1, pageSize = 50, search = '', status = '' } = {}) {
  await loadPipeline(userId, pipelineId)
  let q = supabase
    .from('agency_pipeline_companies')
    .select(COMPANY_COLUMNS, { count: 'exact' })
    .eq('pipeline_id', pipelineId)
  if (status === 'searchable') q = q.eq('people_status', 'idle').not('linkedin_url', 'is', null)
  else if (status === 'searched') q = q.neq('people_status', 'idle')
  else if (status === 'no_linkedin') q = q.is('linkedin_url', null)
  const term = escapeTerm(search)
  if (term) q = q.or(['name', 'domain', 'city', 'industry'].map((c) => `${c}.ilike.%${term}%`).join(','))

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

export async function listPeople(userId, pipelineId, { page = 1, pageSize = 25, ...filters } = {}) {
  await loadPipeline(userId, pipelineId)
  const from = (page - 1) * pageSize
  const { data, error, count: total } = await filteredPeople(
    supabase.from('agency_pipeline_people').select(PERSON_COLUMNS, { count: 'exact' }).eq('pipeline_id', pipelineId),
    filters
  )
    .order('created_at', { ascending: false })
    .order('id', { ascending: true })
    .range(from, from + pageSize - 1)
  if (error) throw error
  return { people: data || [], total: total || 0, page, pageSize }
}

/* People with an email → a ready recipient list. Tokens: {{first_name}},
   {{company_name}} (the agency), {{job_title}}, {{website}} (agency site). */
export async function saveToList(userId, pipelineId, { name, ...filters } = {}) {
  await loadPipeline(userId, pipelineId)
  const listName = String(name || '').trim().slice(0, 120)
  if (!listName) throw new PipelineError('Give the list a name.')
  const emailFilter = filters.emailFilter === 'valid' ? 'valid' : 'any'

  const rows = []
  const page = 1000
  while (rows.length < LIST_EXPORT_LIMIT) {
    const { data, error } = await filteredPeople(
      supabase
        .from('agency_pipeline_people')
        .select('email, full_name, first_name, job_title, company_name, linkedin_url, company:agency_pipeline_companies(name, website)')
        .eq('pipeline_id', pipelineId),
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
  if (!recipients.length) throw new PipelineError('No one matching these filters has an email.', 422)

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
