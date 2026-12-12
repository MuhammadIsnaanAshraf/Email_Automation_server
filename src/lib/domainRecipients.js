import { normalizeToken } from './domainTemplate.js'
import { buildContext } from './personalize.js'
import { ISSUE_LABELS as SHEET_ISSUE_LABELS } from './validateRecipients.js'

/* Domain sender — a shared sheet row → the variables a template can use.

   Sheets are the SAME lists the Gmail sender uses (recipient_lists /
   recipients): uploaded once, sendable through either channel. A row keeps
   its mapped columns (email, name, website) in their own fields and every
   other column in extra_data, keyed by the sheet's header.

   The context is built in two layers so one template renders the same in
   both senders:
     1. exactly what the Gmail sender sees (personalize.buildContext): email,
        name, full_name, first_name, last_name, website + every extra column;
     2. the domain extras: each key also under the domain's stricter variable
        name ("Followers (k)" → followers_k), plus username / handle,
        category / niche, profile_link / profile_url / profile and
        email_domain when the sheet has such columns.
   The result is snapshotted onto every outbox row, so preview == send. */

const FIELD_SYNONYMS = {
  username: ['username', 'user name', 'handle', 'user handle', 'tiktok handle', 'tiktok username', 'instagram handle', 'instagram username', 'ig handle', 'ig username', 'creator handle'],
  category: ['category', 'niche', 'industry', 'vertical', 'segment', 'genre', 'categories', 'niches', 'content category'],
  profile_link: ['profile link', 'profile', 'profile url', 'profile_link', 'tiktok link', 'tiktok url', 'instagram link', 'instagram url', 'social link', 'social url', 'channel url', 'channel link'],
}

// Canonical field → extra variable names that resolve to the same value.
const ALIASES = {
  category: ['niche'],
  profile_link: ['profile_url', 'profile'],
}

export const ISSUE_LABELS = {
  ...SHEET_ISSUE_LABELS,
  // Older domain-uploaded rows carried these codes.
  multiple_emails: 'Cell holds more than one address',
  profile_link_normalized: 'Profile link had no https:// — added',
  profile_link_not_url: 'Profile link does not look like a URL',
}

function normalizeHeader(h) {
  return String(h ?? '').trim().toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ')
}

/* The extra_data key each column is stored under (same rule as the uploader:
   the trimmed header, or column_N for a blank one). */
function columnLabels(headers = []) {
  return headers.map((h, i) => String(h ?? '').trim() || `column_${i + 1}`)
}

/* Which extra_data key holds the username / category / profile link of this
   sheet (null when the sheet has no such column). Computed once per sheet. */
export function sheetFieldKeys(list) {
  const headers = Array.isArray(list?.detected_headers) ? list.detected_headers : []
  const labels = columnLabels(headers)
  const normalized = headers.map(normalizeHeader)
  // Columns the uploader mapped to email / name / website aren't in extra_data.
  const mapped = new Set(
    Object.values(list?.column_map || {})
      .filter(Boolean)
      .map((h) => String(h).trim())
  )
  const used = new Set()
  const out = {}
  for (const [field, synonyms] of Object.entries(FIELD_SYNONYMS)) {
    out[field] = null
    for (const synonym of synonyms) {
      const idx = normalized.findIndex((h, i) => h === synonym && !used.has(i) && !mapped.has(labels[i]))
      if (idx !== -1) {
        out[field] = labels[idx]
        used.add(idx)
        break
      }
    }
  }
  return out
}

function normalizeProfileLink(raw) {
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw)) return raw
  if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(raw)) return `https://${raw}`
  return raw
}

/* recipient: a `recipients` row (email, name, company, extra_data).
   keys: sheetFieldKeys(list) — pass it in when building many rows. */
