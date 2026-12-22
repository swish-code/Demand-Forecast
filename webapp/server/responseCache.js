import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { gzip as gzipCb } from 'node:zlib'
import { DATA_DIR } from './db/driver.js'
import { ttlForWindow } from './cache.js'
import { outsideRequest, tag } from './perf.js'
import { recordAsk } from './replayWarm.js'

/**
 * Finished page answers, kept and served straight away - 2 Dec 2026.
 *
 * WHY
 *
 * Asked for: every page and filter inside ten seconds. Measured over 25 Nov -
 * 2 Dec, Stock Article took over ten seconds on 182 of 212 loads (median 101s),
 * and the reason is not one slow query: a nine-brand load is 100-odd Power BI
 * queries, a dozen Snowflake reads and MC's till history, against an allowance
 * of a hundred Power BI queries a minute. The lookups under it are cached, but
 * a restart, an expiry or one changed filter sends the whole page back through
 * them, and the reader waits for the slowest.
 *
 * So the ANSWER is kept as well - the JSON the route sent - keyed on exactly
 * who asked (user, role, access scope) and exactly what they asked (route,
 * body, query). The same question again is answered from it at once.
 *
 * HOW CURRENT IT STAYS
 *
 * An answer older than a couple of minutes (ten for a finished window) is
 * still served, and the route runs again BEHIND it, through the same cached
 * lookups, to replace it. So a reader sees what the page showed one refresh
 * ago - the same staleness `cached` already allows its own entries - and the
 * next reader sees the refreshed one. Nothing older than `maxStale` is ever
 * served: ten minutes for a window reaching today, a day for a finished one.
 *
 *   The Refresh button clears these (POST /cache/clear) - it means "now".
 *   An answer still building (Stock Article's "building..." column) is not
 *   kept, so the page's re-poll gets the finished one.
 *   Only a 200 is kept. A brand that fails fails the whole request, so a
 *   partial answer is never stored as if it were whole.
 *
 * Kept on disk too (DATA_DIR/response-cache), so a restart - 309 of them in a
 * week of development - does not cost anybody a cold page.
 */

const DIR = () => path.join(DATA_DIR, 'response-cache')
const ENABLED = process.env.RESPONSE_CACHE !== '0'
/** Bodies held parsed in memory; the rest are read back from disk. */
const MEMORY_ENTRIES = 48
const MAX_BYTES = 120 * 1024 * 1024
const PRUNE_AFTER_MS = 2 * 86_400_000

const MIN = 60_000
const HOUR = 3_600_000

/** How long an answer is served as is, and how long at most, for this request. */
export function policyFor(req) {
  const src = req.method === 'POST' ? req.body : req.query
  const settled = ttlForWindow(src?.dateTo) !== null
  // A fully future window (dateFrom > today) is as stable as a past one — the
  // forecast doesn't change every two minutes.
  const future = !settled && isFutureWindow(src?.dateFrom)
  if (settled || future) return { revalidateMs: 10 * MIN, maxStaleMs: 24 * HOUR }
  // A window that spans today (like the current month) is live but mostly
  // historical — PBI refreshes on a schedule, not in real time, so the data
  // is not changing every two minutes. Five-minute revalidate keeps it fresh
  // enough while letting readers hit cache far more often.
  if (spansToday(src?.dateFrom, src?.dateTo)) return { revalidateMs: 5 * MIN, maxStaleMs: 8 * HOUR }
  return { revalidateMs: 2 * MIN, maxStaleMs: 8 * HOUR }
}

