import { createHash } from 'node:crypto'
import { env } from '../config/env.js'
import { supabase } from './supabase.js'
import { directKind, isDirectConfigured, runDirect, HarvestExhausted, HarvestRequestError } from './harvestDirect.js'

/* Apify client with pools of API tokens.

   Pools:
     default    APIFY_TOKENS          — lead finder, creators, agency finder,
                                        recruiters, agency → HR pipeline
     companies  APIFY_COMPANY_TOKENS  — company search (company → people flow)
     people     APIFY_PEOPLE_TOKENS   — people at those companies (same flow)
     verify     APIFY_VERIFY_TOKENS   — email (mailbox) verifier before a campaign
   The companies / people pools carry a spending cap per key
   (APIFY_KEY_BUDGET_USD, default 4.5): see "Budget" below.

   Tokens in a pool are tried in order.
   When a token hits its monthly usage limit we record that against its
   fingerprint and move straight on to the next one, so the user's search just
   keeps going. The token itself is never written anywhere — only
   sha256(token)[:16] reaches the database (lead_source_keys).

   Nothing in this file produces a user-facing message. Callers get a
   PoolExhaustedError / ApifyError and decide what the user sees. */

const API = 'https://api.apify.com/v2'
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'])

/* Apify's wording for "this account is out of credit" varies by error type
   (402 payment-required, 403 platform-feature-disabled, a run aborted mid-way
   with a status message…). Everything about usage, credit or limits means the
   same thing to us: this key is done for the month. */
const LIMIT_PATTERN = /usage|limit|credit|insufficient|exceed|quota|payment|balance/i

export class ApifyError extends Error {
  constructor(message, { kind = 'fatal', status = null } = {}) {
    super(message)
    this.name = 'ApifyError'
    // 'exhausted' | 'invalid' | 'retry' (try the next key) | 'fatal' (no key will help)
    this.kind = kind
    this.status = status
  }
}

export class PoolExhaustedError extends Error {
  constructor(message = 'No lead-source key has quota left') {
    super(message)
    this.name = 'PoolExhaustedError'
  }
}

