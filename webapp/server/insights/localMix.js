/**
 * PRODUCT MIX FOR BBT AND YELO, BUILT LOCALLY - 2 Dec 2026, on request.
 *
 *   "As you have done for PM theoretical, where you have taken BBT/YP products
 *    directly from Snowflake ... is there any way to bring them and forecast
 *    accordingly, since we have built a local copy of the Power BI model"
 *
 * The copy (`cube_component_daily`) holds Power BI's Product Mix:
 *
 *   Component qty = SUM over RECIPE TABLE lines of QTY BU x the units of the
 *                   product whose Clean_ItemID equals the line's Product PLU
 *
 * at every recipe level. For BBT and Yelo the model's product table is short -
 * measured October 2026: BBT 445 of the 1,341 PLUs its tills sold (67.8% of the
 * units, the combo and product lines missing); Yelo all its units but on codes
 * that reach a recipe for only 52.6% of them against the tills' 65.4%. So for
 * these two brands the copy's rows are built here instead, with the SAME join
 * and the SAME recipe table, and only the units swapped:
 *
 *   Actual qty    till units per PLU and day from Snowflake - the sales PM
 *                 theoretical uses - catering KEPT, as Power BI keeps it (MC
 *                 consumption keeps catering too)
 *   Forecast qty  Power BI's own forecast method run over every till PLU
 *                 (`powerbiMethod.js`), each day sized from Power BI's FORECAST
 *                 SALES ('FORECAST (2)') - NEVER from actual sales - catering kept
 *
 * Validated 2 Dec 2026, October: this join applied to Power BI's own units
 * reproduces Power BI's rows to the unit (BBT 602,766, Yelo 1,336,572); with
 * the till units, BBT's RAW forecast against MC consumption goes 24.9% ->
 * 73.8% and PA 22.1% -> 89.4%; Yelo's RAW 48.5% -> 79.7%, PA 54.0% -> 85.6%.
 *
 * Same row shape as the Power BI extract, so nothing downstream changes.
 */
import crypto from 'node:crypto'
import { cached } from '../cache.js'
import { executeQuery } from '../powerbi/client.js'
import { forecastMenuQtyKeyed, toFoodics } from './powerbiMethod.js'
import { snowflakeSalesDaily, canonPlu } from '../snowflake/foodicsSales.js'

/** The brands whose Product Mix is built here. `LOCAL_MIX=0` turns it off. */
export const LOCAL_MIX_BRANDS = new Set(['BBT', 'YP'])
export const usesLocalMix = (code) =>
  process.env.LOCAL_MIX !== '0' && LOCAL_MIX_BRANDS.has(String(code ?? '').trim().toUpperCase())

const DAY = 86_400_000
const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10)
const addDays = (d, n) => isoOf(Date.parse(`${d}T00:00:00Z`) + n * DAY)
/** Power BI drops rows past 100,000 without an error; an answer near it is not trusted. */
const NEAR_CAP = 95_000
const SLICE = 1000
const giveWay = () => new Promise((resolve) => setImmediate(resolve))

const val = (r, name) => {
  const want = String(name).toLowerCase()
  for (const key of Object.keys(r)) {
    const bare = key.replace(/^.*\[/, '').replace(/\]$/, '').toLowerCase()
    if (bare === want) return r[key]
  }
  return undefined
}

/**
 * Every RECIPE TABLE line for these PLUs, at every level, with the columns the
 * copy groups by: Map(plu -> [{ group, item, article, bu, node, qty }]).
 *
 * Read in slices for the PLUs in play, NEVER the whole table: the table holds
 * every brand's recipes (71,000+ lines) and a whole read comes back cut at
 * Power BI's row cap without an error - which is exactly how the first
 * October comparison lost half of BBT's recipes.
 *
 * Numeric PLUs only, both sides as numbers: the model's own join is
 * VALUE(Product PLU) = VALUE(Clean_ItemID), and a non-numeric PLU never joins.
 */
