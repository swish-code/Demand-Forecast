/**
 * The Products and Overview pages' forecast, by Power BI's method over the
 * tills - 1 Dec 2026, on request.
 *
 * WHY THE PAGE'S OWN FIGURE WAS REPLACED
 *
 * `Forecast_Product_Table[Total_Forecast_Qty]` is the model's own forecast, and
 * it is MISSING for outlets the model never forecast. Measured on Yelo,
 * October 2026, straight out of the model:
 *
 *   FAH   actual 36,128   forecast 0
 *   PC    actual  1,563   forecast 0
 *   ASM   actual    542   forecast 0
 *   MOD   actual    521   forecast 0
 *
 * The page was reporting those zeroes faithfully - Fahaheel is a real outlet
 * with real sales and the page showed no forecast for it at all, which read as
 * a fault in the page rather than a gap in the model.
 *
 * The tills have those outlets. Running the SAME method over them gives
 * Fahaheel 36,350 against an actual of 36,128 - 99.4% - and lifts the brand's
 * October total from 744,411 (92.9% against actual) to roughly 810,453
 * (~98.8%). Nothing about the method changes; only where its inputs come from.
 *
 * THE OUTLET CODES ARE THE WHOLE TRICK. Foodics calls Fahaheel `FAH` while the
 * forecast and seasonality tables - and the consumption file - call it `FHL`.
 * `toFoodics` holds that translation and is applied to the till side inside
 * `powerbiMethod`, so what comes back here is already in the forecast side's
 * code and lines up with `Forecast_Product_Table[LocationID]`.
 *
 * ACTUALS ARE NOT TOUCHED. Only `Forecast_Qty` is restated, and the two
 * variance fields derived from it, so the measured half of every row still
 * comes from the model it always came from.
 *
 * A BRAND THIS APP CANNOT READ FROM SNOWFLAKE KEEPS THE MODEL'S FIGURE. The
 * read throws synchronously for those, which is why the call below is wrapped
 * in `Promise.resolve().then(...)` rather than given a bare `.catch` - the same
 * trap that once failed the Production page outright.
 */
import { forecastMenuQtyKeyed, addDays, toFoodics } from './powerbiMethod.js'
import { snowflakeSalesDaily, canonPlu } from '../snowflake/foodicsSales.js'
import { cached } from '../cache.js'

/**
 * How much history the method needs before the window starts.
 *
 * 28 days of incidence plus two weeks of weekday memory, and the same 58 days
 * `forecastMenuQtyKeyed` already reads its branch-day levels over - so the two
 * halves of the calculation can never be given different history.
 */
export const HISTORY_DAYS = 58

/**
 * The key a row and a forecast bucket must agree on, given the grain.
 *
 * THE BRANCH CODE IS PUT THROUGH `toFoodics` ON THIS SIDE TOO. The forecast
 * emits canonical codes - Fahaheel is `FHL` there - while the page's rows
 * carry `Forecast_Product_Table[LocationID]`, where it is `FAH`. Normalising
 * only the till side leaves the two halves in different alphabets and the
 * branch silently fails to match, which is exactly how FAH kept reading 0
 * after the forecast behind it was already right.
 *
 * It is safe on every other code: the map only rewrites a code that is a KEY
 * in it, so `MOD`, `JHR` and `SBS` - which are the canonical side of their own
 * entries - pass through untouched.
 */
export function keyFor({ brandCode = null, location = null, plu = null, date = null }, grain = {}) {
  const p = canonPlu(plu)
  if (!p) return null
  const parts = []
  if (grain.location) {
    const loc = toFoodics(brandCode, location)
    if (!loc) return null
    parts.push(loc)
  }
  parts.push(p)
  if (grain.date) {
    const d = String(date ?? '').slice(0, 10)
    if (!d) return null
    parts.push(d)
  }
  return parts.join('|')
}

/** Variance restated from the new forecast, in the model's own two fields. */
export function restate(row, forecast) {
  /*
   * `Number(null)` is 0, not NaN, so a NULL actual would score as a total miss
   * against any forecast rather than as "nothing to compare". Tested.
   */
  const raw = row.Actual_Qty
  const actual = raw === null || raw === undefined || raw === '' ? NaN : Number(raw)
  const a = Number.isFinite(actual) ? actual : null
  return {
    ...row,
    Forecast_Qty: forecast,
    Variance_Qty: a === null || forecast === null ? null : a - forecast,
    /*
     * Against the FORECAST, which is what the column has always divided by -
     * restating the numerator and leaving the denominator alone would quietly
     * change what the percentage means.
     */
    Variance_Pct:
      a === null || forecast === null || forecast === 0 ? null : (a - forecast) / forecast,
  }
}

