import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'response-cache-test-'))
process.env.REPLAY_WARM = '0'
const { keyOf, policyFor, worthKeeping, remembered, clearResponses } = await import('./responseCache.js')

const user = { id: 7, role: 'admin', department: null }
const fakeRes = () => {
  const res = {
    statusCode: 200,
    sent: [],
    status(c) {
      this.statusCode = c
      return this
    },
    json(body) {
      this.sent.push(body)
      return this
    },
    setHeader() {},
  }
  return res
}
const req = (body, extra = {}) => ({ method: 'POST', body, query: {}, user, scope: { brands: null, locations: new Set(['B', 'A']) }, ...extra })
const until = async (check) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20))
}

test('a finished window is served as kept for ten minutes and at most a day; a live one for longer', () => {
  assert.deepEqual(policyFor(req({ dateTo: '2026-10-31' })), { revalidateMs: 600_000, maxStaleMs: 86_400_000 })
  const today = new Date().toISOString().slice(0, 10)
  assert.deepEqual(policyFor(req({ dateTo: today })), { revalidateMs: 120_000, maxStaleMs: 28_800_000 })
})

test('the key is who asked and what they asked - scope order does not matter, the person does', () => {
  const a = keyOf('r', req({ x: 1 }))
  assert.equal(a, keyOf('r', req({ x: 1 }, { scope: { brands: null, locations: new Set(['A', 'B']) } })))
  assert.notEqual(a, keyOf('r', req({ x: 1 }, { user: { ...user, id: 8 } })))
  assert.notEqual(a, keyOf('r', req({ x: 1 }, { scope: { brands: null, locations: new Set(['A']) } })))
  assert.notEqual(a, keyOf('r', req({ x: 2 })))
  assert.notEqual(a, keyOf('other', req({ x: 1 })))
})

test('only a whole, finished 200 is kept', () => {
  assert.equal(worthKeeping(200, '{"rows":[]}'), true)
  assert.equal(worthKeeping(500, '{"error":"x"}'), false)
  assert.equal(worthKeeping(200, '{"rows":[{"PM_Forecast_L1_Pending":true}]}'), false)
})

test('rows without consumption are not kept (startup without MC)', () => {
  assert.equal(worthKeeping(200, '{"rows":[{"Article_ID":"1234","WH_Constant_Forecast_Qty":10}]}'), false)
  assert.equal(worthKeeping(200, '{"rows":[{"Article_ID":"1234","Consumed_Qty":null}]}'), false, 'all-null consumption')
  assert.equal(worthKeeping(200, '{"rows":[{"Article_ID":"1234","Consumed_Qty":5}]}'), true)
  assert.equal(worthKeeping(200, '{"rows":[{"Article_ID":"1234","Consumed_Qty":-3}]}'), true, 'negative consumption')
})

test('Stock Article without Sys_Consumption (MC down) is not kept', () => {
  assert.equal(worthKeeping(200, '{"rows":[{"WH_Constant_Forecast_Qty":10,"Consumed_Qty":5}]}'), false, 'SA with consumption but no Sys_Consumption')
  assert.equal(worthKeeping(200, '{"rows":[{"WH_Constant_Forecast_Qty":10,"Consumed_Qty":5,"Sys_Consumption":7}]}'), true, 'SA with Sys_Consumption')
  assert.equal(worthKeeping(200, '{"rows":[{"WH_Constant_Forecast_Qty":10,"Consumed_Qty":5,"Sys_Consumption":-3}]}'), true, 'SA with negative Sys_Consumption')
  assert.equal(worthKeeping(200, '{"rows":[{"WH_Constant_Forecast_Qty":10,"Consumed_Qty":5,"Sys_Consumption":null}]}'), false, 'SA with null Sys_Consumption')
})

test('the second ask is served the kept answer without running the route', async () => {
  let runs = 0
  const route = remembered('t1', async (_req, res) => res.json({ n: ++runs }))
  const r1 = fakeRes()
  await route(req({ dateTo: '2026-10-31' }), r1)
  const r2 = fakeRes()
  await until(() => false || runs === 1)
  await route(req({ dateTo: '2026-10-31' }), r2)
  assert.deepEqual(r1.sent, [{ n: 1 }])
  assert.deepEqual(r2.sent, [{ n: 1 }])
  assert.equal(runs, 1)
})

test('an error is not kept', async () => {
  let runs = 0
  const route = remembered('t2', async (_req, res) => res.status(++runs === 1 ? 500 : 200).json({ n: runs }))
  await route(req({ dateTo: '2026-10-31' }), fakeRes())
  const r2 = fakeRes()
  await route(req({ dateTo: '2026-10-31' }), r2)
  assert.deepEqual(r2.sent, [{ n: 2 }])
})

test('a kept answer past its revalidate age is served, and replaced behind the reader', async () => {
  let runs = 0
  const route = remembered('t3', async (_req, res) => res.json({ n: ++runs }))
  const today = new Date().toISOString().slice(0, 10)
  const ask = () => req({ dateTo: today })
  await route(ask(), fakeRes())
  // Age the kept answer past two minutes.
  const realNow = Date.now
  Date.now = () => realNow() + 3 * 60_000
  try {
    const r = fakeRes()
    await route(ask(), r)
    assert.deepEqual(r.sent, [{ n: 1 }], 'the reader is not kept waiting')
    await until(() => runs === 2)
    assert.equal(runs, 2, 'and the route ran again behind them')
    await new Promise((res) => setTimeout(res, 50))
    const r3 = fakeRes()
    await route(ask(), r3)
    assert.deepEqual(r3.sent, [{ n: 2 }])
  } finally {
    Date.now = realNow
  }
})

test('past its limit a kept answer is not served at all', async () => {
  let runs = 0
  const route = remembered('t4', async (_req, res) => res.json({ n: ++runs }))
  const today = new Date().toISOString().slice(0, 10)
  await route(req({ dateTo: today }), fakeRes())
  const realNow = Date.now
  Date.now = () => realNow() + 9 * 3_600_000
  try {
    const r = fakeRes()
    await route(req({ dateTo: today }), r)
    assert.deepEqual(r.sent, [{ n: 2 }])
  } finally {
    Date.now = realNow
  }
})

test('Refresh clears what is kept', async () => {
  let runs = 0
  const route = remembered('t5', async (_req, res) => res.json({ n: ++runs }))
  await route(req({ dateTo: '2026-10-31' }), fakeRes())
  await clearResponses()
  const r = fakeRes()
  await route(req({ dateTo: '2026-10-31' }), r)
  assert.deepEqual(r.sent, [{ n: 2 }])
})

test('a replay runs the route and keeps the answer instead of being served one', async () => {
  let runs = 0
  const route = remembered('t6', async (_req, res) => res.json({ n: ++runs }))
  await route(req({ dateTo: '2026-10-31' }), fakeRes())
  await route(req({ dateTo: '2026-10-31' }, { refreshResponse: true }), fakeRes())
  const r = fakeRes()
  await route(req({ dateTo: '2026-10-31' }), r)
  assert.deepEqual(r.sent, [{ n: 2 }])
})
