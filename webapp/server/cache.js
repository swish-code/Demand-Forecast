import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from './config.js'
import { note, timed } from './perf.js'
import { onRead } from './db/driver.js'

const store = new Map()

/*
 * How long the lookup currently being computed may be held - 1 Dec 2026.
 *
 * Set around every producer `cached` runs, and read by the Power BI client so
 * it can keep the raw answer on disk for exactly that long (see
 * powerbi/diskCache.js). The lifetime is the caller's decision - two minutes
 * for a live window, an hour for a finished one - and this is how it reaches
 * the layer underneath without threading a parameter through every lookup.
 * A nested `cached` sets its own, so the innermost lookup's lifetime applies
 * to the queries it makes.
 */
const lifetime = new AsyncLocalStorage()

/** Milliseconds, or null outside any cached lookup. */
export const cacheLifetime = () => lifetime.getStore()?.ttl ?? null

const frame = (ttl) => ({ ttl, copy: false, parent: lifetime.getStore() ?? null })

/**
 * Run `fn` as if inside a cached lookup of `ms` lifetime, for a producer that
 * keeps its own state instead of using `cached` (MC's month in progress), so
 * its reads still survive a restart.
 */
export const withLifetime = (ms, fn) => lifetime.run(frame(ms), fn)

/*
 * WHICH ENTRIES READ THE LOCAL COPY - 2 Dec 2026.
 *
 * The copy is re-extracted every hour, and until now each extract ended in
 * `clearCache()`: EVERY entry dropped, the Power BI, MC and Snowflake answers
 * that never touched the copy included. That is why a finished window's
 * one-hour lifetime never actually ran out - the hourly extract emptied it
 * first - and why every hour every page went back to a cold build (Stock
 * Article: three to eight minutes).
 *
 * So each lookup now records whether it read the copy - the database driver
 * calls `markCopyRead` on every read - and passes that up to every lookup it
 * is nested in, including through a cache hit on an entry that did. An
 * extract drops exactly those (`clearCopyDependents`). Anything that cannot
 * be shown not to have read it is treated as having read it.
 */
export function markCopyRead() {
  for (let s = lifetime.getStore(); s && !s.copy; s = s.parent) s.copy = true
}
onRead(markCopyRead)

/*
 * What a key is ABOUT, for the timing ledger.
 *
 * The ledger counts Power BI calls and copy queries, which answers "where did
 * the time go" at the level of the layer and not at the level of the question.
 * A request logging `pbi 32x33806ms` says a third of a minute went to Power BI
 * and nothing whatever about which thirty-two lookups those were, so there is
 * no way to tell a lookup worth caching harder from one that is simply slow.
 *
 * Keys here are colon-separated and start either with a dataset id - a GUID, of
 * no interest - or with the name of the thing. So: drop a leading GUID, take
 * the next segment, and leave the rest, which is the window or the brand and
 * would turn one counter into hundreds.
 */
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-/i

function labelFor(key) {
  const parts = String(key).split(':')
  const name = GUID.test(parts[0]) ? parts[1] : parts[0]
  return `miss:${name || 'other'}`
}

/**
 * How far past its TTL a value may still be served while a refresh runs behind
 * it. Four windows — two hours at the current setting.
 *
 * This exists because the capacity answers 429 with a sixty-second Retry-After.
 * Obeying that is correct, but blocking a page on it is not: the forecast is
 * rebuilt once a day, so an hour-old figure is the same figure. The choice is
 * never "stale data or fresh data", it is "stale data now or the same data
 * after a minute of staring at a spinner".
 */
const STALE_WINDOWS = 4

/** Fetch, then publish the result — or keep the old one if the fetch failed. */
function refresh(key, fn, ttl) {
  const prev = store.get(key)

  // Promise.resolve, not fn().then: some producers are synchronous now that the
  // local copy answers straight out of SQLite, and calling .then on an array
  // throws.
  const ctx = frame(ttl)
  const promise = timed(labelFor(key), () => lifetime.run(ctx, () => Promise.resolve().then(fn))).then(
    (value) => {
      store.set(key, { value, settled: value, hasSettled: true, expires: Date.now() + ttl, copy: ctx.copy })
      return value
    },
    (err) => {
      // A throttle must not also empty the cache. Losing the last good value
      // here would mean the next request has nothing to fall back on and takes
      // the full sixty seconds too.
      if (prev?.hasSettled) store.set(key, { ...prev, value: prev.settled })
      else store.delete(key)
      throw err
    }
  )

  // Keep the original expiry. It has already passed — that is why we are here —
  // and overwriting it with zero would make every stale entry look infinitely
  // old, so callers arriving mid-refresh would fail the staleness test and join
  // this promise instead of being served the value sitting right beside it.
  store.set(key, { ...prev, value: promise, refreshing: true })
  return promise
}

