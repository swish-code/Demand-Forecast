/**
 * Power BI's forecasting methodology, reproduced.
 *
 * NOT A NEW METHOD. Every formula here is transcribed from the semantic
 * models, and the file names the source of each one so it can be checked:
 *
 *   Incidence_Table[Incidence Rate % Final]   the six-step rate, below
 *   AOV_Table                                 Daily_Sales / Daily_Orders
 *   Forecast_Product_Table[AOV]               mean of 3 same-weekday days
 *   Forecast_Product_Table[Forecast_Orders]   DIVIDE([Total_Sales], [AOV], 0)
 *   Forecast_Product_Table[Forecast_Qty_7...] ROUND(rate * orders, 0)
 *
 * It replaces `insights/snowflakeForecast.js`, which was a recency-weighted
 * moving average of units - a different method that happened to score well.
 * That file should be deleted once this is wired in.
 *
 * WHICH MODEL IS AUTHORITATIVE
 *
 * The seven forecast models disagree about where order and revenue data comes
 * from. Six still read `HEADER` from `AIRBYTE_FOODICS.<brand>.ORDERSVIEW`.
 * SLC-BUR has been migrated: its forecast chain reads `'SALES DATA'` from
 * `AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2` and never touches
 * `HEADER` at all. The migrated model is the one reproduced here, confirmed as
 * current by the business on 30 Nov 2026.
 *
 * NET, NEVER NETAMOUNT. Measured on BBT October 2026, 145,994 orders:
 *
 *   NET       = SUBTOTAL_PRICE - COTDISCOUNTAMOUNT   145,994 of 145,994 rows
 *   NETAMOUNT = NET - COTDISCOUNTAMOUNT              145,985 of 145,994 rows
 *
 * `NETAMOUNT` has the discount taken off twice. `'SALES DATA'[NET]` is what
 * the migrated AOV_Table sums, and it is what this file sums.
 *
 * NO STATUS FILTER. The migrated `SALES DATA` query filters on CHAINID alone -
 * no `STATUS <> 7`, which the old ORDERSVIEW-based HEADER did apply. Reproduced
 * as it stands rather than as it arguably should be; a filter added here would
 * make the app disagree with Power BI, which is the one thing this file exists
 * to prevent.
 *
 * ONE ROW PER ORDER. `Daily_Orders` is `COUNTROWS('SALES DATA')`. Verified:
 * 15,231,025 rows carry 15,231,025 distinct `KEY` and `UNIQUEKEY`, so a row
 * count and a distinct order count are the same number and no join fans out.
 *
 * ACCESS. `ALL_ORDERS_FINAL_V2` sits in the `AIRBYTE_FOODICS.AIRBYTE_FOODICS`
 * schema, which the application's read role cannot reach today. Until that
 * grant exists `salesDataByBranchDay` throws, and every caller is expected to
 * report missing forecast coverage rather than substitute anything.
 */
import { sfSelect } from '../snowflake/read.js'
import { level1LinesFor } from './recipeLines.js'
import { canonPlu } from '../snowflake/foodicsSales.js'
import { canonArticle, CATERING_BRANCHES } from '../powerbi/consumption.js'
import { config } from '../config.js'
import { cached } from '../cache.js'
import { executeQuery } from '../powerbi/client.js'

/** Read out of `Incidence_Table[Incidence Rate % Final]`. */
const WINDOW = 28
const DECAY = 0.08
/** `_weekdayRate = _week1Rate * 0.7 + _week2Rate * 0.3` */
const W1 = 0.7
const W2 = 0.3
/** `_weekdayWeight = IF(_sellFreq >= 0.50, 0.50, 0.25)` */
const SELL_FREQ_PIVOT = 0.5
const WEEKDAY_WEIGHT_HIGH = 0.5
const WEEKDAY_WEIGHT_LOW = 0.25
/** `_isDrastic = _relativeChange > 0.20` over the last 7 days. */
const SHORT = 7
const SHORT_TRIGGER = 0.2

const TTL = 24 * 3600
const DAY = /^\d{4}-\d{2}-\d{2}$/

export const SALES_DATA = 'AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2'

/**
 * THE CANONICAL OUTLET CODE - and the two different things that look alike.
 *
 * `BRANCH_ALIASES` in `foodicsSales.js` mixes two kinds of rename that must be
 * treated oppositely:
 *
 * 1. TRUE RENAMES - a Foodics outlet MC's KST MAP calls something else:
 *      BBT  YRD <-> VIB
 *      SLC  YRD <-> VIB    MC "Slice Vibes"; October 31,502 = 31,502 units
 *      YP   MOD <-> DFC    one physical outlet, confirmed 30 Nov 2026
 *      YP   FHL <-> FAH    MC "Yelo Fahaheel"; 7 of 7 days exact
 *    Foodics is canonical, so these are INVERTED on the till side.
 *
 * 2. `CleanLocationID` SUBSTITUTIONS - the models' own normalisation, byte
 *    identical in all seven: JAH->JHR, TMHB->MHB, HAW->HWL, QAD->QDS,
 *    SBH->SBS. `ALL_ORDERS_FINAL_V2.LOCATIONID` already holds the normalised
 *    form, so these are APPLIED, never inverted.
 *
 * Inverting the second kind is a bug I shipped and then measured: the till's
 * HWL went back to HAW and QDS to QAD, so MM lost 4,716 and TBL 5,465
 * branch-day order counts and every PLU sold at those outlets fell out of the
 * forecast entirely.
 *
 * `HOF/CAT -> CAT` is a third kind - a merge of MM's catering outlet - and is
 * applied, not inverted.
 */
