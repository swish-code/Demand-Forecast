import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FINAL_SOURCE,
  FINAL_FLAG,
  MC_STATUS,
  RECIPE_KIND,
  BRAND_LEVEL_LOCATION,
  NON_BRAND,
  decideMc,
  selectBrandSource,
  recipeKindFor,
  allocateExact,
  nrBranchWeights,
  monthPieces,
  combineMonths,
  topFieldsOf,
} from './brandFinalForecast.js'
import {
  stampBrandFinal,
  combineMonthlyEntries,
  stampMonthlyFinal,
  reconcileFinalTop,
  allocateBranchFinal,
  nativePmOf,
  entriesFromRows,
  articlesFromRows,
  stampNonBrandFinal,
  nonBrandBranchFinal,
} from './finalForecastStamp.js'
import { activeOwnersOf, isInactiveGroup } from './recipeBrands.js'
import { mergeRows } from '../data/merge.js'
import { weightedConstant } from './nonRecipeRawForecast.js'
import { finalForecastByArticle } from './finalForecast.js'

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`)
const sum = (it) => [...it].reduce((s, v) => s + v, 0)

/* ---------------------------------------------------------- ownership --- */

test('recipe ownership: active groups own, the inactive Slice group does not, FM owns nothing', () => {
  assert.deepEqual(activeOwnersOf('Slice Final Food Recipes'), ['SLC'])
  assert.deepEqual(activeOwnersOf('  slice   final food recipes '), ['SLC'])
  assert.deepEqual(activeOwnersOf('Inactive Slice Final Food Recipes(Old)'), [])
  assert.equal(isInactiveGroup('Inactive Slice Final Food Recipes(Old)'), true)
  assert.deepEqual(activeOwnersOf('FM Finished Item'), [])
  assert.deepEqual(activeOwnersOf('MM-Final Food Recipe'), ['MM'])
})

test('Recipe Kind per brand: Recipe, Recipe — No Demand, Non-recipe', () => {
  assert.equal(recipeKindFor({ recipeBrand: true, pmDemand: true }), RECIPE_KIND.RECIPE)
  assert.equal(recipeKindFor({ recipeBrand: true, pmDemand: false }), RECIPE_KIND.NO_DEMAND)
  assert.equal(recipeKindFor({ recipeBrand: false, pmDemand: false }), RECIPE_KIND.NON_RECIPE)
})

/* ------------------------------------------------------- decision MC --- */

const mcMonths = (obj) => new Map(Object.entries(obj).map(([m, v]) => [m, v === null ? null : new Map(Object.entries(v))]))
const closed = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']

test('closed forecast month decides on its own MC', () => {
  const byMonth = mcMonths({ '2026-10': { '1|MM': 86716 }, '2026-09': { '1|MM': 0 } })
  const d = decideMc({ article: '1', brand: 'MM', month: '2026-10', closed, byMonth })
  assert.deepEqual(d, { value: 86716, month: '2026-10', status: MC_STATUS.RECORD, lookback: 0 })
})

test('open or future month decides on the latest closed month', () => {
  const byMonth = mcMonths({ '2026-11': { '1|SS': 22591 }, '2026-10': {}, '2026-09': {} })
  for (const month of ['2026-12', '2027-01', '2027-06']) {
    const d = decideMc({ article: '1', brand: 'SS', month, closed, byMonth })
    assert.equal(d.month, '2026-11')
    assert.equal(d.status, MC_STATUS.RECORD)
  }
})

test('missing record looks back up to three closed months; a zero record is zero, not missing', () => {
  const byMonth = mcMonths({ '2026-11': {}, '2026-10': {}, '2026-09': { '1|PAT': 0 }, '2026-08': { '1|PAT': 50 } })
  const d = decideMc({ article: '1', brand: 'PAT', month: '2027-01', closed, byMonth })
  assert.deepEqual(d, { value: 0, month: '2026-09', status: MC_STATUS.ZERO, lookback: 2 })
})

test('no record in the three months is NO_RECORD (never zero), even if an older month has one', () => {
  const byMonth = mcMonths({ '2026-11': {}, '2026-10': {}, '2026-09': {}, '2026-08': { '1|BUR': 5 } })
  const d = decideMc({ article: '1', brand: 'BUR', month: '2027-01', closed, byMonth })
  assert.equal(d.status, MC_STATUS.NO_RECORD)
  assert.equal(d.value, null)
})

test('MC unreadable is UNAVAILABLE, never zero or no-record', () => {
  assert.equal(decideMc({ article: '1', brand: 'BBT', month: '2027-01', closed: null, byMonth: new Map() }).status, MC_STATUS.UNAVAILABLE)
  const byMonth = mcMonths({ '2026-11': null, '2026-10': null, '2026-09': null })
  assert.equal(decideMc({ article: '1', brand: 'BBT', month: '2027-01', closed, byMonth }).status, MC_STATUS.UNAVAILABLE)
  // older than MC's window: nothing closed before it
  assert.equal(decideMc({ article: '1', brand: 'BBT', month: '2025-01', closed, byMonth }).status, MC_STATUS.UNAVAILABLE)
})

/* ------------------------------------------------------ source rule --- */

const base = { pm: 100, pmBuildOk: true, nr: 40, wh: 60, latestNeg: false, allNeg: false }
const mc = (status, value = status === MC_STATUS.RECORD ? 10 : status === MC_STATUS.ZERO ? 0 : null) => ({ status, value })

test('recipe brand: MC > 0, no record, unavailable -> Product Mix; negative flags never override it', () => {
  for (const status of [MC_STATUS.RECORD, MC_STATUS.NO_RECORD, MC_STATUS.UNAVAILABLE]) {
    const s = selectBrandSource({ ...base, recipeBrand: true, mc: mc(status), latestNeg: true, allNeg: true })
    assert.equal(s.source, FINAL_SOURCE.PRODUCT_MIX)
    assert.equal(s.qty, 100)
    assert.equal(s.negException, false)
  }
})

test('recipe brand, MC = 0 -> NR Brand; NR missing -> WH; nothing -> blank', () => {
  assert.deepEqual(selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.ZERO) }).source, FINAL_SOURCE.NR_BRAND)
  const wh = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.ZERO), nr: null })
  assert.equal(wh.source, FINAL_SOURCE.WAREHOUSE)
  assert.equal(wh.flag, FINAL_FLAG.NR_UNAVAILABLE_USED_WH)
  const none = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.ZERO), nr: null, wh: null })
  assert.equal(none.qty, null)
})

test('recipe brand, MC = 0, latest or all six months negative -> WH, else NR Brand', () => {
  const latest = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.ZERO), latestNeg: true })
  assert.equal(latest.source, FINAL_SOURCE.WAREHOUSE)
  assert.equal(latest.negException, true)
  const all = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.ZERO), allNeg: true, wh: null })
  assert.equal(all.source, FINAL_SOURCE.NR_BRAND)
  assert.equal(all.flag, FINAL_FLAG.NEGATIVE_EXCEPTION)
})

test('non-recipe brand: NR Brand first, WH only when NR is missing, negative flags ignored', () => {
  const s = selectBrandSource({ ...base, recipeBrand: false, mc: null, latestNeg: true, allNeg: true })
  assert.equal(s.source, FINAL_SOURCE.NR_BRAND)
  assert.equal(s.qty, 40)
  assert.equal(selectBrandSource({ ...base, recipeBrand: false, nr: null }).source, FINAL_SOURCE.WAREHOUSE)
  // future month: no consumption, no MC - the forecast still shows
  assert.equal(selectBrandSource({ recipeBrand: false, nr: 150, wh: 120 }).qty, 150)
})

test('missing Product Mix: 0 when the brand build completed; NR Brand fallback when it did not', () => {
  const ok = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.RECORD), pm: null, pmBuildOk: true })
  assert.deepEqual([ok.qty, ok.source, ok.flag], [0, FINAL_SOURCE.PRODUCT_MIX, FINAL_FLAG.NO_FORECAST_DEMAND])
  // Build unavailable (year forecast not built): NR Brand when available
  const nr = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.RECORD), pm: null, pmBuildOk: false })
  assert.deepEqual([nr.qty, nr.source], [40, FINAL_SOURCE.NR_BRAND])
  // NR Brand also unavailable: WH Forecast
  const wh = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.RECORD), pm: null, pmBuildOk: false, nr: null })
  assert.deepEqual([wh.qty, wh.source], [60, FINAL_SOURCE.WAREHOUSE])
  // Nothing available: blank and flagged
  const none = selectBrandSource({ ...base, recipeBrand: true, mc: mc(MC_STATUS.RECORD), pm: null, pmBuildOk: false, nr: null, wh: null })
  assert.deepEqual([none.qty, none.flag], [null, FINAL_FLAG.PM_COVERAGE_UNAVAILABLE])
})

/* ------------------------------------------- hybrid article 101600001 --- */

const OWNERS = new Set(['CHP', 'SS', 'SLC', 'BUR', 'MM', 'TBL'])
const owners = (a) => (a === '101600001' ? OWNERS : new Set())
const novMc = {
  closed,
  byMonth: mcMonths({
    '2026-11': { '101600001|MM': 75264, '101600001|CHP': 1387, '101600001|BBT': 0, '101600001|PAT': 0, '101600001|SS': 22591 },
    '2026-10': {},
    '2026-09': {},
  }),
}
const cup = (extra) => ({ 'Item No.': '101600001', Item: '2 Oz Clear Souffle Cup W/Lid', BU: 'Each', 'Node Type': 'RAW', ...extra })
const passFor = (brand) =>
  ({
    MM: [
      cup({ 'Recipe Group': 'MM-Final Food Recipe', Component_Forecast_Qty: 64190, WH_Constant_Forecast_Qty: 57349, NR_Brand_Forecast_Qty: 59045, NR_Brand_Latest_Neg: true, NR_Brand_Forecast_Status: 'ok' }),
      cup({ 'Recipe Group': 'MM-Outlet Semi-Finished items', Component_Forecast_Qty: 596 }),
    ],
    CHP: [cup({ 'Recipe Group': 'Chilipepper Final Product', Component_Forecast_Qty: 1471, WH_Constant_Forecast_Qty: 5684, NR_Brand_Forecast_Qty: 4183, NR_Brand_Forecast_Status: 'ok' })],
    BBT: [cup({ 'Recipe Group': 'Recipe found no demand — from MC consumption', 'Recipe Kind': 'Non-recipe', Component_Forecast_Qty: null, NR_Brand_Forecast_Qty: 1405, NR_Brand_Forecast_Status: 'ok' })],
    PAT: [cup({ 'Recipe Group': 'Recipe found no demand — from MC consumption', 'Recipe Kind': 'Non-recipe', Component_Forecast_Qty: null, NR_Brand_Forecast_Qty: 104, NR_Brand_Latest_Neg: true, NR_Brand_Forecast_Status: 'ok' })],
    SS: [cup({ 'Recipe Group': 'Recipe found no demand — from outbound', Component_Forecast_Qty: null, WH_Constant_Forecast_Qty: 20739, NR_Brand_Forecast_Qty: 19436, NR_Brand_Forecast_Status: 'ok' })],
  })[brand]
const stampBrand = (brand) => stampBrandFinal(passFor(brand), { brand, month: '2027-01', owners, mc: novMc, pmBuildOk: true })
const finalOf = (rows) => rows.filter((r) => r.Final_Forecast_Qty !== undefined)

test('101600001: CHP/MM recipe brands take Product Mix, BBT/PAT non-recipe take NR Brand', () => {
  const mm = stampBrand('MM')
  assert.equal(finalOf(mm).length, 1, 'one anchor per article x brand')
  assert.equal(finalOf(mm)[0].Final_Forecast_Qty, 64190 + 596)
  assert.equal(finalOf(mm)[0].Final_Forecast_Source, FINAL_SOURCE.PRODUCT_MIX, 'MC > 0 beats the negative flag')
  assert.equal(finalOf(mm)[0].MC_Decision_Month, '2026-11')
  assert.ok(mm.every((r) => r['Recipe Kind'] === RECIPE_KIND.RECIPE))
  const bbt = stampBrand('BBT')
  assert.equal(finalOf(bbt)[0].Final_Forecast_Source, FINAL_SOURCE.NR_BRAND)
  assert.equal(finalOf(bbt)[0].Final_Forecast_Qty, 1405)
  assert.equal(finalOf(bbt)[0].MC_Decision_Status, null, 'a non-recipe brand is not decided by MC')
  assert.equal(bbt[0]['Recipe Kind'], RECIPE_KIND.NON_RECIPE)
  // PAT's latest month is negative, but the exception is for recipe brands only
  assert.equal(finalOf(stampBrand('PAT'))[0].Final_Forecast_Source, FINAL_SOURCE.NR_BRAND)
})

test('a recipe brand with zero Product Mix stays a recipe brand (Recipe — No Demand), and MC > 0 gives 0', () => {
  const ss = stampBrand('SS')
  assert.equal(ss[0]['Recipe Kind'], RECIPE_KIND.NO_DEMAND)
  assert.equal(ss[0].Final_Forecast_Qty, 0)
  assert.equal(ss[0].Final_Forecast_Status, FINAL_FLAG.NO_FORECAST_DEMAND)
})

test('Brand hidden and Brand shown give the same total; the merged row keeps every brand', () => {
  const passes = ['MM', 'CHP', 'BBT', 'PAT', 'SS'].map(stampBrand)
  const shown = sum(passes.flat().map((r) => Number(r.Final_Forecast_Qty) || 0))
  const key = (r) => `${r['Recipe Group']}|${r.Item}|${r.BU}|${r.LocationID ?? ''}|${r.Recipe_Kind_Basis === 'brand' ? r['Recipe Kind'] : ''}`
  const hidden = reconcileFinalTop(
    mergeRows(passes, { key, sum: ['Final_Forecast_Qty', 'Component_Forecast_Qty'], keepNull: ['Final_Forecast_Qty'], concat: ['Final_Forecast_Brands'] })
  )
  close(sum(hidden.map((r) => Number(r.Final_Forecast_Qty) || 0)), shown)
  close(shown, 64786 + 1471 + 1405 + 104 + 0)
  // BBT and PAT (non-recipe) share a row; the label is per brand, so SS's no-demand row stays apart
  const nr = hidden.find((r) => r['Recipe Group'] === 'Recipe found no demand — from MC consumption')
  assert.deepEqual(nr.Final_Forecast_Brands.map((e) => e.brand).sort(), ['BBT', 'PAT'])
  assert.equal(nr.Final_Forecast_Source, FINAL_SOURCE.NR_BRAND)
  assert.equal(nr.MC_Decision_Status, null)
})

test('ownership unreadable: falls back to "has a mix row", flagged, labels left alone', () => {
  const rows = stampBrandFinal(passFor('BBT'), { brand: 'BBT', month: '2027-01', owners: null, mc: novMc, pmBuildOk: true })
  assert.equal(rows[0]['Recipe Kind'], 'Non-recipe', 'unchanged')
  assert.equal(rows[0].Recipe_Kind_Basis, undefined)
  assert.equal(rows[0].Final_Forecast_Status, FINAL_FLAG.OWNERSHIP_UNAVAILABLE)
})

/* ------------------------------------------------------ multi-month --- */

test('monthPieces splits by calendar month, clipped to the window', () => {
  assert.deepEqual(monthPieces('2026-12-01', '2026-12-16').map((p) => p.month), ['2026-12'])
  assert.deepEqual(monthPieces('2026-10-15', '2027-01-10'), [
    { month: '2026-10', from: '2026-10-15', to: '2026-10-31' },
    { month: '2026-11', from: '2026-11-01', to: '2026-11-30' },
    { month: '2026-12', from: '2026-12-01', to: '2026-12-31' },
    { month: '2027-01', from: '2027-01-01', to: '2027-01-10' },
  ])
})

test('each month decides on its own MC; the window adds the months', () => {
  const mcAll = {
    closed,
    byMonth: mcMonths({
      '2026-10': { '101600001|SS': 11399 },
      '2026-11': { '101600001|SS': 0 },
      '2026-09': { '101600001|SS': 0 },
      '2026-08': {},
    }),
  }
  const month = (m, pm, nr) =>
    stampBrandFinal([cup({ 'Recipe Group': 'Shaker Final Food Recipes', Component_Forecast_Qty: pm, NR_Brand_Forecast_Qty: nr, NR_Brand_Forecast_Status: 'ok' })], {
      brand: 'SS',
      month: m,
      owners,
      mc: mcAll,
      pmBuildOk: true,
    })
  const oct = month('2026-10', 18000, 15000) // own MC 11,399 > 0 -> Product Mix
  const jan = month('2027-01', 20000, 19000) // latest closed (Nov) = 0 -> NR Brand
  assert.equal(oct[0].Final_Forecast_Source, FINAL_SOURCE.PRODUCT_MIX)
  assert.equal(oct[0].MC_Decision_Month, '2026-10')
  assert.equal(jan[0].Final_Forecast_Source, FINAL_SOURCE.NR_BRAND)
  assert.equal(jan[0].MC_Decision_Month, '2026-11')
  const entries = combineMonthlyEntries([oct, jan])
  const e = entries.get('101600001').get('SS')
  assert.equal(e.qty, 18000 + 19000)
  assert.equal(e.source, 'Mixed')
  assert.deepEqual(e.months.map((m) => [m.month, m.source, m.mcMonth]), [
    ['2026-10', FINAL_SOURCE.PRODUCT_MIX, '2026-10'],
    ['2027-01', FINAL_SOURCE.NR_BRAND, '2026-11'],
  ])
  const window = stampMonthlyFinal([cup({ 'Recipe Group': 'Shaker Final Food Recipes', Component_Forecast_Qty: 38000 })], entries, { brandSplit: false })
  assert.equal(window[0].Final_Forecast_Qty, 37000)
})

test('combineMonths keeps a blank month visible as incomplete', () => {
  const e = combineMonths([
    { brand: 'MM', article: '1', month: '2026-12', qty: 10, source: 'NR Brand', flag: 'ok' },
    { brand: 'MM', article: '1', month: '2027-01', qty: null, source: 'Product Mix', flag: 'pm_coverage_unavailable' },
  ])
  assert.equal(e.qty, 10)
  assert.equal(e.incomplete, true)
})

/* -------------------------------------------------------- branches --- */

test('allocateExact adds up exactly, remainder on the largest part', () => {
  const parts = allocateExact(100, new Map([['A', 1], ['B', 1], ['C', 1]]))
  assert.equal(sum(parts.values()), 100)
  assert.equal(allocateExact(100, new Map([['A', 0]])), null)
})

const branchEntry = (source, qty, extra = {}) =>
  new Map([['101600001', { brand: 'MM', article: '101600001', qty, source, flag: 'ok', group: 'MM-Final Food Recipe', item: 'Cup', bu: 'Each', node: 'RAW', recipeKind: 'Recipe', ...extra }]])

test('Product Mix splits by native branch shares and reconciles exactly with the brand figure', () => {
  const rows = [
    cup({ LocationID: 'A', 'Recipe Group': 'MM-Final Food Recipe', Component_Forecast_Qty: 300 }),
    cup({ LocationID: 'B', 'Recipe Group': 'MM-Final Food Recipe', Component_Forecast_Qty: 100 }),
  ]
  // native branch total 400 differs from the brand figure 64,786: shares, not the native figures
  const out = allocateBranchFinal(rows, { brand: 'MM', entries: branchEntry(FINAL_SOURCE.PRODUCT_MIX, 64786), nativePm: nativePmOf(rows), nrWeigher: null, splitByBranch: true })
  const a = out.find((r) => r.LocationID === 'A').Final_Forecast_Qty
  const b = out.find((r) => r.LocationID === 'B').Final_Forecast_Qty
  assert.equal(a + b, 64786)
  close(a / b, 3)
  assert.equal(out.length, 2, 'no extra rows')
})

test('NR Brand splits by branch weights, adds rows where a branch had none, reconciles exactly', () => {
  const weigher = () => new Map([['A', { weight: 3 }], ['C', { weight: 1 }], ['D', { weight: 0 }]])
  const rows = [cup({ LocationID: 'A', 'Recipe Group': 'x', Component_Forecast_Qty: null })]
  const out = allocateBranchFinal(rows, { brand: 'BBT', entries: branchEntry(FINAL_SOURCE.NR_BRAND, 1405), nativePm: new Map(), nrWeigher: weigher, splitByBranch: true })
  const total = sum(out.map((r) => Number(r.Final_Forecast_Qty) || 0))
  assert.equal(total, 1405)
  assert.ok(out.find((r) => r.LocationID === 'C' && r.Final_Forecast_Allocated))
  assert.equal(out.find((r) => r.LocationID === 'D'), undefined, 'zero weight, no row')
})

test('WH is never split: it stays whole on a brand-level row', () => {
  const rows = [cup({ LocationID: 'A', Component_Forecast_Qty: 5 })]
  const out = allocateBranchFinal(rows, {
    brand: 'YP',
    entries: branchEntry(FINAL_SOURCE.WAREHOUSE, 80),
    nativePm: nativePmOf(rows),
    nrWeigher: () => new Map([['A', { weight: 1 }]]),
    splitByBranch: true,
  })
  const brandLevel = out.filter((r) => r.LocationID === BRAND_LEVEL_LOCATION)
  assert.equal(brandLevel.length, 1)
  assert.equal(brandLevel[0].Final_Forecast_Qty, 80)
  assert.equal(brandLevel[0].Final_Forecast_Brands[0].allocation, 'brand_level_wh')
  assert.equal(out.find((r) => r.LocationID === 'A').Final_Forecast_Qty, undefined)
})

test('no reliable branch basis: the quantity goes to the brand-level row, not spread by guess', () => {
  const out = allocateBranchFinal([], { brand: 'MM', entries: branchEntry(FINAL_SOURCE.PRODUCT_MIX, 50), nativePm: new Map(), nrWeigher: null, splitByBranch: true })
  assert.equal(out.length, 1)
  assert.equal(out[0].LocationID, BRAND_LEVEL_LOCATION)
  assert.equal(out[0].Final_Forecast_Qty, 50)
})

test('a month mix of sources splits each month by its own source', () => {
  const entries = branchEntry('Mixed', 150, {
    months: [
      { month: '2026-12', qty: 100, source: FINAL_SOURCE.PRODUCT_MIX },
      { month: '2027-01', qty: 50, source: FINAL_SOURCE.WAREHOUSE },
    ],
  })
  const rows = [cup({ LocationID: 'A', Component_Forecast_Qty: 1 }), cup({ LocationID: 'B', Component_Forecast_Qty: 1 })]
  const out = allocateBranchFinal(rows, { brand: 'MM', entries, nativePm: nativePmOf(rows), nrWeigher: null, splitByBranch: true })
  assert.equal(sum(out.map((r) => Number(r.Final_Forecast_Qty) || 0)), 150)
  assert.equal(out.find((r) => r.LocationID === BRAND_LEVEL_LOCATION).Final_Forecast_Qty, 50)
})

test('a branch filter alone: the picked branches are summed on the article row, WH reported unallocated', () => {
  const rows = [cup({ 'Recipe Group': 'MM-Final Food Recipe', Component_Forecast_Qty: 10 })]
  const nativePm = new Map([['101600001|A', 3], ['101600001|B', 1]])
  const out = allocateBranchFinal(rows, {
    brand: 'MM',
    entries: branchEntry(FINAL_SOURCE.PRODUCT_MIX, 400),
    nativePm,
    nrWeigher: null,
    splitByBranch: false,
    keep: new Set(['A']),
  })
  assert.equal(out[0].Final_Forecast_Qty, 300)
})

test('NR branch weights: own rate, new branch at the brand rate, not stocked, negatives left out', () => {
  const months = ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']
  const closedSet = new Set(months)
  const cons = { A: [10, 10, 10, 10, 10, 10], B: [5, 5, -50, 5, 5, 5], N: [], X: [] }
  const sales = { A: 100, B: 100, N: 100, X: 100 }
  const w = nrBranchWeights({
    forecastSales: new Map([['A', 1000], ['B', 1000], ['N', 500], ['X', 1000], ['Z', 0]]),
    months,
    closed: closedSet,
    cons: (loc, m) => cons[loc]?.[months.indexOf(m)],
    sales: (loc) => sales[loc],
    countedMonths: (loc) => ({ A: 6, B: 6, N: 1, X: 6 })[loc] ?? 0,
    weightedConstant,
  })
  assert.equal(w.get('A').basis, 'own')
  close(w.get('A').rate, 0.1)
  assert.equal(w.get('B').basis, 'own')
  close(w.get('B').rate, 0.05, 1e-9) // the negative month is not valid, so it is left out
  assert.equal(w.get('N').basis, 'brand_rate_new')
  assert.ok(w.get('N').weight > 0, 'a new branch is not zero')
  assert.equal(w.get('X').basis, 'not_stocked')
  assert.equal(w.get('X').weight, 0)
  assert.equal(w.get('Z').basis, 'no_forecast_sales')
})

/* ------------------------------------------------------ procurement --- */

test('v2 article rows: total of the brands, basis mixed when they differ, brand breakdown', () => {
  const rows = ['MM', 'BBT', 'SS'].flatMap(stampBrand)
  const [a] = articlesFromRows(rows)
  assert.equal(a.article_number, '101600001')
  assert.equal(a.forecast_qty, 64786 + 1405 + 0)
  assert.equal(a.basis, 'mixed')
  assert.deepEqual(a.brands.map((b) => [b.brand, b.basis]), [['BBT', 'nr_brand'], ['MM', 'product_mix'], ['SS', 'product_mix']])
  assert.equal(a.brands.find((b) => b.brand === 'MM').mc_decision_month, '2026-11')
  const one = articlesFromRows(stampBrand('MM'))[0]
  assert.equal(one.basis, 'product_mix')
})

test('v2 leaves out an article no brand has a figure for (absent, not zero)', () => {
  const rows = stampBrandFinal([cup({ 'Recipe Group': 'x', Component_Forecast_Qty: null })], { brand: 'BBT', month: '2027-01', owners, mc: novMc, pmBuildOk: true })
  assert.deepEqual(articlesFromRows(rows), [])
  assert.equal(entriesFromRows(rows).get('101600001').get('BBT').qty, null)
})

test('v1 compatibility: the v1 rule ignores the new fields entirely', () => {
  const legacy = [
    { 'Item No.': '100', Item: 'Flour', BU: 'KG', 'Recipe Kind': 'Recipe', Component_Forecast_Qty: 10, Sys_Potential_COS: 4, Sys_Consumption: 3 },
    { 'Item No.': '200', Item: 'Gloves', BU: 'PC', 'Recipe Kind': 'Non-recipe', NR_Brand_Forecast_Qty: 7, WH_Constant_Forecast_Qty: 9 },
  ]
  const withNew = legacy.map((r) => ({ ...r, Final_Forecast_Qty: 999, Final_Forecast_Source: 'WH Forecast', Final_Forecast_Brands: [{ brand: 'X', qty: 999 }], MC_Decision_Value: 1 }))
  assert.deepEqual(finalForecastByArticle(withNew), finalForecastByArticle(legacy))
})

test('topFieldsOf: one entry reads as itself, several read Mixed', () => {
  const t = topFieldsOf([
    { qty: 1, source: 'NR Brand', flag: 'ok', mcMonth: null, mcStatus: null },
    { qty: 2, source: 'Product Mix', flag: 'ok', mcMonth: '2026-11', mcStatus: 'record', mcValue: 5 },
  ])
  assert.equal(t.Final_Forecast_Qty, 3)
  assert.equal(t.Final_Forecast_Source, 'Mixed')
  assert.equal(t.MC_Decision_Status, 'mixed')
})

/* ------------------------------------- kitchen use and non-brand (16 Dec) --- */

const zeroMc = { value: 0, month: '2026-11', status: MC_STATUS.ZERO, lookback: 0 }

test('kitchen use: MC 0 in the stores but used at the Central Kitchen keeps Product Mix', () => {
  const sel = selectBrandSource({ recipeBrand: true, mc: zeroMc, pm: 3586, pmBuildOk: true, nr: null, wh: null, kitchenUse: true })
  assert.equal(sel.source, FINAL_SOURCE.PRODUCT_MIX)
  assert.equal(sel.qty, 3586)
  assert.equal(sel.flag, FINAL_FLAG.KITCHEN_USE)
})

test('kitchen use beats the negative exception (a Product Mix route)', () => {
  const sel = selectBrandSource({ recipeBrand: true, mc: zeroMc, pm: 50, pmBuildOk: true, nr: 9, wh: 7, latestNeg: true, kitchenUse: true })
  assert.equal(sel.source, FINAL_SOURCE.PRODUCT_MIX)
  assert.equal(sel.negException, false)
})

test('kitchen use needs a Product Mix figure; without one MC 0 still goes to NR, then WH', () => {
  assert.equal(selectBrandSource({ recipeBrand: true, mc: zeroMc, pm: null, pmBuildOk: true, nr: 12, wh: 5, kitchenUse: true }).source, FINAL_SOURCE.NR_BRAND)
  assert.equal(selectBrandSource({ recipeBrand: true, mc: zeroMc, pm: 0, pmBuildOk: true, nr: null, wh: 5, kitchenUse: true }).source, FINAL_SOURCE.WAREHOUSE)
  // Not a kitchen article: unchanged rule.
  assert.equal(selectBrandSource({ recipeBrand: true, mc: zeroMc, pm: 40, pmBuildOk: true, nr: 12, wh: 5, kitchenUse: false }).source, FINAL_SOURCE.NR_BRAND)
})

test('stampBrandFinal passes the kitchen set through', () => {
  const rows = [{ 'Item No.': '105900027', Item: 'Foil', BU: 'Each', Component_Forecast_Qty: 3586, NR_Brand_Forecast_Status: 'Consumption history unavailable' }]
  const mc = { closed: ['2026-11'], byMonth: new Map([['2026-11', new Map([['105900027|PAT', 0]])]]) }
  const owners = () => new Set(['PAT'])
  const yes = stampBrandFinal(rows, { brand: 'PAT', month: '2026-11', owners, mc, pmBuildOk: true, kitchen: new Set(['105900027']) })
  assert.equal(yes[0].Final_Forecast_Qty, 3586)
  assert.equal(yes[0].Final_Forecast_Status, FINAL_FLAG.KITCHEN_USE)
  const no = stampBrandFinal(rows, { brand: 'PAT', month: '2026-11', owners, mc, pmBuildOk: true, kitchen: null })
  assert.equal(no[0].Final_Forecast_Qty, null)
})

const blankEntry = (article, brand, flag = FINAL_FLAG.NO_SOURCE) => ({ brand, article, qty: null, source: null, flag })

test('non-brand: an article no brand has a figure for takes its WH Forecast (Brand hidden)', () => {
  const rows = [
    { 'Recipe Group': 'No recipe — from outbound', Item: 'Bag', 'Item No.': '105600034', BU: 'Each', WH_Constant_Forecast_Qty: 83490 },
    { 'Recipe Group': 'X', Item: 'Napkin', 'Item No.': '104900005', BU: 'Each', WH_Constant_Forecast_Qty: 100, WH_Forecast_Unrounded: 95.5,
      Final_Forecast_Brands: [blankEntry('104900005', 'BBT')], Final_Forecast_Qty: null },
  ]
  const out = stampNonBrandFinal(rows, { month: '2027-01', brandSplit: false })
  assert.equal(out.length, 2)
  assert.equal(out[0].Final_Forecast_Qty, 83490)
  assert.equal(out[0].Final_Forecast_Source, FINAL_SOURCE.WAREHOUSE)
  assert.equal(out[0].Final_Forecast_Brands[0].brand, NON_BRAND)
  assert.equal(out[0].Final_Forecast_Brands[0].flag, FINAL_FLAG.NON_BRAND_WH)
  // Unrounded WH is used, and the brand's blank entry is kept beside it.
  assert.equal(out[1].Final_Forecast_Qty, 95.5)
  assert.equal(out[1].Final_Forecast_Brands.length, 2)
})

test('non-brand: not added where a brand has a figure, or where a Product Mix build failed', () => {
  const rows = [
    { Item: 'A', 'Item No.': '1', BU: 'Each', WH_Constant_Forecast_Qty: 50, Final_Forecast_Qty: 10,
      Final_Forecast_Brands: [{ brand: 'SS', article: '1', qty: 10, source: FINAL_SOURCE.PRODUCT_MIX, flag: FINAL_FLAG.OK }] },
    { Item: 'B', 'Item No.': '2', BU: 'Each', WH_Constant_Forecast_Qty: 50,
      Final_Forecast_Brands: [blankEntry('2', 'TBL', FINAL_FLAG.PM_COVERAGE_UNAVAILABLE)] },
    { Item: 'C', 'Item No.': '3', BU: 'Each', WH_Constant_Forecast_Qty: 0 },
  ]
  const out = stampNonBrandFinal(rows, { month: '2027-01', brandSplit: false })
  assert.equal(out[0].Final_Forecast_Qty, 10)
  assert.equal(out[1].Final_Forecast_Qty, undefined)
  assert.equal(out[2].Final_Forecast_Qty, undefined)
})

test('non-brand with Brand shown: on the row with no brand, or a row of its own; totals match Brand hidden', () => {
  const rows = [
    { CHAINID: 'PAT', 'Recipe Group': 'patty', Item: 'Foil', 'Item No.': '9', BU: 'Each', WH_Constant_Forecast_Qty: 1563,
      Final_Forecast_Brands: [blankEntry('9', 'PAT')], Final_Forecast_Qty: null },
  ]
  const shown = stampNonBrandFinal(rows, { month: '2027-01', brandSplit: true })
  assert.equal(shown.length, 2)
  assert.equal(shown[0].Final_Forecast_Qty, null) // PAT's own figure is untouched
  assert.equal(shown[1].CHAINID, null)
  assert.equal(shown[1].Final_Forecast_Qty, 1563)
  const hidden = stampNonBrandFinal(rows, { month: '2027-01', brandSplit: false })
  close(sum(shown.map((r) => Number(r.Final_Forecast_Qty) || 0)), sum(hidden.map((r) => Number(r.Final_Forecast_Qty) || 0)))
})

test('non-brand in a branch view: one brand-level row, never split; a branch filter reports it unallocated', () => {
  const e = { brand: NON_BRAND, article: '5', qty: 400, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.NON_BRAND_WH, item: 'Sticker', bu: 'Each' }
  const entries = new Map([['5', new Map([[NON_BRAND, e]])]])
  const rows = [{ 'Item No.': '5', Item: 'Sticker', BU: 'Each', LocationID: '101' }]
  const split = nonBrandBranchFinal(rows, entries, { splitByBranch: true })
  assert.equal(split.length, 2)
  assert.equal(split[1].LocationID, BRAND_LEVEL_LOCATION)
  assert.equal(split[1].Final_Forecast_Qty, 400)
  assert.equal(split.filter((r) => r.LocationID !== BRAND_LEVEL_LOCATION && r.Final_Forecast_Qty).length, 0)
  const picked = nonBrandBranchFinal(rows, entries, { splitByBranch: false })
  assert.equal(picked.length, 1)
  assert.equal(picked[0].Final_Forecast_Unallocated, 400)
  assert.equal(picked[0].Final_Forecast_Qty, undefined)
})

test('non-brand over several months: Brand shown gets its own row with the summed figure', () => {
  const m = (month, qty) => [{ 'Item No.': '5', Item: 'Sticker', BU: 'Each', Final_Forecast_Qty: qty,
    Final_Forecast_Brands: [{ brand: NON_BRAND, article: '5', month, qty, source: FINAL_SOURCE.WAREHOUSE, flag: FINAL_FLAG.NON_BRAND_WH, item: 'Sticker', bu: 'Each' }] }]
  const entries = combineMonthlyEntries([m('2026-12', 100), m('2027-01', 150)])
  const windowRows = [{ CHAINID: 'SS', 'Item No.': '5', Item: 'Sticker', BU: 'Each', WH_Constant_Forecast_Qty: 250 }]
  const out = stampMonthlyFinal(windowRows, entries, { brandSplit: true })
  const nb = out.find((r) => r.CHAINID === null)
  assert.ok(nb)
  assert.equal(nb.Final_Forecast_Qty, 250)
  assert.equal(out.find((r) => r.CHAINID === 'SS').Final_Forecast_Qty, undefined)
})
