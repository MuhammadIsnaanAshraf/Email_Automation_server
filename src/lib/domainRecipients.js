import { normalizeToken } from './domainTemplate.js'

/* Domain sender — sheet → recipients.

   A sheet has an email column plus any of: name, username / handle,
   category / niche, profile link — and any other columns the admin wants to
   use. Every column becomes a {{variable}} named after its header; the
   recognised ones also get stable canonical names (and aliases) so templates
   don't depend on how a particular sheet happened to label them.

   Validation is strict on purpose (this feeds a real send):
     • the email must be a single, well-formed address,
     • a repeated address is kept once — later copies are flagged invalid and
       never emailed, so nobody receives the same campaign twice. */

export const CANONICAL_FIELDS = ['email', 'name', 'username', 'category', 'profile_link']

const FIELD_SYNONYMS = {
  email: ['email', 'e mail', 'email address', 'mail', 'email id', 'contact email', 'business email', 'work email', 'recipient', 'recipient email'],
  name: ['name', 'full name', 'contact name', 'creator name', 'person', 'first name', 'display name', 'influencer name'],
  username: ['username', 'user name', 'handle', 'user', 'user handle', 'tiktok handle', 'tiktok username', 'instagram handle', 'instagram username', 'ig handle', 'ig username', 'creator handle', 'account'],
  category: ['category', 'niche', 'industry', 'vertical', 'segment', 'genre', 'categories', 'niches', 'content category'],
  profile_link: ['profile link', 'profile', 'profile url', 'link', 'url', 'profile_link', 'tiktok link', 'tiktok url', 'instagram link', 'instagram url', 'social link', 'social url', 'channel url', 'channel link'],
}

// Canonical field → extra variable names that resolve to the same value.
const ALIASES = {
  category: ['niche'],
  profile_link: ['profile_url', 'profile'],
}

export const MAX_ROWS = 50_000
export const MAX_COLUMNS = 60
export const MAX_CELL = 2_000

export const ISSUE_LABELS = {
  missing_email: 'Missing email address',
  invalid_email: 'Email address is not valid',
  multiple_emails: 'Cell holds more than one address — use one per row',
  duplicate_email: 'Duplicate address (kept only the first time it appears)',
  profile_link_normalized: 'Profile link had no https:// — added',
  profile_link_not_url: 'Profile link does not look like a URL',
}

function normalizeHeader(h) {
  return String(h ?? '').trim().toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ')
}

/* Header index for each canonical field (first match wins, each column used
   once). → { email: 2, name: 0, username: null, … } */
export function suggestColumnMap(headers = []) {
  const normalized = headers.map(normalizeHeader)
  const used = new Set()
  const map = Object.fromEntries(CANONICAL_FIELDS.map((f) => [f, null]))
  for (const field of CANONICAL_FIELDS) {
    for (const synonym of FIELD_SYNONYMS[field]) {
      const idx = normalized.findIndex((h, i) => h === synonym && !used.has(i))
      if (idx !== -1) {
        map[field] = idx
        used.add(idx)
        break
      }
    }
  }
  // No exact header for email? Fall back to any header mentioning "email".
  if (map.email == null) {
    const idx = normalized.findIndex((h, i) => h.includes('email') && !used.has(i))
    if (idx !== -1) map.email = idx
  }
  return map
}

/* Accept a column map from the client as { field: index | null }, check every
   index is a real column and no column is used twice. */
export function sanitizeColumnMap(columnMap, headerCount) {
  const out = {}
  const used = new Set()
  for (const field of CANONICAL_FIELDS) {
    const raw = columnMap?.[field]
    if (raw === null || raw === undefined || raw === '') {
      out[field] = null
      continue
    }
    const idx = Number(raw)
    if (!Number.isInteger(idx) || idx < 0 || idx >= headerCount) {
      throw new Error(`The column chosen for "${field}" does not exist in this sheet.`)
    }
    if (used.has(idx)) throw new Error('The same column is mapped to two different fields.')
    used.add(idx)
    out[field] = idx
  }
  if (out.email == null) throw new Error('Choose which column holds the email address.')
  return out
}

/* Variable name for each column: its normalized header, or column_N. Two
   headers that normalize to the same name get _2, _3 … so none is lost. */
export function columnTokens(headers = []) {
  const seen = new Map()
  return headers.map((h, i) => {
    let base = normalizeToken(h) || `column_${i + 1}`
    if (/^\d/.test(base)) base = `col_${base}`
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    return n === 1 ? base : `${base}_${n}`
  })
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

function cleanCell(value) {
  if (value == null) return ''
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/ /g, ' ')
    .trim()
    .slice(0, MAX_CELL)
}

