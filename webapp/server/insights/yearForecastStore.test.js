import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  unitQuerySql, updatedCount, newBuildId,
  RATE_COLS, ORDER_COLS, APPROVED_TABLES, LEGACY_BUILD,
} from './yearForecastStore.js'
import { needsYearForecast, rateRowsFrom, yearForecastUnavailable } from './yearForecast.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const read = (p) => fs.readFileSync(path.join(HERE, p), 'utf8')

/* --------------------------------------------------- which window is whose */

const win = (from, to) => ({ dateFrom: from, dateTo: to })
const DEC_2026 = new Date('2026-12-02T00:00:00Z')

test('a next-year window is the year forecast\'s', () => {
  assert.equal(needsYearForecast(win('2027-01-01', '2027-01-31'), DEC_2026), true)
  assert.equal(needsYearForecast(win('2027-12-01', '2027-12-31'), DEC_2026), true)
})

test('a current-year window is not, so 2026 never reaches Snowflake', () => {
  assert.equal(needsYearForecast(win('2026-01-01', '2026-12-31'), DEC_2026), false)
  assert.equal(needsYearForecast(win('2026-10-01', '2026-10-31'), DEC_2026), false)
})

test('a past year is not either', () => {
  assert.equal(needsYearForecast(win('2025-01-01', '2025-01-31'), DEC_2026), false)
})

test('a window straddling the year boundary is refused, not half-answered', () => {
  assert.equal(needsYearForecast(win('2026-12-15', '2027-01-15'), DEC_2026), false)
})

test('a missing or malformed window is nobody\'s', () => {
  assert.equal(needsYearForecast({}, DEC_2026), false)
  assert.equal(needsYearForecast(win('', ''), DEC_2026), false)
  assert.equal(needsYearForecast(win('2027-1-1', '2027-01-31'), DEC_2026), false)
})

test('it reads the year from the clock, so it needs no table to have loaded', () => {
  // The same window, asked in 2027: by then the model holds 2027 itself and the
  // ordinary path is right again.
  assert.equal(needsYearForecast(win('2027-03-01', '2027-03-31'), new Date('2027-03-02T00:00:00Z')), false)
})

/* ------------------------------------------------------------ the refusal */

test('an unbuilt future year raises rather than returning an empty table', () => {
  const err = yearForecastUnavailable('BBT', win('2027-01-01', '2027-01-31'))
  assert.ok(err instanceof Error)
  assert.match(err.message, /2027/)
  assert.match(err.message, /BBT/)
  // It must say there is nothing to fall back to - that was the whole fault.
  assert.match(err.message, /nothing to fall back to/i)
})

/* ------------------------------------------------------------- the SQL */

test('brand and date range are always bound, never spliced', () => {
  const { sql, binds } = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'))
  assert.match(sql, /o\.BRAND = \?/)
  assert.match(sql, /o\.DT >= \?/)
  assert.match(sql, /o\.DT <= \?/)
  assert.match(sql, /o\.BUILD_ID = \?/)
  assert.deepEqual(binds, ['BBT', LEGACY_BUILD, '2027-01-01', '2027-01-31'])
})

test('a branch filter narrows the orders side, one bind per branch', () => {
  const { sql, binds } = unitQuerySql('YP', { ...win('2027-01-01', '2027-01-31'), locations: ['FHL', 'MOD'] })
  assert.match(sql, /o\.LOCATION IN \(\?, \?\)/)
  assert.deepEqual(binds.slice(4), ['FHL', 'MOD'])
})

test('a product-PLU filter narrows the rate side', () => {
  const { sql, binds } = unitQuerySql('BBT', { ...win('2027-01-01', '2027-01-31'), articles: ['2005', '2006'] })
  assert.match(sql, /r\.PLU IN \(\?, \?\)/)
  assert.deepEqual(binds.slice(4), ['2005', '2006'])
})

test('a repeated filter value is bound once', () => {
  const { binds } = unitQuerySql('BBT', { ...win('2027-01-01', '2027-01-31'), locations: ['FHL', 'FHL'] })
  assert.deepEqual(binds.slice(4), ['FHL'])
})

test('every filter value is a bind - nothing a reader types reaches the SQL text', () => {
  const nasty = "x'); DROP TABLE YEAR_FORECAST_RATE; --"
  const { sql, binds } = unitQuerySql('BBT', { ...win('2027-01-01', '2027-01-31'), locations: [nasty] })
  assert.ok(!sql.includes('DROP'), 'the value must not appear in the statement')
  assert.ok(binds.includes(nasty))
})

