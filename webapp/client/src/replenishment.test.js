import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliverySchedule, laterDeliveryQty, planFor } from './replenishment.js'

// B2 = 30 Nov 2026, Per Day = 3, as in the brief of 30 Nov 2026.
const B2 = Date.parse('2026-11-30T00:00:00Z')
const at = (iso) => Date.parse(`${iso}Z`)
const run = (o) => deliverySchedule({ startMs: B2, perDay: 3, ...o })
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} vs ${b}`)

test('1) Case 1, DTL < SS', () => {
  const { deliveries: d } = run({ dtl: 2, ss: 10, freq: 2, reqQty: 70 })
  assert.equal(d.length, 2)
  assert.equal(d[0].ms, at('2026-11-22T00:00:00'))
  close(d[0].qty, 59, 'q1')
  close(d[1].ms, at('2026-12-11T16:00:00'), 'd2')
  close(d[1].qty, 24, 'q2')
})

test('2) Case 2, DTL = SS', () => {
  const { deliveries: d } = run({ dtl: 10, ss: 10, freq: 2, reqQty: 70 })
  assert.equal(d[0].ms, at('2026-11-30T00:00:00'))
  close(d[0].qty, 35, 'q1')
  close(d[1].ms, at('2026-12-11T16:00:00'), 'd2')
  close(d[1].qty, 35, 'q2')
})

test('3) Case 3, DTL > SS', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 2, reqQty: 70 })
  assert.equal(d[0].ms, at('2026-12-05T00:00:00'))
  close(d[0].qty, 35, 'q1')
  close(d[1].ms, at('2026-12-16T16:00:00'), 'd2')
  close(d[1].qty, 35, 'q2')
})

test('4) Delivery Freq = 1: one delivery of the whole Req Qty', () => {
  const s = run({ dtl: 2, ss: 10, freq: 1, reqQty: 70 })
  assert.equal(s.count, 1)
  assert.equal(s.deliveries.length, 1)
  assert.equal(s.deliveries[0].ms, at('2026-11-22T00:00:00'))
  assert.equal(s.deliveries[0].qty, 70)
})

test('5) extension, Case 3, Freq 3', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 3, reqQty: 90 })
  assert.deepEqual(d.map((x) => x.ms), [at('2026-12-05T00:00:00'), at('2026-12-15T00:00:00'), at('2026-12-25T00:00:00')])
  d.forEach((x, i) => close(x.qty, 30, `q${i + 1}`))
})

test('6) extension, Case 1, Freq 3 - total 108', () => {
  const { deliveries: d } = run({ dtl: 2, ss: 10, freq: 3, reqQty: 90 })
  assert.deepEqual(d.map((x) => x.ms), [at('2026-11-22T00:00:00'), at('2026-12-10T00:00:00'), at('2026-12-18T00:00:00')])
  close(d[0].qty, 54, 'q1')
  close(d[1].qty, 24, 'q2')
  close(d[2].qty, 30, 'q3')
  close(d.reduce((n, x) => n + x.qty, 0), 108, 'total')
})

test('7) extension, Case 3, Freq 6, Req 120: six of 20, each 20/3 days apart', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 6, reqQty: 120 })
  assert.equal(d.length, 6)
  d.forEach((x, i) => {
    close(x.qty, 20, `q${i + 1}`)
    close(x.ms, at('2026-12-05T00:00:00') + i * (20 / 3) * 86_400_000, `d${i + 1}`)
  })
})

test('8) Per Day = 0: no crash, dates from the 2nd on are blank and their qty 0', () => {
  for (const perDay of [0, null, undefined]) {
    const { deliveries: d } = deliverySchedule({ startMs: B2, perDay, dtl: 15, ss: 10, freq: 3, reqQty: 90 })
    assert.equal(d[0].ms, at('2026-12-05T00:00:00'))
    for (const x of d.slice(1)) {
      assert.equal(x.ms, null)
      assert.equal(x.qty, 0)
    }
  }
})

test('edge: Delivery Freq blank, 0 or a word counts as 1', () => {
  for (const freq of [null, undefined, '', 0, 'OnDemand', 'NoNeed', -2]) {
    const s = run({ dtl: 2, ss: 10, freq, reqQty: 70 })
    assert.equal(s.count, 1, String(freq))
    assert.equal(s.deliveries[0].qty, 70)
  }
})

test('edge: Req Qty 0 gives every quantity 0 and no dates', () => {
  const s = run({ dtl: 2, ss: 10, freq: 3, reqQty: 0 })
  assert.equal(s.count, 3)
  for (const x of s.deliveries) {
    assert.equal(x.qty, 0)
    assert.equal(x.ms, null)
  }
})

test('edge: DTL or SS missing gives no schedule', () => {
  assert.equal(run({ dtl: null, ss: 10, freq: 2, reqQty: 70 }), null)
  assert.equal(run({ dtl: 2, ss: null, freq: 2, reqQty: 70 }), null)
})

test('laterDeliveryQty is the one rule for deliveries 3 and up', () => {
  assert.equal(laterDeliveryQty({ k: 3, freq: 4, reqQty: 100, isCase1: true, earlierSum: 999 }), 25)
  assert.equal(laterDeliveryQty({ k: 3, freq: 4, reqQty: 100, isCase1: false, earlierSum: 50 }), 25)
  assert.equal(laterDeliveryQty({ k: 4, freq: 4, reqQty: 100, isCase1: false, earlierSum: 75 }), 25)
})

test('planFor: dates count from the first selected day, slots past the frequency are absent', () => {
  // 37-day window, forecast 111 -> 3 a day; stock 6 -> DTL 2; SS 10.
  const row = { WH_Constant_Forecast_Qty: 111, WH_SOH_Now: 6, Open_PO_Qty: 0, Safety_Stock_Days: '10', Lead_Time_Days: '3', Delivery_Freq: '2' }
  const p = planFor(row, { dateFrom: '2026-11-30', dateTo: '2027-01-05', today: '2026-12-01' })
  close(p.Per_Day_Qty, 3, 'per day')
  close(p.DTL, 2, 'dtl')
  assert.equal(p.D1_Date, at('2026-11-22T00:00:00'))
  close(p.D1_Offset, -9, 'offset from today')
  assert.equal(p.Delivery_Count, 2)
  close(p.D1_Qty + p.D2_Qty, 2 * p.D1_Qty - p.Req_Qty / 2, 'q2 = q1 - F/E')
  assert.equal(p.D3_Qty, undefined)
  // Req Date is unchanged: still counted from today.
  assert.equal(p.Req_Date, at('2026-12-01T00:00:00') + (2 - 3 - 10) * 86_400_000)
})

test('planFor: frequency 1 gives a 2nd qty of 0 and no 2nd date', () => {
  const row = { WH_Constant_Forecast_Qty: 111, WH_SOH_Now: 6, Safety_Stock_Days: '10', Delivery_Freq: '1' }
  const p = planFor(row, { dateFrom: '2026-11-30', dateTo: '2027-01-05', today: '2026-11-30' })
  assert.equal(p.D1_Qty, p.Req_Qty)
  assert.equal(p.D2_Qty, 0)
  assert.equal(p.D2_Date, null)
})
