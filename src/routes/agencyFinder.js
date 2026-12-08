import { Router } from 'express'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireActiveAccount } from '../middleware/accountStatus.js'
import { requireActiveSubscription } from '../middleware/subscription.js'
import { ListError } from '../services/lists.js'
import {
  AgencyFinderError,
  options,
  createSearch,
  listSearches,
  getSearch,
  listLeads,
  saveToList,
} from '../services/agencyFinder.js'

/* Prospecting for dev agencies to sell to. Not the agency-ACCOUNT routes
   (/agency) — those manage our own agency customers. */
const router = Router()

router.use(requireAuth, requireActiveAccount)

function handle(res, next, err) {
  if (err instanceof AgencyFinderError || err instanceof ListError) {
    return res.status(err.status).json({ error: err.message })
  }
  return next(err)
}

function filtersFrom(source) {
  return {
    search: typeof source.search === 'string' ? source.search.slice(0, 200) : '',
    searchId: typeof source.searchId === 'string' && source.searchId ? source.searchId : null,
    role: typeof source.role === 'string' && source.role ? source.role : null,
  }
}

/* GET /agency-finder/options — form vocabulary (services, roles, sizes,
   supported locations) and the per-search cap. */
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

/* POST /agency-finder/searches
     { services: ['web'|'app'|'ai'|'software'], keywords?: string[],
       locations: string[], cities?: string[],
       roles: ['leadership'|'management'|'hr'], sizes?: string[],
       count, verifiedOnly?: true }
   Returns 202 with the 'running' search; poll GET /agency-finder/searches/:id.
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

/* GET /agency-finder/leads?search=&searchId=&role=&page=&pageSize= */
router.get('/leads', async (req, res, next) => {
  try {
    res.json(
      await listLeads(req.user.id, {
        page: Math.max(1, Number(req.query.page) || 1),
        pageSize: Math.min(Number(req.query.pageSize) || 25, 200),
        ...filtersFrom(req.query),
      })
    )
  } catch (err) {
    handle(res, next, err)
  }
})

/* POST /agency-finder/leads/list  { name, search?, searchId?, role? }
   Saves the contacts matching those filters as a ready recipient list.
   Creating a list is a paid action elsewhere (sheet upload), so gate it too. */
router.post('/leads/list', requireActiveSubscription, async (req, res, next) => {
  try {
    const body = req.body || {}
    res.status(201).json(await saveToList(req.user.id, { name: body.name, ...filtersFrom(body) }))
  } catch (err) {
    handle(res, next, err)
  }
})

export default router
