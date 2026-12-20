/**
 * The product forecast for the whole of the next year - Power BI's own method,
 * carried past the model's horizon. 1 Dec 2026, on request.
 *
 * WHY THIS EXISTS
 *
 * The Products page answered a 2027 window from `Forecast_Product_Table`, which
 * holds nothing past 2026, so January 2027 came back blank. The Local product
 * forecast (localForecast.js) reproduces the model exactly but deliberately
 * stops where the model's spine stops (TODAY() + 210, late June 2027).
 *
 * THE METHOD - the model's own, carried to the end of next year
 *
 *   qty (item, branch, day) = ROUND(rate[item, branch, weekday] x orders[branch, day], 0)
 *   orders                  = 'FORECAST (2)'[Totalsale] / AOV   (ordersFrom / aovFrom)
 *
 *   1. The rate is the model's FINAL rate, Forecast_Product_Table[Incidence Rate
 *      Final], read for one week and keyed by weekday - so its 3-day rule
 *      (only items sold in the last 3 days are forecast) is the model's own.
 *      Read there rather than from Forecast_Spine because SS's spine does not
 *      reproduce its own forecast (about twice it, measured 1 Dec 2026).
 *   2. It runs to 31 December of NEXT year. A rate depends only on item, branch
 *      and weekday, so Jul-Dec use the same weekday rates; only the daily sales
 *      in 'FORECAST (2)' - which covers the whole year - change.
 *
 * Checked 1 Dec 2026: the same calculation for 2-31 Dec 2026 equals Power BI's
 * own forecast exactly for all nine brands (e.g. BBT 702,604, SS 1,594,963).
 * A wider activity rule (ACTIVE_DAYS) is supported via the spine formula but
 * was tried at 30 and rejected the same day - see ACTIVE_DAYS.
 *
 * Stored like the local forecast - rates and branch-day orders - and the
 * quantity computed on read, so a year costs ~10k x 7 rates and ~12k orders a
 * brand rather than millions of rows. Separate tables: the Local product
 * forecast page keeps reproducing the model exactly.
 *
 * WHERE IT IS STORED - SNOWFLAKE, from 2 Dec 2026.
 *
 * It used to be this server's own Postgres, which made the forecast a build job
 * each machine had to run for itself; a machine that had not run it answered
 * 2027 with a blank page and no error. The store is now shared - see
 * `insights/yearForecastStore.js` for what moved and why. This file still owns
 * the METHOD; it no longer owns a database.
 */
import { config } from '../config.js'
import { executeQuery } from '../powerbi/client.js'
import { cached } from '../cache.js'
import { weekday, aovFrom, ordersFrom } from './localForecast.js'
import {
  claimYearBuild,
  ensureYearTables,
  releaseOwnStaleLocks,
  releaseYearBuild,
  replaceYearForecast,
  yearCoverage,
  yearMetaAll,
  yearStoreConfigured,
  yearStoreMissing,
  yearUnitRows,
  newBuildId,
  stageProductQty,
  stageIngredientQty,
  validateProductQtyBuild,
  validateIngredientQtyBuild,
  publishOutputBuild,
  discardProductQtyBuild,
  discardIngredientQtyBuild,
  cacheOutputBuild,
  loadOutputCache,
} from './yearForecastStore.js'
import { cachedUnitRows, isUnitCacheReady, isUnitCacheBuilding, buildUnitCache } from './yearUnitCache.js'
import { cachedComponentRows, isComponentCacheReady } from './yearComponentCache.js'

const DAY = 86_400_000
const CAP = 100_000 // Power BI's executeQueries row cap; a result this size may be cut short
const toMs = (d) => Date.parse(`${d}T00:00:00Z`)
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const add = (d, n) => iso(toMs(d) + n * DAY)
const lit = (s) => `"${String(s).replace(/"/g, '""')}"`
const daxDate = (d) => `DATE(${d.slice(0, 4)}, ${Number(d.slice(5, 7))}, ${Number(d.slice(8, 10))})`
const val = (r, k) => {
  if (!r) return undefined
  for (const c of [k, `[${k}]`]) if (r[c] !== undefined) return r[c]
  const want = String(k).toLowerCase()
  for (const key of Object.keys(r)) {
    const bare = String(key).match(/\[([^\]]+)\]\s*$/)
    if ((bare ? bare[1] : key).toLowerCase() === want) return r[key]
  }
  return undefined
}

/** Only the ERMG model (MM and TBL) moves week 1 back a full week on a matching weekday. */
const WEEK1_SKIP = new Set(['MM', 'TBL'])
/**
 * How far back a sale still earns a forecast: 3 days, the model's own rule.
 *
 * It was 30 for a day (1 Dec 2026) and was put back the same day, on request:
 * an item that sells a little at many branches got a full rate at every branch
 * that sold it once in a month, and Pan Medium's January came out at 10,953
 * against 4,049 on the model's rule and about 3k actually sold in October. At 3
 * the model's own final rates already cover every active item, so the
 * `spineRate` step below adds nothing; it is kept so the rule stays one number.
 */
