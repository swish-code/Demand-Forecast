/**
 * PM FORECAST ON THE PM THEORETICAL RULE - 2 Dec 2026, on request:
 *
 *   "make PM Forecast (PA) and PM Forecast (store) follow PM theoretical in
 *    Variance Analysis, but here it should consider forecast sales instead of
 *    actual"
 *
 * PM theoretical (`recipeLevel.js`, `level1ByArticle`) is
 *
 *   till units per PLU, branch and day (Snowflake, catering left out)
 *   x on a day whose MC recipe state is PROVEN: the MC product and recipe in
 *     force at that day's posting time (`datedPm.js`)
 *   x on every other day: the recipe file's lines, stopped at PA (`recipeLines.js`)
 *
 * This is the same, line for line, with ONE ingredient swapped: the units are
 * FORECAST units - Power BI's own method (`powerbiMethod.js`, incidence rate x
 * forecast orders) over every PLU the tills sold, each day sized from Power
 * BI's forecast sales - never actual sales. Same PLU mapping (the forecast is
 * built from the same Snowflake till lines), same catering rule (the forecast
 * leaves catering out), same recipe on every day.
 *
 * No fallback to Power BI's [Component_Forecast_Qty], exactly as PM
 * theoretical never falls back to Power BI's sales: a brand whose forecast
 * cannot be built returns null and the column shows a dash.
 *
 * Brand level, any window; the pages ask for whole months because the
 * consumption it is scored against is known per month.
 */
import { config } from '../config.js'
import { cached } from '../cache.js'
import { forecastMenuQtyKeyed } from './powerbiMethod.js'
import { snowflakeSalesDaily, BRANCH_ALIASES, canonPlu } from '../snowflake/foodicsSales.js'
import { level1LinesFor } from './recipeLines.js'
import { assemblePm } from './recipeLevel.js'
import { datedPm } from './datedPm.js'
import { CATERING_BRANCHES } from '../powerbi/consumption.js'

const TTL = 6 * 3600
const DAY = 86_400_000
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10)
const addDays = (d, n) => isoOf(Date.parse(`${d}T00:00:00Z`) + n * DAY)
const brandOf = (code) => config.brands.find((b) => b.code === String(code ?? '').trim().toUpperCase()) ?? null
const CATERING = new Set(CATERING_BRANCHES.map((b) => String(b).toUpperCase()))

/**
 * Forecast units as till-shaped rows: [{ day, plu, branch, q }].
 *
 * The forecast keys its outlets in Foodics' own codes (`toFoodics`); MC's
 * outlet map and PM theoretical's sales use the till side's aliases
 * (`BRANCH_ALIASES`, e.g. BBT YRD -> VIB), so they are put back here - the
 * captured-recipe days look a product up by outlet.
 */
export function forecastRows(keyed, brandCode, { includeCatering = false } = {}) {
  const alias = BRANCH_ALIASES.get(String(brandCode).toUpperCase()) ?? new Map()
  const rows = []
  for (const [k, q] of keyed ?? []) {
    if (!(q > 0)) continue
    const [loc, plu, day] = k.split('|')
    const branch = alias.get(loc) ?? loc
    if (!plu || !day || (!includeCatering && CATERING.has(branch))) continue
    // `loc` - the forecast's own outlet code - is what the page's LocationID matches.
    rows.push({ day, plu: canonPlu(plu), branch, q, loc })
  }
  return rows
}

/**
 * Pure: forecast rows split by whether their day is costed from captured MC
 * recipes, the rest summed per PLU for the recipe file.
 */
export function splitByProven(rows, provenDays) {
  const byPlu = new Map()
  for (const r of rows) {
    if (provenDays.has(r.day)) continue
    byPlu.set(r.plu, (byPlu.get(r.plu) ?? 0) + r.q)
  }
  return byPlu
}

/**
 * BY BRANCH - 2 Dec 2026, on request. The forecast is built branch by branch
 * already; this keeps each branch's share instead of only the sum. Same rows,
 * same recipes: the recipe-file days costed per branch, the captured-MC days
 * from `datedPm`'s own per-branch costing. The branches add up to the brand
 * figure (both are linear in the units).
 *
 *   Map(branch -> { loc, forecast: Map(article -> qty) })
 *
 * `branch` is the till/MC outlet code (MC consumption's space), `loc` the
 * forecast's own code (the page's LocationID).
 */
export function assembleByBranch(rows, provenDays, lines, datedByBranch) {
  const perBranch = new Map()
  const locOf = new Map()
  for (const r of rows) {
    if (!locOf.has(r.branch)) locOf.set(r.branch, r.loc ?? r.branch)
    if (provenDays.has(r.day)) continue
    const byPlu = perBranch.get(r.branch) ?? new Map()
    byPlu.set(r.plu, (byPlu.get(r.plu) ?? 0) + r.q)
    perBranch.set(r.branch, byPlu)
  }
  const out = new Map()
  for (const [branch, byPlu] of perBranch) {
    const m = assemblePm(byPlu, lines)
    out.set(branch, { loc: locOf.get(branch), forecast: new Map(m) })
  }
  for (const [branch, m] of datedByBranch ?? []) {
    const held = out.get(branch) ?? { loc: locOf.get(branch) ?? branch, forecast: new Map() }
    for (const [a, q] of m) held.forecast.set(a, (held.forecast.get(a) ?? 0) + q)
    out.set(branch, held)
  }
  for (const [branch, h] of out) {
    for (const [a, v] of h.forecast) if (!v) h.forecast.delete(a)
    if (!h.forecast.size) out.delete(branch)
  }
  return out
}

