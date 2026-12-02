import { test } from 'node:test'
import assert from 'node:assert/strict'
import { _gateForTest as gate } from './client.js'

const tick = () => new Promise((r) => setImmediate(r))

test('background work holds at most two slots, and readers get the rest first', async () => {
  const { limit } = gate.state()
  assert.ok(limit >= 4, `gate is ${limit}`)

  // Background asks for four slots: two are granted, two wait.
  let bgGranted = 0
  for (let i = 0; i < 4; i++) gate.acquire(false).then(() => bgGranted++)
  await tick()
  assert.equal(bgGranted, 2)
  assert.equal(gate.state().background, 2)

  // Readers fill the remaining slots straight away, ahead of the queued background.
  const readers = limit - 2
  let fgGranted = 0
  for (let i = 0; i < readers + 1; i++) gate.acquire(true).then(() => fgGranted++)
  await tick()
  assert.equal(fgGranted, readers)
  assert.equal(gate.state().waiting, 1)

  // A background slot freed goes to the waiting READER, not to background.
  gate.release(false)
  await tick()
  assert.equal(fgGranted, readers + 1)
  assert.equal(bgGranted, 2)

  // A reader's slot freed with no reader waiting goes to background, which is
  // now under its share again.
  gate.release(true)
  await tick()
  assert.equal(bgGranted, 3)
  assert.equal(gate.state().backgroundInFlight, 2)

  // Drain everything; the last background waiter must get through.
  for (let i = 0; i < readers; i++) gate.release(true)
  gate.release(false)
  await tick()
  assert.equal(bgGranted, 4)
  gate.release(false)
  gate.release(false)
  assert.deepEqual(
    { inFlight: gate.state().inFlight, bg: gate.state().backgroundInFlight },
    { inFlight: 0, bg: 0 }
  )
})
