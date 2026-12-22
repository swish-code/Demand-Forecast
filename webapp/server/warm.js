import { config } from './config.js'
import { data } from './data/sources.js'
import { previousWindow, nonRecipeFor, forecastHistoryFrom } from './routes/api.js'
import { futureYearComponentRows } from './insights/futureYear.js'
import { needsYearForecast } from './insights/yearForecast.js'
import { pmByArticle } from './insights/powerbiMethod.js'
import { pmForecastByArticle } from './insights/pmForecast.js'
import { snowflakeSalesDaily } from './snowflake/foodicsSales.js'
import { warmMcNightly } from './mc/warehouse.js'
import { mcConsumptionByArticle } from './mc/consumptionLive.js'

/**
 * Keeping the cache warm, so nobody waits for the capacity.
 *
 * The Power BI capacity answers a burst of queries with 429 and a sixty-second
 * Retry-After. Nine brands selected is twenty-seven queries at once, which is
 * exactly the burst that trips it — and it trips while somebody is watching a
 * spinner.
 *
 * This fetches the same views ahead of time, one query at a time with a pause
 * between each, so the quota gets spent while nobody is waiting. It uses the
 * same cache the requests do, so a warmed view is served in milliseconds.
 *
 * Deliberately slow. A warmer that raced would be the burst it exists to
 * prevent.
 */

const DAY = 86_400_000
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ENABLED = process.env.PBI_PREWARM !== '0'
const GAP_MS = Number(process.env.PBI_PREWARM_GAP_MS) || 1_000
const FIRST_RUN_MS = Number(process.env.PBI_PREWARM_DELAY_MS) || 10_000

/** How often to re-warm, default half the cache TTL. Configurable via env. */
const cycleMs = () =>
  Number(process.env.PBI_PREWARM_CYCLE_MINUTES) > 0
    ? Number(process.env.PBI_PREWARM_CYCLE_MINUTES) * 60_000
    : Math.max(5 * 60_000, (config.cacheTtl || 1800) * 500)

let running = false
let lastRun = null
let lastError = null
let warmed = 0

/**
 * The window the dashboard opens on: thirty days ending yesterday.
 *
 * It has to match what the client asks for exactly, because the cache is keyed
 * on the filters — a window one day out would warm an entry nobody requests.
 */
function defaultWindow(range) {
  if (!range?.max) return null
  const today = range.today && range.today <= range.max ? range.today : range.max
  const end = iso(Math.max(Date.parse(today) - DAY, Date.parse(range.min)))
  const from = iso(Math.max(Date.parse(end) - 29 * DAY, Date.parse(range.min)))
  return { dateFrom: from, dateTo: end }
}

function currentMonthWindow() {
  const now = new Date()
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const from = `${y}-${String(m + 1).padStart(2, '0')}-01`
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const to = `${y}-${String(m + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}`
  return { dateFrom: from, dateTo: to }
}

function previousMonthWindow() {
  const now = new Date()
  const y = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear()
  const m = now.getUTCMonth() === 0 ? 11 : now.getUTCMonth() - 1
  const from = `${y}-${String(m + 1).padStart(2, '0')}-01`
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const to = `${y}-${String(m + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}`
  return { dateFrom: from, dateTo: to }
}

function nextMonthWindow() {
  const now = new Date()
  const y = now.getUTCMonth() === 11 ? now.getUTCFullYear() + 1 : now.getUTCFullYear()
  const m = (now.getUTCMonth() + 1) % 12
  const from = `${y}-${String(m + 1).padStart(2, '0')}-01`
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const to = `${y}-${String(m + 1).padStart(2, '0')}-${String(last).padStart(2, '0')}`
  return { dateFrom: from, dateTo: to }
}

