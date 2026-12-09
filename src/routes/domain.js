import express, { Router } from 'express'
import { requireAuth, requireAdmin } from '../middleware/supabaseAuth.js'
import {
  DomainError,
  getDomainSettings,
  listDomainTemplates,
  getDomainTemplate,
  createDomainTemplate,
  updateDomainTemplate,
  deleteDomainTemplate,
  previewDomainTemplate,
  sendDomainTest,
  inspectSheet,
  createDomainList,
  listDomainLists,
  getDomainListRecipients,
  renameDomainList,
  deleteDomainList,
  listDomainSuppressions,
  addDomainSuppression,
  removeDomainSuppression,
  preflightDomainCampaign,
  createDomainCampaign,
  listDomainCampaigns,
  getDomainCampaign,
  getDomainCampaignSends,
  getDomainSendPreview,
  pauseDomainCampaign,
  resumeDomainCampaign,
  cancelDomainCampaign,
  deleteDomainCampaign,
} from '../services/domainSending.js'

/* Domain sender (Resend) — admin only.
   Sends from the platform's own domain, so it is never exposed to ordinary
   accounts. An agency acting as an account is forced to role 'user' by
   requireAuth, so it can't reach this either. */
const router = Router()
// Auth BEFORE the body parser, so an unauthenticated caller can never make the
// server read a 25 MB body. This router is mounted ahead of the global
// express.json() (see server.js), so it parses its own bodies.
router.use(requireAuth, requireAdmin, express.json({ limit: '25mb' }))

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

router.param('id', (req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(404).json({ error: 'not_found' })))
router.param('sendId', (req, res, next, id) => (UUID_RE.test(id) ? next() : res.status(404).json({ error: 'not_found' })))

function paging(q, max = 100, def = 50) {
  return {
    page: Math.max(1, parseInt(q.page, 10) || 1),
    pageSize: Math.min(max, Math.max(1, parseInt(q.pageSize, 10) || def)),
    search: typeof q.search === 'string' ? q.search.slice(0, 200) : '',
  }
}

/* Wrap a handler: DomainError → its status + message (+ details), anything
   else → the global 500 handler. */
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res)
  } catch (err) {
    if (err instanceof DomainError) {
      return res.status(err.status).json({ error: err.message, ...(err.details || {}) })
    }
    next(err)
  }
}

// ── Settings ──
router.get('/settings', handle(async (req, res) => {
  res.json(await getDomainSettings({ fresh: req.query.fresh === '1' }))
}))

// ── Templates ──
router.get('/templates', handle(async (req, res) => {
  res.json(await listDomainTemplates(req.user.id, paging(req.query, 200, 100)))
}))
router.post('/templates/preview', handle(async (req, res) => {
  res.json(await previewDomainTemplate(req.user.id, req.body || {}))
}))
router.post('/templates/test', handle(async (req, res) => {
  res.json(await sendDomainTest(req.user.id, req.body || {}))
}))
router.get('/templates/:id', handle(async (req, res) => {
  const template = await getDomainTemplate(req.user.id, req.params.id)
  if (!template) return res.status(404).json({ error: 'Template not found.' })
  res.json({ template })
}))
router.post('/templates', handle(async (req, res) => {
  res.status(201).json({ template: await createDomainTemplate(req.user.id, req.body || {}) })
}))
router.put('/templates/:id', handle(async (req, res) => {
  res.json({ template: await updateDomainTemplate(req.user.id, req.params.id, req.body || {}) })
}))
router.delete('/templates/:id', handle(async (req, res) => {
  await deleteDomainTemplate(req.user.id, req.params.id)
  res.json({ ok: true })
}))

// ── Contact sheets ──
router.post('/lists/inspect', handle(async (req, res) => {
  res.json(inspectSheet(req.body || {}))
}))
router.post('/lists', handle(async (req, res) => {
  res.status(201).json({ list: await createDomainList(req.user.id, req.body || {}) })
}))
router.get('/lists', handle(async (req, res) => {
  res.json(await listDomainLists(req.user.id, paging(req.query, 200, 50)))
}))
router.get('/lists/:id', handle(async (req, res) => {
  const filter = ['all', 'valid', 'invalid'].includes(req.query.filter) ? req.query.filter : 'all'
  res.json(await getDomainListRecipients(req.user.id, req.params.id, {
    ...paging(req.query, 200, 50),
    filter,
    rowFrom: req.query.rowFrom,
    rowTo: req.query.rowTo,
  }))
}))
router.patch('/lists/:id', handle(async (req, res) => {
  res.json({ list: await renameDomainList(req.user.id, req.params.id, req.body?.name) })
}))
router.delete('/lists/:id', handle(async (req, res) => {
  await deleteDomainList(req.user.id, req.params.id)
  res.json({ ok: true })
}))

// ── Suppressions ──
router.get('/suppressions', handle(async (req, res) => {
  res.json(await listDomainSuppressions(req.user.id, paging(req.query)))
}))
router.post('/suppressions', handle(async (req, res) => {
  await addDomainSuppression(req.user.id, req.body?.email)
  res.status(201).json({ ok: true })
}))
router.delete('/suppressions/:email', handle(async (req, res) => {
  await removeDomainSuppression(req.user.id, req.params.email)
  res.json({ ok: true })
}))

// ── Campaigns ──
router.post('/campaigns/preflight', handle(async (req, res) => {
  res.json(await preflightDomainCampaign(req.user.id, req.body || {}))
}))
router.post('/campaigns', handle(async (req, res) => {
  res.status(201).json(await createDomainCampaign(req.user.id, req.body || {}))
}))
router.get('/campaigns', handle(async (req, res) => {
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all'
  res.json(await listDomainCampaigns(req.user.id, { ...paging(req.query, 100, 25), filter }))
}))
router.get('/campaigns/:id', handle(async (req, res) => {
  res.json(await getDomainCampaign(req.user.id, req.params.id))
}))
router.get('/campaigns/:id/sends', handle(async (req, res) => {
  const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all'
  res.json(await getDomainCampaignSends(req.user.id, req.params.id, { ...paging(req.query, 200, 50), filter }))
}))
router.get('/campaigns/:id/sends/:sendId/preview', handle(async (req, res) => {
  res.json(await getDomainSendPreview(req.user.id, req.params.id, req.params.sendId))
}))
router.post('/campaigns/:id/pause', handle(async (req, res) => {
  res.json({ campaign: await pauseDomainCampaign(req.user.id, req.params.id) })
}))
router.post('/campaigns/:id/resume', handle(async (req, res) => {
  res.json({ campaign: await resumeDomainCampaign(req.user.id, req.params.id) })
}))
router.post('/campaigns/:id/cancel', handle(async (req, res) => {
  res.json({ campaign: await cancelDomainCampaign(req.user.id, req.params.id) })
}))
router.delete('/campaigns/:id', handle(async (req, res) => {
  await deleteDomainCampaign(req.user.id, req.params.id)
  res.json({ ok: true })
}))

export default router
