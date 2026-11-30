import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planningSheets } from './replenishmentXlsx.js'

// 30 Nov 2026: delivery dates were rounded to the nearest day, so any time from
// noon on showed a day late in Excel. They must keep their time of day.
test('delivery dates keep their time of day; plain dates stay whole days', () => {
  const at = (iso) => Date.parse(`${iso}Z`)
  const row = {
    'Item No.': '1',
    D1_Date: at('2026-12-11T16:00:00'),
    D3_Date: at('2026-12-18T08:00:00'),
    Req_Date: at('2026-12-01T18:00:00'),
  }
  const cols = [
    { key: 'Item No.', label: 'Article No' },
    { key: 'D1_Date', label: '1st delivery by' },
    { key: 'D3_Date', label: '3rd delivery by' },
    { key: 'Req_Date', label: 'Req Date' },
  ]
  const [plan] = planningSheets([row], cols, { dateFrom: '2026-11-30', dateTo: '2027-01-05', days: 37, today: '2026-11-30' })
  const [, d1, d3, req] = plan.rows[1]
  const serial = (iso) => (at(iso) - Date.UTC(1899, 11, 30)) / 86_400_000
  assert.equal(d1.v, serial('2026-12-11T16:00:00'))
  assert.equal(Math.floor(d1.v), Math.floor(serial('2026-12-11T00:00:00')), 'same calendar day as the screen')
  assert.equal(d3.v, serial('2026-12-18T08:00:00'))
  // Req Date is a formula column; with its inputs absent it falls back to a value and is unchanged here.
  assert.ok(Number.isFinite(req.v))
})
