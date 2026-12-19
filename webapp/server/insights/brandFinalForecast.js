/**
 * FINAL FORECAST, PER BRAND, ON THE SERVER - 16 Dec 2026, on approval.
 *
 * One authoritative figure per article x brand x calendar month, worked out
 * inside the per-brand fan-out (where every input is still that brand's own)
 * and only then added up. Stock Article, Production, Swish Bakery, Procurement
 * v2 and the future freeze all read this one figure; the browser no longer
 * chooses a source.
 *
 * This file is the rule and nothing else - pure functions, no I/O. The reads
 * (recipe ownership, MC months, branch history) live in finalForecastData.js and
 * the stamping in routes/api.js.
 *
 * WHO IS A RECIPE BRAND (investigated 16 Dec 2026)
 *
 *   A brand is a recipe brand for an article when an ACTIVE Recipe Group that
 *   belongs to the brand (insights/recipeBrands.js) names the article in
 *   'RECIPE TABLE'. Ownership, not demand: a recipe brand whose Product Mix is
 *   zero this month is still a recipe brand. 101600001 (2 Oz Clear Souffle Cup
 *   W/Lid) is recipe for CHP, SS, SLC, BUR, MM, TBL and non-recipe for BBT,
 *   PAT, YP - who consume it every month with MC Theoretical 0.
 *
 * SOURCE, PER BRAND
 *
 *   Recipe brand
 *     decision MC > 0, no MC record in the look-back, or MC unavailable
 *                                    -> Product Mix when the brand's build ran
 *                                       (0 when no mix row; blank when it did not).
 *                                       Build unavailable (year forecast not
 *                                       built): NR Brand, else WH — missing
 *                                       coverage is not zero demand.
 *     decision MC = 0                -> NR Brand, else WH
 *       latest or all six months negative -> WH, else NR Brand
 *   Non-recipe brand                 -> NR Brand, else WH (no negative override)
 *
 * The negative flags are the brand's own six completed months
 * (`NR_Brand_Latest_Neg` / `NR_Brand_All_Neg`), never the article-wide ones.
 *
 * DECISION MONTH
 *
 *   closed forecast month  -> its own MC; no record there -> the two closed
 *                             months before it
 *   open / future month    -> the latest closed MC month, then the two before
 *
 * A missing record is never zero and a read failure is never zero: the three
 * stay apart in `MC_Decision_Status`. The forecast month's own MC Theoretical
 * column is untouched - the decision value only picks the source.
 */

export const FINAL_SOURCE = Object.freeze({
  PRODUCT_MIX: 'Product Mix',
  WAREHOUSE: 'WH Forecast',
  NR_BRAND: 'NR Brand',
})

export const MC_STATUS = Object.freeze({
  RECORD: 'record', // a record with Theoretical > 0
  ZERO: 'zero', // a record with Theoretical exactly 0
  NO_RECORD: 'no_record', // no record in any month of the look-back
  UNAVAILABLE: 'unavailable', // MC could not be read, not even the disk copy
})

/** Why a figure is what it is. `ok` is the plain case. */
export const FINAL_FLAG = Object.freeze({
  OK: 'ok',
  NO_FORECAST_DEMAND: 'no_forecast_demand', // recipe brand, build completed, no mix row -> 0
  PM_COVERAGE_UNAVAILABLE: 'pm_coverage_unavailable', // recipe brand, build gave nothing -> blank
  NEGATIVE_EXCEPTION: 'negative_exception',
  NR_UNAVAILABLE_USED_WH: 'nr_unavailable_used_wh',
  NO_SOURCE: 'no_source', // the chosen source (and its fallback) has no figure
  OWNERSHIP_UNAVAILABLE: 'ownership_unavailable',
  KITCHEN_USE: 'kitchen_use', // recipe brand, MC 0 in its stores, used at the Central Kitchen / Bakery -> Product Mix
  NON_BRAND_WH: 'non_brand_wh', // no brand gives a figure; the warehouse forecast for non-brand sites
})

/**
 * The entry for demand no brand carries - 16 Dec 2026, on request: articles the
 * warehouse ships only to the Central Kitchen, Bakery, FM sites, Head Office and
 * the like. No brand has a figure for them, so the Final is the WH Forecast,
 * kept at brand level and never split by branch.
 */
export const NON_BRAND = 'Non-brand'

export const RECIPE_KIND = Object.freeze({
  RECIPE: 'Recipe',
  NO_DEMAND: 'Recipe — No Demand',
  NON_RECIPE: 'Non-recipe',
})

/** The look-back: the decision month and the two closed months before it. */
export const MC_LOOKBACK_MONTHS = 3

/** The row that carries a brand's WH quantity in a branch view. */
export const BRAND_LEVEL_LOCATION = 'Brand level – not allocated'