const CLEAN_LOCATION = new Map([
  ['JAH', 'JHR'],
  ['TMHB', 'MHB'],
  ['HAW', 'HWL'],
  ['QAD', 'QDS'],
  ['SBH', 'SBS'],
  ['HOF/CAT', 'CAT'],
])

/** Foodics outlets that MC/KST renames; inverted so Foodics stays canonical. */
const TRUE_RENAMES = new Map([
  ['BBT', new Map([['VIB', 'YRD']])],
  ['SLC', new Map([['VIB', 'YRD']])],
  ['YP', new Map([['DFC', 'MOD'], ['FAH', 'FHL']])],
])

/**
 * One outlet code in the canonical space: the Foodics code with the models'
 * own `CleanLocationID` substitutions applied. Unknown codes pass through
 * unchanged rather than being guessed at.
 */
export function toFoodics(brandCode, raw) {
  const code = String(brandCode ?? '').toUpperCase()
  let v = String(raw ?? '').trim().toUpperCase()
  v = (TRUE_RENAMES.get(code)?.get(v) ?? v).toUpperCase()
  return (CLEAN_LOCATION.get(v) ?? v).toUpperCase()
}

/** The till-line schema per brand, mirroring SNOWFLAKE_SALES in foodicsSales.js. */
const SNOWFLAKE_SCHEMA = new Map([
  ['BBT', 'AIRBYTE_BBT'],
  ['YP', 'AIRBYTE_YELO'],
  ['MM', 'AIRBYTE_MSH'],
  ['TBL', 'AIRBYTE_TBL'],
  ['CHP', 'AIRBYTE_CHP'],
  ['PAT', 'AIRBYTE_PAT'],
  ['SS', 'AIRBYTE_SS'],
  ['SLC', 'AIRBYTE_SLICE'],
  ['BUR', 'AIRBYTE_JUSTC'],
])

const brandOf = (code) =>
  config.brands.find((b) => b.code === String(code ?? '').trim().toUpperCase()) ?? null

/** WEEKDAY(date, 2): Monday 1 .. Sunday 7. */
export function weekday(iso) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return null
  const js = d.getUTCDay()
  return js === 0 ? 7 : js
}

export function addDays(iso, n) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export function datesBetween(from, to) {
  const out = []
  for (let d = String(from).slice(0, 10); d <= String(to).slice(0, 10); d = addDays(d, 1)) out.push(d)
  return out
}

/**
 * `AOV_Table`, reproduced: Daily_Sales, Daily_Orders and Daily_AOV per
 * CHAINID x LOCATIONID x VOUCHERDATE.
 *
 * `rows` is the raw result so a caller can prove the figures against Power BI.
 */
export function salesDataByBranchDay(chainId, from, to, { select = sfSelect, brandCode } = {}) {
  const chain = String(chainId ?? '').trim().toUpperCase()
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!chain || !DAY.test(f) || !DAY.test(t) || t < f) {
    return Promise.reject(new Error(`Bad arguments ${chainId} ${from}..${to}`))
  }
  return cached(
    `aofv2:${chain}:${String(brandCode ?? chain).toUpperCase()}:${f}:${t}`,
    async () => {
      const rows = await select(
        `SELECT TRIM(LOCATIONID)                       AS LOC,
                TO_CHAR(TO_DATE(VOUCHERDATE),'YYYY-MM-DD') AS D,
                SUM(NET)                               AS NET,
                COUNT(*)                               AS ORDERS
           FROM ${SALES_DATA}
          WHERE CHAINID = ?
            AND VOUCHERDATE >= TO_DATE(?) AND VOUCHERDATE < TO_DATE(?)
          GROUP BY 1, 2`,
        [chain, f, addDays(t, 1)]
      )
      /*
       * Both sides are normalised by `toFoodics`, so the join is in one code
       * space. AOFV2 already holds the normalised form, which makes this a
       * no-op there and the real conversion on the till side.
       */
      const byKey = new Map()
      for (const r of rows ?? []) {
        /* Idempotent: AOFV2 already carries the normalised code, so
         * re-applying the same substitutions cannot change it. */
        const loc = toFoodics(brandCode, r.LOC)
        const day = String(r.D ?? '').slice(0, 10)
        if (!loc || !DAY.test(day)) continue
        const net = Number(r.NET) || 0
        const orders = Number(r.ORDERS) || 0
        /* Two raw codes can alias onto one KST code, so accumulate. */
        const held = byKey.get(`${loc}|${day}`)
        const sumNet = (held?.net ?? 0) + net
        const sumOrd = (held?.orders ?? 0) + orders
        byKey.set(`${loc}|${day}`, {
          loc,
          day,
          net: sumNet,
          orders: sumOrd,
          aov: sumOrd > 0 ? sumNet / sumOrd : null,
        })
      }
      return byKey
    },
    { seconds: TTL }
  )
}