export function recipeLinesFor(brand, plus) {
  const list = [...new Set([...plus].map(canonPlu).filter((p) => /^\d+$/.test(p)))].sort()
  const print = crypto.createHash('sha1').update(list.join(',')).digest('hex').slice(0, 16)
  return cached(
    `localmix:lines:${brand.code}:${list.length}:${print}`,
    async () => {
      const out = new Map()
      for (let i = 0; i < list.length; i += SLICE) {
        const slice = list.slice(i, i + SLICE)
        const rows = await executeQuery(
          `EVALUATE
SELECTCOLUMNS(
  FILTER(ALL('RECIPE TABLE'),
    NOT ISERROR(VALUE('RECIPE TABLE'[Product PLU]))
      && VALUE('RECIPE TABLE'[Product PLU]) IN {${slice.join(', ')}}),
  "plu", 'RECIPE TABLE'[Product PLU],
  "grp", 'RECIPE TABLE'[Recipe Group],
  "item", 'RECIPE TABLE'[Item],
  "art", 'RECIPE TABLE'[Item No.],
  "bu", 'RECIPE TABLE'[BU],
  "nt", 'RECIPE TABLE'[Node Type],
  "q", 'RECIPE TABLE'[QTY BU]
)`,
          brand.datasetId,
          { bulk: true, workspace: brand.workspaceId || undefined }
        )
        if (rows.length >= NEAR_CAP) throw new Error(`recipe lines ${brand.code}: ${rows.length} rows in one slice - at the row cap`)
        for (const r of rows) {
          const plu = canonPlu(val(r, 'plu'))
          const qty = Number(val(r, 'q')) || 0
          if (!plu || !qty) continue
          const line = {
            group: String(val(r, 'grp') ?? ''),
            item: String(val(r, 'item') ?? ''),
            article: String(val(r, 'art') ?? '').trim(),
            bu: String(val(r, 'bu') ?? ''),
            node: String(val(r, 'nt') ?? ''),
            qty,
          }
          const held = out.get(plu)
          if (held) held.push(line)
          else out.set(plu, [line])
        }
      }
      return out
    },
    { seconds: 3600 }
  )
}

/**
 * Pure: units per "plu|day" for both sides, exploded through the lines into
 * the copy's rows. A row is kept when either side is non-zero.
 */
export async function explodeDaily(actual, forecast, lines) {
  const rows = new Map()
  const add = (units, side) => {
    for (const [k, q] of units) {
      if (!q) continue
      const cut = k.indexOf('|')
      const plu = k.slice(0, cut)
      const day = k.slice(cut + 1)
      for (const l of lines.get(plu) ?? []) {
        const key = `${day}\u0001${l.group}\u0001${l.item}\u0001${l.article}\u0001${l.bu}\u0001${l.node}`
        let r = rows.get(key)
        if (!r) {
          r = {
            Date: day,
            'Recipe Group': l.group,
            Item: l.item,
            'Item No.': l.article,
            BU: l.bu,
            'Node Type': l.node,
            Component_Actual_Qty: 0,
            Component_Forecast_Qty: 0,
          }
          rows.set(key, r)
        }
        r[side] += q * l.qty
      }
    }
  }
  add(actual, 'Component_Actual_Qty')
  await giveWay()
  add(forecast, 'Component_Forecast_Qty')
  return [...rows.values()].filter((r) => r.Component_Actual_Qty !== 0 || r.Component_Forecast_Qty !== 0)
}

/**
 * The copy's component rows for one brand over [window.from, window.to],
 * built locally. Throws on any failure, so the extract keeps the rows it has
 * rather than writing a part-built window.
 */
