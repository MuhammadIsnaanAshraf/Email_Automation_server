import express, { Router } from 'express'
import multer from 'multer'
import { requireAuth } from '../middleware/supabaseAuth.js'
import { requireActiveSubscription } from '../middleware/subscription.js'
import { requireActiveAccount } from '../middleware/accountStatus.js'
import { SheetParseError } from '../lib/parseSheet.js'
import { ISSUE_LABELS } from '../lib/validateRecipients.js'
import { parseRowRange, hasRange } from '../lib/rowRange.js'
import {
  ListError,
  createDraftFromData,
  createDraftFromSheet,
  getListsForUser,
  getListsForUserPaginated,
  getListForUser,
  getRecipients,
  confirmList,
  renameList,
  deleteList,
  getListUsage,
} from '../services/lists.js'

const router = Router()

// Files are held in memory (never written to disk), parsed, then discarded.
const ACCEPTED = new Set([
  'text/csv',
  'text/plain',
  'text/tab-separated-values',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
])
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const okExt = /\.(csv|tsv|txt|xlsx|xls)$/i.test(file.originalname || '')
    if (ACCEPTED.has(file.mimetype) || okExt) return cb(null, true)
    cb(new ListError('Unsupported file type. Upload a CSV, TSV, or Excel file.', 415))
  },
})

router.use(requireAuth, requireActiveAccount)

function decorate(recipient) {
  return {
    ...recipient,
    issues: [...(recipient.errors || []), ...(recipient.warnings || [])].map((code) => ({
      code,
      label: ISSUE_LABELS[code] || code,
      severity: (recipient.errors || []).includes(code) ? 'error' : 'warning',
    })),
  }
}

/* ── Upload parsed data (client-side parsed) ───────────────────
   POST /lists/upload   { name, recipients, headers, columnMap }
   Accepts JSON with already-parsed and validated rows from the frontend.
   Gated: importing a recipient list is a paid feature. */
/* This router is mounted BEFORE the app-wide express.json() (see server.js):
   an uploaded sheet arrives as one JSON body that easily passes the 100kb
   default (50,000 rows max). Auth runs first (router.use above), so only a
   signed-in account can make the server read a large body, and only on this
   route. Every other route below gets the normal parser. */
const UPLOAD_JSON_LIMIT = '40mb'

router.post('/upload', requireActiveSubscription, express.json({ limit: UPLOAD_JSON_LIMIT }), async (req, res, next) => {
  try {
    // Summary only: the body is the whole sheet (contact data, up to 40 MB).
    console.log('[lists] upload:', { rows: Array.isArray(req.body?.recipients) ? req.body.recipients.length : 0 })
    const { name, recipients, headers, columnMap } = req.body
    // Workbook tab + original file name (multi-tab files). Optional.
    const sheetName = typeof req.body.sheetName === 'string' ? req.body.sheetName.trim().slice(0, 200) || null : null
    const filename = typeof req.body.filename === 'string' ? req.body.filename.trim().slice(0, 255) || null : null

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      throw new ListError('No recipients provided.', 400)
    }
    if (!headers || !Array.isArray(headers) || headers.length === 0) {
      throw new ListError('No headers provided.', 400)
    }
    if (!columnMap || columnMap.email == null) {
      throw new ListError('No email column mapping provided.', 400)
    }

    const listId = await createDraftFromData({
      userId: req.user.id,
      recipients,
      headers,
      columnMap,
      listName: name?.trim() || null,
      filename,
      sheetName,
    })

    const list = await getListForUser(req.user.id, listId)

    if (!list) {
      throw new ListError('List was created but could not be retrieved.', 500)
    }

    const sample = await getRecipients(listId, { filter: 'all', page: 1, pageSize: 50 })
    const invalid = await getRecipients(listId, { filter: 'invalid', page: 1, pageSize: 50 })

    res.status(201).json({
      list,
      preview: {
        columnMap: list.column_map,
        detectedHeaders: list.detected_headers,
        totals: {
          total: list.total_rows,
          valid: list.valid_rows,
          invalid: list.invalid_rows,
        },
        sample: sample.recipients.map(decorate),
        invalidRows: invalid.recipients.map(decorate),
      },
    })
  } catch (err) {
    if (err instanceof SheetParseError) return res.status(422).json({ error: err.message })
    if (err instanceof ListError) return res.status(err.status).json({ error: err.message })
    next(err)
  }
})

router.use(express.json())

/* ── List all of the user's lists (paginated) ─────────────────
   GET /lists?search=&sort=created_at&dir=desc&page=1&pageSize=50 */
