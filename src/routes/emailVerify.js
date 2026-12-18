import express from 'express'
import { requireAuth, requireAdmin } from '../middleware/supabaseAuth.js'
import { env } from '../config/env.js'
import {
  VerifyError,
  isVerifyConfigured,
  startVerifyJob,
  getVerifyJob,
  getActiveVerifyJob,
} from '../services/emailVerify.js'

/* Mailbox verification (admin only — it spends the verifier key's credit).
     GET  /email-verify/status        { configured, cacheDays }
     POST /email-verify/jobs          { listId, rowFrom?, rowTo?, recheck? }
     GET  /email-verify/jobs/active   the running check, or null
     GET  /email-verify/jobs/:id      progress */
const router = express.Router()
router.use(requireAuth, requireAdmin, express.json({ limit: '100kb' }))

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res)
  } catch (err) {
    if (err instanceof VerifyError) return res.status(err.status).json({ error: err.message })
    next(err)
  }
}

router.get('/status', handle(async (_req, res) => {
  res.json({ configured: isVerifyConfigured(), cacheDays: env.emailVerify.cacheDays })
}))

router.post('/jobs', handle(async (req, res) => {
  const out = await startVerifyJob(req.user.id, req.body || {})
  res.status(out.job && !out.alreadyRunning ? 201 : 200).json(out)
}))

router.get('/jobs/active', handle(async (req, res) => {
  res.json({ job: await getActiveVerifyJob(req.user.id) })
}))

router.get('/jobs/:id', handle(async (req, res) => {
  res.json({ job: await getVerifyJob(req.user.id, req.params.id) })
}))

export default router
