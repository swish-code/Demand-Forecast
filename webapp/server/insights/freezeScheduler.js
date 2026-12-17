import { freezeMonth, isFrozen } from './forecastFreeze.js'
import { config } from '../config.js'

let _alertsMod
async function getAlerts() {
  if (!_alertsMod) _alertsMod = await import('./alerts.js')
  return _alertsMod
}

/**
 * Automatic monthly forecast freeze scheduler.
 *
 * Runs at 04:00 Asia/Kuwait (01:00 UTC) on the last calendar day of each
 * month, freezing the following month's procurement forecast.
 *
 * Deployment: the Node.js backend runs as a continuously running NSSM
 * Windows service on the company's own server. PGlite enforces single-
 * process access, so concurrent instances are impossible. NSSM auto-
 * restarts on crash. This makes the setInterval polling pattern reliable
 * — the same pattern the digest, costing alerts, and cube refresh use.
 *
 * The scheduler is disabled in demo mode and when FREEZE_SCHEDULER=0,
 * preventing local development servers from triggering production freezes.
 *
 * Kuwait is UTC+3 year-round (no daylight saving). The hour is
 * configurable via FREEZE_HOUR (default 4).
 *
 * Polling interval: configurable via FREEZE_CHECK_INTERVAL_MS (default
 * 30 minutes). Monthly operations do not need minute-level polling.
 *
 * Catch-up: on every tick and at boot, the scheduler checks whether the
 * current month is overdue for freezing (the server was down on the last
 * day of the previous month). If so, it fetches a fresh forecast and
 * freezes if the data is valid and complete. A multi-day outage is
 * handled the same way — the first tick after restart recovers.
 */

const FREEZE_HOUR = Math.min(23, Math.max(0, Number(process.env.FREEZE_HOUR) || 4))
const ALERT_KEY = 'freeze:auto'
const ALERT_KEY_CATCHUP = 'freeze:catchup'

export const CHECK_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.FREEZE_CHECK_INTERVAL_MS) || 30 * 60_000,
)

/** Kuwait wall-clock as a Date whose UTC methods give Kuwait values. */
function kuwaitNow(ms = Date.now()) {
  return new Date(ms + 3 * 3_600_000)
}

/** YYYY-MM-DD in Kuwait time. */
function kuwaitDate(ms = Date.now()) {
  return kuwaitNow(ms).toISOString().slice(0, 10)
}

/** Is `day` (YYYY-MM-DD) the last day of its month? */
function isLastDayOfMonth(day) {
  const [y, m, d] = day.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return d === lastDay
}

/** Given a YYYY-MM-DD, return the next month as YYYY-MM. */
export function nextMonthFrom(day) {
  const [y, m] = day.split('-').map(Number)
  if (m === 12) return `${y + 1}-01`
  return `${y}-${String(m + 1).padStart(2, '0')}`
}

/** YYYY-MM of a YYYY-MM-DD. */
function monthOf(day) {
  return day.slice(0, 7)
}

/** Subtract `n` months from a YYYY-MM string. */
function subtractMonths(ym, n) {
  let [y, m] = ym.split('-').map(Number)
  m -= n
  while (m <= 0) { m += 12; y-- }
  return `${y}-${String(m).padStart(2, '0')}`
}