export async function localComponentRows(brand, window) {
  const f = String(window.from).slice(0, 10)
  const t = String(window.to).slice(0, 10)
  const today = isoOf(Date.now())
  const histTo = t < today ? t : today
  const histFrom = addDays(f < today ? f : today, -45)

  // Till lines: the forecast's history and, inside the window, the actual.
  const daily = await snowflakeSalesDaily(brand.code, histFrom, histTo)
  const actual = new Map()
  let n = 0
  for (const r of daily) {
    if ((++n & 65535) === 0) await giveWay()
    const day = String(r.day).slice(0, 10)
    if (day < f || day > t) continue
    const k = `${canonPlu(r.plu)}|${day}`
    actual.set(k, (actual.get(k) ?? 0) + (Number(r.q) || 0))
  }

  // FORECAST SALES ONLY - never actual sales (2 Dec 2026, on instruction).
  const forecast =
    (await forecastMenuQtyKeyed(brand.code, {
      from: f,
      to: t,
      daily,
      salesLevel: 'forecast',
      byDate: true,
      includeCatering: true,
    })) ?? new Map()
  if (!actual.size && !forecast.size) throw new Error(`no till sales and no forecast for ${f}..${t}`)

  const plus = new Set()
  for (const k of actual.keys()) plus.add(k.slice(0, k.indexOf('|')))
  for (const k of forecast.keys()) plus.add(k.slice(0, k.indexOf('|')))
  const lines = await recipeLinesFor(brand, plus)
  const rows = await explodeDaily(actual, forecast, lines)
  console.log(
    `  [local-mix] ${brand.code} ${f}..${t}: ${rows.length} rows from ${plus.size} PLUs` +
      `${forecast.meta?.missingForecastSalesDays ? `; ${forecast.meta.missingForecastSalesDays} branch-days without forecast sales` : ''}`
  )
  return rows
}

/* ------------------------------------------------- by branch, on demand --- */

/*
 * BY BRANCH - 2 Dec 2026, on request ("make BBT and YP forecast split by
 * branch"). The copy has no branch column, so a branch split or a branch
 * filter used to go live to Power BI - which for these two brands is the very
 * product table this file exists to replace (BBT 17% against consumption,
 * Aug-Oct 2026). Here the same build runs with the branch kept: the same till
 * units, the same forecast engine (forecast sales only), the same recipe
 * lines - one calendar month at a time, each month cached, then filtered.
 *
 * `LocationID` is the forecast's own outlet code (Foodics, `toFoodics`), the
 * code Power BI's LocationID uses, so branch filters and splits match.
 *
 * Product filters (`products` = Power BI product name, `articles` = PLU) act
 * before the recipe explosion and cannot be applied to its result: such a
 * request returns null and the caller keeps the live path.
 */
export const localBranchSupported = (f) => !(f?.products?.length || f?.articles?.length)

const monthPieces = (from, to) => {
  const out = []
  for (let a = from; a <= to; ) {
    const [y, m] = a.split('-').map(Number)
    const end = isoOf(Date.UTC(y, m, 0))
    const b = end < to ? end : to
    out.push([a, b])
    a = addDays(b, 1)
  }
  return out
}

