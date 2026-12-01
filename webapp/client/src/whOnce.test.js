import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WH_ONCE_KEYS, rememberOnce, totalOnce, sumOncePerArticle } from './whOnce.js'

/*
 * 2 OZ CLEAR SOUFFLE CUP (101600001), as Article Detail received it on 1 Dec
 * 2026: one row per brand plus the "–" row, every one carrying the same
 * warehouse pool - 116,000 in the warehouse, 106,000 on order - and its own
 * brand's WH forecast.
 */
const CUP = '101600001'
const brandRows = [
  ['–', 27564], ['CHP', 4053], ['SS', 16650], ['SLC', 8740], ['BUR', 1951], ['MM', 46436], ['TBL', 112414],
].map(([brand, fc]) => ({
  'Item No.': CUP,
  CHAINID: brand,
  WH_Constant_Forecast_Qty: fc,
  WH_Opening_SOH: 116000,
  WH_Closing_SOH: 116000,
  Open_PO_Qty: 106000,
}))

// The plain 'sum' total the three columns used to have.
const plainSum = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0)

test('Brand visible: the Total row counts the warehouse pool once, not once per brand', () => {
  assert.equal(plainSum(brandRows, 'WH_Closing_SOH'), 812000, 'the old total, for reference')
  assert.equal(sumOncePerArticle(brandRows, 'WH_Closing_SOH'), 116000)
  assert.equal(sumOncePerArticle(brandRows, 'WH_Opening_SOH'), 116000)
  assert.equal(sumOncePerArticle(brandRows, 'Open_PO_Qty'), 106000)
})

test('Brand visible: brand-specific WH forecast is still summed across brands', () => {
  assert.equal(plainSum(brandRows, 'WH_Constant_Forecast_Qty'), 217808)
})

test('Brand visible: each brand row keeps showing the shared 116,000', () => {
  for (const r of brandRows) assert.equal(r.WH_Closing_SOH, 116000)
})

// The fold, as ComponentLevel runs it: first row starts the memo, every later
// row of the group is remembered into it, and the folded figure is totalOnce.
const fold = (rows) => {
  const memo = rememberOnce(new Map(), rows[0], 0)
  rows.slice(1).forEach((r, i) => rememberOnce(memo, r, i + 1))
  return Object.fromEntries(WH_ONCE_KEYS.map((k) => [k, totalOnce(memo, k)]))
}

test('Brand hidden: the merged row shows the pool once, not twice', () => {
  // The two warehouse-carrying rows that were added into 232,000 / 212,000.
  const merged = fold([brandRows[0], brandRows[1]])
  assert.deepEqual(merged, { WH_Opening_SOH: 116000, WH_Closing_SOH: 116000, Open_PO_Qty: 106000 })
  // And with every brand row in the group.
  assert.deepEqual(fold(brandRows), { WH_Opening_SOH: 116000, WH_Closing_SOH: 116000, Open_PO_Qty: 106000 })
})

test('a group of several articles still adds them - once each', () => {
  const other = { 'Item No.': '101600002', WH_Closing_SOH: 5000, WH_Opening_SOH: 4000, Open_PO_Qty: 0 }
  const merged = fold([brandRows[0], brandRows[3], other, { ...other, CHAINID: 'MM' }])
  assert.deepEqual(merged, { WH_Opening_SOH: 120000, WH_Closing_SOH: 121000, Open_PO_Qty: 106000 })
  assert.equal(sumOncePerArticle([...brandRows, other, other], 'WH_Closing_SOH'), 121000)
})

test('a reading on a later row fills a gap; no reading stays blank on the row, 0 in the total', () => {
  const blankFirst = { 'Item No.': CUP, WH_Closing_SOH: null, WH_Opening_SOH: undefined, Open_PO_Qty: null }
  assert.equal(fold([blankFirst, brandRows[2]]).WH_Closing_SOH, 116000)
  assert.deepEqual(fold([blankFirst, { ...blankFirst }]), { WH_Opening_SOH: null, WH_Closing_SOH: null, Open_PO_Qty: null })
  assert.equal(sumOncePerArticle([blankFirst], 'WH_Closing_SOH'), 0)
  // Zero is a reading, not a gap.
  assert.equal(fold([{ 'Item No.': CUP, WH_Closing_SOH: 0 }, brandRows[0]]).WH_Closing_SOH, 0)
})

test('rows with no article number are never merged with each other', () => {
  const prep = [{ 'Item No.': '', WH_Closing_SOH: 10 }, { 'Item No.': '', WH_Closing_SOH: 10 }]
  assert.equal(sumOncePerArticle(prep, 'WH_Closing_SOH'), 20)
})
