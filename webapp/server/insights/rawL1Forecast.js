/**
 * PM FORECAST OF WHAT STORES RECEIVE - Stock Article's Shop consumption
 * comparison. 1 Dec 2026, on request: the Product mix forecast of the RAW
 * articles at Level 1 (transferred directly to brands) and of the PA articles
 * stores receive, scored against MC's store consumption.
 *
 *   forecast(article) = SUM over PLUs of forecast units(PLU) x store recipe qty(PLU, article)
 *
 * with the forecast units sized from Power BI's FORECAST sales (2 Dec 2026 -
 * see `storeBase`). A usage adjustment is reported beside it, never folded in
 * - see `usageFactors`.
 *
 * Neither level is exploded further: a store books the RAW Level-1 article and
 * the PA article it receives, never the PA's own ingredients (those are the
 * kitchen's), which is exactly MC's store explosion.
 *
 * Two corrections over the Product mix column beside it, each measured on
 * Aug-Oct 2026 against MC consumption (RAW, Level 1, 1 - SUM|F - A| / SUM A
 * over article x brand x month records; store-level in brackets):
 *
 *   recipe file x Power BI forecast table (before)      52.7%  (39.6%)
 *   + every till PLU                                    54.1%  (41.4%)
 *   + MC store recipe, same 697 articles                75.3%  (60.1%)
 *   + articles MC's recipes add (851, the final scope)  73.2%  (57.2%)
 *
 * MC's own theoretical scored the same way reaches 67.5% (53.5%): what is left
 * is consumption no recipe explains - substitutes (SS's grilled-roll sheet,
 * 131k forecast vs -300 used), items used beyond any recipe (stickers, forks,
 * napkins), and stock-count noise - not the forecast.
 *
 *   1. UNITS OVER EVERY TILL PLU. Power BI's forecast table carries only the
 *      PLUs its model knows - for BBT 0.83M of the 1.16M units MC sold in
 *      October, the combo and option lines missing. `forecastMenuQty` is the
 *      same Power BI method (incidence rate x forecast orders) run over every
 *      PLU the tills recorded in Snowflake.
 *   2. THE STORE RECIPE MC BOOKS. Level 1 is what goes directly to stores, and
 *      that is exactly MC's store explosion: PRODUKT -> REC_EXPLOSION with
 *      REX_MIS = 1, the lines MC posts against an outlet's stock for each sale.
 *      The recipe file misses lines MC holds (Combo Box BBT: file 1,353 vs
 *      MC 510,983 theoretical vs 507,114 consumed over Aug-Oct). The PLU's MC
 *      product is the one MC's own tills sold it as (HIS_BONIER), and only RAW
 *      articles are kept - prepared (PA) articles are not RAW.
 *      A PLU MC has no product for keeps the recipe file's Level 1 RAW lines.
 *
 *   3. A USAGE ADJUSTMENT, reported separately since 2 Dec 2026 (it was a
 *      multiplier from the last counted month only - `applyUsageFactor`, kept
 *      for reference) - see `usageFactors`.
 *
 * Every day - past, current and future - is sized from FORECAST sales, never
 * actual sales (2 Dec 2026, on request: until then a past day took its own
 * actual sales total, so a finished month's volume was known, not forecast,
 * and a future day was skipped).
 *
 * Brand level only, like the consumption it is scored against. Returns null
 * (never an empty map) when it cannot be built, so the page shows a dash.
 */
import { config } from '../config.js'
import { cached } from '../cache.js'
import { executeQuery } from '../powerbi/client.js'
import { mcSelect, chunks, intList, mcOracleConfigured } from '../mc/oracle.js'
import { kstMap, kstKey } from './theoreticalDrivers.js'
import { forecastMenuQty } from './powerbiMethod.js'
import { snowflakeSalesDaily, canonPlu } from '../snowflake/foodicsSales.js'
import { canonArticle } from '../powerbi/consumption.js'
import { placerFor, countsTowardPm } from './paScope.js'
import { mcConsumptionByArticle } from '../mc/consumptionLive.js'
import { pmForecastByArticle } from './pmForecast.js'

const TTL = 6 * 3600
const DAY = 86_400_000
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const addDays = (d, n) => iso(Date.parse(`${d}T00:00:00Z`) + n * DAY)
const brandOf = (code) => config.brands.find((b) => b.code === String(code ?? '').trim().toUpperCase()) ?? null

