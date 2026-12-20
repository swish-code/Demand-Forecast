/**
 * Brand sales for a year the PRODUCT models do not cover.
 *
 * WHY THIS EXISTS
 *
 * The product forecast stops on 31 Dec 2026. Audited on 15 Sep 2026:
 * `Forecast_Product_Table` spans 2025-11-01 to 2026-12-31 and returns no rows
 * at all for 2027; every brand's model calendar reads 2026-01-01 to 2026-12-31;
 * `cube_sales_daily` holds 365 rows per brand, all of them 2026.
 *
 * CORRECTED 20 OCT 2026 - WHERE THE SIZE COMES FROM
 *
 * That audit concluded "a typed figure is the only 2027 number there is". The
 * product half of it still holds and is why the MIX is still borrowed from the
 * base year. The brand half was wrong: it checked the product table and never
 * checked 'FORECAST (2)', which carries all twelve months of 2027 for all nine
 * brands, every month positive.
 *
 * The typed figures were the high ones every time - BBT 10,262,328 against the
 * model's 6,218,954, YP 10,076,033 against 5,653,919 - so every 2027 quantity
 * was inflated by 16% to 78%. The size now comes from the model, via
 * `cube_plan_source`; see planSource.js. A typed figure remains as a recorded
 * target and is used only where the model has no complete year.
 *
 * THE CHAIN IT DRIVES
 *
 *   brand 2027 sales -> product mix -> article forecast
 *                    -> warehouse forecast
 *
 * Only the first link is stored. Everything downstream is derived on read, by
 * scaling the base year's own shape:
 *
 *   ratio = typed value / the brand's base-year sales
 *
 * and then, for a window inside the plan year, the equivalent base-year window
 * is read and its quantities multiplied by that ratio.
 *
 * WHY DERIVE RATHER THAN GENERATE ROWS
 *
 * Generating 2027 rows into `cube_article_monthly` and `cube_component_monthly`
 * was the obvious approach and it does not work: the extract clears those
 * tables with DELETE ... WHERE brand = ?, with no date bound, so generated rows
 * would live until the next hourly refresh and no longer. Deriving on read has
 * no such race, needs nothing kept in sync, and makes requirement 5 true by
 * construction — with no row in `cube_sales_plan`, not one code path behaves
 * differently.
 *
 * WHY SCALING PRESERVES THE METHOD
 *
 * The product mix is untouched: every product keeps its base-year share, so the
 * shape of the plan is the shape of the year it was built from.
 *
 * The article side needs no separate step. The recipe explosion is LINEAR in
 * product quantity — Component_Forecast_Qty is the sum over recipes of (product
 * quantity x recipe quantity per unit) — so multiplying every product by one
 * brand factor gives exactly the same answer as re-exploding the scaled
 * products through the tree. Scaling the component rows is therefore not an
 * approximation of the recipe method, it is the recipe method.
 *
 * The warehouse article forecast needs nothing at all. `forecastFromConstants`
 * already multiplies its decayed ratio by the window's sales, and it reads that
 * through `cube.forecastSales`, so once this answers for 2027 the warehouse
 * figures appear on the existing method. Verified during the audit:
 * `constantsFor` anchors on 2027-01-01 happily and trains on Jul-Dec 2026.
 *
 * ASSUMPTIONS, BECAUSE THEY WERE NOT SPECIFIED
 *
 *   - One annual figure per brand, spread across the plan year by the base
 *     year's own daily shape. Monthly entry would let somebody shape
 *     seasonality by hand; this inherits it, and keeps the daily series the
 *     identical 365 rows every existing read already expects.
 *   - The figure is a sales VALUE in dinar, matching 'FORECAST (2)'[Totalsale],
 *     which is what every downstream calculation assumes.
 *   - The mix basis is the whole base year, not a recent slice, so the plan is
 *     compared against a matching period rather than a seasonal fragment.
 *   - A typed figure stays until deleted here. If the business later loads real
 *     2027 into Power BI, the model calendar extends, the extract starts
 *     writing real 2027 rows, and those win for the dates they cover — real
 *     data superseding a plan is the right precedence.
 */
