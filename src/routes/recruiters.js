import { Router } from 'express'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireActiveAccount } from '../middleware/accountStatus.js'
import { requireActiveSubscription } from '../middleware/subscription.js'
import { ListError } from '../services/lists.js'
import {
  RecruiterError,
  options,
  createSearch,
  listSearches,
  getSearch,
  listPeople,
  saveToList,
} from '../services/recruiters.js'

const router = Router()

router.use(requireAuth, requireActiveAccount)

function handle(res, next, err) {
  if (err instanceof RecruiterError || err instanceof ListError) {
    return res.status(err.status).json({ error: err.message })
  }
  return next(err)
}

function filtersFrom(source) {
  return {
    search: typeof source.search === 'string' ? source.search.slice(0, 200) : '',
    searchId: typeof source.searchId === 'string' && source.searchId ? source.searchId : null,
    emailFilter: ['valid', 'any', 'all'].includes(source.emailFilter) ? source.emailFilter : 'any',
    hiringOnly: source.hiringOnly === true || source.hiringOnly === '1',
  }
}

/* GET /recruiters/options — headcount bands, LinkedIn industries, suggested
   job titles and the per-search cap. */
router.get('/options', (_req, res) => {
  res.json(options())
})

router.get('/searches', async (req, res, next) => {
  try {
    res.json({ searches: await listSearches(req.user.id) })
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /recruiters/searches
     { jobTitles: string[], query?, locations?: string[], industryIds?: string[],
       headcounts?: ('B'..'I')[], companies?: linkedin company URLs[],
       hrOnly?: false, count }
   Returns 202 with the 'running' search; poll GET /recruiters/searches/:id.
   Spends provider credit, so it sits behind the subscription gate. */
router.post('/searches', requireActiveSubscription, async (req, res, next) => {
  try {
    res.status(202).json(await createSearch(req.user.id, req.body || {}))
  } catch (err) {
    handle(res, next, err)
  }
})

router.get('/searches/:id', async (req, res, next) => {
  try {
    res.json(await getSearch(req.user.id, req.params.id))
  } catch (err) {
    handle(res, next, err)
  }
})

/* GET /recruiters/people?search=&searchId=&emailFilter=valid|any|all&hiringOnly=1&page=&pageSize= */
router.get('/people', async (req, res, next) => {
  try {
    res.json(
      await listPeople(req.user.id, {
        page: Math.max(1, Number(req.query.page) || 1),
        pageSize: Math.min(Number(req.query.pageSize) || 25, 200),
        ...filtersFrom(req.query),
      })
    )
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /recruiters/people/list  { name, search?, searchId?, emailFilter?, hiringOnly? }
   Saves the matching people who have an email as a ready recipient list. */
router.post('/people/list', requireActiveSubscription, async (req, res, next) => {
  try {
    const body = req.body || {}
    res.status(201).json(await saveToList(req.user.id, { name: body.name, ...filtersFrom(body) }))
  } catch (err) {
    handle(res, next, err)
  }
})

export default router
