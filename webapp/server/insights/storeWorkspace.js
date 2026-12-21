import { cached } from '../cache.js'
import { executeQuery } from '../powerbi/client.js'
import { canonArticle } from '../powerbi/consumption.js'
import { canonPlu, snowflakeSales, snowflakeProductNames } from '../snowflake/foodicsSales.js'
import { mcPotentialCos } from '../mc/potentialCos.js'
import { mcConsumptionByArticle } from '../mc/consumptionLive.js'
import { pmForecastByArticle } from './pmForecast.js'
import { level1LinesFor, prepNodeLinesFor } from './recipeLines.js'
import { assemblePm } from './recipeLevel.js'
import { articleNodeTypes } from './nodeTypes.js'
import { mcSelect, mcOracleConfigured, chunks, intList } from '../mc/oracle.js'
import { forecastSalesByBranchDay, toFoodics } from './powerbiMethod.js'
import { articleForecast, historyMonthsFor, NR_STATUS } from './nonRecipeRawForecast.js'

/**
 * STORE SUPPLY & FORECAST - 3 Dec 2026, on request. Two tables per store, read
 * from what the app already builds; nothing here forecasts on its own.
 *
 *   products   per store per menu product (PLU): the till-method forecast
 *              (`pmForecastByArticle`'s own per-branch units, sized from
 *              FORECAST (2) forecast sales) against the tills' actual units.
 *   articles   per store per article, in two kinds:
 *     recipe     PA and RAW articles - that forecast through the recipe,
 *                stopped at PA, per branch (`pmForecastByArticle().byBranch`);
 *                Actual qty = the store's actual till units x the same
 *                recipe file (`level1LinesFor` + `assemblePm`).
 *     nonrecipe  articles no recipe names - the Non-Recipe Forecast method
 *                (nonRecipeRawForecast.js, its own pure functions) run on the
 *                STORE's own history: six months of its MC consumption over its
 *                actual sales (KWD), x its forecast sales for the window.
 *   Consumption: MC's closed monthly counts at the store (whole months only).
 *
 * A store is brand + branch (codes repeat across brands); its DESTINATION COST
 * CENTER is MC's own name for it. Which stores: the page's brand and location
 * filters, already narrowed to the account's grants by `guardMany`.
 * Actual, consumption and accuracy are only worked out for a window that has
 * finished - a future one has none of them.
 */

const todayIso = () => new Date().toISOString().slice(0, 10)
export const isPastWindow = (to) => String(to ?? '').slice(0, 10) < todayIso()

/** MC's own name for every store: Map('BRAND|BRANCH' -> name). */
async function costCentres() {
  const live = await mcPotentialCos().catch(() => null)
  return live?.branchNames ?? new Map()
}

/** Article names from MC's ARTIKEL, by number. */
async function namesFor(articles) {
  const want = intList(articles.map((a) => canonArticle(a)).filter(Boolean))
  if (!want.length || !mcOracleConfigured()) return new Map()
  const out = new Map()
  for (const part of chunks(want, 900)) {
    const rows = await mcSelect(`SELECT ART_NUMMER, ART_NAME FROM ARTIKEL WHERE ART_NUMMER IN (${part.join(',')})`).catch(() => [])
    for (const r of rows) {
      const a = canonArticle(r.ART_NUMMER)
      if (a) out.set(a, String(r.ART_NAME ?? '').trim())
    }
  }
  return out
}

/** Is this store inside the request's (already scoped) location filter? */
const inLocations = (f, branch, loc) => {
  const want = f?.locations
  if (!Array.isArray(want) || !want.length) return true
  const set = new Set(want.map((x) => String(x).toUpperCase()))
  return set.has(String(branch).toUpperCase()) || (loc && set.has(String(loc).toUpperCase()))
}

const isCatering = (name, branch) => /catering/i.test(name ?? '') || String(branch).toUpperCase() === 'CAT'

/** Product names by PLU from the recipe master. */
function productNames(brand) {
  return cached(
    `store-ws:plu-names:${brand.code}`,
    async () => {
      const rows = await executeQuery(
        `EVALUATE SUMMARIZECOLUMNS('RECIPE TABLE'[Product PLU], 'RECIPE TABLE'[Product Name])`,
        brand.datasetId,
        { bulk: true, workspace: brand.workspaceId || undefined }
      ).catch(() => [])
      const out = new Map()
      for (const r of rows) {
        const vals = Object.entries(r)
        const plu = canonPlu(vals.find(([k]) => /Product PLU/i.test(k))?.[1])
        const name = String(vals.find(([k]) => /Product Name/i.test(k))?.[1] ?? '').trim()
        if (plu && name && !out.has(plu)) out.set(plu, name)
      }
      return out
    },
    { seconds: 6 * 3600 }
  )
}

