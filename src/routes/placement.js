import { Router } from 'express'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireActiveAccount } from '../middleware/accountStatus.js'
import { requireActiveSubscription } from '../middleware/subscription.js'
import {
  PlacementError,
  listSeeds,
  buildSeedConnectUrl,
  deleteSeed,
  createPlacementTest,
  listTests,
  getTest,
  recheckTest,
  deleteTest,
  placementSummary,
} from '../services/placement.js'

/* Inbox placement tests (which Gmail tab a template lands in), measured on
   seed inboxes the user connects read-only. Gmail-channel tests are open to
   every active account (they send from that account's own Gmail);
   domain-channel tests are admin-only — enforced in the service. */
const router = Router()
router.use(requireAuth, requireActiveAccount)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
router.param('id', (req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(404).json({ error: 'Not found.' })))

const channelOf = (v) => (v === 'domain' ? 'domain' : v === 'gmail' ? 'gmail' : null)

// ── Seeds ──
router.get('/seeds', async (req, res, next) => {
  try {
    res.json({ seeds: await listSeeds(req.user.id) })
  } catch (err) {
    next(err)
  }
})

router.post('/seeds/connect', async (req, res, next) => {
  try {
    res.json({ url: await buildSeedConnectUrl(req.user.id) })
  } catch (err) {
    next(err)
  }
})

router.post('/seeds/:id/reconnect', async (req, res, next) => {
  try {
    res.json({ url: await buildSeedConnectUrl(req.user.id, { seedId: req.params.id }) })
  } catch (err) {
    next(err)
  }
})

router.delete('/seeds/:id', async (req, res, next) => {
  try {
    await deleteSeed(req.user.id, req.params.id)
    res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

// ── Tests ──
router.get('/summary', async (req, res, next) => {
  try {
    const channel = channelOf(req.query.channel) || 'gmail'
    if (channel === 'domain' && req.user.role !== 'admin') return res.status(403).json({ error: 'Admins only.' })
    res.json({ channel, templates: await placementSummary(req.user.id, channel) })
  } catch (err) {
    next(err)
  }
})

router.get('/tests', async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 20))
    res.json(await listTests(req.user.id, { channel: channelOf(req.query.channel), page, pageSize }))
  } catch (err) {
    next(err)
  }
})

router.post('/tests', requireActiveSubscription, async (req, res, next) => {
  try {
    const test = await createPlacementTest(req.user, req.body || {})
    res.status(201).json({ test })
  } catch (err) {
    next(err)
  }
})

router.get('/tests/:id', async (req, res, next) => {
  try {
    res.json(await getTest(req.user.id, req.params.id))
  } catch (err) {
    next(err)
  }
})

router.post('/tests/:id/check', async (req, res, next) => {
  try {
    res.json(await recheckTest(req.user.id, req.params.id))
  } catch (err) {
    next(err)
  }
})

router.delete('/tests/:id', async (req, res, next) => {
  try {
    await deleteTest(req.user.id, req.params.id)
    res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

router.use((err, _req, res, _next) => {
  if (err instanceof PlacementError || err?.name === 'DomainError') {
    return res.status(err.status || 400).json({ error: err.message, code: err.code })
  }
  console.error('[placement] request failed:', err)
  res.status(500).json({ error: 'Something went wrong. Please try again.' })
})

export default router
