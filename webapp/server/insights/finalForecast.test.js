import test from 'node:test'
import assert from 'node:assert/strict'
import { finalForecastByArticle, selectFinalSource, SOURCE } from './finalForecast.js'

const one = (rows) => finalForecastByArticle(rows)[0]
const recipe = (extra) => ({ 'Item No.': '100', Item: 'Flour', BU: 'KG', 'Recipe Kind': 'Recipe', ...extra })
const nonRecipe = (extra) => ({ 'Item No.': '200', Item: 'Gloves', BU: 'PC', 'Recipe Kind': 'Non-recipe', ...extra })

test('recipe article with MC Theoretical > 0 takes Product Mix, summed over its rows', () => {
  const r = one([
    recipe({ Component_Forecast_Qty: 10, WH_Constant_Forecast_Qty: 99, Sys_Potential_COS: 4 }),
    recipe({ Component_Forecast_Qty: 5 }),
  ])
  assert.equal(r.source, SOURCE.PRODUCT_MIX)
  assert.equal(r.qty, 15)
})

test('Product Mix and WH use the unrounded figures where sent', () => {
  const pm = one([recipe({ Component_Forecast_Qty: 12, Component_Forecast_Unrounded: 10.4, Sys_Potential_COS: 1 })])
  assert.equal(pm.qty, 10.4)
  const wh = one([nonRecipe({ WH_Constant_Forecast_Qty: 24, WH_Forecast_Unrounded: 21.5, Sys_Consumption: 3, NR_Latest_Neg: true })])
  assert.equal(wh.qty, 21.5)
})

test('recipe article with MC Theoretical 0 or none falls to NR/WH path', () => {
  const zero = one([recipe({ Component_Forecast_Qty: 10, WH_Constant_Forecast_Qty: 7, Sys_Potential_COS: 0 })])
  assert.deepEqual([zero.source, zero.qty], [SOURCE.WAREHOUSE, 7])
  const none = one([recipe({ Component_Forecast_Qty: 10, WH_Constant_Forecast_Qty: 7 })])
  assert.deepEqual([none.source, none.qty], [SOURCE.WAREHOUSE, 7])
})

test('MC Theoretical is judged on all brands together', () => {
  const r = one([
    recipe({ Component_Forecast_Qty: 10, WH_Constant_Forecast_Qty: 7, Sys_Potential_COS: 0 }),
    recipe({ Sys_Potential_COS: 2 }),
  ])
  assert.equal(r.source, SOURCE.PRODUCT_MIX)
})

test('non-recipe normal case: NR Brand first, then WH', () => {
  const nr = one([nonRecipe({ WH_Constant_Forecast_Qty: 8, NR_Brand_Forecast_Qty: 50, Sys_Potential_COS: 9, Sys_Consumption: 1 })])
  assert.deepEqual([nr.source, nr.qty], [SOURCE.NR_BRAND, 50])
  const whOnly = one([nonRecipe({ WH_Constant_Forecast_Qty: 8, Sys_Consumption: 1 })])
  assert.deepEqual([whOnly.source, whOnly.qty], [SOURCE.WAREHOUSE, 8])
})

test('non-recipe latest month negative: WH first, then NR Brand', () => {
  const wh = one([nonRecipe({ WH_Constant_Forecast_Qty: 8, NR_Brand_Forecast_Qty: 50, Sys_Consumption: 1, NR_Latest_Neg: true })])
  assert.deepEqual([wh.source, wh.qty], [SOURCE.WAREHOUSE, 8])
  const nrFallback = one([nonRecipe({ NR_Brand_Forecast_Qty: 50, Sys_Consumption: 1, NR_Latest_Neg: true })])
  assert.deepEqual([nrFallback.source, nrFallback.qty], [SOURCE.NR_BRAND, 50])
})

test('non-recipe all months negative: WH only', () => {
  const wh = one([nonRecipe({ WH_Constant_Forecast_Qty: 8, NR_Brand_Forecast_Qty: 50, Sys_Consumption: 1, NR_Latest_Neg: true, NR_All_Neg: true })])
  assert.deepEqual([wh.source, wh.qty], [SOURCE.WAREHOUSE, 8])
  const noWh = one([nonRecipe({ NR_Brand_Forecast_Qty: 50, Sys_Consumption: 1, NR_Latest_Neg: true, NR_All_Neg: true })])
  assert.deepEqual([noWh.source, noWh.qty], [null, null])
})

test('0 is a figure: NR Brand of 0 does not fall through to WH; Product Mix of 0 stays 0', () => {
  const nr = one([nonRecipe({ WH_Constant_Forecast_Qty: 50, NR_Brand_Forecast_Qty: 0, Sys_Consumption: 1 })])
  assert.deepEqual([nr.source, nr.qty], [SOURCE.NR_BRAND, 0])
  const pm = one([recipe({ Component_Forecast_Qty: 0, WH_Constant_Forecast_Qty: 7, Sys_Potential_COS: 3 })])
  assert.deepEqual([pm.source, pm.qty], [SOURCE.PRODUCT_MIX, 0])
})

test('recipe with MC > 0 but no Product Mix figure has no figure (no switch to WH)', () => {
  const r = one([recipe({ WH_Constant_Forecast_Qty: 7, Sys_Potential_COS: 3 })])
  assert.deepEqual([r.source, r.qty], [null, null])
})

test('blank, as on the page, when there is no consumption, Product Mix or MC Theoretical', () => {
  const r = one([nonRecipe({ WH_Constant_Forecast_Qty: 8, NR_Brand_Forecast_Qty: 5 })])
  assert.deepEqual([r.source, r.qty], [null, null])
})

test('recipe kind comes from the first row; Recipe Group used when no Recipe Kind', () => {
  const byGroup = one([{ 'Item No.': '300', 'Recipe Group': 'No recipe - from outbound', WH_Constant_Forecast_Qty: 4, Sys_Potential_COS: 5 }])
  assert.equal(byGroup.recipe, false)
  assert.equal(byGroup.source, SOURCE.WAREHOUSE)
})

test('articles keyed by number, else name; name and unit from the first that has them', () => {
  const out = finalForecastByArticle([
    { 'Item No.': ' 100 ', Item: '', Component_Forecast_Qty: 1, Sys_Potential_COS: 1, 'Recipe Kind': 'Recipe' },
    { 'Item No.': '100', Item: 'Flour', BU: 'KG', Component_Forecast_Qty: 2 },
    { Item: 'Prep step', Component_Forecast_Qty: 3, Sys_Potential_COS: 1, 'Recipe Kind': 'Recipe' },
  ])
  assert.equal(out.length, 2)
  assert.deepEqual([out[0].article_number, out[0].article, out[0].unit, out[0].qty], ['100', 'Flour', 'KG', 3])
  assert.deepEqual([out[1].key, out[1].article_number], ['Prep step', ''])
})

test('selectFinalSource: Product Mix never selected when MC Theoretical = 0', () => {
  const r = selectFinalSource({ recipe: true, mcTheo: 0, mix: 10, wh: 7, nr: 50, latestNeg: false, allNeg: false })
  assert.notEqual(r.source, SOURCE.PRODUCT_MIX)
  assert.deepEqual([r.source, r.qty], [SOURCE.NR_BRAND, 50])
})

test('selectFinalSource: Product Mix never selected when MC Theoretical is null', () => {
  const r = selectFinalSource({ recipe: true, mcTheo: null, mix: 10, wh: 7, nr: 50, latestNeg: false, allNeg: false })
  assert.notEqual(r.source, SOURCE.PRODUCT_MIX)
})
