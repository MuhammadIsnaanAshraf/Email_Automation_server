/* Row ranges — "send rows 10 to 40". Shared by the Gmail campaigns and the
   domain sender. Row numbers are SPREADSHEET rows (header usually on row 1),
   both ends optional and inclusive; { from: null, to: null } = whole list.

   `makeError(message)` lets each service throw its own error type (with the
   right HTTP status) without this file knowing about either. */

const MAX_ROW = 10_000_000

export function parseRowRange(fromRaw, toRaw, makeError = (m) => Object.assign(new Error(m), { status: 422 })) {
  const parse = (v, label) => {
    if (v === null || v === undefined || String(v).trim() === '') return null
    const n = Number(v)
    if (!Number.isInteger(n) || n < 1 || n > MAX_ROW) {
      throw makeError(`"${label}" must be a whole row number (1 or more).`)
    }
    return n
  }
  const from = parse(fromRaw, 'From row')
  const to = parse(toRaw, 'To row')
  if (from != null && to != null && to < from) {
    throw makeError(`"To row" (${to}) is before "From row" (${from}).`)
  }
  return { from, to }
}

export function hasRange(range) {
  return range != null && (range.from != null || range.to != null)
}

export function describeRange({ from, to } = {}) {
  if (from == null && to == null) return 'all rows'
  if (from != null && to != null) return from === to ? `row ${from}` : `rows ${from}–${to}`
  return from != null ? `rows ${from} to the end` : `rows up to ${to}`
}

/* Apply a range to a PostgREST query on a table with a `sheet_row` column. */
export function applyRowRange(query, range) {
  let q = query
  if (range?.from != null) q = q.gte('sheet_row', range.from)
  if (range?.to != null) q = q.lte('sheet_row', range.to)
  return q
}