const val = (r, name) => {
  const want = String(name).toLowerCase()
  for (const key of Object.keys(r)) {
    const bare = key.replace(/^.*\[/, '').replace(/\]$/, '').toLowerCase()
    if (bare === want) return r[key]
  }
  return undefined
}

/**
 * The recipe file's lines for these PLUs: Level 1 RAW lines (the fallback),
 * and every article's node type (to keep MC's lines to RAW articles).
 */
function recipeFile(brand, plus) {
  const numeric = [...new Set(plus.map(Number).filter(Number.isFinite))].sort((a, b) => a - b)
  return cached(
    `rawl1:file:${brand.datasetId}:${brand.code}:${numeric.length}:${numeric.slice(0, 5).join(',')}:${numeric.slice(-5).join(',')}`,
    async () => {
      const level1 = new Map() // plu -> [[article, qty]]   Level 1 RAW lines
      const pa = new Map() // plu -> [[article, qty]]       PA lines a store receives (stop-at-PA)
      const types = new Map() // article -> Set(node types)
      const place = await placerFor(brand)
      for (let i = 0; i < numeric.length; i += 400) {
        const part = numeric.slice(i, i + 400)
        const rows = await executeQuery(
          `EVALUATE
SUMMARIZECOLUMNS(
  'RECIPE TABLE'[Product PLU], 'RECIPE TABLE'[Item No.], 'RECIPE TABLE'[Level], 'RECIPE TABLE'[Node Type], 'RECIPE TABLE'[Recipe Path],
  FILTER(ALL('RECIPE TABLE'[Product PLU]), NOT ISERROR(VALUE('RECIPE TABLE'[Product PLU])) && VALUE('RECIPE TABLE'[Product PLU]) IN {${part.join(',')}}),
  "q", SUM('RECIPE TABLE'[QTY BU])
)`,
          brand.datasetId,
          { bulk: true, workspace: brand.workspaceId || undefined }
        )
        if (rows.length >= 95_000) throw new Error(`${brand.code} recipe lines at Power BI's row limit`)
        for (const r of rows) {
          const article = canonArticle(val(r, 'Item No.'))
          if (!article) continue
          const type = String(val(r, 'Node Type') ?? '').trim().toUpperCase()
          if (!types.has(article)) types.set(article, new Set())
          types.get(article).add(type)
          const plu = canonPlu(val(r, 'Product PLU'))
          const line = [article, Number(val(r, 'q')) || 0]
          if (Number(val(r, 'Level')) === 1 && type === 'RAW') level1.set(plu, [...(level1.get(plu) ?? []), line])
          else if (type === 'PA' && countsTowardPm(place(val(r, 'Recipe Path')))) pa.set(plu, [...(pa.get(plu) ?? []), line])
        }
      }
      return { level1, pa, types }
    },
    { seconds: TTL }
  )
}

/**
 * MC's store recipe per PLU for one brand: plu -> [[article, qty, name]].
 *
 * The PLU's product is the one MC's tills sold it as most over the 60 days
 * before `until` - one HIS_BONIER read per brand. Its lines are MC's posted
 * explosion (REX_MIS = 1), or the product's own article when it has no recipe.
 */
/**
 * Which MC product each PLU was sold as, for EVERY brand at once:
 * brand -> plu -> pro -> units, over the 60 days before `until`.
 *
 * One HIS_BONIER read shared by all nine brands - the table has no outlet
 * index, so every read is a full scan, and nine of them at once were what
 * kept the page's first load waiting (1 Dec 2026).
 */
function mcPluProducts(until) {
  return cached(
    `rawl1:mcplu:${until}`,
    async () => {
      const [map, ksts] = await Promise.all([kstMap(), mcSelect('SELECT kst_id, kst_name FROM kostst')])
      const brandOfKst = new Map()
      for (const r of ksts) {
        const placed = map.get(kstKey(r.KST_NAME))
        if (placed?.brand) brandOfKst.set(String(r.KST_ID), placed.brand)
      }
      const out = new Map()
      const pieces = weekPieces(addDays(until, -60), addDays(until, 1))
      const parts = []
      for (let i = 0; i < pieces.length; i += BONIER_AT_ONCE) {
        parts.push(...(await Promise.all(pieces.slice(i, i + BONIER_AT_ONCE).map(([f, t]) => bonierPiece(f, t)))))
      }
      for (const rows of parts) {
        for (const [kst, plu, pro, q] of rows) {
          const brand = brandOfKst.get(kst)
          if (!brand) continue
          if (!out.has(brand)) out.set(brand, new Map())
          const byPlu = out.get(brand)
          const h = byPlu.get(plu) ?? new Map()
          h.set(pro, (h.get(pro) ?? 0) + q)
          byPlu.set(plu, h)
        }
      }
      return out
    },
    { seconds: TTL }
  )
}

