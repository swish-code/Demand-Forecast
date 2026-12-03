import test from 'node:test'
import assert from 'node:assert/strict'
import { direction, closeness, closenessMax, weightedCloseness, weightedMean } from './accuracy.js'

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`)

test('over-forecast by 10% reads 90% with direction over; under reads 90% under', () => {
  near(closeness(110, 100), 0.9)
  assert.equal(direction(110, 100), 'over')
  near(closeness(90, 100), 0.9)
  assert.equal(direction(90, 100), 'under')
  assert.equal(direction(100, 100), 'exact')
})

test('closeness and closenessMax refuse what they cannot score', () => {
  assert.equal(closeness(5, 0), null)
  assert.equal(closeness(5, -3), null)
  assert.equal(closeness(null, 10), null)
  assert.equal(closenessMax(0, 0), null)
  near(closenessMax(110, 100), 1 - 10 / 110)
})

test('weighted total: a big article outweighs a small one (not a simple average)', () => {
  // big: F 990 vs A 1000 (99%); small: F 30 vs A 10 (-100%)
  const pairs = [{ f: 990, r: 1000 }, { f: 30, r: 10 }]
  const w = weightedCloseness(pairs)
  near(w.value, 1 - (10 + 20) / 1010)
  // the simple average would be (0.99 + -1) / 2 ≈ 0
  assert.ok(w.value > 0.97)
  assert.equal(w.direction, 'over') // Σ F 1020 > Σ A 1010
  assert.equal(w.count, 2)
})

test('weighted total equals the volume-weighted mean of the row scores', () => {
  const pairs = [{ f: 80, r: 100 }, { f: 260, r: 200 }, { f: 45, r: 50 }]
  const w = weightedCloseness(pairs)
  const mean = pairs.reduce((s, p) => s + closeness(p.f, p.r) * p.r, 0) / pairs.reduce((s, p) => s + p.r, 0)
  near(w.value, mean)
})

test('zero, negative and missing references are skipped, never read as zero', () => {
  const w = weightedCloseness([{ f: 10, r: 0 }, { f: 5, r: -4 }, { f: null, r: 9 }, { f: 9, r: 10 }])
  assert.equal(w.count, 1)
  near(w.value, 0.9)
  assert.equal(weightedCloseness([{ f: 1, r: 0 }]), null)
})

test('max basis matches closenessMax weighted by the larger side', () => {
  const pairs = [{ f: 110, r: 100 }, { f: 50, r: 100 }]
  const w = weightedCloseness(pairs, { basis: 'max' })
  near(w.value, 1 - 60 / 210)
})

test('weightedMean: one record per key, weights floored at zero', () => {
  const rows = [
    { k: 'a', s: 1, w: 100 },
    { k: 'a', s: 0, w: 100 },
    { k: 'b', s: 0.5, w: 300 },
    { k: 'c', s: 0.2, w: -5 },
  ]
  const m = weightedMean(rows, (r) => r.s, (r) => r.w, (r) => r.k)
  near(m.value, (100 + 150) / 400)
  assert.equal(m.count, 3)
})