export const ACTIVE_DAYS = 3

/**
 * Forecast_Spine[Forecasted_Incidence_Rate], for one item at one branch and one
 * weekday, from that item's Incidence_Table history at the branch.
 *
 *   rows    Map date -> { n: qty, d: orders } for this item at this branch
 *   locDen  Map date -> the branch's orders that day (any item)
 *   anchor  the item's last sale date at the branch
 *
 * Transcribed from the TMDL: a 28-day recency-weighted rate (EXP(-0.08 x age)),
 * blended with same-weekday memory (0.7 x week 1 + 0.3 x week 2) at 0.5 or 0.25
 * by how often it sells, overridden by the last-7-day rate when they differ by
 * more than 20%.
 */
export function spineRate({ rows, locDen, anchor, dow, skipWeek1 = false }) {
  const aw = weekday(anchor)
  const off = (aw - dow + 7) % 7
  const o = skipWeek1 && off === 0 ? 7 : off
  const w1 = add(anchor, -o)
  const w2 = add(anchor, -o - 7)
  const hist = [...rows].filter(([dt]) => dt > add(anchor, -28) && dt < anchor)
  let wn = 0
  let wd = 0
  for (const [dt, r] of hist) {
    const age = (toMs(anchor) - toMs(dt)) / DAY
    wn += r.n * Math.exp(-0.08 * age)
    wd += r.d * Math.exp(-0.08 * age)
  }
  const rolling = wd ? wn / wd : null
  const wr = (dt) => {
    const num = rows.get(dt)?.n
    const den = locDen?.get(dt)
    return num === undefined || !den ? null : num / den
  }
  const r1 = wr(w1)
  const r2 = wr(w2)
  const weekdayRate = r1 !== null && r2 !== null ? r1 * 0.7 + r2 * 0.3 : r1 !== null ? r1 : r2
  const daysSold = hist.filter(([, r]) => r.n > 0).length
  const wW = daysSold / 28 >= 0.5 ? 0.5 : 0.25
  const blended = weekdayRate !== null ? (rolling ?? 0) * (1 - wW) + weekdayRate * wW : rolling
  const last7 = hist.filter(([dt]) => dt > add(anchor, -7))
  const q7 = last7.reduce((s, [, r]) => s + r.n, 0)
  const o7 = last7.reduce((s, [, r]) => s + r.d, 0)
  const last7Rate = last7.length && o7 ? q7 / o7 : null
  const drastic =
    last7Rate !== null && blended !== null && blended !== 0 && Math.abs(last7Rate - blended) / blended > 0.2
  return drastic ? last7Rate : blended
}

/* ------------------------------------------------------------------ build */

const brandOf = (code) => (config.brands ?? []).find((b) => b.code === String(code).toUpperCase() && b.datasetId)

async function query(brand, label, dax) {
  const rows = (await executeQuery(dax, brand.datasetId, { bulk: true, workspace: brand.workspaceId || undefined })) ?? []
  if (rows.length >= CAP) throw new Error(`${brand.code} ${label}: ${rows.length} rows - hit Power BI's row cap, result incomplete`)
  return rows
}
async function firstThatWorks(brand, label, daxes) {
  let last = null
  for (const dax of daxes) {
    try {
      return await query(brand, label, dax)
    } catch (err) {
      if (/row cap/.test(err.message)) throw err
      last = err
    }
  }
  throw new Error(`${brand.code}: no usable ${label} query (${String(last?.message ?? '').slice(0, 140)})`)
}

/**
 * Read one brand's inputs from Power BI and work out its rates and orders.
 * Touches no database - `buildYearForecast` stores what this returns - so it
 * can be checked on its own.
 */
