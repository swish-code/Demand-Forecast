import { Router } from 'express'
import crypto from 'node:crypto'
import { componentLevel } from './api.js'
import { loadScope, requireAuth, requireRole } from '../auth/middleware.js'
import { config } from '../config.js'
import { finalForecastByArticle, SOURCE } from '../insights/finalForecast.js'
import { articlesFromRows } from '../insights/finalForecastStamp.js'
import { loadFreeze, freezeMonth, reviseArticle, isFrozen, listFrozenMonths } from '../insights/forecastFreeze.js'

/**
 * Machine-to-machine read access to the procurement forecast: Stock Article's
 * FINAL FORECAST QTY per article, all brands together (15 Dec 2026). Before
 * that: Product mix for recipe articles and the Warehouse Forecast for the rest
 * (7 Dec 2026), and the Warehouse Forecast for every article before that.
 *
 * Which figure each article gets is the column's own rule - see
 * insights/finalForecast.js - and `basis` on each row says which it was.
 *
 *   GET /api/integration/v1/procurement-forecast?from=YYYY-MM&to=YYYY-MM[&articles=a,b]
 *   Authorization: Bearer <service token>
 *
 * Built for the Supplier app's Forecast page, which needs the figure an
 * administrator sees on Stock Article (every brand, Brand column hidden, one
 * month at a time) without typing it in by hand.
 *
 * The inputs are NOT recomputed here. Each month runs `componentLevel` - the
 * handler behind `/api/component-level` - in-process with the payload Stock
 * Article sends, then picks the figure per article with the column's rule. The
 * page still builds its column in the browser, so finalForecast.js and
 * ComponentLevel.jsx must change together.
 *
 * Rules the blueprint (docs: procurement integration) insists on, and why they
 * hold here:
 *   - one request per month, never a range   (the window sets the anchor)
 *   - no article filter sent upstream        (it blanks the figure); `articles`
 *                                            only narrows the response
 *   - absence is not zero                    (articles with no forecast are
 *                                            simply not in `rows`)
 *
 * Credentials: INTEGRATION_TOKENS is a comma-separated list of
 * `name|sha256-hex-of-token`. Only the hash is stored. The token grants this
 * route and nothing else - it never becomes a session and is not honoured by
 * any other router.
 */

export const integration = Router()

const MAX_MONTHS = 12
const CONCURRENCY = 2 // what Procurement uses; more gets throttled by Power BI
const CACHE_MS = (Number(process.env.INTEGRATION_CACHE_MINUTES) || 30) * 60 * 1000

function tokens() {
  return String(process.env.INTEGRATION_TOKENS || '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => {
      const [name, hash] = e.split('|').map((p) => (p || '').trim())
      return name && /^[0-9a-f]{64}$/i.test(hash || '') ? { name, hash: Buffer.from(hash, 'hex') } : null
    })
    .filter(Boolean)
}

function serviceFor(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''))
  if (!m) return null
  const presented = crypto.createHash('sha256').update(m[1].trim()).digest()
  for (const t of tokens()) {
    if (t.hash.length === presented.length && crypto.timingSafeEqual(t.hash, presented)) return t.name
  }
  return null
}

function requireService(req, res, next) {
  const name = serviceFor(req)
  if (!name) return res.status(401).json({ error: 'Not authorised' })
  /*
   * An administrator-shaped identity, held only for the life of this request.
   * Administrator because that is the view the figure is defined against: the
   * Procurement page pack-rounds the warehouse forecast for accounts that see
   * stock detail, and procurement orders in packs.
   */
  req.service = name
  req.serviceUser = {
    id: 0,
    email: `service:${name}`,
    name: `Integration (${name})`,
    role: 'admin',
    status: 'active',
    department: null,
  }
  next()
}

export const SYSTEM_USER = {
  id: 0,
  email: 'service:auto-scheduler',
  name: 'Auto Scheduler',
  role: 'admin',
  status: 'active',
  department: null,
}

