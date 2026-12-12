// ─────────────────────────────────────────────────────────────
// Zenviqo — Resend webhook (Supabase Edge Function, public)
//
// Receives Resend's delivery events for the domain sender and records what
// the receiving server did with each email:
//   email.delivered         → delivery_status 'delivered'
//   email.delivery_delayed  → 'delayed' (only while nothing final is known)
//   email.bounced           → 'bounced'   + address suppressed (permanent)
//   email.complained        → 'complained' + address suppressed
//   email.failed / email.suppressed → 'failed' (suppressed also suppresses)
//
// Security: every request must carry a valid Svix signature made with
// RESEND_WEBHOOK_SECRET (whsec_…) and a timestamp within 5 minutes; anything
// else is rejected before the body is even parsed. Redelivered events are
// safe: every write is idempotent and domain_send_events is keyed by svix-id.
//
// Setup: Resend dashboard → Webhooks → add
//   https://<PROJECT_REF>.supabase.co/functions/v1/resend-webhook
// with the events above, then `supabase secrets set RESEND_WEBHOOK_SECRET=whsec_…`
// Deploy: supabase functions deploy resend-webhook --no-verify-jwt
// ─────────────────────────────────────────────────────────────

import { createClient } from 'npm:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const WEBHOOK_SECRET = Deno.env.get('RESEND_WEBHOOK_SECRET') || ''
const TOLERANCE_SECONDS = 5 * 60

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE, {
  auth: { persistSession: false, autoRefreshToken: false },
})

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToBase64(bytes: ArrayBuffer): string {
  let s = ''
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b)
  return btoa(s)
}

function timingSafeEqual(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

let keyPromise: Promise<CryptoKey> | null = null
function getKey() {
  if (!keyPromise) {
    const raw = WEBHOOK_SECRET.startsWith('whsec_') ? WEBHOOK_SECRET.slice(6) : WEBHOOK_SECRET
    keyPromise = crypto.subtle.importKey('raw', base64ToBytes(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  }
  return keyPromise
}

export async function verifySvix(headers: Headers, body: string): Promise<boolean> {
  const id = headers.get('svix-id')
  const ts = headers.get('svix-timestamp')
  const sigHeader = headers.get('svix-signature')
  if (!id || !ts || !sigHeader || !WEBHOOK_SECRET) return false
  const tsNum = Number(ts)
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > TOLERANCE_SECONDS) return false

  const key = await getKey()
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`))
  const expected = bytesToBase64(mac)
  return sigHeader
    .split(' ')
    .map((part) => part.split(',')[1] || '')
    .some((sig) => timingSafeEqual(sig, expected))
}

// Final states outrank interim ones: a late "delayed" must never overwrite
// "bounced", and "delivered" never overwrites a complaint.
const RANK: Record<string, number> = { delayed: 1, delivered: 2, failed: 3, bounced: 4, complained: 5 }

/* Our send id, from the tags domain-send-tick puts on every email. Resend
   delivers tags as an object ({ send_id: "…" }) or as [{ name, value }]. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function sendIdFromTags(tags: unknown): string | null {
  let v: unknown = null
  if (Array.isArray(tags)) v = tags.find((t) => t?.name === 'send_id')?.value
  else if (tags && typeof tags === 'object') v = (tags as Record<string, unknown>).send_id
  return typeof v === 'string' && UUID_RE.test(v) ? v : null
}

function mapEvent(type: string, data: Record<string, any>) {
  switch (type) {
    case 'email.delivered':
      return { status: 'delivered', detail: null, suppress: null }
    case 'email.delivery_delayed':
      return { status: 'delayed', detail: null, suppress: null }
    case 'email.bounced': {
      const b = data?.bounce || {}
      const detail = [b.type, b.subType, b.message].filter(Boolean).join(' — ').slice(0, 500) || null
      // Suppress only on a PERMANENT bounce. "Transient" and "Undetermined"
      // (or no type at all) say nothing certain about the mailbox, and a false
      // suppression silently blocks a real person forever. If the address
      // really is dead, Resend suppresses it itself and the next attempt
      // arrives as email.suppressed — which does suppress.
      const permanent = /permanent|hard/i.test(String(b.type || ''))
      return { status: 'bounced', detail, suppress: permanent ? 'bounced' : null }
    }
    case 'email.complained':
      return { status: 'complained', detail: 'Recipient marked the email as spam', suppress: 'complained' }
    case 'email.failed':
      return { status: 'failed', detail: String(data?.failed?.reason || data?.reason || '').slice(0, 500) || null, suppress: null }
    case 'email.suppressed':
      return { status: 'failed', detail: 'Suppressed by Resend (earlier bounce or complaint)', suppress: 'bounced' }
    default:
      return null
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('method_not_allowed', { status: 405 })
  const body = await req.text()
  if (!(await verifySvix(req.headers, body))) {
    return new Response(JSON.stringify({ error: 'invalid_signature' }), { status: 401 })
  }

  let event: { type?: string; data?: Record<string, any> }
  try {
    event = JSON.parse(body)
  } catch {
    return new Response(JSON.stringify({ error: 'invalid_json' }), { status: 400 })
  }
  const type = String(event.type || '')
  const data = event.data || {}
  const resendId = data.email_id ? String(data.email_id) : null
  const eventId = req.headers.get('svix-id')!

  try {
    const cols = 'id, user_id, normalized_email, delivery_status'
    let { data: send } = resendId
      ? await supabase.from('domain_sends').select(cols).eq('resend_id', resendId).maybeSingle()
      : { data: null }
    // An event can beat the sender's own "sent" write (resend_id not stored
    // yet). The send_id tag still identifies the email, so nothing is lost —
    // a bounce in that window would otherwise never suppress the address.
    if (!send) {
      const tagged = sendIdFromTags(data.tags)
      if (tagged) {
        ;({ data: send } = await supabase.from('domain_sends').select(cols).eq('id', tagged).maybeSingle())
      }
    }

    // Apply first, record last: both steps are idempotent, so a failure part
    // way through is fixed by Resend's retry instead of being swallowed as a
    // "duplicate".
    const mapped = mapEvent(type, data)
    if (send && mapped) {
      if ((RANK[mapped.status] || 0) >= (RANK[send.delivery_status || ''] || 0)) {
        const { error } = await supabase
          .from('domain_sends')
          .update({ delivery_status: mapped.status, delivery_detail: mapped.detail, delivery_at: new Date().toISOString() })
          .eq('id', send.id)
        if (error) throw error
      }
      if (mapped.suppress) {
        const { error } = await supabase.from('domain_suppressions').upsert(
          { user_id: send.user_id, normalized_email: send.normalized_email, reason: mapped.suppress, detail: mapped.detail },
          { onConflict: 'user_id,normalized_email', ignoreDuplicates: true }
        )
        if (error) throw error
      }
    }

    const { error: insErr } = await supabase.from('domain_send_events').insert({
      id: eventId,
      send_id: send?.id ?? null,
      resend_id: resendId,
      type,
      payload: event,
    })
    if (insErr && insErr.code !== '23505') throw insErr
    return new Response(JSON.stringify({ ok: true, matched: !!send }))
  } catch (err) {
    console.error('[resend-webhook] failed', { type, resendId, err })
    // 500 → Resend retries later; the svix-id row was not committed if the
    // insert itself failed, and later steps are idempotent.
    return new Response(JSON.stringify({ error: 'internal' }), { status: 500 })
  }
})