export async function computeYearForecast(brandCode) {
  const brand = brandOf(brandCode)
  if (!brand) throw new Error(`Unknown brand: ${brandCode}`)
  const chain = brand.chain ?? brand.code

  // The model's "today": its spine starts there.
  const t = await query(brand, 'today', `EVALUATE ROW("t", MIN(Forecast_Spine[Date]))`)
  const today = String(val(t[0], 't') ?? '').slice(0, 10) || iso(Date.now())
  const end = `${Number(today.slice(0, 4)) + 1}-12-31`

  /* 1. the model's final rates, one full week, a day at a time (row cap) */
  const model = new Map() // `${plu}|${loc}` -> { product, dow: {} }
  for (let i = 7; i < 14; i++) {
    const day = add(today, i)
    const rows = await firstThatWorks(
      brand,
      'final rates',
      ['ProductName_Fixed_Option', 'ProductName'].map(
        (col) => `EVALUATE
SUMMARIZECOLUMNS('Forecast_Product_Table'[Clean_ItemID], 'Forecast_Product_Table'[LocationID],
  FILTER(ALL('Forecast_Product_Table'[CHAINID]), 'Forecast_Product_Table'[CHAINID] = ${lit(chain)}),
  FILTER(ALL('Forecast_Product_Table'[Date]), 'Forecast_Product_Table'[Date] = ${daxDate(day)}),
  "rate", MAX('Forecast_Product_Table'[Incidence Rate Final]), "product", MAX('Forecast_Product_Table'[${col}]))`
      )
    )
    const dow = weekday(day)
    for (const r of rows) {
      const plu = String(val(r, 'Clean_ItemID') ?? '').trim()
      const loc = String(val(r, 'LocationID') ?? '').trim()
      const rate = Number(val(r, 'rate'))
      if (!plu || !loc || !(rate > 0)) continue
      const k = `${plu}|${loc}`
      if (!model.has(k)) model.set(k, { product: String(val(r, 'product') ?? ''), dow: {} })
      model.get(k).dow[dow] = rate
    }
  }

  /*
   * 2. Items the model no longer rates but that sold within ACTIVE_DAYS.
   *
   * Only when the rule is wider than the model's own 3 days. At 3 the model's
   * final rates ARE the forecast - an item it rates at 0 (say a slow seller
   * whose daily figure rounds away) must stay 0 - so nothing is added.
   */
  const hist = new Map() // `${plu}|${loc}` -> Map date -> { n, d }
  const names = new Map()
  for (let s = add(today, -(ACTIVE_DAYS + 28)); ACTIVE_DAYS > 3 && s < today; s = add(s, 5)) {
    const e = add(s, 4) < add(today, -1) ? add(s, 4) : add(today, -1)
    const rows = await firstThatWorks(
      brand,
      'incidence history',
      ['CleanNewItemID', 'Clean_ItemID'].flatMap((ic) =>
        ['ProductName_Fixed_Option', 'ProductName'].map(
          (nc) => `EVALUATE
SUMMARIZECOLUMNS(Incidence_Table[${ic}], Incidence_Table[CleanLocationID], Incidence_Table[VOUCHERDATE],
  FILTER(ALL(Incidence_Table[CHAINID]), Incidence_Table[CHAINID] = ${lit(chain)}),
  FILTER(ALL(Incidence_Table[VOUCHERDATE]), Incidence_Table[VOUCHERDATE] >= ${daxDate(s)} && Incidence_Table[VOUCHERDATE] <= ${daxDate(e)}),
  "n", MAX(Incidence_Table[Numerator (Total Qty)]), "d", MAX(Incidence_Table[Denominator (Total Orders)]),
  "p", MAX(Incidence_Table[${nc}]))`
        )
      )
    )
    for (const r of rows) {
      const plu = String(val(r, 'CleanNewItemID') ?? val(r, 'Clean_ItemID') ?? '').trim()
      const loc = String(val(r, 'CleanLocationID') ?? '').trim()
      const dt = String(val(r, 'VOUCHERDATE') ?? '').slice(0, 10)
      if (!plu || !loc || !dt) continue
      const k = `${plu}|${loc}`
      if (!hist.has(k)) hist.set(k, new Map())
      hist.get(k).set(dt, { n: Number(val(r, 'n')) || 0, d: Number(val(r, 'd')) || 0 })
      const p = val(r, 'p')
      if (p) names.set(k, String(p))
    }
  }
  const locDen = new Map()
  for (const [k, m] of hist) {
    const loc = k.split('|')[1]
    if (!locDen.has(loc)) locDen.set(loc, new Map())
    const ld = locDen.get(loc)
    for (const [dt, r] of m) ld.set(dt, Math.max(ld.get(dt) ?? 0, r.d))
  }
  const added = new Map()
  for (const [k, m] of hist) {
    if (model.has(k)) continue
    const sold = [...m].filter(([, r]) => r.n > 0).map(([dt]) => dt).sort()
    const anchor = sold.at(-1)
    if (!anchor || anchor < add(today, -ACTIVE_DAYS)) continue
    const loc = k.split('|')[1]
    const dow = {}
    for (let w = 1; w <= 7; w++) {
      const v = spineRate({ rows: m, locDen: locDen.get(loc), anchor, dow: w, skipWeek1: WEEK1_SKIP.has(brand.code) })
      if (Number.isFinite(v) && v > 0) dow[w] = v
    }
    if (Object.keys(dow).length) added.set(k, { product: names.get(k) ?? '', dow })
  }

  /* 3. orders per branch-day, to the end of next year */
  const aovRows = await firstThatWorks(
    brand,
    'AOV history',
    ['CHAINID', 'Brand'].map(
      (col) => `EVALUATE
SELECTCOLUMNS(SUMMARIZE(FILTER(ALL(AOV_Table), AOV_Table[${col}] = ${lit(chain)}), AOV_Table[LOCATIONID], AOV_Table[VOUCHERDATE], "d", MAX(AOV_Table[Daily_AOV])),
  "loc", AOV_Table[LOCATIONID], "date", AOV_Table[VOUCHERDATE], "aov", [d])`
    )
  )
  const aovByLoc = new Map()
  for (const r of aovRows) {
    const loc = String(val(r, 'loc') ?? '').trim()
    const date = String(val(r, 'date') ?? '').slice(0, 10)
    const aov = Number(val(r, 'aov'))
    if (!loc || !date || !Number.isFinite(aov)) continue
    if (!aovByLoc.has(loc)) aovByLoc.set(loc, [])
    aovByLoc.get(loc).push({ date, aov })
  }
  const sales = await query(
    brand,
    'sales plan',
    `EVALUATE
SUMMARIZECOLUMNS('FORECAST (2)'[BRANCH], 'FORECAST (2)'[DATE],
  FILTER(ALL('FORECAST (2)'[BRAND]), 'FORECAST (2)'[BRAND] = ${lit(chain)}),
  FILTER(ALL('FORECAST (2)'[DATE]), 'FORECAST (2)'[DATE] >= ${daxDate(today)} && 'FORECAST (2)'[DATE] <= ${daxDate(end)}),
  "ts", MAX('FORECAST (2)'[Totalsale]))`
  )
  const orderRows = []
  for (const r of sales) {
    const loc = String(val(r, 'BRANCH') ?? '').trim()
    const date = String(val(r, 'DATE') ?? '').slice(0, 10)
    const ts = Number(val(r, 'ts'))
    if (!loc || !date || !Number.isFinite(ts)) continue
    const aov = aovFrom(aovByLoc.get(loc) ?? [], date)
    /*
     * The weekday is STORED, in the same column order as `ORDER_COLS`.
     *
     * It is what the rate is keyed by, and writing it here - with the same
     * `weekday()` the rates use - means the read join is a plain equality
     * instead of two database engines having to agree about which day of the
     * week 2027-03-29 is.
     */
    orderRows.push([brand.code, loc, date, weekday(date), ts, aov, aov === null ? null : ordersFrom(ts, aov)])
  }

  return { brand, today, end, model, added, orderRows }
}