function cleanEmail(raw) {
  return cleanCell(raw)
    .replace(/^mailto:/i, '')
    .replace(/^<|>$/g, '')
    .trim()
}

function normalizeProfileLink(raw) {
  if (!raw) return { value: '', warning: null }
  if (/^https?:\/\//i.test(raw)) return { value: raw, warning: null }
  if (/^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(raw)) {
    return { value: `https://${raw}`, warning: 'profile_link_normalized' }
  }
  return { value: raw, warning: 'profile_link_not_url' }
}

/* The spreadsheet row number of each data row, as sent by the browser (it
   reads the file and knows where the header and blank lines were). Accepted
   only if it is one positive, strictly increasing integer per row; otherwise
   the usual layout is assumed — header on row 1, data from row 2. */
export function sanitizeLineNumbers(lineNumbers, rowCount) {
  if (Array.isArray(lineNumbers) && lineNumbers.length === rowCount) {
    let prev = 0
    const ok = lineNumbers.every((n) => {
      const good = Number.isInteger(n) && n > prev && n <= 10_000_000
      prev = n
      return good
    })
    if (ok) return lineNumbers
  }
  return Array.from({ length: rowCount }, (_, i) => i + 2)
}

/* Validate the whole sheet. rows: string[][] (data rows, header excluded).
   lineNumbers: spreadsheet row of each entry in `rows` (see above).
   → { recipients, tokens } where each recipient is ready to insert and
   `fields` is exactly the variable context the renderer will see. */
export function buildRecipients(headers, rows, columnMap, lineNumbers) {
  const lines = sanitizeLineNumbers(lineNumbers, rows.length)
  const tokens = columnTokens(headers)
  const seen = new Set()
  const recipients = []
  const allTokens = new Set()

  rows.forEach((row, i) => {
    const cells = headers.map((_, idx) => cleanCell(row?.[idx]))
    if (cells.every((c) => c === '')) return // fully empty line

    const get = (field) => (columnMap[field] == null ? '' : cells[columnMap[field]])
    const fields = {}
    cells.forEach((value, idx) => {
      if (value !== '') fields[tokens[idx]] = value
    })

    const errors = []
    const warnings = []

    const rawEmail = cleanEmail(get('email'))
    let email = rawEmail
    if (!rawEmail) errors.push('missing_email')
    else if (/[\s,;]/.test(rawEmail) && rawEmail.split(/[\s,;]+/).filter(Boolean).length > 1) errors.push('multiple_emails')
    else if (!isValidEmail(rawEmail)) errors.push('invalid_email')

    const normalizedEmail = rawEmail ? rawEmail.toLowerCase() : ''
    if (!errors.length) {
      if (seen.has(normalizedEmail)) errors.push('duplicate_email')
      else seen.add(normalizedEmail)
    }

    const name = get('name')
    const username = get('username').replace(/^@+/, '')
    const category = get('category')
    const profile = normalizeProfileLink(get('profile_link'))
    if (profile.warning) warnings.push(profile.warning)

    // Canonical names override a same-named header column.
    if (email) fields.email = email
    if (name) {
      fields.name = name
      fields.full_name = name
      const parts = name.split(/\s+/)
      fields.first_name = parts[0]
      if (parts.length > 1) fields.last_name = parts[parts.length - 1]
    }
    if (username) {
      fields.username = username
      fields.handle = `@${username}`
    }
    if (category) {
      fields.category = category
      for (const a of ALIASES.category) fields[a] = category
    }
    if (profile.value) {
      fields.profile_link = profile.value
      for (const a of ALIASES.profile_link) fields[a] = profile.value
    }
    if (email && email.includes('@')) fields.email_domain = email.split('@').pop().toLowerCase()

    Object.keys(fields).forEach((k) => allTokens.add(k))

    recipients.push({
      row_number: i + 1,
      sheet_row: lines[i],
      email: email || null,
      normalized_email: normalizedEmail || null,
      name: name || null,
      username: username || null,
      category: category || null,
      profile_link: profile.value || null,
      fields,
      is_valid: errors.length === 0,
      errors,
      warnings,
    })
  })

  // Canonical variables first (only those this sheet actually fills), then
  // every column's own name.
  const canonical = ['email', 'name', 'first_name', 'last_name', 'username', 'handle', 'category', 'niche', 'profile_link']
  const ordered = [...canonical.filter((t) => allTokens.has(t)), ...tokens.filter((t) => allTokens.has(t)), ...allTokens]
  return { recipients, tokens: [...new Set(ordered)] }
}