function spansToday(dateFrom, dateTo) {
  const from = String(dateFrom ?? '').slice(0, 10)
  const to = String(dateTo ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return false
  const today = new Date().toISOString().slice(0, 10)
  return from <= today && to >= today
}

function isFutureWindow(dateFrom) {
  const start = String(dateFrom ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return false
  const today = new Date().toISOString().slice(0, 10)
  return start > today
}

/** Set and Map as sorted arrays, so the same scope always serialises the same. */
function stable(_k, v) {
  if (v instanceof Set) return [...v].map(String).sort()
  if (v instanceof Map) return [...v.entries()].map(([a, b]) => [String(a), b]).sort((x, y) => (x[0] < y[0] ? -1 : 1))
  return v
}

/*
 * The SHAPE of the answers. Raised when a route's figures change meaning, so
 * an answer kept under the old meaning is never served again - 2: Stock
 * Article's consumption and MC theoretical carry the complete breakdown
 * beneath PA, and split by branch (2 Dec 2026). 3: PM theoretical and PM
 * Forecast (store) count catering on Stock Article (2 Dec 2026). 4: and run
 * through every recipe level there, no longer stopping at PA (2 Dec 2026).
 * 5: PM Forecast (store) no longer built for Stock Article (2 Dec 2026).
 * 6: BBT and YELO Product mix by branch built locally, not from Power BI (2 Dec 2026).
 * 7: PM theoretical no longer built for Stock Article (2 Dec 2026).
 * 8: the production pages as Stock Article - complete consumption, no PM
 *    Forecast (PA) or PM theoretical (2 Dec 2026).
 * 9: Stock Article carries Non-Recipe Forecast Qty (3 Dec 2026).
 * 10: MC Theoretical (potential) no longer exploded through recipes - stays
 *     direct only, matching what MC actually shows (7 Dec 2026).
 * 11: NR Forecast Qty on all articles, per-brand NR_Brand_Forecast_Qty,
 *     MC-consumption non-recipe rows, negative consumption excluded
 *     (13 Dec 2026).
 * 13: server-side per-brand Final Forecast + MC decision fields, brand-level
 *     Recipe Kind, branch-aware merge (16 Dec 2026).
 */
const ANSWER_SHAPE = 14

const NARROW_FILTERS = new Set(['locations', 'articles', 'categories', 'items', 'recipeGroups', 'statuses'])

function normalizeBody(src) {
  if (!src || typeof src !== 'object') return src ?? {}
  const out = {}
  for (const [k, v] of Object.entries(src)) {
    if (NARROW_FILTERS.has(k) && Array.isArray(v) && !v.length) continue
    out[k] = v
  }
  return out
}

/*
 * Admin users with unrestricted scope all see the same data for the same
 * request, so they share one cache entry instead of each waiting for their
 * own computation. A new admin gets the existing admin's cached response
 * instantly instead of triggering a 30-90 second handler run.
 */
function scopeUserId(req) {
  const s = req.scope
  if (s && s.brands === null && s.locations === null) return '*unrestricted*'
  return (req.user ?? {}).id
}

export function keyOf(route, req) {
  const u = req.user ?? {}
  const text = JSON.stringify(
    [ANSWER_SHAPE, route, req.method, scopeUserId(req), u.role, u.department ?? null, u.pages ?? null, req.scope ?? null, normalizeBody(req.body), req.query ?? {}],
    stable
  )
  return crypto.createHash('sha256').update(text).digest('hex')
}

/**
 * A broader cache key that ignores narrowing filters.
 *
 * When the exact key misses, a hit on the broad key means a superset of the
 * answer exists — typically the unfiltered page. Served while the exact answer
 * computes, so a filter change feels instant.
 */
export function broadKeyOf(route, req) {
  const u = req.user ?? {}
  const src = req.method === 'POST' ? req.body : req.query
  if (!src) return null
  const hasNarrow = Object.keys(src).some((k) => NARROW_FILTERS.has(k) && Array.isArray(src[k]) && src[k].length)
  if (!hasNarrow) return null
  const broad = {}
  for (const [k, v] of Object.entries(src)) {
    if (!NARROW_FILTERS.has(k)) broad[k] = v
  }
  const text = JSON.stringify(
    [ANSWER_SHAPE, route, req.method, scopeUserId(req), u.role, u.department ?? null, u.pages ?? null, req.scope ?? null, broad, {}],
    stable
  )
  return crypto.createHash('sha256').update(text).digest('hex')
}

/** An answer that is still being built, or missing consumption, is not one to keep. */
export function worthKeeping(status, text) {
  if (status !== 200) return false
  if (text.includes('"PM_Forecast_L1_Pending":true')) return false
  // A page response with data rows but no consumption was built during a
  // restart before MC was available.  Caching it serves blank columns until
  // the entry expires — the recurring "blank consumption" bug.  Check for
  // a numeric value (not just the key, which appears as "Consumed_Qty":null).
  if (text.includes('"rows":[{') && !/"Consumed_Qty":-?\d/.test(text))
    return false
  // Stock Article responses (identified by WH_Constant_Forecast_Qty) need
  // Sys_Consumption from MC.  Without it the client can't compute
  // Shop_Consumption and the consumption columns show blank.
  if (text.includes('"WH_Constant_Forecast_Qty"') && !/"Sys_Consumption":-?\d/.test(text))
    return false
  return true
}

/* ------------------------------------------------------------------------ */

const memory = new Map() // key -> { at, body }
const inflight = new Set()
let prepared = null
let generation = 0

function prepare() {
  if (!prepared) {
    prepared = (async () => {
      await fs.promises.mkdir(DIR(), { recursive: true })
      const cutoff = Date.now() - PRUNE_AFTER_MS
      for (const name of await fs.promises.readdir(DIR()).catch(() => [])) {
        const file = path.join(DIR(), name)
        try {
          const st = await fs.promises.stat(file)
          if (name.endsWith('.tmp') || st.mtimeMs < cutoff) await fs.promises.unlink(file)
        } catch {
          /* gone already */
        }
      }
    })().catch(() => {})
  }
  return prepared
}

const gzipAsync = (buf) => new Promise((resolve, reject) => gzipCb(buf, (err, out) => (err ? reject(err) : resolve(out))))

function remember(key, entry) {
  memory.delete(key)
  memory.set(key, entry)
  while (memory.size > MEMORY_ENTRIES) memory.delete(memory.keys().next().value)
  if (!entry.gz && entry.body) {
    const text = typeof entry._text === 'string' ? entry._text : JSON.stringify(entry.body)
    gzipAsync(text).then((buf) => {
      const held = memory.get(key)
      if (held === entry) {
        entry.gz = buf
        delete entry._text
      }
    }).catch(() => {})
  }
}

async function read(key) {
  const held = memory.get(key)
  if (held) return held
  await prepare()
  try {
    const entry = JSON.parse(await fs.promises.readFile(path.join(DIR(), `${key}.json`), 'utf8'))
    if (!entry || typeof entry.at !== 'number' || !('body' in entry)) return null
    remember(key, entry)
    return entry
  } catch {
    return null
  }
}

async function write(key, body, text) {
  const gen = generation
  const entry = { at: Date.now(), body, _text: text }
  remember(key, entry)
  if (text.length > MAX_BYTES) return
  await prepare()
  if (gen !== generation) return // cleared while this was being built
  const file = path.join(DIR(), `${key}.json`)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    await fs.promises.writeFile(tmp, `{"at":${entry.at},"body":${text}}`, 'utf8')
    await fs.promises.rename(tmp, file)
    // A clear that landed while this was being written must win.
    if (gen !== generation) await fs.promises.unlink(file).catch(() => {})
  } catch {
    fs.promises.unlink(tmp).catch(() => {})
  }
}

/** Forget every kept answer - the Refresh button. */
export async function clearResponses() {
  generation += 1
  memory.clear()
  await prepare()
  for (const name of await fs.promises.readdir(DIR()).catch(() => [])) {
    await fs.promises.unlink(path.join(DIR(), name)).catch(() => {})
  }
}

/** Run the route, keeping what it sends. Resolves when it has answered. */
async function runAndKeep(handler, req, res, key) {
  const json = res.json.bind(res)
  const gen = generation
  res.json = (body) => {
    try {
      const status = res.statusCode ?? 200
      const text = JSON.stringify(body)
      if (gen === generation && worthKeeping(status, text)) write(key, body, text).catch(() => {})
      if (res.locals) res.locals._serializedJson = text
    } catch {
      /* not serialisable: send it, keep nothing */
    }
    return json(body)
  }
  await handler(req, res)
}

/** The route again, behind the reader, as background work. */
function refreshBehind(handler, req, key) {
  if (inflight.has(key)) return
  inflight.add(key)
  const copy = {
    replay: true,
    method: req.method,
    body: req.body,
    query: req.query,
    headers: {},
    originalUrl: req.originalUrl,
    path: req.path,
    user: req.user,
    scope: req.scope,
  }
  const res = {
    statusCode: 200,
    locals: {},
    headersSent: false,
    status(c) {
      this.statusCode = c
      return this
    },
    json() {
      return this
    },
    set() {
      return this
    },
    setHeader() {},
    getHeader() {},
    type() {
      return this
    },
    send() {
      return this
    },
  }
  outsideRequest(() => {
    setImmediate(() => {
      runAndKeep(handler, copy, res, key)
        .catch((err) => console.warn(`  [response-cache] refresh failed: ${String(err?.message).slice(0, 120)}`))
        .finally(() => inflight.delete(key))
    })
  })
}

/** What was asked, briefly, for the timing log: window, split and filter counts. */
export function askSummary(req) {
  const src = (req.method === 'POST' ? req.body : req.query) ?? {}
  const parts = []
  if (src.dateFrom || src.dateTo) parts.push(`${src.dateFrom ?? ''}..${src.dateTo ?? ''}`)
  const grain = Array.isArray(src.grain) ? src.grain : src.grain ? [src.grain] : []
  if (grain.length) parts.push(`by ${grain.join('+')}`)
  for (const k of ['locations', 'products', 'articles', 'categories']) {
    if (Array.isArray(src[k]) && src[k].length) parts.push(`${k}:${src[k].length}`)
  }
  return parts.join(' ') || null
}

/** Every route wrapped here, by name - what the replay warmer runs. */
export const rememberedRoutes = {}

const wantsGzip = (req) => /\bgzip\b/.test(req.headers?.['accept-encoding'] || '')

function serveEntry(entry, req, res) {
  if (entry.gz && wantsGzip(req)) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Encoding', 'gzip')
    res.setHeader('Vary', 'Accept-Encoding')
    res.setHeader('Content-Length', entry.gz.length)
    return res.end(entry.gz)
  }
  return res.json(entry.body)
}