/** The stored rate rows for a computed forecast, in `RATE_COLS` order. */
export function rateRowsFrom(brandCode, model, added) {
  const rows = []
  for (const [src, map] of [['model', model], ['30-day', added]]) {
    for (const [k, c] of map) {
      const [plu, loc] = k.split('|')
      for (const [dow, rate] of Object.entries(c.dow)) {
        rows.push([String(brandCode), loc, plu, c.product ?? '', Number(dow), rate, src])
      }
    }
  }
  return rows
}

/** Build one brand: compute it, then replace what is stored for it in Snowflake. */
export async function buildYearForecast(brandCode) {
  const { brand, today, end, model, added, orderRows } = await computeYearForecast(brandCode)
  const rateRows = rateRowsFrom(brand.code, model, added)
  await replaceYearForecast({
    brand: brand.code,
    rateRows,
    orderRows,
    meta: {
      modelToday: today,
      ordersFrom: today,
      ordersTo: end,
      modelRates: model.size,
      addedRates: added.size,
      orderRows: orderRows.length,
      note: '',
    },
  })
  return { brand: brand.code, today, end, modelCombos: model.size, addedCombos: added.size, orderRows: orderRows.length }
}

/**
 * Every brand that is missing or older than `maxAgeHours`; one failure does not
 * stop the rest.
 *
 * THE STORE IS SHARED NOW, so freshness is read from Snowflake and a brand
 * another server is already building is skipped rather than built twice. On a
 * single server that changes nothing; on several it is the difference between
 * one pass over Power BI and one pass per machine.
 */
