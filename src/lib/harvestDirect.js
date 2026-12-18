import { createHash } from 'node:crypto'
import { env } from '../config/env.js'
import { supabase } from './supabase.js'

/* HarvestAPI called DIRECTLY — the fallback for HarvestAPI's own Apify actors.

   Two of our Apify actors are HarvestAPI's (harvestapi~linkedin-profile-search
   and harvestapi~linkedin-company-search). When every Apify key of the pool is
   out of credit, lib/apify.js runToCompletion() hands the SAME actor input to
   runDirect() here, which calls https://api.harvestapi.io with HARVESTAPI_KEYS
   and returns items in the actor's own shape (the API's Profile / Company
   objects are what those actors output), so the services' mapItem /
   mapCompany / matchCompany work unchanged.

     profile actor  → GET /linkedin/lead-search (title, location, company,
                      industry, headcount, function filters; 25 a page)
                      + GET /linkedin/profile?query=<url>&findEmail=true per person
     company actor  → GET /linkedin/company-search (+ GET /linkedin/company per
                      company in "full" mode)

   Keys are tried in order; a key out of credit / invalid is remembered in
   lead_source_keys (fingerprint "harvest:<sha>", never the token) and skipped.
   HarvestAPI allows 1 concurrent request on a free account, so everything
   here is sequential. Nothing here produces a user-facing message. */

const API = 'https://api.harvestapi.io'
const LIMIT_PATTERN = /credit|balance|insufficient|quota|payment|top.?up|funds|exceed|usage limit|plan limit/i
const BUSY_PATTERN = /concurren|queue|too many|rate/i
const EXHAUSTED_DAYS = 30 // free credits don't refill; re-try a key after this

export class HarvestExhausted extends Error {
  constructor(message = 'No HarvestAPI key has credit left') {
    super(message)
    this.name = 'HarvestExhausted'
  }
}

export class HarvestRequestError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'HarvestRequestError'
    this.status = status
  }
}

export function isDirectConfigured() {
  return env.harvest.keys.length > 0
}

/* Which kind of HarvestAPI actor this is (null = not one we can emulate). */
export function directKind(actorId) {
  const id = String(actorId || '')
  if (/harvestapi[~/]linkedin-profile-search/i.test(id)) return 'profiles'
  if (/harvestapi[~/]linkedin-company-search/i.test(id)) return 'companies'
  return null
}

