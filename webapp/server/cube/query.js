import { timed } from '../perf.js'
import { cachedUnitRows, isUnitCacheReady } from '../insights/yearUnitCache.js'
import { pg } from '../db/accounts.js'
import { planWindow, plannedThrough, salesPlans, planBoundaryError, forecastSourceError } from '../insights/salesPlan.js'
import { planProductRows } from '../insights/planForecast.js'
import {
  fileCoverageAll, fileArticleAll, fileElsewhereAll,
  fileConstantFor, filePlanKpisGet,
  fileSalesDailyAll, fileSalesVintageAll,
  fileOutboundDailyAll, fileOutboundDailyFor, fileOutboundDailyBrands,
  fileOutboundMonthly,
  fileSiteOutboundAll, fileSiteOutboundAllBrands,
  aggregateToMonthly,
  filePlanAll,
  fileLocationDailyAll,
  fileDailyAll, fileDailyFor,
  fileProductDaily,
  fileArticleDailyAll, fileArticleDailyFor,
  fileArticleMonthly,
  fileComponentDailyAll, fileComponentDailyFor,
  fileComponentMonthly,
  rollupByKeys,
} from './cubeStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'
const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

import { config } from '../config.js'

function allSalesDaily(brand, allBrands = false) {
  if (allBrands) {
    const all = []
    for (const b of config.brands) all.push(...fileSalesDailyAll(b.code))
    return all
  }
  return fileSalesDailyAll(brand)
}

function filterRows(rows, brand, f) {
  let out = rows
  if (brand) out = out.filter(r => r.brand === brand)
  if (f.dateFrom) out = out.filter(r => r.date >= f.dateFrom)
  if (f.dateTo) out = out.filter(r => r.date <= f.dateTo)
  if (f.locations?.length) {
    const set = new Set(f.locations.map(String))
    out = out.filter(r => set.has(String(r.location)))
  }
  if (f.products?.length) {
    const set = new Set(f.products.map(String))
    out = out.filter(r => set.has(String(r.product)))
  }
  return out
}

function allOutboundDaily(brands = null) {
  const all = []
  const dirs = brands ?? fileOutboundDailyBrands()
  for (const b of dirs) all.push(...fileOutboundDailyAll(b))
  return all
}

function allOutboundMonthly(brands = null) {
  const all = []
  const dirs = brands ?? fileOutboundDailyBrands()
  for (const b of dirs) all.push(...fileOutboundMonthly(b))
  return all
}

/**
 * Answering the Overview page from the local copy.
 *
 * Same three shapes the live provider returns — trend by day, totals by branch,
 * totals by product — so the route cannot tell where the rows came from. Any
 * combination of branch, product and date range is a WHERE clause here rather
 * than another round trip to a capacity that throttles.
 */

/** Only what the cube actually holds. Anything else has to go to Power BI. */
const SUPPORTED = new Set(['brand', 'brands', 'locations', 'products', 'dateFrom', 'dateTo'])

/**
 * Keys that travel with a request but do not select any rows.
 *
 * These have to be listed. The client sends defaultFrom and defaultTo on every
 * request so the Reset button knows what to go back to, and an allowlist that
 * had never heard of them refused every real request from the browser — the
 * copy answered every test and nothing at all in the actual application.
 *
 * `categories` is here as well as in COMPONENT_FILTERS: it narrows articles,
 * and the brand-level endpoints on the same page - the sales series above all -
 * are not per article, so it cannot change their answer. Without it those
 * endpoints refuse the moment the slicer is touched.
 */
const HARMLESS = new Set(['defaultFrom', 'defaultTo', 'need', 'top', 'supply', 'categories'])

/**
 * Can the copy answer this request truthfully?
 *
 * Two ways it cannot, and both matter more than being fast: a filter the cube
 * has no column for (article, recipe group, prep status) would be silently
 * ignored and return too much, and a window reaching outside what has been
 * extracted would return too little. Either is worse than waiting.
 */
/**
 * What the copy covers, held in memory.
 *
 * canAnswer() is asked before nearly every read, inside conditionals that are
 * not async — `cube.canAnswer(...) ? cube.trend(...) : provider.trend(...)`.
 * Making it a database round trip would have meant rewriting that shape
 * everywhere to answer a question that changes only when the extract finishes,
 * which is once an hour.
 *
 * Seeded at boot and refreshed by the extract; a stale entry can only make the
 * copy look less capable than it is, never more.
 */
const coverageCache = new Map()

export async function loadCoverage() {
  const rows = readFromFiles()
    ? fileCoverageAll()
    : await pg.all('SELECT * FROM cube_coverage')
  coverageCache.clear()
  for (const r of rows) {
    // The model calendar (model_from / model_to) is null until the extract's
    // first full run. Without it the date picker has no bounds and
    // widenForPlans cannot extend into 2027. Fall back to the copy's own
    // date range so every downstream consumer sees a usable calendar.
    if (!r.model_from && r.from_date) r.model_from = r.from_date
    if (!r.model_to && r.to_date) r.model_to = r.to_date
    coverageCache.set(r.brand, r)
  }
  widenForPlans()
  return coverageCache.size
}

/*
 * A planned year is answerable, so coverage has to say so.
 *
 * Three things read these dates and would otherwise refuse 2027 outright: the
 * date picker takes its bounds from `dateRangeFor`, `windowFor` decides which
 * table can answer, and `within` clamps a request to the model calendar. None
 * of them knows about a typed figure, and all three are fed from here.
 *
 * Widened in memory rather than in the table, because the extract rewrites
 * `cube_coverage` on every refresh and would undo a stored change. Re-run this
 * after `loadSalesPlans()` and the two stay in step.
 *
 * Only three columns move, and only forwards:
 *
 *   to_date   the branch-free tables, which is what the wide pages read
 *   model_to  the model calendar, which bounds the picker and the clamp
 *   comp_to   the recipe side, read separately because it lags the rest
 *
 * `detail_to` and `out_to` are deliberately left alone. Those cover the
 * branch-level table and the outbound copy, neither of which a sales plan says
 * anything about — so a 2027 window split by branch still goes to Power BI and
 * comes back empty, which is the truthful answer.
 */
function widenForPlans() {
  for (const [brand, cover] of coverageCache) {
    const through = plannedThrough(brand)
    if (!through) continue
    const wider = { ...cover }
    for (const column of ['to_date', 'model_to', 'comp_to']) {
      const held = wider[column] ? String(wider[column]).slice(0, 10) : null
      if (held && held < through) wider[column] = through
    }
    coverageCache.set(brand, wider)
  }
  widenForSales()
}

/*
 * The warehouse forecast reaches as far as SALES do, with or without a plan.
 *
 * `widenForPlans` above widens only where a sales plan is usable, because the
 * MIX-based forecast genuinely needs one: there is no 2027 product data, so a
 * planned year borrows the base year's mix and has to be sized by the plan.
 *
 * The warehouse forecast needs neither. It is
 *
 *     constant (six months of outbound / sales)  x  the window's forecast sales
 *
 * and the sales half already exists for 2027: 'FORECAST (2)'[Totalsale] carries
 * every month of it for all nine brands, and the extract deliberately fills
 * `cube_sales_daily` past the model calendar to that far edge - which is what
 * `sales_to` records. December 2026 is forecast from exactly these two inputs;
 * so is December 2027.
 *
 * So the picker and the clamp follow `sales_to`, which is a measurement of what
 * the copy holds rather than a date anybody typed. Nothing is invented: a brand
 * whose sales copy stops earlier is widened less, and one with no `sales_to` is
 * not widened at all.
 *
 * ONLY `model_to`, deliberately. That column bounds the date picker and the
 * clamp - the two things that decide whether 2027 can be ASKED for. `to_date`
 * and `comp_to` say whether the copy can ANSWER from its own tables, and for
 * product and recipe data in 2027 it cannot. Widening those would turn an
 * honest refusal into an empty table.
 */
function widenForSales() {
  for (const [brand, cover] of coverageCache) {
    const widened = modelToWithSales(cover)
    if (widened) coverageCache.set(brand, { ...cover, model_to: widened })
  }
}

/**
 * The new `model_to` for one coverage row, or null to leave it alone.
 *
 * Pure and exported so the rule can be tested without a database. Three things
 * it must never do, each of which would be a quiet fault rather than a visible
 * one:
 *
 *   - widen without a measurement   no `sales_to`, no change
 *   - move the edge BACKWARDS       a sales copy that is short must not shrink
 *                                   a calendar the product tables still cover
 *   - widen a brand it was not told about, which is why this takes one row
 */
export function modelToWithSales(cover) {
  const through = cover?.sales_to ? String(cover.sales_to).slice(0, 10) : null
  if (!through) return null
  const held = cover?.model_to ? String(cover.model_to).slice(0, 10) : null
  if (!held || held >= through) return null
  return through
}

/**
 * Which window a question has to fit inside.
 *
 * A question that names a branch can only be answered from cube_daily, which
 * holds branch crossed with product and is therefore kept to a few months
 * either side of today. Everything else reads a table with no branch column,
 * and those carry the whole model calendar.
 *
 * So the same date range can be answerable one way and not the other, and the
 * branch filter is what decides which.
 */
function windowFor(cover, filters) {
  if (!filters.locations?.length) {
    // Null means the tables behind the wide pages hold nothing for this brand.
    // That is a refusal, not an open range.
    if (!cover.from_date || !cover.to_date) return null
    return { from: cover.from_date, to: cover.to_date }
  }
  if (!cover.detail_from || !cover.detail_to) return null
  return { from: cover.detail_from, to: cover.detail_to }
}

export function canAnswer(brand, filters = {}) {
  for (const key of Object.keys(filters)) {
    const v = filters[key]
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) continue
    if (HARMLESS.has(key)) continue
    if (!SUPPORTED.has(key)) return false
  }

  const cover = coverageCache.get(brand)
  if (!cover) return false

  const win = windowFor(cover, filters)
  if (!win) return false
  // A request with no window at all could mean anything; let it go live.
  if (!filters.dateFrom || !filters.dateTo) return false
  return within(cover, win, filters)
}

/*
 * A window is answerable once it is clamped to the days that exist.
 *
 * The Overview asks for the selected period *and* the one before it in one
 * query, so choosing "All dates" asks for 2025 — a year the model has never
 * held. Compared against coverage that reads as "not covered", and the whole
 * page fell back to Power BI to be told, slowly, that there is nothing there.
 *
 * The model's own calendar is recorded with the coverage, so a request reaching
 * outside it is asking for days that do not exist anywhere. What matters is
 * whether the part that does exist is covered.
 */
function within(cover, win, filters) {
  const from = cover.model_from && filters.dateFrom < cover.model_from ? cover.model_from : filters.dateFrom
  const to = cover.model_to && filters.dateTo > cover.model_to ? cover.model_to : filters.dateTo

  // Clamped past itself: the window lies entirely outside the calendar, and an
  // empty answer from the copy is the truthful one.
  if (from > to) return true

  return from >= win.from && to <= win.to
}

/**
 * The model's calendar, out of the copy.
 *
 * Every page needs these four dates before it can resolve its own window, so
 * they were fetched live on every cold load — one query per brand, nine of
 * them, measured at six seconds. They change once a day and the extract already
 * asks for them, so it writes them down and this reads them back.
 *
 * Null when the copy has not recorded them yet, which sends the caller to the
 * model exactly as before.
 */
export function dateRangeFor(brand) {
  const cover = coverageCache.get(brand)
  if (!cover?.cal_today || !cover?.model_from || !cover?.model_to) return null
  return {
    min: cover.model_from,
    max: cover.model_to,
    today: cover.cal_today,
    lastActual: cover.cal_last_actual ?? null,
  }
}

/**
 * The latest date any brand has actual sales for.
 *
 * The same `cal_last_actual` `dateRangeFor` hands to the client as
 * `dateRange.lastActual`, off the same cache - not a second source and not a
 * second way of working the date out. This exists because the caller that needs
 * it, the article status stamp, runs after the per-brand fan-out has been merged
 * and so has no brand to ask for.
 *
 * The maximum rather than the minimum: the question is "what is the latest day
 * we have real data for", and a brand whose extract is a day behind should not
 * drag the others back with it. In practice they agree - all nine read
 * 2026-09-15 when this was written.
 *
 * Null when no brand has recorded one, which leaves every caller to carry on
 * exactly as it did before this existed.
 */
export function lastActualDate() {
  let latest = null
  for (const cover of coverageCache.values()) {
    const d = cover?.cal_last_actual ? String(cover.cal_last_actual).slice(0, 10) : null
    if (d && (!latest || d > latest)) latest = d
  }
  return latest
}