/*
 * HIS_BONIER, a week at a time - 2 Dec 2026.
 *
 * The 60-day read above was ONE statement, and timed against MC that morning
 * it took 155 seconds; nine cold weeks read separately took 192. The plan is
 * not the problem - a week MC has just read comes back in about a second - it
 * is MC fetching two months of till lines (about 1.4 million) off its disk,
 * every time the window's end moved by a day, and again on every restart.
 *
 * So the range is cut on FIXED week boundaries, and a week that is over is
 * read once and kept a week (in memory and, through mcSelect, on disk). The
 * next day's 60 days share all but the newest days with today's, and the
 * previous month's window - the usage factor's - shares a month with this
 * one. Only the edges and the days still being posted are read again.
 *
 * Every outlet is kept, not just the ones placed on a brand today, so a piece
 * does not depend on the outlet map and one copy serves every brand.
 */
const BONIER_AT_ONCE = 3
const SETTLED_PIECE_SECONDS = 7 * 24 * 3600
/** Days a till day may still be posted into MC after it happened. */
const POSTING_LAG_DAYS = 3

/**
 * [from, to) cut on fixed 7-day boundaries (counted from 1970-01-01, a
 * Thursday - any fixed origin will do), with the partial weeks at either end
 * as pieces of their own: [[from, to), ...], each `to` exclusive.
 */
export function weekPieces(from, to) {
  const day = (d) => Math.round(Date.parse(`${d}T00:00:00Z`) / DAY)
  const out = []
  let a = day(from)
  const end = day(to)
  while (a < end) {
    const b = Math.min(end, a - (((a % 7) + 7) % 7) + 7)
    out.push([iso(a * DAY), iso(b * DAY)])
    a = b
  }
  return out
}

function bonierPiece(f, t) {
  const settled = t <= addDays(iso(Date.now()), -POSTING_LAG_DAYS)
  return cached(
    `rawl1:bonier:${f}:${t}`,
    async () => {
      const rows = await mcSelect(
        `SELECT b.kst_nr, b.bon_plu, b.pro_nr, SUM(b.bon_menge) AS qty
           FROM his_bonier b
          WHERE b.bon_dat >= TO_DATE(:f, 'YYYY-MM-DD') AND b.bon_dat < TO_DATE(:t, 'YYYY-MM-DD')
            AND NVL(b.bon_errcode, 0) = 0
          GROUP BY b.kst_nr, b.bon_plu, b.pro_nr`,
        { f, t }
      )
      // Tuples, not row objects: nine weeks of these sit in memory together.
      const out = []
      for (const r of rows) {
        const plu = canonPlu(r.BON_PLU)
        const q = Number(r.QTY) || 0
        if (plu && q) out.push([String(r.KST_NR), plu, String(r.PRO_NR), q])
      }
      return out
    },
    { seconds: settled ? SETTLED_PIECE_SECONDS : TTL }
  )
}

/*
 * At most two of these MC reads at once. Nine brands asking together, beside
 * the rest of the app, exhausted MC's connection queue on 1 Dec 2026
 * ("NJS-040: connection request timeout") and one brand came back empty.
 */
let mcRunning = 0
const mcWaiting = []
async function mcGate(fn) {
  if (mcRunning >= 2) await new Promise((resolve) => mcWaiting.push(resolve))
  mcRunning += 1
  try {
    return await fn()
  } finally {
    mcRunning -= 1
    mcWaiting.shift()?.()
  }
}

