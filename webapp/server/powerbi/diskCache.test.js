import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDiskCache, keyFor } from './diskCache.js'

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pbi-cache-test-'))

test('an answer written by one process is read by the next', async () => {
  const dir = tempDir()
  const rows = [{ Article: 'A1', Qty: 3 }, { Article: 'A2', Qty: null }]
  await createDiskCache({ dir }).write('k', rows, 60_000)
  // A fresh instance stands in for the restarted server.
  assert.deepEqual(await createDiskCache({ dir }).read('k'), rows)
})

test('an answer past its lifetime is a miss, and is removed', async () => {
  const dir = tempDir()
  let t = 1_000
  const cache = createDiskCache({ dir, now: () => t })
  await cache.write('k', [{ a: 1 }], 120_000)
  t += 119_000
  assert.deepEqual(await cache.read('k'), [{ a: 1 }])
  t += 2_000
  assert.equal(await cache.read('k'), null)
  assert.equal(fs.existsSync(path.join(dir, 'k.json')), false)
})

test("a short-lived caller is not handed a long-lived caller's older answer", async () => {
  const dir = tempDir()
  let t = 1_000
  const cache = createDiskCache({ dir, now: () => t })
  await cache.write('k', [{ a: 1 }], 3_600_000) // written by an hour-long lookup
  t += 5 * 60_000
  assert.deepEqual(await cache.read('k', 3_600_000), [{ a: 1 }], 'still good for an hour-long reader')
  assert.equal(await cache.read('k', 120_000), null, 'five minutes is too old for a two-minute reader')
  assert.deepEqual(await cache.read('k', 3_600_000), [{ a: 1 }], 'and the entry is kept for the reader it suits')
})

test('nothing without a lifetime is stored', async () => {
  const dir = tempDir()
  const cache = createDiskCache({ dir })
  await cache.write('k', [{ a: 1 }], null)
  await cache.write('k2', [{ a: 1 }], 0)
  assert.equal(await cache.read('k'), null)
  assert.equal(await cache.read('k2'), null)
})

test('a torn file is a miss, not an error', async () => {
  const dir = tempDir()
  const cache = createDiskCache({ dir })
  await cache.read('warm-up') // creates the folder
  fs.writeFileSync(path.join(dir, 'k.json'), '{"expires": 9999999999999, "rows": [{"a"')
  assert.equal(await cache.read('k'), null)
})

test('disabled means neither read nor written', async () => {
  const dir = tempDir()
  const off = createDiskCache({ dir, enabled: false })
  await off.write('k', [{ a: 1 }], 60_000)
  assert.equal(await createDiskCache({ dir }).read('k'), null)
})

test('the key separates dataset, workspace and DAX', () => {
  const base = keyFor('EVALUATE T', 'ds1', null)
  assert.equal(base, keyFor('EVALUATE T', 'ds1', null))
  assert.notEqual(base, keyFor('EVALUATE T', 'ds2', null))
  assert.notEqual(base, keyFor('EVALUATE T', 'ds1', 'ws'))
  assert.notEqual(base, keyFor('EVALUATE  T', 'ds1', null))
})

test('rows carrying a Date or other object are not kept, since JSON would change them', async () => {
  const { plainRow } = await import('./diskCache.js')
  assert.equal(plainRow({ a: 'x', b: 1, c: null, d: true }), true)
  assert.equal(plainRow({ d: new Date() }), false)
  assert.equal(plainRow({ n: NaN }), false)
  assert.equal(plainRow({ o: { nested: 1 } }), false)
  const dir = tempDir()
  const cache = createDiskCache({ dir })
  await cache.write('dated', [{ a: 1 }, { at: new Date() }], 60_000)
  assert.equal(await cache.read('dated'), null)
})

test('a SQL read outside any cached lookup is run every time and kept nowhere', async () => {
  const { throughDisk } = await import('./diskCache.js')
  let runs = 0
  const run = async () => (runs++, [{ a: 1 }])
  await throughDisk('test-src', `select ${Math.random()}`, null, run)
  assert.equal(runs, 1)
})

test('the same SQL inside its lifetime is answered from disk the second time', async () => {
  const { throughDisk } = await import('./diskCache.js')
  const sql = `select ${Math.random()}`
  let runs = 0
  let hits = 0
  const run = async () => (runs++, [{ a: 1 }])
  assert.deepEqual(await throughDisk('test-src', sql, 60_000, run), [{ a: 1 }])
  // The write is not awaited, so give it until it lands (a busy machine is slow).
  const never = async () => {
    throw new Error('should have come from disk')
  }
  let got = null
  for (let i = 0; i < 100 && !got; i++) {
    await new Promise((r) => setTimeout(r, 20))
    got = await throughDisk('test-src', sql, 60_000, never, { onHit: () => hits++ }).catch(() => null)
  }
  assert.deepEqual(got, [{ a: 1 }])
  assert.equal(runs, 1)
  assert.equal(hits, 1)
})
