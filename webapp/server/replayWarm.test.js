import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askKey, isWholeMonth, lastWholeMonth, plan, worthWarming, KEEP_MS, MAX_ASKS } from './replayWarm.js'

const NOW = Date.parse('2026-12-01T20:00:00Z')
const ask = (body, extra = {}) => ({
  route: 'component-level',
  userId: 7,
  method: 'POST',
  body,
  query: {},
  at: NOW - 60_000,
  ...extra,
})
const asMap = (list) => new Map(list.map((a) => [askKey(a), a]))

test('only finished windows are worth keeping warm', () => {
  assert.equal(worthWarming(ask({ dateFrom: '2026-10-01', dateTo: '2026-10-31' })), true)
  // A window reaching today lives two minutes; warming it would be constant querying.
  const today = new Date().toISOString().slice(0, 10)
  assert.equal(worthWarming(ask({ dateFrom: today, dateTo: today })), false)
  assert.equal(worthWarming(ask({})), false, 'no window is treated as live')
})

test('the last whole month, across a year end', () => {
  assert.deepEqual(lastWholeMonth('2026-12-01'), ['2026-11-01', '2026-11-30'])
  assert.deepEqual(lastWholeMonth('2027-01-15'), ['2026-12-01', '2026-12-31'])
  assert.deepEqual(lastWholeMonth('2028-03-02'), ['2028-02-01', '2028-02-29'])
})

test('a whole month is recognised, a partial one is not', () => {
  assert.equal(isWholeMonth('2026-10-01', '2026-10-31'), true)
  assert.equal(isWholeMonth('2026-02-01', '2026-02-28'), true)
  assert.equal(isWholeMonth('2026-10-01', '2026-10-30'), false)
  assert.equal(isWholeMonth('2026-10-02', '2026-10-31'), false)
})

test('a recorded month is replayed as asked, and again for the last whole month', () => {
  const october = ask({ brands: ['BBT'], dateFrom: '2026-10-01', dateTo: '2026-10-31', rawL1: true })
  const out = plan(asMap([october]), NOW)
  assert.equal(out.length, 2)
  assert.deepEqual(out[0].body, october.body, 'exactly what was asked - every option kept')
  assert.deepEqual(out[1].body, { ...october.body, dateFrom: '2026-11-01', dateTo: '2026-11-30' })
})

test('a request for the last whole month is not doubled', () => {
  const out = plan(asMap([ask({ dateFrom: '2026-11-01', dateTo: '2026-11-30' })]), NOW)
  assert.equal(out.length, 1)
})

test('requests nobody has made in three days are dropped, newest are kept first, and the list is capped', () => {
  const old = ask({ dateFrom: '2026-09-01', dateTo: '2026-09-10' }, { at: NOW - KEEP_MS - 1 })
  const many = Array.from({ length: MAX_ASKS + 5 }, (_, i) =>
    ask({ dateFrom: '2026-10-01', dateTo: `2026-10-${String(i + 2).padStart(2, '0')}` }, { at: NOW - i * 1000 })
  )
  const out = plan(asMap([old, ...many]), NOW)
  assert.equal(out.length, MAX_ASKS)
  assert.ok(!out.some((a) => a.body.dateFrom === '2026-09-01'))
  assert.equal(out[0].body.dateTo, '2026-10-02', 'most recent first')
})

test('the same request from two people is two entries - each is replayed with its own access', () => {
  const body = { dateFrom: '2026-11-01', dateTo: '2026-11-30' }
  assert.notEqual(askKey(ask(body)), askKey(ask(body, { userId: 8 })))
})
