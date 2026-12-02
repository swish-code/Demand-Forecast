/**
 * The ported Power BI formulas, pinned against the DAX they came from.
 *
 * These tests exist because the file is a TRANSCRIPTION, not a design. The way
 * it fails is by drifting from `Incidence_Table[Incidence Rate % Final]` -
 * a constant changed, a branch of the blend dropped, the override inverted -
 * and every one of those still produces plausible numbers. So each test states
 * the DAX it is holding the code to.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  weekday,
  addDays,
  datesBetween,
  aovFor,
  incidenceRate,
  forecastQty,
  __testing,
} from './powerbiMethod.js'

const K = __testing

test('the constants are the model\'s, not chosen here', () => {
  assert.equal(K.WINDOW, 28) // _monthStart = _currentDate - 28
  assert.equal(K.DECAY, 0.08) // EXP(-0.08 * [Age])
  assert.equal(K.W1, 0.7) // (_week1Rate * 0.7)
  assert.equal(K.W2, 0.3) // + (_week2Rate * 0.3)
  assert.equal(K.SELL_FREQ_PIVOT, 0.5) // IF(_sellFreq >= 0.50, ...)
  assert.equal(K.WEEKDAY_WEIGHT_HIGH, 0.5) // ... 0.50
  assert.equal(K.WEEKDAY_WEIGHT_LOW, 0.25) // ... , 0.25)
  assert.equal(K.SHORT, 7) // _week1Date = _currentDate - 7
  assert.equal(K.SHORT_TRIGGER, 0.2) // _relativeChange > 0.20
})

test('weekday matches WEEKDAY(date, 2)', () => {
  assert.equal(weekday('2026-10-05'), 1)
  assert.equal(weekday('2026-10-11'), 7)
  assert.equal(weekday('nope'), null)
})

test('datesBetween is inclusive; addDays crosses boundaries', () => {
  assert.equal(datesBetween('2026-10-01', '2026-10-31').length, 31)
  assert.equal(addDays('2026-12-31', 1), '2027-01-01')
})

test('ROUND(rate * orders, 0), and a missing input is not a zero', () => {
  assert.equal(forecastQty(0.25, 400), 100)
  assert.equal(forecastQty(0.004, 1000), 4)
  assert.equal(forecastQty(null, 400), null, 'no rate means no answer, not zero')
  assert.equal(forecastQty(0.25, null), null)
})

test('AOV is the mean of the 3 most recent SAME-WEEKDAY days before the date', () => {
  // 2026-10-29 is a Thursday; the Thursdays before it are 22, 15, 08, 01 Oct.
  const byKey = new Map([
    ['SAL|2026-10-22', { aov: 10 }],
    ['SAL|2026-10-15', { aov: 20 }],
    ['SAL|2026-10-08', { aov: 30 }],
    ['SAL|2026-10-01', { aov: 99 }], // 4th back - must NOT be used
    ['SAL|2026-10-28', { aov: 1000 }], // wrong weekday - must NOT be used
  ])
  assert.equal(aovFor(byKey, 'SAL', '2026-10-29'), 20) // (10 + 20 + 30) / 3
})

test('AOV takes what it can find, and nothing is null not zero', () => {
  assert.equal(aovFor(new Map([['SAL|2026-10-22', { aov: 12 }]]), 'SAL', '2026-10-29'), 12)
  assert.equal(aovFor(new Map(), 'SAL', '2026-10-29'), null)
})

test('AOV never reads the date it is forecasting', () => {
  const byKey = new Map([['SAL|2026-10-29', { aov: 500 }]])
  assert.equal(aovFor(byKey, 'SAL', '2026-10-29'), null, 'the day itself must be invisible')
})

/** A steady item: 2 units per 100 orders, every day. */
function steady(days, perDay = 2, orders = 100) {
  const qty = new Map()
  const ord = new Map()
  for (const d of days) {
    qty.set(`SAL|P1|${d}`, perDay)
    ord.set(`SAL|${d}`, orders)
  }
  return { qty, ord }
}

