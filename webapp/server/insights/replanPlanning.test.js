import { test } from 'node:test'
import assert from 'node:assert/strict'
import { articleKey, readPolicy } from './replanPlanning.js'

test('articleKey: whitespace, number vs string, leading zeros and ".0" all meet', () => {
  const same = [101200054, '101200054', ' 101200054 ', '0101200054', '101200054.0', '\t101200054\n']
  for (const v of same) assert.equal(articleKey(v), '101200054', JSON.stringify(v))
})

test('articleKey: blank and non-numeric keys are only trimmed', () => {
  assert.equal(articleKey(null), '')
  assert.equal(articleKey(undefined), '')
  assert.equal(articleKey('  '), '')
  assert.equal(articleKey(' TL210060 '), 'TL210060')
  assert.equal(articleKey('0'), '0')
})

test('readPolicy is unchanged by the warehouse read', () => {
  assert.deepEqual(readPolicy('15'), { text: '15', days: 15, policy: null })
  assert.deepEqual(readPolicy('NoNeed'), { text: 'NoNeed', days: 0, policy: 'NoNeed' })
})
