import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../db/driver.js'

/**
 * Power BI answers, kept on disk so a server restart does not throw them away.
 *
 * WHY - measured 1 Dec 2026 from data/perf.log and data/cube-sales.log
 *
 * The dev server runs under `node --watch`, so every save of a server file
 * restarts it, and the in-memory cache (cache.js) goes with the process. Over
 * 24 Nov - 1 Dec there were 309 restarts, a median of 8 minutes apart, and only
 * 2 page requests in the whole week arrived more than an hour after one. The
 * hour-long cache for finished windows was therefore almost never reached:
 *
 *   minutes since boot   requests   mean    cache misses
 *   under 5                 416     48.0s       75%
 *   5 - 15                  227     29.4s       68%
 *   15 - 60                 234      9.6s       54%
 *
 * Component Level alone: median 88s, 90th percentile 288s, mostly queueing
 * behind the 100-a-minute Power BI allowance to re-ask questions the previous
 * process had answered minutes earlier.
 *
 * WHAT IS KEPT, AND WHY IT IS SAFE
 *
 * The raw rows of one executeQueries call, keyed on the dataset, workspace and
 * the exact DAX text. Nothing computed from them is stored. That is the point
 * of doing it at this layer rather than persisting cache.js: a restart is
 * usually a code change, and a change to how a figure is calculated must show
 * immediately. It does, because only the inputs are reused and the calculation
 * runs again. A change to the QUESTION changes the DAX, and so the key.
 *
 * Each entry lives exactly as long as the cache.js entry that asked for it
 * (see `cacheLifetime`): two minutes for a window that includes today, an hour
 * for a finished one. A query asked outside any cached() lookup is never
 * stored, so nothing here can be fresher-looking than the app already allows.
 * The worst case is a figure two lifetimes old - read from disk near the end
 * of its life, then held in memory for one more - which is still inside the
 * four lifetimes cache.js already serves while it refreshes.
 *
 * Refresh is unaffected in spirit: the Refresh button clears the browser's
 * copy, and the server's answer is never older than its lifetime either way.
 */

const DEFAULT_DIR = () => path.join(DATA_DIR, 'pbi-cache')

/** Off with PBI_DISK_CACHE=0. */
export const ENABLED = process.env.PBI_DISK_CACHE !== '0'

/*
 * A single answer larger than this is not written. The bulk extracts that
 * reach it run on the nightly schedule into the local copy anyway, and a
 * forty-megabyte JSON.stringify blocks the event loop long enough to be felt.
 */
/*
 * 100 MB from 1 Dec 2026 (was 25): MC's nine months of closed counts - two
 * Oracle reads of about two and a half minutes each - came in over 25 and were
 * never kept. Serialising that much costs a fraction of a second, against
 * minutes to fetch it again.
 */
const MAX_BYTES = Number(process.env.PBI_DISK_CACHE_MAX_MB || 100) * 1024 * 1024

/**
 * Files untouched for this long are deleted on start, expired or not. Eight
 * days, not one, since 2 Dec 2026: a finished week of MC till history is kept
 * for seven (insights/rawL1Forecast.js), and a 24-hour sweep threw it away.
 */
const PRUNE_AFTER_MS = 8 * 24 * 3600_000

export function keyFor(dax, datasetId, workspace) {
  return crypto
    .createHash('sha256')
    .update(`${workspace ?? ''}\u0000${datasetId ?? ''}\u0000${dax}`)
    .digest('hex')
}

const PRIMITIVE = new Set(['string', 'number', 'boolean'])

/** A row JSON returns unchanged: a plain object of strings, numbers, booleans and nulls. */
export function plainRow(row) {
  if (!row || typeof row !== 'object' || Object.getPrototypeOf(row) !== Object.prototype) return false
  for (const v of Object.values(row)) {
    if (v === null) continue
    if (!PRIMITIVE.has(typeof v)) return false
    if (typeof v === 'number' && !Number.isFinite(v)) return false
  }
  return true
}

/*
 * The shared instance, and the one wrapper the SQL sources use - added
 * 1 Dec 2026 when the Snowflake sales reads (`sfsales`, `sfsalesday`: 300-680s
 * per miss on Component Level) turned out to be lost on every restart exactly
 * as the Power BI answers were. Same rule: only inside a cached() lookup, only
 * for that lookup's lifetime, keyed on the exact statement and its binds.
 */