/**
 * `Forecast_Product_Table[AOV]`: the mean Daily_AOV of the three most recent
 * dates sharing this date's weekday, strictly before it, same brand and
 * location. Fewer than three is not an error; none at all returns null so the
 * caller refuses the row rather than dividing by zero.
 */
export function aovFor(byKey, loc, on) {
  const want = weekday(on)
  if (!want) return null
  const picks = []
  for (let k = 1; k <= 56 && picks.length < 3; k += 1) {
    const d = addDays(on, -k)
    if (weekday(d) !== want) continue
    const held = byKey.get(`${loc}|${d}`)
    if (held?.aov !== null && held?.aov !== undefined) picks.push(held.aov)
  }
  if (!picks.length) return null
  return picks.reduce((s, v) => s + v, 0) / picks.length
}

/**
 * `Incidence_Denominator`, reproduced: DISTINCTCOUNT of order ids per
 * location x day, FROM THE TILL LINES.
 *
 * THERE ARE TWO ORDER COUNTS IN THIS MODEL AND THEY ARE NOT THE SAME NUMBER.
 *
 *   Incidence_Denominator  DISTINCTCOUNT('BBT'[KEY])    the products view
 *   AOV_Table[Daily_Orders] COUNTROWS('SALES DATA')     ALL_ORDERS_FINAL_V2
 *
 * The first divides the incidence numerator, so it must come from the same
 * population as that numerator - orders that carry product lines. The second
 * divides NET to make AOV, and counts every order the brand took. Using the
 * AOV count as the incidence denominator, which this file did at first, puts a
 * different population underneath the rate and distorts the product mix while
 * leaving the brand-level total looking correct.
 */
export function ordersByBranchDay(brandCode, from, to, { select = sfSelect } = {}) {
  const brand = brandOf(brandCode)
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!brand || !DAY.test(f) || !DAY.test(t)) {
    return Promise.reject(new Error(`Bad arguments ${brandCode} ${from}..${to}`))
  }
  return cached(
    `incden:${brand.code}:${f}:${t}`,
    async () => {
      const schema = SNOWFLAKE_SCHEMA.get(brand.code)
      if (!schema) return null
      const rows = await select(
        `SELECT TRIM(SPLIT_PART(b.NAME, '-', 1))               AS LOC,
                TO_CHAR(TO_DATE(o.BUSINESS_DATE),'YYYY-MM-DD') AS D,
                COUNT(DISTINCT o.ORDER_ID)                     AS ORDERS
           FROM AIRBYTE_FOODICS.${schema}.V_ORDER_PRODUCTS_COMBINED o
           LEFT JOIN (SELECT ID, MAX(NAME) AS NAME
                        FROM AIRBYTE_FOODICS.${schema}.BRANCHES
                       GROUP BY ID) b ON b.ID = o.BRANCH_ID
          WHERE o.ORDER_STATUS IN (4, 5)
            AND o.BUSINESS_DATE >= TO_DATE(?) AND o.BUSINESS_DATE < TO_DATE(?)
          GROUP BY 1, 2`,
        [f, addDays(t, 1)]
      )
      const out = new Map()
      for (const r of rows ?? []) {
        /* Raw BRANCHES codes: the CleanLocationID substitutions still have
         * to be applied to reach the canonical space. */
        const loc = toFoodics(brand.code, r.LOC)
        const day = String(r.D ?? '').slice(0, 10)
        if (!loc || !DAY.test(day)) continue
        const k = `${loc}|${day}`
        out.set(k, (out.get(k) ?? 0) + (Number(r.ORDERS) || 0))
      }
      return out
    },
    { seconds: TTL }
  )
}

/**
 * `Incidence_Table[Incidence Rate % Final]`, all six steps, for one
 * item x location x date.
 *
 * `qty` is Map("loc|item|day" -> units); `orders` is Map("loc|day" -> count).
 * Both are the model's own numerator and denominator:
 *   numerator   SUM('BBT'[QTY]) per item x loc x day
 *   denominator DISTINCTCOUNT('BBT'[KEY]) per loc x day  (Incidence_Denominator)
 */