/**
 * Run `fn` at most once per `key` per TTL window.
 *
 * `seconds` overrides the configured lifetime for entries that mean something
 * different — a figure labelled "live" cannot sit in a half-hour cache and still
 * be called live, but it cannot be fetched fresh on every request either, which
 * is how the capacity gets a burst it answers with a sixty-second refusal.
 */
export async function cached(key, fn, { seconds = null } = {}) {
  if (!config.cacheTtl && !seconds) return fn()

  const ttl = (seconds ?? config.cacheTtl) * 1000
  const now = Date.now()
  const hit = store.get(key)

  if (hit && hit.expires > now) {
    note('cache', 0)
    if (hit.copy) markCopyRead()
    if (hit.refreshing) return afterJoin(key, hit.value)
    return hit.value
  }

  // Usable stale value: answer from it and bring the entry up to date behind
  // the request.
  //
  // This is checked before joining an in-flight refresh, and the order matters.
  // A refresh that is going to fail must not take these callers down with it —
  // they have a perfectly good figure sitting right here, and joining the
  // promise would hand them a throttle error instead.
  if (hit?.hasSettled && now - hit.expires < ttl * (STALE_WINDOWS - 1)) {
    if (!hit.refreshing) {
      // The catch is not indifference — the error already reached whoever
      // triggered the refresh; without it Node calls this an unhandled
      // rejection and takes the process down.
      refresh(key, fn, ttl).catch(() => {})
    }
    note('cache-stale', 0)
    if (hit.copy) markCopyRead()
    return hit.settled
  }

  // Nothing usable to fall back on, so share one in-flight promise rather than
  // issuing a second identical query.
  if (hit?.refreshing) return afterJoin(key, hit.value)

  return refresh(key, fn, ttl)
}

/** Joining another caller's computation: learn whether it read the copy once it has. */
function afterJoin(key, promise) {
  return Promise.resolve(promise).then((v) => {
    if (store.get(key)?.copy !== false) markCopyRead()
    return v
  })
}

/** Everything - the Refresh button, and tests. */
export function clearCache() {
  store.clear()
}

/**
 * Only what read the local copy - after an extract changed it. Anything still
 * on its first computation is dropped too, since it cannot yet say.
 */
export function clearCopyDependents() {
  let dropped = 0
  for (const [key, e] of store) {
    if (e.copy !== false || !e.hasSettled) {
      store.delete(key)
      dropped += 1
    }
  }
  return dropped
}

/**
 * How long an answer about a FINISHED window stays good - 22 Nov 2026.
 *
 * Measured over 1-22 Nov across 4,351 requests: 78.3% of cache lookups missed,
 * and those misses accounted for essentially all of the 100,478 seconds spent
 * inside requests. Power BI alone was 71,622s of it, and two thirds of THAT
 * was `pbi-wait` - not querying, just queueing behind the per-minute pacing.
 *
 * The queue is the thing to shorten, and the only way to shorten it is to ask
 * fewer questions. The heaviest lookups - site outbound, store stock, the
 * component explosion, future demand, non-recipe - all ran on the 120-second
 * default, so a reader moving between pages re-asked the same question about
 * the same finished month every two minutes.
 *
 * WHY THIS IS SAFE, AND WHERE IT IS NOT
 *
 * A window whose last day is in the past is settled: the sales happened, the
 * stock moved. It can still CHANGE - a delivery note posted today against last
 * week's date backdates into a finished month - so this is not "it cannot
 * change", it is "it changes rarely and the page self-heals". `cached` already
 * serves a stale value while refreshing behind the request, so a reader is at
 * most one TTL behind and the next reader is current.
 *
 * An hour, not a day, for exactly that reason. A late posting should not take
 * a shift to appear.
 *
 * A window that includes today keeps the short default: those figures move
 * while people watch them, and that is the case where staleness is noticed.
 */
export const SETTLED_TTL = 3600

/**
 * MC queries that include today: 30 minutes, as IT requested (15 Dec 2026).
 *
 * The default `cacheTtl` (120 s) was set for Power BI, whose answers change
 * throughout the day. MC's DAILYTOTALS is daily granularity — the numbers
 * settle once a day — so a 2-minute lifetime re-runs a 3-minute query on
 * almost every page view. 30 minutes keeps Oracle quiet while still picking
 * up a late posting within the half-hour.
 */
export const MC_LIVE_TTL = 1800

/**
 * The TTL for a lookup keyed on a date window.
 *
 * `dateTo` absent means "no window", which is the live case - an open-ended
 * question includes today by definition, so it gets the short default rather
 * than the long one. Being wrong in that direction costs a query; being wrong
 * in the other costs a reader the truth.
 *
 * `live` overrides what a live window gets (default: null → config.cacheTtl).
 * MC callers pass MC_LIVE_TTL so their answers survive 30 minutes.
 */
export function ttlForWindow(dateTo, { settled = SETTLED_TTL, live = null } = {}) {
  const end = String(dateTo ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return live
  const today = new Date().toISOString().slice(0, 10)
  return end < today ? settled : live
}