const isNum = (v) => typeof v === 'number' && Number.isFinite(v)
const has = (v) => v !== null && v !== undefined && Number.isFinite(Number(v))

export const monthOf = (iso) => String(iso ?? '').slice(0, 7)

export function prevMonth(key) {
  const [y, m] = key.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}

/**
 * Calendar-month pieces of a window, each clipped to it:
 * [{ month, from, to }]. 1-16 Dec is one piece; 15 Oct - 10 Jan is four.
 */
export function monthPieces(from, to) {
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t) || t < f) return []
  const out = []
  let cur = f
  while (cur <= t) {
    const [y, m] = cur.split('-').map(Number)
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
    const stop = end < t ? end : t
    out.push({ month: cur.slice(0, 7), from: cur, to: stop })
    cur = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10)
  }
  return out
}

/**
 * The decision MC for one article x brand x forecast month. Pure.
 *
 *   closed     sorted list of closed MC months ('YYYY-MM'); null = MC unreadable
 *   byMonth    Map('YYYY-MM' -> Map('article|brand' -> potential)) for the
 *              closed months that could be read; a month mapped to null
 *              could not be read
 *
 * -> { value, month, status, lookback }   lookback: 0 = the first candidate
 */
export function decideMc({ article, brand, month, closed, byMonth }) {
  if (!closed?.length) return { value: null, month: null, status: MC_STATUS.UNAVAILABLE, lookback: null }
  const closedSet = new Set(closed)
  let start
  if (closedSet.has(month)) start = month
  else {
    // Latest closed month before the forecast month. A month older than MC's
    // window (nothing closed before it) has nothing to decide with.
    start = [...closed].filter((m) => m < month).pop() ?? null
    if (!start) return { value: null, month: null, status: MC_STATUS.UNAVAILABLE, lookback: null }
  }
  const candidates = []
  for (let m = start; candidates.length < MC_LOOKBACK_MONTHS; m = prevMonth(m)) {
    if (m < closed[0]) break
    if (closedSet.has(m)) candidates.push(m)
    else break // a gap in the closed list: stop rather than skip past it
  }
  const key = `${article}|${brand}`
  let unreadable = false
  for (let i = 0; i < candidates.length; i++) {
    const held = byMonth?.get(candidates[i])
    if (held === null || held === undefined) {
      unreadable = true
      continue
    }
    if (!held.has(key)) continue
    const v = Number(held.get(key)) || 0
    return { value: v, month: candidates[i], status: v > 0 ? MC_STATUS.RECORD : MC_STATUS.ZERO, lookback: i }
  }
  // Every month unreadable, or a gap we could not see past: unavailable, not "no record".
  if (unreadable) return { value: null, month: null, status: MC_STATUS.UNAVAILABLE, lookback: null }
  return { value: null, month: null, status: MC_STATUS.NO_RECORD, lookback: null }
}

/**
 * The source rule for one brand. Pure.
 *
 *   recipeBrand  boolean (ownership)
 *   mc           decideMc() result
 *   pm           the brand's Product Mix for the article, null = no mix row
 *   pmBuildOk    the brand's recipe build completed (it returned rows)
 *   nr, wh       the brand's NR Brand / WH forecasts, null = none
 *   latestNeg, allNeg   the brand's own six-month flags
 *
 * -> { qty, source, flag, negException }
 */