import { pg } from '../db/accounts.js'
import { config } from '../config.js'
import { loadPlanSources, forecastAnnual } from '../cube/planSource.js'
import {
  fileSalesPlanAll, fileSalesPlanSave, fileSalesPlanDelete,
  filePlanShapeAll,
  fileArticleMonthly, fileComponentMonthly, fileSalesDailyAll,
} from '../cube/cubeStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'
const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) {
    console.error(`[file-write-behind] ${label}: ${err.message}`)
  }
}

/*
 * Held in memory, and readable synchronously.
 *
 * `canAnswer` and friends are synchronous, called inside conditionals all over
 * the read path, and the coverage cache beside this one is held for exactly the
 * same reason. The ratio is worked out once at load rather than on every read,
 * which is what lets `planFor` stay synchronous.
 */
const plans = new Map()
const shapes = new Map()
let baseYear = null

const key = (brand, year) => `${String(brand)}|${Number(year)}`
const MONTHS = 12
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/**
 * The brands somebody plans one at a time, and the bucket for the rest.
 *
 * Five brands carry most of the business and get a figure each; the remainder
 * are planned together, because arguing over a target for a brand worth 4% of
 * the group is time nobody has.
 *
 * Only the INPUT is grouped. A saved Others figure is split across its members
 * immediately and stored per brand, so `cube_sales_plan`, `planWindow`,
 * `planMix` and everything downstream see exactly what they saw before: one
 * target per brand, each with its own seasonal shape. Nothing below this line
 * knows the bucket exists.
 */
export const MAIN_PLAN_BRANDS = ['BBT', 'SS', 'YP', 'MM', 'TBL']
export const OTHERS_KEY = '__others__'
export const isMainPlanBrand = (code) => MAIN_PLAN_BRANDS.includes(String(code))

/**
 * Divide a group target across its members by their share of the base year.
 *
 * Weighted by base-year sales rather than split evenly, because the members
 * differ by a factor of fifteen - PAT turns over 1,593,982 against BUR's
 * 107,786 - and an even split would hand each the same target and make both
 * wrong.
 *
 * A member with no base-year sales gets nothing: there is no mix to borrow for
 * it, so a target against it could not become products or articles anyway.
 */
export function splitAcrossBrands(target, weights) {
  const usable = [...weights].filter(([, w]) => Number(w) > 0)
  const total = usable.reduce((s, [, w]) => s + Number(w), 0)
  if (!(total > 0)) return new Map()
  return new Map(usable.map(([code, w]) => [code, (Number(target) * Number(w)) / total]))
}

/** A year is only a baseline if it has this many months of product data. */
const BASE_YEAR_MIN_MONTHS = 6

/**
 * The newest year with enough PRODUCT data to read a mix from.
 *
 * A pure function over `{ y, n }` rows - year, and how many distinct months of
 * product data it holds - so the rule can be tested without a database.
 *
 * WHY A MONTH COUNT AND NOT SIMPLY THE LATEST YEAR
 *
 * The baseline's whole job is to answer "what does this brand sell", and a year
 * with one month of data answers that with one month's seasonality. If the
 * product tables ever gain a partial next year - the first extract after
 * somebody extends the Power BI calendar - taking the latest year outright
 * would move the mix basis onto that fragment overnight. Six months is the
 * point at which a year describes a brand rather than a season.
 */
export function pickBaseYear(rows, minMonths = BASE_YEAR_MIN_MONTHS) {
  const years = (rows ?? [])
    .map((r) => ({ y: Number(r.y), n: Number(r.n) }))
    .filter((r) => Number.isFinite(r.y) && Number.isFinite(r.n) && r.n >= minMonths)
    .sort((a, b) => b.y - a.y)
  return years.length ? years[0].y : null
}

