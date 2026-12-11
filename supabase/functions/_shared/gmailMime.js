// Gmail message bodies — shared by the send-tick Edge Function (Deno) and the
// backend (Node: inbox placement tests), so both build byte-identical MIME.
//
// A Gmail template has a format:
//   rich  the rich editor's HTML → one text/html part (the original behaviour,
//         kept byte-for-byte: 8bit, no plain-text part)
//   text  plain text             → one text/plain part
//   html  hand-written HTML      → multipart/alternative: generated plain text
//                                  + the HTML
import { htmlToText } from './domainTemplate.js'

export const GMAIL_FORMATS = ['rich', 'text', 'html']

export function normalizeGmailFormat(format) {
  return GMAIL_FORMATS.includes(format) ? format : 'rich'
}

/* The parts to send for a rendered body. html is what tracking instruments;
   a plain-text email has no html and is never instrumented. */
export function gmailParts(format, body) {
  const f = normalizeGmailFormat(format)
  const s = String(body ?? '')
  if (f === 'text') return { text: s }
  if (f === 'html') return { html: s, text: htmlToText(s) || ' ' }
  return { html: s }
}

function base64Wrapped(str) {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  }
  return (btoa(bin).match(/.{1,76}/g) || ['']).join('\r\n')
}

const crlf = (s) => String(s).replace(/\r\n?|\n/g, '\r\n')

function boundary() {
  const b = new Uint8Array(12)
  crypto.getRandomValues(b)
  return `zv_${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`
}

/* Content headers + body for { html?, text? }. Returns { headers, body }. */
export function mimeContent({ html, text }) {
  const hasHtml = html != null
  const hasText = text != null
  if (hasHtml && !hasText) {
    // Unchanged legacy shape for rich templates.
    return { headers: ['Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: 8bit'], body: html }
  }
  if (hasText && !hasHtml) {
    return {
      headers: ['Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64'],
      body: base64Wrapped(crlf(text)),
    }
  }
  const b = boundary()
  const body = [
    `--${b}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Wrapped(crlf(text)),
    `--${b}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Wrapped(html),
    `--${b}--`,
    '',
  ].join('\r\n')
  return { headers: [`Content-Type: multipart/alternative; boundary="${b}"`], body }
}