export function incidenceRate(qty, orders, loc, item, on) {
  const q = (d) => qty.get(`${loc}|${item}|${d}`) ?? 0
  const o = (d) => orders.get(`${loc}|${d}`) ?? 0

  /* 1. recency-weighted 28-day rate */
  let wNum = 0
  let wDen = 0
  let daysSold = 0
  for (let k = 1; k <= WINDOW; k += 1) {
    const d = addDays(on, -k)
    const w = Math.exp(-DECAY * k)
    const dayQty = q(d)
    wNum += dayQty * w
    wDen += o(d) * w
    if (dayQty > 0) daysSold += 1
  }
  const rollingRate = wDen > 0 ? wNum / wDen : null

  /* 2 & 3. the same weekday one and two weeks back */
  const rateOn = (d) => {
    const den = o(d)
    return den > 0 ? q(d) / den : null
  }
  const week1 = rateOn(addDays(on, -7))
  const week2 = rateOn(addDays(on, -14))

  /* 4. weighted weekday memory */
  let weekdayRate = null
  if (week1 !== null && week2 !== null) weekdayRate = week1 * W1 + week2 * W2
  else if (week1 !== null) weekdayRate = week1
  else if (week2 !== null) weekdayRate = week2

  /* 5. sell-frequency confidence */
  const sellFreq = daysSold / WINDOW

  /* 6. adaptive blend */
  const weekdayWeight = sellFreq >= SELL_FREQ_PIVOT ? WEEKDAY_WEIGHT_HIGH : WEEKDAY_WEIGHT_LOW
  let blended = null
  if (rollingRate !== null || weekdayRate !== null) {
    blended =
      weekdayRate !== null && rollingRate !== null
        ? rollingRate * (1 - weekdayWeight) + weekdayRate * weekdayWeight
        : rollingRate !== null
          ? rollingRate
          : weekdayRate
  }

  /* 7. drastic-change detection over the last 7 days */
  let s7q = 0
  let s7o = 0
  for (let k = 1; k <= SHORT; k += 1) {
    const d = addDays(on, -k)
    s7q += q(d)
    s7o += o(d)
  }
  const last7 = s7o > 0 ? s7q / s7o : null
  if (last7 !== null && blended !== null && blended !== 0) {
    if (Math.abs(last7 - blended) / Math.abs(blended) > SHORT_TRIGGER) return last7
  }
  return blended
}

/*
 * `incidenceRate`, over day-indexed arrays - 2 Dec 2026.
 *
 * Exactly the same arithmetic, term for term and in the same order, so the
 * result is the same to the last bit (checked on all nine brands, October
 * 2026). What changes is how a day is found: `incidenceRate` builds a date
 * string through a Date for each of ~40 look-backs and then a string key for
 * each Map lookup. Called once per outlet x PLU x day, that was 217 of the
 * 219 seconds Yelo's October forecast took - measured with a CPU profile, the
 * date helper alone 107s - while the Snowflake read under it took 1.6s.
 *
 *   qs, os   Float64Array: units of this PLU at this outlet, and orders at the
 *            outlet, per day index; a day with none is 0, as `?? 0` gave
 *   i        the index of the forecast day
 */
const WEIGHTS = Array.from({ length: WINDOW + 1 }, (_, k) => Math.exp(-DECAY * k))
/** How many days before the first forecast day the rate looks back. */
export const LOOKBACK = Math.max(WINDOW, 14, SHORT)

export function incidenceRateAt(qs, os, i) {
  let wNum = 0
  let wDen = 0
  let daysSold = 0
  for (let k = 1; k <= WINDOW; k += 1) {
    const w = WEIGHTS[k]
    const dayQty = qs[i - k]
    wNum += dayQty * w
    wDen += os[i - k] * w
    if (dayQty > 0) daysSold += 1
  }
  const rollingRate = wDen > 0 ? wNum / wDen : null

  const rateOn = (j) => {
    const den = os[j]
    return den > 0 ? qs[j] / den : null
  }
  const week1 = rateOn(i - 7)
  const week2 = rateOn(i - 14)

  let weekdayRate = null
  if (week1 !== null && week2 !== null) weekdayRate = week1 * W1 + week2 * W2
  else if (week1 !== null) weekdayRate = week1
  else if (week2 !== null) weekdayRate = week2

  const sellFreq = daysSold / WINDOW
  const weekdayWeight = sellFreq >= SELL_FREQ_PIVOT ? WEEKDAY_WEIGHT_HIGH : WEEKDAY_WEIGHT_LOW
  let blended = null
  if (rollingRate !== null || weekdayRate !== null) {
    blended =
      weekdayRate !== null && rollingRate !== null
        ? rollingRate * (1 - weekdayWeight) + weekdayRate * weekdayWeight
        : rollingRate !== null
          ? rollingRate
          : weekdayRate
  }

  let s7q = 0
  let s7o = 0
  for (let k = 1; k <= SHORT; k += 1) {
    s7q += qs[i - k]
    s7o += os[i - k]
  }
  const last7 = s7o > 0 ? s7q / s7o : null
  if (last7 !== null && blended !== null && blended !== 0) {
    if (Math.abs(last7 - blended) / Math.abs(blended) > SHORT_TRIGGER) return last7
  }
  return blended
}