test('a steady item returns its steady rate', () => {
  const days = datesBetween('2026-09-01', '2026-10-31')
  const { qty, ord } = steady(days)
  const r = incidenceRate(qty, ord, 'SAL', 'P1', '2026-10-15')
  assert.ok(Math.abs(r - 0.02) < 1e-9, `expected 0.02, got ${r}`)
})

test('the last-7-day rate takes over when it differs by more than 20%', () => {
  const days = datesBetween('2026-09-01', '2026-10-31')
  const { qty, ord } = steady(days) // 0.02 baseline
  // Triple the last seven days: 6/100 = 0.06, far beyond the 20% trigger.
  for (let k = 1; k <= 7; k += 1) qty.set(`SAL|P1|${addDays('2026-10-15', -k)}`, 6)
  const r = incidenceRate(qty, ord, 'SAL', 'P1', '2026-10-15')
  assert.ok(Math.abs(r - 0.06) < 1e-9, `the short rate should win outright, got ${r}`)
})

test('a change inside the 20% band does NOT trigger the override', () => {
  const days = datesBetween('2026-09-01', '2026-10-31')
  const { qty, ord } = steady(days)
  // 2 -> 2.1 is 5%: under the trigger, so the blend stands and the answer
  // must sit between the old rate and the new one rather than snapping to it.
  for (let k = 1; k <= 7; k += 1) qty.set(`SAL|P1|${addDays('2026-10-15', -k)}`, 2.1)
  const r = incidenceRate(qty, ord, 'SAL', 'P1', '2026-10-15')
  assert.ok(r > 0.02 && r < 0.021, `expected a blend, got ${r}`)
})

test('no orders in the window means no rate - never a zero', () => {
  const qty = new Map([['SAL|P1|2026-10-14', 5]])
  const ord = new Map() // no denominator anywhere
  assert.equal(incidenceRate(qty, ord, 'SAL', 'P1', '2026-10-15'), null)
})

test('the rate never reads the day it is forecasting', () => {
  const days = datesBetween('2026-09-01', '2026-10-14')
  const { qty, ord } = steady(days)
  // An enormous spike ON the target day must not move the answer at all.
  qty.set('SAL|P1|2026-10-15', 100000)
  ord.set('SAL|2026-10-15', 100)
  const r = incidenceRate(qty, ord, 'SAL', 'P1', '2026-10-15')
  assert.ok(Math.abs(r - 0.02) < 1e-9, `the target day leaked into the rate: ${r}`)
})

test('an item that sells rarely leans less on weekday memory', () => {
  /*
   * _weekdayWeight = IF(_sellFreq >= 0.50, 0.50, 0.25). Two items with the
   * same weekday history but different sell frequency must blend differently.
   */
  const days = datesBetween('2026-09-01', '2026-10-31')
  const ord = new Map()
  for (const d of days) ord.set(`SAL|${d}`, 100)
  const often = new Map()
  const rare = new Map()
  for (const d of days) often.set(`SAL|P1|${d}`, 2) // sells every day
  for (let k = 1; k <= 28; k += 1) {
    if (k % 7 === 0) rare.set(`SAL|P1|${addDays('2026-10-15', -k)}`, 2) // 4 of 28 days
  }
  const a = incidenceRate(often, ord, 'SAL', 'P1', '2026-10-15')
  const b = incidenceRate(rare, ord, 'SAL', 'P1', '2026-10-15')
  assert.ok(a !== null && b !== null)
  assert.notEqual(a, b)
})

test('Foodics codes are canonical: the order table is never renamed', async () => {
  const { salesDataByBranchDay } = await import('./powerbiMethod.js')
  const fakeSelect = async () => [
    { LOC: 'YRD', D: '2026-10-01', NET: 1000, ORDERS: 100 },
    { LOC: 'MOD', D: '2026-10-01', NET: 500, ORDERS: 50 },
  ]
  const byKey = await salesDataByBranchDay('BBT', '2026-10-01', '2026-10-01', {
    select: fakeSelect,
    brandCode: 'BBT',
  })
  assert.ok(byKey.has('YRD|2026-10-01'), 'YRD is the Foodics code and must survive untouched')
  assert.ok(!byKey.has('VIB|2026-10-01'), 'it must NOT be renamed to the KST code')
  assert.equal(byKey.get('YRD|2026-10-01').aov, 10)
})