/** WHERE fragment and bindings for one brand's slice. */
function where(brand, f = {}) {
  const sql = ['brand = ?']
  const args = [brand]

  if (f.dateFrom) {
    sql.push('date >= ?')
    args.push(f.dateFrom)
  }
  if (f.dateTo) {
    sql.push('date <= ?')
    args.push(f.dateTo)
  }
  for (const [column, values] of [
    ['location', f.locations],
    ['product', f.products],
  ]) {
    if (values?.length) {
      sql.push(`${column} IN (${values.map(() => '?').join(', ')})`)
      args.push(...values.map(String))
    }
  }
  return { sql: sql.join(' AND '), args }
}

const rowsOf = (sql, args) => timed('copy', () => pg.all(sql, args))

/*
 * A window, split into the whole months it contains and the days at each end.
 *
 * Summing a year of daily rows took seconds; the same year as twelve monthly
 * rows takes milliseconds. Most windows are not whole months though, so the
 * range is cut into three: the days before the first whole month, the whole
 * months themselves, and the days after the last one. Each piece is read from
 * the grain that suits it and the pieces are added together.
 *
 * The three cover disjoint dates by construction, so nothing is counted twice —
 * which is the only property that matters here, and the reason the boundaries
 * are computed rather than guessed at with string comparisons.
 */
const lastOfMonth = (yyyymm) => {
  const [y, m] = yyyymm.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}

const nextMonth = (yyyymm) => {
  const [y, m] = yyyymm.split('-').map(Number)
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7)
}

