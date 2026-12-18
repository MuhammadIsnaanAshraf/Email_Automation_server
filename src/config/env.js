import dotenv from 'dotenv'

dotenv.config()

/* Read + validate environment once at startup. If a required variable is missing
   we fail loudly here rather than deep inside a request later. */
function required(name) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}. See backend/.env.example`)
  }
  return value
}

export const env = {
  port: Number(process.env.PORT || 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd: (process.env.NODE_ENV || 'development') === 'production',

  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:5173',
  adminUrl: process.env.ADMIN_URL || 'http://localhost:5174',
  backendUrl: process.env.BACKEND_URL || 'http://localhost:4000',

  google: {
    clientId: required('GOOGLE_CLIENT_ID'),
    clientSecret: required('GOOGLE_CLIENT_SECRET'),
    get redirectUri() {
      return `${env.backendUrl}/auth/google/callback`
    },
  },

  supabase: {
    url: required('SUPABASE_URL'),
    serviceRoleKey: required('SUPABASE_SERVICE_ROLE_KEY'),
  },

  tokenEncryptionKey: required('TOKEN_ENCRYPTION_KEY'),
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS || 30),

  /* Only used by inbox-placement tests, so a Gmail test email carries the same
     open pixel / click links a real campaign send does (they affect which tab
     Gmail picks). Same defaults as the send-tick / track Edge Functions. */
  tracking: {
    secret: process.env.TRACKING_SECRET || process.env.TOKEN_ENCRYPTION_KEY || '',
    baseUrl: (
      process.env.TRACKING_BASE_URL ||
      `${String(process.env.SUPABASE_URL || '').replace(/\/+$/, '')}/functions/v1/track`
    ).replace(/\/+$/, ''),
  },

  sending: {
    // Platform-wide fallback gap between two consecutive emails, in seconds.
    // Used when a campaign carries no explicit frequency AND the account has
    // no per-user override (user_settings.send_gap_seconds). 120s matches the
    // "1 every 2 minutes" that used to be hardcoded in the frontend, so
    // existing behaviour is unchanged until someone configures otherwise.
    defaultGapSeconds: clampGapSeconds(process.env.SEND_DEFAULT_GAP_SECONDS, 120),
  },

  leads: {
    // Provider API tokens, tried in order. When one hits its monthly limit the
    // next is used for the same search. Optional: with none set, the lead
    // finder reports itself unavailable and everything else runs normally.
    apifyTokens: (process.env.APIFY_TOKENS || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    actorId: process.env.APIFY_LEADS_ACTOR_ID || 'T1XDXWc1L92AfIJtd',
    maxPerSearch: Math.max(1, Math.min(Number(process.env.LEADS_MAX_PER_SEARCH) || 500, 5000)),
  },

  creators: {
    // TikTok Shop creator discovery: market, keyword, sales (GMV).
    discoveryActorId: process.env.APIFY_CREATORS_ACTOR_ID || 'lergassy~tiktok-shop-creators-scraper',
    // Contact-email lookup by handle for creators discovery found without one.
    emailActorId: process.env.APIFY_CREATOR_EMAIL_ACTOR_ID || 'sPFBcsiarHy9ykU2b',
    // Ask discovery for the shop's own contact data (email etc.). Much pricier
    // per row and not available on the free Apify plan; the email stage finds
    // most addresses anyway.
    discoveryWithContacts: process.env.CREATORS_DISCOVERY_WITH_CONTACTS === 'true',
    maxPerKeyword: Math.max(1, Math.min(Number(process.env.CREATORS_MAX_PER_KEYWORD) || 100, 1000)),
  },

  agencyFinder: {
    // B2B contact database (people + company firmographics + verified email),
    // filtered by company industry/keywords, seniority, function and location.
    actorId: process.env.APIFY_AGENCY_FINDER_ACTOR_ID || 'code_crafter~leads-finder',
    maxPerSearch: Math.max(1, Math.min(Number(process.env.AGENCY_FINDER_MAX_PER_SEARCH) || 500, 5000)),
  },

  recruiters: {
    // Live LinkedIn people search + per-profile email search (SMTP-checked).
    actorId: process.env.APIFY_RECRUITERS_ACTOR_ID || 'harvestapi~linkedin-profile-search',
    // LinkedIn serves at most 2,500 results per query.
    maxPerSearch: Math.max(1, Math.min(Number(process.env.RECRUITERS_MAX_PER_SEARCH) || 250, 2500)),
  },

  apify: {
    // Dedicated key pools for the company → people flow, each key capped at
    // keyBudgetUsd per Apify billing cycle (see lib/apify.js, "Budget").
    companyTokens: (process.env.APIFY_COMPANY_TOKENS || '').split(',').map((t) => t.trim()).filter(Boolean),
    peopleTokens: (process.env.APIFY_PEOPLE_TOKENS || '').split(',').map((t) => t.trim()).filter(Boolean),
    keyBudgetUsd: Math.max(0.5, Number(process.env.APIFY_KEY_BUDGET_USD) || 4.5),
  },

  harvest: {
    // HarvestAPI keys (https://harvestapi.io), comma-separated, tried in
    // order. Used ONLY when every Apify key for a HarvestAPI actor is out of
    // credit (lib/harvestDirect.js). Empty = no fallback.
    keys: (process.env.HARVESTAPI_KEYS || process.env.HARVESTAPI_KEY || '')
      .split(',').map((t) => t.trim()).filter(Boolean),
  },

  emailVerify: {
    // Separate Apify key(s) for the mailbox verifier, tried in order.
    tokens: (process.env.APIFY_VERIFY_TOKENS || process.env.APIFY_VERIFY_TOKEN || '')
      .split(',').map((t) => t.trim()).filter(Boolean),
    actorId: process.env.APIFY_VERIFY_ACTOR_ID || 'j4YDbwiXnPFzYeF5w',
    // Addresses per actor run (progress is saved after each batch).
    batchSize: Math.max(10, Math.min(Number(process.env.EMAIL_VERIFY_BATCH) || 500, 5000)),
    // Most addresses one job may check (one campaign selection).
    maxPerJob: Math.max(1, Math.min(Number(process.env.EMAIL_VERIFY_MAX_PER_JOB) || 10000, 50000)),
    // A cached result older than this is checked again when asked.
    cacheDays: Math.max(1, Number(process.env.EMAIL_VERIFY_CACHE_DAYS) || 30),
  },

  companySearch: {
    // Step 1: LinkedIn company search (keyword + location + size + industry).
    actorId: process.env.APIFY_COMPANY_SEARCH_ACTOR_ID || 'harvestapi~linkedin-company-search',
    // Step 2: people at the chosen companies (live LinkedIn search + email).
    peopleActorId: process.env.APIFY_COMPANY_PEOPLE_ACTOR_ID || 'harvestapi~linkedin-profile-search',
    // LinkedIn serves at most 1,000 companies per query.
    maxCompanies: Math.max(1, Math.min(Number(process.env.COMPANY_SEARCH_MAX_COMPANIES) || 200, 1000)),
    maxPerCompany: Math.max(1, Math.min(Number(process.env.COMPANY_SEARCH_MAX_PER_COMPANY) || 10, 50)),
  },

  pipeline: {
    // Agency → HR pipeline. Reuses agencyFinder.actorId (agencies) and
    // recruiters.actorId (people at those agencies).
    maxAgencies: Math.max(1, Math.min(Number(process.env.AGENCY_PIPELINE_MAX_AGENCIES) || 200, 2000)),
    maxPerCompany: Math.max(1, Math.min(Number(process.env.AGENCY_PIPELINE_MAX_PER_COMPANY) || 10, 50)),
  },

  agency: {
    // Sub-account limit a newly signed-up agency starts with. Admins change it
    // per agency afterwards (agencies.max_sub_accounts).
    defaultMaxSubAccounts: Math.max(0, Math.min(Number(process.env.AGENCY_DEFAULT_MAX_SUB_ACCOUNTS) || 5, 1000)),
  },

  resend: {
    // Domain sender (Resend). Optional: with no key / domain the "Domain
    // Sender" page reports itself not configured and nothing else changes.
    // The real sends happen in the domain-send-tick Edge Function, which needs
    // the same RESEND_API_KEY + RESEND_FROM_DOMAIN set as Supabase secrets; the
    // backend uses the key only for test emails and the domain status check.
    apiKey: (process.env.RESEND_API_KEY || '').trim(),
    // The verified sending domain. Every "from" address is <local>@<this>, so
    // a campaign can never send as any other domain.
    fromDomain: (process.env.RESEND_FROM_DOMAIN || '').trim().toLowerCase(),
    defaultFromName: (process.env.RESEND_DEFAULT_FROM_NAME || '').trim(),
    defaultFromLocal: (process.env.RESEND_DEFAULT_FROM_LOCAL || 'hello').trim().toLowerCase(),
    defaultReplyTo: (process.env.RESEND_DEFAULT_REPLY_TO || '').trim(),
    defaultGapSeconds: clampGapSeconds(process.env.DOMAIN_SEND_DEFAULT_GAP_SECONDS, 60),
    defaultDailyLimit: Math.max(1, Math.min(Number(process.env.DOMAIN_SEND_DEFAULT_DAILY_LIMIT) || 1000, 1_000_000)),
    get configured() {
      return Boolean(env.resend.apiKey && env.resend.fromDomain)
    },
  },

  keepalive: {
    // Per-IP throttle on the public GET /keepalive route. It exists only so an
    // external daily cron keeps the Supabase project awake; these bounds leave
    // plenty of room for that while stopping anyone who finds it from spamming
    // the database.
    windowMs: Math.max(1000, Number(process.env.KEEPALIVE_RATE_WINDOW_MS) || 60_000),
    max: Math.max(1, Number(process.env.KEEPALIVE_RATE_MAX) || 10),
  },
}

/* Keep any gap (env or per-user) inside the same sane window the DB check
   constraint enforces: at least 1s, at most 24h. A junk/absent env value
   falls back to `fallback` rather than silently becoming NaN and producing
   Invalid Date send times downstream. */
export function clampGapSeconds(value, fallback = 120) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(Math.floor(n), 86400)
}

/* The single OAuth scope set we request. Login (identity), Gmail send and
   Gmail read are granted together in one consent screen.

   gmail.readonly is what makes bounce and block detection possible at all.
   Gmail's send API returns 200 for practically every message — it accepts the
   mail and only learns it was refused when the receiving server says so, and
   that refusal arrives as a delivery-status notice in the SENDER's own
   mailbox. Without read access there is no way to know a message bounced, only
   ways to guess, and a wrong guess suppresses a real customer permanently.

   Accounts connected before this scope was added keep working for sending; the
   bounce scanner records 'missing_scope' against them and the app prompts a
   reconnect. See GMAIL_READ_SCOPE below. */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'
export const GMAIL_READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'

export const GOOGLE_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  GMAIL_SEND_SCOPE,
  GMAIL_READ_SCOPE,
]

export const SESSION_COOKIE = 'fs_session'