/**
 * The brand's PM forecast per article over [from, to]: Map(article -> qty),
 * with `.meta` { units, unitsCosted, plusWithout, datedDays, missingForecastSalesDays }
 * and `.byBranch` (see `assembleByBranch`).
 * Null when it cannot be built.
 */
/*
 * `includeCatering` - 2 Dec 2026, on request ("if catering is included in
 * consumption, include it in PM theoretical and PM Forecast (store) as well").
 * Stock Article asks for it; the production pages keep catering out. Only
 * where Power BI holds catering's FORECAST sales (PAT and BUR, measured 2 Dec
 * 2026): elsewhere catering has none, and actual sales never stand in.
 */
// `allLevels` (2 Dec 2026, Stock Article): every recipe level, through PA articles
// into their ingredients - recipe-file days from every line, captured-MC days with
// each PA carried down through MC's production recipe. Off: stop at PA.
export function pmForecastByArticle(brandCode, { from, to, includeCatering = false, allLevels = false } = {}) {
  const brand = brandOf(brandCode)
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!brand || !/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t) || t < f) return Promise.resolve(null)
  return cached(
    // "-br": answers cached before `.byBranch` was carried must not be served.
    `pmfcst-pmt-br${includeCatering ? '-cat' : ''}${allLevels ? '-all' : ''}:${brand.code}:${f}:${t}`,
    async () => {
      const today = isoOf(Date.now())
      // What was known up to yesterday: the mix and AOV come from history
      // strictly before each day (see `forecastMenuQtyKeyed`).
      const histTo = t < today ? t : today
      const histFrom = addDays(f < today ? f : today, -45)
      const daily = await snowflakeSalesDaily(brand.code, histFrom, histTo)
      const keyed = await forecastMenuQtyKeyed(brand.code, {
        from: f,
        to: t,
        daily,
        salesLevel: 'forecast',
        byLocation: true,
        byDate: true,
        includeCatering,
      })
      if (!keyed?.size) return null
      const rows = forecastRows(keyed, brand.code, { includeCatering })

      // Days MC's recipe state is proven for: costed with that recipe, as PM theoretical does.
      const dated = await datedPm(brand, f, t, {
        salesFor: async (a, b) => rows.filter((r) => r.day >= a && r.day <= b),
        withBranch: true,
        includeCatering,
        allLevels,
      }).catch((err) => {
        console.warn(`  [pm-fcst] ${brand.code} dated days: ${String(err.message).slice(0, 100)} - recipe file used`)
        return null
      })
      const proven = new Set(dated?.map ? dated.days.map((d) => d.day) : [])

      const byPlu = splitByProven(rows, proven)
      const lines = byPlu.size ? await level1LinesFor(brand, new Set(byPlu.keys()), { allLevels }) : []
      const out = assemblePm(byPlu, lines)
      if (dated?.map) for (const [a, q] of dated.map) out.set(a, (out.get(a) ?? 0) + q)
      for (const [a, v] of out) if (!v) out.delete(a)
      if (!out.size) return null
      out.byBranch = assembleByBranch(rows, proven, lines, dated?.map?.byBranch)
      /*
       * The forecast UNITS per branch per PLU behind it - 3 Dec 2026, for the
       * Store Supply & Forecast page's Product Forecast tab, so that page reads
       * the same units this forecast is built from rather than building them a
       * second way. Additive: nothing that read this result before reads it.
       */
      out.unitsByBranch = new Map()
      for (const r of rows) {
        const h = out.unitsByBranch.get(r.branch) ?? { loc: r.loc ?? r.branch, units: new Map() }
        h.units.set(r.plu, (h.units.get(r.plu) ?? 0) + r.q)
        out.unitsByBranch.set(r.branch, h)
      }

      out.meta = {
        units: rows.reduce((s, r) => s + r.q, 0),
        unitsCosted: (out.stats?.unitsCosted ?? 0) + (dated?.map?.stats?.costed ?? 0),
        plusWithout: out.stats?.plusWithout ?? 0,
        datedDays: proven.size,
        missingForecastSalesDays: keyed.meta?.missingForecastSalesDays ?? 0,
      }
      console.log(
        `  [pm-fcst] ${brand.code} ${f}..${t}: ${out.size} articles; ${Math.round(out.meta.unitsCosted)} of ` +
          `${Math.round(out.meta.units)} forecast units on a recipe; ${proven.size} days on captured MC recipes`
      )
      return out
    },
    { seconds: TTL }
  ).catch((err) => {
    console.warn(`  [pm-fcst] ${brand.code} ${f}..${t}: ${String(err.message).slice(0, 120)}`)
    return null
  })
}
