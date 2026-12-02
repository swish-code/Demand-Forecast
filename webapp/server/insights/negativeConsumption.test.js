import test from 'node:test'
import assert from 'node:assert/strict'
import { monthsOf, stampNegativeForecast, stampNegativeConsumption } from './negativeConsumption.js'

// Sprite in BBT, October: negative in one branch -> the whole BBT article goes.
const flagsOct = {
  months: ['2026-10-01'],
  spans: [{ month: '2026-10-01', from: '2026-10-01', to: '2026-10-31' }],
  uncounted: [],
  byKey: new Map([
    [
      '101|BBT',
      { months: new Map([['2026-10-01', { consumption: 9, branches: [{ code: 'B7', name: 'Branch 7', qty: -4 }] }]]) },
    ],
  ]),
}

test('monthsOf splits a window into calendar months, clipped to the window', () => {
  assert.deepEqual(monthsOf('2026-08-15', '2026-10-31'), [
    { month: '2026-08-01', from: '2026-08-15', to: '2026-08-31' },
    { month: '2026-09-01', from: '2026-09-01', to: '2026-09-30' },
    { month: '2026-10-01', from: '2026-10-01', to: '2026-10-31' },
  ])
  assert.deepEqual(monthsOf('2026-12-01', '2027-01-31').map((m) => m.month), ['2026-12-01', '2027-01-01'])
  assert.deepEqual(monthsOf(null, '2026-10-31'), [])
})

test('one-month window: a caught article sets aside its whole forecast, every row; others untouched', async () => {
  const rows = [
    { 'Item No.': '101', 'Recipe Group': 'A', Item: 'Sprite', BU: 'EA', Component_Forecast_Qty: 30 },
    { 'Item No.': '101', 'Recipe Group': 'B', Item: 'Sprite', BU: 'EA', Component_Forecast_Qty: 12 },
    { 'Item No.': '202', 'Recipe Group': 'A', Item: 'Cola', BU: 'EA', Component_Forecast_Qty: 50 },
  ]
  const out = await stampNegativeForecast(rows, 'BBT', flagsOct, () => {
    throw new Error('no per-month read needed for a one-month window')
  })
  assert.equal(out[0].Neg_Excl_Fc, 30)
  assert.equal(out[1].Neg_Excl_Fc, 12)
  assert.equal(out[2].Neg_Excl_Fc, undefined)
  // The forecast itself is never changed.
  assert.deepEqual(out.map((r) => r.Component_Forecast_Qty), [30, 12, 50])
  // A brand with no negative keeps the article whole.
  const yp = await stampNegativeForecast(rows, 'YP', flagsOct, () => [])
  assert.equal(yp[0].Neg_Excl_Fc, undefined)
})

test('multi-month window: only the caught month is set aside', async () => {
  const flags = {
    ...flagsOct,
    months: ['2026-09-01', '2026-10-01'],
    spans: [
      { month: '2026-09-01', from: '2026-09-01', to: '2026-09-30' },
      { month: '2026-10-01', from: '2026-10-01', to: '2026-10-31' },
    ],
  }
  const rows = [{ 'Item No.': '101', 'Recipe Group': 'A', Item: 'Sprite', BU: 'EA', Component_Forecast_Qty: 70 }]
  const asked = []
  const out = await stampNegativeForecast(rows, 'BBT', flags, (span) => {
    asked.push(span.month)
    return [{ 'Item No.': '101', 'Recipe Group': 'A', Item: 'Sprite', BU: 'EA', Component_Forecast_Qty: 40 }]
  })
  assert.deepEqual(asked, ['2026-10-01'])
  assert.equal(out[0].Neg_Excl_Fc, 40)
})

test('consumption is set aside on the anchor row only, with the branches that caught it', () => {
  const rows = [
    { 'Item No.': '101', CHAINID: 'BBT', Sys_Consumption: 9 },
    { 'Item No.': '101', CHAINID: 'BBT' },
    { 'Item No.': '101', CHAINID: 'YP', Sys_Consumption: 500 },
    { 'Item No.': '202', CHAINID: 'BBT', Sys_Consumption: 80 },
  ]
  const out = stampNegativeConsumption(rows, flagsOct, ['BBT', 'YP'])
  assert.equal(out[0].Neg_Excl_Cons, 9)
  assert.equal(out[1].Neg_Excl_Cons, undefined)
  assert.equal(out[1].Neg_Excl.caught[0].code, 'B7')
  assert.equal(out[2].Neg_Excl, undefined, 'YP had no negative branch')
  assert.equal(out[3].Neg_Excl, undefined)
  assert.deepEqual(out.map((r) => r.Sys_Consumption), [9, undefined, 500, 80])
})

test('rows merged across brands carry the caught brands summed', () => {
  const out = stampNegativeConsumption([{ 'Item No.': '101', Sys_Consumption: 509 }], flagsOct, ['BBT', 'YP'])
  assert.equal(out[0].Neg_Excl_Cons, 9)
})

test('no flags: rows returned as they are', async () => {
  const rows = [{ 'Item No.': '101', Component_Forecast_Qty: 1 }]
  assert.equal(stampNegativeConsumption(rows, null, ['BBT']), rows)
  assert.equal(await stampNegativeForecast(rows, 'BBT', null, () => []), rows)
})