async function warmBrand(brand) {
  const base = { brand: brand.code, ...(brand.chain ? { brands: [brand.chain] } : {}) }

  // The calendar first: every other query needs the window it defines.
  const slicers = await data.slicers(base, brand.datasetId, [])
  await sleep(GAP_MS)

  const window = defaultWindow(slicers?.dateRange)
  if (!window) return

  const f = { ...base, ...window }

  // The same queries /summary fans out to, in the same shape, so these land on
  // the cache keys the real request will look for. The window and the top-N
  // come from the route's own code for that reason.
  const prev = previousWindow(f)
  const spanning = prev ? { ...f, dateFrom: prev.dateFrom } : f

  /*
   * The recipe explosion, kept so the job after it does not fetch it twice.
   *
   * `nonRecipeFor` is keyed partly on this row count and excludes exactly the
   * articles these rows carry, so it needs the same answer the page will see.
   * Asking `data.componentLevel` again would be a cache hit rather than a
   * second Power BI call, but passing the value is plainly cheaper and makes
   * the dependency between the two jobs visible.
   */
  let componentRows = null
  let currentMonthRows = null
  let prevMonthRows = null
  let nextMonthRows = null

  const jobs = [
    // Overview
    () => data.trend(spanning, brand.datasetId),
    () => data.topProducts(f, 0, brand.datasetId),
    () => data.byLocation(f, brand.datasetId),
    // Tomorrow's Prep - no date filter, the measures resolve their own dates
    () => data.productionPlan(base, brand.datasetId),
    () => data.productionPlanKpis(base, brand.datasetId),
    // Products, and the previous window its "demand vs prev" column compares to
    () => data.productLevel(f, brand.datasetId),
    () => (prev ? data.productLevel(prev, brand.datasetId) : null),
    // Ingredients
    async () => {
      componentRows = await data.componentLevel(f, brand.datasetId)
      return componentRows
    },
    /*
     * THE TWO MOST EXPENSIVE LOOKUPS IN THE APP - added 17 Nov 2026.
     *
     * Measured over a month of `perf.log`: `miss:nonRecipe` averaged 194.8s
     * and `miss:future-demand` 216.5s, and together they accounted for 85% of
     * the Ingredients endpoint's total time. The warmer reached neither,
     * because both hang off the route rather than off `data.componentLevel` -
     * so every hourly `clearCache()` left them cold and the next reader paid.
     *
     * ONE job, not two. `nonRecipeFor` runs `forecastFromConstants`, which
     * calls `articlesWithAnyFutureDemand`, which fans out to every brand's
     * `articlesWithFutureDemand` in one pass. So the first brand warmed fills
     * all nine future-demand entries and the other eight find them already
     * there - which is also why warming future-demand separately would be the
     * duplicate work this is meant to remove.
     *
     * Skipped rather than guessed when the explosion did not answer: the key
     * carries the row count, so warming it from a null would fill an entry no
     * request will ever look for.
     */
    async () => {
      if (!componentRows) return null
      return nonRecipeFor({ ds: brand.datasetId, f, brand, rows: componentRows })
    },

    /*
     * THE PM FORECAST (PA) FIGURE - 1 Dec 2026.
     *
     * `pmByArticle` reproduces Power BI's incidence method over every PLU the
     * tills recorded, and that is genuinely expensive: measured 1 Dec 2026,
     * BBT 44.5s and Yelo 75.6s for one month. Nine brands cold is several
     * minutes, which is far too long for a page to wait - the Production page
     * timed out with "The server did not answer in time" before the work was
     * narrowed and made to yield.
     *
     * So it is warmed instead. The answer caches for six hours, so a reader
     * arriving after the warmer finds it already there.
     *
     * THE PREVIOUS WHOLE MONTH, not the warmer's rolling 30-day window. MC
     * posts Store Consumption per calendar month, so the PA column is blank
     * for anything else - warming the rolling window would fill a key the page
     * never asks for, which is the trap `defaultWindow` above warns about.
     */
    async () => {
      const end = new Date()
      const lastMonthEnd = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 0))
      const from = iso(Date.UTC(lastMonthEnd.getUTCFullYear(), lastMonthEnd.getUTCMonth(), 1))
      const to = iso(lastMonthEnd.getTime())
      const daily = await Promise.resolve()
        .then(() => snowflakeSalesDaily(brand.code, forecastHistoryFrom({ dateFrom: from }), to))
        .catch(() => null)
      if (!daily) return null
      return pmByArticle(brand.code, { from, to, daily, salesLevel: 'forecast' })
    },

    // The current month: the most commonly viewed window and previously never
    // warmed because it includes today. The response cache now holds it for
    // 5 min / 60 min, but the PBI data under it still needs to be fetched at
    // least once so the first visitor doesn't wait for 9 brands × all queries.
    async () => {
      const cm = currentMonthWindow()
      currentMonthRows = await data.componentLevel({ ...base, ...cm }, brand.datasetId)
      return currentMonthRows
    },
    () => {
      const cm = currentMonthWindow()
      return data.productLevel({ ...base, ...cm }, brand.datasetId)
    },
    async () => {
      if (!currentMonthRows) return null
      const cm = currentMonthWindow()
      return nonRecipeFor({ ds: brand.datasetId, f: { ...base, ...cm }, brand, rows: currentMonthRows })
    },

    // Store Supply: pmForecastByArticle is the bottleneck (Snowflake sales +
    // Power BI forecast). Warm for the current month so the first Store Supply
    // visit doesn't wait.
    () => {
      const cm = currentMonthWindow()
      return pmForecastByArticle(brand.code, { from: cm.dateFrom, to: cm.dateTo })
    },

    // MC consumption for the current month: the heaviest single call (~15s)
    // on Stock Article and Production pages. Warm it so nobody waits.
    () => {
      const cm = currentMonthWindow()
      return mcConsumptionByArticle({ from: cm.dateFrom, to: cm.dateTo, brands: [brand.chain ?? brand.code] })
    },

    // Previous month: the second most commonly viewed window after the current
    // month. Without this, switching to November (or any past month) triggers
    // 100+ cold Power BI queries — nonRecipeFor alone averages 194.8s per brand.
    async () => {
      const pm = previousMonthWindow()
      prevMonthRows = await data.componentLevel({ ...base, ...pm }, brand.datasetId)
      return prevMonthRows
    },
    async () => {
      if (!prevMonthRows) return null
      const pm = previousMonthWindow()
      return nonRecipeFor({ ds: brand.datasetId, f: { ...base, ...pm }, brand, rows: prevMonthRows })
    },

    // Next month LAST: recipe explosion + nonRecipeFor for Jan 2027 etc.
    // Runs after the existing jobs so it doesn't compete with live user
    // requests for Power BI capacity during the first minutes after startup.
    async () => {
      const nm = nextMonthWindow()
      const nmf = { ...base, ...nm }
      nextMonthRows = needsYearForecast(nmf)
        ? await futureYearComponentRows(brand.code, nmf, {})
        : await data.componentLevel(nmf, brand.datasetId)
      return nextMonthRows
    },
    async () => {
      if (!nextMonthRows) return null
      const nm = nextMonthWindow()
      return nonRecipeFor({ ds: brand.datasetId, f: { ...base, ...nm }, brand, rows: nextMonthRows })
    },
  ]

  for (const job of jobs) {
    try {
      await job()
      warmed++
    } catch {
      // A failure here costs nothing — the request path will fetch it itself,
      // and one throttled brand should not stop the other eight being warmed.
    }
    await sleep(GAP_MS)
  }
}

export async function warmOnce() {
  if (running) return
  running = true
  const started = Date.now()
  warmed = 0
  try {
    // MC nightly: pre-warm the heavy DAILYTOTALS queries during 03:00–05:00
    // Kuwait time so daytime page views never touch Oracle's big table.
    warmed += await warmMcNightly().catch(() => 0)

    // Two brands at a time: halves the cold window after a restart while
    // staying well within Power BI's 100 queries/min allowance.
    const brands = [...config.brands]
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(2, brands.length) }, async () => {
        while (next < brands.length) {
          const brand = brands[next++]
          await warmBrand(brand)
        }
      })
    )
    lastError = null
  } catch (err) {
    lastError = err.message
  } finally {
    running = false
    lastRun = { at: Date.now(), seconds: Math.round((Date.now() - started) / 1000), warmed }
  }
}

export const warmState = () => ({ enabled: ENABLED, running, lastRun, lastError })

export function startPrewarm() {
  if (!ENABLED || config.demoMode) return false
  setTimeout(() => {
    warmOnce()
    setInterval(warmOnce, cycleMs())
  }, FIRST_RUN_MS).unref?.()
  return true
}
