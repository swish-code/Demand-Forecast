/**
 * The usage recorder: buffered in memory, flushed to Snowflake in batches.
 *
 * NOTHING HERE MAY SLOW A REQUEST DOWN, and that is the whole design.
 * `record()` is synchronous, does no I/O and cannot throw; it pushes a row
 * onto an array and returns. The flush happens on a timer, off the request
 * path entirely. A round trip to Snowflake is tens of milliseconds at best,
 * and awaiting one inside every API call would add that to every page load to
 * record the fact that the page loaded.
 *
 * NOTHING HERE MAY BREAK THE APP EITHER. Every failure is caught and counted;
 * a Snowflake outage loses usage rows and nothing else. The buffer is capped
 * so that an outage lasting hours cannot grow without bound - past the cap the
 * OLDEST rows are dropped, because when you cannot keep everything the recent
 * history is the part worth having, and the count of what was dropped is
 * logged so the gap is visible rather than silent.
 *
 * Switched off with USAGE_LOG=0, and inert without Snowflake credentials, so
 * a developer machine runs the whole app with none of this configured.
 */
import { createHash } from 'node:crypto'
import { query, snowflakeConfigured } from '../costing/snowflake.js'
import { EVENT_COLUMNS, EVENT_PLACEHOLDER, ensureSchema, eventInsertHead } from './schema.js'

/** The kinds of thing worth recording, named once so no caller invents one. */
export const EVENT = {
  SIGN_IN: 'sign_in',
  SIGN_IN_FAILED: 'sign_in_failed',
  SIGN_OUT: 'sign_out',
  VIEW: 'view',
  DENIED: 'access_denied',
  EXPORT: 'export',
  ADMIN: 'admin',
  ACCESS_CHANGE: 'access_change',
}

const num = (v) => Number(process.env[v]) || 0

export const enabled = () => process.env.USAGE_LOG !== '0' && snowflakeConfigured()

/** How many rows go up in one statement. */
const BATCH = num('USAGE_LOG_BATCH') || 100
/** How often the buffer is drained, in milliseconds. */
const INTERVAL = (num('USAGE_LOG_INTERVAL_SECONDS') || 1800) * 1000
/** How many rows may wait before the oldest are dropped. */
const CAP = num('USAGE_LOG_CAP') || 20_000

let buffer = []
let dropped = 0
let timer = null
let flushing = null
let failures = 0

/**
 * A session's identity without its key.
 *
 * The raw cookie is a bearer token: anyone holding it is signed in as that
 * person. It must never be written to a warehouse that analysts read, so what
 * is stored is a hash - enough to group one visit's events together and to
 * join them to a sign-in, useless for impersonating anybody.
 */
export const sessionKey = (raw) =>
  raw ? createHash('sha256').update(String(raw)).digest('hex').slice(0, 32) : null

const trim = (v, max) => {
  if (v === null || v === undefined) return null
  const s = String(v)
  return s.length > max ? s.slice(0, max) : s
}

const int = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.round(n) : null
}