export function splitWindow(from, to) {
  if (!from || !to || from > to) return { head: null, months: null, tail: null }

  // The first month wholly inside the window, and the last.
  const firstWhole = from.slice(8) === '01' ? from.slice(0, 7) : nextMonth(from.slice(0, 7))
  const lastWhole = to === lastOfMonth(to.slice(0, 7)) ? to.slice(0, 7) : null
  const lastCandidate = lastWhole ?? (() => {
    const prev = to.slice(0, 7)
    const [y, m] = prev.split('-').map(Number)
    return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)
  })()

  if (firstWhole > lastCandidate) return { head: { from, to }, months: null, tail: null }

  const monthsFrom = firstWhole
  const monthsTo = lastCandidate
  const headTo = new Date(Date.parse(`${monthsFrom}-01T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  const tailFrom = new Date(Date.parse(`${lastOfMonth(monthsTo)}T00:00:00Z`) + 86_400_000)
    .toISOString()
    .slice(0, 10)

  return {
    head: from <= headTo ? { from, to: headTo } : null,
    months: { from: monthsFrom, to: monthsTo },
    tail: tailFrom <= to ? { from: tailFrom, to } : null,
  }
}

/**
 * One answer, read from whichever grain suits each part of the window.
 *
 * The pieces cover disjoint dates, so they can simply be stacked and grouped:
 * a row counted in the monthly middle cannot also appear in a daily end.
 */
/**
 * The distinct values of some columns over a window, across both grains.
 *
 * A list of values does not depend on the grain — the products sold in March
 * are the same whether the rows are a day or a month apart — so this takes the
 * same split as the sums, and for the same reason: scanning a year of daily
 * rows to produce twenty-five list entries took five seconds, longer than every
 * other query on the page put together.
 */
async function distinctOverWindow({ brand, daily, monthly, columns, where: extra = '', from, to, order }) {
  const span = splitWindow(from, to)
  // Inside the union the columns are expressions with aliases; outside, only
  // the aliases exist. Selecting the expression again out there asks for a
  // column that is no longer in scope.
  const cols = columns.join(', ')
  const aliases = columns.map((c) => c.split(/\s+AS\s+/i).pop().trim()).join(', ')
  const pieces = []
  const args = []

  const piece = (table, dateCol, lo, hi) => {
    pieces.push(
      `SELECT DISTINCT ${cols} FROM ${table}
        WHERE brand = ? AND ${dateCol} >= ? AND ${dateCol} <= ?${extra ? ` AND ${extra}` : ''}`
    )
    args.push(brand, lo, hi)
  }

  if (span.head) piece(daily, 'date', span.head.from, span.head.to)
  if (span.months) piece(monthly, 'month', span.months.from, span.months.to)
  if (span.tail) piece(daily, 'date', span.tail.from, span.tail.to)
  if (!pieces.length) return []

  return rowsOf(
    `SELECT DISTINCT ${aliases} FROM (${pieces.join(' UNION ALL ')}) t ORDER BY ${order}`,
    args
  )
}

async function sumOverWindow({
  brand,
  daily,
  monthly,
  group,
  select,
  filters,
  from,
  to,
  order,
  limit = '',
  // The measure columns the union carries through. Every forecast table holds
  // an actual and a forecast; the outbound copy holds one quantity.
  values = ['actual', 'forecast'],
}) {
  const span = splitWindow(from, to)
  const extra = filters?.sql?.length ? ` AND ${filters.sql.join(' AND ')}` : ''
  const pieces = []
  const args = []

  const piece = (table, dateCol, lo, hi) => {
    pieces.push(
      `SELECT ${group.join(', ')}, ${values.join(', ')}
         FROM ${table}
        WHERE brand = ? AND ${dateCol} >= ? AND ${dateCol} <= ?${extra}`
    )
    args.push(brand, lo, hi, ...(filters?.args ?? []))
  }

  if (span.head) piece(daily, 'date', span.head.from, span.head.to)
  if (span.months) piece(monthly, 'month', span.months.from, span.months.to)
  if (span.tail) piece(daily, 'date', span.tail.from, span.tail.to)
  if (!pieces.length) return []

  return rowsOf(
    `SELECT ${select}
       FROM (${pieces.join(' UNION ALL ')}) t
      GROUP BY ${group.join(', ')}
      ORDER BY ${order}${limit}`,
    args
  )
}


/**
 * Falling back to cube_daily, but only from the table it is derived from.
 *
 * cube_product_daily is cube_daily summed across branches, rebuilt after each
 * extract. Between a brand's rows landing and that rebuild running it is empty,
 * and reading it alone made a covered brand report zero — a wrong answer given
 * confidently, which is worse than a slow one.
 *
 * The other two must not fall back, and the reason is the point of this whole
 * change: cube_location_daily and cube_article_daily carry the entire calendar,
 * cube_daily carries about four months. Falling back from a year-long window
 * would answer it with a third of the year and say nothing — the same shape of
 * wrong answer, quietly, on a page about totals. Empty from those tables means
 * the brand has nothing there, and empty is the truthful answer.
 */
async function fromRollupOr(daily, sqlFor, args) {
  const rows = await rowsOf(sqlFor(daily), args)
  if (rows.length || daily !== 'cube_product_daily') return rows
  return rowsOf(sqlFor('cube_daily'), args)
}

export async function trend(brand, f) {
  // Same reasoning as topProducts: a daily total does not need the branch
  // column unless a branch filter is applied.
  /*
   * A daily total needs no product and no branch unless one is filtered on.
   *
   * cube_location_daily is the cheapest table that can answer it — a year of it
   * is a few thousand rows a brand — and it carries the whole calendar, so
   * "All dates" reads from here instead of fanning out to Power BI.
   */
  const table = f.locations?.length
    ? 'cube_daily'
    : f.products?.length
      ? 'cube_product_daily'
      : 'cube_location_daily'

  if (readFromFiles()) {
    let rows
    if (table === 'cube_location_daily') rows = fileLocationDailyAll(brand)
    else if (table === 'cube_product_daily') {
      rows = fileProductDaily(brand)
      if (!rows.length) rows = fileDailyAll(brand)
    } else rows = fileDailyAll(brand)
    rows = filterRows(rows, brand, f)
    const agg = new Map()
    for (const r of rows) {
      const d = r.date
      if (!agg.has(d)) agg.set(d, { Date: d, Actual_Qty: 0, Forecast_Qty: 0 })
      const e = agg.get(d)
      e.Actual_Qty += Number(r.actual) || 0
      e.Forecast_Qty += Number(r.forecast) || 0
    }
    return [...agg.values()].sort((a, b) => (a.Date < b.Date ? -1 : 1))
  }

  const w = where(brand, f)
  return fromRollupOr(
    table,
    (t) => `SELECT date AS "Date",
            SUM(actual)   AS "Actual_Qty",
            SUM(forecast) AS "Forecast_Qty"
       FROM ${t}
      WHERE ${w.sql}
      GROUP BY date
      ORDER BY date ASC`,
    w.args
  )
}

export async function byLocation(brand, f) {
  // Only a product filter forces the big table here — the branch rollup has
  // every branch for the whole calendar and no product column to filter on.
  const table = f.products?.length ? 'cube_daily' : 'cube_location_daily'

  if (readFromFiles()) {
    let rows
    if (table === 'cube_location_daily') rows = fileLocationDailyAll(brand)
    else rows = fileDailyAll(brand)
    rows = filterRows(rows, brand, f)
    const agg = new Map()
    for (const r of rows) {
      const loc = String(r.location ?? '')
      if (!agg.has(loc)) agg.set(loc, { LocationID: loc, Actual_Qty: 0, Forecast_Qty: 0 })
      const e = agg.get(loc)
      e.Actual_Qty += Number(r.actual) || 0
      e.Forecast_Qty += Number(r.forecast) || 0
    }
    return [...agg.values()].sort((a, b) => (b.Actual_Qty || 0) - (a.Actual_Qty || 0))
  }

  const w = where(brand, f)
  return fromRollupOr(
    table,
    (t) => `SELECT location AS "LocationID",
            SUM(actual)   AS "Actual_Qty",
            SUM(forecast) AS "Forecast_Qty"
       FROM ${t}
      WHERE ${w.sql}
      GROUP BY location
      ORDER BY SUM(actual) DESC`,
    w.args
  )
}

export async function topProducts(brand, f, top = 0) {
  // Without a branch filter the branch-free rollup has the same answer over a
  // seventh of the rows. With one, it does not have the column to filter on.
  /*
   * cube_article_daily carries the whole calendar and holds the product name
   * beside the code, so grouping it by product answers this for any date range.
   * cube_product_daily only reaches as far as cube_daily does, so it is the
   * fallback rather than the first choice.
   */
  const lim = Number(top) > 0 ? Math.floor(Number(top)) : 0

  if (readFromFiles()) {
    let rows
    if (f.locations?.length) {
      rows = filterRows(fileDailyAll(brand), brand, f)
    } else {
      rows = filterRows(fileArticleDailyAll(brand), brand, f)
    }
    const agg = new Map()
    for (const r of rows) {
      const p = String(r.product ?? '')
      if (!agg.has(p)) agg.set(p, { ProductName_Fixed_Option: p, Actual_Qty: 0, Forecast_Qty: 0 })
      const e = agg.get(p)
      e.Actual_Qty += Number(r.actual) || 0
      e.Forecast_Qty += Number(r.forecast) || 0
    }
    let result = [...agg.values()].sort((a, b) => (b.Actual_Qty || 0) - (a.Actual_Qty || 0))
    if (lim > 0) result = result.slice(0, lim)
    return result
  }

  const limit = lim > 0 ? ` LIMIT ${lim}` : ''

  // A branch filter forces the detail table, which has no monthly twin — it is
  // already confined to a few months, so a window it can answer is small.
  if (f.locations?.length) {
    const w = where(brand, f)
    return rowsOf(
      `SELECT product AS "ProductName_Fixed_Option",
              SUM(actual)   AS "Actual_Qty",
              SUM(forecast) AS "Forecast_Qty"
         FROM cube_daily
        WHERE ${w.sql}
        GROUP BY product
        ORDER BY SUM(actual) DESC${limit}`,
      w.args
    )
  }

  const filters = { sql: [], args: [] }
  if (f.products?.length) {
    filters.sql.push(`product IN (${f.products.map(() => '?').join(', ')})`)
    filters.args.push(...f.products.map(String))
  }

  return sumOverWindow({
    brand,
    daily: 'cube_article_daily',
    monthly: 'cube_article_monthly',
    group: ['product'],
    select: `product AS "ProductName_Fixed_Option",
             SUM(actual)   AS "Actual_Qty",
             SUM(forecast) AS "Forecast_Qty"`,
    filters,
    from: f.dateFrom,
    to: f.dateTo,
    order: 'SUM(actual) DESC',
    limit,
  })
}

/**
 * Article-grain rows for the Products page.
 *
 * cube_article_daily has no branch column, so this only answers when no branch
 * filter is applied — canAnswerArticles enforces that rather than leaving it to
 * the caller to remember.
 */
/* ------------------------------------------------------- slicer lists --- */

/**
 * The values a slicer offers, from the local copy.
 *
 * These were the slowest thing in the application and nobody noticed, because
 * the cost only appears with several brands selected: one DAX query per list
 * per brand, so six lists across nine brands is fifty-four queries and about
 * four and a half seconds before a dropdown opens.
 *
 * Three of those lists are columns the copy already holds. Answering them here
 * leaves only the recipe-side lists to fetch, and those belong to a model the
 * copy does not mirror.
 *
 * The same filters apply as anywhere else, so the lists still cross-filter each
 * other: narrowing to one branch narrows the product list to what that branch
 * sells, exactly as the live query does.
 */
export async function locations(brand, f) {
  if (readFromFiles()) {
    const table = f.products?.length ? 'cube_daily' : 'cube_location_daily'
    let rows = table === 'cube_location_daily' ? fileLocationDailyAll(brand) : fileDailyAll(brand)
    rows = filterRows(rows, brand, { ...f, locations: null })
    const set = new Set()
    for (const r of rows) {
      const v = String(r.location ?? '')
      if (v) set.add(v)
    }
    return [...set].sort()
  }

  const { sql, args } = where(brand, { ...f, locations: null })
  // The branch rollup carries every branch for the whole calendar; only a
  // product filter needs the table that has a product column to filter on.
  const table = f.products?.length ? 'cube_daily' : 'cube_location_daily'
  const rows = await rowsOf(
    `SELECT DISTINCT location AS v FROM ${table} WHERE ${sql} AND location <> '' ORDER BY location`,
    args
  )
  return rows.map((r) => r.v)
}

export async function products(brand, f) {
  if (readFromFiles()) {
    let rows
    if (f.locations?.length) {
      rows = filterRows(fileDailyAll(brand), brand, { ...f, products: null })
    } else {
      rows = filterRows(fileArticleDailyAll(brand), brand, { ...f, products: null })
    }
    const set = new Set()
    for (const r of rows) {
      const v = String(r.product ?? '')
      if (v) set.add(v)
    }
    return [...set].sort()
  }

  // A branch filter falls back to the detail table, which has no monthly twin.
  // It is confined to a few months anyway, so that scan is small either way.
  if (f.locations?.length) {
    const { sql, args } = where(brand, { ...f, products: null })
    const rows = await rowsOf(
      `SELECT DISTINCT product AS v FROM cube_daily WHERE ${sql} AND product <> '' ORDER BY product`,
      args
    )
    return rows.map((r) => r.v)
  }

  const rows = await distinctOverWindow({
    brand,
    daily: 'cube_article_daily',
    monthly: 'cube_article_monthly',
    columns: ['product AS v'],
    where: "product <> ''",
    from: f.dateFrom,
    to: f.dateTo,
    order: 'v',
  })
  return rows.map((r) => r.v)
}

/**
 * Articles, with the product they belong to.
 *
 * Only when no branch is chosen: the article table is kept without a location
 * column, because carrying one would make it four hundred thousand rows a brand
 * rather than thirty-seven thousand. A branch-filtered article list therefore
 * has to go live, and says so by refusing here.
 */
export async function articleNames(brand, f) {
  if (f?.locations?.length) return null

  if (readFromFiles()) {
    const rows = filterRows(fileArticleDailyAll(brand), brand, { ...f, locations: null, products: null })
    const seen = new Map()
    for (const r of rows) {
      const v = String(r.article ?? '')
      if (v && !seen.has(v)) seen.set(v, String(r.product ?? ''))
    }
    return [...seen.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([v, p]) => ({ value: v, label: v, hint: p }))
  }

  const rows = await distinctOverWindow({
    brand,
    daily: 'cube_article_daily',
    monthly: 'cube_article_monthly',
    columns: ['article AS v', 'product AS p'],
    where: "article <> ''",
    from: f.dateFrom,
    to: f.dateTo,
    order: 'v',
  })
  return rows.map((r) => ({ value: r.v, label: String(r.v), hint: r.p || '' }))
}

/** Which of the asked-for lists this copy can answer for that brand. */
/**
 * The three recipe-side lists, from the copy.
 *
 * Scoped by brand and window only — deliberately not by each other, which is
 * what the live query does too: choosing a recipe group should not empty the
 * component list you are about to choose from.
 */
async function recipeList(brand, f, column) {
  if (readFromFiles()) {
    const rows = filterRows(fileComponentDailyAll(brand), brand, f)
    const seen = new Set()
    const out = []
    for (const r of rows) {
      const raw = r[column]
      const v = typeof raw === 'string' ? raw.trim() : raw
      const k = String(v ?? '')
      if (!k || seen.has(k)) continue
      seen.add(k)
      out.push(v)
    }
    return out.sort((a, b) => (String(a) < String(b) ? -1 : 1))
  }

  const rows = await distinctOverWindow({
    brand,
    daily: 'cube_component_daily',
    monthly: 'cube_component_monthly',
    columns: [`TRIM(${column}) AS v`],
    where: `TRIM(${column}) <> ''`,
    from: f.dateFrom,
    to: f.dateTo,
    order: 'v',
  })
  const seen = new Set()
  const out = []
  for (const r of rows) {
    const v = typeof r.v === 'string' ? r.v.trim() : r.v
    const k = String(v)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(v)
  }
  return out
}

export async function listsFor(brand, f, need) {
  const out = {}
  const wanted = need ?? []

  if (canAnswer(brand, f)) {
    for (const key of wanted) {
      if (key === 'locations') out.locations = await locations(brand, f)
      if (key === 'products') out.products = await products(brand, f)
      if (key === 'articleNames' || key === 'articles') {
        const rows = await articleNames(brand, f)
        if (!rows) continue
        out.articleNames = rows
        out.articles = rows.map((r) => r.value)
      }
    }
  }

  // Future-only windows: the cube has no rows for 2027, but locations don't
  // change by year. Pull distinct locations from the year unit cache so the
  // slicer works even when Power BI is unreachable.
  if (!out.locations && wanted.includes('locations')) {
    const from = String(f?.dateFrom ?? '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(from) && from > new Date().toISOString().slice(0, 10) && isUnitCacheReady(brand)) {
      const rows = cachedUnitRows(brand, f, { grain: { location: true, date: true }, withProduct: false, rounded: false })
      if (rows?.length) {
        const set = new Set()
        for (const r of rows) if (r.location) set.add(r.location)
        if (set.size) out.locations = [...set].sort()
      }
    }
  }

  /*
   * The recipe lists have their own gate.
   *
   * They come from a different table with a different shape, and it can be
   * populated when the branch-grain one is not. Asking canAnswer for them would
   * refuse the whole Ingredients page's dropdowns whenever a branch was picked,
   * even though these three lists never depended on the branch.
   */
  if (canAnswerComponents(brand, f)) {
    for (const [key, column] of [
      ['items', 'item'],
      ['recipeGroups', 'recipe'],
      ['nodeTypes', 'node_type'],
    ]) {
      if (wanted.includes(key)) out[key] = await recipeList(brand, f, column)
    }
  }

  return out
}

/**
 * The Ingredients page, from the copy.
 *
 * This page went to Power BI on every single request — the recipe side was
 * never copied at all — which made it the slowest page in the app for every
 * date range rather than only for the uncovered ones.
 *
 * cube_component_daily has no branch column, so a branch filter still goes
 * live. It does have the recipe group, the item, the unit and the production
 * type, which is every dimension this page filters or groups on.
 */
const COMPONENT_FILTERS = new Set([
  // Applied after the rows are built, from the outbound copy, so it does not
  // narrow the query itself.
  'supply',
  /*
   * The page locks and the Transaction type slicer - 2 Dec 2026. Both are
   * applied by routes/api.js to the ASSEMBLED rows (`responsibility` by the
   * department rule, `transferTypes` by the issue direction); neither reaches
   * the component query, which never had a column for either. Left out, they
   * made the gate refuse every Stock Article request - all nine brands went
   * to Power BI live on every load, and BBT/Yelo's locally built Product Mix
   * (insights/localMix.js) was never read.
   */
  'responsibility',
  'transferTypes',
  /*
   * The same treatment, for the same reason.
   *
   * `withRecipeKind` and `withStatus` in routes/api.js filter the assembled
   * rows, so neither narrows the query either. Left out of this set they read
   * as filters the copy has no column for, and the whole Stock Article table
   * fell back to a live component query the moment either slicer was touched --
   * on the 8s budget, because `heavy(grain)` is false without a branch split.
   * Nine brands of that answers "Could not reach Power BI". Status is not even
   * a cube column: it is classified per article at request time, so filtering
   * it in SQL was never possible and post-hoc is the only place it can happen.
   */
  'recipeKinds',
  'statuses',
  /*
   * And the article category, for the same reason again.
   *
   * `withCategory` in routes/api.js stamps it from the Inventory Control
   * article master and filters the assembled rows, so it narrows nothing here.
   * Left out of this set it read as a filter the copy has no column for, and
   * selecting a category sent the whole page to a live component query that
   * knows nothing about categories - which came back with every category on it,
   * looking exactly like a filter that does nothing.
   */
  'categories',
  /*
   * And the production source, for the same reason a third time.
   *
   * `withProductionSource` in routes/api.js stamps it from the movement facts
   * and filters the assembled rows, so it narrows nothing here. Left out of
   * this set, opening a production-source page would send every request to a
   * live component query that knows nothing about production sources.
   */
  'prodSources',
  /*
   * And the two warehouse-model slicers, for the same reason a fourth time.
   *
   * `withOrderingChannel` stamps Transaction Type, Path and Transfer Status
   * from the warehouse model and filters the assembled rows, so neither
   * narrows anything here.
   *
   * `channels` was missing until 3 Nov 2026 - an oversight when the slicer was
   * added, not a decision. Selecting a Transaction Type sent all nine brands to
   * a live component query that knows nothing about channels, on the 8s budget:
   * slow at best, "Could not reach Power BI" at worst, and the filter appeared
   * to do nothing either way. `transferStatus` is added with it so the new
   * slicer cannot repeat it.
   */
  'channels',
  'transferStatus',
  /*
   * And the Consumption page's Variance slicer, for the same reason a fifth
   * time. `withOracleConsumption` stamps the flag from the FM Sales model and
   * filters the assembled rows, so it narrows nothing here. Left out of this
   * set, picking Variance would send every brand to a live component query
   * that has never heard of it - slow, and the filter would appear to do
   * nothing, which is exactly how `channels` failed on 3 Nov 2026.
   */
  'varianceFlags',
  /*
   * And the New Article slicer, for the same reason a sixth time - 25 Nov 2026.
   *
   * `withArticleStatus` in routes/api.js stamps New / Returning from the
   * first-seen ledger and filters the assembled rows, so it narrows nothing
   * here. Left out of this set, selecting New or Returning sent every brand to
   * a live component query that has no column for it - which is precisely how
   * `channels` failed on 3 Nov 2026 and how `categories` failed before it.
   *
   * An oversight when the slicer was added on 22 Nov, not a decision: the
   * post-hoc stamp was written the same day and this set was not updated with
   * it.
   */
  'newArticle',
  'brand',
  'brands',
  'dateFrom',
  'dateTo',
  'items',
  'recipeGroups',
  'nodeTypes',
])

/**
 * Can the recipe copy apply these filters at all - leaving dates aside?
 *
 * Split out of `canAnswerComponents` on 17 Nov 2026, because the planned-year
 * routing override needs exactly one half of it. A planned window may ignore
 * what the copy's DATES cover, since the planned path reads the base-year
 * window instead; it may never ignore what the copy's COLUMNS can narrow by.
 *
 * Kept as one exported predicate rather than duplicated at the call site, so
 * the two routes cannot drift: an `articles` filter the copy silently dropped
 * would return the whole brand's rows under a heading naming one article.
 */
export function componentFiltersSupported(filters = {}) {
  if (filters.locations?.length) return false
  // A product filter narrows which recipes are in play, and the copy has no
  // product column on the recipe side to work that out from.
  if (filters.products?.length || filters.articles?.length) return false

  for (const key of Object.keys(filters)) {
    const v = filters[key]
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) continue
    if (HARMLESS.has(key)) continue
    if (!COMPONENT_FILTERS.has(key)) return false
  }
  return true
}

export function canAnswerComponents(brand, filters = {}) {
  if (!componentFiltersSupported(filters)) return false

  const cover = coverageCache.get(brand)
  if (!cover) return false
  if (!filters.dateFrom || !filters.dateTo) return false
  // The recipe copy's own dates. It is fetched separately and can be behind the
  // rest, so borrowing the wide range would claim days it does not hold.
  if (!cover.comp_from || !cover.comp_to) return false
  if (!within(cover, { from: cover.comp_from, to: cover.comp_to }, filters)) return false
  if (!(Number(cover.components ?? 0) > 0)) return false

  /*
   * Complete, not merely spanning.
   *
   * The two dates above are a MIN and a MAX, and `components > 0` only says the
   * table is not empty - so a brand holding a handful of rows scattered across
   * six months passed every test here and then answered a month's question with
   * those rows. Nothing errored. The page simply came back nearly empty, which
   * reads as "there is almost nothing to make" rather than "the copy could not
   * answer this".
   *
   * Measured 28 Sep 2026 on the Production page: the live query returns 1,151
   * rows for 1-26 Sep across nine brands, and a thin copy answered 8.
   *
   * So the copy must hold a row for EVERY day it claims, or it does not get to
   * claim it. A gap sends the question to Power BI - slower, and right, which
   * is the trade this whole module is built on.
   *
   * Null means the count predates this check. Refusing is the safe direction:
   * the next extract fills it, and until then the page is slow rather than
   * wrong.
   *
   * Both figures are measured at extract time, against the dates the table
   * really holds. `comp_to` above is widened in memory for a planned year -
   * see `widenForPlans` - so deriving the span from it here would demand days
   * the extract was never asked for and refuse every planned brand outright.
   */
  const days = cover.comp_days
  const span = cover.comp_span
  if (days === null || days === undefined || span === null || span === undefined) return false
  return Number(days) >= Number(span)
}

export async function componentLevel(brand, f, grain = {}) {
  guardPlanBoundary(brand, f)
  guardForecastSource(brand, f)
  /*
   * A planned year, sized the same way the product level is.
   *
   * This is not a second method. Component_Forecast_Qty is the sum over every
   * recipe naming the article of (product quantity x recipe quantity per unit),
   * which is LINEAR in product quantity — so multiplying each component row by
   * the same factor gives exactly what re-exploding the sized products through
   * the recipe tree would give. The tree is untouched and the arithmetic is
   * identical.
   *
   * Linearity is why the seasonal change needed nothing here: swapping an
   * annual ratio for a window factor changes the number being multiplied, not
   * the fact that multiplying is valid.
   */
  const plan = planWindow(brand, f)
  if (plan) {
    const mix = await planMix(brand, plan, f)
    /*
     * SAID, NOT SHOWN AS AN EMPTY TABLE.
     *
     * This returned `[]`, which is the one answer that cannot be told apart
     * from "there is nothing to make here". The plan passed `forecastUsable`,
     * so the guards above let the window through, and then the sizing failed
     * for a different reason and took the whole recipe side of the page with
     * it without a word.
     *
     * Two things can fail here and the message names which:
     *
     *   no size    neither the sales copy nor the plan's own share puts a
     *              figure on this window
     *   no mix     the equivalent base-year window has no sales to borrow a
     *              product mix from, and neither does the base year entire
     *
     * Thrown with a status so `fromCopyOrLive` lets it past rather than
     * retrying it against Power BI, which has no 2027 recipe data to offer.
     */
    if (!mix) {
      const err = new Error(
        `${plan.year} cannot be sized for ${brand} over ${f.dateFrom} to ${f.dateTo}: ` +
          `the plan is usable, but there is no base-year sales window to take a product mix from ` +
          `(${plan.from} to ${plan.to}, and ${plan.fallbackFrom} to ${plan.fallbackTo} as a fallback) ` +
          `or no sales figure to size it to. ` +
          `The recipe side of this page is left out rather than shown as nothing to make.`
      )
      err.status = 503
      throw err
    }
    const rows = await componentLevel(brand, { ...f, dateFrom: mix.from, dateTo: mix.to }, grain)
    return rows.map((r) => ({
      ...r,
      Component_Actual_Qty: 0,
      Component_Forecast_Qty: (Number(r.Component_Forecast_Qty) || 0) * mix.factor,
    }))
  }

  if (readFromFiles()) {
    let rows = fileComponentDailyAll(brand)
    rows = rows.filter(r => r.brand === brand && r.date >= f.dateFrom && r.date <= f.dateTo)
    for (const [key, column] of [['items', 'item'], ['recipeGroups', 'recipe'], ['nodeTypes', 'node_type']]) {
      if (f[key]?.length) {
        const set = new Set(f[key].map(v => String(v).trim()))
        rows = rows.filter(r => set.has(String(r[column] ?? '').trim()))
      }
    }
    if (grain.date) {
      const agg = new Map()
      for (const r of rows) {
        const nt = String(r.node_type ?? '').trim()
        const key = `${r.date}|${r.recipe}|${r.item}|${r.article}|${r.bu}|${nt}`
        if (!agg.has(key)) agg.set(key, {
          Date: r.date, 'Recipe Group': r.recipe, Item: r.item,
          'Item No.': r.article, BU: r.bu, 'Node Type': nt,
          Component_Actual_Qty: 0, Component_Forecast_Qty: 0,
        })
        const e = agg.get(key)
        e.Component_Actual_Qty += Number(r.actual) || 0
        e.Component_Forecast_Qty += Number(r.forecast) || 0
      }
      return [...agg.values()].sort((a, b) => (b.Component_Forecast_Qty || 0) - (a.Component_Forecast_Qty || 0))
    }
    const agg = new Map()
    for (const r of rows) {
      const nt = String(r.node_type ?? '').trim()
      const key = `${r.recipe}|${r.item}|${r.article}|${r.bu}|${nt}`
      if (!agg.has(key)) agg.set(key, {
        'Recipe Group': r.recipe, Item: r.item, 'Item No.': r.article,
        BU: r.bu, 'Node Type': nt,
        Component_Actual_Qty: 0, Component_Forecast_Qty: 0,
      })
      const e = agg.get(key)
      e.Component_Actual_Qty += Number(r.actual) || 0
      e.Component_Forecast_Qty += Number(r.forecast) || 0
    }
    return [...agg.values()].sort((a, b) => (b.Component_Forecast_Qty || 0) - (a.Component_Forecast_Qty || 0))
  }

  // The recipe-side predicates, held apart from the date and the brand so the
  // same list can be dropped into either grain's query.
  const filters = { sql: [], args: [] }
  for (const [key, column] of [
    ['items', 'item'],
    ['recipeGroups', 'recipe'],
    ['nodeTypes', 'node_type'],
  ]) {
    if (f[key]?.length) {
      filters.sql.push(`TRIM(${column}) IN (${f[key].map(() => '?').join(', ')})`)
      filters.args.push(...f[key].map((v) => String(v).trim()))
    }
  }

  const sql = ['brand = ?', 'date >= ?', 'date <= ?', ...filters.sql]
  const args = [brand, f.dateFrom, f.dateTo, ...filters.args]

  /*
   * Split by day, only the daily table will do — the monthly rollup has thrown
   * the day away, which is the whole reason it is small. Everything else reads
   * both grains.
   */
  if (grain.date) {
    return rowsOf(
      `SELECT date AS "Date",
              recipe    AS "Recipe Group",
              item      AS "Item",
              article   AS "Item No.",
              bu        AS "BU",
              TRIM(node_type) AS "Node Type",
              SUM(actual)   AS "Component_Actual_Qty",
              SUM(forecast) AS "Component_Forecast_Qty"
         FROM cube_component_daily
        WHERE ${sql.join(' AND ')}
        GROUP BY date, recipe, item, article, bu, TRIM(node_type)
        ORDER BY SUM(forecast) DESC`,
      args
    )
  }

  return sumOverWindow({
    brand,
    daily: 'cube_component_daily',
    monthly: 'cube_component_monthly',
    group: ['recipe', 'item', 'article', 'bu', 'node_type'],
    select: `recipe    AS "Recipe Group",
             item      AS "Item",
             article   AS "Item No.",
             bu        AS "BU",
             TRIM(node_type) AS "Node Type",
             SUM(actual)   AS "Component_Actual_Qty",
             SUM(forecast) AS "Component_Forecast_Qty"`,
    filters,
    from: f.dateFrom,
    to: f.dateTo,
    order: 'SUM(forecast) DESC',
  })
}

/**
 * Outbound from the copy, by article, for a window.
 *
 * Returns null when the copy does not hold the window, so the caller can ask
 * Warehouse Analytics instead rather than reporting that nothing moved.
 */
/**
 * The part of the window outbound can actually answer for.
 *
 * A window running to the end of the month reaches past the last day the
 * warehouse has reported, and refusing it outright blanked the entire Outbound
 * column — and Accuracy with it — for anybody looking at the month they are
 * ordering for. What has already gone out this month is exactly what they need
 * to see beside the requirement.
 *
 * So the end is clamped to the last day held and the start is not: reaching
 * back before the copy begins is a real hole and would understate the figure,
 * while reaching forward is only asking about days that have not happened yet.
 */
function outboundWindow(cover, f) {
  if (!cover?.out_from || !cover?.out_to) return null
  if (!f?.dateFrom || !f?.dateTo) return null
  if (f.dateFrom < cover.out_from) return null
  // Entirely in the future: nothing has gone out, and nothing is the answer.
  if (f.dateFrom > cover.out_to) return null
  return { from: f.dateFrom, to: f.dateTo > cover.out_to ? cover.out_to : f.dateTo }
}

export async function outboundByArticle(brand, f) {
  const win = outboundWindow(coverageCache.get(brand), f)
  if (!win) return null

  if (readFromFiles()) {
    const src = fileOutboundDailyAll(brand)
      .filter(r => r.date >= win.from && r.date <= win.to)
    const agg = new Map()
    for (const r of src) {
      const a = String(r.article)
      agg.set(a, (agg.get(a) || 0) + (Number(r.qty) || 0))
    }
    return agg
  }
  const rows = await sumOverWindow({
    brand,
    daily: 'cube_outbound_daily',
    monthly: 'cube_outbound_monthly',
    group: ['article'],
    select: 'article, SUM(qty) AS qty',
    filters: { sql: [], args: [] },
    values: ['qty'],
    from: win.from,
    to: win.to,
    order: 'SUM(qty) DESC',
  })

  const out = new Map()
  for (const r of rows) out.set(String(r.article), Number(r.qty) || 0)
  return out
}

/**
 * Outbound totalled per day, for a trend rather than a table.
 *
 * The article split is what makes `outboundByArticleDay` expensive to send to a
 * browser — thirty days of three and a half thousand articles is a hundred
 * thousand rows to draw thirty points with. This aggregates in the database and
 * returns one row per day.
 *
 * `articles` narrows it to a set when one is given, which is how the supply
 * filter reaches this query: supply is a property of the article, decided by
 * whether the warehouse has shipped it in six months, so it is applied as a
 * list of articles rather than as a column that exists here.
 */
export async function outboundByDay(brand, f, articles = null) {
  const win = outboundWindow(coverageCache.get(brand), f)
  if (!win) return null
  if (articles && !articles.size) return new Map()

  if (readFromFiles()) {
    const src = fileOutboundDailyAll(brand)
      .filter(r => r.date >= win.from && r.date <= win.to && (!articles || articles.has(String(r.article))))
    const agg = new Map()
    for (const r of src) {
      const d = String(r.date).slice(0, 10)
      agg.set(d, (agg.get(d) || 0) + (Number(r.qty) || 0))
    }
    return new Map([...agg.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
  }
  const rows = await rowsOf(
    `SELECT date, SUM(qty) AS qty
       FROM cube_outbound_daily
      WHERE brand = ? AND date >= ? AND date <= ?
      ${articles ? `AND article IN (${[...articles].map(() => '?').join(', ')})` : ''}
      GROUP BY date
      ORDER BY date ASC`,
    articles ? [brand, win.from, win.to, ...articles] : [brand, win.from, win.to]
  )
  const out = new Map()
  for (const r of rows) out.set(String(r.date).slice(0, 10), Number(r.qty) || 0)
  return out
}

/**
 * Forecast sales per day — the shape the warehouse forecast is spread over.
 *
 * The constant method gives one figure for the whole window: a rate per unit
 * sold, times the sales forecast for that window. Because the rate is a
 * constant, the window figure decomposes exactly — a day's share of the
 * warehouse forecast is that day's share of the sales forecast, and the days
 * sum back to precisely the window total. That is why the trend can be drawn
 * without a second, differently-defined forecast to disagree with the first.
 */
export async function forecastSalesByDay(brand, f, { allBrands = false } = {}) {
  if (!f?.dateFrom || !f?.dateTo) return new Map()
  if (readFromFiles()) {
    const src = allSalesDaily(brand, allBrands)
      .filter(r => r.date >= f.dateFrom && r.date <= f.dateTo)
    const agg = new Map()
    for (const r of src) {
      const d = String(r.date).slice(0, 10)
      agg.set(d, (agg.get(d) || 0) + (Number(r.value) || 0))
    }
    return new Map([...agg.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
  }
  const rows = await rowsOf(
    `SELECT date, SUM(value) AS forecast
       FROM cube_sales_daily
      WHERE ${allBrands ? '' : 'brand = ? AND '}date >= ? AND date <= ?
      GROUP BY date
      ORDER BY date ASC`,
    allBrands ? [f.dateFrom, f.dateTo] : [brand, f.dateFrom, f.dateTo]
  )
  const out = new Map()
  for (const r of rows) out.set(String(r.date).slice(0, 10), Number(r.forecast) || 0)
  return out
}

/** The same, split by day, for a table that is. */
export async function outboundByArticleDay(brand, f) {
  const win = outboundWindow(coverageCache.get(brand), f)
  if (!win) return null

  if (readFromFiles()) {
    const src = fileOutboundDailyAll(brand)
      .filter(r => r.date >= win.from && r.date <= win.to)
    const agg = new Map()
    for (const r of src) {
      const key = `${r.article}|${String(r.date).slice(0, 10)}`
      agg.set(key, (agg.get(key) || 0) + (Number(r.qty) || 0))
    }
    return agg
  }
  const rows = await rowsOf(
    `SELECT date, article, SUM(qty) AS qty
       FROM cube_outbound_daily
      WHERE brand = ? AND date >= ? AND date <= ?
      GROUP BY date, article`,
    [brand, win.from, win.to]
  )
  const out = new Map()
  for (const r of rows) out.set(`${r.article}|${String(r.date).slice(0, 10)}`, Number(r.qty) || 0)
  return out
}

/**
 * Every article the warehouse has ever shipped to this brand.
 *
 * The point is to tell two different zeros apart. An article the warehouse ships
 * to this brand regularly and did not ship this month is a real zero, and the
 * forecast asking for it anyway is a real miss. An article the warehouse has
 * never once shipped to this brand cannot be measured at all — it reaches the
 * shops another way, or its code does not match — and scoring it zero says the
 * forecast is wrong about something nobody has any evidence on.
 *
 * Measured over the whole outbound copy rather than the requested window, which
 * is the point: a month tells you nothing about whether an article exists.
 *
 * Cached because it changes only when the extract runs, and it is asked once per
 * brand per request.
 */
const shippedCache = new Map()

export async function articlesShippedTo(brand) {
  const held = shippedCache.get(brand)
  if (held) return held
  if (readFromFiles()) {
    const monthly = fileOutboundMonthly(brand)
    const out = new Set(monthly.map(r => String(r.article)))
    shippedCache.set(brand, out)
    return out
  }
  const rows = await rowsOf('SELECT DISTINCT article FROM cube_outbound_monthly WHERE brand = ?', [brand])
  const out = new Set(rows.map((r) => String(r.article)))
  shippedCache.set(brand, out)
  return out
}

/** Dropped when the extract rewrites outbound, so a new article shows up. */
export function forgetShipped() {
  shippedCache.clear()
}

/**
 * The brand's own sales, month by month.
 *
 * The denominator of the warehouse constant: how much this brand sold in a
 * month, in the same units the forecast counts. Actuals for the months behind
 * us, the forecast for the month ahead.
 */
export async function monthlySales(brand, months, { allBrands = false } = {}) {
  if (!months?.length) return new Map()
  /*
   * The catch-all bucket has no sales of its own.
   *
   * It stands for the central kitchen, the bakery, head office and FM — real
   * consumers with no forecast behind them. Asked for "its" sales it returns
   * nothing, every month is unusable, and every constant derived from it comes
   * out empty, which is why WH forecast stayed blank on exactly the articles
   * the outbound fix had just filled in. Measured against every brand's sales
   * together it has a denominator again, and the rate it produces is per item
   * the business sells rather than per item one brand sells.
   */
  /*
   * The denominator is the OBSERVED sales, not the model's forecast of them.
   *
   * Both fields read `value` until 24 Sep 2026 - SUM('FORECAST (2)'[Totalsale])
   * - so `actual` was an alias for Totalsale and the column holding the real
   * actuals was read by nobody. Over a completed month the two are identical,
   * measured across all nine brands and all six training months, so naming them
   * honestly moved no figure.
   *
   * `actual` is the observed sales, and it is what the constant divides by.
   * `forecast` is SUM('FORECAST (2)'[Totalsale]) - actual for a day that has
   * happened, the model's forecast for one that has not. No caller reads it; it
   * is kept so the row carries both figures.
   *
   * From 24 Sep 2026 the actual prefers `actual_fc`, which is
   * SUM('FORECAST'[Actual Sales]) from the one model covering every brand,
   * falling back per day to `actual` - SUM('FORECAST (2)'[Actual Sales]) from
   * the brand's own model - wherever the master has no figure. Per brand, that
   * column had drifted in four of seven datasets and put 29,673.19 of a
   * 46,630.80 variance on one audited article's denominator.
   *
   * COALESCE per row rather than per month, so a partly-filled master month
   * still totals correctly instead of falling back wholesale.
   *
   * This function has exactly one caller, `constantsFor`, which is what backs
   * Warehouse Forecast, Stock Article and the Sales Plan's article forecast -
   * the three places asked to move. Nothing else reads it.
   */
  if (readFromFiles()) {
    const monthSet = new Set(months)
    const src = allSalesDaily(brand, allBrands)
      .filter(r => monthSet.has(String(r.date).slice(0, 7)))
    const agg = new Map()
    for (const r of src) {
      const m = String(r.date).slice(0, 7)
      if (!agg.has(m)) agg.set(m, { actual: 0, forecast: 0 })
      const e = agg.get(m)
      const act = r.actual_fc ?? r.actual
      e.actual += (act !== null && act !== undefined && Number.isFinite(Number(act))) ? Number(act) : 0
      e.forecast += Number(r.value) || 0
    }
    return agg
  }
  const rows = await rowsOf(
    `SELECT LEFT(date, 7) AS month,
            SUM(COALESCE(actual_fc, actual)) AS actual,
            SUM(value)  AS forecast
       FROM cube_sales_daily
      WHERE ${allBrands ? '' : 'brand = ? AND '}LEFT(date, 7) IN (${months.map(() => '?').join(', ')})
      GROUP BY LEFT(date, 7)`,
    allBrands ? [...months] : [brand, ...months]
  )
  const out = new Map()
  for (const r of rows) {
    out.set(String(r.month), { actual: Number(r.actual) || 0, forecast: Number(r.forecast) || 0 })
  }
  return out
}

/** What went out to this brand, by article and by month. */
export async function outboundByMonth(brand, months) {
  if (!months?.length) return new Map()
  if (readFromFiles()) {
    const monthSet = new Set(months)
    const monthly = fileOutboundMonthly(brand).filter(r => monthSet.has(r.month))
    const out = new Map()
    for (const r of monthly) {
      const a = String(r.article)
      if (!out.has(a)) out.set(a, new Map())
      out.get(a).set(String(r.month), Number(r.qty) || 0)
    }
    return out
  }
  const rows = await rowsOf(
    `SELECT article, month, qty
       FROM cube_outbound_monthly
      WHERE brand = ? AND month IN (${months.map(() => '?').join(', ')})`,
    [brand, ...months]
  )
  const out = new Map()
  for (const r of rows) {
    const a = String(r.article)
    if (!out.has(a)) out.set(a, new Map())
    out.get(a).set(String(r.month), Number(r.qty) || 0)
  }
  return out
}

/*
 * `componentMonthlyByArticle` lived here from 15 Nov 2026 and was removed the
 * same day.
 *
 * It read PM theoretical per article per month out of `cube_component_monthly`
 * for the Variance Analysis trend. That page then had to restrict itself to
 * Level 1 recipe lines, and the copy carries no Level column at all - so the
 * query could not answer the question it existed for. The page reads it from
 * Power BI instead; see `insights/recipeLevel.js`.
 *
 * Recorded rather than deleted silently because the obvious next idea is to
 * put it back: if Level is ever added to the cube, this is the shape to
 * restore, with a level filter on the WHERE.
 */

/**
 * The same shape, from the production sites rather than the warehouse.
 *
 * Feeds the PA forecast. Identical signature to `outboundByMonth` above so the
 * rate model can be pointed at either source without knowing which it has.
 */
export async function siteOutboundByMonth(brand, months) {
  if (!months?.length) return new Map()
  if (readFromFiles()) {
    const monthSet = new Set(months)
    const rows = fileSiteOutboundAll(brand).filter(r => monthSet.has(r.month))
    const out = new Map()
    for (const r of rows) {
      const a = String(r.article)
      if (!out.has(a)) out.set(a, new Map())
      out.get(a).set(String(r.month), Number(r.qty) || 0)
    }
    return out
  }
  const rows = await rowsOf(
    `SELECT article, month, qty
       FROM cube_site_outbound_monthly
      WHERE brand = ? AND month IN (${months.map(() => '?').join(', ')})`,
    [brand, ...months]
  )
  const out = new Map()
  for (const r of rows) {
    const a = String(r.article)
    if (!out.has(a)) out.set(a, new Map())
    out.get(a).set(String(r.month), Number(r.qty) || 0)
  }
  return out
}

/**
 * The same site history with the destination folded away.
 *
 * `siteOutboundByMonth` above is keyed on the brand that received the goods,
 * which is right wherever the forecast is compared with that brand's sales. It
 * cannot answer for an article that reaches no brand at all - every Yelo
 * Factory article is in that position, so the rate model found no history for
 * them under any brand key and the Forecast column read blank while Outbound
 * beside it showed real quantities.
 *
 * Returns article -> month -> qty, summed over every destination.
 */
export async function siteOutboundAllByMonth(months) {
  if (!months?.length) return new Map()
  if (readFromFiles()) {
    const monthSet = new Set(months)
    const all = fileSiteOutboundAllBrands().filter(r => monthSet.has(r.month))
    const agg = new Map()
    for (const r of all) {
      const key = `${r.article}|${r.month}`
      if (!agg.has(key)) agg.set(key, { article: r.article, month: r.month, qty: 0 })
      agg.get(key).qty += Number(r.qty) || 0
    }
    const out = new Map()
    for (const v of agg.values()) {
      const a = String(v.article)
      if (!out.has(a)) out.set(a, new Map())
      out.get(a).set(String(v.month), v.qty)
    }
    return out
  }
  const rows = await rowsOf(
    `SELECT article, month, SUM(qty) AS qty
       FROM cube_site_outbound_monthly
      WHERE month IN (${months.map(() => '?').join(', ')})
      GROUP BY article, month`,
    months
  )
  const out = new Map()
  for (const r of rows) {
    const a = String(r.article)
    if (!out.has(a)) out.set(a, new Map())
    out.get(a).set(String(r.month), Number(r.qty) || 0)
  }
  return out
}

/** The brand's forecast sales over an arbitrary window, from the copy. */
/**
 * Actual sales for the window, the twin of forecastSales.
 *
 * Same table, same window, the other column. It exists so a quantity derived
 * from the sales forecast can have a counterpart derived from the sales that
 * happened — which is the only way an article with no recipe can be scored the
 * way a recipe article is.
 */
export async function actualSales(brand, f, { allBrands = false } = {}) {
  if (!f?.dateFrom || !f?.dateTo) return null
  if (readFromFiles()) {
    const src = allSalesDaily(brand, allBrands)
      .filter(r => r.date >= f.dateFrom && r.date <= f.dateTo)
    if (!src.length) return null
    let total = 0
    for (const r of src) total += Number(r.value) || 0
    return Number.isFinite(total) ? total : null
  }
  const rows = await rowsOf(
    `SELECT SUM(value) AS actual
       FROM cube_sales_daily
      WHERE ${allBrands ? '' : 'brand = ? AND '}date >= ? AND date <= ?`,
    allBrands ? [f.dateFrom, f.dateTo] : [brand, f.dateFrom, f.dateTo]
  )
  const v = Number(rows[0]?.actual)
  return Number.isFinite(v) ? v : null
}

/**
 * The sales forecast for a window as it stood before that window began.
 *
 * Answers the question `forecastSales` cannot answer about a finished month:
 * not "what did it sell" but "what did we think it would". Takes the newest
 * vintage stamped strictly before the window's first day - the last forecast
 * made while the month was still entirely ahead.
 *
 * Returns null when no such vintage exists, which is the normal answer for
 * every month that closed before the vintage table shipped. The caller falls
 * back to the training window's own sales rate; it must not fall back to the
 * window's actuals, which is the leak this exists to close.
 */
export async function salesVintage(brand, f, { allBrands = false } = {}) {
  if (!f?.dateFrom || !f?.dateTo) return null
  if (readFromFiles()) {
    const brands = allBrands ? config.brands.map(b => b.code) : [brand]
    let maxAsOf = null
    for (const b of brands) {
      for (const r of fileSalesVintageAll(b)) {
        if (r.as_of < f.dateFrom && (!maxAsOf || r.as_of > maxAsOf)) maxAsOf = r.as_of
      }
    }
    if (!maxAsOf) return null
    let total = 0
    for (const b of brands) {
      for (const r of fileSalesVintageAll(b)) {
        if (r.as_of === maxAsOf && r.date >= f.dateFrom && r.date <= f.dateTo) {
          total += Number(r.value) || 0
        }
      }
    }
    return Number.isFinite(total) && total > 0 ? total : null
  }
  const rows = await rowsOf(
    `SELECT SUM(value) AS forecast
       FROM cube_sales_vintage
      WHERE ${allBrands ? '' : 'brand = ? AND '}date >= ? AND date <= ?
        AND as_of = (
          SELECT MAX(as_of) FROM cube_sales_vintage
           WHERE ${allBrands ? '' : 'brand = ? AND '}as_of < ?
        )`,
    allBrands
      ? [f.dateFrom, f.dateTo, f.dateFrom]
      : [brand, f.dateFrom, f.dateTo, brand, f.dateFrom]
  )
  const v = Number(rows[0]?.forecast)
  return Number.isFinite(v) && v > 0 ? v : null
}

/*
 * A planned year's sales for a window: the target, spread by the plan's shape.
 *
 * Returns null for every window that is not inside a planned year, which is
 * what keeps the untouched path untouched.
 *
 * No table is read. Until 19 Sep 2026 this read the equivalent base-year window
 * and multiplied it by an annual ratio, which made the base year's own monthly
 * sales the shape of the plan year. The shape now comes from the plan, so the
 * answer is arithmetic on a figure somebody typed and twelve weights - and it
 * cannot inherit a base-year January of -1 (BBT) or 0 (CHP), because it no
 * longer looks at one.
 *
 * The all-brands figure is summed brand by brand rather than scaled once: each
 * brand has its own target AND its own seasonal shape, so neither one blended
 * multiplier nor one blended shape would be right for any brand in the mix.
 */
/**
 * Refuse a window that crosses into a planned year, loudly.
 *
 * Thrown rather than returned because every caller here answers with rows or a
 * number, and there is no value either can carry that means "this question has
 * no answer". A 400 puts the message in front of whoever picked the dates.
 */
function guardPlanBoundary(brand, f) {
  const message = planBoundaryError(brand, f)
  if (!message) return
  const err = new Error(message)
  err.status = 400
  throw err
}

/*
 * A forecast year the model has not sized, said out loud.
 *
 * Without this the same situation returns an empty table, which is
 * indistinguishable from a brand that genuinely has nothing to make. Saying it
 * is what requirement "report missing source data rather than fall back"
 * actually means in practice - and the message is explicit that typing a Sales
 * Plan target will NOT fix it, because that is the first thing anybody would
 * reasonably try.
 */
function guardForecastSource(brand, f) {
  const message = forecastSourceError(brand, f)
  if (!message) return
  const err = new Error(message)
  err.status = 503
  throw err
}

/**
 * What the sales copy itself holds for a window, or null if it holds nothing.
 *
 * Null and zero are different answers and the difference decides which branch
 * every caller below takes: null means "this window is not in the copy", zero
 * would mean "the copy says these days are worth nothing".
 */
async function copySales(brand, from, to, allBrands = false) {
  if (readFromFiles()) {
    const src = allSalesDaily(brand, allBrands)
      .filter(r => r.date >= from && r.date <= to)
    if (!src.length) return null
    let total = 0
    for (const r of src) total += Number(r.value) || 0
    return Number.isFinite(total) ? total : null
  }
  const rows = await rowsOf(
    `SELECT SUM(value) AS v, COUNT(*) AS n FROM cube_sales_daily
      WHERE ${allBrands ? '' : 'brand = ? AND '}date >= ? AND date <= ?`,
    allBrands ? [from, to] : [brand, from, to]
  )
  if (!Number(rows[0]?.n)) return null
  const v = Number(rows[0]?.v)
  return Number.isFinite(v) ? v : null
}

/**
 * The copy's twelve monthly totals for a year, or null if it has no rows.
 *
 * Null for the whole year rather than per month, so a year the copy does not
 * cover takes the derived path WHOLE. Mixing real months with derived ones
 * inside one year would put two different series in one column and nothing on
 * screen would say which month came from where.
 */
async function copyMonthlySales(brand, year) {
  if (readFromFiles()) {
    const from = `${year}-01-01`
    const to = `${year}-12-31`
    const src = fileSalesDailyAll(brand).filter(r => r.date >= from && r.date <= to)
    if (!src.length) return null
    const out = new Array(12).fill(null)
    const agg = new Map()
    for (const r of src) {
      const m = String(r.date).slice(0, 7)
      agg.set(m, (agg.get(m) || 0) + (Number(r.value) || 0))
    }
    for (const [m, v] of agg) {
      const idx = Number(m.slice(5, 7))
      if (idx >= 1 && idx <= 12) out[idx - 1] = v
    }
    return out
  }
  const rows = await rowsOf(
    `SELECT LEFT(date, 7) AS m, SUM(value) AS v FROM cube_sales_daily
      WHERE brand = ? AND date >= ? AND date <= ?
      GROUP BY LEFT(date, 7)`,
    [brand, `${year}-01-01`, `${year}-12-31`]
  )
  if (!rows.length) return null
  const out = new Array(12).fill(null)
  for (const r of rows) {
    const m = Number(String(r.m ?? '').slice(5, 7))
    if (m >= 1 && m <= 12) out[m - 1] = Number(r.v) || 0
  }
  return out
}

/**
 * A forecast year's sales, derived - and only when the copy cannot answer.
 *
 * SINCE 21 OCT 2026 THIS IS THE FALLBACK, NOT THE PATH
 *
 * The sales extract now reaches past the Power BI calendar into 2027, because
 * 'FORECAST (2)' carries those days. So a 2027 window normally has REAL daily
 * rows, and returning null here lets `forecastSales` read them - the same code
 * path, and the same source, as every other year.
 *
 * Deriving it from the annual figure and a seasonal shape was what had to be
 * done while the copy stopped at 2026. Keeping it as a fallback matters: a
 * brand whose sales fetch failed would otherwise answer 0 for 2027 rather than
 * fall back to a figure that is still model-derived.
 *
 * Two sources for one quantity is exactly the conflation this work exists to
 * remove, so the order is explicit rather than incidental: the copy first,
 * always.
 */
async function plannedSales(brand, f, allBrands) {
  if (allBrands) {
    const year = Number(String(f.dateFrom).slice(0, 4))
    // `forecastUsable`: the bucket sums what the MODEL says each brand is
    // worth, so a brand with a typed target and no model figure contributes
    // nothing rather than contributing the target.
    const scoped = salesPlans().filter((p) => p.year === year && p.forecastUsable)
    if (!scoped.length) return null
    // The copy covers every brand at once; if it holds the window, use it.
    if ((await copySales(null, f.dateFrom, f.dateTo, true)) !== null) return null
    let total = 0
    for (const plan of scoped) {
      const mapped = planWindow(plan.brand, f)
      if (!mapped) continue
      total += mapped.plannedValue
    }
    return total
  }

  const plan = planWindow(brand, f)
  if (!plan) return null
  if ((await copySales(brand, f.dateFrom, f.dateTo)) !== null) return null
  return plan.plannedValue
}

/**
 * Where to read a planned window's PRODUCT MIX from, and how much to scale it.
 *
 * The plan says what a window's sales are. It says nothing about which products
 * make them up, and there is no product data for a planned year -
 * `Forecast_Product_Table` holds 3,313,002 rows spanning 2025-11-01 to
 * 2026-12-31 and none at all for 2027. So the mix is borrowed from the base
 * year and sized to the planned figure:
 *
 *   factor = planned sales for the window / base-year sales of the mix window
 *
 * Every product keeps its share of that mix window, and the total lands on the
 * plan. That is the same arithmetic as before; what changed is the numerator,
 * which used to be the base window's own sales times an annual ratio.
 *
 * THE FALLBACK, AND WHY IT IS NOT A FUDGE
 *
 * The equivalent base window is the natural mix source - January's mix for
 * January. But a brand that was not trading then has no mix to lend: CHP opened
 * in March 2026, so its January sales are 0, and BBT's January is -1. Dividing
 * by either gives an infinity or a negative, which is exactly how the old path
 * produced a January of 0 and -2.
 *
 * So when the equivalent window has no positive sales, the mix is read from the
 * whole base year instead. The window still gets its full planned sales; only
 * the question "what does this brand sell" is answered from a wider period.
 * Losing within-year mix drift for such a month is the cost, and it is a great
 * deal cheaper than reporting nothing at all for it.
 */
async function planMix(brand, plan, window = null) {
  const salesOf = async (from, to) => {
    if (readFromFiles()) {
      let total = 0
      for (const r of fileSalesDailyAll(brand)) {
        if (r.date >= from && r.date <= to) total += Number(r.value) || 0
      }
      return total
    }
    const rows = await rowsOf(
      `SELECT SUM(value) AS forecast FROM cube_sales_daily
        WHERE brand = ? AND date >= ? AND date <= ?`,
      [brand, from, to]
    )
    return Number(rows[0]?.forecast) || 0
  }

  /*
   * The numerator: what this window's sales actually are.
   *
   * The copy first, for the same reason as `plannedSales` - since the extract
   * widened, a 2027 window normally has real daily rows, and sizing the mix
   * from them is what keeps the article total equal to the warehouse total for
   * the same window. Falling back to the derived figure keeps a brand whose
   * sales fetch failed producing a model-derived answer rather than nothing.
   */
  const target =
    (window ? await copySales(brand, window.dateFrom, window.dateTo) : null) ?? plan.plannedValue
  if (!(target > 0)) return null

  const direct = await salesOf(plan.from, plan.to)
  if (direct > 0) {
    return { from: plan.from, to: plan.to, factor: target / direct, fellBack: false }
  }

  const wide = await salesOf(plan.fallbackFrom, plan.fallbackTo)
  if (!(wide > 0)) return null
  return {
    from: plan.fallbackFrom,
    to: plan.fallbackTo,
    factor: target / wide,
    fellBack: true,
  }
}

export async function forecastSales(brand, f, { allBrands = false, allowUnplanned = false } = {}) {
  if (!f?.dateFrom || !f?.dateTo) return null
  if (!allBrands) guardPlanBoundary(brand, f)
  /*
   * `allowUnplanned` is for a forecast that does not need the plan.
   *
   * `guardForecastSource` refuses a forecast year unless the plan can size it,
   * and for the MIX-based pages that is right - they borrow the base year's
   * product mix and would otherwise show an empty table where a sentence was
   * owed. The warehouse forecast borrows nothing: it multiplies a per-article
   * constant by the window's own sales, and those sales are in the copy for
   * 2027 already. Refusing it there was this guard reaching past what it was
   * written to protect.
   *
   * Skipping the guard does NOT skip the plan. `plannedSales` below still runs
   * and still wins where a usable plan exists, so a planned year keeps being
   * sized by the plan exactly as before. This only decides what happens when
   * there is no plan: refuse, or fall through to the sales the copy holds.
   *
   * And it cannot invent a figure. A window the sales copy does not cover
   * returns null, which `forecastFromConstants` turns into no rows rather than
   * a quantity of zero.
   */
  if (!allBrands && !allowUnplanned) guardForecastSource(brand, f)
  // A typed figure for this year replaces the model's, which is the whole point
  // of the plan. Null here means there is no plan and nothing changes.
  const planned = await plannedSales(brand, f, allBrands)
  if (planned !== null) return planned
  if (readFromFiles()) {
    const src = allSalesDaily(brand, allBrands)
      .filter(r => r.date >= f.dateFrom && r.date <= f.dateTo)
    let total = 0
    for (const r of src) total += Number(r.value) || 0
    return Number.isFinite(total) ? total : null
  }
  // Same reasoning as monthlySales: the bucket borrows everyone's denominator.
  const rows = await rowsOf(
    `SELECT SUM(value) AS forecast
       FROM cube_sales_daily
      WHERE ${allBrands ? '' : 'brand = ? AND '}date >= ? AND date <= ?`,
    allBrands ? [f.dateFrom, f.dateTo] : [brand, f.dateFrom, f.dateTo]
  )
  const v = Number(rows[0]?.forecast)
  return Number.isFinite(v) ? v : null
}

/** The dashboard's own idea of today, as the model reports it. */
export function todayFor(brand) {
  return coverageCache.get(brand)?.cal_today ?? null
}

/**
 * Where each article goes when it does not go to a brand.
 *
 * Only for articles nothing could be attributed to, so the blank on the page
 * can say why it is blank. Cached: it changes when the extract runs, and it is
 * asked once per request.
 */
let elsewhereCache = null

export async function outboundElsewhere() {
  if (readFromFiles()) {
    if (elsewhereCache) return elsewhereCache
    const rows = fileElsewhereAll().sort((a, b) => (Number(b.qty) || 0) - (Number(a.qty) || 0))
    const out = new Map()
    for (const r of rows) {
      const a = String(r.article)
      const held = out.get(a) ?? { total: 0, top: null }
      held.total += Number(r.qty) || 0
      if (!held.top) held.top = { destination: String(r.destination), qty: Number(r.qty) || 0 }
      out.set(a, held)
    }
    elsewhereCache = out
    return out
  }
  if (elsewhereCache) return elsewhereCache
  const work = (async () => {
    const rows = await rowsOf(
      `SELECT article, destination, qty FROM cube_article_elsewhere ORDER BY qty DESC`
    )
    const out = new Map()
    for (const r of rows) {
      const a = String(r.article)
      const held = out.get(a) ?? { total: 0, top: null }
      held.total += Number(r.qty) || 0
      if (!held.top) held.top = { destination: String(r.destination), qty: Number(r.qty) || 0 }
      out.set(a, held)
    }
    return out
  })()
  elsewhereCache = work
  return work
}

/**
 * Articles the warehouse has moved in the last `months` whole months.
 *
 * Membership, not quantity: an article absent from this has no recent history
 * at all, so nothing can be measured against its requirement and nothing can be
 * forecast from its behaviour. Read across every bucket, brands and the
 * unattributed one alike — going to the central kitchen is still moving.
 */
const shippedSinceCache = new Map()

export async function articlesShippedSince(months = 6, today = new Date()) {
  const list = []
  for (let i = 1; i <= months; i++) {
    list.push(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1)).toISOString().slice(0, 7))
  }
  const key = list[0] + '|' + months
  const held = shippedSinceCache.get(key)
  if (held) return held

  const work = (async () => {
    if (readFromFiles()) {
      const monthSet = new Set(list)
      const all = allOutboundMonthly()
      const out = new Set()
      for (const r of all) {
        if (monthSet.has(r.month) && Number(r.qty) > 0) out.add(String(r.article))
      }
      return out
    }
    const rows = await rowsOf(
      `SELECT DISTINCT article FROM cube_outbound_monthly
        WHERE month IN (${list.map(() => '?').join(', ')}) AND qty > 0`,
      list
    )
    return new Set(rows.map((r) => String(r.article)))
  })()
  shippedSinceCache.set(key, work)
  return work
}

/**
 * Every article the warehouse copy has ever moved, with no window.
 *
 * Only a fallback. The Supply classification is decided from the inbound source
 * column - see `warehouseSourcedArticles` in powerbi/warehouse.js - and this
 * stands in for it when that model cannot be reached, so a Power BI outage
 * degrades the label rather than blanking the column and emptying the supply
 * slicer. It is close but not equal: measured 14 Sep 2026 the two differed on
 * 616 articles, because the catch-all side of the copy is not source-filtered.
 */
let everShippedCache = null

export async function articlesEverShipped() {
  if (everShippedCache) return everShippedCache
  const work = (async () => {
    if (readFromFiles()) {
      const all = allOutboundMonthly()
      const out = new Set()
      for (const r of all) {
        if (Number(r.qty) > 0) out.add(String(r.article))
      }
      return out
    }
    const rows = await rowsOf(`SELECT DISTINCT article FROM cube_outbound_monthly WHERE qty > 0`, [])
    return new Set(rows.map((r) => String(r.article)))
  })()
  everShippedCache = work
  work.catch(() => {
    everShippedCache = null
  })
  return work
}

/** Dropped when the extract rewrites it. */
export function forgetElsewhere() {
  everShippedCache = null
  shippedSinceCache.clear()
  elsewhereCache = null
}

/**
 * Every article the warehouse knows, by number.
 *
 * The whole master, not the subset that happened to move last month. The rows
 * appended for warehouse-only articles were being named from cube_constant,
 * which only holds what shipped in the month the constant was measured over —
 * so an article with six months of history but a quiet August came out named by
 * its bare number. "SWISH MAYONNAISE" appeared as "106200080", which is not
 * something anybody would search for or recognise.
 *
 * Cached: it changes when the extract runs and is asked once per request.
 */
let masterCache = null

export async function articleMaster() {
  if (readFromFiles()) return fileArticleAll()
  if (masterCache) return masterCache
  const work = (async () => {
    const rows = await rowsOf('SELECT article, name, unit FROM cube_article', [])
    const out = new Map()
    for (const r of rows) {
      out.set(String(r.article), { name: r.name ?? '', unit: r.unit ?? '' })
    }
    return out
  })()
  masterCache = work
  return work
}

/** Dropped when the extract rewrites the master. */
export function forgetMaster() {
  masterCache = null
}

/**
 * Every month the warehouse issued this article, and to whom.
 *
 * For the lookup that answers "why is this not on my page?". A reader who
 * cannot find an article has no way to tell the three possible answers apart —
 * it is on the page and they missed it, the warehouse has never shipped it, or
 * it shipped and stopped — and all three arrive as the same empty search. This
 * is the evidence, straight from the copy, whether or not the article is on the
 * page at all.
 *
 * Includes the catch-all destinations. An article that only ever goes to the
 * central kitchen looks absent from every brand, and "it goes to the kitchen"
 * is the answer that stops the question coming back.
 */
export async function articleHistory(article, months) {
  if (!article || !months?.length) return []
  if (readFromFiles()) {
    const monthSet = new Set(months)
    const a = String(article)
    const all = allOutboundMonthly()
    return all
      .filter(r => String(r.article) === a && monthSet.has(r.month))
      .sort((x, y) => (x.month < y.month ? -1 : 1))
  }
  return rowsOf(
    `SELECT brand, month, qty
       FROM cube_outbound_monthly
      WHERE article = ? AND month IN (${months.map(() => '?').join(', ')})
      ORDER BY month`,
    [String(article), ...months]
  )
}

/**
 * Articles whose number or name matches what somebody typed.
 *
 * Number first and exactly, because that is the key everything else joins on
 * and a nine-digit code typed in full is never a guess. Then a loose match on
 * the name, which is how people actually search — and the reason the reports
 * disagree in the first place, since names differ between systems while the
 * number does not.
 */
export async function findArticles(query, limit = 12) {
  const q = String(query ?? '').trim()
  if (q.length < 2) return []
  const master = await articleMaster()

  const exact = master.get(q)
  if (exact) return [{ article: q, ...exact, exact: true }]

  const needle = q.toLowerCase()
  const out = []
  for (const [article, meta] of master) {
    if (article.includes(q) || String(meta.name).toLowerCase().includes(needle)) {
      out.push({ article, ...meta, exact: false })
      if (out.length >= limit) break
    }
  }
  return out
}

/**
 * Every article some recipe names, so it is not forecast twice.
 *
 * The recipe explosion already produces a requirement for these; adding a
 * second one from the warehouse ratio would double them.
 */
let recipeCache = null

export async function recipeArticles() {
  if (recipeCache) return recipeCache
  const work = (async () => {
    if (readFromFiles()) {
      const set = new Set()
      for (const b of config.brands) {
        for (const r of fileComponentDailyAll(b.code)) {
          const a = String(r.article ?? '')
          if (a) set.add(a)
        }
      }
      return set
    }
    const rows = await rowsOf(
      "SELECT DISTINCT article FROM cube_component_daily WHERE article <> ''",
      []
    )
    return new Set(rows.map((r) => String(r.article)))
  })()
  recipeCache = work
  return work
}

/** Dropped when the extract rewrites the recipe copy. */
export function forgetRecipeArticles() {
  recipeCache = null
}

/**
 * When each article last moved, and how often it has moved lately.
 *
 * This is what the five-status classification is built on — Active through to
 * To Be Deactivated is entirely a question of how long ago the warehouse last
 * issued the article, so the whole ladder reduces to one date per article.
 *
 * Read across every brand. An article that reached one brand last week has
 * moved, whatever the others did with it; asking per brand would put the same
 * article in two statuses at once.
 *
 * `asAt` is the end of the window on screen rather than today. Look at March
 * and the statuses shown must be the ones that applied in March, or the page
 * contradicts itself as soon as anybody scrolls back.
 *
 * `recentDays` counts distinct days shipped inside `recentFrom`, which is what
 * separates an article that is genuinely back from one that got a single
 * delivery after months of silence.
 */
const shipHistoryCache = new Map()

export async function shipHistory({ asAt, recentFrom }) {
  const key = `${asAt}|${recentFrom}`
  const held = shipHistoryCache.get(key)
  if (held) return held

  const work = (async () => {
    if (readFromFiles()) {
      const all = allOutboundDaily()
      const acc = new Map()
      for (const r of all) {
        if (!(Number(r.qty) > 0) || r.date > asAt) continue
        const a = String(r.article)
        if (!acc.has(a)) acc.set(a, { last: null, first: null, total: 0, recentDays: new Set() })
        const e = acc.get(a)
        const d = String(r.date).slice(0, 10)
        if (!e.last || d > e.last) e.last = d
        if (!e.first || d < e.first) e.first = d
        e.total += Number(r.qty) || 0
        if (d >= recentFrom) e.recentDays.add(d)
      }
      const out = new Map()
      for (const [a, e] of acc) {
        out.set(a, {
          lastShipped: e.last,
          firstShipped: e.first,
          totalQty: e.total,
          recentDays: e.recentDays.size,
        })
      }
      return out
    }
    const rows = await rowsOf(
      `SELECT article,
              MAX(date) AS last_date,
              MIN(date) AS first_date,
              SUM(qty)  AS total_qty,
              COUNT(DISTINCT date) FILTER (WHERE date >= ?) AS recent_days
         FROM cube_outbound_daily
        WHERE qty > 0 AND date <= ?
        GROUP BY article`,
      [recentFrom, asAt]
    )
    const out = new Map()
    for (const r of rows) {
      out.set(String(r.article), {
        lastShipped: r.last_date ? String(r.last_date).slice(0, 10) : null,
        firstShipped: r.first_date ? String(r.first_date).slice(0, 10) : null,
        totalQty: Number(r.total_qty) || 0,
        recentDays: Number(r.recent_days) || 0,
      })
    }
    return out
  })()

  shipHistoryCache.set(key, work)
  return work
}

/** Dropped when the extract rewrites outbound — these are those very rows. */
export function forgetShipHistory() {
  shipHistoryCache.clear()
}

/**
 * How many distinct weeks each article shipped in, over a window.
 *
 * Counting the weeks that happened is what avoids building an article-by-week
 * grid to find the silent ones: a week with no shipment has no row, so it can
 * only be counted by subtracting from the weeks available.
 */
export async function shippingWeeks(from, to) {
  if (readFromFiles()) {
    const all = allOutboundDaily()
    const acc = new Map()
    for (const r of all) {
      if (!(Number(r.qty) > 0) || r.date < from || r.date > to) continue
      const a = String(r.article)
      if (!acc.has(a)) acc.set(a, { weeks: new Set(), qty: 0 })
      const e = acc.get(a)
      const d = new Date(r.date + 'T00:00:00Z')
      const thu = new Date(d); thu.setUTCDate(d.getUTCDate() + (4 - ((d.getUTCDay() + 6) % 7 + 1)))
      const jan1 = new Date(Date.UTC(thu.getUTCFullYear(), 0, 1))
      const wn = Math.ceil(((thu - jan1) / 86400000 + 1) / 7)
      e.weeks.add(`${thu.getUTCFullYear()}-${String(wn).padStart(2, '0')}`)
      e.qty += Number(r.qty) || 0
    }
    return [...acc.entries()].map(([article, e]) => ({
      article, weeks_shipped: e.weeks.size, qty: e.qty,
    }))
  }
  return rowsOf(
    `SELECT article,
            COUNT(DISTINCT to_char(date::date, 'IYYY-IW')) AS weeks_shipped,
            SUM(qty) AS qty
       FROM cube_outbound_daily
      WHERE qty > 0 AND date >= ? AND date <= ?
      GROUP BY article`,
    [from, to]
  )
}

/**
 * Total sales value per day across every brand, for one window.
 *
 * No brand filter: this is the same all-brands total the warehouse constant
 * divides by, so the chart and the forecast are reading one number.
 */
export async function salesByDate(from, to) {
  if (readFromFiles()) {
    const src = allSalesDaily(null, true).filter(r => r.date >= from && r.date <= to)
    const agg = new Map()
    for (const r of src) {
      const d = String(r.date).slice(0, 10)
      agg.set(d, (agg.get(d) || 0) + (Number(r.value) || 0))
    }
    return [...agg.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, value]) => ({ date, value }))
  }
  return rowsOf(
    `SELECT date, SUM(value) AS value
       FROM cube_sales_daily
      WHERE date >= ? AND date <= ?
      GROUP BY date
      ORDER BY date ASC`,
    [from, to]
  )
}

/**
 * Outbound by article and day across every brand, for one window.
 *
 * Summed over buckets rather than split by them: the SOH trend compares what
 * left the warehouse against what the warehouse was holding, and the warehouse
 * holds one pile per article whoever it is destined for.
 */
export async function outboundByArticleDates(from, to) {
  if (readFromFiles()) {
    const all = allOutboundDaily()
    const agg = new Map()
    for (const r of all) {
      if (r.date < from || r.date > to || !(Number(r.qty) > 0)) continue
      const key = `${r.article}|${r.date}`
      if (!agg.has(key)) agg.set(key, { article: String(r.article), date: String(r.date), qty: 0 })
      agg.get(key).qty += Number(r.qty) || 0
    }
    return [...agg.values()]
  }
  return rowsOf(
    `SELECT article, date, SUM(qty) AS qty
       FROM cube_outbound_daily
      WHERE date >= ? AND date <= ? AND qty > 0
      GROUP BY article, date`,
    [from, to]
  )
}

/** What each article shipped by day of week, Sunday = 0. */
export async function shippingWeekdays(from, to) {
  if (readFromFiles()) {
    const all = allOutboundDaily()
    const agg = new Map()
    for (const r of all) {
      if (!(Number(r.qty) > 0) || r.date < from || r.date > to) continue
      const dow = new Date(r.date + 'T00:00:00Z').getUTCDay()
      const key = `${r.article}|${dow}`
      if (!agg.has(key)) agg.set(key, { article: String(r.article), dow, qty: 0 })
      agg.get(key).qty += Number(r.qty) || 0
    }
    return [...agg.values()]
  }
  return rowsOf(
    `SELECT article,
            EXTRACT(DOW FROM date::date) AS dow,
            SUM(qty) AS qty
       FROM cube_outbound_daily
      WHERE qty > 0 AND date >= ? AND date <= ?
      GROUP BY article, EXTRACT(DOW FROM date::date)`,
    [from, to]
  )
}

/** The constants for items no recipe covers, and the article master. */
export async function constantsFromCopy(brand) {
  if (readFromFiles()) {
    const rows = fileConstantFor(brand)
    const out = new Map()
    for (const r of rows) {
      out.set(String(r.article), {
        constant: Number(r.constant),
        outbound: Number(r.outbound) || 0,
        name: r.name ?? '',
        unit: r.unit ?? '',
      })
    }
    return out
  }
  const rows = await rowsOf(
    `SELECT c.article, c.constant, c.outbound, a.name, a.unit
       FROM cube_constant c
       LEFT JOIN cube_article a ON a.article = c.article
      WHERE c.brand = ?`,
    [brand]
  )
  const out = new Map()
  for (const r of rows) {
    out.set(String(r.article), {
      constant: Number(r.constant),
      outbound: Number(r.outbound) || 0,
      name: r.name ?? '',
      unit: r.unit ?? '',
    })
  }
  return out
}

export function canAnswerArticles(brand, filters = {}) {
  if (filters.locations?.length) return false
  if (!canAnswer(brand, filters)) return false
  // Whether the article table has anything for this brand is part of what the
  // extract records, so it comes from the same cached coverage rather than a
  // count on every request.
  return Number(coverageCache.get(brand)?.rows ?? 0) > 0
}

export async function productLevel(brand, f) {
  guardPlanBoundary(brand, f)
  guardForecastSource(brand, f)
  /*
   * A planned year takes a base-year product mix, sized to the plan.
   *
   * `planMix` says which base-year window to read the mix from and what to
   * multiply it by, so that the window's total lands on the sales the plan's
   * seasonal shape gives it. Every product keeps its share of that mix.
   *
   * The multiplier is no longer the plan's annual ratio. That is what made the
   * base year's monthly sales the shape of the plan year; the shape now comes
   * from the plan itself and only the mix is borrowed.
   *
   * The recursion terminates because the mix window is in the base year, where
   * `planWindow` returns null.
   *
   * Actual is zeroed. A planned year has not traded, and zero is the same
   * convention the copy already holds for months that have not happened.
   */
  const plan = planWindow(brand, f)
  if (plan) {
    /*
     * Method C, from 23 Sep 2026. Actuals only, month by month.
     *
     * What this replaces scaled the base year's FORECAST rows by one factor for
     * the whole window. Two things were wrong with that. The forecast column is
     * sparse in early 2026 — CHP February and TBL March hold none at all — so
     * six brand-months came out zero or a quarter of the right answer. And one
     * factor for a window cannot vary the mix by month, which is the only way a
     * February plan can look like February.
     *
     * `planProductRows` reads observed actuals, decides each month's validity
     * against the brand median, and blends the history with the last 28 days.
     * It returns the same (article, product) grain the SQL below returns, so
     * every caller — the page, the download — is unchanged.
     */
    const year = plan.year ?? Number(String(f.dateFrom).slice(0, 4))
    const rows = await planProductRows(brand, year, {
      from: f.dateFrom,
      to: f.dateTo,
      // The copy's twelve months where it covers the year, so the product
      // forecast is sized by the same series as the warehouse forecast.
      monthlySales: await copyMonthlySales(brand, year),
    })
    if (!f.products?.length) return rows
    const wanted = new Set(f.products.map(String))
    return rows.filter((r) => wanted.has(String(r.ProductName_Fixed_Option)))
  }

  if (readFromFiles()) {
    let rows = filterRows(fileArticleDailyAll(brand), brand, f)
    const agg = new Map()
    for (const r of rows) {
      const key = `${r.article}|${r.product}`
      if (!agg.has(key)) agg.set(key, {
        Clean_ItemID: r.article, ProductName_Fixed_Option: r.product,
        Actual_Qty: 0, Forecast_Qty: 0,
      })
      const e = agg.get(key)
      e.Actual_Qty += Number(r.actual) || 0
      e.Forecast_Qty += Number(r.forecast) || 0
    }
    return [...agg.values()]
      .map(r => ({
        ...r,
        Variance_Qty: r.Actual_Qty - r.Forecast_Qty,
        Variance_Pct: r.Forecast_Qty === 0 ? 0 : (r.Actual_Qty - r.Forecast_Qty) / r.Forecast_Qty,
        CHAINID: brand,
      }))
      .sort((a, b) => (b.Actual_Qty || 0) - (a.Actual_Qty || 0))
  }

  const filters = { sql: [], args: [] }
  if (f.products?.length) {
    filters.sql.push(`product IN (${f.products.map(() => '?').join(', ')})`)
    filters.args.push(...f.products.map(String))
  }

  const rows = await sumOverWindow({
    brand,
    daily: 'cube_article_daily',
    monthly: 'cube_article_monthly',
    group: ['article', 'product'],
    select: `article AS "Clean_ItemID",
             product AS "ProductName_Fixed_Option",
             SUM(actual)   AS "Actual_Qty",
             SUM(forecast) AS "Forecast_Qty",
             SUM(actual) - SUM(forecast) AS "Variance_Qty",
             CASE WHEN SUM(forecast) = 0 THEN 0
                  ELSE (SUM(actual) - SUM(forecast)) / SUM(forecast) END AS "Variance_Pct"`,
    filters,
    from: f.dateFrom,
    to: f.dateTo,
    order: 'SUM(actual) DESC',
  })

  // The brand is the same for every row of this call, so it is stamped on here
  // rather than carried through the union as a constant column.
  return rows.map((r) => ({ ...r, CHAINID: brand }))
}

/**
 * Tomorrow's plan, from the copy.
 *
 * The page's slicers become a WHERE clause here. Prep status included: it is a
 * stored column rather than a measure once it is local, so filtering on it no
 * longer needs its own round trip.
 *
 * Returns null when nothing has been copied for this brand, so the caller asks
 * Power BI exactly as it did before.
 */
export async function planFor(brand, f = {}) {
  if (readFromFiles()) {
    let rows = filePlanAll(brand)
    if (!rows.length) return null
    for (const [column, values] of [
      ['location', f.locations],
      ['product', f.products],
      ['article', f.articles],
      ['prep_status', Array.isArray(f.prepStatus) ? f.prepStatus : f.prepStatus ? [f.prepStatus] : null],
    ]) {
      const list = (values ?? []).filter(v => v && v !== 'All')
      if (!list.length) continue
      const set = new Set(list.map(String))
      rows = rows.filter(r => set.has(String(r[column])))
    }
    rows = rows.filter(r => Number(r.tomorrow_qty) > 0)
    rows.sort((a, b) => (Number(b.tomorrow_qty) || 0) - (Number(a.tomorrow_qty) || 0))
    return rows.map(r => ({
      Clean_ItemID: r.article,
      LocationID: r.location,
      ProductName_Fixed_Option: r.product,
      Tomorrow_Forecast_Qty: Number(r.tomorrow_qty) || 0,
      Last_Avg_Actual: Number(r.last_avg) || 0,
      Demand_Change_Pct: Number(r.demand_change) || 0,
      Prep_Status: r.prep_status,
      CHAINID: brand,
    }))
  }

  const held = await rowsOf('SELECT COUNT(*)::int AS n FROM cube_plan WHERE brand = ?', [brand])
  if (!(held[0]?.n > 0)) return null

  const sql = ['brand = ?']
  const args = [brand]
  for (const [column, values] of [
    ['location', f.locations],
    ['product', f.products],
    ['article', f.articles],
    ['prep_status', Array.isArray(f.prepStatus) ? f.prepStatus : f.prepStatus ? [f.prepStatus] : null],
  ]) {
    const list = (values ?? []).filter((v) => v && v !== 'All')
    if (!list.length) continue
    sql.push(`${column} IN (${list.map(() => '?').join(', ')})`)
    args.push(...list.map(String))
  }

  const rows = await rowsOf(
    `SELECT article AS "Clean_ItemID",
            location AS "LocationID",
            product AS "ProductName_Fixed_Option",
            tomorrow_qty AS "Tomorrow_Forecast_Qty",
            last_avg AS "Last_Avg_Actual",
            demand_change AS "Demand_Change_Pct",
            prep_status AS "Prep_Status"
       FROM cube_plan
      WHERE ${sql.join(' AND ')} AND tomorrow_qty > 0
      ORDER BY tomorrow_qty DESC`,
    args
  )
  return rows.map((r) => ({ ...r, CHAINID: brand }))
}

/** The five cards above it. Null when nothing has been copied. */
export async function planKpisFor(brand) {
  if (readFromFiles()) {
    const r = filePlanKpisGet(brand)
    if (!r) return null
    return {
      Tomorrow_Forecast_Qty: Number(r.tomorrow_qty) || 0,
      Products_To_Prepare: Number(r.to_prepare) || 0,
      High_Demand_Products: Number(r.high_demand) || 0,
      Low_Demand_Products: Number(r.low_demand) || 0,
      Today_Forecast_Qty: Number(r.today_qty) || 0,
      Plan_Date: r.plan_date ?? null,
      Today_Date: r.today_date ?? null,
    }
  }
  const rows = await rowsOf('SELECT * FROM cube_plan_kpis WHERE brand = ?', [brand])
  const r = rows[0]
  if (!r) return null
  return {
    Tomorrow_Forecast_Qty: Number(r.tomorrow_qty) || 0,
    Products_To_Prepare: Number(r.to_prepare) || 0,
    High_Demand_Products: Number(r.high_demand) || 0,
    Low_Demand_Products: Number(r.low_demand) || 0,
    Today_Forecast_Qty: Number(r.today_qty) || 0,
    Plan_Date: r.plan_date ?? null,
    Today_Date: r.today_date ?? null,
  }
}

export async function stats() {
  if (readFromFiles()) {
    return { rows: 0, brands: fileCoverageAll() }
  }
  const { n } = (await pg.get('SELECT COUNT(*)::int AS n FROM cube_daily')) ?? { n: 0 }
  return { rows: n, brands: await pg.all('SELECT * FROM cube_coverage ORDER BY brand') }
}