export function domainFields(recipient = {}, keys = {}) {
  const extra = recipient.extra_data && typeof recipient.extra_data === 'object' ? recipient.extra_data : {}
  const base = buildContext({
    email: recipient.email,
    name: recipient.name,
    website: recipient.website || recipient.company,
    extra,
  })

  const fields = {}
  const put = (key, value) => {
    if (value == null) return
    const v = String(value).trim()
    if (!v || !key) return
    fields[key] = v
  }
  // Layer 1: Gmail names (a template written for Gmail keeps working) …
  for (const [k, v] of Object.entries(base)) put(k, v)
  // … and the same values under the domain's variable names.
  for (const [k, v] of Object.entries(base)) {
    const dk = normalizeToken(k)
    if (dk && !(dk in fields)) put(dk, v)
  }

  // Layer 2: the canonical creator fields, when the sheet has those columns.
  // Only ADDS names: a variable the Gmail sender also knows keeps exactly the
  // Gmail value, so one template reads the same through both channels.
  const add = (key, value) => {
    if (!(key in fields)) put(key, value)
  }
  const cell = (label) => (label ? String(extra[label] ?? '').trim() : '')
  const username = cell(keys.username).replace(/^@+/, '')
  if (username) {
    add('username', username)
    add('handle', `@${username}`)
  }
  const category = cell(keys.category)
  if (category) {
    add('category', category)
    for (const a of ALIASES.category) add(a, category)
  }
  const profile = normalizeProfileLink(cell(keys.profile_link))
  if (profile) {
    add('profile_link', profile)
    for (const a of ALIASES.profile_link) add(a, profile)
  }
  const email = String(recipient.email || '')
  if (email.includes('@')) add('email_domain', email.split('@').pop().toLowerCase())

  return fields
}

/* Every variable a sheet's rows can fill (for the template pickers). */
export function sheetTokens(list) {
  const headers = Array.isArray(list?.detected_headers) ? list.detected_headers : []
  const sample = { email: 'a@b.co', name: 'A B', website: 'x', extra_data: {} }
  const mappedWebsite = list?.column_map?.website
  if (!mappedWebsite) delete sample.website
  if (!list?.column_map?.name) delete sample.name
  const mapped = new Set(Object.values(list?.column_map || {}).filter(Boolean).map((h) => String(h).trim()))
  columnLabels(headers).forEach((label) => {
    if (!mapped.has(label)) sample.extra_data[label] = 'x'
  })
  const keys = sheetFieldKeys(list)
  return Object.keys(domainFields(sample, keys)).filter((k) => /^[a-z0-9_]+$/.test(k))
}

const EMAIL_RE =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/

export function isValidEmail(value) {
  const s = String(value || '')
  if (s.length > 254) return false
  const at = s.lastIndexOf('@')
  if (at < 1 || at > 64) return false
  return EMAIL_RE.test(s)
}

/* ── Duplicate detection (chosen per campaign) ───────────────────────────
   The admin may pick ONE column to find duplicates by: the email address or
   any column of the sheet. No choice → no duplicate filter at all.

   Key format: 'email' | 'col:<extra_data label>' | 'name' | 'website'. */
export function dedupeColumns(list) {
  const headers = Array.isArray(list?.detected_headers) ? list.detected_headers : []
  const labels = columnLabels(headers)
  const map = list?.column_map || {}
  const trimmed = (h) => (h == null ? '' : String(h).trim())
  const out = [{ key: 'email', label: 'Email address' }]
  const seen = new Set(['email'])
  labels.forEach((label, i) => {
    const header = trimmed(headers[i]) || label
    let key
    if (header === trimmed(map.email)) return // already offered as "Email address"
    if (header === trimmed(map.cc) || header === trimmed(map.bcc)) return // not stored per row
    if (header === trimmed(map.name)) key = 'name'
    else if (header === trimmed(map.website)) key = 'website'
    else key = `col:${label}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ key, label: trimmed(headers[i]) || `Column ${i + 1} (no header)` })
  })
  return out
}

/* The comparable value of a row for that key ('' = blank, never a duplicate). */
export function dedupeValue(recipient, key) {
  let v
  if (key === 'email') v = recipient.normalized_email || recipient.email
  else if (key === 'name') v = recipient.name
  else if (key === 'website') v = recipient.website || recipient.company
  else if (String(key).startsWith('col:')) {
    const extra = recipient.extra_data && typeof recipient.extra_data === 'object' ? recipient.extra_data : {}
    v = extra[String(key).slice(4)]
  }
  return String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}
