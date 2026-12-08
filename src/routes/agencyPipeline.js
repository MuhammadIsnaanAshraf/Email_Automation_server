import { Router } from 'express'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireActiveAccount } from '../middleware/accountStatus.js'
import { requireActiveSubscription } from '../middleware/subscription.js'
import { ListError } from '../services/lists.js'
import {
  PipelineError,
  options,
  createPipeline,
  listPipelines,
  getPipeline,
  listCompanies,
  startPeople,
  listPeople,
  saveToList,
} from '../services/agencyPipeline.js'

/* Agency → HR pipeline: find agencies, choose some, find their HR people. */
const router = Router()

router.use(requireAuth, requireActiveAccount)

function handle(res, next, err) {
  if (err instanceof PipelineError || err instanceof ListError) {
    return res.status(err.status).json({ error: err.message })
  }
  return next(err)
}

const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')

function peopleFilters(source) {
  return {
    search: str(source.search),
    companyId: str(source.companyId, 64) || null,
    emailFilter: ['valid', 'any', 'all'].includes(source.emailFilter) ? source.emailFilter : 'any',
  }
}

function paging(query, max = 200) {
  return {
    page: Math.max(1, Number(query.page) || 1),
    pageSize: Math.min(Number(query.pageSize) || 25, max),
  }
}

router.get('/options', (_req, res) => {
  res.json(options())
})

router.get('/', async (req, res, next) => {
  try {
    res.json({ pipelines: await listPipelines(req.user.id) })
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /agency-pipeline  { services, keywords?, locations, cities?, sizes?, agencyCount }
   Step 1. Returns 202 with the running pipeline; poll GET /agency-pipeline/:id. */
router.post('/', requireActiveSubscription, async (req, res, next) => {
  try {
    res.status(202).json(await createPipeline(req.user.id, req.body || {}))
  } catch (err) {
    handle(res, next, err)
  }
})

router.get('/:id', async (req, res, next) => {
  try {
    res.json(await getPipeline(req.user.id, req.params.id))
  } catch (err) {
    handle(res, next, err)
  }
})

/* GET /agency-pipeline/:id/companies?status=searchable|searched|no_linkedin&search=&page=&pageSize= */
router.get('/:id/companies', async (req, res, next) => {
  try {
    res.json(
      await listCompanies(req.user.id, req.params.id, {
        ...paging(req.query, 500),
        search: str(req.query.search),
        status: str(req.query.status, 20),
      })
    )
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /agency-pipeline/:id/people
     { companyIds?: uuid[], all?: true, jobTitles?: string[], hrOnly?: true, perCompany }
   Step 3. Returns 202 with the running pipeline. */
router.post('/:id/people', requireActiveSubscription, async (req, res, next) => {
  try {
    res.status(202).json(await startPeople(req.user.id, req.params.id, req.body || {}))
  } catch (err) {
    handle(res, next, err)
  }
})

/* GET /agency-pipeline/:id/people?emailFilter=valid|any|all&companyId=&search=&page=&pageSize= */
router.get('/:id/people', async (req, res, next) => {
  try {
    res.json(await listPeople(req.user.id, req.params.id, { ...paging(req.query), ...peopleFilters(req.query) }))
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /agency-pipeline/:id/people/list  { name, emailFilter?, companyId?, search? } */
router.post('/:id/people/list', requireActiveSubscription, async (req, res, next) => {
  try {
    const body = req.body || {}
    res.status(201).json(await saveToList(req.user.id, req.params.id, { name: body.name, ...peopleFilters(body) }))
  } catch (err) {
    handle(res, next, err)
  }
})

export default router
