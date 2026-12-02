import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { explodeDaily, usesLocalMix } from './localMix.js'

const here = dirname(fileURLToPath(import.meta.url))

const line = (article, qty, extra = {}) => ({ group: 'G', item: `I${article}`, article, bu: 'KG', node: 'RAW', qty, ...extra })

test('units x QTY BU per line, both sides, one row per day and line identity', async () => {
  const lines = new Map([
    ['10', [line('A', 0.5), line('B', 2)]],
    ['20', [line('A', 1)]],
  ])
  const actual = new Map([['10|2026-10-01', 4], ['20|2026-10-01', 3]])
  const forecast = new Map([['10|2026-10-01', 6], ['10|2026-10-02', 2]])
  const rows = await explodeDaily(actual, forecast, lines)
  const get = (day, art) => rows.find((r) => r.Date === day && r['Item No.'] === art)
  assert.equal(get('2026-10-01', 'A').Component_Actual_Qty, 4 * 0.5 + 3 * 1)
  assert.equal(get('2026-10-01', 'A').Component_Forecast_Qty, 6 * 0.5)
  assert.equal(get('2026-10-01', 'B').Component_Actual_Qty, 8)
  assert.equal(get('2026-10-02', 'B').Component_Forecast_Qty, 4)
  assert.equal(get('2026-10-02', 'B').Component_Actual_Qty, 0)
})

test('a PLU with no recipe line produces nothing, and all-zero rows are dropped', async () => {
  const rows = await explodeDaily(new Map([['99|2026-10-01', 5]]), new Map(), new Map([['10', [line('A', 1)]]]))
  assert.equal(rows.length, 0)
})

test('only BBT and Yelo are built locally', () => {
  assert.equal(usesLocalMix('BBT'), true)
  assert.equal(usesLocalMix('yp'), true)
  for (const code of ['CHP', 'PAT', 'SS', 'SLC', 'BUR', 'MM', 'TBL']) assert.equal(usesLocalMix(code), false)
})

test('the forecast side is sized from FORECAST sales only, catering kept', () => {
  const src = readFileSync(join(here, 'localMix.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  assert.match(src, /salesLevel:\s*'forecast'/)
  assert.ok(!/salesLevel:\s*'actual'/.test(src), 'actual sales must never size the forecast')
  assert.match(src, /includeCatering:\s*true/)
})
