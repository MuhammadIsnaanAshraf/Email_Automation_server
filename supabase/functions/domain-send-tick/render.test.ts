// deno test backend/supabase/functions/domain-send-tick/render.test.ts
// The shared template engine — what the admin previews is what gets sent.
import { assertEquals } from 'jsr:@std/assert@1'
import { renderTemplate, requiredVariables, htmlToText } from '../_shared/domainTemplate.js'
import { classify, formatFrom } from './resend.ts'

Deno.test('fills variables, case/space-insensitive, with fallbacks', () => {
  const r = renderTemplate(
    { subject: 'Hi {{First Name}}', body: 'Love your {{ niche | content }} videos, @{{username}}', format: 'text' },
    { first_name: 'Ana', username: 'ana.k' },
  )
  assertEquals(r.subject, 'Hi Ana')
  assertEquals(r.text, 'Love your content videos, @ana.k')
  assertEquals(r.html, null)
  assertEquals(r.missing, [])
})

Deno.test('reports variables without a value and no fallback', () => {
  const r = renderTemplate({ subject: 'x', body: '{{username}} {{category|y}}', format: 'text' }, {})
  assertEquals(r.missing, ['username'])
  assertEquals(requiredVariables('x', '{{username}} {{category|y}}'), ['username'])
})

Deno.test('HTML-escapes sheet values in HTML templates', () => {
  const r = renderTemplate({ subject: 'a', body: '<p>{{name}}</p>', format: 'html' }, { name: '<script>x</script>' })
  assertEquals(r.html!.includes('&lt;script&gt;x&lt;/script&gt;'), true)
  assertEquals(r.html!.includes('<script>'), false)
})

Deno.test('subject never contains line breaks', () => {
  const r = renderTemplate({ subject: 'Hi {{name}}', body: 'b', format: 'text' }, { name: 'A\r\nBcc: x@y.z' })
  assertEquals(r.subject, 'Hi A Bcc: x@y.z')
})

Deno.test('html → text keeps links and paragraphs', () => {
  assertEquals(htmlToText('<p>Hello</p><p>See <a href="https://a.com">this</a></p>'), 'Hello\n\nSee this (https://a.com)')
})

Deno.test('error classification', () => {
  assertEquals(classify(422, { name: 'validation_error', message: 'bad to' }, null).kind, 'permanent')
  assertEquals(classify(403, { name: 'validation_error', message: 'domain not verified' }, null).kind, 'account')
  assertEquals(classify(500, null, null).kind, 'transient')
  const t = classify(429, { name: 'rate_limit_exceeded' }, '1')
  assertEquals(t.kind === 'throttled' && !t.stopTick, true)
  const q = classify(429, { name: 'daily_quota_exceeded' }, null)
  assertEquals(q.kind === 'throttled' && q.stopTick, true)
  assertEquals(formatFrom('Acme, Inc', 'hi@a.com'), '"Acme, Inc" <hi@a.com>')
})
