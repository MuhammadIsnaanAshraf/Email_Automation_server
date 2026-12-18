import { supabase } from '../lib/supabase.js'
import { encrypt, decrypt } from '../lib/crypto.js'
import { refreshAccessToken } from '../lib/google.js'
import { GMAIL_SEND_SCOPE, GMAIL_READ_SCOPE } from '../config/env.js'

/* The Gmail-sending grant for a user. Tokens are encrypted at rest; the rest of
   the app reads `status` to know whether the connection is healthy. */

export async function saveConnection(userId, tokens) {
  console.log("🚀 ~ saveConnection ~ userId:", userId)
  console.log("🚀 ~ saveConnection ~ tokens:", tokens)
  const scopes = tokens.scope ? tokens.scope.split(' ') : 
                 tokens.scopes ? tokens.scopes : []
  console.log("🚀 ~ saveConnection ~ scopes:", scopes)

  // Google only returns a refresh_token on the first consent (or when we force
  // prompt=consent). Never overwrite a stored one with null.
  const row = {
    user_id: userId,
    access_token: encrypt(tokens.access_token),
    token_expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() :
                  tokens.expires_at ? new Date(tokens.expires_at * 1000).toISOString() : null,
    scopes,
    status: 'connected',
    last_error: null,
    updated_at: new Date().toISOString(),
  }
  if (tokens.refresh_token) {
    row.refresh_token = encrypt(tokens.refresh_token)
    // When Google issued it: while the OAuth app is in Testing mode the token
    // dies after 7 days, and the send-alert function reminds on day 6.
    row.refresh_token_at = new Date().toISOString()
  }

  let { error } = await supabase
    .from('google_connections')
    .upsert(row, { onConflict: 'user_id' })
  // Before migration 20240205000000_alert_hub.sql runs the column is missing:
  // save the connection without it rather than fail the Gmail sign-in.
  if (error && row.refresh_token_at && /refresh_token_at/.test(`${error.message} ${error.details ?? ''}`)) {
    delete row.refresh_token_at
    ;({ error } = await supabase.from('google_connections').upsert(row, { onConflict: 'user_id' }))
  }
    console.log("🚀 ~ saveConnection ~ error:", error)
  if (error) throw error
}

export async function getConnection(userId) {
  const { data, error } = await supabase
    .from('google_connections')
    .select('*')
    .eq('user_id', userId)
    .single()
  if (error) return null
  return data
}

/* Public-facing view of the connection — safe to send to the frontend. Never
   includes the tokens themselves. This is what powers the "reconnect" prompt.

   The two capabilities are reported separately on purpose. gmail.readonly was
   added after launch, so an account connected before then can still send
   perfectly well — it just cannot have its bounces detected, because that means
   reading the delivery-failure notices Gmail files in its own mailbox. Blocking
   such an account from sending would be a worse outcome than sending without
   bounce tracking, so `needsReconnect` stays tied to sending and
   `bounceTrackingAvailable` carries the softer prompt. */
export function toPublicStatus(connection) {
  if (!connection) {
    return {
      status: 'disconnected',
      canSendEmail: false,
      canDetectBounces: false,
      bounceTrackingAvailable: false,
      needsReconnect: true,
      needsReconnectForBounces: true,
    }
  }
  const connected = connection.status === 'connected'
  const canSendEmail = connected && connection.scopes?.includes(GMAIL_SEND_SCOPE)
  const canDetectBounces = connected && connection.scopes?.includes(GMAIL_READ_SCOPE)

  return {
    status: connection.status,
    canSendEmail,
    canDetectBounces,
    bounceTrackingAvailable: canDetectBounces,
    needsReconnect: !connected || !canSendEmail,
    // Sending still works; only bounce detection is dark. The UI shows this as
    // a notice rather than a blocker.
    needsReconnectForBounces: canSendEmail && !canDetectBounces,
    scopes: connection.scopes || [],
    connectedAt: connection.connected_at,
    lastError: connection.last_error || null,
  }
}

async function markStatus(userId, status, lastError = null) {
  await supabase
    .from('google_connections')
    .update({ status, last_error: lastError, updated_at: new Date().toISOString() })
    .eq('user_id', userId)
}

/* Return a valid Gmail access token for the user, refreshing if needed.
   This is the function the email-sending module will call. If the
   grant is gone, we mark the connection so the UI can prompt a reconnect
   instead of the send failing silently later.

   Returns { accessToken } on success, or { error, needsReconnect } on failure. */
export async function getValidAccessToken(userId) {
  const connection = await getConnection(userId)
  if (!connection) {
    return { error: 'no_connection', needsReconnect: true }
  }

  // Still-valid access token (60s safety margin)? Use it.
  const expiry = connection.token_expiry ? new Date(connection.token_expiry).getTime() : 0
  if (connection.access_token && expiry - 60_000 > Date.now()) {
    return { accessToken: decrypt(connection.access_token) }
  }

  const refreshToken = decrypt(connection.refresh_token)
  console.log("🚀 ~ getValidAccessToken ~ refreshToken:", refreshToken)
  if (!refreshToken) {
    await markStatus(userId, 'expired', 'No refresh token on file; user must reconnect.')
    return { error: 'no_refresh_token', needsReconnect: true }
  }

  try {
    const credentials = await refreshAccessToken(refreshToken)
    await saveConnection(userId, { ...credentials, refresh_token: undefined })
    return { accessToken: credentials.access_token }
  } catch (err) {
    const code = err?.response?.data?.error
    // invalid_grant → the user revoked access or the token expired: reconnect
    // is genuinely required. A network_error never reached Google at all, so
    // it says nothing about the grant — leave the connection's status alone
    // and let the caller retry later instead of wrongly prompting reconnect.
    if (code === 'network_error') {
      return { error: 'network_error', needsReconnect: false }
    }
    const revoked = code === 'invalid_grant'
    await markStatus(userId, revoked ? 'revoked' : 'error', err?.response?.data?.error_description || err.message)
    return { error: revoked ? 'revoked' : 'refresh_failed', needsReconnect: true }
  }
}