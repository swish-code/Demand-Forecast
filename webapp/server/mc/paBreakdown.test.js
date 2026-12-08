import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldBreakdown, explodeMap, BREAKDOWN_SQL } from './paBreakdown.js'

// Chicken Strips (PA): 0.0673 chicken + 0.0008 marinade per strip; the marinade
// is itself a line, and its spice beneath it - every level, as MC explodes it.
const { perUnit, names } = foldBreakdown([
  { PA_ARTICLE: '0106401048', ARTICLE: '101300006', ARTICLE_NAME: 'Chicken Breast', PER_UNIT: 0.0673 },
  { PA_ARTICLE: '106401048', ARTICLE: '103700018', ARTICLE_NAME: 'Marinade', PER_UNIT: 0.0008 },
  { PA_ARTICLE: '106401048', ARTICLE: '103700132', ARTICLE_NAME: 'Pepper', PER_UNIT: 0.00004 },
  { PA_ARTICLE: '106401048', ARTICLE: '106401048', PER_UNIT: 1 }, // itself: dropped
])

test('the breakdown is keyed on canonical article numbers and never contains the PA itself', () => {
  assert.equal(perUnit.get('106401048').size, 3)
  assert.equal(perUnit.get('106401048').get('101300006'), 0.0673)
  assert.equal(names.get('103700018'), 'Marinade')
})

test('direct stays as booked, derived comes only from the PA, totals are direct + derived', () => {
  const map = new Map([
    ['106401048|BBT', { consumption: 1000, potential: 900 }], // the PA, booked at the store
    ['101300006|BBT', { consumption: 5, potential: 4 }], // chicken also booked directly
  ])
  explodeMap(map, perUnit)
  const pa = map.get('106401048|BBT')
  assert.equal(pa.consumption, 1000) // the PA keeps its own figure
  assert.equal(pa.derivedConsumption, 0)
  const ch = map.get('101300006|BBT')
  assert.equal(ch.directConsumption, 5)
  assert.ok(Math.abs(ch.derivedConsumption - 67.3) < 1e-9)
  // Consumption stays direct only: what MC actually counted at the store.
  assert.equal(ch.consumption, 5)
  // Potential stays direct only: MC does not calculate a theoretical for ingredients.
  assert.equal(ch.potential, 4)
  assert.equal(ch.directPotential, 4)
  assert.ok(Math.abs(ch.derivedPotential - 900 * 0.0673) < 1e-9)
  // A component the store never books gets a row of its own, all derived.
  // A component the store never books gets a row of its own — direct consumption = 0.
  const pepper = map.get('103700132|BBT')
  assert.equal(pepper.directConsumption, 0)
  assert.equal(pepper.consumption, 0)
  assert.equal(pepper.potential, 0)
})

test('derived figures are never exploded again (no double counting)', () => {
  // The marinade is in the breakdown AND is itself a PA with a breakdown.
  const nested = new Map([...perUnit, ['103700018', new Map([['103700132', 0.05]])]])
  const map = new Map([['106401048', { consumption: 1000, potential: 0 }]])
  explodeMap(map, nested)
  // Pepper has no direct consumption (not booked at the store), so consumption = 0.
  assert.equal(map.get('103700132').consumption, 0)
})

test('an uncounted window keeps consumption null, never zero', () => {
  const map = new Map([['106401048|BBT', { consumption: null, potential: 900 }]])
  explodeMap(map, perUnit, { uncounted: true })
  const ch = map.get('101300006|BBT')
  assert.equal(ch.consumption, null)
  // Potential stays direct only (0 here: chicken was not booked directly).
  assert.equal(ch.potential, 0)
})

test('the query reads MC’s PA production link, not the store explosion', () => {
  assert.match(BREAKDOWN_SQL, /reztoart/i)
  assert.match(BREAKDOWN_SQL, /rez_portion/i)
  assert.doesNotMatch(BREAKDOWN_SQL, /rex_mis/i)
})