export function selectBrandSource({ recipeBrand, mc, pm, pmBuildOk, nr, wh, latestNeg, allNeg, kitchenUse = false }) {
  const nrv = has(nr) ? Number(nr) : null
  const whv = has(wh) ? Number(wh) : null
  if (!recipeBrand) {
    if (nrv !== null) return { qty: nrv, source: FINAL_SOURCE.NR_BRAND, flag: FINAL_FLAG.OK, negException: false }
    if (whv !== null) return { qty: whv, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.OK, negException: false }
    return { qty: null, source: null, flag: FINAL_FLAG.NO_SOURCE, negException: false }
  }
  if (mc?.status === MC_STATUS.ZERO) {
    /*
     * Used at the Central Kitchen or Bakery, not in the brand's stores - 16 Dec
     * 2026, on request. A store books the prepared article (PA) as itself, so an
     * ingredient beneath it reads MC 0 in the brand's stores even though the
     * brand's Product Mix needs it (Aluminium Foil Honey Mustard Pattie: PAT MC 0,
     * Product Mix 3,586, Central Kitchen actual 3,505 in Nov 2026). A Product Mix
     * route, so the negative exception does not override it.
     */
    if (kitchenUse && has(pm) && Number(pm) > 0) {
      return { qty: Number(pm), source: FINAL_SOURCE.PRODUCT_MIX, flag: FINAL_FLAG.KITCHEN_USE, negException: false }
    }
    if (latestNeg || allNeg) {
      if (whv !== null) return { qty: whv, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.NEGATIVE_EXCEPTION, negException: true }
      if (nrv !== null) return { qty: nrv, source: FINAL_SOURCE.NR_BRAND, flag: FINAL_FLAG.NEGATIVE_EXCEPTION, negException: true }
      return { qty: null, source: null, flag: FINAL_FLAG.NO_SOURCE, negException: true }
    }
    if (nrv !== null) return { qty: nrv, source: FINAL_SOURCE.NR_BRAND, flag: FINAL_FLAG.OK, negException: false }
    if (whv !== null) return { qty: whv, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.NR_UNAVAILABLE_USED_WH, negException: false }
    return { qty: null, source: null, flag: FINAL_FLAG.NO_SOURCE, negException: false }
  }
  // MC > 0, no record, or unavailable: Product Mix when the build ran.
  if (has(pm)) return { qty: Number(pm), source: FINAL_SOURCE.PRODUCT_MIX, flag: Number(pm) === 0 ? FINAL_FLAG.NO_FORECAST_DEMAND : FINAL_FLAG.OK, negException: false }
  if (pmBuildOk) return { qty: 0, source: FINAL_SOURCE.PRODUCT_MIX, flag: FINAL_FLAG.NO_FORECAST_DEMAND, negException: false }
  // The build itself is unavailable (year forecast not built, or Power BI
  // returned nothing): fall through to NR Brand or WH rather than leaving
  // the article blank — missing coverage is not zero demand.
  if (nrv !== null) return { qty: nrv, source: FINAL_SOURCE.NR_BRAND, flag: FINAL_FLAG.OK, negException: false }
  if (whv !== null) return { qty: whv, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.NR_UNAVAILABLE_USED_WH, negException: false }
  return { qty: null, source: null, flag: FINAL_FLAG.PM_COVERAGE_UNAVAILABLE, negException: false }
}

/** The brand-level Recipe Kind label. Pure. */
export function recipeKindFor({ recipeBrand, pmDemand }) {
  if (!recipeBrand) return RECIPE_KIND.NON_RECIPE
  return pmDemand ? RECIPE_KIND.RECIPE : RECIPE_KIND.NO_DEMAND
}

/**
 * Split `total` over `weights` (Map key -> weight >= 0) so the parts add up to
 * `total` EXACTLY: proportional, with the floating-point remainder put on the
 * largest part. Null when nothing carries weight - the caller then keeps the
 * total on an unallocated row rather than inventing a distribution.
 */
export function allocateExact(total, weights) {
  if (!isNum(total)) return null
  let sum = 0
  for (const w of weights.values()) if (isNum(w) && w > 0) sum += w
  if (!(sum > 0)) return null
  const out = new Map()
  let given = 0
  let biggest = null
  for (const [k, w] of weights) {
    if (!(isNum(w) && w > 0)) continue
    const part = (total * w) / sum
    out.set(k, part)
    given += part
    if (biggest === null || w > weights.get(biggest)) biggest = k
  }
  out.set(biggest, out.get(biggest) + (total - given))
  return out
}

/**
 * Branch weights for an NR Brand quantity. Pure.
 *
 *   weight(branch) = forecast sales(branch) x consumption rate(branch)
 *
 * The rate, per branch, over the six completed months NR Brand trains on:
 *
 *   own              >= 3 valid months: the branch's own weighted rate
 *                    (valid = MC closed, the branch has a count of the article,
 *                    sales > 0, consumption >= 0 - negative months are left out
 *                    exactly as NR Brand leaves them out)
 *   counted_zero     own rate of exactly 0: counted at zero in every valid month
 *   not_stocked      an established branch (MC counts it in >= 3 of the months)
 *                    that has NEVER had a count of this article
 *   brand_rate_new   a new branch (counted in < 3 months): the brand's rate
 *   brand_rate_incomplete  an established branch with 1-2 valid months: the
 *                    brand's rate - missing history is not zero
 *   no_forecast_sales      no forecast sales in the window: weight 0
 *
 * The brand rate pools every branch's valid months. `weightedConstant` is NR
 * Brand's own weighting, passed in so this file stays free of imports.
 *
 *   forecastSales  Map(loc -> number)
 *   months         ['YYYY-MM'] x6, oldest first
 *   closed         Set('YYYY-MM')
 *   cons           (loc, month) -> number | undefined   the article's count
 *   sales          (loc, month) -> number | undefined   actual sales value
 *   countedMonths  (loc) -> number of the six months MC counted the branch at all
 *
 * -> Map(loc -> { weight, rate, basis })
 */