/** One month piece, every branch, unfiltered: rows keyed by branch (and day when asked). */
function branchPiece(brand, f, t, withDate) {
  const today = isoOf(Date.now())
  return cached(
    `localmix:branch:${brand.code}:${f}:${t}:${withDate ? 'd' : 'm'}`,
    async () => {
      const histTo = t < today ? t : today
      const histFrom = addDays(f < today ? f : today, -45)
      const daily = await snowflakeSalesDaily(brand.code, histFrom, histTo)
      const locOf = new Map()
      const actual = new Map() // plu -> Map("loc|day" -> units)
      let n = 0
      for (const r of daily) {
        if ((++n & 65535) === 0) await giveWay()
        const day = String(r.day).slice(0, 10)
        if (day < f || day > t) continue
        let loc = locOf.get(r.branch)
        if (loc === undefined) locOf.set(r.branch, (loc = toFoodics(brand.code, r.branch)))
        const plu = canonPlu(r.plu)
        const m = actual.get(plu) ?? new Map()
        const k = `${loc}|${withDate ? day : ''}`
        m.set(k, (m.get(k) ?? 0) + (Number(r.q) || 0))
        actual.set(plu, m)
      }
      const keyed =
        (await forecastMenuQtyKeyed(brand.code, {
          from: f,
          to: t,
          daily,
          salesLevel: 'forecast',
          byLocation: true,
          byDate: true,
          includeCatering: true,
        })) ?? new Map()
      const forecast = new Map() // plu -> Map("loc|day" -> units)
      for (const [k, q] of keyed) {
        const [loc, plu0, day] = k.split('|')
        const plu = canonPlu(plu0)
        const m = forecast.get(plu) ?? new Map()
        const kk = `${loc}|${withDate ? day : ''}`
        m.set(kk, (m.get(kk) ?? 0) + q)
        forecast.set(plu, m)
      }
      const lines = await recipeLinesFor(brand, new Set([...actual.keys(), ...forecast.keys()]))
      const rows = new Map()
      const add = (units, side) => {
        for (const [plu, byLoc] of units) {
          const ls = lines.get(plu)
          if (!ls) continue
          for (const [lk, q] of byLoc) {
            if (!q) continue
            const [loc, day] = lk.split('|')
            for (const l of ls) {
              const key = `${lk}\u0001${l.group}\u0001${l.item}\u0001${l.article}\u0001${l.bu}\u0001${l.node}`
              let r = rows.get(key)
              if (!r) {
                r = {
                  LocationID: loc,
                  ...(withDate ? { Date: day } : {}),
                  'Recipe Group': l.group,
                  Item: l.item,
                  'Item No.': l.article,
                  BU: l.bu,
                  'Node Type': l.node,
                  Component_Actual_Qty: 0,
                  Component_Forecast_Qty: 0,
                }
                rows.set(key, r)
              }
              r[side] += q * l.qty
            }
          }
        }
      }
      add(actual, 'Component_Actual_Qty')
      await giveWay()
      add(forecast, 'Component_Forecast_Qty')
      const out = [...rows.values()].filter((r) => r.Component_Actual_Qty !== 0 || r.Component_Forecast_Qty !== 0)
      console.log(`  [local-mix-branch] ${brand.code} ${f}..${t}: ${out.length} rows`)
      return out
    },
    { seconds: t < today ? 6 * 3600 : 3600 }
  )
}

/**
 * Component rows for a branch split or a branch filter, built locally.
 * Same shape as the live answer: `LocationID` only when the grain asks for it
 * (a filter alone sums the picked branches), `Date` only when it asks for days.
 */
export async function localComponentRowsByBranch(brand, f, grain = {}) {
  if (!localBranchSupported(f)) return null
  const from = String(f.dateFrom).slice(0, 10)
  const to = String(f.dateTo).slice(0, 10)
  const picked = f.locations?.length ? new Set(f.locations.map((l) => toFoodics(brand.code, l))) : null
  const keep = (vals) => (vals?.length ? new Set(vals.map(String)) : null)
  const items = keep(f.items), groups = keep(f.recipeGroups), nodes = keep(f.nodeTypes)
  const out = new Map()
  for (const [a, b] of monthPieces(from, to)) {
    for (const r of await branchPiece(brand, a, b, Boolean(grain.date))) {
      if (picked && !picked.has(r.LocationID)) continue
      if (items && !items.has(r.Item)) continue
      if (groups && !groups.has(r['Recipe Group'])) continue
      if (nodes && !nodes.has(r['Node Type'])) continue
      const key = [grain.location ? r.LocationID : '', grain.date ? r.Date : '', r['Recipe Group'], r.Item, r['Item No.'], r.BU, r['Node Type']].join('\u0001')
      let h = out.get(key)
      if (!h) {
        h = { ...r, Component_Actual_Qty: 0, Component_Forecast_Qty: 0 }
        if (!grain.location) delete h.LocationID
        if (!grain.date) delete h.Date
        out.set(key, h)
      }
      h.Component_Actual_Qty += r.Component_Actual_Qty
      h.Component_Forecast_Qty += r.Component_Forecast_Qty
    }
  }
  return [...out.values()]
}