/** 'YYYY-MM-DD', or null for anything that is not one. */
const day = (v) => {
  const s = String(v ?? '').slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

/**
 * One event, as the ordered bind values its row needs.
 *
 * Exported for the tests: this is where a value is trimmed to its column and
 * where a bad one becomes null, and both are easier to pin here than through
 * a driver.
 */
export function bindsFor(event) {
  return EVENT_COLUMNS.map((c) => {
    const v = event?.[c.name]
    if (c.kind === 'num') return int(v)
    if (c.kind === 'bool') return v === null || v === undefined ? null : Boolean(v)
    if (c.kind === 'date') return day(v)
    if (c.kind === 'ts') return v ? String(v) : new Date().toISOString()
    return trim(v, c.max)
  })
}

/**
 * Record one event. Synchronous, never throws, never waits.
 *
 * Takes the loose shape a caller finds convenient and maps it onto the
 * columns, so no route has to know the table.
 */
export function record(event) {
  if (!enabled() || !event?.type) return
  try {
    buffer.push({
      OCCURRED_AT: new Date().toISOString(),
      EVENT_TYPE: event.type,
      USER_ID: event.user?.id ?? event.userId ?? null,
      USER_EMAIL: event.user?.email ?? event.email ?? null,
      USER_NAME: event.user?.name ?? null,
      USER_ROLE: event.user?.role ?? null,
      DEPARTMENT: event.user?.department ?? null,
      PAGE: event.page ?? null,
      ACTION: event.action ?? null,
      TARGET: event.target ?? null,
      METHOD: event.method ?? null,
      ROUTE: event.route ?? null,
      STATUS_CODE: event.status ?? null,
      DURATION_MS: event.ms ?? null,
      ROW_COUNT: event.rows ?? null,
      SUCCESS: event.success ?? null,
      REASON: event.reason ?? null,
      BRANDS: Array.isArray(event.brands) ? event.brands.join(',') : (event.brands ?? null),
      DATE_FROM: event.dateFrom ?? null,
      DATE_TO: event.dateTo ?? null,
      DETAIL_JSON: event.detail ? safeJson(event.detail) : null,
      SESSION_ID: event.sessionKey ?? null,
      IP: event.ip ?? null,
      USER_AGENT: event.userAgent ?? null,
    })
    /*
     * Dropping from the FRONT, so a long outage keeps the recent history
     * rather than the start of it. Counted, and reported by the next flush
     * that succeeds, so the gap is stated rather than inferred from a hole in
     * the timestamps.
     */
    if (buffer.length > CAP) {
      dropped += buffer.length - CAP
      buffer = buffer.slice(-CAP)
    }
    if (buffer.length >= BATCH) void flush()
  } catch {
    /* recording a visit must never be able to fail the visit */
  }
}

/** JSON that cannot throw and cannot outgrow its column. */
function safeJson(detail) {
  try {
    return trim(typeof detail === 'string' ? detail : JSON.stringify(detail), 4000)
  } catch {
    return null
  }
}

/**
 * Send what is buffered. Returns the number of rows written.
 *
 * Concurrent callers share one run - the timer and a full buffer can fire
 * together, and two flushes racing would send some rows twice.
 */
export async function flush() {
  if (flushing) return flushing
  if (!enabled() || !buffer.length) return 0
  flushing = (async () => {
    let written = 0
    try {
      await ensureSchema()
      while (buffer.length) {
        // Taken off the buffer BEFORE the await, so events recorded during
        // the round trip queue behind rather than joining this batch.
        const batch = buffer.splice(0, BATCH)
        try {
          await query(
            eventInsertHead() + batch.map(() => EVENT_PLACEHOLDER).join(','),
            batch.flatMap(bindsFor)
          )
          written += batch.length
        } catch (err) {
          /*
           * Put them BACK at the front and stop. The rows are still wanted,
           * and hammering a warehouse that just refused is how a transient
           * fault becomes a sustained one.
           */
          buffer = [...batch, ...buffer]
          throw err
        }
      }
      if (failures) {
        console.log(`  [usage] writing again after ${failures} failed flush(es)`)
        failures = 0
      }
      if (dropped) {
        console.warn(`  [usage] ${dropped} event(s) were dropped while the buffer was full`)
        dropped = 0
      }
    } catch (err) {
      failures += 1
      // Noisy once, then quiet: a warehouse down for an hour must not fill
      // the log with the same line every twenty seconds.
      if (failures === 1 || failures % 30 === 0) {
        console.warn(
          `  [usage] could not write ${buffer.length} event(s) (${String(err.message).slice(0, 120)})`
        )
      }
    } finally {
      flushing = null
    }
    return written
  })()
  return flushing
}

/**
 * Start draining the buffer on a timer.
 *
 * `unref` so a pending timer never holds the process open - the exit hook
 * below is what gets the last events out, not the interval.
 */
export function startUsageLog() {
  if (!enabled() || timer) return false
  timer = setInterval(() => void flush(), INTERVAL)
  timer.unref?.()
  /*
   * NO SIGINT / SIGTERM HANDLER HERE, deliberately.
   *
   * The obvious last-drain is to catch the signal, flush, and exit. Both
   * halves of that are dangerous in this process: adding a listener SUPPRESSES
   * node's default termination, so Ctrl-C would stop working unless we exit
   * ourselves - and exiting ourselves cuts in front of PGlite's own close,
   * which is how its write-ahead log gets left dirty. A few seconds of usage
   * rows are not worth risking the database every restart.
   *
   * `beforeExit` is safe because it only fires when the loop has emptied on
   * its own, and it is enough for an ordinary stop. A hard kill loses at most
   * one interval of events, which is the right thing to lose.
   */
  process.once('beforeExit', () => void flush())
  return true
}

export function stopUsageLog() {
  if (timer) clearInterval(timer)
  timer = null
}

/** What the admin page needs to say whether this is working. */
export function usageLogStatus() {
  return { enabled: enabled(), buffered: buffer.length, dropped, failures }
}

/** Tests only. */
export function resetUsageLogForTests() {
  buffer = []
  dropped = 0
  failures = 0
  flushing = null
  stopUsageLog()
}