/**
 * The year the product mix is read from.
 *
 * WHAT THIS IS NOT, SINCE 21 OCT 2026
 *
 * It used to be the year of the latest day in `cube_sales_daily`. That worked
 * only while the sales copy and the product copy ended on the same day, and
 * they no longer do: the sales copy now reaches into 2027, because
 * 'FORECAST (2)' carries 2027 and the extract was widened to take it, while the
 * product tables still stop at the end of the Power BI calendar.
 *
 * Left as it was, the first 2027 sales row would have moved this to 2027 and
 * every product mix would have been read from a year with no product rows in
 * it. So it is derived from PRODUCT coverage - `cube_article_monthly`, then
 * `cube_component_monthly` - which is what it was always being used as.
 *
 * The sales-derived value survives only as a last resort, for a database whose
 * product tables have not been filled yet; without it a fresh install would
 * have no baseline at all and no page would answer.
 */
export function salesPlanBaseYear() {
  return baseYear
}

/**
 * Read every typed figure, and the base-year total each one is measured against.
 *
 * Called at boot beside `loadCoverage`, and again after a save. A stale entry
 * can only make a plan year look uncovered, never make an uncovered year look
 * planned.
 */
export async function loadSalesPlans() {
  /*
   * The baseline comes from PRODUCT coverage, not from the sales copy.
   *
   * Articles first and components second because they are the two tables a mix
   * is actually read from; whichever has a substantial year is the year that
   * can describe what a brand sells. The sales copy is consulted only if
   * neither has been filled, which is a fresh install.
   */
  let byArticle, byComponent
  if (readFromFiles()) {
    const artMonths = new Map()
    const compMonths = new Map()
    for (const b of config.brands) {
      for (const r of fileArticleMonthly(b.code)) {
        const y = String(r.month).slice(0, 4)
        if (!artMonths.has(y)) artMonths.set(y, new Set())
        artMonths.get(y).add(r.month)
      }
      for (const r of fileComponentMonthly(b.code)) {
        const y = String(r.month).slice(0, 4)
        if (!compMonths.has(y)) compMonths.set(y, new Set())
        compMonths.get(y).add(r.month)
      }
    }
    byArticle = [...artMonths].map(([y, s]) => ({ y, n: s.size }))
    byComponent = [...compMonths].map(([y, s]) => ({ y, n: s.size }))
  } else {
    ;[byArticle, byComponent] = await Promise.all([
      pg.all(
        `SELECT LEFT(month, 4) AS y, COUNT(DISTINCT month) AS n
           FROM cube_article_monthly GROUP BY LEFT(month, 4)`,
        []
      ),
      pg.all(
        `SELECT LEFT(month, 4) AS y, COUNT(DISTINCT month) AS n
           FROM cube_component_monthly GROUP BY LEFT(month, 4)`,
        []
      ),
    ])
  }
  baseYear = pickBaseYear(byArticle) ?? pickBaseYear(byComponent)
  if (baseYear === null) {
    let hi = ''
    if (readFromFiles()) {
      for (const b of config.brands) {
        for (const r of fileSalesDailyAll(b.code)) {
          const d = String(r.date ?? '').slice(0, 10)
          if (d > hi) hi = d
        }
      }
    } else {
      const latest = await pg.all(`SELECT MAX(date) AS hi FROM cube_sales_daily`, [])
      hi = String(latest[0]?.hi ?? '').slice(0, 10)
    }
    baseYear = hi ? Number(hi.slice(0, 4)) : null
  }

  const [rows, scoped, shaped, sources] = await Promise.all([
    readFromFiles()
      ? fileSalesPlanAll()
      : pg.all(`SELECT brand, year, value, updated_at, updated_by FROM cube_sales_plan`, []),
    baseYear
      ? (readFromFiles()
          ? (() => {
              const totals = new Map()
              const lo = `${baseYear}-01-01`, hi = `${baseYear}-12-31`
              for (const b of config.brands) {
                let sum = 0
                for (const r of fileSalesDailyAll(b.code)) {
                  const d = String(r.date ?? '').slice(0, 10)
                  if (d >= lo && d <= hi) sum += Number(r.value) || 0
                }
                if (sum) totals.set(b.code, sum)
              }
              return [...totals].map(([brand, total]) => ({ brand, total }))
            })()
          : pg.all(
              `SELECT brand, SUM(value) AS total FROM cube_sales_daily
                WHERE date >= ? AND date <= ? GROUP BY brand`,
              [`${baseYear}-01-01`, `${baseYear}-12-31`]
            ))
      : Promise.resolve([]),
    readFromFiles()
      ? filePlanShapeAll()
      : pg.all(`SELECT brand, year, month, weight, source FROM cube_plan_shape`, []),
    loadPlanSources(),
  ])
  const base = new Map(scoped.map((r) => [String(r.brand), Number(r.total) || 0]))

  /*
   * The twelve weights, gathered per brand-year.
   *
   * A set with a missing month is dropped rather than part-used: eleven weights
   * that were normalised as twelve would put the twelfth month's share into the
   * other eleven and inflate every one of them.
   */
  shapes.clear()
  const gathered = new Map()
  for (const r of shaped) {
    const k = key(r.brand, r.year)
    if (!gathered.has(k)) gathered.set(k, { weights: new Array(MONTHS).fill(null), source: null })
    const m = Number(r.month)
    if (!(m >= 1 && m <= MONTHS)) continue
    gathered.get(k).weights[m - 1] = Number(r.weight)
    gathered.get(k).source = String(r.source ?? '')
  }
  for (const [k, g] of gathered) {
    if (!g.weights.every((w) => Number.isFinite(w) && w >= 0)) continue
    const total = g.weights.reduce((s, w) => s + w, 0)
    if (!(total > 0)) continue
    // Stored normalised, but re-normalised here so a rounding drift in the
    // table can never make a year's months miss its target.
    shapes.set(k, { weights: g.weights.map((w) => w / total), source: g.source })
  }

  /*
   * Typed figures and model figures, together.
   *
   * A brand-year is planned if EITHER exists. Building from the typed rows
   * alone was what made the typed figure load-bearing: deleting it removed the
   * plan outright and the year fell back to `cube_sales_daily`, which holds no
   * 2027 at all and would have answered zero. Now the model's own figure keeps
   * the year planned on its own, so the typed rows can simply be deleted.
   */
  const typedBy = new Map(rows.map((r) => [key(r.brand, r.year), r]))
  const everyKey = new Set([...typedBy.keys(), ...sources.keys()])

  plans.clear()
  for (const k of everyKey) {
    const [brand, yearText] = k.split('|')
    const year = Number(yearText)
    const r = typedBy.get(k) ?? null
    const typedRaw = r === null ? null : Number(r.value)
    const typedValue = Number.isFinite(typedRaw) && typedRaw >= 0 ? typedRaw : null

    /*
     * TWO NUMBERS, DELIBERATELY NOT ONE.
     *
     * `value` is what somebody typed on the Sales Plan page. It is that page's
     * own feature - a target the business records - and nothing in the forecast
     * reads it.
     *
     * `forecastValue` is what the model says the year is worth, and it is the
     * only one the warehouse, product, mix and article forecasts may use. It is
     * null when the model has not answered, and a null must travel as a null:
     * the typed figure is not a substitute for it.
     *
     * Conflating these is the defect this separation exists to prevent. Before
     * 21 Oct 2026 the forecasts multiplied a typed target, so editing a box on
     * the Sales Plan page silently moved every 2027 quantity on Procurement.
     */
    const forecast =
      Number.isFinite(baseYear) && year <= baseYear ? null : forecastAnnual(sources.get(k) ?? null)
    const value = typedValue
    // A brand-year with neither a typed target nor a model figure is nothing at
    // all, and recording it would put an empty row on the page.
    if (value === null && !forecast) continue

    const baseTotal = base.get(brand) ?? 0
    const shape = shapes.get(key(brand, year)) ?? null
    plans.set(key(brand, year), {
      brand,
      year,
      value,
      /*
       * The forecast side, kept apart from the typed side above.
       *
       * `forecastUsable` is what every forecast path tests. It needs the model
       * figure AND a seasonal shape to spread it over AND some base-year sales
       * to read a product mix from - a target alone has never been enough, and
       * now a target is not part of it at all.
       */
      forecastValue: forecast?.value ?? null,
      forecastMonths: forecast?.months ?? null,
      forecastUsable: Boolean(forecast) && Boolean(shape) && baseTotal > 0,
      baseYear,
      baseTotal,
      /*
       * `ratio` is the year-on-year growth the TYPED target implies, and it is
       * shown on the page as exactly that. It is NOT what shapes anything: the
       * months come from `shape` below, and this is not multiplied through.
       */
      ratio: baseTotal > 0 && value !== null ? value / baseTotal : null,
      // What the model's own figure implies against the same base, so the page
      // can show the target beside the forecast rather than in place of it.
      forecastRatio: baseTotal > 0 && forecast ? forecast.value / baseTotal : null,
      shape: shape?.weights ?? null,
      shapeSource: shape?.source ?? null,
      /*
       * `usable` is about the TYPED target only - whether the Sales Plan page
       * can spread what somebody entered. The forecast asks `forecastUsable`
       * above and never this.
       */
      usable: value !== null && Boolean(shape) && baseTotal > 0,
      // Null for a year the model supplies and nobody typed.
      updatedAt: r?.updated_at ?? null,
      updatedBy: r?.updated_by ?? null,
    })
  }
  return plans.size
}