function mcStoreRecipes(brand, until) {
  return cached(
    `rawl1:mc:${brand.code}:${until}`,
    () => mcGate(async () => {
      const pluPro = (await mcPluProducts(until)).get(brand.code) ?? new Map()
      if (!pluPro.size) return new Map()
      const proOf = new Map([...pluPro].map(([plu, h]) => [plu, [...h].sort((a, b) => b[1] - a[1])[0][0]]))
      const products = new Map()
      for (const part of chunks(intList([...new Set(proOf.values())]))) {
        const rows = await mcSelect(
          `SELECT p.pro_id, p.rez_nr, a.art_nummer, a.art_name, p.pro_menge
             FROM produkt p LEFT JOIN artikel a ON a.art_id = p.art_nr
            WHERE p.pro_id IN (${part.join(',')})`
        )
        for (const r of rows) products.set(String(r.PRO_ID), r)
      }
      const rez = intList([...products.values()].map((p) => p.REZ_NR).filter((x) => x && String(x) !== '0'))
      const explosion = new Map()
      for (const part of chunks(rez)) {
        const rows = await mcSelect(
          `SELECT x.rez_id, a.art_nummer, MAX(a.art_name) AS art_name, SUM(x.rex_pot_qty_bu) AS qty
             FROM rec_explosion x JOIN artikel a ON a.art_id = x.art_id
            WHERE x.rex_mis = 1 AND x.rez_id IN (${part.join(',')})
            GROUP BY x.rez_id, a.art_nummer`
        )
        for (const r of rows) {
          const article = canonArticle(r.ART_NUMMER)
          if (!article) continue
          const list = explosion.get(String(r.REZ_ID)) ?? []
          list.push([article, Number(r.QTY) || 0, String(r.ART_NAME ?? '')])
          explosion.set(String(r.REZ_ID), list)
        }
      }
      const out = new Map()
      for (const [plu, pro] of proOf) {
        const p = products.get(pro)
        if (!p) continue
        if (p.REZ_NR && String(p.REZ_NR) !== '0') out.set(plu, explosion.get(String(p.REZ_NR)) ?? [])
        else if (p.ART_NUMMER) out.set(plu, [[canonArticle(p.ART_NUMMER), Number(p.PRO_MENGE) || 1, String(p.ART_NAME ?? '')]])
      }
      return out
    }),
    { seconds: TTL }
  )
}

/**
 * RAW when the recipe file has it as RAW anywhere; otherwise RAW unless the
 * file has it as PA/PREP or MC names it "(PA)" - packaging the file never
 * mentions is RAW stock.
 */
export function isRawArticle(types, name) {
  if (types?.has('RAW')) return true
  if (types?.has('PA') || types?.has('PREP')) return false
  return !/\(PA\)\s*$/i.test(String(name ?? ''))
}

/** PA (a prepared article a store receives) when the file has it as PA and never RAW, or MC names it "(PA)". */
export function isPaArticle(types, name) {
  if (types?.has('RAW')) return false
  if (types?.has('PA')) return true
  return /\(PA\)\s*$/i.test(String(name ?? ''))
}

/**
 * The assembly, pure: forecast units per PLU x the store recipe, for the RAW
 * and PA articles a store receives.
 *   units   Map(plu -> units)
 *   mc      Map(plu -> [[article, qty, name]])   MC's store recipe
 *   file    { level1, pa: Map(plu -> [[article, qty]]), types: Map(article -> Set) }
 * MC's lines where MC has the PLU; otherwise the file's Level 1 RAW lines and
 * the PA articles a store receives under the stop-at-PA rule.
 */
export function assembleStore(units, mc, file) {
  const out = new Map()
  for (const [plu, q] of units) {
    if (!(q > 0)) continue
    const mcLines = mc.get(plu)
    const lines = mcLines?.length
      ? mcLines.filter(([article, , name]) => {
          const t = file.types.get(article)
          return isRawArticle(t, name) || isPaArticle(t, name)
        })
      : [...(file.level1.get(plu) ?? []), ...(file.pa?.get(plu) ?? [])]
    for (const [article, qty] of lines) {
      if (!article || !qty) continue
      out.set(article, (out.get(article) ?? 0) + q * qty)
    }
  }
  return out
}
/** Kept for the RAW-only callers and tests. */
export const assembleRawL1 = (units, mc, file) => {
  const rawOnly = new Map(
    [...mc].map(([plu, lines]) => [plu, lines.filter(([a, , name]) => isRawArticle(file.types.get(a), name))])
  )
  return assembleStore(units, rawOnly, { ...file, pa: new Map() })
}

