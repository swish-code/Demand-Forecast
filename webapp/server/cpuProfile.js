import fs from 'node:fs'
import path from 'node:path'
import { Session } from 'node:inspector/promises'
import { DATA_DIR } from './db/driver.js'

/**
 * A CPU profile of the running server, on request - 2 Dec 2026.
 *
 * The stall log says WHEN the process could not answer; this says what it was
 * running. Off unless DATA_DIR/cpu-profile.on exists. While it does, the
 * server records in CHUNK_MS pieces and writes each to
 * DATA_DIR/cpu-<time>.cpuprofile (open in Chrome DevTools or VS Code), so a
 * restart - and in development they come every few minutes - loses at most
 * one piece. Delete the file to stop; it is checked before every piece.
 */
const CHUNK_MS = 45_000

export async function profileIfAsked() {
  const trigger = path.join(DATA_DIR, 'cpu-profile.on')
  if (!fs.existsSync(trigger)) return false
  const session = new Session()
  session.connect()
  await session.post('Profiler.enable')
  await session.post('Profiler.setSamplingInterval', { interval: 1000 })
  const piece = async () => {
    if (!fs.existsSync(trigger)) {
      session.disconnect()
      console.log('  [cpu-profile] stopped')
      return
    }
    await session.post('Profiler.start')
    setTimeout(async () => {
      try {
        const { profile } = await session.post('Profiler.stop')
        const file = path.join(DATA_DIR, `cpu-${new Date().toISOString().replace(/[:.]/g, '-')}.cpuprofile`)
        await fs.promises.writeFile(file, JSON.stringify(profile))
      } catch (err) {
        console.warn(`  [cpu-profile] failed: ${err.message}`)
      }
      piece()
    }, CHUNK_MS).unref?.()
  }
  console.log('  [cpu-profile] recording in 45-second pieces while data/cpu-profile.on exists')
  await piece()
  return true
}