/** The twelve weights for a brand-year, or null. */
export function planShape(brand, year) {
  return shapes.get(key(brand, year)) ?? null
}

/**
 * The plan's twelve monthly sales values.
 *
 * The target spread across the year by its own shape. These sum to the target
 * exactly, which is the property the whole design turns on.
 */
export function planMonthlyValues(brand, year) {
  const plan = plans.get(key(brand, year))
  if (!plan?.usable) return null
  return plan.shape.map((w) => plan.value * w)
}

/** Every typed figure, newest first, for the page that edits them. */
export function salesPlans() {
  return [...plans.values()].sort((a, b) => a.year - b.year || a.brand.localeCompare(b.brand))
}

/** The plan for one brand and year, or null. */
export function salesPlanFor(brand, year) {
  return plans.get(key(brand, year)) ?? null
}

/**
 * The plan's twelve monthly FORECAST values - the model's figure, spread.
 *
 * The forecast counterpart of `planMonthlyValues`. Size comes from the model,
 * shape from the seasonal factors, and no typed target is involved in either.
 */
export function forecastMonthlyValues(brand, year) {
  const plan = plans.get(key(brand, year))
  if (!plan?.forecastUsable) return null
  return plan.shape.map((w) => plan.forecastValue * w)
}

/**
 * The last day a FORECAST covers for this brand, so coverage can be widened.
 *
 * Keyed on `forecastUsable`, not on whether anybody typed a target. A year the
 * model can answer is answerable whether or not the Sales Plan page has a row
 * for it, and a typed target alone no longer makes a year look answerable.
 */