export function fingerprint(token) {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

/* ── Pools ─────────────────────────────────────────────────── */

export const POOLS = ['default', 'companies', 'people', 'verify']

function poolConfig(name = 'default') {
  if (name === 'companies') return { name, tokens: env.apify.companyTokens, budgetUsd: env.apify.keyBudgetUsd }
  if (name === 'people') return { name, tokens: env.apify.peopleTokens, budgetUsd: env.apify.keyBudgetUsd }
  if (name === 'verify') return { name, tokens: env.emailVerify.tokens, budgetUsd: null }
  return { name: 'default', tokens: env.leads.apifyTokens, budgetUsd: null }
}

/* The capped pool a key belongs to (capped pools win if a key is listed in
   several), or the default pool. */
function poolOfFingerprint(fp) {
  for (const name of ['companies', 'people', 'verify', 'default']) {
    const cfg = poolConfig(name)
    if (cfg.tokens.some((t) => fingerprint(t) === fp)) return cfg
  }
  return null
}

function tokenFor(fp) {
  for (const name of POOLS) {
    const t = poolConfig(name).tokens.find((x) => fingerprint(x) === fp)
    if (t) return t
  }
  return null
}

export function isConfigured(pool = 'default') {
  return poolConfig(pool).tokens.length > 0
}

/* Turn a non-2xx Apify response into an ApifyError of the right kind. */
function classify(status, body) {
  const type = body?.error?.type || ''
  const message = body?.error?.message || `HTTP ${status}`
  const text = `${type} ${message}`

  if (status === 401) return new ApifyError(message, { kind: 'invalid', status })
  if ((status === 402 || status === 403) && LIMIT_PATTERN.test(text)) {
    return new ApifyError(message, { kind: 'exhausted', status })
  }
  // Other 403s (e.g. a paid actor not rented on this account) are a problem
  // with this key, not with the search — another key may well work.
  if (status === 403 || status === 429 || status >= 500) {
    return new ApifyError(message, { kind: 'retry', status })
  }
  // 400/404: bad input or actor id. Every key would fail the same way.
  return new ApifyError(message, { kind: 'fatal', status })
}

async function call(token, path, { method = 'GET', body } = {}) {
  let res
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (err) {
    throw new ApifyError(`network: ${err.message}`, { kind: 'retry' })
  }
  const json = await res.json().catch(() => null)
  if (!res.ok) throw classify(res.status, json)
  return json
}

/* ── Key state ─────────────────────────────────────────────── */

/* A pool's tokens that are usable right now, in configured order. An
   exhausted (or budget-capped) key whose billing cycle has rolled over counts
   as usable again. */
async function usableTokens(pool = 'default') {
  const tokens = poolConfig(pool).tokens
  const { data, error } = await supabase
    .from('lead_source_keys')
    .select('fingerprint, status, exhausted_until')
    .in('fingerprint', tokens.map(fingerprint))
  if (error) throw error

  const state = new Map((data || []).map((r) => [r.fingerprint, r]))
  const now = Date.now()
  return tokens.filter((t) => {
    const row = state.get(fingerprint(t))
    if (!row || row.status === 'active') return true
    if (row.status === 'exhausted') {
      return row.exhausted_until && new Date(row.exhausted_until).getTime() <= now
    }
    return false
  })
}

async function saveKeyState(fp, patch) {
  const { error } = await supabase
    .from('lead_source_keys')
    .upsert({ fingerprint: fp, ...patch }, { onConflict: 'fingerprint' })
  if (error) console.error('[apify] failed to save key state:', error)
}

/* When the key's usage cycle ends. Apify cycles run from the account's signup
   day, not the calendar month, so ask; fall back to the 1st of next month. */
async function cycleEnd(token) {
  try {
    const json = await call(token, '/users/me/limits')
    const endAt = json?.data?.monthlyUsageCycle?.endAt
    if (endAt) return new Date(endAt).toISOString()
  } catch {
    // An exhausted account can still usually read its limits; if not, guess.
  }
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString()
}

export async function markExhausted(token, reason) {
  const fp = fingerprint(token)
  const until = await cycleEnd(token)
  console.warn(`[apify] key ${fp} exhausted until ${until}: ${reason}`)
  await saveKeyState(fp, { status: 'exhausted', exhausted_until: until, last_error: String(reason).slice(0, 500) })
}

async function markInvalid(token, reason) {
  const fp = fingerprint(token)
  console.warn(`[apify] key ${fp} rejected: ${reason}`)
  await saveKeyState(fp, { status: 'invalid', last_error: String(reason).slice(0, 500) })
}

/* ── Budget (capped pools only) ────────────────────────────────

   A capped key must never spend more than budgetUsd in its Apify billing
   cycle. Three layers:
     1. Before a run: spent = max(Apify's monthlyUsageUsd, our own ledger of
        finished runs this cycle) + what runs in flight on this key may still
        charge. Less than MIN_RUN_USD left → the key is skipped until its
        cycle ends.
     2. The run is started with maxTotalChargeUsd = exactly what's left, so
        Apify itself stops charging at the cap, whatever the actor does.
     3. After the run: its real cost (usageTotalUsd) goes into the ledger
        (apify_key_spend, keyed by run id so it's never counted twice) and the
        key is re-checked; at the cap, the search moves to the next key.
   Reservations live in this process; a run resumed after a restart is
   re-reserved from its own maxTotalChargeUsd. */

const MIN_RUN_USD = 0.1
const reservations = new Map() // runId → { fp, usd }

function reservedFor(fp) {
  let sum = 0
  for (const r of reservations.values()) if (r.fp === fp) sum += r.usd
  return sum
}

async function ledgerSince(fp, sinceIso) {
  const { data, error } = await supabase
    .from('apify_key_spend')
    .select('usd')
    .eq('fingerprint', fp)
    .gte('finished_at', sinceIso)
  if (error) throw error
  return (data || []).reduce((sum, r) => sum + (Number(r.usd) || 0), 0)
}

/* What a capped key may still spend this cycle. Throws if Apify can't say. */
async function budgetLeft(token, budgetUsd) {
  const fp = fingerprint(token)
  const d = (await call(token, '/users/me/limits'))?.data || {}
  const apiUsed = Number(d.current?.monthlyUsageUsd) || 0
  const cycleStart = d.monthlyUsageCycle?.startAt
  const cycleEnd = d.monthlyUsageCycle?.endAt || null
  const ledger = cycleStart ? await ledgerSince(fp, new Date(cycleStart).toISOString()) : 0
  const accountCap = Number(d.limits?.maxMonthlyUsageUsd)
  const cap = accountCap > 0 ? Math.min(budgetUsd, accountCap) : budgetUsd
  const used = Math.max(apiUsed, ledger)
  return { left: cap - used - reservedFor(fp), used, cap, cycleEnd }
}

async function markCapped(token, budget) {
  const fp = fingerprint(token)
  const until = budget.cycleEnd ? new Date(budget.cycleEnd).toISOString() : await cycleEnd(token)
  const reason = `Budget cap $${budget.cap.toFixed(2)} reached (spent $${budget.used.toFixed(2)} this cycle)`
  console.warn(`[apify] key ${fp} capped until ${until}: ${reason}`)
  await saveKeyState(fp, { status: 'exhausted', exhausted_until: until, last_error: reason })
}

async function recordSpend(fp, run) {
  const usd = Number(run.usageTotalUsd)
  if (!Number.isFinite(usd)) return
  const { error } = await supabase.from('apify_key_spend').upsert(
    {
      run_id: run.id,
      fingerprint: fp,
      actor_id: run.actId || null,
      usd,
      finished_at: run.finishedAt || new Date().toISOString(),
    },
    { onConflict: 'run_id', ignoreDuplicates: true }
  )
  if (error) console.error('[apify] failed to record spend:', error)
}

/* ── Runs ──────────────────────────────────────────────────── */

/* Start the actor on the first usable key, falling through the pool on any
   key-specific failure. `skip` lets a caller exclude keys it already burned
   during this search. `actorId` defaults to the lead-finder actor; `pool`
   picks the key pool. On a capped pool the run is limited to what the key
   has left (see Budget). Returns { fingerprint, runId, datasetId }. */
export async function startRun(input, { skip = new Set(), actorId = env.leads.actorId, pool = 'default' } = {}) {
  const cfg = poolConfig(pool)
  if (!cfg.tokens.length) throw new PoolExhaustedError(`No keys configured for the ${cfg.name} pool`)

  const candidates = (await usableTokens(cfg.name)).filter((t) => !skip.has(fingerprint(t)))
  let lastError = null

  for (const token of candidates) {
    const fp = fingerprint(token)
    try {
      let query = ''
      let allowance = null
      if (cfg.budgetUsd) {
        let budget
        try {
          budget = await budgetLeft(token, cfg.budgetUsd)
        } catch (err) {
          // Can't prove the key is under budget → don't spend on it.
          console.warn(`[apify] key ${fp}: could not read usage, skipping: ${err.message}`)
          lastError = err
          continue
        }
        if (budget.left < MIN_RUN_USD) {
          await markCapped(token, budget)
          lastError = new ApifyError('budget cap reached', { kind: 'exhausted' })
          continue
        }
        allowance = Math.floor(budget.left * 100) / 100
        query = `?maxTotalChargeUsd=${allowance}`
      }
      const json = await call(token, `/acts/${encodeURIComponent(actorId)}/runs${query}`, {
        method: 'POST',
        body: input,
      })
      if (allowance != null) reservations.set(json.data.id, { fp, usd: allowance })
      await recordRunStarted(fp)
      return { fingerprint: fp, runId: json.data.id, datasetId: json.data.defaultDatasetId }
    } catch (err) {
      if (!(err instanceof ApifyError)) throw err
      lastError = err
      if (err.kind === 'exhausted') await markExhausted(token, err.message)
      else if (err.kind === 'invalid') await markInvalid(token, err.message)
      else if (err.kind === 'fatal') throw err
      else console.warn(`[apify] key ${fp} failed to start run, trying next: ${err.message}`)
    }
  }

  throw new PoolExhaustedError(lastError ? `All keys failed; last: ${lastError.message}` : undefined)
}

/* A successful start also proves the key is healthy, so clear any old verdict
   (e.g. an exhausted key whose cycle has rolled over). */
async function recordRunStarted(fp) {
  const { data } = await supabase.from('lead_source_keys').select('runs_count').eq('fingerprint', fp).maybeSingle()
  await saveKeyState(fp, {
    status: 'active',
    exhausted_until: null,
    last_error: null,
    last_used_at: new Date().toISOString(),
    runs_count: (data?.runs_count || 0) + 1,
  })
}

/* Block until the run reaches a terminal state. Apify holds each request open
   for up to 60s, so this is one cheap request a minute, not a busy loop. */
export async function waitForRun(fp, runId, { maxMinutes = 60 } = {}) {
  const token = tokenFor(fp)
  if (!token) throw new ApifyError(`token ${fp} is no longer configured`, { kind: 'fatal' })

  const capped = Boolean(poolOfFingerprint(fp)?.budgetUsd)
  const deadline = Date.now() + maxMinutes * 60_000
  while (Date.now() < deadline) {
    let run
    try {
      run = (await call(token, `/actor-runs/${runId}?waitForFinish=60`)).data
    } catch (err) {
      if (err instanceof ApifyError && err.kind === 'retry') {
        await new Promise((r) => setTimeout(r, 5000))
        continue
      }
      throw err
    }
    // A run resumed after a restart: hold its allowance against the key again.
    if (capped && !TERMINAL.has(run.status) && !reservations.has(runId)) {
      const usd = Number(run.options?.maxTotalChargeUsd)
      if (usd > 0) reservations.set(runId, { fp, usd })
    }
    if (TERMINAL.has(run.status)) {
      reservations.delete(runId)
      if (capped) await recordSpend(fp, run)
      return {
        status: run.status,
        statusMessage: run.statusMessage || '',
        datasetId: run.defaultDatasetId,
        // A run that died because the account ran out of credit mid-way.
        outOfCredit: run.status !== 'SUCCEEDED' && LIMIT_PATTERN.test(run.statusMessage || ''),
        token,
      }
    }
  }
  throw new ApifyError(`run ${runId} still not finished after ${maxMinutes} minutes`, { kind: 'fatal' })
}

/* Run an actor to completion on the key pool, carrying on with the next key
   whenever one runs out of credit part-way through.

   `input` is a function (async ok) called before each attempt, so a retry can
   ask only for what the previous attempt didn't get; returning null ends the
   loop early. `onItems(items)` receives each finished run's items — including
   a run that died of credit, whose items are already paid for. `onStart` sees
   { fingerprint, runId } of every run so the caller can persist it, and
   `resume` picks up such a run after a restart instead of starting a new one.
   Returns the final run's { status, statusMessage }, or null when `input`
   ended the loop before any run. On a capped pool a key that reaches its
   budget during a run is handed over the same way as one out of credit. */
export async function runToCompletion(actorId, input, { resume = null, onStart, onItems, maxItems = 5000, pool = 'default' } = {}) {
  const cfg = poolConfig(pool)
  const burned = new Set()
  let current = resume
  let last = null

  for (;;) {
    if (!current) {
      const body = await input()
      if (!body) return last
      let started
      try {
        started = await startRun(body, { skip: burned, actorId, pool: cfg.name })
      } catch (err) {
        // Every Apify key is out of credit: HarvestAPI's own actors can carry
        // on against HarvestAPI directly (lib/harvestDirect.js).
        if (err instanceof PoolExhaustedError && directKind(actorId) && isDirectConfigured()) {
          return runDirectFallback(actorId, body, { onStart, onItems, maxItems })
        }
        throw err
      }
      current = { fingerprint: started.fingerprint, runId: started.runId }
      if (onStart) await onStart(current)
    }

    const run = await waitForRun(current.fingerprint, current.runId)
    const items = run.datasetId ? await fetchItems(current.fingerprint, run.datasetId, { limit: maxItems }) : []
    if (onItems) await onItems(items)
    last = { status: run.status, statusMessage: run.statusMessage }

    if (run.outOfCredit) {
      await markExhausted(run.token, run.statusMessage)
    } else if (cfg.budgetUsd) {
      // The run may have stopped at its maxTotalChargeUsd. If the key is now
      // at its cap, let `input` decide whether the next key should carry on.
      let budget = null
      try {
        budget = await budgetLeft(run.token, cfg.budgetUsd)
      } catch (err) {
        console.warn(`[apify] key ${current.fingerprint}: could not read usage after run: ${err.message}`)
      }
      if (budget && budget.left >= MIN_RUN_USD) return last
      if (budget) await markCapped(run.token, budget)
    } else {
      return last
    }
    burned.add(current.fingerprint)
    current = null
  }
}

/* Same contract as an Apify run: items go to onItems, returns { status }.
   Errors come back as the Apify kinds callers already handle. */
async function runDirectFallback(actorId, body, { onStart, onItems, maxItems }) {
  console.warn(`[apify] all keys exhausted for ${actorId}; using HarvestAPI directly`)
  // No Apify run to resume after a restart: the caller then starts over from
  // its own progress (last page / count) instead of waiting on an old run.
  if (onStart) await onStart({ fingerprint: 'harvestapi-direct', runId: null })
  try {
    await runDirect(actorId, body, { onItems, maxItems })
    return { status: 'SUCCEEDED', statusMessage: '' }
  } catch (err) {
    if (err instanceof HarvestExhausted) throw new PoolExhaustedError('Apify and HarvestAPI keys are all out of credit')
    if (err instanceof HarvestRequestError) {
      throw new ApifyError(`harvestapi: ${err.message}`, { kind: err.status === 400 ? 'fatal' : 'retry', status: err.status })
    }
    throw err
  }
}

/* Every item in the run's dataset, paged. */
export async function fetchItems(fp, datasetId, { limit = 5000 } = {}) {
  const token = tokenFor(fp)
  if (!token) throw new ApifyError(`token ${fp} is no longer configured`, { kind: 'fatal' })

  const items = []
  const page = 1000
  while (items.length < limit) {
    const json = await fetch(
      `${API}/datasets/${datasetId}/items?clean=true&format=json&offset=${items.length}&limit=${Math.min(page, limit - items.length)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    ).then(async (res) => {
      const body = await res.json().catch(() => null)
      if (!res.ok) throw classify(res.status, body)
      return body
    })
    if (!Array.isArray(json) || json.length === 0) break
    items.push(...json)
    if (json.length < page) break
  }
  return items
}

/* Health of every configured key in every pool, for the admin view.
   Fingerprints only. spentUsd30d is our own ledger (capped pools only). */
export async function keyPoolStatus() {
  const entries = POOLS.flatMap((pool) => {
    const cfg = poolConfig(pool)
    return cfg.tokens.map((t, i) => ({ pool, budgetUsd: cfg.budgetUsd, position: i + 1, fp: fingerprint(t) }))
  })
  const fps = [...new Set(entries.map((e) => e.fp))]
  const { data, error } = await supabase.from('lead_source_keys').select('*').in('fingerprint', fps)
  if (error) throw error
  const byFp = new Map((data || []).map((r) => [r.fingerprint, r]))

  const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const { data: spend } = await supabase.from('apify_key_spend').select('fingerprint, usd').in('fingerprint', fps).gte('finished_at', since)
  const spent = new Map()
  for (const r of spend || []) spent.set(r.fingerprint, (spent.get(r.fingerprint) || 0) + (Number(r.usd) || 0))

  const now = Date.now()
  return entries.map(({ pool, budgetUsd, position, fp }) => {
    const row = byFp.get(fp)
    const recovered = row?.status === 'exhausted' && row.exhausted_until && new Date(row.exhausted_until).getTime() <= now
    return {
      pool,
      position,
      budgetUsd,
      spentUsd30d: budgetUsd ? Math.round((spent.get(fp) || 0) * 100) / 100 : null,
      fingerprint: fp,
      status: !row || recovered ? 'active' : row.status,
      exhaustedUntil: recovered ? null : row?.exhausted_until || null,
      lastError: row?.last_error || null,
      lastUsedAt: row?.last_used_at || null,
      runsCount: row?.runs_count || 0,
    }
  })
}

export async function resetKey(fp) {
  await saveKeyState(fp, { status: 'active', exhausted_until: null, last_error: null })
}