/** Actual till units per branch per PLU for the window. */
async function actualUnits(brand, from, to) {
  const s = await snowflakeSales(brand.code, from, to).catch(() => null)
  const out = new Map()
  for (const l of s?.lines ?? []) {
    if (!(l.q > 0)) continue
    const m = out.get(l.branch) ?? new Map()
    m.set(canonPlu(l.plu), (m.get(canonPlu(l.plu)) ?? 0) + l.q)
    out.set(l.branch, m)
  }
  return out
}

/** The stores of one brand part: [{ branch, loc, costCenter }]. */
function storesOf(brand, f, fc, names) {
  const out = []
  const seen = new Set()
  for (const src of [fc?.unitsByBranch, fc?.byBranch]) {
    for (const [branch, h] of src ?? []) {
      if (seen.has(branch)) continue
      seen.add(branch)
      const costCenter = names.get(`${brand.code}|${branch}`) ?? `${brand.code}-${branch}`
      if (isCatering(costCenter, branch) || !inLocations(f, branch, h.loc)) continue
      out.push({ branch, loc: h.loc ?? branch, costCenter })
    }
  }
  return out
}

/** Products table rows for the request's brand parts. Brands are built in parallel. */
export async function storeProducts(parts) {
  const names = await costCentres()
  const perBrand = await Promise.all(
    parts.map(async ({ brand, f }) => {
      const from = String(f.dateFrom ?? '').slice(0, 10)
      const to = String(f.dateTo ?? '').slice(0, 10)
      const past = isPastWindow(to)
      const [fc, plus, tillNames, actual] = await Promise.all([
        pmForecastByArticle(brand.code, { from, to }),
        productNames(brand),
        snowflakeProductNames(brand.code).catch(() => new Map()),
        past ? actualUnits(brand, from, to) : Promise.resolve(null),
      ])
      const rows = []
      for (const s of storesOf(brand, f, fc, names)) {
        const fcUnits = fc?.unitsByBranch?.get(s.branch)?.units ?? new Map()
        const act = actual?.get(s.branch) ?? new Map()
        for (const plu of new Set([...fcUnits.keys(), ...act.keys()])) {
          const F = fcUnits.get(plu) ?? 0
          const A = past ? act.get(plu) ?? 0 : null
          if (!(F > 0) && !(A > 0)) continue
          rows.push({ brand: brand.code, branch: s.branch, costCenter: s.costCenter, plu, name: plus.get(plu) || tillNames.get(plu) || '', forecast: F, actual: A })
        }
      }
      return rows
    })
  )
  return { rows: perBrand.flat(), past: parts.every((p) => isPastWindow(p.f.dateTo)) }
}

/** Actual sales (KWD) per store per month, from 'FORECAST (2)' - the cube's own column. */
function salesByBranchMonth(brand, months) {
  const from = `${months[0]}-01`
  const [y, m] = months.at(-1).split('-').map(Number)
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  return cached(
    `store-ws:sales-month:${brand.code}:${from}:${to}`,
    async () => {
      const d = (s) => `DATE(${Number(s.slice(0, 4))},${Number(s.slice(5, 7))},${Number(s.slice(8, 10))})`
      const rows = await executeQuery(
        `EVALUATE SUMMARIZECOLUMNS('FORECAST (2)'[BRANCH], 'FORECAST (2)'[DATE],
  FILTER(ALL('FORECAST (2)'[BRAND]), 'FORECAST (2)'[BRAND] = "${brand.chain ?? brand.code}"),
  FILTER(ALL('FORECAST (2)'[DATE]), 'FORECAST (2)'[DATE] >= ${d(from)} && 'FORECAST (2)'[DATE] <= ${d(to)}),
  "a", SUM('FORECAST (2)'[Actual Sales]))`,
        brand.datasetId,
        { bulk: true, workspace: brand.workspaceId || undefined }
      )
      const out = new Map() // loc -> Map(month -> KWD)
      for (const r of rows) {
        const vals = Object.entries(r)
        const loc = toFoodics(brand.code, vals.find(([k]) => /BRANCH/i.test(k))?.[1])
        const day = String(vals.find(([k]) => /DATE/i.test(k))?.[1] ?? '').slice(0, 10)
        const a = Number(vals.find(([k]) => /\[a\]$|^a$/i.test(k))?.[1])
        if (!loc || !day || !Number.isFinite(a)) continue
        const mm = out.get(loc) ?? new Map()
        mm.set(day.slice(0, 7), (mm.get(day.slice(0, 7)) ?? 0) + a)
        out.set(loc, mm)
      }
      return out
    },
    { seconds: 6 * 3600 }
  )
}