export function plannedThrough(brand) {
  let last = null
  for (const p of plans.values()) {
    if (p.brand !== brand || !p.forecastUsable) continue
    const end = `${p.year}-12-31`
    if (!last || end > last) last = end
  }
  return last
}

/**
 * A window in a forecast year the model cannot currently size.
 *
 * Returns a message, or null. This exists so that a missing or failed source
 * read is SAID rather than shown as an empty table: without it, a brand whose
 * Power BI read failed at boot would return no rows for 2027 and read exactly
 * like a brand with nothing to make.
 */
export function forecastSourceError(brand, filters) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!from || !to || !baseYear) return null
  const y = Number(from.slice(0, 4))
  if (!Number.isFinite(y) || y <= baseYear) return null
  if (Number(to.slice(0, 4)) !== y) return null

  const plan = plans.get(key(brand, y))
  if (plan?.forecastUsable) return null

  const why = !plan?.forecastValue
    ? `no complete ${y} figure has been read from 'FORECAST (2)'[Totalsale] for ${brand}`
    : !plan?.shape
      ? `${brand} has no seasonal shape for ${y}`
      : `${brand} has no ${baseYear} sales to read a product mix from`

  return (
    `${y} cannot be forecast for ${brand} yet: ${why}. ` +
    `The figure is read from the model on the nightly refresh and at start-up; ` +
    `it is not taken from the Sales Plan page, so typing a target there will not fill this in. ` +
    `Use Refresh shapes on the Sales Plan page to read it again now.`
  )
}

