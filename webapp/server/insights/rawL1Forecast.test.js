import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleRawL1, assembleStore, applyUsageFactor, isRawArticle } from './rawL1Forecast.js'

const file = (level1 = {}, types = {}) => ({
  level1: new Map(Object.entries(level1)),
  types: new Map(Object.entries(types).map(([a, t]) => [a, new Set(t)])),
})

test('forecast units x MC store recipe, summed per article', () => {
  const out = assembleRawL1(
    new Map([['100', 10], ['200', 4]]),
    new Map([['100', [['A', 1, 'Box']]], ['200', [['A', 2, 'Box'], ['B', 0.5, 'Sheet']]]]),
    file()
  )
  assert.deepEqual([...out], [['A', 18], ['B', 2]])
})

test("MC's lines win over the recipe file; the file is the fallback for a PLU MC lacks", () => {
  const out = assembleRawL1(
    new Map([['100', 10], ['300', 3]]),
    new Map([['100', [['A', 1, 'Box']]]]),
    file({ 100: [['X', 9]], 300: [['C', 2]] })
  )
  assert.deepEqual([...out], [['A', 10], ['C', 6]])
})

test('prepared (PA) articles are not RAW and are left out', () => {
  const out = assembleRawL1(
    new Map([['100', 5]]),
    new Map([['100', [['A', 1, 'Bun'], ['P', 1, 'Marinated Chicken (PA)'], ['Q', 1, 'Sauce']]]]),
    file({}, { Q: ['PA'] })
  )
  assert.deepEqual([...out], [['A', 5]])
})

test('RAW in the recipe file anywhere stays RAW', () => {
  assert.equal(isRawArticle(new Set(['PA', 'RAW']), 'x'), true)
  assert.equal(isRawArticle(undefined, 'Napkin'), true)
  assert.equal(isRawArticle(undefined, 'Filling (PA)'), false)
})

test('PA articles a store receives are forecast too, from MC or the stop-at-PA file lines', () => {
  const out = assembleStore(
    new Map([['100', 5], ['300', 2]]),
    new Map([['100', [['A', 1, 'Bun'], ['P', 0.2, 'Marinated Chicken (PA)']]]]),
    { ...file({ 300: [['R', 1]] }), pa: new Map([['300', [['Q', 0.5]]]]) }
  )
  assert.deepEqual([...out], [['A', 5], ['P', 1], ['R', 2], ['Q', 1]])
})

test('usage factor: last counted month, shrunk towards 1 for small articles, never sees the target month', () => {
  const big = applyUsageFactor(new Map([['A', 100000]]), {
    forecast: new Map([['A', 100000]]),
    consumption: new Map([['A', 120000]]),
  })
  // w = 100000 / 105000; factor = w * 1.2 + (1 - w)
  assert.ok(Math.abs(big.get('A') - 100000 * ((100000 / 105000) * 1.2 + 5000 / 105000)) < 1e-6)
  const small = applyUsageFactor(new Map([['B', 100]]), { forecast: new Map([['B', 100]]), consumption: new Map([['B', 1000]]) })
  assert.ok(small.get('B') < 120) // 100 units of history barely move it
  const none = applyUsageFactor(new Map([['C', 50]]), { forecast: new Map(), consumption: new Map() })
  assert.equal(none.get('C'), 50)
  assert.equal(applyUsageFactor(new Map([['D', 7]]), null).get('D'), 7)
})

test('no units, no forecast', () => {
  assert.equal(assembleRawL1(new Map([['100', 0]]), new Map([['100', [['A', 1, 'Box']]]]), file()).size, 0)
})

test('MC till history is cut on fixed weeks, so neighbouring windows share them', async () => {
  const { weekPieces } = await import('./rawL1Forecast.js')
  const a = weekPieces('2026-10-02', '2026-12-02')
  const b = weekPieces('2026-10-03', '2026-12-03')
  // Contiguous, covering exactly [from, to).
  assert.equal(a[0][0], '2026-10-02')
  assert.equal(a[a.length - 1][1], '2026-12-02')
  for (let i = 1; i < a.length; i++) assert.equal(a[i][0], a[i - 1][1])
  // Every whole week is seven days and is the same piece in both windows.
  const whole = (p) => (Date.parse(p[1]) - Date.parse(p[0])) / 86_400_000 === 7
  const shared = a.filter(whole).map(String)
  assert.ok(shared.length >= 7)
  for (const p of shared) assert.ok(b.map(String).includes(p), p)
  assert.deepEqual(weekPieces('2026-10-02', '2026-10-02'), [])
})

test('the usage adjustment needs two reliable counted months and ignores negative or wild counts', async () => {
  const { usageFactors, SHRINK } = await import('./rawL1Forecast.js')
  const m = (f, c) => ({ forecast: new Map(Object.entries(f)), consumption: new Map(Object.entries(c)) })
  const out = usageFactors([
    m({ A: 100000, B: 100000, C: 100000, D: 40000 }, { A: 110000, B: -1245, C: 500000, D: 44000 }),
    m({ A: 100000, B: 100000, C: 100000 }, { A: 106000, B: 98000, C: 104000 }),
  ])
  // A: both months count, pooled ratio 1.08, shrunk a little towards 1.
  const w = 100000 / (100000 + SHRINK)
  assert.ok(Math.abs(out.get('A').factor - (w * 1.08 + (1 - w))) < 1e-12)
  assert.equal(out.get('A').months, 2)
  // B: the negative count is ignored, leaving one month - not enough.
  assert.equal(out.has('B'), false)
  // C: five times its forecast is not believed; one month left - not enough.
  assert.equal(out.has('C'), false)
  // D: only one month at all.
  assert.equal(out.has('D'), false)
  // Never outside 0.5-2.
  const wild = usageFactors([m({ E: 1e7 }, { E: 2.9e7 }), m({ E: 1e7 }, { E: 2.9e7 })])
  assert.equal(wild.get('E').factor, 2)
})
