// Run with:  deno test logic.test.ts
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts'
import { normalizeAlert, cooldownMinutes, reminderDue, composeEmail, MIN_COOLDOWN_MIN, type Alert } from './logic.ts'

Deno.test('a valid alert is normalised; the key is scoped to its source', () => {
  const a = normalizeAlert({ source: 'Data-API', title: 'Proxy out of bandwidth', key: 'proxy:scraping', severity: 'warning' }) as Alert
  assertEquals(a.source, 'data-api')
  assertEquals(a.key, 'data-api:proxy:scraping')
  assertEquals(a.severity, 'warning')
})

Deno.test('without a key, the title makes the key, so the same alert groups together', () => {
  const a = normalizeAlert({ source: 'coach', title: 'Coach build failed!' }) as Alert
  const b = normalizeAlert({ source: 'coach', title: 'Coach build failed!' }) as Alert
  assertEquals(a.key, 'coach:coach-build-failed')
  assertEquals(a.key, b.key)
})

Deno.test('bad input is refused', () => {
  assertEquals('error' in (normalizeAlert(null) as object), true)
  assertEquals('error' in (normalizeAlert({ source: 'coach' }) as object), true)
  assertEquals('error' in (normalizeAlert({ source: 'bad source!', title: 'x' }) as object), true)
})

Deno.test('unknown severity becomes error; header injection is stripped from the title', () => {
  const a = normalizeAlert({ source: 'coach', title: 'a\r\nBcc: x@y.z', severity: 'panic' }) as Alert
  assertEquals(a.severity, 'error')
  assertEquals(a.title.includes('\n'), false)
})

Deno.test('a caller cannot make the cooldown shorter than the minimum', () => {
  assertEquals(cooldownMinutes(1, 60), MIN_COOLDOWN_MIN)
  assertEquals(cooldownMinutes(null, 60), 60)
  assertEquals(cooldownMinutes(720, 60), 720)
})

Deno.test('reconnect reminder: due from day 6, expired from day 7', () => {
  const issued = '2026-12-01T00:00:00Z'
  const day = 86400_000
  const t0 = Date.parse(issued)
  assertEquals(reminderDue(issued, t0 + 5.9 * day, 6).due, false)
  assertEquals(reminderDue(issued, t0 + 6 * day, 6).due, true)
  assertEquals(reminderDue(issued, t0 + 6 * day, 6).expired, false)
  assertEquals(reminderDue(issued, t0 + 7.1 * day, 6).expired, true)
  assertEquals(reminderDue(null, t0, 6).due, false)
})

Deno.test('the email mentions repeats that were held back', () => {
  const a = normalizeAlert({ source: 'coach', title: 'Downloads failing', message: 'data API 502' }) as Alert
  const m = composeEmail(a, { heldBack: 4, heldSince: '2026-12-19T10:00:00Z', at: '2026-12-19T11:00:00Z' })
  assertEquals(m.subject, '🔴 [coach] Downloads failing')
  assertEquals(m.text.includes('4 more alerts like this'), true)
})