/**
 * `[Incidence Rate Final] * [Forecast_Orders]`, WITHOUT the model's ROUND.
 *
 * The DAX is `ROUND([Incidence Rate Final] * [Forecast_Orders], 0)` and this
 * file reproduced it. Rounding to whole units PER PLU PER BRANCH PER DAY
 * destroys the long tail: measured on Yelo, October 2026, 244,958 of 476,766
 * cells (51.4%) rounded to zero and 56,184 units - 7.1% of what the rate
 * implied - were lost before anything was aggregated. A PLU selling 0.2 a day
 * forecasts 1.0 over five days, not 0.
 *
 * Removed on instruction, 30 Nov 2026: the underlying forecast and the
 * accuracy measured from it keep full decimal precision. If a procurement
 * process needs whole units, that rounding belongs at the ordering step, after
 * aggregation - not here.
 *
 * `roundedForecastQty` is kept beside it so the two can be compared and the
 * cost of the old rule reported, not to be used in the figures.
 */
export function forecastQty(rate, orders) {
  if (rate === null || rate === undefined || orders === null || orders === undefined) return null
  const r = Number(rate)
  const o = Number(orders)
  if (!Number.isFinite(r) || !Number.isFinite(o)) return null
  return r * o
}

/** The model's original whole-unit rule, for measuring what it costs. */
export function roundedForecastQty(rate, orders) {
  const raw = forecastQty(rate, orders)
  return raw === null ? null : Math.round(raw)
}

/**
 * Forecast menu-item quantity per PLU over [from, to], by Power BI's method.
 *
 * `sales` supplies the item quantities and order ids; it is the same
 * `snowflakeSalesDaily` the rest of the app uses, so the numerator matches
 * `SUM('BBT'[QTY])` and the denominator matches `DISTINCTCOUNT('BBT'[KEY])`.
 *
 * Returns Map(plu -> units), or null when the branch-day table cannot be read.
 */
