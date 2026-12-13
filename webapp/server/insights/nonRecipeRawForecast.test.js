import test from 'node:test'
import assert from 'node:assert/strict'
import {
  NR_WEIGHTS,
  NR_STATUS,
  historyMonthsFor,
  consolidateMonths,
  weightedConstant,
  articleForecast,
  stampNonRecipeForecast,
  perBrandConsolidateMonths,
  perBrandArticleForecast,
  stampPerBrandForecast,
} from './nonRecipeRawForecast.js'

const MONTHS = ['2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']
const closed = new Set(MONTHS)
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)

test('weights add to 100% and run oldest to latest', () => {
  near(NR_WEIGHTS.reduce((s, w) => s + w, 0), 1)
  assert.deepEqual([...NR_WEIGHTS], [0.05, 0.1, 0.1, 0.15, 0.25, 0.35])
})

test('the six completed months before the window, oldest first', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  // A finished month trains on the six before it.
  assert.deepEqual(historyMonthsFor({ dateFrom: '2026-10-01', dateTo: '2026-10-31' }, now), MONTHS)
  // A future month trains on the six before the CURRENT month, never a part month.
  assert.deepEqual(historyMonthsFor({ dateFrom: '2027-01-01', dateTo: '2027-01-31' }, now), [
    '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11',
  ])
})

test('the worked example: constant 0.001125 x KWD 750,000 = 843.75', () => {
  // Every month at the same ratio, so the weighted constant is that ratio.
  const consumption = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1.125]))]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const r = articleForecast({ months: MONTHS, consumption, sales, closed, forecastSales: new Map([['BBT', 750000]]) })
  assert.equal(r.status, NR_STATUS.OK)
  near(r.constant, 0.001125)
  near(r.qty, 843.75)
})

test('brands are consolidated: consumption over sales of the SAME brands, summed', () => {
  const consumption = new Map([
    ['BBT', new Map(MONTHS.map((m) => [m, 10]))],
    ['SS', new Map(MONTHS.map((m) => [m, 30]))],
  ])
  const sales = new Map([
    ['BBT', new Map(MONTHS.map((m) => [m, 1000]))],
    ['SS', new Map(MONTHS.map((m) => [m, 3000]))],
  ])
  const r = articleForecast({ months: MONTHS, consumption, sales, closed, forecastSales: new Map([['BBT', 2000], ['SS', 6000]]) })
  near(r.constant, 40 / 4000)
  near(r.qty, 0.01 * 8000)
  assert.deepEqual(r.brands, ['BBT', 'SS'])
})

test('a brand that does not stock the article adds no sales to the denominator', () => {
  const consumption = new Map([['BBT', new Map(MONTHS.map((m) => [m, 10]))]])
  const sales = new Map([
    ['BBT', new Map(MONTHS.map((m) => [m, 1000]))],
    ['SS', new Map(MONTHS.map((m) => [m, 99999]))],
  ])
  const r = articleForecast({ months: MONTHS, consumption, sales, closed, forecastSales: new Map([['BBT', 500], ['SS', 99999]]) })
  near(r.constant, 0.01)
  near(r.qty, 5) // only BBT's forecast sales
})

