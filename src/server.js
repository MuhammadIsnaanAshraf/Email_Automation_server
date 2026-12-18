import dns from 'node:dns'
import net from 'node:net'
import express from 'express'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import { env } from './config/env.js'

// Google's OAuth/Gmail endpoints resolve dual-stack (A + AAAA), and this host
// has no IPv6 route at all. `ipv4first` alone isn't enough: Node's "Happy
// Eyeballs" auto-family-selection (on by default since Node 18.13/19.4) still
// races a v6 attempt alongside v4, and when v6 is entirely unroutable (not
// just slow) that race can misfire and kill the whole connection attempt as
// ETIMEDOUT in under a second — confirmed by reproducing it directly against
// oauth2.googleapis.com. Disabling auto-family-selection makes every outbound
// connection just use the (now IPv4-first-ordered) address, which is reliable.
dns.setDefaultResultOrder('ipv4first')
net.setDefaultAutoSelectFamily(false)
import authRoutes from './routes/auth.js'
import listRoutes from './routes/lists.js'
import templateRoutes from './routes/templates.js'
import campaignRoutes from './routes/campaigns.js'
import adminRoutes from './routes/admin.js'
import subscriptionRoutes from './routes/subscriptions.js'
import settingsRoutes from './routes/settings.js'
import suppressionRoutes from './routes/suppressions.js'
import leadRoutes from './routes/leads.js'
import agencyRoutes from './routes/agency.js'
import keepaliveRoutes from './routes/keepalive.js'
import { resumeRunningSearches } from './services/leads.js'
import creatorRoutes from './routes/creators.js'
import { resumeRunningSearches as resumeCreatorSearches } from './services/creators.js'
import agencyFinderRoutes from './routes/agencyFinder.js'
import { resumeRunningSearches as resumeAgencyFinderSearches } from './services/agencyFinder.js'
import recruiterRoutes from './routes/recruiters.js'
import { resumeRunningSearches as resumeRecruiterSearches } from './services/recruiters.js'
import agencyPipelineRoutes from './routes/agencyPipeline.js'
import { resumeRunningPipelines } from './services/agencyPipeline.js'
import companySearchRoutes from './routes/companySearch.js'
import domainRoutes from './routes/domain.js'
import placementRoutes from './routes/placement.js'
import emailVerifyRoutes from './routes/emailVerify.js'
import { resumeVerifyJobs } from './services/emailVerify.js'
import { resumePlacementTests } from './services/placement.js'
import { resumeRunningSearches as resumeCompanySearches } from './services/companySearch.js'

const app = express()

app.set('trust proxy', 1)

// Two separate SPAs call this API (the main app and the admin console), each
// on its own origin/port — a single hardcoded `origin` here would silently
// CORS-block whichever one isn't listed (the browser fails the request
// before it's even sent, so it shows up downstream as an inexplicable auth
// failure, not a CORS error).
const ALLOWED_ORIGINS = [env.frontendUrl, env.adminUrl]
app.use(
  cors({
    origin: (origin, callback) => {
      // No Origin header (curl, server-to-server, same-origin) — allow.
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true)
      callback(new Error(`CORS: origin ${origin} not allowed`))
    },
    credentials: true,
  })
)
// Domain sender takes whole contact sheets as JSON (up to 50k rows), far past
// the 100kb default. Mounted BEFORE the global parser: the router checks admin
// auth first and only then parses with its own larger limit.
app.use('/domain', domainRoutes)
// Same reason: Gmail sheet uploads are large JSON bodies. The lists router
// authenticates first, then parses (big limit on /lists/upload only).
app.use('/lists', listRoutes)
app.use(express.json())
app.use(cookieParser())

app.get('/health', (_req, res) => res.json({ ok: true, service: 'zenviqo-backend' }))
app.use('/keepalive', keepaliveRoutes)

app.use('/auth', authRoutes)
app.use('/templates', templateRoutes)
app.use('/campaigns', campaignRoutes)
app.use('/admin', adminRoutes)
app.use('/subscriptions', subscriptionRoutes)
app.use('/settings', settingsRoutes)
app.use('/suppressions', suppressionRoutes)
app.use('/leads', leadRoutes)
app.use('/creators', creatorRoutes)
app.use('/agency-finder', agencyFinderRoutes)
app.use('/recruiters', recruiterRoutes)
app.use('/agency-pipeline', agencyPipelineRoutes)
app.use('/company-search', companySearchRoutes)
app.use('/agency', agencyRoutes)
app.use('/placement', placementRoutes)
app.use('/email-verify', emailVerifyRoutes)

app.use((err, _req, res, _next) => {
  console.error('[error]', err)
  res.status(500).json({ error: 'internal_error' })
})

app.listen(env.port, () => {
  console.log(`Zenviqo backend listening on ${env.backendUrl} (port ${env.port})`)
  // Lead searches run in this process; pick up any that were mid-flight when
  // it last stopped.
  resumeRunningSearches()
  resumeCreatorSearches()
  resumeAgencyFinderSearches()
  resumeRecruiterSearches()
  resumeRunningPipelines()
  resumeCompanySearches()
  // Inbox placement tests: finish sends and keep checking seed inboxes.
  resumePlacementTests().catch((err) => console.error('[placement] resume failed:', err))
  resumeVerifyJobs().catch((err) => console.error('[verify] resume failed:', err))
})