export async function buildAllYearForecasts({ force = false, maxAgeHours = 20, by = hostLabel() } = {}) {
  if (!yearStoreConfigured()) {
    console.warn(`  [year forecast] not built: Snowflake is not configured (${yearStoreMissing().join(', ')})`)
    return [{ error: `Snowflake is not configured: ${yearStoreMissing().join(', ')}` }]
  }
  await ensureYearTables()
  const started = Date.now()
  // A claim this machine left behind when it last stopped is ours to drop; see
  // `releaseOwnStaleLocks`. Never anybody else's.
  await releaseOwnStaleLocks(HOST, process.pid).catch(() => 0)
  const meta = new Map((await yearMetaAll()).map((r) => [r.brand, r]))
  const out = []
  for (const b of config.brands ?? []) {
    if (!b.datasetId) continue
    const m = meta.get(b.code)
    if (!force && m?.built_at && Date.now() - Date.parse(m.built_at) < maxAgeHours * 3_600_000) continue
    let claimed = false
    try {
      claimed = await claimYearBuild(b.code, by)
      if (!claimed) {
        console.log(`  [year forecast] ${b.code}: another server is building it (${m?.locked_by ?? 'unknown'})`)
        out.push({ brand: b.code, skipped: 'locked' })
        continue
      }
      /*
       * Did somebody else finish this brand while we worked down the list?
       *
       * The claim only stops two servers building the SAME brand at the SAME
       * moment. Nine brands take a quarter of an hour, so server B can easily
       * reach brand five after server A has already built it and released the
       * lock - and `force` would otherwise send it to Power BI for a second
       * copy of an answer that is minutes old. Anything built since this pass
       * began is this pass's own work, whoever did it.
       */
      const fresh = (await yearMetaAll()).find((r) => r.brand === b.code)
      if (fresh?.built_at && Date.parse(fresh.built_at) >= started) {
        await releaseYearBuild(b.code).catch(() => {})
        out.push({ brand: b.code, skipped: 'already built this pass' })
        continue
      }
      const built = await buildYearForecast(b.code)
      console.log(
        `  [year forecast] ${b.code}: built to ${built.end} - ${built.modelCombos} item-branch rates, ${built.orderRows} branch-days`
      )
      out.push(built)
    } catch (err) {
      console.warn(`  [year forecast] ${b.code}: ${String(err.message).slice(0, 160)}`)
      out.push({ brand: b.code, error: err.message })
      // A failed build must not hold the claim until it expires - the next
      // server to come along should be free to try.
      if (claimed) await releaseYearBuild(b.code).catch(() => {})
    }
  }
  return out
}

/** This machine, as a build claim names it. */
const HOST = process.env.HOSTNAME || process.env.COMPUTERNAME || 'server'

/** Who holds a build claim, for the log line on the other server. */
function hostLabel() {
  return `${HOST}:${process.pid}`
}

/* ------------------------------------------------------------------ read */

const DATE10 = /^\d{4}-\d{2}-\d{2}$/

/**
 * Is this a window THIS forecast owns, so that falling back would be wrong?
 *
 * One calendar year, after the year the server is in. The model's own
 * `Forecast_Product_Table` stops at the end of the current year, so for such a
 * window Power BI returns an empty table WITH NO ERROR ATTACHED - which is
 * precisely the silent blank page this module exists to prevent. A window this
 * returns true for is answered from Snowflake or refused out loud; it is never
 * quietly handed to a source that cannot answer it.
 *
 * Deliberately NOT `isPlannedYearWindow`: that one needs the sales plans to
 * have loaded, and a forecast's routing must not depend on whether an unrelated
 * table was read at boot.
 */
export function needsYearForecast(f, now = new Date()) {
  const from = String(f?.dateFrom ?? '').slice(0, 10)
  const to = String(f?.dateTo ?? '').slice(0, 10)
  if (!DATE10.test(from) || !DATE10.test(to)) return false
  const a = Number(from.slice(0, 4))
  if (a !== Number(to.slice(0, 4))) return false
  return a > now.getUTCFullYear()
}

/** The error a covered-but-unbuilt window raises, instead of an empty table. */
export function yearForecastUnavailable(code, f) {
  const year = String(f?.dateFrom ?? '').slice(0, 4)
  const why = yearStoreConfigured()
    ? 'it has not been built in Snowflake yet'
    : `Snowflake is not configured (${yearStoreMissing().join(', ')})`
  return new Error(
    `The ${year} forecast for ${code} is not available: ${why}. ` +
      'It is built nightly into the YEAR_FORECAST_* tables and on boot when stale; ' +
      'Power BI holds nothing past the current year, so there is nothing to fall back to.'
  )
}

async function coverageOf(code) {
  const m = await yearCoverage(code)
  return m ? { orders_from: m.ordersFrom, orders_to: m.ordersTo } : undefined
}

/**
 * Whether this forecast answers the window: a window inside ONE calendar year
 * after the current one (a planned year), wholly inside what was built.
 */
export async function yearForecastCovers(code, f) {
  /*
   * The year test comes FIRST, and it is pure.
   *
   * Every request for a current-year window - which is nearly all of them -
   * must leave here without touching Snowflake at all. That is what keeps the
   * 2026 pages exactly as they were: this whole module is unreachable for them.
   */
  if (!needsYearForecast(f)) return false
  const from = String(f.dateFrom).slice(0, 10)
  const to = String(f.dateTo).slice(0, 10)
  const m = await coverageOf(code)
  if (!m?.orders_from || !m?.orders_to) return false
  return from >= m.orders_from && to <= m.orders_to
}

async function yearUnitRowsOrThrow(code, f, opts) {
  if (!isUnitCacheBuilding(code)) {
    buildUnitCache(code).catch(err => {
      console.warn(`  [year-unit-cache] background build for ${code} failed: ${String(err.message).slice(0, 200)}`)
    })
  }
  const year = String(f?.dateFrom ?? '').slice(0, 4)
  const err = new Error(
    `The ${year} forecast cache for ${code} is being prepared. ` +
    'The first load after a source update takes a few minutes; subsequent loads are instant.'
  )
  err.status = 503
  err.futureYear = true
  err.cacheBuilding = true
  throw err
}

