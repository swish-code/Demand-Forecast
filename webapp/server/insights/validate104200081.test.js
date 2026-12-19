import test from 'node:test'
import assert from 'node:assert/strict'
import { monthPieces, selectBrandSource, FINAL_SOURCE, FINAL_FLAG, MC_STATUS } from './brandFinalForecast.js'
import { needsYearForecast } from './yearForecast.js'

test('monthPieces for 17 Dec 2026 – 5 May 2027 produces 6 pieces', () => {
  const pieces = monthPieces('2026-12-17', '2027-05-05')
  assert.equal(pieces.length, 6)
  assert.deepStrictEqual(pieces[0], { month: '2026-12', from: '2026-12-17', to: '2026-12-31' })
  assert.deepStrictEqual(pieces[1], { month: '2027-01', from: '2027-01-01', to: '2027-01-31' })
  assert.deepStrictEqual(pieces[5], { month: '2027-05', from: '2027-05-01', to: '2027-05-05' })
})

test('needsYearForecast: Dec 2026 = false, Jan-May 2027 = true', () => {
  assert.equal(needsYearForecast({ dateFrom: '2026-12-17', dateTo: '2026-12-31' }), false)
  assert.equal(needsYearForecast({ dateFrom: '2027-01-01', dateTo: '2027-01-31' }), true)
  assert.equal(needsYearForecast({ dateFrom: '2027-05-01', dateTo: '2027-05-05' }), true)
})

test('non-recipe with NR Brand available picks NR_BRAND', () => {
  const r = selectBrandSource({ recipeBrand: false, mc: null, pm: null, pmBuildOk: false, nr: 42.5, wh: 100 })
  assert.equal(r.source, FINAL_SOURCE.NR_BRAND)
  assert.equal(r.qty, 42.5)
})

test('non-recipe with NR null falls through to WH', () => {
  const r = selectBrandSource({ recipeBrand: false, mc: null, pm: null, pmBuildOk: false, nr: null, wh: 100 })
  assert.equal(r.source, FINAL_SOURCE.WAREHOUSE)
  assert.equal(r.qty, 100)
})

test('non-recipe with both null returns NO_SOURCE', () => {
  const r = selectBrandSource({ recipeBrand: false, mc: null, pm: null, pmBuildOk: false, nr: null, wh: null })
  assert.equal(r.source, null)
  assert.equal(r.flag, FINAL_FLAG.NO_SOURCE)
})

test('recipe brand with PM build failed falls to NR Brand', () => {
  const r = selectBrandSource({ recipeBrand: true, mc: { status: MC_STATUS.OK, value: 1 }, pm: null, pmBuildOk: false, nr: 50, wh: 100 })
  assert.equal(r.source, FINAL_SOURCE.NR_BRAND)
  assert.equal(r.qty, 50)
})

test('recipe brand with PM build failed and NR null falls to WH', () => {
  const r = selectBrandSource({ recipeBrand: true, mc: { status: MC_STATUS.OK, value: 1 }, pm: null, pmBuildOk: false, nr: null, wh: 75 })
  assert.equal(r.source, FINAL_SOURCE.WAREHOUSE)
  assert.equal(r.qty, 75)
})

test('non-recipe: NR=0 is still "has" value, picks NR_BRAND with qty 0', () => {
  const r = selectBrandSource({ recipeBrand: false, mc: null, pm: null, pmBuildOk: false, nr: 0, wh: 100 })
  assert.equal(r.source, FINAL_SOURCE.NR_BRAND)
  assert.equal(r.qty, 0)
})