/**
 * Map a plan-year date back to the base year.
 *
 * A straight year substitution. 29 February is clamped to the 28th so a leap
 * base year cannot produce a date the plan year does not have — with 2026 and
 * 2027 both common years this never fires today, and it is the one edge a
 * substitution like this has.
 */
const toBaseYear = (iso, from, to) => {
  const d = String(iso).slice(0, 10)
  if (Number(d.slice(0, 4)) !== from) return d
  const md = d.slice(5)
  return `${to}-${md === '02-29' ? '02-28' : md}`
}

/**
 * How much of each month a window covers.
 *
 * Returns one entry per month the window touches, with the fraction of that
 * month's days it holds. A whole month is 1; 15-30 November is 16/30.
 *
 * Days are the split within a month because the shape is monthly and says
 * nothing finer. That is stated here rather than discovered: a month's sales
 * are spread evenly across its days, and only the month-to-month pattern is
 * claimed to be seasonality.
 */
function monthCoverage(from, to, year) {
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return []

  const out = []
  for (let m = 1; m <= MONTHS; m += 1) {
    const days = daysInMonth(year, m)
    const mStart = Date.UTC(year, m - 1, 1)
    const mEnd = Date.UTC(year, m - 1, days)
    const lo = Math.max(start, mStart)
    const hi = Math.min(end, mEnd)
    if (hi < lo) continue
    const held = Math.round((hi - lo) / 86400000) + 1
    out.push({ month: m, fraction: held / days, days: held })
  }
  return out
}

/**
 * A window that spans a planned year and another year, which cannot be answered.
 *
 * Returns a message, or null when the window is fine. The two halves come from
 * different places — one measured, one typed against a shape — and adding them
 * would report a figure that is part one and part the other without saying so.
 *
 * Until 19 Sep 2026 this was claimed to be refused and was not: the plan simply
 * did not apply and the raw table answered, so 15 Dec 2026 - 15 Jan 2027 came
 * back as 287,232, which is December alone, with nothing to say January was
 * missing. It is refused properly now.
 */
export function planBoundaryError(brand, filters) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!from || !to || !baseYear) return null
  const a = Number(from.slice(0, 4))
  const b = Number(to.slice(0, 4))
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return null

  // Only a planned year makes a mixed window unanswerable. Two ordinary years
  // side by side are read from the same table and add up honestly.
  const touched = []
  for (let y = Math.min(a, b); y <= Math.max(a, b); y += 1) {
    // `forecastUsable`: what makes a window unanswerable is that one half is
    // DERIVED and the other measured, which is a property of the forecast, not
    // of whether somebody typed a target for the year.
    if (plans.get(key(brand, y))?.forecastUsable) touched.push(y)
  }
  if (!touched.length) return null

  return (
    `A date range cannot cross into ${touched.join(' and ')}, which ${touched.length > 1 ? 'are' : 'is'} a planned year for ${brand}. ` +
    `Planned years are built from a sales target and a seasonal shape, and measured years are read from the model; ` +
    `adding the two would give a total that is part plan and part actual without saying which. ` +
    `Choose a range inside one year.`
  )
}