/**
 * The Products page's rows for a covered window, one per product PLU (plus the
 * branch and/or day when the page asks for them). A PLU sold under several
 * names is one product; it carries the name with the largest forecast, and a
 * product filter matches any of its names.
 */
export async function yearForecastProductRows(code, f, grain = {}) {
  const rows = cachedUnitRows(code, f, { grain, withProduct: true, rounded: true })
    ?? await yearUnitRowsOrThrow(code, f, { grain, withProduct: true })
  const wanted = f.products?.length ? new Set(f.products.map(String)) : null
  const merged = new Map()
  for (const r of rows) {
    const k = [r.plu, grain.location ? r.location : '', grain.date ? r.date : ''].join('|')
    const qty = Number(r.qty) || 0
    const m = merged.get(k) ?? { plu: r.plu, location: r.location, date: r.date, qty: 0, names: new Map() }
    m.qty += qty
    m.names.set(r.product, (m.names.get(r.product) ?? 0) + qty)
    merged.set(k, m)
  }
  const out = []
  for (const m of merged.values()) {
    if (!(m.qty > 0)) continue
    if (wanted && ![...m.names.keys()].some((n) => wanted.has(n))) continue
    const name = [...m.names].sort((a, b) => b[1] - a[1])[0][0]
    out.push({
      Clean_ItemID: m.plu,
      ProductName_Fixed_Option: name,
      ...(grain.location ? { LocationID: m.location } : {}),
      ...(grain.date ? { Date: m.date } : {}),
      CHAINID: String(code),
      Forecast_Qty: m.qty,
      Actual_Qty: 0,
      Variance_Qty: -m.qty,
      Variance_Pct: -1,
    })
  }
  return out
}

/* ------------------------------------------------------- overview cards */

/*
 * The Overview's two time/branch cards, from the same published build as the
 * Products table - 2 Dec 2026.
 *
 * They were the last 2027 readers still asking Power BI, whose product table
 * ends on 31 December of the current year, so the trend line ran flat at zero
 * and the branch bars were empty while the Products page beside them showed
 * four million units. One forecast, read one way, by every card on the page.
 *
 * `Actual_Qty` is 0 rather than null because nothing has sold in a future year
 * and these cards plot a number; the Products page's own 2027 rows have said
 * the same since the day this module was written.
 */

/** Overview trend: one row a day, `{ Date, Actual_Qty, Forecast_Qty }`, oldest first. */
export async function yearForecastTrendRows(code, f) {
  const units = cachedUnitRows(code, f, { grain: { date: true }, withProduct: false, rounded: true })
    ?? await yearUnitRowsOrThrow(code, f, { grain: { date: true }, withProduct: false })
  const byDate = new Map()
  for (const u of units) byDate.set(u.date, (byDate.get(u.date) ?? 0) + u.qty)
  return [...byDate]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, qty]) => ({ Date: date, Actual_Qty: 0, Forecast_Qty: qty }))
}

/** Overview by-branch: `{ LocationID, Actual_Qty, Forecast_Qty }`, heaviest first. */
export async function yearForecastLocationRows(code, f) {
  const units = cachedUnitRows(code, f, { grain: { location: true }, withProduct: false, rounded: true })
    ?? await yearUnitRowsOrThrow(code, f, { grain: { location: true }, withProduct: false })
  const byLoc = new Map()
  for (const u of units) byLoc.set(u.location, (byLoc.get(u.location) ?? 0) + u.qty)
  return [...byLoc]
    .sort((a, b) => b[1] - a[1])
    .map(([location, qty]) => ({ LocationID: location, Actual_Qty: 0, Forecast_Qty: qty }))
}

/* ------------------------------------------------------- product mix (articles) */

/**
 * The recipe master's lines for these PLUs: article per product unit.
 *
 * The same join the model's [Component_Forecast_Qty] measure makes - 'RECIPE
 * TABLE'[Product PLU] = Clean_ItemID over the whole recipe table, both sides as
 * numbers (Product PLU is an Integer in BBT's model, Text elsewhere; see
 * `componentLevelFallbackQuery` in powerbi/dax.js). QTY BU is summed per line
 * key, as SUMX over the recipe rows sums it.
 */