let shared = null
const sharedCache = () => (shared ??= createDiskCache())

/**
 * `run()` the query unless the exact same one was answered within `lifetimeMs`.
 * `lifetimeMs` null means "not inside a cached lookup": run it, keep nothing.
 */
export async function throughDisk(source, text, lifetimeMs, run, { onHit } = {}) {
  if (!lifetimeMs) return run()
  const key = keyFor(text, source, 'sql')
  const held = await sharedCache().read(key, lifetimeMs)
  if (held) {
    onHit?.()
    return held
  }
  const rows = await run()
  sharedCache().write(key, rows, lifetimeMs).catch(() => {})
  return rows
}

export function createDiskCache({ dir = DEFAULT_DIR(), now = Date.now, enabled = ENABLED } = {}) {
  let ready = null

  /** Make the folder and clear out anything stale - once, lazily. */
  function prepare() {
    if (!ready) {
      ready = (async () => {
        await fs.promises.mkdir(dir, { recursive: true })
        const names = await fs.promises.readdir(dir).catch(() => [])
        const cutoff = now() - PRUNE_AFTER_MS
        await Promise.all(
          names.map(async (name) => {
            const file = path.join(dir, name)
            try {
              const st = await fs.promises.stat(file)
              // Leftover temp files are from a process killed mid-write.
              if (name.endsWith('.tmp') || st.mtimeMs < cutoff) await fs.promises.unlink(file)
            } catch {
              /* another process tidied it first */
            }
          })
        )
      })().catch(() => {})
    }
    return ready
  }

  /**
   * The stored rows, or null if there is none still within its lifetime.
   *
   * `maxAgeMs` is the ASKING lookup's lifetime, and it binds as well as the
   * stored one: the same DAX can be asked by an hour-long lookup and by a
   * two-minute one, and the second must not be handed the first's hour-old
   * answer.
   */
  async function read(key, maxAgeMs = Infinity) {
    if (!enabled) return null
    await prepare()
    const file = path.join(dir, `${key}.json`)
    let text
    try {
      text = await fs.promises.readFile(file, 'utf8')
    } catch {
      return null
    }
    try {
      const held = JSON.parse(text)
      if (!held || !Array.isArray(held.rows)) {
        await fs.promises.unlink(file).catch(() => {})
        return null
      }
      // When the caller passes a finite maxAgeMs, use that — a TTL
      // increase takes effect immediately so entries written under the
      // old, shorter TTL are still served while the new one covers them.
      // When maxAgeMs is Infinity (the default), honour the stored expiry.
      const age = now() - Number(held.at ?? -Infinity)
      const limit = Number.isFinite(maxAgeMs)
        ? maxAgeMs
        : Number(held.expires) - Number(held.at ?? 0)
      if (age >= limit) {
        if (!(held.expires > now())) await fs.promises.unlink(file).catch(() => {})
        return null
      }
      return held.rows
    } catch {
      // A torn or corrupt file is a miss, never an error on the page.
      fs.promises.unlink(file).catch(() => {})
      return null
    }
  }

  /**
   * Store rows for `lifetimeMs`. Written to a temp file and renamed, so a
   * restart in the middle of a write - which is exactly when this matters -
   * leaves either the old answer or the new one, never half of one.
   */
  async function write(key, rows, lifetimeMs) {
    if (!enabled || !(lifetimeMs > 0) || !Array.isArray(rows)) return
    // A Date (Oracle, Snowflake) would come back from JSON as a string, which
    // is a different value to the code reading it - so such answers are simply
    // not kept.
    if (!rows.every(plainRow)) return
    await prepare()
    const at = now()
    let text
    try {
      // Can throw for a string past V8's limit. Callers do not await this, so
      // an escaped throw would be an unhandled rejection - which ends the process.
      text = JSON.stringify({ at, expires: at + lifetimeMs, rows })
    } catch {
      return
    }
    if (text.length > MAX_BYTES) {
      console.warn(`  [disk-cache] not kept: ${(text.length / 1048576).toFixed(0)} MB is over the limit`)
      return
    }
    const file = path.join(dir, `${key}.json`)
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    try {
      await fs.promises.writeFile(tmp, text, 'utf8')
      await fs.promises.rename(tmp, file)
    } catch {
      fs.promises.unlink(tmp).catch(() => {})
    }
  }

  return { read, write, dir }
}