export function nrBranchWeights({ forecastSales, months, closed, cons, sales, countedMonths, weightedConstant }) {
  const locs = new Set([...forecastSales.keys()])
  const monthly = (loc) =>
    months.map((month) => {
      const c = cons(loc, month)
      const s = sales(loc, month)
      const valid = closed.has(month) && isNum(c) && isNum(s) && s > 0 && c >= 0
      return { month, consumption: valid ? c : null, sales: valid ? s : null, valid }
    })
  // The brand's pooled rate.
  const pooled = months.map((month) => {
    let c = 0
    let s = 0
    let any = false
    for (const loc of locs) {
      const m = monthly(loc).find((x) => x.month === month)
      if (!m.valid) continue
      c += m.consumption
      s += m.sales
      any = true
    }
    return { month, consumption: any ? c : null, sales: any ? s : null, valid: any && s > 0 }
  })
  const brandWc = weightedConstant(pooled)
  const brandRate = isNum(brandWc?.constant) ? brandWc.constant : null

  const out = new Map()
  for (const loc of locs) {
    const fs = Number(forecastSales.get(loc)) || 0
    if (!(fs > 0)) {
      out.set(loc, { weight: 0, rate: null, basis: 'no_forecast_sales' })
      continue
    }
    const mine = monthly(loc)
    const own = weightedConstant(mine)
    if (isNum(own?.constant)) {
      out.set(loc, { weight: fs * own.constant, rate: own.constant, basis: own.constant === 0 ? 'counted_zero' : 'own' })
      continue
    }
    const records = months.filter((m) => isNum(cons(loc, m))).length
    const counted = countedMonths(loc)
    if (counted >= 3 && records === 0) {
      out.set(loc, { weight: 0, rate: 0, basis: 'not_stocked' })
      continue
    }
    if (brandRate === null) {
      out.set(loc, { weight: null, rate: null, basis: 'no_brand_rate' })
      continue
    }
    out.set(loc, { weight: fs * brandRate, rate: brandRate, basis: counted >= 3 ? 'brand_rate_incomplete' : 'brand_rate_new' })
  }
  return out
}

/**
 * Several per-month entries for one article x brand, as one. Pure.
 *
 * qty sums the months that have a figure; a month left blank is kept in
 * `months` with its flag and makes the whole `incomplete`. One source across
 * the months keeps its name; several read 'Mixed'.
 */
export function combineMonths(entries) {
  const list = entries.filter(Boolean)
  if (!list.length) return null
  const withQty = list.filter((e) => has(e.qty))
  const sources = [...new Set(list.map((e) => e.source).filter(Boolean))]
  const first = list[0]
  return {
    ...first,
    qty: withQty.length ? withQty.reduce((s, e) => s + Number(e.qty), 0) : null,
    source: sources.length === 1 ? sources[0] : sources.length ? 'Mixed' : null,
    flag: list.every((e) => e.flag === FINAL_FLAG.OK) ? FINAL_FLAG.OK : list.find((e) => e.flag !== FINAL_FLAG.OK).flag,
    incomplete: withQty.length !== list.length,
    mcValue: list.length === 1 ? first.mcValue : null,
    mcMonth: list.length === 1 ? first.mcMonth : null,
    mcStatus: list.length === 1 ? first.mcStatus : 'per_month',
    month: list.length === 1 ? first.month : null,
    months: list.map((e) => ({
      month: e.month,
      qty: e.qty,
      source: e.source,
      flag: e.flag,
      mcValue: e.mcValue,
      mcMonth: e.mcMonth,
      mcStatus: e.mcStatus,
      negException: e.negException,
    })),
  }
}

/**
 * The top-level fields of a row from its per-brand entries. Pure. One entry
 * reads as itself; several read 'Mixed' where they differ.
 */
export function topFieldsOf(entries) {
  const list = (entries ?? []).filter(Boolean)
  if (!list.length) return null
  const withQty = list.filter((e) => has(e.qty))
  const sources = [...new Set(list.map((e) => e.source).filter(Boolean))]
  const one = list.length === 1 ? list[0] : null
  // The shared value (null included) when every entry agrees, else `differ`.
  const same = (k, differ) => {
    const v = list[0][k] ?? null
    return list.every((e) => (e[k] ?? null) === v) ? v : differ
  }
  return {
    Final_Forecast_Qty: withQty.length ? withQty.reduce((s, e) => s + Number(e.qty), 0) : null,
    Final_Forecast_Source: sources.length === 1 ? sources[0] : sources.length ? 'Mixed' : null,
    Final_Forecast_Status: same('flag', 'mixed'),
    MC_Decision_Value: one ? one.mcValue ?? null : null,
    MC_Decision_Month: same('mcMonth', null),
    MC_Decision_Status: same('mcStatus', 'mixed'),
  }
}