/** YYYY-MM-DD of the last day of the month before YYYY-MM. */
function lastDayOfPrevMonth(ym) {
  const [y, m] = ym.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1, 0)).getUTCDate()
  const py = m === 1 ? y - 1 : y
  const pm = m === 1 ? 12 : m - 1
  return `${py}-${String(pm).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/**
 * Execute the auto-freeze for a specific target month.
 *
 * `fetchArticles(month)` is injected by the caller — it runs the same
 * cachedMonthV2 pipeline the manual freeze endpoint uses, producing a
 * fresh forecast (not stale cache).
 *
 * Idempotent: returns `{ alreadyFrozen }` if the month is already done.
 * Rejects empty or incomplete data with a thrown error and a critical
 * alert.
 */
export async function executeAutoFreeze(fetchArticles, opts = {}) {
  const today = opts.today || kuwaitDate()
  const targetMonth = opts.targetMonth || nextMonthFrom(today)
  const checkFrozen = opts.checkFrozen || isFrozen
  const doFreeze = opts.doFreeze || freezeMonth
  const alertKey = opts.alertKey || ALERT_KEY
  const label = opts.label || 'auto-freeze'
  const alerts = opts.raise ? { raise: opts.raise, clear: opts.clear } : await getAlerts()
  const kNow = kuwaitNow().toISOString().replace('T', ' ').slice(0, 19)

  console.log(`  [freeze] ${label} starting for ${targetMonth} (Kuwait time: ${kNow})`)

  const status = await checkFrozen(targetMonth)
  if (status.frozen) {
    console.log(`  [freeze] ${targetMonth} already frozen at ${status.frozenAt} — skipping`)
    alerts.clear(alertKey)
    return { alreadyFrozen: true, month: targetMonth }
  }

  const articles = await fetchArticles(targetMonth)

  if (!articles || !articles.length) {
    const msg = `${label} for ${targetMonth}: no forecast data available`
    console.error(`  [freeze] ${msg}`)
    alerts.raise({ source: 'freeze', key: alertKey, severity: 'critical', title: msg })
    throw new Error(msg)
  }

  const incomplete = articles.filter((a) => a.incomplete)
  if (incomplete.length) {
    const msg = `${label} for ${targetMonth}: ${incomplete.length} article(s) have incomplete forecasts`
    console.error(`  [freeze] ${msg}`)
    alerts.raise({ source: 'freeze', key: alertKey, severity: 'critical', title: msg })
    throw new Error(msg)
  }

  const result = await doFreeze(targetMonth, articles, { frozenBy: 'auto-scheduler' })

  if (result.alreadyFrozen) {
    console.log(`  [freeze] ${targetMonth} already frozen (race) — no action`)
    alerts.clear(alertKey)
    return result
  }

  console.log(`  [freeze] ${label} complete: ${targetMonth}, ${result.articles} articles frozen at ${result.frozenAt}`)
  alerts.clear(alertKey)
  return result
}

/**
 * Check whether any recent month's freeze was missed and attempt
 * recovery, processing overdue months in chronological order.
 *
 * Scans up to `maxLookback` months back (default 3) from the current
 * month. A month is overdue when today is past its scheduled freeze
 * date (the last day of the month before it) and it is not yet frozen.
 * Scanning stops when a frozen month is found — months before an
 * existing freeze are never re-examined.
 *
 * The catch-up uses the same fetchArticles pipeline as the normal
 * schedule, so the forecast is fresh and validated — never stale cache.
 *
 * Returns an array of freeze results, or null if nothing was overdue.
 */
export async function checkCatchUp(fetchArticles, opts = {}) {
  const today = opts.today || kuwaitDate()
  const checkFrozen = opts.checkFrozen || isFrozen
  const maxLookback = opts.maxLookback ?? 3

  const current = monthOf(today)
  const overdue = []

  for (let i = 0; i <= maxLookback; i++) {
    const month = subtractMonths(current, i)

    const status = await checkFrozen(month)
    if (status.frozen) break

    const scheduledDate = lastDayOfPrevMonth(month)
    if (today <= scheduledDate) continue

    overdue.push(month)
  }

  if (!overdue.length) return null

  overdue.sort()

  const results = []
  for (const month of overdue) {
    console.log(`  [freeze] catch-up: ${month} should have been frozen on ${lastDayOfPrevMonth(month)} but was not`)

    try {
      const result = await executeAutoFreeze(fetchArticles, {
        ...opts,
        targetMonth: month,
        alertKey: ALERT_KEY_CATCHUP,
        label: 'catch-up freeze',
      })
      results.push(result)
    } catch (err) {
      const alerts = opts.raise ? { raise: opts.raise } : await getAlerts()
      alerts.raise({
        source: 'freeze',
        key: ALERT_KEY_CATCHUP,
        severity: 'critical',
        title: `Catch-up freeze failed for ${month} — manual freeze required`,
        detail: err.message,
      })
      throw err
    }
  }

  return results
}

/**
 * Start the freeze scheduler.
 *
 * Returns the interval timer, or null if disabled (demo mode or
 * FREEZE_SCHEDULER=0).
 */
export function startFreezeSchedule(fetchArticles) {
  if (config.demoMode) return null
  if (String(process.env.FREEZE_SCHEDULER) === '0') return null

  let running = false
  let lastRunDate = null

  const tick = async () => {
    if (running) return
    running = true

    try {
      const kw = kuwaitNow()
      const kwHour = kw.getUTCHours()
      const today = kw.toISOString().slice(0, 10)

      // --- Normal schedule: last day of month, at or after FREEZE_HOUR ---
      if (kwHour >= FREEZE_HOUR && isLastDayOfMonth(today) && lastRunDate !== today) {
        lastRunDate = today
        await executeAutoFreeze(fetchArticles)
        return
      }

      // --- Catch-up: current month is overdue (server was down on the
      //     scheduled day). Runs on any tick, including boot. ---
      await checkCatchUp(fetchArticles)
    } catch (err) {
      console.error(`  [freeze] scheduler tick failed: ${err.message}`)
    } finally {
      running = false
    }
  }

  const timer = setInterval(tick, CHECK_INTERVAL_MS)
  timer.unref?.()
  setTimeout(tick, 30_000).unref?.()
  return timer
}
