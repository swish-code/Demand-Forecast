import { config } from '../config.js'
import { cached } from '../cache.js'
import * as cube from '../cube/query.js'
import { mcConsumptionTrend } from '../mc/consumptionLive.js'
import { oracleConsumptionTrend, canonArticle } from '../powerbi/consumption.js'
import { forecastSalesByBranchDay } from './powerbiMethod.js'
import { resolveBasis, pastMonths } from './whConstant.js'

/**
 * NON-RECIPE FORECAST QTY - Stock Article, Shop consumption band. 3 Dec 2026, on request.
 *
 * A new, independent forecast for the RAW articles no recipe names (gloves,
 * cleaning materials, till rolls, packaging no recipe lists). Nothing else on
 * the page reads it, and it reads nothing the page computes: every existing
 * column, forecast and score is untouched.
 *
 * ONE FIGURE PER ARTICLE, NOT PER BRAND. Non-recipe articles are not allocated
 * to brands, so the history and the forecast are both taken across every brand
 * in the page's scope that stocks the article:
 *
 *   for each of the six completed months before the window:
 *     Monthly constant = Σ shop consumption ÷ Σ actual sales (KWD)
 *   Weighted constant  = Σ (constant × weight) ÷ Σ weights of the valid months
 *   Non-Recipe Forecast Qty = Weighted constant × Σ forecast sales (KWD) of the window
 *
 * SOURCES
 *   consumption     MC's closed monthly counts at the shops (`mcConsumptionTrend`,
 *                   Power BI's copy when MC cannot be read) - the Consumption
 *                   column's own source, shops only: outlets MC does not place
 *                   on a brand (kitchens, bakery, FM) are not in it.
 *   actual sales    `cube.monthlySales` - observed sales value per brand per
 *                   month, the denominator the warehouse constant already uses.
 *   forecast sales  'FORECAST (2)' per branch per day (`forecastSalesByBranchDay`):
 *                   MonthRunrate on days that have happened (the forecast made
 *                   before the day), Totalsale on forecast days. The sales the
 *                   page's own Forecast qty is built from. Never actual sales.
 *
 * WHICH BRANDS COUNT, MONTH BY MONTH. A brand counts in a month when MC holds a
 * count of the article at its shops that month (zero included - a counted zero
 * is a real zero) AND its sales for the month are known. Its consumption and its
 * sales enter together or not at all, so a brand's sales are never divided into
 * another brand's consumption, and no brand's sales are added twice. An article
 * a brand does not stock has no count there and that brand is left out - which
 * is what "the relevant brands" means. The forecast multiplies by the forecast
 * sales of every brand that counted in at least one valid month.
 *
 * A MONTH IS VALID when MC has closed it, at least one brand counted, and their
 * sales are above zero. Missing consumption is never read as zero: a month with
 * no count is left out and its weight goes to the others. Fewer than three valid
 * months: "Insufficient History", no figure. Negative consumption is kept as it
 * is and flagged. A month whose constant sits more than three times above or
 * below the median of the valid months is flagged for investigation, not
 * dropped or capped.
 */

/** The weights, oldest month first. The one place to change them. */
export const NR_WEIGHTS = Object.freeze([0.05, 0.1, 0.1, 0.15, 0.25, 0.35])
export const NR_HISTORY_MONTHS = NR_WEIGHTS.length
export const NR_MIN_VALID_MONTHS = 3
/** A month's constant this many times above or below the median is flagged. */
export const NR_ABNORMAL_FACTOR = 3

export const NR_STATUS = Object.freeze({
  OK: 'ok',
  INSUFFICIENT: 'Insufficient History',
  NO_FORECAST_SALES: 'No forecast sales',
  UNAVAILABLE: 'Consumption history unavailable',
})

/** The six completed months the window trains on, oldest first, as `YYYY-MM`. */
export function historyMonthsFor(filters, now = new Date()) {
  const { anchor } = resolveBasis(filters, { now })
  return pastMonths(anchor, NR_HISTORY_MONTHS).reverse()
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)

/**
 * One article's months, consolidated across brands. Pure.
 *
 *   consumption  Map(brand -> Map('YYYY-MM' -> number | null))   MC counts
 *   sales        Map(brand -> Map('YYYY-MM' -> number))          actual KWD
 *   closed       Set('YYYY-MM')  months MC has closed
 *
 * -> [{ month, consumption, sales, brands, valid, why }] oldest first
 */