/**
 * `rows` with `Forecast_Qty` restated from the tills, where that is possible.
 *
 * Returns the rows unchanged when the brand's sales cannot be read, when the
 * window is not a plain date range, or when the method produces nothing - a
 * page that still shows the model's figure is strictly better than one showing
 * blanks, and the log says which it is.
 */
/**
 * The keyed forecast for one brand and window, CACHED.
 *
 * One Overview load asks for this twice - once for the product rows behind the
 * accuracy card, once for the branch panel - and the loop behind it is the one
 * that blocked the event loop on 1 Dec 2026 when it ran unnarrowed. Caching
 * means the second caller pays nothing, and `cached` drops the key on a
 * rejection so a failure is never held.
 */
export function methodForecast(brand, from, to, grain = {}) {
  const byLocation = Boolean(grain.location)
  const byDate = Boolean(grain.date)
  return cached(
    `pmethod:${brand.code}:${from}:${to}:${byLocation ? 'L' : ''}${byDate ? 'D' : ''}`,
    async () => {
      const daily = await Promise.resolve()
        .then(() => snowflakeSalesDaily(brand.code, addDays(from, -HISTORY_DAYS), to))
        .catch(() => null)
      if (!daily) return null
      return forecastMenuQtyKeyed(brand.code, { from, to, daily, byLocation, byDate })
    },
    { seconds: 3600 }
  )
}

/**
 * Per-branch totals, for the Overview's "By location" panel.
 *
 * That panel is its own aggregated query - it has no product column at all -
 * so the per-PLU buckets are summed here rather than matched row by row.
 */
export async function withMethodForecastByLocation(rows, brand, filters) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!Array.isArray(rows) || !rows.length || !from || !to) return rows
  if (from > new Date().toISOString().slice(0, 10)) return rows

  const forecast = await methodForecast(brand, from, to, { location: true }).catch((err) => {
    console.warn(`  [location-method] ${brand.code}: ${String(err.message).slice(0, 110)}`)
    return null
  })
  if (!forecast?.size) return rows

  const byLoc = new Map()
  for (const [k, v] of forecast) {
    const loc = k.slice(0, k.indexOf('|'))
    if (!loc) continue
    byLoc.set(loc, (byLoc.get(loc) ?? 0) + v)
  }
  let hit = 0
  const out = rows.map((r) => {
    // Through `toFoodics`, for the reason given on `keyFor`.
    const v = byLoc.get(toFoodics(brand.code, r.LocationID))
    if (v === undefined) return r
    hit += 1
    return restate(r, v)
  })
  console.log(`  [location-method] ${brand.code} ${from}..${to}: ${hit}/${rows.length} branches restated`)
  return out
}

export async function withMethodForecast(rows, brand, filters, grain = {}) {
  const from = String(filters?.dateFrom ?? '').slice(0, 10)
  const to = String(filters?.dateTo ?? '').slice(0, 10)
  if (!Array.isArray(rows) || !rows.length || !from || !to) return rows
  if (from > new Date().toISOString().slice(0, 10)) return rows

  const forecast = await methodForecast(brand, from, to, grain).catch((err) => {
    console.warn(`  [product-method] ${brand.code}: ${String(err.message).slice(0, 110)}`)
    return null
  })
  if (!forecast?.size) return rows

  let hit = 0
  const out = rows.map((r) => {
    const k = keyFor(
      { brandCode: brand.code, location: r.LocationID, plu: r.Clean_ItemID, date: r.Date },
      grain
    )
    const v = k === null ? undefined : forecast.get(k)
    /*
     * A row the method has no bucket for keeps the MODEL's forecast rather
     * than being zeroed. The method only forecasts a PLU an outlet has
     * actually sold inside the window; absent means "no opinion", and
     * replacing that with 0 would invent a total miss.
     */
    if (v === undefined) return r
    hit += 1
    return restate(r, v)
  })
  console.log(
    `  [product-method] ${brand.code} ${from}..${to}: ${hit}/${rows.length} rows restated` +
      ` from ${forecast.size} forecast buckets`
  )
  return out
}
