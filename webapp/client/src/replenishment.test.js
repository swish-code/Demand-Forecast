import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliverySchedule, laterDeliveryQty, clampToNextDay, case1Buffer, planFor } from './replenishment.js'

// S = T = 30 Nov 2026, as in the brief of 30 Nov 2026 (NEW DELIVERY LOGIC sheet).
const DAY = 86_400_000
const at = (iso) => Date.parse(`${iso}Z`)
const S = at('2026-11-30T00:00:00')
const T = S
const run = (o) => deliverySchedule({ startMs: S, todayMs: T, perDay: 3, ...o })
const close = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`)
const closeMs = (a, b, msg) => assert.ok(a !== null && Math.abs(a - b) < 60_000, `${msg}: ${a && new Date(a).toISOString()} vs ${new Date(b).toISOString()}`)
const sum = (d) => d.reduce((n, x) => n + x.qty, 0)

test('1) the sheet’s own Case 1 example (row 21)', () => {
  const { deliveries: d } = run({ perDay: 45.1, dtl: 2, ss: 15, freq: 2, reqQty: 2188 })
  close(case1Buffer({ ss: 15, dtl: 2, perDay: 45.1, reqQty: 2188 }), 541.2, 'ss')
  close(d[0].qty, 1364.6, 'q1')
  close(d[1].qty, 823.4, 'q2')
  close(sum(d), 2188, 'total')
  assert.equal(d[0].rawMs, at('2026-11-17T00:00:00'))
  assert.equal(d[0].ms, at('2026-12-01T00:00:00'), '17 Nov is before today: shown 1 Dec')
  // The 2nd is counted from the date the 1st is SHOWN on (1 Dec): 1 Dec + 30.26 - 15.
  closeMs(d[1].rawMs, at('2026-12-16T06:10:22.616'), 'd2 from the moved 1st')
  assert.equal(d[1].ms, d[1].rawMs, '16 Dec is not before today')
  // With nothing moved (no today), it is exactly the sheet's I21: 2 Dec 06:10.
  const sheet = deliverySchedule({ startMs: S, perDay: 45.1, dtl: 2, ss: 15, freq: 2, reqQty: 2188 }).deliveries
  closeMs(sheet[1].ms, at('2026-12-02T06:10:22.616'), 'd2 as the sheet’s I21')
})

test('2) Case 2: a first delivery due today is NOT moved', () => {
  const { deliveries: d } = run({ dtl: 10, ss: 10, freq: 2, reqQty: 70 })
  assert.equal(d[0].ms, at('2026-11-30T00:00:00'))
  close(d[0].qty, 35, 'q1')
  closeMs(d[1].ms, at('2026-12-11T16:00:00'), 'd2')
  close(d[1].qty, 35, 'q2')
})

test('3) Case 3', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 2, reqQty: 70 })
  assert.equal(d[0].ms, at('2026-12-05T00:00:00'))
  close(d[0].qty, 35, 'q1')
  closeMs(d[1].ms, at('2026-12-16T16:00:00'), 'd2')
  close(d[1].qty, 35, 'q2')
})

test('4) Delivery Freq = 1: past date moved to tomorrow, one delivery', () => {
  const s = run({ dtl: 2, ss: 10, freq: 1, reqQty: 70 })
  assert.equal(s.deliveries.length, 1)
  assert.equal(s.deliveries[0].rawMs, at('2026-11-22T00:00:00'))
  assert.equal(s.deliveries[0].ms, at('2026-12-01T00:00:00'))
  assert.equal(s.deliveries[0].qty, 70)
})

test('5) Case 1, Freq 3: each date counted from the one before AS SHOWN', () => {
  const { deliveries: d } = run({ dtl: 2, ss: 10, freq: 3, reqQty: 90 })
  close(case1Buffer({ ss: 10, dtl: 2, perDay: 3, reqQty: 90 }), 21, 'ss')
  d.forEach((x, i) => close(x.qty, [44, 23, 23][i], `q${i + 1}`))
  close(sum(d), 90, 'total')
  assert.equal(d[0].rawMs, at('2026-11-22T00:00:00'))
  assert.equal(d[0].ms, at('2026-12-01T00:00:00'))
  closeMs(d[1].ms, at('2026-12-05T16:00:00'), 'd2 = 1 Dec + 44/3 - 10')
  closeMs(d[2].ms, at('2026-12-13T08:00:00'), 'd3 = d2 + 23/3 days')
})

test('6) Case 3, Freq 3', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 3, reqQty: 90 })
  d.forEach((x, i) => close(x.qty, 30, `q${i + 1}`))
  assert.deepEqual(d.map((x) => x.ms), [at('2026-12-05T00:00:00'), at('2026-12-15T00:00:00'), at('2026-12-25T00:00:00')])
})

test('7) Case 3, Freq 6, Req 120: six of 20, 20/3 days apart', () => {
  const { deliveries: d } = run({ dtl: 15, ss: 10, freq: 6, reqQty: 120 })
  const want = ['2026-12-05T00:00:00', '2026-12-11T16:00:00', '2026-12-18T08:00:00', '2026-12-25T00:00:00', '2026-12-31T16:00:00', '2027-01-07T08:00:00']
  assert.equal(d.length, 6)
  d.forEach((x, i) => {
    close(x.qty, 20, `q${i + 1}`)
    closeMs(x.ms, at(want[i]), `d${i + 1}`)
  })
})

test('8) SS floor: DTL within a day of SS gives ss = 0, never negative', () => {
  const { deliveries: d } = run({ dtl: 9.5, ss: 10, freq: 2, reqQty: 70 })
  close(case1Buffer({ ss: 10, dtl: 9.5, perDay: 3, reqQty: 70 }), 0, 'ss')
  close(d[0].qty, 35, 'q1')
  close(d[1].qty, 35, 'q2')
  assert.equal(d[0].rawMs, at('2026-11-29T12:00:00'))
  assert.equal(d[0].ms, at('2026-12-01T00:00:00'))
  closeMs(d[1].ms, at('2026-12-02T16:00:00'), 'd2 = 1 Dec + 35/3 - 10')
})

test('9) SS cap: ss above Req Qty is capped; a 0 delivery has no date', () => {
  const { deliveries: d } = run({ perDay: 45, dtl: 0, ss: 15, freq: 2, reqQty: 300 })
  close(case1Buffer({ ss: 15, dtl: 0, perDay: 45, reqQty: 300 }), 300, 'ss')
  assert.equal(d[0].qty, 300)
  assert.equal(d[1].qty, 0)
  assert.equal(d[1].ms, null)
  assert.ok(d.every((x) => x.qty >= 0))
})

test('10) guards: no crash, outputs as agreed', () => {
  // Per Day = 0: the existing behaviour - dates from the 2nd on blank, qty 0.
  for (const perDay of [0, null, undefined]) {
    const { deliveries: d } = deliverySchedule({ startMs: S, todayMs: T, perDay, dtl: 15, ss: 10, freq: 3, reqQty: 90 })
    assert.equal(d[0].ms, at('2026-12-05T00:00:00'))
    for (const x of d.slice(1)) {
      assert.equal(x.ms, null)
      assert.equal(x.qty, 0)
    }
  }
  // Req Qty = 0: every quantity 0, every date blank.
  const z = run({ dtl: 2, ss: 10, freq: 3, reqQty: 0 })
  assert.ok(z.deliveries.every((x) => x.qty === 0 && x.ms === null))
  // Freq blank, 0 or a word: one delivery of everything.
  for (const freq of [null, undefined, '', 0, 'OnDemand', -2]) {
    const s = run({ dtl: 2, ss: 10, freq, reqQty: 70 })
    assert.equal(s.count, 1, String(freq))
    assert.equal(s.deliveries[0].qty, 70)
  }
  // DTL or SS null: no schedule.
  assert.equal(run({ dtl: null, ss: 10, freq: 2, reqQty: 70 }), null)
  assert.equal(run({ dtl: 2, ss: null, freq: 2, reqQty: 70 }), null)
})

test('clampToNextDay: only a calendar day before today moves, to tomorrow', () => {
  assert.equal(clampToNextDay(at('2026-11-29T23:59:00'), T), T + DAY)
  assert.equal(clampToNextDay(at('2026-11-30T00:00:00'), T), at('2026-11-30T00:00:00'))
  assert.equal(clampToNextDay(at('2026-11-30T15:00:00'), T), at('2026-11-30T15:00:00'))
  assert.equal(clampToNextDay(null, T), null)
})

test('laterDeliveryQty: the share before the last, the remainder last', () => {
  assert.equal(laterDeliveryQty({ k: 2, freq: 4, share: 25, reqQty: 100, earlierSum: 25 }), 25)
  assert.equal(laterDeliveryQty({ k: 4, freq: 4, share: 25, reqQty: 100, earlierSum: 75 }), 25)
  assert.equal(laterDeliveryQty({ k: 2, freq: 2, share: 23, reqQty: 90, earlierSum: 44 }), 46)
})

test('planFor: dates from the range start, moved past today; Req Date unchanged', () => {
  // 37-day window, forecast 111 -> 3 a day; stock 6 -> DTL 2; SS 10.
  const row = { WH_Constant_Forecast_Qty: 111, WH_SOH_Now: 6, Open_PO_Qty: 0, Safety_Stock_Days: '10', Lead_Time_Days: '3', Delivery_Freq: '2' }
  const p = planFor(row, { dateFrom: '2026-11-30', dateTo: '2027-01-05', today: '2026-12-01' })
  close(p.Per_Day_Qty, 3, 'per day')
  close(p.DTL, 2, 'dtl')
  assert.equal(p.D1_Raw_Date, at('2026-11-22T00:00:00'))
  assert.equal(p.D1_Date, at('2026-12-02T00:00:00'), 'today is 1 Dec, so tomorrow is 2 Dec')
  close(p.D1_Offset, 1, 'offset from today')
  assert.equal(p.Delivery_Count, 2)
  close(p.D1_Qty + p.D2_Qty, p.Req_Qty, 'deliveries add up to Req Qty')
  assert.equal(p.D3_Qty, undefined)
  assert.equal(p.Req_Date, at('2026-12-01T00:00:00') + (2 - 3 - 10) * DAY)
})

test('planFor: frequency 1 gives a 2nd qty of 0 and no 2nd date', () => {
  const row = { WH_Constant_Forecast_Qty: 111, WH_SOH_Now: 6, Safety_Stock_Days: '10', Delivery_Freq: '1' }
  const p = planFor(row, { dateFrom: '2026-11-30', dateTo: '2027-01-05', today: '2026-11-30' })
  assert.equal(p.D1_Qty, p.Req_Qty)
  assert.equal(p.D2_Qty, 0)
  assert.equal(p.D2_Date, null)
})