export function consolidateMonths({ months, consumption, sales, closed }) {
  return months.map((month) => {
    if (closed && !closed.has(month)) return { month, consumption: null, sales: null, brands: [], valid: false, why: 'month not closed in MC' }
    let cons = 0
    let sold = 0
    const brands = []
    let counted = false
    for (const [brand, byMonth] of consumption ?? new Map()) {
      const c = byMonth?.get(month)
      if (!isNum(c)) continue // no count, or not counted: missing, not zero
      counted = true
      const s = sales?.get(brand)?.get(month)
      if (!isNum(s) || !(s > 0)) continue // no sales known for this brand-month
      cons += c
      sold += s
      brands.push(brand)
    }
    if (!counted) return { month, consumption: null, sales: null, brands: [], valid: false, why: 'no consumption counted' }
    if (!brands.length || !(sold > 0)) return { month, consumption: null, sales: null, brands: [], valid: false, why: 'no sales for the brands that counted it' }
    if (cons < 0) return { month, consumption: cons, sales: sold, brands, valid: false, why: 'negative consumption (return/correction)' }
    return { month, consumption: cons, sales: sold, brands, valid: true, why: null }
  })
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/**
 * The weighted constant over consolidated months. Pure.
 *
 * -> { constant | null, validMonths, weightUsed, status, flags, months }
 *    months carry their own constant and weight, so a figure can be taken apart.
 */
export function weightedConstant(monthly, { weights = NR_WEIGHTS, minValid = NR_MIN_VALID_MONTHS, abnormal = NR_ABNORMAL_FACTOR } = {}) {
  if (monthly.length !== weights.length) throw new Error(`expected ${weights.length} months, got ${monthly.length}`)
  const months = monthly.map((m, i) => ({
    ...m,
    weight: weights[i],
    constant: m.valid ? m.consumption / m.sales : null,
  }))
  const valid = months.filter((m) => m.valid)
  const flags = []
  const negative = valid.filter((m) => m.consumption < 0).map((m) => m.month)
  if (negative.length) flags.push(`negative consumption in ${negative.join(', ')}`)
  if (valid.length >= 2) {
    const med = median(valid.map((m) => m.constant))
    if (med > 0) {
      const odd = valid.filter((m) => m.constant > med * abnormal || m.constant < med / abnormal).map((m) => m.month)
      if (odd.length) flags.push(`ratio more than ${abnormal}x from the median in ${odd.join(', ')}`)
    } else {
      flags.push('median monthly ratio is not above zero')
    }
  }
  if (valid.length < minValid) {
    return { constant: null, validMonths: valid.length, weightUsed: 0, status: NR_STATUS.INSUFFICIENT, flags, months }
  }
  const weightUsed = valid.reduce((s, m) => s + m.weight, 0)
  const constant = valid.reduce((s, m) => s + m.constant * m.weight, 0) / weightUsed
  return { constant, validMonths: valid.length, weightUsed, status: NR_STATUS.OK, flags, months }
}

/**
 * One article's whole answer. Pure.
 *
 *   forecastSales  Map(brand -> number | null)  the window's forecast KWD
 */
export function articleForecast({ months, consumption, sales, closed, forecastSales }) {
  const monthly = consolidateMonths({ months, consumption, sales, closed })
  const w = weightedConstant(monthly)
  const brands = [...new Set(w.months.filter((m) => m.valid).flatMap((m) => m.brands))].sort()
  const out = { ...w, brands, forecastSales: null, qty: null }
  if (w.status !== NR_STATUS.OK) return out
  let total = 0
  for (const b of brands) {
    const v = forecastSales?.get(b)
    if (!isNum(v)) return { ...out, status: NR_STATUS.NO_FORECAST_SALES, flags: [...w.flags, `no forecast sales for ${b}`] }
    total += v
  }
  if (!(total > 0)) return { ...out, status: NR_STATUS.NO_FORECAST_SALES }
  return { ...out, forecastSales: total, qty: w.constant * total }
}

/* ------------------------------------------------------------------------ */

const monthKey = (iso) => String(iso ?? '').slice(0, 7)

/**
 * Shop consumption per article per brand per month, from the reader the
 * Consumption column's trend already uses. Indexed once and kept an hour.
 */
export function consumptionHistory(brands) {
  const list = [...new Set(brands.map((b) => String(b).toUpperCase()))].sort()
  return cached(
    `nr-raw-cons:${list.join(',')}`,
    async () => {
      const trend =
        (await mcConsumptionTrend({ brands: list }).catch((err) => {
          console.warn(`  [non-recipe-forecast] MC unavailable, using Power BI: ${String(err.message).slice(0, 90)}`)
          return null
        })) ?? (await oracleConsumptionTrend({ brands: list }).catch(() => null))
      if (!trend?.series) return null
      const byArticle = new Map()
      for (const [k, inner] of trend.series) {
        const cut = k.lastIndexOf('|')
        const article = canonArticle(k.slice(0, cut))
        const brand = k.slice(cut + 1)
        if (!article || !list.includes(brand)) continue
        let brandsOf = byArticle.get(article)
        if (!brandsOf) byArticle.set(article, (brandsOf = new Map()))
        const months = new Map()
        for (const [m, h] of inner) months.set(monthKey(m), h?.consumption ?? null)
        brandsOf.set(brand, months)
      }
      return { byArticle, closed: new Set((trend.months ?? []).map(monthKey)), source: trend.source ?? 'mc' }
    },
    { seconds: 3600 }
  )
}

/** Actual sales (KWD) per brand per month. */
async function salesHistory(brands, months) {
  const out = new Map()
  await Promise.all(
    brands.map(async (b) => {
      const m = await cube.monthlySales(b, months).catch(() => null)
      const inner = new Map()
      for (const [k, v] of m ?? []) if (isNum(v?.actual)) inner.set(monthKey(k), v.actual)
      out.set(b, inner)
    })
  )
  return out
}

/** The window's forecast sales (KWD) per brand; null where it could not be read. */
async function forecastSalesFor(brands, from, to) {
  const out = new Map()
  await Promise.all(
    brands.map(async (code) => {
      const brand = config.brands.find((b) => b.code === code)
      if (!brand?.datasetId) return out.set(code, null)
      const byDay = await forecastSalesByBranchDay(brand, from, to).catch((err) => {
        console.warn(`  [non-recipe-forecast] ${code} forecast sales: ${String(err.message).slice(0, 90)}`)
        return null
      })
      if (!byDay) return out.set(code, null)
      if (byDay.size) {
        let total = 0
        for (const v of byDay.values()) total += Number(v) || 0
        return out.set(code, total)
      }
      // Power BI FORECAST (2) has no rows for this window — common for future-year
      // months where the sales copy lives only in cube_sales_daily (PGlite).
      const pgSales = await cube.forecastSales(code, { dateFrom: from, dateTo: to }, { allowUnplanned: true }).catch(() => null)
      out.set(code, pgSales)
    })
  )
  return out
}

/**
 * The forecast for each asked article, for the window in `filters`, over the
 * brands in `brands` (the page's scope). Map(article -> articleForecast result).
 */
export async function nonRecipeRawForecasts({ articles, brands, filters, now = new Date() }) {
  const out = new Map()
  if (!articles?.size || !brands?.length || !filters?.dateFrom || !filters?.dateTo) return out
  const months = historyMonthsFor(filters, now)
  const hist = await consumptionHistory(brands)
  if (!hist) {
    for (const a of articles) out.set(a, { status: NR_STATUS.UNAVAILABLE, qty: null, constant: null, months: [], brands: [], flags: [] })
    return out
  }
  const sales = await salesHistory(brands, months)
  // Forecast sales only for brands some asked article could use.
  const need = new Set()
  for (const a of articles) for (const b of hist.byArticle.get(a)?.keys() ?? []) need.add(b)
  const fSales = await forecastSalesFor([...need], String(filters.dateFrom).slice(0, 10), String(filters.dateTo).slice(0, 10))
  for (const a of articles) {
    out.set(
      a,
      articleForecast({ months, consumption: hist.byArticle.get(a) ?? new Map(), sales, closed: hist.closed, forecastSales: fSales })
    )
  }
  return out
}

/** What rides on the row for the tooltip: small, and enough to redo the sum. */
export function consumptionFlags(months) {
  if (!months?.length) return { latestNeg: false, allNeg: false }
  const withData = months.filter((m) => m.consumption !== null && m.consumption !== undefined)
  if (!withData.length) return { latestNeg: false, allNeg: false }
  const last = months[months.length - 1]
  const latestNeg = last.consumption !== null && last.consumption !== undefined && last.consumption < 0
  const allNeg = withData.length > 0 && withData.every((m) => m.consumption < 0)
  return { latestNeg, allNeg }
}

function infoOf(res) {
  return {
    constant: res.constant ?? null,
    forecastSales: res.forecastSales ?? null,
    validMonths: res.validMonths ?? 0,
    brands: res.brands ?? [],
    flags: res.flags ?? [],
    months: (res.months ?? []).map((m) => ({
      month: m.month,
      consumption: m.consumption,
      sales: m.sales,
      constant: m.constant,
      weight: m.weight,
      why: m.why,
    })),
  }
}

/**
 * Stamp the figure on ONE row per article - the first non-recipe RAW row - so
 * the column totals each article once and is never repeated down brand or
 * branch rows. Other rows are returned untouched.
 */
export function stampNonRecipeForecast(rows, results, isTarget) {
  const placed = new Set()
  return rows.map((r) => {
    if (!isTarget(r)) return r
    const a = canonArticle(r['Item No.'])
    if (!a || placed.has(a)) return r
    placed.add(a)
    const res = results.get(a)
    if (!res) return r
    const flags = consumptionFlags(res.months)
    return {
      ...r,
      NR_Forecast_Qty: res.status === NR_STATUS.OK ? res.qty : null,
      NR_Forecast_Status: res.status,
      NR_Forecast_Info: infoOf(res),
      NR_Latest_Neg: flags.latestNeg,
      NR_All_Neg: flags.allNeg,
    }
  })
}

/** The route's entry point: find the articles, forecast them, stamp them. */
export async function withNonRecipeRawForecast(rows, { brands, filters, isTarget, now = new Date() }) {
  const articles = new Set()
  for (const r of rows) {
    if (!isTarget(r)) continue
    const a = canonArticle(r['Item No.'])
    if (a) articles.add(a)
  }
  if (!articles.size) return rows
  const results = await nonRecipeRawForecasts({ articles, brands, filters, now }).catch((err) => {
    console.warn(`  [non-recipe-forecast] unavailable: ${String(err.message).slice(0, 120)}`)
    return null
  })
  return results ? stampNonRecipeForecast(rows, results, isTarget) : rows
}

/* ========================================================================
 * PER-BRAND NON-RECIPE FORECAST — NR_Brand_Forecast_Qty — 10 Dec 2026.
 *
 * ONE FIGURE PER ARTICLE PER BRAND. Each brand's own MC shop consumption and
 * own sales independently, same NR_WEIGHTS. Stamped inside the per-brand
 * fan-out so each brand's non-recipe rows carry that brand's own forecast.
 *
 * The cross-brand NR_Forecast_Qty above is a whole-table figure; this column
 * sits beside it and answers a different question: "what does THIS brand's
 * consumption say about THIS brand's requirement?"
 * ======================================================================== */

export function perBrandConsolidateMonths({ months, brandConsumption, brandSales, closed }) {
  return months.map((month) => {
    if (closed && !closed.has(month)) return { month, consumption: null, sales: null, valid: false, why: 'month not closed in MC' }
    const c = brandConsumption?.get(month)
    if (!isNum(c)) return { month, consumption: null, sales: null, valid: false, why: 'no consumption counted' }
    if (c < 0) return { month, consumption: c, sales: null, valid: false, why: 'negative consumption (return/correction)' }
    const s = brandSales?.get(month)
    if (!isNum(s) || !(s > 0)) return { month, consumption: null, sales: null, valid: false, why: 'no sales' }
    return { month, consumption: c, sales: s, valid: true, why: null }
  })
}

export function perBrandArticleForecast({ months, brandConsumption, brandSales, closed, brandForecastSales }) {
  const monthly = perBrandConsolidateMonths({ months, brandConsumption, brandSales, closed })
  const w = weightedConstant(monthly)
  const out = { ...w, forecastSales: null, qty: null }
  if (w.status !== NR_STATUS.OK) return out
  if (!isNum(brandForecastSales) || !(brandForecastSales > 0)) return { ...out, status: NR_STATUS.NO_FORECAST_SALES }
  return { ...out, forecastSales: brandForecastSales, qty: w.constant * brandForecastSales }
}

/**
 * Per-brand forecasts for a set of articles, one brand.
 *
 * RATE-LIMIT FIX (13 Dec 2026): fetches salesHistory and forecastSalesFor
 * for ALL brands at once (shared cache key with the cross-brand forecast)
 * instead of per-brand, so 9 concurrent brands produce 0 extra queries
 * rather than 18.
 */
export async function perBrandNonRecipeForecasts({ articles, brand, allBrands, filters, now = new Date() }) {
  const out = new Map()
  if (!articles?.size || !brand || !filters?.dateFrom || !filters?.dateTo) return out
  const months = historyMonthsFor(filters, now)
  const hist = await consumptionHistory(allBrands)
  if (!hist) {
    for (const a of articles) out.set(a, { status: NR_STATUS.UNAVAILABLE, qty: null, constant: null, months: [], flags: [] })
    return out
  }
  const allSales = await salesHistory(allBrands, months)
  const brandSales = allSales.get(brand) ?? new Map()
  const allFS = await forecastSalesFor(allBrands, String(filters.dateFrom).slice(0, 10), String(filters.dateTo).slice(0, 10))
  const brandFS = allFS.get(brand)
  for (const a of articles) {
    const brandConsumption = hist.byArticle.get(a)?.get(brand)
    if (!brandConsumption) {
      out.set(a, { status: NR_STATUS.UNAVAILABLE, qty: null, constant: null, months: [], flags: [] })
      continue
    }
    out.set(a, perBrandArticleForecast({ months, brandConsumption, brandSales, closed: hist.closed, brandForecastSales: brandFS }))
  }
  return out
}

function perBrandInfoOf(res) {
  return {
    constant: res.constant ?? null,
    forecastSales: res.forecastSales ?? null,
    validMonths: res.validMonths ?? 0,
    flags: res.flags ?? [],
    months: (res.months ?? []).map((m) => ({
      month: m.month,
      consumption: m.consumption,
      sales: m.sales,
      constant: m.constant,
      weight: m.weight,
      why: m.why,
    })),
  }
}

export function stampPerBrandForecast(rows, results, isTarget) {
  const placed = new Set()
  return rows.map((r) => {
    if (!isTarget(r)) return r
    const a = canonArticle(r['Item No.'])
    if (!a || placed.has(a)) return r
    placed.add(a)
    const res = results.get(a)
    if (!res) return r
    const flags = consumptionFlags(res.months)
    return {
      ...r,
      NR_Brand_Forecast_Qty: res.status === NR_STATUS.OK ? res.qty : null,
      NR_Brand_Forecast_Status: res.status,
      NR_Brand_Forecast_Info: perBrandInfoOf(res),
      NR_Brand_Latest_Neg: flags.latestNeg,
      NR_Brand_All_Neg: flags.allNeg,
    }
  })
}

export async function withPerBrandNonRecipeForecast(rows, { brand, allBrands, filters, isTarget, now = new Date() }) {
  const articles = new Set()
  for (const r of rows) {
    if (!isTarget(r)) continue
    const a = canonArticle(r['Item No.'])
    if (a) articles.add(a)
  }
  if (!articles.size) return rows
  const results = await perBrandNonRecipeForecasts({ articles, brand, allBrands, filters, now }).catch((err) => {
    console.warn(`  [per-brand-forecast] ${brand}: ${String(err.message).slice(0, 200)}`)
    return null
  })
  if (!results) return rows
  return stampPerBrandForecast(rows, results, isTarget)
}

/* ========================================================================
 * MC-CONSUMPTION NON-RECIPE ROWS — 10 Dec 2026.
 *
 * Creates non-recipe rows for articles a brand's shops consume (MC data)
 * but that the warehouse never shipped to that brand (no outbound). These
 * complement the outbound-based rows from nonRecipe.js.
 * ======================================================================== */

export async function nonRecipeRowsFromMcConsumption(brandCode, { allBrands, covered, outboundArticles }) {
  const hist = await consumptionHistory(allBrands)
  if (!hist?.byArticle) { console.warn(`  [mc-nr-rows] ${brandCode}: no consumption history`); return [] }
  const [inAnyRecipe, names] = await Promise.all([
    cube.recipeArticles().catch(() => new Set()),
    cube.articleMaster().catch(() => new Map()),
  ])
  const already = covered ?? inAnyRecipe
  const rows = []
  for (const [article, brandMap] of hist.byArticle) {
    if (already.has(article)) continue
    if (outboundArticles.has(article)) continue
    const brandData = brandMap.get(brandCode)
    if (!brandData) continue
    let hasData = false
    for (const v of brandData.values()) {
      if (typeof v === 'number' && Number.isFinite(v) && v !== 0) { hasData = true; break }
    }
    if (!hasData) continue
    const known = names.get(article)
    rows.push({
      'Recipe Group': inAnyRecipe.has(article)
        ? 'Recipe found no demand — from MC consumption'
        : 'No recipe — from MC consumption',
      'Recipe Kind': 'Non-recipe',
      Item: known?.name || article,
      'Item No.': article,
      BU: known?.unit || '',
      'Node Type': 'RAW',
      Component_Forecast_Qty: null,
      Component_Actual_Qty: null,
    })
  }
  return rows
}