test('the branch grain groups by branch, and the day grain by day', () => {
  const plain = unitQuerySql('BBT', win('2027-01-01', '2027-01-31')).sql
  assert.ok(!plain.includes('o.LOCATION,'))
  const byLoc = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'), { grain: { location: true } }).sql
  assert.match(byLoc, /GROUP BY r\.PLU, r\.PRODUCT, o\.LOCATION/)
  const byBoth = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'), { grain: { location: true, date: true } }).sql
  assert.match(byBoth, /GROUP BY r\.PLU, r\.PRODUCT, o\.LOCATION, o\.DT/)
})

test('the article explosion groups by PLU alone, so an alias cannot double it', () => {
  const sql = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'), { withProduct: false }).sql
  assert.match(sql, /GROUP BY r\.PLU$/m)
  assert.ok(!sql.includes('r.PRODUCT'))
})

test('the join is on the stored weekday, not one derived from the date', () => {
  const { sql } = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'))
  assert.match(sql, /r\.DOW = o\.DOW/)
  assert.ok(!/DAYOFWEEK/i.test(sql), 'the weekday must not be computed in SQL')
})

test('the product is rounded as an exact decimal, as DAX and Postgres both do', () => {
  const { sql } = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'))
  assert.match(sql, /ROUND\(CAST\(r\.RATE \* o\.ORDERS AS NUMBER\(38,10\)\), 0\)/)
})

test('a branch-day with no orders is skipped, not counted as zero', () => {
  const { sql } = unitQuerySql('BBT', win('2027-01-01', '2027-01-31'))
  assert.match(sql, /o\.ORDERS IS NOT NULL/)
})

/* ------------------------------------------------- rows match the columns */

test('a rate row has one value per RATE_COLS, in that order', () => {
  const model = new Map([['2005|FHL', { product: 'Pizza', dow: { 1: 0.5, 2: 0.25 } }]])
  const rows = rateRowsFrom('YP', model, new Map())
  assert.equal(rows.length, 2)
  for (const r of rows) assert.equal(r.length, RATE_COLS.length)
  assert.deepEqual(rows[0], ['YP', 'FHL', '2005', 'Pizza', 1, 0.5, 'model'])
})

test('rates added beyond the model carry their own source', () => {
  const added = new Map([['9|L', { product: '', dow: { 3: 1 } }]])
  const rows = rateRowsFrom('BBT', new Map(), added)
  assert.equal(rows[0][RATE_COLS.indexOf('SOURCE')], '30-day')
})

test('an order row has one value per ORDER_COLS, with the weekday stored', () => {
  const src = read('yearForecast.js')
  assert.deepEqual(ORDER_COLS, ['BRAND', 'LOCATION', 'DT', 'DOW', 'TOTAL_SALES', 'AOV', 'ORDERS'])
  // Pinned position by position: a column added to one side and not the other
  // would shift every value after it into the wrong column, silently.
  assert.match(
    src,
    /orderRows\.push\(\[brand\.code, loc, date, weekday\(date\), ts, aov, aov === null \? null : ordersFrom\(ts, aov\)\]\)/
  )
})

/* ------------------------------------------------------- the DML counter */

test('a Snowflake update count is read from the counter row', () => {
  assert.equal(updatedCount([{ 'number of rows updated': 1 }]), 1)
  assert.equal(updatedCount([{ 'number of rows updated': 0 }]), 0)
  assert.equal(updatedCount([]), 0)
  assert.equal(updatedCount(undefined), 0)
})

/* ------------------------------------------- the store is the only store */

test('yearForecast.js keeps no database of its own any more', () => {
  const src = read('yearForecast.js')
  assert.ok(!/from '\.\.\/db\/accounts\.js'/.test(src), 'it must not import the app database')
  assert.ok(!/\bpg\.(all|run|get|exec|tx)\b/.test(src), 'it must not read or write Postgres')
  assert.ok(!/year_forecast_rate|year_forecast_orders|year_forecast_meta/.test(src), 'the old tables must be gone')
})

test('the writable Snowflake connection is used, never the read-only one', () => {
  const src = read('yearForecastStore.js')
  assert.match(src, /from '\.\.\/costing\/snowflake\.js'/)
  // read.js refuses anything that is not a single SELECT, so importing it here
  // could only ever half-work. Mentioning it in a comment is fine; importing
  // it is not.
  assert.ok(!/^import[^\n]*snowflake\/read\.js/m.test(src))
})