/**
 * The per-article USAGE FACTOR - the store's yield, waste and off-recipe use,
 * measured rather than assumed - 1 Dec 2026.
 *
 *   forecast x ( w x consumption / forecast  +  (1 - w) ),   w = forecast / (forecast + SHRINK)
 *
 * both taken from the LAST COUNTED MONTH before the window, so it never sees
 * the month it forecasts. A small article is pulled towards 1.0, because one
 * month of a few hundred units says little. Tested strictly out of sample on
 * Sep (learned on Aug) and Oct (learned on Sep), one setting for both levels:
 *
 *                 Sep            Oct
 *   PA       87.5 -> 90.3%   87.8 -> 90.5%
 *   RAW      73.7 -> 75.1%   74.1 -> 77.4%
 *
 * A ratio learned over six months against MC's THEORETICAL instead made both
 * worse (RAW Oct 74.1 -> 56-73%): recipes drift, so only the latest month,
 * against this same forecast, carries the store's current behaviour.
 */
export const SHRINK = 5000
export function applyUsageFactor(forecast, last) {
  if (!last) return forecast
  const out = new Map()
  for (const [a, f] of forecast) {
    const p = last.forecast.get(a)
    const c = last.consumption.get(a)
    if (!(p > 0) || c === undefined || c === null) {
      out.set(a, f)
      continue
    }
    const w = p / (p + SHRINK)
    out.set(a, f * (w * (Math.max(0, c) / p) + (1 - w)))
  }
  return out
}

/**
 * The base forecast - no usage factor - for one brand and window.
 *
 * FROM FORECAST SALES - 2 Dec 2026, on request. Each day is sized from Power
 * BI's forecast sales ('FORECAST (2)'), not from that day's actual sales,
 * for past, current and future days alike (see `forecastMenuQtyKeyed`,
 * `salesLevel: 'forecast'`). Until then a finished month was rebuilt from its
 * actual volume - only the product mix was forecast - and a future day had
 * no actual sales and was skipped: December held one day of forecast.
 *
 * The till history read is what was known up to yesterday; a window in the
 * future reads it up to yesterday too, since that is all there is.
 */
/*
 * ON THE PM THEORETICAL RULE - 2 Dec 2026, on request ("PM Forecast (store)
 * should follow PM theoretical in Variance Analysis, with forecast sales
 * instead of actual"). The base is now `pmForecastByArticle`: the same
 * forecast units, costed exactly as PM theoretical costs actual sales -
 * captured MC recipes on proven days, the recipe file stopped at PA on the
 * rest. MC's store explosion below (`storeBaseMcRecipe`) is kept for
 * reference and no longer called.
 */
function storeBase(brand, f, t) {
  // Catering included (2 Dec 2026): the consumption it is scored against counts catering.
  // Every recipe level (2 Dec 2026, on request): through PA articles into their ingredients.
  return pmForecastByArticle(brand.code, { from: f, to: t, includeCatering: true, allLevels: true })
}

// eslint-disable-next-line no-unused-vars
function storeBaseMcRecipe(brand, f, t) {
  return cached(
    `rawl1:base:fs:${brand.code}:${f}:${t}`,
    async () => {
      const today = iso(Date.now())
      const histTo = t < today ? t : today
      const histFrom = addDays(f < today ? f : today, -45)
      const daily = await snowflakeSalesDaily(brand.code, histFrom, histTo)
      const units = await forecastMenuQty(brand.code, { from: f, to: t, daily, salesLevel: 'forecast' })
      if (!units?.size) return null
      // MC's recipes as of the window's end, or yesterday for a current or
      // future window - one date per window, so brands share the MC read.
      const until = t < today ? t : iso(Date.now() - DAY)
      const [mc, file] = await Promise.all([mcStoreRecipes(brand, until), recipeFile(brand, [...units.keys()])])
      const out = assembleStore(units, mc, file)
      if (!out.size) return null
      // PLUs forecast with no recipe line at all, MC or file: reported.
      const unmapped = [...units.keys()].filter((p) => !(mc.get(p)?.length) && !file.level1.get(p)?.length && !file.pa?.get(p)?.length)
      out.meta = { ...(units.meta ?? {}), pluWithoutRecipe: unmapped.length, pluWithoutRecipeUnits: unmapped.reduce((s, p) => s + (units.get(p) ?? 0), 0) }
      return out
    },
    { seconds: TTL }
  )
}

