/**
 * PM FORECAST MAY ONLY EVER CARRY FORECAST SALES.
 *
 * The rule, stated by the business three times and broken twice:
 *
 *     PM Forecast theoretical article quantity
 *       = FORECAST menu-item quantity x recipe QTY BU
 *
 * Actual menu-item sales must never be substituted, not even as a fallback
 * when no forecast can be built. A fallback is how it broke last time: five
 * brands whose sales this app cannot read from Snowflake were served
 * `level1ByArticle`, which costs ACTUAL sales, under a column headed
 * "PM Forecast (PA)". It was 403,846 units - 26.8% of October's scored weight -
 * and it flattered every accuracy figure computed from that column.
 *
 * These are STRUCTURAL tests: they read the route's own source, because the
 * failure is not a wrong number from a function but the wrong function being
 * called. A test that mocked the data would have passed throughout the period
 * the bug existed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, 'api.js'), 'utf8')

/** The body of one top-level `async function name(...)`, by brace matching. */
function functionBody(src, name) {
  const start = src.indexOf(`async function ${name}(`)
  assert.notEqual(start, -1, `${name} should exist in api.js`)
  /*
   * The body opens at the brace AFTER the parameter list closes - not simply
   * the next `{`, which is the one in a default like `grain = {}`.
   */
  let paren = 0
  let i = src.indexOf('(', start)
  for (; i < src.length; i += 1) {
    if (src[i] === '(') paren += 1
    else if (src[i] === ')') {
      paren -= 1
      if (paren === 0) break
    }
  }
  const open = src.indexOf('{', i)
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1
    else if (src[i] === '}') {
      depth -= 1
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  throw new Error(`could not find the end of ${name}`)
}

/** The same source with comments removed: a comment naming a function is not a call. */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const body = stripComments(functionBody(source, 'withPaScopeForecast'))

test('the PM Forecast column is built from pmForecastByArticle', () => {
  assert.ok(
    body.includes('pmForecastByArticle('),
    'withPaScopeForecast must build its figure from pmForecastByArticle (PM theoretical rule, forecast sales)'
  )
})

test('pmForecastByArticle sizes every day from FORECAST sales', () => {
  const mod = stripComments(readFileSync(join(here, '..', 'insights', 'pmForecast.js'), 'utf8'))
  assert.ok(/salesLevel:\s*'forecast'/.test(mod), "pmForecast.js must ask for salesLevel: 'forecast'")
  for (const banned of ['level1ByArticle', 'snowflakeSales(', 'Component_Actual_Qty', "salesLevel: 'actual'"]) {
    assert.ok(!mod.includes(banned), `pmForecast.js must not use ${banned}: that is actual sales`)
  }
})

test('no actual-sales function may be called inside the PM Forecast column', () => {
  /*
   * `level1ByArticle` and `level1ByArticleMonth` cost ACTUAL menu-item sales.
   * They are legitimate elsewhere - the Variance Analysis page shows them as
   * "MC Theoretical", which is a true label - but they may not appear here.
   */
  for (const banned of ['level1ByArticle', 'level1ByArticleMonth', 'Component_Actual_Qty']) {
    assert.ok(
      !body.includes(banned),
      `withPaScopeForecast must not call ${banned}: that is actual sales, not a forecast`
    )
  }
})

test('a brand with no forecast reports missing coverage, it does not borrow a number', () => {
  // Every return from the function either carries the forecast or carries null.
  const returns = body.match(/PM_Forecast_PA:\s*([A-Za-z0-9_.]+)/g) ?? []
  assert.ok(returns.length >= 2, 'expected several PM_Forecast_PA assignments')
  for (const r of returns) {
    const value = r.split(':')[1].trim()
    assert.ok(
      value === 'null' || value === 'held',
      `PM_Forecast_PA may only be null or the forecast value, found "${value}"`
    )
  }
})

test('every basis the column can stamp names a forecast, or names nothing', () => {
  /*
   * Catches both forms: a direct `PM_Forecast_Basis: '...'` and any string
   * literal reachable by the `const basis = ...` expression, however it is
   * written (a ternary chain today).
   */
  const ALLOWED = new Set(['forecast', 'forecast-powerbi', 'none'])
  const direct = [...body.matchAll(/PM_Forecast_Basis:\s*'([a-z-]+)'/g)].map((m) => m[1])
  // Line-based, so CRLF files and a wrapped expression both work.
  const lines = body.split(/\r?\n/)
  const at = lines.findIndex((l) => /const basis\s*=/.test(l))
  assert.notEqual(at, -1, 'expected a `const basis =` assignment')
  const stmt = lines.slice(at, at + 4).join('\n')
  const viaConst = [...stmt.matchAll(/'([a-z-]+)'/g)].map((m) => m[1])
  const seen = [...direct, ...viaConst]
  assert.ok(seen.length >= 3, `expected the basis values to be visible, saw ${seen.length}`)
  for (const b of seen) {
    assert.ok(ALLOWED.has(b), `PM_Forecast_Basis may not be '${b}' - only ${[...ALLOWED].join(', ')}`)
  }
  assert.ok(
    !/'actual'/.test(body),
    "withPaScopeForecast must not be able to stamp an 'actual' basis any more"
  )
})

test('no Power BI fallback: like PM theoretical, a brand that cannot be built shows a dash', () => {
  /*
   * 2 Dec 2026: the column follows PM theoretical, which never falls back to
   * Power BI's own figures. The Power BI forecast measure carried Power BI's
   * PLU coverage - a fifth to a third of BBT's till sales.
   */
  assert.ok(!body.includes('level1ForecastByArticle('), 'withPaScopeForecast must not fall back to Power BI')
})

test('level1ForecastByArticle, where still used, queries the FORECAST measure', () => {
  const mod = readFileSync(join(here, '..', 'insights', 'recipeLevel.js'), 'utf8')
  const fn = mod.slice(mod.indexOf('export function level1ForecastByArticle'))
  const upto = fn.slice(0, fn.indexOf('\n}\n') + 3)
  assert.ok(
    upto.includes('[Component_Forecast_Qty]'),
    'level1ForecastByArticle must query the forecast measure'
  )
  assert.ok(
    !upto.includes('[Component_Actual_Qty]'),
    'level1ForecastByArticle must never query the actual measure'
  )
})

test('the forecast module itself reads only days before the target day', () => {
  const mod = readFileSync(join(here, '..', 'insights', 'powerbiMethod.js'), 'utf8')
  /*
   * The window is `addDays(D, -k)` for k starting at 1. A k of 0 would read the
   * day being forecast, which is the one thing that would make the figure a
   * restatement rather than a forecast.
   */
  assert.ok(
    /for \(let k = 1; k <= WINDOW; k \+= 1\)/.test(mod),
    'the history loop must start at k = 1, never k = 0'
  )
  assert.ok(
    /for \(let k = 1; k <= SHORT; k \+= 1\)/.test(mod),
    'the short-rate loop must start at k = 1 too'
  )
  assert.ok(
    !/addDays\(D,\s*-?0\)/.test(mod),
    'the target day itself must never be read as history'
  )
})

test('the sales-history call is wrapped against a SYNCHRONOUS throw', () => {
  /*
   * `snowflakeSalesDaily` is not async and throws outright for a brand that
   * does not read its sales from Snowflake. Called bare, `.catch()` cannot
   * see it, the per-brand fan-out rejects, and the Production page dies with
   * "CHP does not read its sales from Snowflake" - which is exactly what
   * happened on 30 Nov 2026.
   */
  /*
   * 2 Dec 2026: the read moved into `pmForecastByArticle`, inside its cached
   * ASYNC producer - a synchronous throw there becomes a rejection, which the
   * function's own `.catch` turns into null. The route must not call it bare.
   */
  assert.ok(!/snowflakeSalesDaily\(/.test(body), 'withPaScopeForecast must not read sales itself')
  const mod = stripComments(readFileSync(join(here, '..', 'insights', 'pmForecast.js'), 'utf8'))
  const producer = mod.indexOf('async () => {')
  const call = mod.indexOf('snowflakeSalesDaily(')
  assert.ok(producer !== -1 && call > producer, 'snowflakeSalesDaily must be called inside the async producer')
  assert.ok(/\)\.catch\(\(err\) =>/.test(mod), 'pmForecastByArticle must catch its own failures')
})

test('a brand with no Snowflake sales still gets a forecast, not an error', async () => {
  /*
   * The behaviour the page depends on: the five brands outside
   * SNOWFLAKE_SALES fall through to Power BI's forecast measure. This asserts
   * the hazard is real so the wrapper above is not mistaken for decoration.
   */
  const { snowflakeSalesDaily } = await import('../snowflake/foodicsSales.js')
  /*
   * CHP used to be the example here; all nine brands now read from Snowflake,
   * so the hazard is demonstrated with a code that genuinely has no schema.
   * The throw is still SYNCHRONOUS, which is the whole point of the wrapper.
   */
  assert.throws(
    () => snowflakeSalesDaily('NOPE', '2026-10-01', '2026-10-31'),
    /does not read its sales from Snowflake/,
    'if this stops throwing synchronously the wrapper can be simplified'
  )
  // And wrapped, it is survivable.
  const safe = await Promise.resolve()
    .then(() => snowflakeSalesDaily('NOPE', '2026-10-01', '2026-10-31'))
    .catch(() => null)
  assert.equal(safe, null)
})