test('every 2027 reader goes through the one stored-units helper', () => {
  const src = read('yearForecast.js')
  const calls = src.match(/await yearUnitRows\(/g) ?? []
  // Products, Stock Article, the Overview trend card, the by-branch card,
  // and the two output-build reads (product rounded, ingredient unrounded).
  assert.equal(calls.length, 6)
})

test('a future year never falls back to Power BI or the model product table', () => {
  const src = read('../data/sources.js')
  assert.ok(!/yearForecastCovers\([^)]*\)\.catch/.test(src), 'the swallowing catch must be gone')
  const paths = src.match(/await yearPath\(f\.brand, f\)/g) ?? []
  // KPIs, Products, Stock Article, Overview trend, Overview by-branch.
  assert.equal(paths.length, 5)
  assert.match(src, /throw yearForecastUnavailable\(code, f\)/)
})

/* --------------------------------------------- claims across servers */

test('a stale claim is matched on the host, so it can only release its own', () => {
  const src = read('yearForecastStore.js')
  const m = src.match(/export async function releaseOwnStaleLocks[\s\S]*?\n}/)
  assert.ok(m, 'releaseOwnStaleLocks must exist')
  assert.match(m[0], /LOCKED_BY LIKE \?/)
  assert.match(m[0], /LOCKED_BY <> \?/)
  // The host prefix and the exact host:pid, both bound.
  assert.match(m[0], /\$\{String\(host\)\}:%/)
  assert.match(m[0], /\$\{String\(host\)\}:\$\{pid\}/)
})

test('the build pass drops its own stale claims before it starts', () => {
  const src = read('yearForecast.js')
  assert.match(src, /await releaseOwnStaleLocks\(HOST, process\.pid\)/)
  // Before the freshness read, or it would see its own orphaned lock.
  assert.ok(
    src.indexOf('releaseOwnStaleLocks(HOST') < src.indexOf('const meta = new Map((await yearMetaAll())'),
    'it must run before the meta is read'
  )
})

test('a claim a build failed under is given back, not left to expire', () => {
  const src = read('yearForecast.js')
  assert.match(src, /if \(claimed\) await releaseYearBuild\(b\.code\)/)
})


/* ------------------------------------- the build no longer holds a lock */

test('the store opens no transaction at all', () => {
  const src = read('yearForecastStore.js')
  assert.ok(!/\btransaction\b\s*[,}]/.test(src.split('\n')[0] ?? ''), 'sanity')
  assert.ok(!/^import \{[^}]*\btransaction\b[^}]*\} from '\.\.\/costing\/snowflake\.js'/m.test(src),
    'importing transaction() would reintroduce the long write lock')
  assert.ok(!/\bawait transaction\(/.test(src))
})

