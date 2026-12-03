import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { needsYearForecast } from './futureYear.js'

const here = dirname(fileURLToPath(import.meta.url))
const route = readFileSync(join(here, '..', 'routes', 'api.js'), 'utf8')

/*
 * WHAT THESE TESTS ARE FOR
 *
 * Not the arithmetic - yearForecastStore.test.js covers that. These hold the
 * SHAPE of the fix in place: a future-year window must be decided in the route,
 * because on 3 Dec 2026 the production server was running a preserved copy of
 * the data layer that never carried the gate, and the symptom was silence -
 * 200 with an empty table and no message anywhere.
 */

test('the route decides a future year itself, not through data', () => {
  assert.match(
    route,
    /import \{[^}]*\bneedsYearForecast\b[^}]*\} from '\.\.\/insights\/futureYear\.js'/s,
    'routes/api.js must import the gate from insights/futureYear.js'
  )
  assert.match(route, /futureYearProductRows\(/, 'the Products route must call futureYearProductRows')
  assert.match(
    route,
    /futureYearComponentRows\(/,
    'the component route must call futureYearComponentRows'
  )
})

test('no product or component read for a future year falls through to data', () => {
  // Every data.productLevel / data.componentLevel call must sit on the false
  // branch of a needsYearForecast test, or behind one.
  for (const call of ['data.productLevel(f, ds, grain)', 'data.componentLevel(f, ds, grain)']) {
    const at = route.indexOf(call)
    assert.notEqual(at, -1, `expected ${call} to still exist`)
    const before = route.slice(Math.max(0, at - 1200), at)
    assert.match(
      before,
      /needsYearForecast\(/,
      `${call} must be guarded by needsYearForecast within the same block`
    )
  }
})

test('needsYearForecast is pure and leaves the current year alone', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  assert.equal(needsYearForecast({ dateFrom: '2026-01-01', dateTo: '2026-12-31' }, now), false)
  assert.equal(needsYearForecast({ dateFrom: '2026-12-01', dateTo: '2026-12-31' }, now), false)
  assert.equal(needsYearForecast({ dateFrom: '2027-01-01', dateTo: '2027-01-31' }, now), true)
  assert.equal(needsYearForecast({ dateFrom: '2028-01-01', dateTo: '2028-01-31' }, now), true)
  // A window straddling two years is not a planned year.
  assert.equal(needsYearForecast({ dateFrom: '2026-12-01', dateTo: '2027-01-31' }, now), false)
  // Nothing usable in, nothing claimed.
  assert.equal(needsYearForecast({ dateFrom: '', dateTo: '' }, now), false)
  assert.equal(needsYearForecast({}, now), false)
})

test('every exit for a future year is rows or a throw - never an empty table', () => {
  const src = readFileSync(join(here, 'futureYear.js'), 'utf8')
  // The coverage check refuses rather than returning false.
  assert.match(src, /if \(!covers\) throw unavailable\(/)
  // An empty product build is a failure, not an answer.
  assert.match(src, /rows\.length === 0[\s\S]{0,120}throw unavailable\(/)
  // Nothing swallows an error into a default value.
  assert.doesNotMatch(src, /catch[\s\S]{0,40}return \[\]/)
  assert.doesNotMatch(src, /\.catch\(\(\) => \[\]\)/)
})

test('a thrown refusal carries a status and names the year', () => {
  const src = readFileSync(join(here, 'futureYear.js'), 'utf8')
  assert.match(src, /e\.status = e\.status \?\? 503/)
  assert.match(src, /yearForecastUnavailable\(code, f\)/)
})

test('the Products cards are derived from the rows shown, not fetched separately', () => {
  assert.match(route, /kpis = kpisFromRows\(modelRows\)/)
})

/*
 * THE OVERVIEW'S OWN TRAP - 3 Dec 2026.
 *
 * The summary route widens the window to cover the previous month in one
 * query. For January 2027 that window runs 2026-12-01..2027-01-31, which spans
 * two calendar years, and `needsYearForecast` refuses a straddling window - so
 * the gate did not fire, Power BI answered, and the Overview read zero beside a
 * Products page showing 703,088 for the same brand and window.
 */
test('a planned year is never widened into the year before it', () => {
  assert.match(
    route,
    /const spanning = prevFilters && !future \? \{ \.\.\.f, dateFrom: prevFilters\.dateFrom \} : f/,
    'the summary route must drop the spanning window for a planned year'
  )
})

test('needsYearForecast still refuses a window that straddles two years', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  // This is the shape the summary route used to build. It must stay false -
  // half of it is a year the store does not cover - which is why the route
  // has to avoid building it rather than the gate having to accept it.
  assert.equal(needsYearForecast({ dateFrom: '2026-12-01', dateTo: '2027-01-31' }, now), false)
})

test('the Overview reads a planned year from the forecast store', () => {
  for (const fn of ['futureYearTrendRows(', 'futureYearLocationRows(', 'futureYearTopProducts(']) {
    assert.ok(route.includes(fn), `the summary route must call ${fn}`)
  }
})