/**
 * Wrap a read-only route. `req.refreshResponse` (set by the replay warmer)
 * runs it and keeps the answer without serving a kept one.
 */
export function remembered(route, handler) {
  const wrapped = async (req, res) => {
    recordAsk(route, req)
    tag('ask', askSummary(req))
    if (!ENABLED || !req.user) return handler(req, res)
    const key = keyOf(route, req)
    if (!req.refreshResponse) {
      const held = await read(key)
      const age = held ? Date.now() - held.at : Infinity
      const { revalidateMs, maxStaleMs } = policyFor(req)
      if (held && age < maxStaleMs) {
        if (age > revalidateMs) refreshBehind(handler, req, key)
        tag('served', `kept ${Math.round(age / 1000)}s`)
        res.setHeader?.('X-Data-As-Of', new Date(held.at).toISOString())
        return serveEntry(held, req, res)
      }
      const bk = broadKeyOf(route, req)
      if (bk) {
        const broad = await read(bk)
        const broadAge = broad ? Date.now() - broad.at : Infinity
        if (broad && broadAge < maxStaleMs) {
          refreshBehind(handler, req, key)
          tag('served', `broad ${Math.round(broadAge / 1000)}s`)
          res.setHeader?.('X-Data-As-Of', new Date(broad.at).toISOString())
          return serveEntry(broad, req, res)
        }
      }
    }
    return runAndKeep(handler, req, res, key)
  }
  rememberedRoutes[route] = wrapped
  return wrapped
}