test('weighted: different monthly ratios use the weights; invalid months are renormalised away', () => {
  const ratios = [1, 2, 3, 4, 5, 6] // per 1000 KWD
  const consumption = new Map([['BBT', new Map(MONTHS.map((m, i) => [m, ratios[i]]))]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const all = weightedConstant(consumptionMonths(consumption, sales))
  near(all.constant, (0.05 * 1 + 0.1 * 2 + 0.1 * 3 + 0.15 * 4 + 0.25 * 5 + 0.35 * 6) / 1000)
  // Drop the latest month's consumption: its 35% goes, the rest are rescaled.
  consumption.get('BBT').delete('2026-09')
  const part = weightedConstant(consumptionMonths(consumption, sales))
  assert.equal(part.validMonths, 5)
  near(part.weightUsed, 0.65)
  near(part.constant, (0.05 * 1 + 0.1 * 2 + 0.1 * 3 + 0.15 * 4 + 0.25 * 5) / 0.65 / 1000)
})

function consumptionMonths(consumption, sales) {
  return consolidateMonths({ months: MONTHS, consumption, sales, closed })
}

test('missing consumption is missing, not zero; a counted zero is a real zero', () => {
  const consumption = new Map([['BBT', new Map([['2026-04', 0], ['2026-05', null]])]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const m = consolidateMonths({ months: MONTHS, consumption, sales, closed })
  assert.equal(m[0].valid, true)
  assert.equal(m[0].consumption, 0)
  assert.equal(m[1].valid, false) // null: not counted
  assert.equal(m[2].valid, false) // no record at all
  assert.equal(m[2].why, 'no consumption counted')
})

test('zero-sales months never divide by zero and do not count', () => {
  const consumption = new Map([['BBT', new Map(MONTHS.map((m) => [m, 5]))]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m, i) => [m, i < 4 ? 0 : 1000]))]])
  const r = articleForecast({ months: MONTHS, consumption, sales, closed, forecastSales: new Map([['BBT', 1000]]) })
  assert.equal(r.validMonths, 2)
  assert.equal(r.status, NR_STATUS.INSUFFICIENT)
  assert.equal(r.qty, null)
})

test('fewer than three valid months is Insufficient History; three is enough', () => {
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const two = new Map([['BBT', new Map([['2026-08', 1], ['2026-09', 1]])]])
  assert.equal(articleForecast({ months: MONTHS, consumption: two, sales, closed, forecastSales: new Map([['BBT', 1]]) }).status, NR_STATUS.INSUFFICIENT)
  const three = new Map([['BBT', new Map([['2026-07', 1], ['2026-08', 1], ['2026-09', 1]])]])
  assert.equal(articleForecast({ months: MONTHS, consumption: three, sales, closed, forecastSales: new Map([['BBT', 1000]]) }).status, NR_STATUS.OK)
})

test('a month MC has not closed is not used', () => {
  const consumption = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1]))]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const m = consolidateMonths({ months: MONTHS, consumption, sales, closed: new Set(MONTHS.slice(0, 5)) })
  assert.equal(m[5].valid, false)
  assert.equal(m[5].why, 'month not closed in MC')
})

test('negative consumption is excluded; abnormal ratios are flagged, not capped', () => {
  const consumption = new Map([['BBT', new Map(MONTHS.map((m, i) => [m, [10, 10, -5, 10, 100, 10][i]]))]])
  const sales = new Map([['BBT', new Map(MONTHS.map((m) => [m, 1000]))]])
  const r = weightedConstant(consolidateMonths({ months: MONTHS, consumption, sales, closed }))
  assert.ok(r.flags.some((f) => f.includes('2026-08')))
  assert.equal(r.validMonths, 5)
  near(r.constant, (0.05 * 10 + 0.1 * 10 + 0.15 * 10 + 0.25 * 100 + 0.35 * 10) / (0.05 + 0.1 + 0.15 + 0.25 + 0.35) / 1000)
})

test('no forecast sales for a brand that counted: no figure rather than a part figure', () => {
  const consumption = new Map([
    ['BBT', new Map(MONTHS.map((m) => [m, 1]))],
    ['SS', new Map(MONTHS.map((m) => [m, 1]))],
  ])
  const sales = new Map([
    ['BBT', new Map(MONTHS.map((m) => [m, 1000]))],
    ['SS', new Map(MONTHS.map((m) => [m, 1000]))],
  ])
  const r = articleForecast({ months: MONTHS, consumption, sales, closed, forecastSales: new Map([['BBT', 1000], ['SS', null]]) })
  assert.equal(r.status, NR_STATUS.NO_FORECAST_SALES)
  assert.equal(r.qty, null)
})

test('stamped on one row per article only, so totals count it once', () => {
  const rows = [
    { 'Item No.': '104200035', CHAINID: 'BBT', k: 1 },
    { 'Item No.': '104200035', CHAINID: 'SS', k: 1 },
    { 'Item No.': '999', CHAINID: 'BBT', k: 0 },
  ]
  const results = new Map([['104200035', { status: NR_STATUS.OK, qty: 12.5, constant: 0.01, months: [], brands: ['BBT', 'SS'], flags: [] }]])
  const out = stampNonRecipeForecast(rows, results, (r) => r.k === 1)
  assert.equal(out[0].NR_Forecast_Qty, 12.5)
  assert.equal(out[1].NR_Forecast_Qty, undefined)
  assert.equal(out[2].NR_Forecast_Qty, undefined)
  assert.equal(out.filter((r) => r.NR_Forecast_Qty).reduce((s, r) => s + r.NR_Forecast_Qty, 0), 12.5)
})