test('the three confirmed equivalences normalise TOWARDS Foodics', async () => {
  const { toFoodics } = await import('./powerbiMethod.js')
  assert.equal(toFoodics('BBT', 'VIB'), 'YRD', 'BBT VIB -> YRD')
  assert.equal(toFoodics('YP', 'FAH'), 'FHL', 'YP FAH -> FHL')
  assert.equal(toFoodics('YP', 'DFC'), 'MOD', 'YP DFC -> MOD - one physical outlet')
})

test('CleanLocationID substitutions are APPLIED, never inverted', async () => {
  /*
   * These five are the models' own normalisation and ALL_ORDERS_FINAL_V2
   * already holds the normalised form. Inverting them cost MM 4,716 and TBL
   * 5,465 branch-day order counts, and dropped every PLU at those outlets.
   */
  const { toFoodics } = await import('./powerbiMethod.js')
  assert.equal(toFoodics('MM', 'QAD'), 'QDS', 'QAD -> QDS, not the reverse')
  assert.equal(toFoodics('TBL', 'HAW'), 'HWL', 'HAW -> HWL, not the reverse')
  assert.equal(toFoodics('BBT', 'JAH'), 'JHR')
  assert.equal(toFoodics('BBT', 'TMHB'), 'MHB')
  assert.equal(toFoodics('YP', 'SBH'), 'SBS')
  assert.equal(toFoodics('MM', 'HOF/CAT'), 'CAT', "MM's catering outlet merges")
  // Already normalised: applying again must be a no-op.
  assert.equal(toFoodics('MM', 'QDS'), 'QDS')
  assert.equal(toFoodics('TBL', 'HWL'), 'HWL')
})

test('DFC and MOD land on the same key, so one outlet is never counted twice', async () => {
  const { toFoodics } = await import('./powerbiMethod.js')
  assert.equal(toFoodics('YP', 'DFC'), toFoodics('YP', 'MOD'))
})

test('an unknown code passes through unchanged rather than being guessed', async () => {
  const { toFoodics } = await import('./powerbiMethod.js')
  assert.equal(toFoodics('BBT', 'SAL'), 'SAL')
  assert.equal(toFoodics('YP', 'ZZZ'), 'ZZZ')
})

test('forecast quantities are NOT rounded - small daily values accumulate', async () => {
  const { forecastQty, roundedForecastQty } = await import('./powerbiMethod.js')
  // 0.2 a day for five days is 1.0, not 0.
  let unrounded = 0
  let rounded = 0
  for (let d = 0; d < 5; d += 1) {
    unrounded += forecastQty(0.002, 100)
    rounded += roundedForecastQty(0.002, 100)
  }
  assert.ok(Math.abs(unrounded - 1) < 1e-9, `expected 1.0, got ${unrounded}`)
  assert.equal(rounded, 0, 'the old rule threw all five days away')
  assert.equal(forecastQty(null, 100), null, 'a missing rate is still not a zero')
})

test('the day-indexed rate is bit-for-bit the Map-based rate', async () => {
  const { incidenceRate, incidenceRateAt, addDays, datesBetween, LOOKBACK } = await import('./powerbiMethod.js')
  const from = '2026-10-01'
  const days = datesBetween(addDays(from, -LOOKBACK), '2026-10-31')
  let seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  for (let trial = 0; trial < 200; trial++) {
    const qty = new Map()
    const orders = new Map()
    const qs = new Float64Array(days.length)
    const os = new Float64Array(days.length)
    days.forEach((d, i) => {
      if (rnd() < 0.6) {
        const o = Math.floor(rnd() * 400)
        orders.set(`L|${d}`, o)
        os[i] = o
      }
      if (rnd() < 0.4) {
        const q = rnd() < 0.1 ? 0.5 : Math.floor(rnd() * 30)
        qty.set(`L|P|${d}`, q)
        qs[i] = q
      }
    })
    for (let i = LOOKBACK; i < days.length; i++) {
      assert.equal(incidenceRateAt(qs, os, i), incidenceRate(qty, orders, 'L', 'P', days[i]), `${trial} ${days[i]}`)
    }
  }
})