/*
 * THE USAGE ADJUSTMENT, KEPT APART - 2 Dec 2026, on request.
 *
 * Until now every article's forecast was multiplied by the last counted
 * month's consumption / forecast, and that product was the column scored
 * against consumption - so the score partly measured last month's count,
 * not the forecast, and one bad count moved it (SS wrapping sheet: September
 * counted -1,245 and cut October's forecast by 89%).
 *
 * Now `PM Forecast (store)` is the recipe-based forecast alone, and this
 * adjustment is reported beside it, never folded in. It is also harder to
 * fool: up to the last three counted months, a month only counting when its
 * consumption is positive and within a third to three times its forecast, at
 * least two such months, the pooled ratio pulled towards 1.0 for small
 * articles (SHRINK) and held within 0.5-2.
 */
export const USAGE_MONTHS = 3
export const USAGE_MIN_MONTHS = 2
export const USAGE_RATIO_RANGE = [1 / 3, 3]
export const USAGE_FACTOR_RANGE = [0.5, 2]

/**
 * Pure: months = [{ forecast: Map, consumption: Map }] -> Map(article -> { factor, months }).
 *
 * `prior` (Map article -> factor), for a BRANCH's factor (2 Dec 2026): a small
 * branch volume is pulled towards the brand's own factor instead of 1.0, so a
 * branch with little evidence reads as its brand, not as "no adjustment".
 */
export function usageFactors(months, { prior = null } = {}) {
  const acc = new Map()
  for (const m of months) {
    for (const [a, p] of m.forecast) {
      const c = m.consumption.get(a)
      if (!(p > 0) || c === undefined || c === null || !(c > 0)) continue
      const r = c / p
      if (r < USAGE_RATIO_RANGE[0] || r > USAGE_RATIO_RANGE[1]) continue
      const h = acc.get(a) ?? { p: 0, c: 0, n: 0 }
      h.p += p
      h.c += c
      h.n += 1
      acc.set(a, h)
    }
  }
  const out = new Map()
  for (const [a, h] of acc) {
    if (h.n < USAGE_MIN_MONTHS) continue
    const mean = h.p / h.n
    const w = mean / (mean + SHRINK)
    const raw = w * (h.c / h.p) + (1 - w) * (prior?.get(a) ?? 1)
    out.set(a, { factor: Math.min(USAGE_FACTOR_RANGE[1], Math.max(USAGE_FACTOR_RANGE[0], raw)), months: h.n })
  }
  return out
}

/** The counted months before `from` (up to USAGE_MONTHS of the last five), each { forecast, consumption, month }. */
async function countedMonths(brand, from) {
  const out = []
  for (let back = 1; back <= 5 && out.length < USAGE_MONTHS; back++) {
    const d = new Date(`${from.slice(0, 7)}-01T00:00:00Z`)
    d.setUTCMonth(d.getUTCMonth() - back)
    const [mf, mt] = monthWindow(iso(d.getTime()))
    // Full depth, like the forecast it is compared with (every level since 2 Dec 2026).
    const held = await mcConsumptionByArticle({ from: mf, to: mt, brands: [brand.code], fullBreakdown: true }).catch(() => null)
    if (!held || held.uncountedMonths?.length || !held.byKey?.size) continue
    const forecast = await storeBase(brand, mf, mt).catch(() => null)
    if (!forecast) continue
    const consumption = new Map()
    for (const [k, v] of held.byKey) {
      const cut = k.lastIndexOf('|')
      if (k.slice(cut + 1) === brand.code && v.consumption !== null) consumption.set(canonArticle(k.slice(0, cut)), v.consumption)
    }
    // The same month per branch (MC's `article|brand|branch`), for the branch factors.
    const byBranch = new Map()
    for (const [k, v] of held.byBranch ?? []) {
      const [article, b, branch] = k.split('|')
      if (b !== brand.code || !branch || v.consumption === null || v.consumption === undefined) continue
      const code = branch.toUpperCase()
      const fc = forecast.byBranch?.get(code)?.forecast
      if (!fc) continue
      const h = byBranch.get(code) ?? { forecast: fc, consumption: new Map() }
      const a = canonArticle(article)
      h.consumption.set(a, (h.consumption.get(a) ?? 0) + v.consumption)
      byBranch.set(code, h)
    }
    out.push({ forecast, consumption, month: mf, byBranch })
  }
  return out
}