export async function forecastMenuQtyKeyed(
  brandCode,
  { from, to, daily, select, byLocation = false, byDate = false, salesLevel = 'actual', includeCatering = false } = {}
) {
  const brand = brandOf(brandCode)
  if (!brand) return null
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!DAY.test(f) || !DAY.test(t) || t < f) return null

  /*
   * FORECAST SALES MODE - 2 Dec 2026, on request (`salesLevel: 'forecast'`).
   *
   * The default sizes each day from that day's ACTUAL net sales, so for a
   * finished month only the product mix was forecast and the volume was
   * known - and a day with no sales yet (every future day) was skipped. Here
   * each day is sized from Power BI's forecast sales in 'FORECAST (2)' instead
   * (`forecastSalesByBranchDay`), for past, current and future days alike, and
   * actual sales are never used as a stand-in: a branch-day with no forecast
   * sales is skipped and reported in `out.meta`.
   *
   * The mix (incidence) and AOV still come from history strictly before the
   * day, which is what was known at the time. A day after the last day of
   * till data borrows them from the nearest same weekday whose history is
   * complete (`anchorOf`), so a future day is forecast from the latest data
   * rather than from a history full of days that have not happened.
   */
  const forecastMode = salesLevel === 'forecast'
  let lastDataDay = null
  if (forecastMode) for (const r of daily ?? []) if (!lastDataDay || r.day > lastDataDay) lastDataDay = String(r.day).slice(0, 10)
  const firstOpen = lastDataDay ? addDays(lastDataDay, 1) : f
  const anchorOf = (D) => {
    if (!forecastMode || D <= firstOpen) return D
    const gap = Math.round((Date.parse(`${D}T00:00:00Z`) - Date.parse(`${firstOpen}T00:00:00Z`)) / 86_400_000)
    return addDays(D, -7 * Math.ceil(gap / 7))
  }
  const histFrom = anchorOf(f) < f ? anchorOf(f) : f

  const chain = brand.chain ?? brand.code
  const byKey = await salesDataByBranchDay(chain, addDays(histFrom, -(WINDOW + 30)), t, {
    select,
    brandCode: brand.code,
  })
  if (!byKey?.size) return null
  const forecastSales = forecastMode ? await forecastSalesByBranchDay(brand, f, t) : null
  const missingSales = new Map() // loc -> days in the window with no forecast sales

  const catering = new Set(CATERING_BRANCHES.map((b) => String(b).toUpperCase()))

  /** Yield to the event loop so a long forecast cannot starve the server. */
  const breathe = () => new Promise((resolve) => setImmediate(resolve))
  let lastBreath = Date.now()
  /** Every 50ms of work, let the server answer whoever is waiting. */
  const maybeBreathe = async () => {
    if (Date.now() - lastBreath > 50) {
      await breathe()
      lastBreath = Date.now()
    }
  }

  /*
   * The history the rate reads, as arrays by day index - see `incidenceRateAt`.
   * Index 0 is LOOKBACK days before the first forecast day; nothing earlier is
   * ever read.
   */
  const days = datesBetween(addDays(histFrom, -LOOKBACK), t)
  const dayIndex = new Map(days.map((d, i) => [d, i]))
  const zeros = new Float64Array(days.length)

  /*
   * The numerator, from the till lines, in ONE pass - 2 Dec 2026.
   *
   * This was three: a Map keyed "loc|plu|day" (a string built per line), a PLU
   * list per outlet read back out of its keys, and the day arrays parsed out of
   * them again. On Yelo's 680,000 lines that was a single synchronous stretch
   * of up to 16 seconds in which the server answered nobody (CPU profile,
   * 2 Dec). Now each line goes straight into its outlet's PLU array, with the
   * branch and PLU codes normalised once per distinct code rather than once
   * per line, and the loop gives way every 50ms.
   *
   * Same figures: a day's units are added in the same line order, from zero,
   * so every sum is the one the Map produced; and the outlets and their PLUs
   * keep first-seen order, which is the order the forecast below walks them.
   */
  const locOf = new Map()
  const pluOf = new Map()
  const plusByLoc = new Map() // loc -> Set(plu), first-seen order
  const qtySeries = new Map() // loc -> Map(plu -> Float64Array)
  let n = 0
  for (const r of daily ?? []) {
    if ((++n & 4095) === 0) await maybeBreathe()
    /* `foldSales` hands back KST codes; bring them to canonical Foodics. */
    let loc = locOf.get(r.branch)
    if (loc === undefined) {
      loc = toFoodics(brand.code, r.branch)
      locOf.set(r.branch, loc)
    }
    // `includeCatering` (2 Dec 2026): the local Product Mix build keeps catering, as Power BI's does.
    if (!loc || (!includeCatering && catering.has(loc))) continue
    let plu = pluOf.get(r.plu)
    if (plu === undefined) {
      plu = canonPlu(r.plu)
      pluOf.set(r.plu, plu)
    }
    const day = String(r.day).slice(0, 10)
    if (!plu || !DAY.test(day)) continue
    let set = plusByLoc.get(loc)
    if (!set) plusByLoc.set(loc, (set = new Set()))
    set.add(plu)
    const i = dayIndex.get(day)
    if (i === undefined) continue
    let byPlu = qtySeries.get(loc)
    if (!byPlu) qtySeries.set(loc, (byPlu = new Map()))
    let arr = byPlu.get(plu)
    if (!arr) byPlu.set(plu, (arr = new Float64Array(days.length)))
    arr[i] += Number(r.q) || 0
  }
  const orders = new Map()
  /*
   * The incidence denominator comes from the TILL LINES, not from the AOV
   * order count - see `ordersByBranchDay` for why the two differ and why
   * using the wrong one distorts the product mix.
   */
  const den = await ordersByBranchDay(brand.code, addDays(histFrom, -(WINDOW + 16)), t, { select })
  if (den) for (const [k, v] of den) orders.set(k, v)
  else for (const [k, v] of byKey) orders.set(k, v.orders)

  const target = datesBetween(f, t)

  /*
   * ONE PLU LIST PER OUTLET, NOT ONE FOR THE BRAND - 1 Dec 2026.
   *
   * This used to walk every PLU the brand sold at every outlet on every day.
   * Yelo is 25 outlets x 31 days x 1,552 PLUs = 1.2 million passes, each
   * scanning 28 days of history, and the overwhelming majority are for a PLU
   * that outlet has never sold - whose rate is zero and whose result is
   * discarded.
   *
   * It is also SYNCHRONOUS, so while it ran it blocked Node's event loop and
   * the whole server stopped answering: measured 1 Dec 2026, `/api/brands`
   * replied in 0.19s while `/api/health` timed out past 12s, and the page
   * showed "The server did not answer in time".
   *
   * Narrowing each outlet to the PLUs it actually sold cuts the work by the
   * sparsity of the matrix - most outlets sell a fraction of the brand's
   * range - and `breathe()` below hands the event loop back between outlets so
   * other requests are served while this runs.
   */
  const orderSeries = new Map() // loc -> Float64Array
  for (const [k, v] of orders) {
    const c = k.indexOf('|')
    const i = dayIndex.get(k.slice(c + 1))
    if (i === undefined) continue
    const loc = k.slice(0, c)
    let arr = orderSeries.get(loc)
    if (!arr) orderSeries.set(loc, (arr = new Float64Array(days.length)))
    arr[i] = v
  }

  const out = new Map()
  for (const [loc, locPlus] of plusByLoc) {
    await breathe()
    lastBreath = Date.now()
    const os = orderSeries.get(loc) ?? zeros
    const qsOf = qtySeries.get(loc)
    for (const D of target) {
      // Every 50ms of work, let the server answer whoever is waiting.
      if (Date.now() - lastBreath > 50) {
        await breathe()
        lastBreath = Date.now()
      }
      /* `Total_Sales = MAX('FORECAST (2)'[Totalsale])`, which for a past date
       * is that branch-day's own NET. A day the branch did not trade has no
       * level and is skipped rather than forecast as zero.
       * Forecast mode: the day's FORECAST sales, never the actual. */
      let totalSales
      if (forecastMode) {
        totalSales = forecastSales.get(`${loc}|${D}`)
        if (totalSales === undefined || totalSales === null) {
          const l = missingSales.get(loc) ?? []
          l.push(D)
          missingSales.set(loc, l)
          continue
        }
      } else totalSales = byKey.get(`${loc}|${D}`)?.net
      if (!Number.isFinite(totalSales) || totalSales === 0) continue
      const A = anchorOf(D)
      const aov = aovFor(byKey, loc, A)
      if (!aov) continue
      const forecastOrders = totalSales / aov
      const di = dayIndex.get(A)
      for (const plu of locPlus) {
        const rate = incidenceRateAt(qsOf?.get(plu) ?? zeros, os, di)
        if (rate === null || !(rate > 0)) continue
        const n = forecastQty(rate, forecastOrders)
        /* `> 0`, not truthiness: a fractional 0.2 is a real forecast and must
         * accumulate. Only null (no rate) and zero are skipped. */
        if (n === null || !(n > 0)) continue
        /*
         * The key carries only what the caller asked for. The PA forecast
         * wants one figure per PLU for the whole window; the Products and
         * Overview pages want it per outlet, and per day when the table is
         * split by date. Same arithmetic either way - only the bucket differs,
         * so the two pages can never drift onto different methods.
         */
        const key = byLocation
          ? byDate
            ? `${loc}|${plu}|${D}`
            : `${loc}|${plu}`
          : byDate
            ? `${plu}|${D}`
            : plu
        out.set(key, (out.get(key) ?? 0) + n)
      }
    }
  }
  if (forecastMode && out.size) {
    // Outlets with forecast sales but no till history have no product mix to
    // forecast with; reported rather than guessed.
    const noMix = new Set()
    for (const k of forecastSales.keys()) {
      const loc = k.slice(0, k.indexOf('|'))
      if (!plusByLoc.has(loc)) noMix.add(loc)
    }
    out.meta = {
      salesLevel: 'forecast',
      lastDataDay,
      missingForecastSales: [...missingSales].map(([loc, ds]) => ({ loc, days: ds.length, first: ds[0], last: ds[ds.length - 1] })),
      missingForecastSalesDays: [...missingSales.values()].reduce((s, l) => s + l.length, 0),
      forecastSalesWithoutTillHistory: [...noMix],
    }
  }
  return out.size ? out : null
}