/** Forecast sales (KWD) per store for the window: loc -> total. */
async function forecastSalesByLoc(brand, from, to) {
  const byDay = await forecastSalesByBranchDay(brand, from, to).catch(() => null)
  const out = new Map()
  for (const [k, v] of byDay ?? []) {
    const loc = k.slice(0, k.indexOf('|'))
    out.set(loc, (out.get(loc) ?? 0) + (Number(v) || 0))
  }
  return out
}

const lastDay = (m) => {
  const [y, mo] = m.split('-').map(Number)
  return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10)
}

/**
 * MC's per-branch consumption, indexed ONCE: Map('BRAND|BRANCH' -> Map(article -> qty)).
 * One pass over the read instead of one per store.
 */
function indexByStore(held) {
  const out = new Map()
  for (const [k, v] of held?.byBranch ?? []) {
    if (v?.consumption === null || v?.consumption === undefined) continue
    const bits = k.split('|')
    const branch = bits.pop()
    const brand = bits.pop()
    const a = canonArticle(bits.join('|'))
    if (!a) continue
    const key = `${brand}|${branch}`
    const m = out.get(key) ?? new Map()
    m.set(a, Number(v.consumption))
    out.set(key, m)
  }
  return out
}

/**
 * Articles table rows (kind 'recipe' | 'nonrecipe') for the request's brand parts.
 *
 * SPEED - 3 Dec 2026, on request. MC is read once per month for ALL the
 * request's brands (it was once per brand per month), indexed by store in one
 * pass, and the brands are then built in parallel.
 */
