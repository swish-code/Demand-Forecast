/**
 * The Products/Overview forecast restatement.
 *
 * The pure halves are tested directly; the read itself needs Snowflake and is
 * covered by the structural checks at the bottom, which pin the properties a
 * wrong wiring would quietly break.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { keyFor, restate, HISTORY_DAYS } from './productForecast.js'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, 'productForecast.js'), 'utf8')
const route = readFileSync(join(here, '..', 'routes', 'api.js'), 'utf8')
const method = readFileSync(join(here, 'powerbiMethod.js'), 'utf8')

test('the key carries exactly what the grain asks for', () => {
  const r = { location: 'FHL', plu: '1003017', date: '2026-10-05' }
  assert.equal(keyFor(r, {}), '1003017')
  assert.equal(keyFor(r, { location: true }), 'FHL|1003017')
  assert.equal(keyFor(r, { date: true }), '1003017|2026-10-05')
  assert.equal(keyFor(r, { location: true, date: true }), 'FHL|1003017|2026-10-05')
})

test('a key the grain cannot complete is null, never a partial match', () => {
  /*
   * A row with no branch, asked for at branch grain, must not fall through to
   * the brand-wide bucket - that would hand one branch the whole chain's
   * forecast.
   */
  assert.equal(keyFor({ location: '', plu: '123' }, { location: true }), null)
  assert.equal(keyFor({ location: 'FHL', plu: '', date: '2026-10-05' }, { location: true }), null)
  assert.equal(keyFor({ location: 'FHL', plu: '123', date: '' }, { date: true }), null)
})

test('branch codes are matched upper case, as the forecast emits them', () => {
  assert.equal(keyFor({ location: 'fhl', plu: '1003017' }, { location: true }), 'FHL|1003017')
})

test('restating carries the variance with it', () => {
  const out = restate({ Actual_Qty: 1100, Forecast_Qty: 0, Variance_Qty: 1100 }, 1092)
  assert.equal(out.Forecast_Qty, 1092)
  assert.equal(out.Variance_Qty, 8)
  assert.ok(Math.abs(out.Variance_Pct - 8 / 1092) < 1e-12)
})

test('a zero forecast gives no percentage rather than Infinity', () => {
  assert.equal(restate({ Actual_Qty: 10, Forecast_Qty: 5 }, 0).Variance_Pct, null)
  assert.equal(restate({ Actual_Qty: null, Forecast_Qty: 5 }, 12).Variance_Pct, null)
})

test('ACTUALS ARE NEVER TOUCHED', () => {
  /*
   * The whole change is to the forecast half. If a restatement could move
   * Actual_Qty, the page would be scoring a forecast against a number this
   * module invented.
   */
  const row = { Actual_Qty: 1100, Forecast_Qty: 0, CHAINID: 'YP', LocationID: 'FHL' }
  const out = restate(row, 1092)
  assert.equal(out.Actual_Qty, 1100)
  assert.equal(out.CHAINID, 'YP')
  assert.equal(out.LocationID, 'FHL')
})

test('a row the method has no bucket for keeps the model figure', () => {
  // `undefined` means no opinion; zeroing it would invent a total miss.
  assert.match(source, /if \(v === undefined\) return r/)
})

test('the sales read cannot escape as a synchronous throw', () => {
  /*
   * `snowflakeSalesDaily` is NOT async and throws for a brand that is not in
   * SNOWFLAKE_SALES. A bare `.catch()` never sees that - the trap that failed
   * the Production page outright on 30 Nov 2026.
   */
  assert.match(source, /Promise\.resolve\(\)\s*\n?\s*\.then\(\(\) => snowflakeSalesDaily/)
})

test('enough history is read for the method to have an opinion', () => {
  // 28-day window plus the weekday memory behind it.
  assert.ok(HISTORY_DAYS >= 42, `${HISTORY_DAYS} days is short of the 28-day window plus memory`)
})

test('both pages restate from the SAME helper', () => {
  /*
   * The Overview's accuracy card and the Products table must not sit on two
   * different forecasts for one brand - the exact disagreement the route's own
   * comment was written about.
   */
  const uses = route.match(/withMethodForecast\(/g) ?? []
  assert.ok(uses.length >= 2, `expected both routes to restate, found ${uses.length}`)
  assert.match(route, /import \{[^}]*\bwithMethodForecast\b[^}]*\} from '\.\.\/insights\/productForecast\.js'/)
})

test('the Overview scores the restated rows, not the originals', () => {
  // The bug this guards: restating into a new name and then looping the old one.
  assert.match(route, /for \(const r of productRowsM \?\? \[\]\) \{/)
})

test('the keyed forecast and the PA forecast are ONE implementation', () => {
  /*
   * `forecastMenuQty` must delegate. Two copies of this loop would drift, and
   * the Products page and the PA forecast would stop agreeing about a method
   * that is supposed to be the same one.
   */
  assert.match(method, /export async function forecastMenuQty\(brandCode, opts = \{\}\) \{\s*\n\s*return forecastMenuQtyKeyed\(/)
})

test('the branch list falls back when a window holds no rows', () => {
  /*
   * A branch is not a property of the selected dates. January 2027 has no
   * rows in the model, and the dropdown read "No values available".
   */
  const live = readFileSync(join(here, '..', 'data', 'powerbi.js'), 'utf8')
  assert.match(live, /if \(dated\?\.length\) return dated/)
  assert.match(live, /const \{ dateFrom, dateTo, \.\.\.undated \} = filters/)
})

test('the branch panel is restated too, and the route uses the restated rows', () => {
  /*
   * "By location" is its own aggregated query with no product column. Omitting
   * it is how FAH kept reading 0 on the Overview after the product rows were
   * already right.
   */
  assert.match(route, /withMethodForecastByLocation\(byLocation, brand, f\)/)
  assert.match(route, /byLocation: byLocationM/)
})

test('BOTH SIDES of the branch join go through toFoodics', () => {
  /*
   * The forecast emits canonical codes (Fahaheel is FHL); the page's rows carry
   * Forecast_Product_Table[LocationID], where it is FAH. Normalising only one
   * side leaves them in different alphabets and the branch silently misses -
   * the second time FAH read 0.
   */
  assert.match(source, /const loc = toFoodics\(brandCode, location\)/)
  assert.match(source, /byLoc\.get\(toFoodics\(brand\.code, r\.LocationID\)\)/)
})

test('the keyed forecast is cached, so one page load runs the loop once', () => {
  // The Overview asks for it twice - product rows and the branch panel.
  assert.match(source, /cached\(\s*\n?\s*`pmethod:/)
})