/* ---- per-brand NR_Brand_Forecast_Qty ---- */

test('per-brand consolidation uses only that brand, not all brands', () => {
  const brandConsumption = new Map(MONTHS.map((m) => [m, 8]))
  const brandSales = new Map(MONTHS.map((m) => [m, 2000]))
  const m = perBrandConsolidateMonths({ months: MONTHS, brandConsumption, brandSales, closed })
  assert.equal(m.length, 6)
  assert.ok(m.every((x) => x.valid))
  near(m[0].consumption / m[0].sales, 8 / 2000)
})

test('per-brand consolidation: missing consumption is invalid', () => {
  const brandConsumption = new Map([['2026-04', 5]])
  const brandSales = new Map(MONTHS.map((m) => [m, 1000]))
  const m = perBrandConsolidateMonths({ months: MONTHS, brandConsumption, brandSales, closed })
  assert.equal(m[0].valid, true)
  assert.equal(m[1].valid, false)
  assert.equal(m[1].why, 'no consumption counted')
})

test('per-brand article forecast: worked example', () => {
  const brandConsumption = new Map(MONTHS.map((m) => [m, 10]))
  const brandSales = new Map(MONTHS.map((m) => [m, 1000]))
  const r = perBrandArticleForecast({ months: MONTHS, brandConsumption, brandSales, closed, brandForecastSales: 5000 })
  assert.equal(r.status, NR_STATUS.OK)
  near(r.constant, 0.01)
  near(r.qty, 50)
})

test('per-brand article forecast: insufficient history', () => {
  const brandConsumption = new Map([['2026-08', 1], ['2026-09', 1]])
  const brandSales = new Map(MONTHS.map((m) => [m, 1000]))
  const r = perBrandArticleForecast({ months: MONTHS, brandConsumption, brandSales, closed, brandForecastSales: 5000 })
  assert.equal(r.status, NR_STATUS.INSUFFICIENT)
  assert.equal(r.qty, null)
})

test('per-brand article forecast: no forecast sales returns null', () => {
  const brandConsumption = new Map(MONTHS.map((m) => [m, 10]))
  const brandSales = new Map(MONTHS.map((m) => [m, 1000]))
  const r = perBrandArticleForecast({ months: MONTHS, brandConsumption, brandSales, closed, brandForecastSales: null })
  assert.equal(r.status, NR_STATUS.NO_FORECAST_SALES)
  assert.equal(r.qty, null)
})

test('stampPerBrandForecast stamps one row per article only', () => {
  const rows = [
    { 'Item No.': '101600001', 'Recipe Kind': 'Non-recipe', 'Node Type': 'RAW' },
    { 'Item No.': '101600001', 'Recipe Kind': 'Non-recipe', 'Node Type': 'RAW' },
    { 'Item No.': '101600001', 'Recipe Kind': 'Recipe', 'Node Type': 'PA' },
    { 'Item No.': '999', 'Recipe Kind': 'Non-recipe', 'Node Type': 'RAW' },
  ]
  const results = new Map([
    ['101600001', { status: NR_STATUS.OK, qty: 42, constant: 0.005, months: [], flags: [] }],
  ])
  const isNR = (r) => r['Recipe Kind'] === 'Non-recipe' && r['Node Type'] === 'RAW'
  const out = stampPerBrandForecast(rows, results, isNR)
  assert.equal(out[0].NR_Brand_Forecast_Qty, 42)
  assert.equal(out[1].NR_Brand_Forecast_Qty, undefined, 'second row for same article must not be stamped')
  assert.equal(out[2].NR_Brand_Forecast_Qty, undefined)
  assert.equal(out[3].NR_Brand_Forecast_Qty, undefined)
})
