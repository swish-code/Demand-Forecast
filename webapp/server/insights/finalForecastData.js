/**
 * The reads behind the per-brand Final Forecast - 16 Dec 2026. The rule itself
 * is in brandFinalForecast.js; this file only fetches what it needs, cached, and
 * never turns a failed read into a zero.
 */
import { config } from '../config.js'
import { cached } from '../cache.js'
import { mcConsumptionByArticle, mcConsumptionTrend } from '../mc/consumptionLive.js'
import { canonArticle } from '../powerbi/consumption.js'
import { forecastSalesByBranchDay, actualSalesByBranchMonth, toFoodics } from './powerbiMethod.js'
import { MC_LOOKBACK_MONTHS, prevMonth, nrBranchWeights } from './brandFinalForecast.js'
import { historyMonthsFor, weightedConstant } from './nonRecipeRawForecast.js'
import { paBreakdown } from '../mc/paBreakdown.js'
import { productionSourceByArticle } from './productionSource.js'

const allBrands = () => config.brands.map((b) => b.code)
const lastDay = (key) => {
  const [y, m] = key.split('-').map(Number)
  return `${key}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`
}

/**
 * MC's closed months, 'YYYY-MM' sorted. Null when MC (and its disk copy)
 * cannot be read - which the decision reads as UNAVAILABLE, never as zero.
 */
export async function mcClosedMonths() {
  const trend = await mcConsumptionTrend({ brands: allBrands() }).catch((err) => {
    console.warn(`  [final-forecast] MC months unavailable: ${String(err.message).slice(0, 90)}`)
    return null
  })
  if (!trend?.months?.length) return null
  return [...new Set(trend.months.map((m) => String(m).slice(0, 7)))].sort()
}

/**
 * One closed month's MC Theoretical per 'article|brand', with the same complete
 * breakdown the Stock Article and production pages show (`fullBreakdown`), over
 * every brand so the answer never depends on which brands are on screen.
 * Null when the month cannot be read.
 */
export function mcMonthTheoretical(key) {
  return cached(
    `final-mc-theo:${key}`,
    async () => {
      const held = await mcConsumptionByArticle({ from: `${key}-01`, to: lastDay(key), brands: allBrands(), fullBreakdown: true })
      if (!held?.byKey || held.uncountedMonths?.length) return null
      const out = new Map()
      for (const [k, h] of held.byKey) {
        const cut = k.lastIndexOf('|')
        out.set(`${canonArticle(k.slice(0, cut))}|${k.slice(cut + 1)}`, Number(h?.potential) || 0)
      }
      return out
    },
    { seconds: 1800 }
  ).catch((err) => {
    console.warn(`  [final-forecast] MC ${key} unavailable: ${String(err.message).slice(0, 90)}`)
    return null
  })
}

/**
 * Everything `decideMc` needs for these forecast months:
 * { closed, byMonth } - byMonth holds the look-back months of each.
 */
export async function mcDecisionInputs(forecastMonths) {
  const closed = await mcClosedMonths()
  if (!closed) return { closed: null, byMonth: new Map() }
  const set = new Set(closed)
  const need = new Set()
  for (const month of forecastMonths) {
    let start = set.has(month) ? month : [...closed].filter((m) => m < month).pop()
    for (let i = 0; start && i < MC_LOOKBACK_MONTHS; i++, start = prevMonth(start)) if (set.has(start)) need.add(start)
  }
  const byMonth = new Map()
  await Promise.all([...need].map(async (m) => byMonth.set(m, await mcMonthTheoretical(m))))
  return { closed, byMonth }
}

/**
 * The branch weights for one brand's NR Brand quantities, as a function of the
 * article. Null when the branch forecast sales cannot be read - the caller then
 * keeps the quantity on an unallocated row.
 */
export async function nrBranchWeigher(brand, f) {
  const from = String(f.dateFrom).slice(0, 10)
  const to = String(f.dateTo).slice(0, 10)
  const byDay = await forecastSalesByBranchDay(brand, from, to).catch(() => null)
  if (!byDay?.size) return null
  const forecastSales = new Map()
  for (const [k, v] of byDay) {
    const loc = k.slice(0, k.indexOf('|'))
    forecastSales.set(loc, (forecastSales.get(loc) ?? 0) + (Number(v) || 0))
  }
  const months = historyMonthsFor(f)
  const histFrom = `${months[0]}-01`
  const histTo = lastDay(months[months.length - 1])
  const [actual, perMonth] = await Promise.all([
    actualSalesByBranchMonth(brand, histFrom, histTo).catch(() => null),
    Promise.all(
      months.map((m) =>
        cached(
          `final-mc-branch:${m}`,
          // Plain MC consumption (no breakdown) - the basis NR Brand trains on.
          () => mcConsumptionByArticle({ from: `${m}-01`, to: lastDay(m), brands: allBrands() }),
          { seconds: 1800 }
        ).catch(() => null)
      )
    ),
  ])
  if (!actual) return null
  const closed = new Set()
  const cons = new Map() // `article|loc|month` -> consumption
  const counted = new Map() // loc -> Set(month)
  months.forEach((m, i) => {
    const held = perMonth[i]
    if (!held?.byBranch || held.uncountedMonths?.length) return
    closed.add(m)
    for (const [k, h] of held.byBranch) {
      const parts = k.split('|')
      const code = parts.pop()
      const b = parts.pop()
      if (b !== brand.code) continue
      const loc = toFoodics(b, code)
      const article = canonArticle(parts.join('|'))
      let s = counted.get(loc)
      if (!s) counted.set(loc, (s = new Set()))
      s.add(m)
      if (h?.consumption === null || h?.consumption === undefined) continue
      const ck = `${article}|${loc}|${m}`
      cons.set(ck, (cons.get(ck) ?? 0) + Number(h.consumption))
    }
  })
  const memo = new Map()
  return (article) => {
    const a = canonArticle(article)
    if (memo.has(a)) return memo.get(a)
    const w = nrBranchWeights({
      forecastSales,
      months,
      closed,
      cons: (loc, m) => cons.get(`${a}|${loc}|${m}`),
      sales: (loc, m) => actual.get(`${loc}|${m}`),
      countedMonths: (loc) => counted.get(loc)?.size ?? 0,
      weightedConstant,
    })
    memo.set(a, w)
    return w
  }
}

/**
 * Articles used at the Central Kitchen / CPU or the Bakery - 16 Dec 2026, for the
 * kitchen-use route in `selectBrandSource`: every ingredient, at any level, of a
 * prepared article (PA) those sites make, from MC's PA breakdown (the same one
 * the Ingredient Demand / By Production Site figures use). Set(canon article),
 * or null when the breakdown cannot be read - the rule then stays as it was
 * rather than guessing. A PA whose site is not known still counts.
 */
const KITCHEN_SITES = new Set(['Central Kitchen / CPU', 'Bakery'])
export async function kitchenIngredients() {
  const [breakdown, site] = await Promise.all([
    paBreakdown(),
    productionSourceByArticle().catch(() => null),
  ])
  if (!breakdown?.perUnit?.size) return null
  const out = new Set()
  for (const [pa, parts] of breakdown.perUnit) {
    const where = site?.get(pa)
    if (where && !KITCHEN_SITES.has(where)) continue
    for (const a of parts.keys()) out.add(canonArticle(a))
  }
  return out
}
