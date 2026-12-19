import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from './db/driver.js'
import { ttlForWindow, SETTLED_TTL } from './cache.js'

/**
 * Keeping the pages people actually open ready before they open them.
 *
 * WHY - 1 Dec 2026
 *
 * Asked for in so many words: "even the first load should not take time". A
 * cold Stock Article load for nine brands is 100-odd Power BI queries plus the
 * Snowflake sales and the MC counts, against an allowance of a hundred Power
 * BI queries a minute - no amount of caching makes the FIRST of those fast. The
 * only way the first load a person sees is fast is for it not to be the first
 * load: something asked the same question shortly before.
 *
 * `warm.js` already does that for a fixed guess at the dashboard's default
 * window. It cannot do it for Stock Article, whose requests carry a dozen
 * options (rawL1, omit, grain, the page's own filters) that a guess would get
 * subtly wrong - and a warmed entry under a slightly different key is no help.
 *
 * So this does not guess. Every component-level request a person makes is
 * recorded exactly - body, query, and who asked - and replayed in the
 * background, as that person, before its cached answers expire. The replay
 * goes through the same handler, so it lands on exactly the keys the page will
 * look for. Answers go to the memory cache and, underneath, to the disk store
 * (powerbi/diskCache.js), so a restart does not undo it.
 *
 * WHAT IS NOT REPLAYED
 *
 *   A window that includes today. Its answers live two minutes; keeping it
 *   warm would mean asking Power BI everything every two minutes.
 *   Anything not asked for in three days - the list follows what people use.
 *
 * AND ONE THING ADDED
 *
 *   A request for a whole calendar month is also replayed for the LAST whole
 *   month, so the month-end rollover - everybody switching from October to
 *   November on the same morning - is not the one cold load of the month.
 *
 * Replays run outside any request, so the Power BI client treats them as
 * background work: two slots at most, and always behind a reader.
 */

const FILE = () => path.join(DATA_DIR, 'warm-asks.json')

/** Forgotten if nobody has asked for it in this long. */
export const KEEP_MS = 3 * 86_400_000
/** At most this many distinct requests are kept warm. */
export const MAX_ASKS = 60
/** Comfortably inside the hour a finished window is held for. */
const CYCLE_MS = Math.round(SETTLED_TTL * 1000 * 0.6)
/** After boot, once the boot jobs have had their head start. */
const FIRST_RUN_MS = Number(process.env.REPLAY_WARM_DELAY_MS) || 15_000
const ENABLED = process.env.REPLAY_WARM !== '0'

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The identity of a request: route, who asked, and exactly what they asked. */
export const askKey = (a) => JSON.stringify([a.route, a.userId, a.method, a.body ?? {}, a.query ?? {}])

/** Settled, future, or current-month windows — all stable enough to keep warm. */
export function worthWarming(ask) {
  const src = ask.method === 'POST' ? ask.body : ask.query
  if (ttlForWindow(src?.dateTo) !== null) return true
  const today = new Date().toISOString().slice(0, 10)
  // A fully future window (dateFrom > today) is worth warming too.
  const start = String(src?.dateFrom ?? '').slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}$/.test(start) && start > today) return true
  // A window spanning today (like the current month) is the most commonly
  // viewed and was never warmed — the 5-min response cache keeps it longer
  // now, and warming it here keeps it from going fully cold between visits.
  const end = String(src?.dateTo ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && start <= today && end >= today
}

const lastDayOf = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/** [from, to] of the last whole calendar month before `today` (YYYY-MM-DD). */
export function lastWholeMonth(today) {
  const [y, m] = today.split('-').map(Number)
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  const mm = String(pm).padStart(2, '0')
  return [`${py}-${mm}-01`, `${py}-${mm}-${String(lastDayOf(py, pm)).padStart(2, '0')}`]
}

/** Is [from, to] exactly one calendar month? */
export function isWholeMonth(from, to) {
  if (!DAY.test(String(from)) || !DAY.test(String(to))) return false
  const [y, m, d] = from.split('-').map(Number)
  return d === 1 && to === `${from.slice(0, 8)}${String(lastDayOf(y, m)).padStart(2, '0')}`
}

/**
 * What to replay this cycle: the recorded asks still worth keeping, plus the
 * last-whole-month version of every whole-month ask. Most recent first, capped.
 */
export function plan(asks, now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10)
  const [lmFrom, lmTo] = lastWholeMonth(today)
  const out = new Map()
  const recent = [...asks.values()]
    .filter((a) => now - a.at < KEEP_MS)
    .sort((a, b) => b.at - a.at)
  for (const a of recent) {
    if (worthWarming(a)) out.set(askKey(a), a)
    const src = a.method === 'POST' ? a.body : a.query
    if (src && isWholeMonth(src.dateFrom, src.dateTo) && src.dateFrom !== lmFrom) {
      const moved = { ...src, dateFrom: lmFrom, dateTo: lmTo }
      const derived = a.method === 'POST' ? { ...a, body: moved } : { ...a, query: moved }
      if (worthWarming(derived) && !out.has(askKey(derived))) out.set(askKey(derived), derived)
    }
  }
  return [...out.values()].slice(0, MAX_ASKS)
}

