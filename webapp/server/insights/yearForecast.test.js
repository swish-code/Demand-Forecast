import test from 'node:test'
import assert from 'node:assert/strict'
import { explodeYearComponents } from './yearForecast.js'

const line = (plu, article, rate, extra = {}) => ({
  plu, recipe: 'BBT', item: `Item ${article}`, article, unit: 'KG', nodeType: 'RAW', rate, ...extra,
})

test('article qty is product units x QTY BU, summed over products', () => {
  const rows = explodeYearComponents(
    [{ plu: '100', qty: 10 }, { plu: '200', qty: 4 }],
    [line('100', 'A1', 0.5), line('200', 'A1', 2), line('200', 'A2', 0.25)]
  )
  assert.deepEqual(
    rows.map((r) => [r['Item No.'], r.Component_Forecast_Qty, r.Component_Actual_Qty]),
    [['A1', 13, 0], ['A2', 1, 0]]
  )
})

test('PLUs match as numbers, so BBT integer PLUs meet text ones', () => {
  const rows = explodeYearComponents([{ plu: '0100', qty: 3 }], [line('100', 'A1', 1)])
  assert.equal(rows[0].Component_Forecast_Qty, 3)
})

test('the same article under two recipe groups stays two rows', () => {
  const rows = explodeYearComponents(
    [{ plu: '100', qty: 2 }],
    [line('100', 'A1', 1), line('100', 'A1', 1, { recipe: 'Other' })]
  )
  assert.equal(rows.length, 2)
})

test('date and branch grain are carried from the units', () => {
  const rows = explodeYearComponents(
    [{ plu: '100', qty: 1, date: '2027-01-01', location: 'L1' }, { plu: '100', qty: 2, date: '2027-01-02', location: 'L1' }],
    [line('100', 'A1', 1)],
    { date: true, location: true }
  )
  assert.deepEqual(rows.map((r) => [r.Date, r.LocationID, r.Component_Forecast_Qty]), [
    ['2027-01-02', 'L1', 2],
    ['2027-01-01', 'L1', 1],
  ])
})

test('a product with no recipe contributes nothing', () => {
  assert.deepEqual(explodeYearComponents([{ plu: '999', qty: 5 }], [line('100', 'A1', 1)]), [])
})