/**
 * Is this window in a year only the local sizing can answer?
 *
 * Deliberately asks about the DATES and nothing else - not the brand, not
 * whether a plan exists, not whether that plan is usable. The question it
 * answers is "could Power BI answer this window", and for any year past the
 * base year the answer is no, for a reason that has nothing to do with plans:
 * there is no product or recipe data there to read. `DateTable` is a 2026
 * calendar in every model and `Forecast_Product_Table` stops at the end of 2026
 * for eight of the nine brands.
 *
 * So a window past the base year has exactly two honest outcomes - sized from
 * the plan, or refused out loud - and the live provider is neither. Asked live
 * it returns no rows and no error, which is the failure this exists to stop:
 * see `data/sources.js`, where a planned window routed live emptied the recipe
 * side of Stock Article and left only the non-recipe rows behind it.
 *
 * Brand-free on purpose. Routing must not depend on whether the plan happens to
 * be usable, because an unusable plan is precisely the case whose message has
 * to reach the reader, and that message is thrown from inside the copy path.
 */
export function isPlannedYearWindow(filters) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!from || !to || !baseYear) return false
  const a = Number(from.slice(0, 4))
  const b = Number(to.slice(0, 4))
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  // Either end past the base year is enough. A window that straddles the
  // boundary is refused by `planBoundaryError`, and that refusal is also thrown
  // from the copy path, so it has to be routed there to be heard at all.
  return a > baseYear || b > baseYear
}

/**
 * Does this window fall inside a plan year, and if so what shapes it?
 *
 * Returns null — meaning "nothing to do, behave exactly as before" — unless the
 * window lies wholly inside one planned year for this brand and that plan is
 * usable.
 *
 * WHAT CHANGED ON 19 SEP 2026
 *
 * This used to return the plan's annual `ratio`, and every caller multiplied
 * the equivalent base-year window by it. That made the base year's own monthly
 * sales the shape of the plan year, which is what produced a January of -2 for
 * BBT and 0 for CHP.
 *
 * It now returns `plannedValue`: what the target says this window's sales are,
 * worked out from the plan's twelve weights. The base-year window is still
 * returned, but only as the source of the PRODUCT MIX — there is no 2027
 * product data anywhere, so the mix has to be borrowed. Callers size that mix
 * to `plannedValue` instead of scaling it by an annual ratio.
 *
 * Those two uses of the base year are different things and the distinction is
 * the point of the change: WHEN the sales happen comes from the plan's shape,
 * WHAT is sold comes from the mix.
 */
export function planWindow(brand, filters) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!from || !to || !baseYear) return null
  const y = Number(from.slice(0, 4))
  if (!Number.isFinite(y) || y === baseYear) return null
  if (Number(to.slice(0, 4)) !== y) return null

  /*
   * `forecastUsable` and `forecastValue`, never `usable` and `value`.
   *
   * This is the boundary the whole separation turns on. Every forecast surface
   * - warehouse, product, mix, article - reaches the model's figure through
   * this function and only through it, so testing the forecast side here is
   * what keeps a typed target out of all four at once.
   */
  const plan = plans.get(key(brand, y))
  if (!plan?.forecastUsable) return null

  const months = monthCoverage(from, to, y)
  if (!months.length) return null

  /*
   * The window's share of the year, and therefore its sales.
   *
   * Summed over whole and part months alike, so a window of the whole year
   * sums the twelve weights back to 1 and lands exactly on the typed figure.
   */
  const share = months.reduce((s, m) => s + plan.shape[m.month - 1] * m.fraction, 0)

  return {
    ...plan,
    months,
    share,
    // The model's figure for this window. `plan.value` - the typed target - is
    // carried along in the spread above but is read by nothing downstream.
    plannedValue: plan.forecastValue * share,
    // The equivalent window in the base year. The MIX comes from here; the size
    // does not.
    from: toBaseYear(from, y, baseYear),
    to: toBaseYear(to, y, baseYear),
    // Where to read a mix from when the equivalent window has no usable sales -
    // CHP's January, which is zero because the brand opened in March.
    fallbackFrom: `${baseYear}-01-01`,
    fallbackTo: `${baseYear}-12-31`,
  }
}