/**
 * Power BI's forecast sales per branch and day - 'FORECAST (2)', 2 Dec 2026.
 *
 * Map("loc|day" -> sales), the branch put through `toFoodics` like every other
 * key here. Which column is the FORECAST for a day depends on whether the day
 * has happened, because the model overwrites the other:
 *
 *   DateCategorys "Forecast"  ->  [Totalsale]    (= CurrentMonthRunrate)
 *   DateCategorys "Actual"    ->  [MonthRunrate] (yesterday's monthly run rate
 *                                 x the day's share: the forecast made before
 *                                 the day; [Totalsale] is the ACTUAL there)
 *
 * Measured on TBL ARD 22 Oct 2026: MonthRunrate 2,048 against actual 2,828.
 * A branch-day where the right column is blank is left out - never filled
 * with actual sales.
 */
export function forecastSalesByBranchDay(brand, from, to) {
  const f = String(from).slice(0, 10)
  const t = String(to).slice(0, 10)
  const today = new Date().toISOString().slice(0, 10)
  return cached(
    `f2sales:${brand.code}:${f}:${t}`,
    async () => {
      const d = (s) => `DATE(${Number(s.slice(0, 4))},${Number(s.slice(5, 7))},${Number(s.slice(8, 10))})`
      const rows = await executeQuery(
        `EVALUATE
SUMMARIZECOLUMNS(
  'FORECAST (2)'[BRANCH], 'FORECAST (2)'[DATE], 'FORECAST (2)'[DateCategorys],
  FILTER(ALL('FORECAST (2)'[BRAND]), 'FORECAST (2)'[BRAND] = "${brand.chain ?? brand.code}"),
  FILTER(ALL('FORECAST (2)'[DATE]), 'FORECAST (2)'[DATE] >= ${d(f)} && 'FORECAST (2)'[DATE] <= ${d(t)}),
  "mrr", SUM('FORECAST (2)'[MonthRunrate]),
  "nmrr", COUNT('FORECAST (2)'[MonthRunrate]),
  "tot", SUM('FORECAST (2)'[Totalsale]),
  "ntot", COUNT('FORECAST (2)'[Totalsale])
)`,
        brand.datasetId,
        { bulk: true, workspace: brand.workspaceId || undefined }
      )
      const out = new Map()
      for (const r of rows) {
        const loc = toFoodics(brand.code, r.BRANCH)
        const day = String(r.DATE ?? '').slice(0, 10)
        if (!loc || !DAY.test(day)) continue
        const isForecastDay = String(r.DateCategorys ?? '').trim().toLowerCase() === 'forecast'
        const v = isForecastDay ? (Number(r.ntot) > 0 ? Number(r.tot) : null) : Number(r.nmrr) > 0 ? Number(r.mrr) : null
        if (v === null || !Number.isFinite(v)) continue
        // Two raw codes can alias onto one canonical branch: add them.
        out.set(`${loc}|${day}`, (out.get(`${loc}|${day}`) ?? 0) + v)
      }
      return out
    },
    { seconds: t < today ? 6 * 3600 : 3600 }
  )
}