/* ------------------------------------------------------------------------ */

let asks = new Map()
let loaded = false
let saveTimer = null
let running = false
let lastRun = null

function load() {
  if (loaded) return
  loaded = true
  try {
    const list = JSON.parse(fs.readFileSync(FILE(), 'utf8'))
    for (const a of Array.isArray(list) ? list : []) asks.set(askKey(a), a)
  } catch {
    /* none yet */
  }
}

function saveSoon() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    const keep = [...asks.values()].filter((a) => Date.now() - a.at < KEEP_MS)
    asks = new Map(keep.map((a) => [askKey(a), a]))
    fs.promises
      .writeFile(FILE(), JSON.stringify(keep), 'utf8')
      .catch((err) => console.warn(`  [replay-warm] could not save: ${err.message}`))
  }, 2_000)
  saveTimer.unref?.()
}

/**
 * Note a request a person made. Called from the route; never throws, never
 * waits. Replays mark their own requests so they are not recorded again.
 */
/*
 * Routes never replayed - 5 Dec 2026. The Store Supply & Forecast tables
 * build every brand's per-store forecast (insights/storeWorkspace.js); replaying
 * them in the background ran that work over and over (165 replays in an
 * evening) and held the server. They keep their kept answers - a repeat visit
 * is still served at once - they are just not rebuilt behind the reader.
 */
const NOT_REPLAYED = new Set(['store-products', 'store-articles'])

export function recordAsk(route, req) {
  try {
    if (!ENABLED || req.replay || !req.user?.id || NOT_REPLAYED.has(route)) return
    load()
    const a = {
      route,
      userId: req.user.id,
      method: req.method,
      body: req.method === 'POST' ? (req.body ?? {}) : {},
      query: req.query ?? {},
      at: Date.now(),
    }
    asks.set(askKey(a), a)
    saveSoon()
  } catch {
    /* a warming aid must never fail a page */
  }
}

/** Run one recorded request through its handler, as the person who asked. */
async function replay(a, { handlers, findUser, loadScope }) {
  const handler = handlers[a.route]
  if (!handler) return 'no handler'
  // Asks recorded before the route was excluded are not replayed either.
  if (NOT_REPLAYED.has(a.route)) return 'not replayed'
  const user = await findUser(a.userId)
  if (!user || user.status !== 'active') return 'user gone'
  const req = {
    replay: true,
    // Run it and keep the answer (responseCache.js), rather than be served one.
    refreshResponse: true,
    method: a.method,
    body: a.body,
    query: a.query,
    headers: {},
    user,
    scope: await loadScope(user.id, user.role, user.department, user.pages),
  }
  let status = 200
  const res = {
    statusCode: 200,
    locals: {},
    status(c) {
      status = c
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
  }
  await handler(req, res)
  return status === 200 ? 'ok' : `status ${status}`
}

/*
 * One line per replay in DATA_DIR/replay-warm.log: the time a whole page
 * request took to build, measured without anybody waiting on it - how the
 * page timings were taken on 2 Dec 2026.
 */
function logReplay(a, result, ms) {
  const src = a.method === 'POST' ? a.body : a.query
  const line = JSON.stringify({
    at: new Date().toISOString(),
    route: a.route,
    ms,
    result,
    brands: Array.isArray(src?.brands) ? src.brands.length : src?.brand ? 1 : null,
    from: src?.dateFrom ?? null,
    to: src?.dateTo ?? null,
  })
  fs.promises.appendFile(path.join(DATA_DIR, 'replay-warm.log'), `${line}
`).catch(() => {})
}

export async function replayOnce(deps) {
  if (running) return
  running = true
  const started = Date.now()
  const results = []
  try {
    load()
    for (const a of plan(asks)) {
      const t = Date.now()
      let result
      try {
        result = await replay(a, deps)
      } catch (err) {
        result = `failed: ${String(err.message).slice(0, 60)}`
      }
      results.push(`${result} ${Math.round((Date.now() - t) / 1000)}s`)
      logReplay(a, result, Date.now() - t)
    }
  } finally {
    running = false
    lastRun = { at: started, seconds: Math.round((Date.now() - started) / 1000), results }
    if (results.length) {
      console.log(`  [replay-warm] ${results.length} page request(s) kept warm in ${lastRun.seconds}s`)
    }
  }
}

export const replayWarmState = () => ({ enabled: ENABLED, running, lastRun, asks: asks.size })

/**
 * Start replaying. `handlers` maps a route name to its Express handler;
 * `findUser(id)` returns the user as a session would; `loadScope` is the
 * middleware's own, so a replay sees exactly what that person sees.
 */
export function startReplayWarm(deps) {
  if (!ENABLED) return false
  setTimeout(() => {
    replayOnce(deps)
    setInterval(() => replayOnce(deps), CYCLE_MS).unref?.()
  }, FIRST_RUN_MS).unref?.()
  return true
}