export async function storeArticles(parts, kind) {
  if (!parts.length) return { rows: [], past: false }
  const codes = parts.map((p) => p.brand.code)
  const from = String(parts[0].f.dateFrom ?? '').slice(0, 10)
  const to = String(parts[0].f.dateTo ?? '').slice(0, 10)
  const past = isPastWindow(to)
  const months = kind === 'nonrecipe' ? historyMonthsFor({ dateFrom: from, dateTo: to }) : []
  const [names, types, windowCons, monthly] = await Promise.all([
    costCentres(),
    articleNodeTypes().catch(() => new Map()),
    past ? mcConsumptionByArticle({ from, to, brands: codes }).catch(() => null) : Promise.resolve(null),
    Promise.all(months.map((m) => mcConsumptionByArticle({ from: `${m}-01`, to: lastDay(m), brands: codes }).catch(() => null))),
  ])
  const consNow = indexByStore(windowCons)
  const monthIdx = monthly.map((held) => (held && !held.uncountedMonths?.length ? indexByStore(held) : null))
  const closed = new Set(months.filter((m, i) => monthIdx[i]))

  const perBrand = await Promise.all(
    parts.map(async ({ brand, f }) => {
      const rows = []
      const fc = await pmForecastByArticle(brand.code, { from, to })
      const stores = storesOf(brand, f, fc, names)
      const consOf = (a, branch) => {
        const v = consNow.get(`${brand.code}|${branch}`)?.get(a)
        return v === undefined ? null : v
      }

      if (kind === 'recipe') {
        // Actual qty: the store's actual till units through the same recipe file.
        const actual = past ? await actualUnits(brand, from, to) : null
        const plus = new Set()
        for (const m of actual?.values() ?? []) for (const p of m.keys()) plus.add(p)
        const lines = past && plus.size ? await level1LinesFor(brand, plus) : []
        // Collect all PLUs (forecast + actual) for the PREP query.
        const prepPlus = new Set([...plus])
        if (fc?.unitsByBranch) for (const [, h] of fc.unitsByBranch) for (const plu of h.units.keys()) prepPlus.add(plu)
        const prepLines = prepPlus.size ? await prepNodeLinesFor(brand, prepPlus) : []
        const prepByPlu = new Map()
        for (const l of prepLines) {
          const k = canonPlu(l.plu)
          const list = prepByPlu.get(k) ?? []
          list.push(l)
          prepByPlu.set(k, list)
        }

        for (const s of stores) {
          const F = fc?.byBranch?.get(s.branch)?.forecast ?? new Map()
          const A = past && actual?.get(s.branch) ? assemblePm(actual.get(s.branch), lines) : new Map()
          const arts = new Set([...F.keys(), ...A.keys()].map(canonArticle).filter(Boolean))
          for (const a of arts) {
            const t = String(types.get(a) ?? '').toUpperCase()
            const f0 = F.get(a) ?? 0
            const a0 = past ? A.get(a) ?? 0 : null
            if (!(f0 > 0) && !(a0 > 0)) continue
            rows.push({ brand: brand.code, branch: s.branch, costCenter: s.costCenter, itemType: t || 'RAW', item: a, forecast: f0, actual: a0, consumption: past ? consOf(a, s.branch) : null })
          }

          // PREP articles: intermediate production steps with no article number.
          if (prepByPlu.size) {
            const prepFc = new Map()
            const prepAc = new Map()
            const bu = fc?.unitsByBranch?.get(s.branch)
            if (bu) {
              for (const [plu, q] of bu.units) {
                const plines = prepByPlu.get(canonPlu(plu))
                if (!plines) continue
                for (const l of plines) prepFc.set(l.item, (prepFc.get(l.item) ?? 0) + l.qty * q)
              }
            }
            if (past && actual?.get(s.branch)) {
              for (const [plu, q] of actual.get(s.branch)) {
                const plines = prepByPlu.get(canonPlu(plu))
                if (!plines) continue
                for (const l of plines) prepAc.set(l.item, (prepAc.get(l.item) ?? 0) + l.qty * q)
              }
            }
            const prepNames = new Set([...prepFc.keys(), ...prepAc.keys()])
            for (const name of prepNames) {
              const f0 = prepFc.get(name) ?? 0
              const a0 = past ? prepAc.get(name) ?? 0 : null
              if (!(f0 > 0) && !(a0 > 0)) continue
              rows.push({ brand: brand.code, branch: s.branch, costCenter: s.costCenter, itemType: 'PREP', item: '', name, forecast: f0, actual: a0, consumption: null })
            }
          }
        }
        return rows
      }

      // Non-recipe: the Non-Recipe Forecast method on each store's own history.
      const [salesHist, fSales] = await Promise.all([salesByBranchMonth(brand, months).catch(() => new Map()), forecastSalesByLoc(brand, from, to)])
      for (const s of stores) {
        const key = `${brand.code}|${s.branch}`
        // article -> Map(month -> consumption), articles no recipe names
        const hist = new Map()
        monthIdx.forEach((idx, i) => {
          for (const [a, q] of idx?.get(key) ?? []) {
            if (types.has(a)) continue
            const m = hist.get(a) ?? new Map()
            m.set(months[i], q)
            hist.set(a, m)
          }
        })
        const sales = new Map([[s.branch, salesHist.get(s.loc) ?? salesHist.get(s.branch) ?? new Map()]])
        const fs = new Map([[s.branch, fSales.has(s.loc) ? fSales.get(s.loc) : fSales.get(s.branch) ?? null]])
        for (const [a, m] of hist) {
          const r = articleForecast({ months, consumption: new Map([[s.branch, m]]), sales, closed, forecastSales: fs })
          const c = past ? consOf(a, s.branch) : null
          if (r.status !== NR_STATUS.OK && !(c > 0)) continue
          rows.push({
            brand: brand.code,
            branch: s.branch,
            costCenter: s.costCenter,
            itemType: 'RAW',
            item: a,
            forecast: r.status === NR_STATUS.OK ? r.qty : null,
            forecastStatus: r.status === NR_STATUS.OK ? null : r.status,
            actual: null,
            consumption: c,
          })
        }
      }
      return rows
    })
  )
  const rows = perBrand.flat()
  // Article names, once.
  const nm = await namesFor([...new Set(rows.map((r) => r.item))]).catch(() => new Map())
  for (const r of rows) if (!r.name) r.name = nm.get(r.item) ?? ''
  // A prepared article is made to a recipe even where the recipe file does not
  // name its number; it is never a non-recipe item.
  const out = kind === 'nonrecipe' ? rows.filter((r) => !/\(PA\)\s*$/i.test(r.name)) : rows
  return { rows: out, past }
}