export async function recipeLines(brand, plus) {
  const numeric = [...new Set(plus.map(Number).filter(Number.isFinite))].sort((a, b) => a - b)
  if (!numeric.length) return []
  const dax = `EVALUATE
SUMMARIZECOLUMNS(
  'RECIPE TABLE'[Product PLU],
  'RECIPE TABLE'[Recipe Group],
  'RECIPE TABLE'[Item],
  'RECIPE TABLE'[Item No.],
  'RECIPE TABLE'[BU],
  'RECIPE TABLE'[Node Type],
  FILTER(
    ALL('RECIPE TABLE'[Product PLU]),
    NOT ISERROR(VALUE('RECIPE TABLE'[Product PLU]))
      && VALUE('RECIPE TABLE'[Product PLU]) IN {${numeric.join(', ')}}
  ),
  "rate", SUM('RECIPE TABLE'[QTY BU])
)`
  return cached(
    `${brand.datasetId}:year-recipe-lines:${numeric.join(',')}`,
    async () =>
      (await query(brand, 'recipe lines', dax))
        .map((r) => ({
          plu: String(Number(val(r, 'Product PLU'))),
          recipe: String(val(r, 'Recipe Group') ?? '').trim(),
          item: String(val(r, 'Item') ?? '').trim(),
          article: String(val(r, 'Item No.') ?? '').trim(),
          unit: String(val(r, 'BU') ?? '').trim(),
          nodeType: String(val(r, 'Node Type') ?? '').trim(),
          rate: Number(val(r, 'rate')) || 0,
        }))
        .filter((l) => l.plu !== 'NaN' && l.rate !== 0 && (l.article || l.item)),
    { seconds: 6 * 3600 }
  )
}

/**
 * The arithmetic on its own, so it can be tested without Power BI:
 *
 *   article qty = SUM over products of ( product units x recipe QTY BU )
 *
 * `units` are { plu, location?, date?, qty } rows; the row's location and date
 * are carried through when the grain asks for them.
 */
export function explodeYearComponents(units, lines, grain = {}) {
  const byPlu = new Map()
  for (const l of lines) {
    if (!byPlu.has(l.plu)) byPlu.set(l.plu, [])
    byPlu.get(l.plu).push(l)
  }
  const out = new Map()
  for (const u of units) {
    const qty = Number(u.qty) || 0
    if (!qty) continue
    for (const l of byPlu.get(String(Number(u.plu))) ?? []) {
      const k = [
        grain.date ? u.date : '',
        grain.location ? u.location : '',
        l.recipe, l.item, l.article, l.unit, l.nodeType,
      ].join('|')
      const row = out.get(k)
      if (row) { row.Component_Forecast_Qty += qty * l.rate; continue }
      out.set(k, {
        ...(grain.date ? { Date: u.date } : {}),
        ...(grain.location ? { LocationID: u.location } : {}),
        'Recipe Group': l.recipe,
        Item: l.item,
        'Item No.': l.article,
        BU: l.unit,
        'Node Type': l.nodeType,
        Component_Forecast_Qty: qty * l.rate,
        Component_Actual_Qty: 0,
      })
    }
  }
  return [...out.values()]
    .filter((r) => r.Component_Forecast_Qty !== 0)
    .sort((a, b) => b.Component_Forecast_Qty - a.Component_Forecast_Qty)
}

/**
 * Stock Article's recipe rows ("Product mix" forecast) for a covered window:
 * the next-year product forecast above, exploded through the recipe master -
 * so the articles are exactly the Products page's 2027 units, as the model's
 * own measure makes them for 2026. Actual is zero; nothing has been used yet.
 *
 * Like the model's component query, the product filter does not narrow it
 * (recipe-side slicers do: article, recipe group, node type).
 */
export async function yearForecastComponentRows(code, f, grain = {}) {
  const brand = brandOf(code)
  if (!brand) return []

  // Serve from the pre-computed component cache when available — instant,
  // no Power BI recipe call and no CPU-intensive recipe explosion needed.
  if (isComponentCacheReady(code)) {
    const rows = cachedComponentRows(code, f, grain)
    if (rows) return rows
  }

  /*
   * `withProduct: false` - one row per PLU, not per PLU and name.
   *
   * A PLU sold under two names is one product with one requirement. Grouping by
   * the name here would send the same PLU through the recipe join twice and
   * double the article.
   */
  // Unrounded, like the 2026 Product Mix - see `rounded` in yearForecastStore.js.
  const units = cachedUnitRows(code, f, { grain, withProduct: false, rounded: false })
    ?? await yearUnitRowsOrThrow(code, f, { grain, withProduct: false, rounded: false })
  if (!units.length) return []
  const pick = (vals) => (vals?.length ? new Set(vals.map(String)) : null)
  const items = pick(f.items)
  const groups = pick(f.recipeGroups)
  const types = pick(f.nodeTypes)
  const lines = (await recipeLines(brand, units.map((u) => u.plu))).filter(
    (l) => (!items || items.has(l.item)) && (!groups || groups.has(l.recipe)) && (!types || types.has(l.nodeType))
  )
  return explodeYearComponents(units, lines, grain)
}

/** What has been built, for the admin page and for checks. */
export async function yearForecastStatus() {
  if (!yearStoreConfigured()) return []
  return yearMetaAll()
}

/**
 * Materialize daily product and ingredient quantities for one brand into the
 * output tables. Reads from the brand's published rate/order build, so it must
 * be called AFTER a successful `buildYearForecast`.
 *
 * Uses the same stage → validate → publish → retire pattern as the source
 * forecast. The output BUILD_ID is distinct from the source BUILD_ID; the
 * SOURCE_BUILD_ID column links back to the rate/order build it was derived from.
 */