/** Write or replace one brand's figure for one year. */
export async function saveSalesPlan(brand, year, value, who = null) {
  const code = String(brand ?? '').trim()
  const y = Number(year)
  const v = Number(value)
  if (!code) throw new Error('A brand is required.')
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw new Error('That is not a usable year.')
  if (!Number.isFinite(v) || v < 0) throw new Error('The sales figure has to be a number, and not negative.')

  fileWriteBehind(`salesPlan:save:${code}/${y}`, () => fileSalesPlanSave(code, y, v, who))

  if (pgliteWrites()) {
    await pg.run(
      `INSERT INTO cube_sales_plan (brand, year, value, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (brand, year) DO UPDATE
         SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [code, y, v, new Date().toISOString(), who]
    )
  }
  await loadSalesPlans()
  return salesPlanFor(code, y)
}

/** Remove one brand's figure, and with it everything derived from it. */
export async function clearSalesPlan(brand, year) {
  fileWriteBehind(`salesPlan:clear:${brand}/${year}`, () =>
    fileSalesPlanDelete(String(brand ?? '').trim(), Number(year))
  )

  if (pgliteWrites()) {
    await pg.run(`DELETE FROM cube_sales_plan WHERE brand = ? AND year = ?`, [
      String(brand ?? '').trim(),
      Number(year),
    ])
  }
  await loadSalesPlans()
}

/**
 * What the base year comes to, both ways, for the page.
 *
 * `total` is 'FORECAST (2)'[Totalsale] over the year: actual for days that have
 * happened and FORECAST for days that have not. It is what every scaling
 * calculation divides by, because the product quantities of a window belong to
 * that same series.
 *
 * `actual` is the model's own [Actual Sales] over the days that have one, and
 * `actualTo` is the last of those days. This is the pair the page shows, because
 * "2026 sales" meaning a number a third of which has not been sold yet is how
 * the column was read as wrong - on 20 Sep 2026 BBT's 5,971,402 was 4,276,285
 * traded and 1,695,117 still forecast.
 */
export async function baseYearTotals() {
  if (!baseYear) return new Map()
  const rows = await pg.all(
    `SELECT brand,
            SUM(value)  AS total,
            SUM(actual) AS actual,
            COUNT(actual) AS actual_days,
            MIN(CASE WHEN actual IS NOT NULL THEN date END) AS actual_from,
            MAX(CASE WHEN actual IS NOT NULL THEN date END) AS actual_to
       FROM cube_sales_daily
      WHERE date >= ? AND date <= ? GROUP BY brand`,
    [`${baseYear}-01-01`, `${baseYear}-12-31`]
  )

  const DAY = 86400000
  return new Map(
    rows.map((r) => {
      const days = Number(r.actual_days) || 0
      const to = r.actual_to ? String(r.actual_to).slice(0, 10) : null
      /*
       * How many days the year SHOULD have an actual for, against how many it
       * has. The hourly refresh rewrites only a few recent days, so after this
       * column was added every brand had actuals for that handful and nulls
       * for the rest - and summing those few under a heading of "2026 actual"
       * read as the year. BBT showed 74,647 where the year is 4,258,610.
       *
       * So coverage travels with the figure, and the page refuses to present a
       * part-year sum as a year until a full sales refresh has filled it in.
       */
      const expected = to
        ? Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${baseYear}-01-01T00:00:00Z`)) / DAY) + 1
        : 0
      return [
        String(r.brand),
        {
          total: Number(r.total) || 0,
          // Null, not 0, until an extract has run since the column was added -
          // so the page can say "not read yet" rather than claim nothing sold.
          actual: r.actual === null || r.actual === undefined ? null : Number(r.actual),
          actualFrom: r.actual_from ? String(r.actual_from).slice(0, 10) : null,
          actualTo: to,
          actualDays: days,
          expectedDays: expected,
          // Every day from 1 January to the last reading has one.
          actualComplete: days > 0 && days >= expected,
        },
      ]
    })
  )
}
