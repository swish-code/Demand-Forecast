import {
  needsYearForecast,
  yearForecastCovers,
  yearForecastProductRows,
  yearForecastComponentRows,
  yearForecastTrendRows,
  yearForecastLocationRows,
  yearForecastUnavailable,
} from './yearForecast.js'

/**
 * The year gate, applied where it cannot be bypassed - 3 Dec 2026.
 *
 * WHY THIS EXISTS AT ALL, WHEN data/sources.js ALREADY DOES IT
 *
 * It is the same decision, made a second time, one layer further out. The
 * duplication is deliberate and the reason is a deployment fault that took a
 * day to find:
 *
 *   The deploy console reports webapp/server/data/index.js as "edited directly
 *   on the server" and preserves it through every install. The gate lives in
 *   that file, so production kept answering 2027 from Power BI - whose product
 *   table ends on 31 Dec of the current year - and Power BI answers a future
 *   year with an EMPTY TABLE AND NO ERROR. git was current, the Snowflake
 *   store was built and covered 2026-12-02 to 2027-12-31, /api/year-forecast
 *   listed all nine brands, and the page still showed nothing.
 *
 * Routes, by contrast, demonstrably reach that server: /api/year-forecast was
 * added in the same commit as the gate and answers there. So the gate is
 * applied in the route as well, through this module, and a future-year window
 * can no longer be served by anything except the forecast store.
 *
 * WHEN THE DEPLOYMENT FAULT IS FIXED, THIS STAYS. Two layers answering the
 * same question the same way cost one `await` on windows that are almost
 * always the current year - `needsYearForecast` is pure and returns false
 * without touching Snowflake - and they remove a whole class of silence.
 *
 * NOTHING HERE RETURNS AN EMPTY ANSWER FOR A FUTURE YEAR.
 *
 * That is the single rule. Every exit is rows, or a throw carrying a sentence
 * that says which brand, which year, and why - because the fault this replaces
 * was not a wrong number, it was no number and no message.
 */

/** Does this window have to come from the next-year forecast? */
export { needsYearForecast }

/**
 * Turn anything thrown underneath into one sentence a reader can act on.
 *
 * A Snowflake outage, a missing build and a bad credential all arrive here as
 * different exceptions, and all three mean the same thing to whoever picked
 * the dates: this year cannot be answered yet. The underlying message is kept
 * - trimmed - because it is the only thing that tells an administrator which
 * of the three it was.
 */
function unavailable(code, f, err) {
  const e = yearForecastUnavailable(code, f)
  if (err) e.message += ` (${String(err?.message ?? err).slice(0, 160)})`
  e.status = e.status ?? 503
  e.futureYear = true
  return e
}

/**
 * Is the window inside a published build?
 *
 * Throws rather than returning false: there is no second source for a future
 * year, so "no" and "cannot tell" have the same consequence and must read the
 * same way on the page.
 */
async function mustCover(code, f) {
  let covers = false
  try {
    covers = await yearForecastCovers(code, f)
  } catch (err) {
    throw unavailable(code, f, err)
  }
  if (!covers) throw unavailable(code, f, null)
}

/**
 * Product rows for a future-year window.
 *
 * An empty result is treated as a failure, not as an answer. A covered window
 * with no rows means the build is present but unusable - a half-written build,
 * a retired BUILD_ID, a brand whose rates never landed - and reporting zero
 * units for a brand that sells millions is exactly the silence this module
 * exists to end.
 */
export async function futureYearProductRows(code, f, grain = {}) {
  await mustCover(code, f)
  let rows
  try {
    rows = await yearForecastProductRows(code, f, grain)
  } catch (err) {
    throw unavailable(code, f, err)
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw unavailable(code, f, 'the build holds no rows for this window')
  }
  return rows
}

/**
 * Component (recipe) rows for a future-year window.
 *
 * Empty is allowed here and only here: a brand can genuinely have no recipe
 * coverage for a window while its products are forecast normally, and refusing
 * that would take Stock Article's non-recipe rows down with it. The coverage
 * check above still has to pass, so a missing BUILD is still an error.
 */
export async function futureYearComponentRows(code, f, grain = {}) {
  await mustCover(code, f)
  try {
    return await yearForecastComponentRows(code, f, grain)
  } catch (err) {
    throw unavailable(code, f, err)
  }
}

/**
 * The Overview's trend line for a future-year window.
 *
 * One row a day, `Actual_Qty` zero because nothing has sold in a year that has
 * not happened. Empty is a failure here for the same reason it is for products:
 * a covered build that yields no days is a broken build, and a flat line at
 * zero beside a Products page showing millions is exactly the disagreement
 * this whole module exists to prevent.
 */
export async function futureYearTrendRows(code, f) {
  await mustCover(code, f)
  let rows
  try {
    rows = await yearForecastTrendRows(code, f)
  } catch (err) {
    throw unavailable(code, f, err)
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw unavailable(code, f, 'the build holds no days for this window')
  }
  return rows
}

/** The Overview's branch bars for a future-year window. */
export async function futureYearLocationRows(code, f) {
  await mustCover(code, f)
  try {
    return await yearForecastLocationRows(code, f)
  } catch (err) {
    throw unavailable(code, f, err)
  }
}

/**
 * The Overview's product list, summed from the rows the Products page shows.
 *
 * Not a second query. The model's own list groups by product name over the
 * same forecast, so building it here from `futureYearProductRows` keeps the
 * card and the page on one set of figures by construction - the disagreement
 * the Accuracy card was changed to avoid in the first place.
 *
 * Ordered by forecast rather than by actual, because in a planned year every
 * actual is zero and ordering by it would return the list in whatever order
 * the store happened to produce.
 */
export async function futureYearTopProducts(code, f, top = 0) {
  const rows = await futureYearProductRows(code, f)
  const byName = new Map()
  for (const r of rows) {
    const name = r.ProductName_Fixed_Option ?? ''
    byName.set(name, (byName.get(name) ?? 0) + (Number(r.Forecast_Qty) || 0))
  }
  const out = [...byName]
    .map(([ProductName_Fixed_Option, Forecast_Qty]) => ({
      ProductName_Fixed_Option,
      Actual_Qty: 0,
      Forecast_Qty,
    }))
    .sort((a, b) => b.Forecast_Qty - a.Forecast_Qty)
  return Number(top) > 0 ? out.slice(0, Number(top)) : out
}

/** The Products page's cards, from the rows it is already showing. */
export function kpisFromRows(rows) {
  const forecast = rows.reduce((n, r) => n + (Number(r.Forecast_Qty) || 0), 0)
  return {
    Actual_Qty: 0,
    Forecast_Qty: forecast,
    Variance_Qty: -forecast,
    Variance_Pct: forecast ? -1 : 0,
    Forecast_Accuracy: 0,
  }
}