export async function buildYearOutputs(brandCode) {
  if (!yearStoreConfigured()) return { error: 'Snowflake not configured' }
  const code = String(brandCode).toUpperCase()
  const cov = await yearCoverage(code)
  if (!cov?.buildId) return { error: `no published forecast build for ${code}` }

  const sourceBuildId = cov.buildId
  const buildId = newBuildId(code)
  const builtAt = new Date().toISOString()
  const f = { dateFrom: cov.ordersFrom, dateTo: cov.ordersTo }

  const productRows = await yearUnitRows(code, f, {
    grain: { location: true, date: true },
    withProduct: true,
    rounded: true,
    buildId: sourceBuildId,
  })

  let ingredientRows = []
  let ingredientError = null
  const brand = brandOf(code)
  if (brand) {
    try {
      const unrounded = await yearUnitRows(code, f, {
        grain: { location: true, date: true },
        withProduct: false,
        rounded: false,
        buildId: sourceBuildId,
      })
      if (unrounded.length) {
        const lines = await recipeLines(brand, unrounded.map((u) => u.plu))
        if (lines.length) {
          const byPlu = new Map()
          for (const l of lines) {
            if (!byPlu.has(l.plu)) byPlu.set(l.plu, [])
            byPlu.get(l.plu).push(l)
          }
          for (const u of unrounded) {
            const qty = Number(u.qty) || 0
            if (!qty) continue
            for (const l of byPlu.get(String(Number(u.plu))) ?? []) {
              ingredientRows.push({
                location: u.location,
                plu: u.plu,
                date: u.date,
                recipe: l.recipe,
                item: l.item,
                article: l.article,
                unit: l.unit,
                nodeType: l.nodeType,
                rate: l.rate,
                qty: qty * l.rate,
              })
            }
          }
        }
      }
    } catch (err) {
      ingredientError = String(err.message).slice(0, 200)
      console.warn(`  [year output] ${code} ingredients FAILED: ${ingredientError}`)
    }
  }

  if (ingredientError) {
    return {
      brand: code,
      error: `ingredient retrieval failed — build not published: ${ingredientError}`,
      ingredientError,
      productRows: productRows.length,
    }
  }

  try {
    await stageProductQty({ brand: code, rows: productRows, sourceBuildId, buildId, builtAt })
    if (ingredientRows.length) {
      await stageIngredientQty({ brand: code, rows: ingredientRows, sourceBuildId, buildId, builtAt })
    }

    const pValid = await validateProductQtyBuild(code, buildId, productRows.length)
    const iValid = !ingredientRows.length || await validateIngredientQtyBuild(code, buildId, ingredientRows.length)
    if (!pValid || !iValid) {
      await discardProductQtyBuild(code, buildId).catch(() => {})
      await discardIngredientQtyBuild(code, buildId).catch(() => {})
      return { brand: code, error: `validation failed: product=${pValid}, ingredient=${iValid}` }
    }

    await publishOutputBuild(code, {
      sourceBuildId,
      productBuildId: buildId,
      ingredientBuildId: ingredientRows.length ? buildId : null,
      builtAt,
      productRows: productRows.length,
      ingredientRows: ingredientRows.length,
    })

    await cacheOutputBuild(code,
      productRows.map((r) => ({ PLU: r.plu, PRODUCT: r.product, LOCATION: r.location, DT: r.date, QTY: r.qty })),
      ingredientRows.map((r) => ({ PLU: r.plu, LOCATION: r.location, DT: r.date, RECIPE_GROUP: r.recipe, ITEM: r.item, ARTICLE: r.article, BU: r.unit, NODE_TYPE: r.nodeType, RECIPE_RATE: r.rate, QTY: r.qty })),
      { buildId, sourceBuildId, builtAt },
    ).catch(() => {})

    return {
      brand: code,
      buildId,
      sourceBuildId,
      productRows: productRows.length,
      ingredientRows: ingredientRows.length,
    }
  } catch (err) {
    await discardProductQtyBuild(code, buildId).catch(() => {})
    await discardIngredientQtyBuild(code, buildId).catch(() => {})
    throw err
  }
}

export async function buildAllYearOutputs() {
  if (!yearStoreConfigured()) {
    await loadOutputCache().catch(() => {})
    return [{ error: 'Snowflake not configured' }]
  }
  const out = []
  for (const b of config.brands ?? []) {
    if (!b.datasetId) continue
    try {
      const result = await buildYearOutputs(b.code)
      console.log(`  [year output] ${b.code}: ${result.productRows ?? 0} products, ${result.ingredientRows ?? 0} ingredients`)
      out.push(result)
    } catch (err) {
      console.warn(`  [year output] ${b.code}: ${String(err.message).slice(0, 160)}`)
      out.push({ brand: b.code, error: err.message })
    }
  }
  return out
}