test('a build is staged, validated, published, then retired - in that order', () => {
  const src = read('yearForecastStore.js')
  const body = src.match(/export async function replaceYearForecast[\s\S]*?\n}/)[0]
  const at = (re) => body.search(re)
  assert.ok(at(/insertMany\(RATE\(\)/) > -1, 'stage')
  assert.ok(at(/SELECT COUNT\(\*\) AS N FROM \$\{RATE\(\)\}/) > at(/insertMany\(RATE\(\)/), 'validate after stage')
  assert.ok(at(/publishBuild\(/) > at(/SELECT COUNT\(\*\) AS N FROM \$\{RATE\(\)\}/), 'publish after validate')
  assert.ok(at(/retireOtherBuilds\(/) > at(/publishBuild\(/), 'retire after publish')
})

test('a short staged build is never published', () => {
  const src = read('yearForecastStore.js')
  const body = src.match(/export async function replaceYearForecast[\s\S]*?\n}/)[0]
  assert.match(body, /not publishing/)
  assert.match(body, /refusing to publish an empty build/)
  // The failure path takes back only what this attempt wrote.
  assert.match(body, /await discardBuild\(code, buildId\)/)
})

test('discard and retire are narrowed by brand AND build, never broader', () => {
  const src = read('yearForecastStore.js')
  for (const fn of ['discardBuild', 'retireOtherBuilds']) {
    const body = src.match(new RegExp(`async function ${fn}\\(([\\s\\S]*?)\\n\\}`))[0]
    const deletes = body.match(/DELETE FROM [^`]+/g) ?? []
    assert.equal(deletes.length, 2, `${fn} deletes from exactly two tables`)
    for (const d of deletes) {
      assert.match(d, /WHERE BRAND = \?/, `${fn}: every delete is narrowed by brand`)
      assert.match(d, /BUILD_ID (=|<>) \?/, `${fn}: and by build`)
    }
  }
})

test('publishing a build is one single-row statement', () => {
  const src = read('yearForecastStore.js')
  const body = src.match(/async function publishBuild[\s\S]*?\n}/)[0]
  assert.match(body, /UPDATE \$\{META\(\)\}[\s\S]*WHERE BRAND = \?/)
  assert.ok(!/BEGIN|COMMIT/.test(body))
})

test('a build id is unique within the same second', () => {
  const now = new Date('2027-01-01T00:00:00Z')
  let n = 0
  const a = newBuildId('BBT', now, () => (n++, 0.111111))
  const b = newBuildId('BBT', now, () => 0.999999)
  assert.notEqual(a, b)
  assert.match(a, /^BBT-\d{14}-/)
})

/* ---------------------------------------- only the approved three tables */

test('the store names only the three approved forecast tables', () => {
  const src = read('yearForecastStore.js')
  const named = [...src.matchAll(/\btable\(\s*'([A-Z0-9_]+)'\s*\)/g)].map((m) => m[1])
  assert.ok(named.length >= 3)
  for (const t of new Set(named)) assert.ok(APPROVED_TABLES.includes(t), `${t} is not an approved table`)
})

test('no statement in the store names a table outside the approved three', () => {
  const src = read('yearForecastStore.js')
  // Any three-part name written out longhand would bypass table().
  assert.ok(!/[A-Z0-9_]+\.[A-Z0-9_]+\.[A-Z0-9_]+/.test(src.replace(/\*[\s\S]*?\*\//g, '')),
    'qualified names must come from table(), never be written into SQL')
})

test('the forecast never writes to the usage or costing tables', () => {
  const src = read('yearForecastStore.js')
  for (const t of ['APP_USER_ACCESS', 'APP_USAGE_EVENT', 'COSTING']) {
    assert.ok(!src.includes(t), `${t} must not appear in the forecast store`)
  }
})

/* --------------------------------- syncAccess: the transaction-safety fix */

test('a blocked write gives up in minutes, not in hours', () => {
  const src = read('../costing/snowflake.js')
  assert.match(src, /ALTER SESSION SET LOCK_TIMEOUT = \$\{lockTimeout\(\)\}, ABORT_DETACHED_QUERY = TRUE/)
  // Coerced to a number, so nothing from the environment reaches the statement.
  assert.match(src, /Number\(process\.env\.SNOWFLAKE_LOCK_TIMEOUT\) \|\| 120/)
})

test('the session is tuned outside the transaction, never inside it', () => {
  const src = read('../costing/snowflake.js')
  const body = src.match(/export async function transaction[\s\S]*?\n}/)[0]
  assert.ok(body.indexOf('await tune(conn)') < body.indexOf("execOn(conn, 'BEGIN')"), 'ALTER SESSION belongs before BEGIN')
})

test('an open transaction is tracked and rolled back when the process stops', () => {
  const src = read('../costing/snowflake.js')
  const body = src.match(/export async function transaction[\s\S]*?\n}/)[0]
  assert.match(body, /inFlight\.add\(conn\)/)
  assert.match(body, /finally \{\s*inFlight\.delete\(conn\)/)
  assert.match(src, /export async function rollbackInFlight/)
  assert.match(src, /for \(const sig of \['SIGINT', 'SIGTERM'\]\)/)
})

test('the shutdown handler re-raises rather than exiting, so it cannot cut others short', () => {
  const src = read('../costing/snowflake.js')
  // Comments stripped first: the note inside this function explains why it does
  // NOT call process.exit, and the word would otherwise fail its own test.
  const body = src
    .match(/function installShutdownRollback[\s\S]*?\n}/)[0]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  assert.match(body, /process\.removeListener\(sig, handler\)/)
  assert.match(body, /process\.kill\(process\.pid, sig\)/)
  assert.ok(!/process\.exit\(/.test(body), 'exiting here would skip any other shutdown work')
})

test('syncAccess keeps its MERGE and bounded DELETE in one transaction', () => {
  const src = read('../usage/access.js')
  // The safety fix is in the connection, not in this logic - it must be intact.
  assert.match(src, /await transaction\(/)
  assert.match(src, /MERGE INTO/)
  assert.match(src, /WHERE USER_ID NOT IN/)
})
