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
 */
import { pg } from '../db/accounts.js'
import { config } from '../config.js'
import { executeQuery } from '../powerbi/client.js'
import { cached } from '../cache.js'
import { weekday, aovFrom, ordersFrom } from './localForecast.js'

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

/* ------------------------------------------------------------------ storage */

let ready = null
function ensureTables() {
  ready ??= pg
    .exec(
      `CREATE TABLE IF NOT EXISTS year_forecast_rate (
         brand TEXT NOT NULL, location TEXT NOT NULL, plu TEXT NOT NULL,
         product TEXT NOT NULL DEFAULT '', dow SMALLINT NOT NULL,
         rate DOUBLE PRECISION NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'model',
         PRIMARY KEY (brand, location, plu, dow));
       CREATE TABLE IF NOT EXISTS year_forecast_orders (
         brand TEXT NOT NULL, location TEXT NOT NULL, date TEXT NOT NULL,
         total_sales DOUBLE PRECISION NOT NULL DEFAULT 0, aov DOUBLE PRECISION, orders DOUBLE PRECISION,
         PRIMARY KEY (brand, location, date));
       CREATE INDEX IF NOT EXISTS idx_yfo_brand_date ON year_forecast_orders(brand, date);
       CREATE TABLE IF NOT EXISTS year_forecast_meta (
         brand TEXT PRIMARY KEY, built_at TEXT, model_today TEXT, orders_from TEXT, orders_to TEXT,
         model_rates INTEGER NOT NULL DEFAULT 0, added_rates INTEGER NOT NULL DEFAULT 0,
         order_rows INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '');`
    )
    .catch((err) => {
      ready = null
      throw err
    })
  return ready
}