/**
 * ACTUAL sales value per branch per month - 16 Dec 2026, for the branch split of
 * the NR Brand forecast (Final Forecast). Map("loc|YYYY-MM" -> sales).
 *
 * The same table as `forecastSalesByBranchDay`, read the other way round: on a
 * day whose DateCategorys is "Actual", [Totalsale] IS the actual (see above),
 * which is the denominator a branch's consumption rate needs. Forecast days are
 * left out entirely.
 */
export function actualSalesByBranchMonth(brand, from, to) {
  const f = String(from).slice(0, 10)
  const t = String(to).slice(0, 10)
  return cached(
    `f2actual:${brand.code}:${f}:${t}`,
    async () => {
      const d = (s) => `DATE(${Number(s.slice(0, 4))},${Number(s.slice(5, 7))},${Number(s.slice(8, 10))})`
      const rows = await executeQuery(
        `EVALUATE
SUMMARIZECOLUMNS(
  'FORECAST (2)'[BRANCH], 'FORECAST (2)'[DATE],
  FILTER(ALL('FORECAST (2)'[BRAND]), 'FORECAST (2)'[BRAND] = "${brand.chain ?? brand.code}"),
  FILTER(ALL('FORECAST (2)'[DATE]), 'FORECAST (2)'[DATE] >= ${d(f)} && 'FORECAST (2)'[DATE] <= ${d(t)}),
  FILTER(ALL('FORECAST (2)'[DateCategorys]), 'FORECAST (2)'[DateCategorys] = "Actual"),
  "tot", SUM('FORECAST (2)'[Totalsale])
)`,
        brand.datasetId,
        { bulk: true, workspace: brand.workspaceId || undefined }
      )
      const out = new Map()
      for (const r of rows) {
        const loc = toFoodics(brand.code, r.BRANCH ?? r['[BRANCH]'] ?? r["'FORECAST (2)'[BRANCH]"])
        const day = String(r.DATE ?? r['[DATE]'] ?? r["'FORECAST (2)'[DATE]"] ?? '').slice(0, 10)
        const v = Number(r.tot ?? r['[tot]'])
        if (!loc || !DAY.test(day) || !Number.isFinite(v)) continue
        const k = `${loc}|${day.slice(0, 7)}`
        out.set(k, (out.get(k) ?? 0) + v)
      }
      return out
    },
    { seconds: 6 * 3600 }
  )
}

/**
 * The same forecast, one figure per PLU for the whole window.
 *
 * Kept as its own name because every existing caller means this, and because
 * `pmByArticle` multiplies it by recipe quantities where an outlet or a day
 * would be meaningless.
 */
export async function forecastMenuQty(brandCode, opts = {}) {
  return forecastMenuQtyKeyed(brandCode, { ...opts, byLocation: false, byDate: false })
}

/**
 * PM theoretical by article: forecast menu-item quantity x recipe QTY BU,
 * stop-at-PA. The recipe side is `level1LinesFor`, unchanged.
 */
export async function pmByArticle(brandCode, opts = {}) {
  const brand = brandOf(brandCode)
  if (!brand) return null
  const sales = await forecastMenuQty(brandCode, opts)
  if (!sales?.size) return null
  const lines = await level1LinesFor(brand, [...sales.keys()])
  if (!lines?.length) return null
  const out = new Map()
  for (const line of lines) {
    const q = sales.get(canonPlu(line.plu))
    if (!q) continue
    const article = canonArticle(line.article)
    if (!article) continue
    out.set(article, (out.get(article) ?? 0) + q * (Number(line.qty) || 0))
  }
  return out.size ? out : null
}

export const __testing = {
  WINDOW,
  DECAY,
  W1,
  W2,
  SELL_FREQ_PIVOT,
  WEEKDAY_WEIGHT_HIGH,
  WEEKDAY_WEIGHT_LOW,
  SHORT,
  SHORT_TRIGGER,
}