export function monthsBetween(from, to) {
  const out = []
  let y = Number(from.slice(0, 4))
  let m = Number(from.slice(5, 7))
  const ly = Number(to.slice(0, 4))
  const lm = Number(to.slice(5, 7))
  while ((y < ly || (y === ly && m <= lm)) && out.length <= MAX_MONTHS) {
    const mm = String(m).padStart(2, '0')
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    out.push({ key: `${y}-${mm}`, from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` })
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out
}

const BASIS = {
  [SOURCE.PRODUCT_MIX]: 'product_mix',
  [SOURCE.WAREHOUSE]: 'warehouse',
  [SOURCE.NR_BRAND]: 'nr_brand',
}

/**
 * Run the component-level pipeline for one month, as Stock Article asks it
 * (15 Dec 2026; it was the Procurement page's request before): the Central
 * Warehouse's articles, production type RAW (the page's default), `rawL1` - the
 * flag that marks a Stock Article request and brings MC consumption, MC
 * Theoretical and the NR Brand forecast onto the rows. No Status filter: the
 * page opens on Active, but the feed carries every status.
 */
async function runMonth(mo, user) {
  const req = {
    method: 'POST',
    body: {
      brands: config.brands.map((b) => b.code),
      dateFrom: mo.from,
      dateTo: mo.to,
      grain: [],
      responsibility: ['Central Warehouse'],
      nodeTypes: ['RAW'],
      rawL1: true,
      // Columns nothing here reads. Omitting never changes a figure.
      omit: ['site', 'openPo'],
      /*
       * v1 is frozen (16 Dec 2026): the rows it re-derives its figure from stay
       * exactly as they were - no per-brand Final Forecast, no brand-level
       * Recipe Kind. The authoritative per-brand figure is served by v2.
       */
      legacyFinal: true,
    },
    query: {},
    headers: {},
    user,
    scope: await loadScope(user.id, user.role, user.department, null),
  }
  let status = 200
  let body = null
  const res = {
    status(c) {
      status = c
      return this
    },
    json(b) {
      body = b
      return this
    },
    set() {
      return this
    },
    setHeader() {},
  }
  await componentLevel(req, res)
  if (status !== 200) throw new Error(body?.error || `component-level answered ${status}`)

  /*
   * One figure per article: Final Forecast Qty, as the column has it with no
   * Brand split. An article the column leaves blank is absent, not zero - it is
   * simply not in `rows`.
   */
  const rows = []
  for (const a of finalForecastByArticle(body?.rows ?? [])) {
    if (a.qty === null) continue
    rows.push({
      article_number: a.article_number,
      article: a.article,
      forecast_qty: a.qty,
      unit: a.unit,
      basis: BASIS[a.source],
    })
  }
  return rows
}

const monthCache = new Map() // key -> { at, promise }

function cachedMonth(mo, user) {
  const hit = monthCache.get(mo.key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise
  const promise = runMonth(mo, user)
  monthCache.set(mo.key, { at: Date.now(), promise })
  promise.catch(() => monthCache.delete(mo.key))
  return promise
}

const thisMonth = () => new Date().toISOString().slice(0, 7)

integration.get('/v1/procurement-forecast', requireService, async (req, res, next) => {
  try {
    const from = String(req.query.from ?? '')
    const to = String(req.query.to ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(to) || to < from) {
      return res.status(400).json({ error: 'from and to are required as YYYY-MM, with from <= to' })
    }
    const months = monthsBetween(from, to)
    if (months.length > MAX_MONTHS) return res.status(400).json({ error: `At most ${MAX_MONTHS} months per request` })

    const wanted = String(req.query.articles ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
    const keep = wanted.length
      ? (r) => wanted.includes(r.article_number.toLowerCase()) || wanted.includes(r.article.toLowerCase())
      : () => true

    const started = Date.now()
    const results = new Array(months.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, months.length) }, async () => {
        while (next < months.length) {
          const i = next++
          try {
            results[i] = { ok: true, rows: await cachedMonth(months[i], req.serviceUser) }
          } catch (err) {
            results[i] = { ok: false, error: String(err?.message || err).slice(0, 200) }
          }
        }
      })
    )

    const now = thisMonth()
    const rows = []
    const unavailable = []
    const returned = []
    months.forEach((mo, i) => {
      const r = results[i]
      if (!r.ok) return unavailable.push({ month: mo.key, reason: 'error', detail: r.error })
      if (!r.rows.length) return unavailable.push({ month: mo.key, reason: 'no_forecast_available' })
      returned.push(mo.key)
      const period_type = mo.key < now ? 'historical' : mo.key === now ? 'current' : 'future'
      for (const row of r.rows) {
        if (!keep(row)) continue
        rows.push({ month: mo.key, brand: 'ALL', ...row, period_type })
      }
    })

    console.log(
      `  [integration] ${req.service} procurement-forecast ${from}..${to}` +
        `${wanted.length ? ` articles=${wanted.length}` : ''} -> ${rows.length} rows in ${Date.now() - started}ms`
    )

    res.json({
      meta: {
        // Per row: `basis` says which figure each article carries.
        basis: 'final_forecast_qty',
        figure:
          "Stock Article's Final Forecast Qty, all brands: Product mix where the article is a recipe article with MC Theoretical > 0 in the month, otherwise NR Brand forecast (or WH forecast when the latest consumption month is negative)",
        brands: config.brands.map((b) => b.code),
        generated_at: new Date().toISOString(),
        months_requested: months.map((m) => m.key),
        months_returned: returned,
        months_unavailable: unavailable,
        row_count: rows.length,
      },
      rows,
    })
  } catch (err) {
    next(err)
  }
})

/* ======================================================================== *
 * v2 - 16 Dec 2026. The server's authoritative Final Forecast.
 *
 *   GET /api/integration/v2/procurement-forecast?from=YYYY-MM&to=YYYY-MM
 *       [&articles=a,b][&breakdown=brand]
 *
 * v1 above is unchanged and keeps its own rule. v2 reads the figure the
 * component-level route itself decides, per article x brand x month
 * (insights/brandFinalForecast.js), and adds the brands up:
 *
 *   forecast_qty  the sum of every brand's Final Forecast for the article
 *   basis         'product_mix' | 'warehouse' | 'nr_brand' when every brand
 *                 with a figure used that source, otherwise 'mixed'
 *   brands        (breakdown=brand) per brand: quantity, source, the MC month
 *                 and value that decided it, and its status
 *
 * Brand-level only: WH is never split below the brand, and nothing here is
 * per branch. One month per build, at most two at once, 30 minutes cached -
 * the same rules as v1. An article no brand has a figure for is absent, not 0.
 * ======================================================================== */

async function runMonthV2(mo, user) {
  const req = {
    method: 'POST',
    body: {
      brands: config.brands.map((b) => b.code),
      dateFrom: mo.from,
      dateTo: mo.to,
      grain: [],
      responsibility: ['Central Warehouse'],
      nodeTypes: ['RAW'],
      rawL1: true,
      omit: ['site', 'openPo'],
    },
    query: {},
    headers: {},
    user,
    scope: await loadScope(user.id, user.role, user.department, null),
  }
  let status = 200
  let body = null
  const res = {
    status(c) {
      status = c
      return this
    },
    json(b) {
      body = b
      return this
    },
    set() {
      return this
    },
    setHeader() {},
  }
  await componentLevel(req, res)
  if (status !== 200) throw new Error(body?.error || `component-level answered ${status}`)
  return articlesFromRows(body?.rows ?? [])
}

const monthCacheV2 = new Map()

export function cachedMonthV2(mo, user) {
  const hit = monthCacheV2.get(mo.key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.promise
  const promise = runMonthV2(mo, user)
  monthCacheV2.set(mo.key, { at: Date.now(), promise })
  promise.catch(() => monthCacheV2.delete(mo.key))
  return promise
}

integration.get('/v2/procurement-forecast', requireService, async (req, res, next) => {
  try {
    const from = String(req.query.from ?? '')
    const to = String(req.query.to ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(from) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(to) || to < from) {
      return res.status(400).json({ error: 'from and to are required as YYYY-MM, with from <= to' })
    }
    const months = monthsBetween(from, to)
    if (months.length > MAX_MONTHS) return res.status(400).json({ error: `At most ${MAX_MONTHS} months per request` })
    const withBrands = String(req.query.breakdown ?? '').toLowerCase() === 'brand'
    const wanted = String(req.query.articles ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean)
    const keep = wanted.length
      ? (r) => wanted.includes(r.article_number.toLowerCase()) || wanted.includes(r.article.toLowerCase())
      : () => true

    const started = Date.now()
    const results = new Array(months.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, months.length) }, async () => {
        while (next < months.length) {
          const i = next++
          try {
            results[i] = { ok: true, rows: await cachedMonthV2(months[i], req.serviceUser) }
          } catch (err) {
            results[i] = { ok: false, error: String(err?.message || err).slice(0, 200) }
          }
        }
      })
    )

    const now = thisMonth()
    const rows = []
    const unavailable = []
    const returned = []

    const freezes = new Map()
    for (const mo of months) {
      const snap = await loadFreeze(mo.key)
      if (snap) freezes.set(mo.key, snap)
    }

    months.forEach((mo, i) => {
      const r = results[i]
      if (!r.ok) return unavailable.push({ month: mo.key, reason: 'error', detail: r.error })
      if (!r.rows.length) return unavailable.push({ month: mo.key, reason: 'no_forecast_available' })
      returned.push(mo.key)
      const period_type = mo.key < now ? 'historical' : mo.key === now ? 'current' : 'future'
      const snap = freezes.get(mo.key)
      const frozenMap = new Map()
      if (snap) {
        for (const a of snap.articles) frozenMap.set(a.article_number, a)
      }
      for (const row of r.rows) {
        if (!keep(row)) continue
        const { brands, ...rest } = row
        const frozen = frozenMap.get(row.article_number)
        rows.push({
          month: mo.key,
          brand: 'ALL',
          ...rest,
          period_type,
          order_qty: frozen ? frozen.order_qty : null,
          order_status: frozen ? frozen.order_status : 'not_frozen',
          frozen_at: frozen ? frozen.frozen_at : null,
          ...(withBrands ? { brands } : {}),
        })
      }
    })

    console.log(
      `  [integration] ${req.service} procurement-forecast v2 ${from}..${to}` +
        `${wanted.length ? ` articles=${wanted.length}` : ''} -> ${rows.length} rows in ${Date.now() - started}ms`
    )

    res.json({
      meta: {
        version: 2,
        basis: 'final_forecast_qty',
        figure:
          "The server's Final Forecast, decided per brand and month then added up: recipe brands take Product mix when the decision month's MC Theoretical is above zero (or MC has no record / cannot be read), otherwise NR Brand (WH when the brand's latest or all six consumption months are negative, or NR Brand is missing); non-recipe brands take NR Brand, otherwise WH. Unrounded.",
        decision_month:
          "A closed month decides on its own MC Theoretical; an open or future month on the latest closed MC month, looking back up to three closed months for a record.",
        brands: config.brands.map((b) => b.code),
        breakdown: withBrands ? 'brand' : null,
        generated_at: new Date().toISOString(),
        months_requested: months.map((m) => m.key),
        months_returned: returned,
        months_unavailable: unavailable,
        row_count: rows.length,
      },
      rows,
    })
  } catch (err) {
    next(err)
  }
})

/* ======================================================================== *
 * Freeze administration — session-authenticated, admin only.
 *
 * These sit beside the integration endpoints because they operate on the
 * same forecast data, but they use session auth (the browser) rather than
 * bearer tokens (the Supplier).
 * ======================================================================== */

integration.get('/freeze/status', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const month = String(req.query.month ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month is required as YYYY-MM' })
    }
    res.json(await isFrozen(month))
  } catch (err) {
    next(err)
  }
})

integration.get('/freeze/list', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    res.json({ months: await listFrozenMonths() })
  } catch (err) {
    next(err)
  }
})

integration.get('/freeze/snapshot', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const month = String(req.query.month ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month is required as YYYY-MM' })
    }
    const snap = await loadFreeze(month)
    if (!snap) return res.status(404).json({ error: `Month ${month} is not frozen` })
    res.json(snap)
  } catch (err) {
    next(err)
  }
})

integration.post('/freeze/execute', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const month = String(req.body?.month ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month is required as YYYY-MM' })
    }

    const mo = monthsBetween(month, month)[0]
    if (!mo) return res.status(400).json({ error: 'Invalid month' })

    const articles = await cachedMonthV2(mo, req.user)
    const result = await freezeMonth(month, articles, {
      frozenBy: req.user.email || req.user.name || 'admin',
    })
    console.log(`  [freeze] ${req.user.email} froze ${month}: ${result.alreadyFrozen ? 'already frozen' : `${result.articles} articles`}`)
    res.json(result)
  } catch (err) {
    next(err)
  }
})

integration.post('/freeze/revise', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const { month, article_number, new_qty, reason } = req.body ?? {}
    if (!month || !article_number) {
      return res.status(400).json({ error: 'month and article_number are required' })
    }
    if (typeof new_qty !== 'number' || !Number.isFinite(new_qty)) {
      return res.status(400).json({ error: 'new_qty must be a finite number' })
    }
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: 'reason is required for every revision' })
    }

    const result = await reviseArticle(
      month,
      article_number,
      new_qty,
      String(reason),
      req.user.email || req.user.name || 'admin'
    )
    console.log(`  [freeze] ${req.user.email} revised ${article_number} in ${month}: ${result.previousQty} -> ${result.newQty}`)
    res.json(result)
  } catch (err) {
    next(err)
  }
})

integration.post('/freeze/auto', requireService, async (req, res, next) => {
  try {
    const { executeAutoFreeze } = await import('../insights/freezeScheduler.js')
    const result = await executeAutoFreeze(async (targetMonth) => {
      const mo = monthsBetween(targetMonth, targetMonth)[0]
      if (!mo) throw new Error(`Invalid target month: ${targetMonth}`)
      return cachedMonthV2(mo, req.serviceUser)
    })
    res.json(result)
  } catch (err) {
    next(err)
  }
})

/* ======================================================================== *
 * Supplier Preview — session-authenticated.
 *
 * Returns the same data the v2 integration endpoint serves, but using the
 * browser session instead of a bearer token. This lets an administrator see
 * exactly what the Supplier System receives.
 * ======================================================================== */

const PREVIEW_TIMEOUT_MS = Number(process.env.PREVIEW_TIMEOUT_MS) || 120_000

integration.get('/preview', requireAuth, async (req, res, next) => {
  try {
    const month = String(req.query.month ?? '')
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      return res.status(400).json({ error: 'month is required as YYYY-MM' })
    }
    const withBrands = String(req.query.breakdown ?? '').toLowerCase() === 'brand'
    const mo = monthsBetween(month, month)[0]
    if (!mo) return res.status(400).json({ error: 'Invalid month' })

    console.log(`  [preview] ${month} requested by ${req.user?.email ?? 'unknown'}`)
    const started = Date.now()
    const articles = await Promise.race([
      cachedMonthV2(mo, req.user),
      new Promise((_, reject) => setTimeout(() => {
        monthCacheV2.delete(mo.key)
        reject(Object.assign(
          new Error(`Preview timed out after ${Math.round(PREVIEW_TIMEOUT_MS / 1000)}s — the data pipeline for ${month} did not respond in time`),
          { status: 504 }
        ))
      }, PREVIEW_TIMEOUT_MS)),
    ])
    console.log(`  [preview] ${month} pipeline done in ${((Date.now() - started) / 1000).toFixed(1)}s — ${articles.length} articles`)
    const snap = await loadFreeze(month)
    const frozenMap = new Map()
    if (snap) {
      for (const a of snap.articles) frozenMap.set(a.article_number, a)
    }

    const now = thisMonth()
    const period_type = month < now ? 'historical' : month === now ? 'current' : 'future'

    const rows = articles.map((row) => {
      const { brands, ...rest } = row
      const frozen = frozenMap.get(row.article_number)
      return {
        month,
        ...rest,
        period_type,
        order_qty: frozen ? frozen.order_qty : null,
        order_status: frozen ? frozen.order_status : 'not_frozen',
        frozen_at: frozen ? frozen.frozen_at : null,
        ...(withBrands ? { brands } : {}),
      }
    })

    res.json({
      meta: {
        version: 2,
        month,
        period_type,
        frozen: Boolean(snap),
        frozen_at: snap?.frozen_at ?? null,
        generated_at: new Date().toISOString(),
        article_count: rows.length,
      },
      rows,
    })
  } catch (err) {
    next(err)
  }
})