async function insertMany(table, cols, rows, chunk = 400) {
  for (let i = 0; i < rows.length; i += chunk) {
    const part = rows.slice(i, i + chunk)
    const marks = part.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')
    await pg.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES ${marks}`, part.flat())
  }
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
    orderRows.push([brand.code, loc, date, ts, aov, aov === null ? null : ordersFrom(ts, aov)])
  }

  return { brand, today, end, model, added, orderRows }
}

/** Build one brand: compute it, then replace what is stored for it. */
export async function buildYearForecast(brandCode) {
  await ensureTables()
  const { brand, today, end, model, added, orderRows } = await computeYearForecast(brandCode)
  const rateRows = []
  for (const [src, map] of [['model', model], ['30-day', added]]) {
    for (const [k, c] of map) {
      const [plu, loc] = k.split('|')
      for (const [dow, rate] of Object.entries(c.dow)) rateRows.push([brand.code, loc, plu, c.product, Number(dow), rate, src])
    }
  }
  await pg.tx(async () => {
    await pg.run('DELETE FROM year_forecast_rate WHERE brand = ?', [brand.code])
    await pg.run('DELETE FROM year_forecast_orders WHERE brand = ?', [brand.code])
    await insertMany('year_forecast_rate', ['brand', 'location', 'plu', 'product', 'dow', 'rate', 'source'], rateRows)
    await insertMany('year_forecast_orders', ['brand', 'location', 'date', 'total_sales', 'aov', 'orders'], orderRows)
    await pg.run(
      `INSERT INTO year_forecast_meta (brand, built_at, model_today, orders_from, orders_to, model_rates, added_rates, order_rows, note)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT (brand) DO UPDATE SET built_at = EXCLUDED.built_at, model_today = EXCLUDED.model_today,
         orders_from = EXCLUDED.orders_from, orders_to = EXCLUDED.orders_to, model_rates = EXCLUDED.model_rates,
         added_rates = EXCLUDED.added_rates, order_rows = EXCLUDED.order_rows, note = EXCLUDED.note`,
      [brand.code, new Date().toISOString(), today, today, end, model.size, added.size, orderRows.length, '']
    )
  })
  coverage = null
  return { brand: brand.code, today, end, modelCombos: model.size, addedCombos: added.size, orderRows: orderRows.length }
}

/** Every brand that is missing or older than `maxAgeHours`; one failure does not stop the rest. */
export async function buildAllYearForecasts({ force = false, maxAgeHours = 20 } = {}) {
  await ensureTables()
  const meta = new Map((await pg.all('SELECT brand, built_at FROM year_forecast_meta', [])).map((r) => [r.brand, r.built_at]))
  const out = []
  for (const b of config.brands ?? []) {
    if (!b.datasetId) continue
    const at = meta.get(b.code)
    if (!force && at && Date.now() - Date.parse(at) < maxAgeHours * 3_600_000) continue
    try {
      const built = await buildYearForecast(b.code)
      console.log(
        `  [year forecast] ${b.code}: built to ${built.end} - ${built.modelCombos} item-branch rates, ${built.orderRows} branch-days`
      )
      out.push(built)
    } catch (err) {
      console.warn(`  [year forecast] ${b.code}: ${String(err.message).slice(0, 160)}`)
      out.push({ brand: b.code, error: err.message })
    }
  }
  return out
}

/* ------------------------------------------------------------------ read */

let coverage = null
async function coverageOf(code) {
  if (!coverage) {
    await ensureTables()
    coverage = new Map((await pg.all('SELECT brand, orders_from, orders_to FROM year_forecast_meta', [])).map((r) => [r.brand, r]))
  }
  return coverage.get(String(code))
}

/**
 * Whether this forecast answers the window: a window inside ONE calendar year
 * after the current one (a planned year), wholly inside what was built.
 */
export async function yearForecastCovers(code, f) {
  const from = String(f?.dateFrom ?? '').slice(0, 10)
  const to = String(f?.dateTo ?? '').slice(0, 10)
  if (!from || !to || from.slice(0, 4) !== to.slice(0, 4)) return false
  const m = await coverageOf(code)
  if (!m?.orders_from || !m?.orders_to) return false
  if (Number(from.slice(0, 4)) <= Number(String(m.orders_from).slice(0, 4))) return false
  return from >= m.orders_from && to <= m.orders_to
}

/**
 * The Products page's rows for a covered window, one per product PLU (plus the
 * branch and/or day when the page asks for them). A PLU sold under several
 * names is one product; it carries the name with the largest forecast, and a
 * product filter matches any of its names.
 */
export async function yearForecastProductRows(code, f, grain = {}) {
  const where = ['o.brand = ?', 'o.date >= ?', 'o.date <= ?', 'o.orders IS NOT NULL']
  const params = [String(code), String(f.dateFrom).slice(0, 10), String(f.dateTo).slice(0, 10)]
  if (f.locations?.length) {
    where.push(`o.location IN (${f.locations.map(() => '?').join(', ')})`)
    params.push(...f.locations.map(String))
  }
  const by = ['r.plu', 'r.product', ...(grain.location ? ['o.location'] : []), ...(grain.date ? ['o.date'] : [])]
  const rows = await pg.all(
    `SELECT ${by.join(', ')}, SUM(ROUND((r.rate * o.orders)::numeric, 0)) AS qty
       FROM year_forecast_orders o
       JOIN year_forecast_rate r
         ON r.brand = o.brand AND r.location = o.location
        AND r.dow = EXTRACT(ISODOW FROM o.date::date)
      WHERE ${where.join(' AND ')}
      GROUP BY ${by.join(', ')}`,
    params
  )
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
  const where = ['o.brand = ?', 'o.date >= ?', 'o.date <= ?', 'o.orders IS NOT NULL']
  const params = [String(code), String(f.dateFrom).slice(0, 10), String(f.dateTo).slice(0, 10)]
  if (f.locations?.length) {
    where.push(`o.location IN (${f.locations.map(() => '?').join(', ')})`)
    params.push(...f.locations.map(String))
  }
  const by = ['r.plu', ...(grain.location ? ['o.location'] : []), ...(grain.date ? ['o.date'] : [])]
  const units = await pg.all(
    `SELECT ${by.join(', ')}, SUM(ROUND((r.rate * o.orders)::numeric, 0)) AS qty
       FROM year_forecast_orders o
       JOIN year_forecast_rate r
         ON r.brand = o.brand AND r.location = o.location
        AND r.dow = EXTRACT(ISODOW FROM o.date::date)
      WHERE ${where.join(' AND ')}
      GROUP BY ${by.join(', ')}`,
    params
  )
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
  await ensureTables()
  return pg.all('SELECT * FROM year_forecast_meta ORDER BY brand', [])
}
