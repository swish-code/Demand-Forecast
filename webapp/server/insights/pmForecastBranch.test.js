import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assembleByBranch, splitByProven } from './pmForecast.js'
import { assemblePm } from './recipeLevel.js'
import { branchForecasts, usageFactors } from './rawL1Forecast.js'

const rows = [
  { day: '2026-10-01', plu: '1', branch: 'AAA', loc: 'AAA', q: 10 },
  { day: '2026-10-01', plu: '2', branch: 'AAA', loc: 'AAA', q: 4 },
  { day: '2026-10-02', plu: '1', branch: 'VIB', loc: 'YRD', q: 6 },
  { day: '2026-10-03', plu: '1', branch: 'VIB', loc: 'YRD', q: 100 }, // a proven day
]
const lines = [
  { plu: '1', article: 'X', qty: 2, item: 'x', bu: 'G' },
  { plu: '2', article: 'Y', qty: 1, item: 'y', bu: 'G' },
]
const proven = new Set(['2026-10-03'])
const dated = new Map([['VIB', new Map([['X', 150]])]])

test('the branches add up to the brand figure', () => {
  const byBranch = assembleByBranch(rows, proven, lines, dated)
  const brand = assemblePm(splitByProven(rows, proven), lines)
  brand.set('X', brand.get('X') + 150)
  const sum = new Map()
  for (const [, { forecast }] of byBranch) for (const [a, q] of forecast) sum.set(a, (sum.get(a) ?? 0) + q)
  assert.deepEqual([...sum].sort(), [...brand].sort())
  assert.equal(byBranch.get('VIB').loc, 'YRD')
  assert.equal(byBranch.get('VIB').forecast.get('X'), 12 + 150)
})

test('a branch without two clean counted months takes the brand factor', () => {
  const byBranch = assembleByBranch(rows, proven, lines, dated)
  const brandFactors = new Map([['X', { factor: 1.2, months: 3 }]])
  const months = [
    { byBranch: new Map([['AAA', { forecast: new Map([['X', 20000]]), consumption: new Map([['X', 30000]]) }]]) },
    { byBranch: new Map([['AAA', { forecast: new Map([['X', 20000]]), consumption: new Map([['X', 30000]]) }]]) },
  ]
  const out = branchForecasts(byBranch, months, brandFactors)
  assert.equal(out.get('AAA').usage.get('X').source, 'branch')
  assert.ok(out.get('AAA').usage.get('X').factor > 1.2)
  assert.equal(out.get('VIB').usage.get('X').source, 'brand')
  assert.equal(out.get('VIB').usage.get('X').factor, 1.2)
  assert.equal(out.get('AAA').usage.get('Y').factor, null)
})

test('a small branch volume is pulled towards the brand factor, not 1.0', () => {
  const months = [1, 2].map(() => ({ forecast: new Map([['X', 10]]), consumption: new Map([['X', 20]]) }))
  const f = usageFactors(months, { prior: new Map([['X', 1.5]]) }).get('X').factor
  assert.ok(Math.abs(f - 1.5) < 0.01)
})