/**
 * PM Forecast (store) BY BRANCH - 2 Dec 2026, on request.
 *
 *   Map(branch -> { loc, forecast: Map(article -> qty), usage: Map(article -> { factor, months, adjusted, source }) })
 *
 * A branch's usage factor is its own where it has at least two clean counted
 * months (the brand rule, `usageFactors`), pulled towards the BRAND's factor
 * for small volumes; with fewer months it is the brand's factor (`source`
 * 'brand'); with neither, none. Branch counts are noisier than a brand's
 * total, which is why the brand stands behind every branch.
 */
export function branchForecasts(baseByBranch, months, brandFactors) {
  const out = new Map()
  const prior = new Map([...(brandFactors ?? [])].map(([a, u]) => [a, u.factor]))
  for (const [branch, { loc, forecast }] of baseByBranch ?? []) {
    const own = usageFactors(
      months.map((m) => m.byBranch?.get(branch)).filter(Boolean),
      { prior }
    )
    const usage = new Map()
    for (const [a, v] of forecast) {
      const mine = own.get(a)
      const brandU = brandFactors?.get(a)
      const factor = mine?.factor ?? brandU?.factor ?? null
      usage.set(a, {
        factor,
        months: mine?.months ?? 0,
        adjusted: factor === null ? null : v * factor,
        source: mine ? 'branch' : brandU ? 'brand' : null,
      })
    }
    out.set(branch, { loc, forecast, usage })
  }
  return out
}

/**
 * The brand's store-level PM forecast per article (RAW Level 1 and PA) over
 * [from, to]: Map(article -> forecast), from forecast sales, NO usage factor.
 * Beside it on the Map:
 *   .usage  Map(article -> { factor, months, adjusted })  the separate adjustment
 *   .meta   missing forecast sales, PLUs without a recipe, months used
 */
export function rawL1ForecastByArticle(brandCode, { from, to } = {}) {
  const brand = brandOf(brandCode)
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!brand?.datasetId || !/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return Promise.resolve(null)
  if (!mcOracleConfigured()) return Promise.resolve(null)
  return cached(
    // "pmt": answers built on MC's store recipe must not be served for the PM-theoretical rule.
    `rawl1:pmt-br-cat-all:${brand.code}:${f}:${t}`,
    async () => {
      const base = await storeBase(brand, f, t)
      if (!base) return null
      const months = await countedMonths(brand, f).catch(() => [])
      const factors = usageFactors(months)
      const out = new Map(base)
      out.usage = new Map()
      for (const [a, v] of base) {
        const u = factors.get(a)
        out.usage.set(a, { factor: u?.factor ?? null, months: u?.months ?? 0, adjusted: u ? v * u.factor : null })
      }
      out.byBranch = branchForecasts(base.byBranch, months, factors)
      out.meta = { ...(base.meta ?? {}), usageMonths: months.map((m) => m.month) }
      console.log(
        `  [raw-l1] ${brand.code} ${f}..${t}: ${out.size} articles from forecast sales; ` +
          `${out.meta.missingForecastSalesDays ?? 0} branch-days without forecast sales; usage from ${out.meta.usageMonths.join(',') || 'none'}`
      )
      return out
    },
    { seconds: TTL }
  ).catch((err) => {
    console.warn(`  [raw-l1] ${brand.code}: ${String(err.message).slice(0, 120)}`)
    return null
  })
}

const monthWindow = (d) => {
  const [y, m] = d.split('-').map(Number)
  return [`${d.slice(0, 7)}-01`, iso(Date.UTC(y, m, 0))]
}

/**
 * Build the windows Stock Article opens on - this month and the last two,
 * whole months - for every brand, one brand at a time, so the page finds
 * them ready instead of waiting on a cold build. Run at boot and nightly.
 */
export async function warmRawL1() {
  const today = iso(Date.now())
  const months = [0, 1, 2].map((k) => {
    const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`)
    d.setUTCMonth(d.getUTCMonth() - k)
    return monthWindow(iso(d.getTime()))
  })
  for (const [from, to] of months) {
    for (const b of config.brands.filter((x) => x.datasetId)) {
      await rawL1ForecastByArticle(b.code, { from, to })
    }
  }
  console.log(`  [raw-l1] warmed ${months.map((m) => m[0].slice(0, 7)).join(', ')}`)
}