function fingerprint(key) {
  return `harvest:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

/* ── Key state ─────────────────────────────────────────────── */

const blocked = new Map() // fingerprint → until (ms)

async function loadBlocked() {
  const fps = env.harvest.keys.map(fingerprint)
  const { data, error } = await supabase
    .from('lead_source_keys')
    .select('fingerprint, status, exhausted_until')
    .in('fingerprint', fps)
  if (error) return
  for (const row of data || []) {
    if (row.status === 'active') blocked.delete(row.fingerprint)
    else blocked.set(row.fingerprint, row.exhausted_until ? Date.parse(row.exhausted_until) : Infinity)
  }
}

async function block(key, status, reason) {
  const fp = fingerprint(key)
  const until = Date.now() + EXHAUSTED_DAYS * 86_400_000
  blocked.set(fp, status === 'invalid' ? Infinity : until)
  console.warn(`[harvest] key ${fp} ${status}: ${String(reason).slice(0, 200)}`)
  await supabase.from('lead_source_keys').upsert(
    {
      fingerprint: fp,
      status,
      exhausted_until: status === 'exhausted' ? new Date(until).toISOString() : null,
      last_error: String(reason || '').slice(0, 500),
    },
    { onConflict: 'fingerprint' }
  )
}

async function touch(key) {
  await supabase
    .from('lead_source_keys')
    .upsert({ fingerprint: fingerprint(key), status: 'active', exhausted_until: null, last_used_at: new Date().toISOString() }, { onConflict: 'fingerprint' })
}

function usable() {
  const now = Date.now()
  return env.harvest.keys.filter((k) => {
    const until = blocked.get(fingerprint(k))
    return until == null || until <= now
  })
}

/* ── HTTP ──────────────────────────────────────────────────── */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function qs(params) {
  const u = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '') continue
    u.set(k, Array.isArray(v) ? v.join(',') : String(v))
  }
  return u.toString()
}

let current = 0 // index into usable(): stick with a key until it runs dry

/* GET one endpoint on the first usable key, moving to the next key when one is
   out of credit or invalid. Busy / 5xx / network → wait and retry. */
async function hget(path, params) {
  for (;;) {
    const keys = usable()
    if (!keys.length) throw new HarvestExhausted()
    const key = keys[current % keys.length]

    let lastErr = null
    for (let attempt = 0; attempt < 5; attempt++) {
      let res
      let body = null
      try {
        res = await fetch(`${API}${path}?${qs(params)}`, {
          headers: { 'X-API-Key': key, Accept: 'application/json' },
          signal: AbortSignal.timeout(120_000),
        })
        body = await res.json().catch(() => null)
      } catch (err) {
        lastErr = err
        await sleep(3000 * (attempt + 1))
        continue
      }
      const message = String(body?.message || body?.error || `HTTP ${res.status}`)

      if (res.ok && !(typeof body?.error === 'string' && body.error && !body.element && !body.elements)) {
        if (attempt === 0 && Math.random() < 0.05) touch(key).catch(() => {})
        return body || {}
      }
      if (res.status === 401 || (res.status === 403 && !LIMIT_PATTERN.test(message))) {
        await block(key, 'invalid', message)
        lastErr = null
        break
      }
      if (res.status === 402 || (LIMIT_PATTERN.test(message) && !BUSY_PATTERN.test(message))) {
        await block(key, 'exhausted', message)
        lastErr = null
        break
      }
      if (res.status === 429 || res.status >= 500 || BUSY_PATTERN.test(message)) {
        lastErr = new Error(message)
        await sleep(4000 * (attempt + 1))
        continue
      }
      // 400 / 404: this request is wrong (or the profile is gone) — no key helps.
      throw new HarvestRequestError(message, res.status)
    }
    if (lastErr) {
      // This key keeps failing for a transient reason: try the next one.
      console.warn(`[harvest] ${path} kept failing on key ${fingerprint(key)}: ${lastErr.message}`)
      current++
      if (usable().length <= 1) throw new HarvestRequestError(lastErr.message, 503)
    }
  }
}

/* ── Profile search (emulates harvestapi~linkedin-profile-search) ─────────── */

function leadToItem(lead) {
  const positions = (Array.isArray(lead.currentPositions) ? lead.currentPositions : []).map((p) => ({
    companyName: p.companyName,
    companyLinkedinUrl: p.companyLinkedinUrl,
    companyId: p.companyId,
    position: p.title,
  }))
  return {
    id: lead.id,
    linkedinUrl: lead.linkedinUrl,
    firstName: lead.firstName,
    lastName: lead.lastName,
    location: lead.location,
    photo: lead.pictureUrl,
    currentPosition: positions,
    experience: positions,
  }
}

async function runProfiles(input, { onItems, maxItems }) {
  const want = Math.max(0, Math.min(Number(input.maxItems) || maxItems || 25, maxItems || Infinity))
  let page = Math.max(1, Number(input.startPage) || 1)
  const lastPage = Math.min(100, page + Math.max(1, Number(input.takePages) || 100) - 1)
  const withEmail = /email/i.test(String(input.profileScraperMode || ''))
  const shortOnly = /short/i.test(String(input.profileScraperMode || ''))
  const base = {
    search: input.searchQuery,
    currentJobTitles: input.currentJobTitles,
    locations: input.locations,
    industryIds: input.industryIds,
    companyHeadcount: input.companyHeadcount,
    currentCompanies: input.currentCompanies,
    functionIds: input.functionIds,
  }

  let got = 0
  while (got < want && page <= lastPage) {
    const res = await hget('/linkedin/lead-search', { ...base, page })
    const leads = Array.isArray(res.elements) ? res.elements : []
    if (!leads.length) break

    const items = []
    try {
      for (const lead of leads) {
        if (got + items.length >= want) break
        let item = null
        if (!shortOnly && lead.linkedinUrl) {
          try {
            const p = await hget('/linkedin/profile', { query: lead.linkedinUrl, ...(withEmail ? { findEmail: 'true' } : {}) })
            item = p.element || null
          } catch (err) {
            if (!(err instanceof HarvestRequestError)) throw err
          }
        }
        item = item || leadToItem(lead)
        item._meta = { pagination: { pageNumber: page } }
        items.push(item)
      }
    } finally {
      // Keep what was paid for even if the keys ran dry mid-page.
      if (items.length) await onItems(items)
    }
    got += items.length
    if (res.pagination?.hasNextPage === false) break
    if (res.pagination?.totalPages && page >= Number(res.pagination.totalPages)) break
    page++
  }
}

/* ── Company search (emulates harvestapi~linkedin-company-search) ─────────── */

function shortToCompany(c) {
  return {
    id: c.id,
    name: c.name,
    universalName: c.universalName,
    linkedinUrl: c.linkedinUrl,
    logo: c.logo,
    industry: typeof c.industries === 'string' ? c.industries : null,
    description: c.summary,
  }
}

async function runCompanies(input, { onItems, maxItems }) {
  const want = Math.max(0, Math.min(Number(input.maxItems) || maxItems || 50, maxItems || Infinity))
  const full = String(input.scraperMode || '').toLowerCase() === 'full'
  const locations = Array.isArray(input.locations) && input.locations.length ? input.locations : [null]
  const base = {
    search: input.searchQuery,
    companySize: input.companySize,
    industryId: input.industryIds,
  }

  let got = 0
  for (let li = 0; li < locations.length && got < want; li++) {
    // The first location continues where the caller left off.
    let page = li === 0 ? Math.max(1, Number(input.startPage) || 1) : 1
    const lastPage = Math.min(20, page + Math.max(1, Number(input.takePages) || 20) - 1)
    while (got < want && page <= lastPage) {
      const res = await hget('/linkedin/company-search', { ...base, location: locations[li], page })
      const companies = Array.isArray(res.elements) ? res.elements : []
      if (!companies.length) break

      const items = []
      try {
        for (const c of companies) {
          if (got + items.length >= want) break
          let item = null
          if (full && (c.linkedinUrl || c.universalName)) {
            try {
              item = (await hget('/linkedin/company', { query: c.linkedinUrl || c.universalName })).element || null
            } catch (err) {
              if (!(err instanceof HarvestRequestError)) throw err
            }
          }
          items.push(item || shortToCompany(c))
        }
      } finally {
        if (items.length) await onItems(items)
      }
      got += items.length
      if (res.pagination?.hasNextPage === false) break
      page++
    }
  }
}

/* Run the actor's input against HarvestAPI directly. Throws HarvestExhausted
   when every key is out of credit (items found before that are already
   handed to onItems). */
export async function runDirect(actorId, input, { onItems = async () => {}, maxItems } = {}) {
  const kind = directKind(actorId)
  if (!kind) throw new Error(`No direct HarvestAPI route for actor ${actorId}`)
  await loadBlocked()
  if (!usable().length) throw new HarvestExhausted()
  if (kind === 'profiles') await runProfiles(input, { onItems, maxItems })
  else await runCompanies(input, { onItems, maxItems })
}