router.get('/', async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 50))
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : ''
    const sort = ['name', 'status', 'valid_rows', 'invalid_rows', 'created_at'].includes(req.query.sort) ? req.query.sort : 'created_at'
    const dir = req.query.dir === 'desc' ? 'desc' : 'asc'

    const result = await getListsForUserPaginated(req.user.id, { page, pageSize, search, sort, dir })
    res.json(result)
  } catch (err) {
    next(err)
  }
})

/* ── List usage ───────────────────────────────────────────────
   GET /lists/:id/usage
   How the user's campaigns reference this list (grouped by status) and whether
   any of them pin it — the delete flow uses this to decide whether deletion is
   allowed. */
router.get('/:id/usage', async (req, res, next) => {
  try {
    const list = await getListForUser(req.user.id, req.params.id)
    if (!list) return res.status(404).json({ error: 'list_not_found' })
    const usage = await getListUsage(req.user.id, req.params.id)
    res.json({ usage })
  } catch (err) {
    next(err)
  }
})

/* ── Get one list + its recipients (paginated / filterable) ───
   GET /lists/:id?filter=all|valid|invalid|suppressed|mailable&page=1&pageSize=50 */
router.get('/:id', async (req, res, next) => {
  try {
    const list = await getListForUser(req.user.id, req.params.id)
    if (!list) return res.status(404).json({ error: 'list_not_found' })

    const filter = ['all', 'valid', 'invalid', 'suppressed', 'mailable'].includes(req.query.filter)
      ? req.query.filter
      : 'all'
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 50))
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 200) : ''
    const sort = ['row_number', 'email', 'name', 'website', 'company', 'status', 'is_valid', 'delivery_state'].includes(req.query.sort)
      ? req.query.sort : 'row_number'
    const dir = req.query.dir === 'desc' ? 'desc' : 'asc'

    // Optional spreadsheet-row slice, e.g. ?rowFrom=10&rowTo=40.
    let range = null
    try {
      range = parseRowRange(req.query.rowFrom, req.query.rowTo)
    } catch (e) {
      return res.status(422).json({ error: e.message })
    }
    const { recipients, total } = await getRecipients(list.id, {
      filter, page, pageSize, search, sort, dir,
      range: hasRange(range) ? range : null,
    })
    res.json({
      list,
      filter,
      page,
      pageSize,
      search,
      sort,
      dir,
      total,
      recipients: recipients.map(decorate),
    })
  } catch (err) {
    next(err)
  }
})

/* ── Confirm a draft → ready ──────────────────────────────────
   POST /lists/:id/confirm */
router.post('/:id/confirm', async (req, res, next) => {
  try {
    const list = await confirmList(req.user.id, req.params.id)
    res.json({ list })
  } catch (err) {
    if (err instanceof ListError) return res.status(err.status).json({ error: err.message })
    next(err)
  }
})

/* ── Rename a list ────────────────────────────────────────────
   PATCH /lists/:id   { name } */
router.patch('/:id', async (req, res, next) => {
  try {
    const name = req.body?.name?.trim()
    if (!name) return res.status(400).json({ error: 'name_required' })
    const list = await renameList(req.user.id, req.params.id, name)
    if (!list) return res.status(404).json({ error: 'list_not_found' })
    res.json({ list })
  } catch (err) {
    next(err)
  }
})

/* ── Delete a list ────────────────────────────────────────────
   DELETE /lists/:id
   Refuses when scheduled/sending/completed campaigns still reference the list —
   campaigns hold a live reference (cascade delete), so deleting would wipe them
   and their send history. */
router.delete('/:id', async (req, res, next) => {
  try {
    const list = await getListForUser(req.user.id, req.params.id)
    if (!list) return res.status(404).json({ error: 'list_not_found' })

    const usage = await getListUsage(req.user.id, req.params.id)
    if (usage.blocked) {
      return res.status(409).json({
        error: 'list_in_use',
        message: 'This list is used by scheduled, sending, or completed campaigns and can’t be deleted.',
        usage,
      })
    }

    await deleteList(req.user.id, req.params.id)
    res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

// Multer errors (e.g. file too large) → clean JSON.
router.use((err, _req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 5 MB).' : err.message
    return res.status(413).json({ error: msg })
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'This sheet is too large to upload in one go (max 40 MB of data). Split it into smaller files.' })
  }
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'The upload was not valid JSON.' })
  if (err instanceof ListError) return res.status(err.status).json({ error: err.message })
  next(err)
})

export default router
