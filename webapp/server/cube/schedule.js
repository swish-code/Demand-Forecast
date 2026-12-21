import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { DATA_DIR } from '../db/driver.js'
import { pg } from '../db/accounts.js'
import { backfillAll, backfillBrand, backfillWide, refreshAllPlans, refreshAllRecent, refreshSalesValues, coverage, rebuildRollup, vacuum, pruneSalesVintages, rebuildComponents, settleLocalCopy } from './extract.js'
import { usesLocalMix } from '../insights/localMix.js'
import { clearResponses } from '../responseCache.js'
import { refreshAllOutbound, refreshOutboundAllBrands, refreshSiteOutbound, repairOutboundRollup } from './outbound.js'
import { forgetConstants } from '../insights/whConstant.js'
import { refreshAllSalesOnly } from './salesOnly.js'
import { clearCache, clearCopyDependents } from '../cache.js'
import { loadCoverage, canAnswerComponents } from './query.js'
import { refreshPlanShapes } from './planShape.js'
import { refreshPlanSources } from './planSource.js'
import { fileCoverageAll, fileDailyAll, fileSalesDailyAll } from './cubeStore.js'
import { loadSalesPlans, salesPlans } from '../insights/salesPlan.js'
import { raise, clear } from '../insights/alerts.js'
import { buildAllLocalForecasts } from '../insights/localForecast.js'
import { buildAllYearForecasts, buildAllYearOutputs } from '../insights/yearForecast.js'
import { loadOutputCache } from '../insights/yearForecastStore.js'
import { loadUnitCachesFromDisk, refreshStaleCaches as refreshUnitCaches } from '../insights/yearUnitCache.js'
import { loadComponentCacheFromDisk, refreshComponentCaches } from '../insights/yearComponentCache.js'

const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

/**
 * Keeping the local copy current.
 *
 * Hourly, the last few days for every brand — nine queries, because that is all
 * that can still move. Overnight, the whole ninety-day window, one branch at a
 * time, to pick up anything restated further back and to extend the window as
 * the calendar rolls forward.
 *
 * The asymmetry is the whole point. An hourly re-pull of ninety days is a
 * hundred and seventeen queries an hour, which is the burst that makes the
 * capacity answer 429 with a sixty-second Retry-After — it would have caused
 * the problem this exists to solve.
 */

const HOUR = 3_600_000
const REFRESH_MINUTES = Number(process.env.CUBE_REFRESH_MINUTES) || 60
const BACKFILL_HOUR = Number(process.env.CUBE_BACKFILL_HOUR) ?? 2
const FIRST_RUN_MS = Number(process.env.CUBE_FIRST_RUN_MS) || 20_000

let running = false
let last = null
let lastError = null

/**
 * Whether the copy is being kept at all — a plain answer, not a promise.
 *
 * state() has to await the database to count what it holds, but the schedule
 * starts before anything is awaited and only wants this one flag. Reading it off
 * the promise returned `undefined`, which read as "disabled" and silently left
 * the copy never refreshing itself.
 */
const enabled = () => !config.demoMode && process.env.CUBE_ENABLED !== '0'

const state = async () => {
  let rows = 0
  let sales = { rows: 0, brands: 0, lo: null, hi: null, total: 0 }
  if (readFromFiles()) {
    for (const b of config.brands) rows += fileDailyAll(b.code).length
    const salesByBrand = new Map()
    for (const b of config.brands) {
      const sr = fileSalesDailyAll(b.code)
      for (const r of sr) {
        salesByBrand.set(r.brand ?? b.code, true)
        sales.rows += 1
        sales.total = (sales.total || 0) + (r.value ?? 0)
        if (!sales.lo || r.date < sales.lo) sales.lo = r.date
        if (!sales.hi || r.date > sales.hi) sales.hi = r.date
      }
    }
    sales.brands = salesByBrand.size
  } else {
    rows = (await pg.get('SELECT COUNT(*)::int AS n FROM cube_daily'))?.n ?? 0
    sales = (await pg.get(
      `SELECT COUNT(*)::int AS rows, COUNT(DISTINCT brand)::int AS brands,
              MIN(date) AS lo, MAX(date) AS hi, SUM(value) AS total
         FROM cube_sales_daily`
    )) ?? sales
  }
  return {
    enabled: enabled(),
    running,
    last,
    lastError,
    brands: await coverage(),
    rows,
    sales,
  }
}

export { state as cubeState }

/** Never two extracts at once — they would fight over the same rows. */
async function guarded(label, run) {
  if (running) return null
  running = true
  const started = Date.now()
  try {
    const result = await run()
    await rebuildRollup()

    // Refresh the planner's statistics after the rows change.
    //
    // This is not housekeeping. Measured across nine brands, filtering to one
    // branch took 5ms with current statistics and 42ms without, and an index
    // created without them made the unfiltered view four times slower — SQLite
    // chose an index that skipped a sort by walking three times as many rows.
    // ANALYZE here, VACUUM overnight.
    //
    // The copy is PostgreSQL compiled to WebAssembly running inside this
    // process, so anything it does blocks the event loop and the server answers
    // nothing while it runs. Vacuuming twelve tables of a two-gigabyte database
    // after every extract was minutes of that, on a schedule that fires hourly
    // and on every restart. Statistics are what the planner actually needs and
    // they cost a fraction of it; reclaiming space is real but it is not urgent,
    // and the nightly run already does it properly.
    try {
      await pg.exec('ANALYZE')
    } catch {
      // Statistics are an optimisation, not something to fail an extract over.
    }

    /*
     * Back up the entered tables, from 7 Oct 2026.
     *
     * Here because this is the moment the database is known-good: a guarded
     * extract has just finished and committed. Backing up on a timer instead
     * would sometimes catch it mid-write.
     *
     * It reads about thirty rows and writes a few kilobytes, so it costs
     * nothing beside the extract it follows. Failure is logged and swallowed -
     * a backup that cannot be written must never fail the extract that just
     * succeeded.
     */
    try {
      const { exportEntered, AUTO_BACKUP } = await import('../db/backup.js')
      if (AUTO_BACKUP) {
        const done = await exportEntered()
        console.log(`  [backup] entered tables saved - ${JSON.stringify(done.counts)}`)
      }
    } catch (err) {
      console.warn(`  [backup] could not save entered tables: ${String(err.message).slice(0, 90)}`)
    }

    // Anything already answered from the old rows is now out of date.
    clearCopyDependents() // only what read the copy - see cache.js
    lastError = null
    last = { label, at: Date.now(), seconds: Math.round((Date.now() - started) / 1000) }
    return result
  } catch (err) {
    lastError = err.message
    return null
  } finally {
    running = false
  }
}

/*
 * The recent days and tomorrow's plan, in one pass.
 *
 * Folded together rather than chained because every guarded run rebuilds the
 * product rollup and vacuums afterwards, and the plan refresh touches neither
 * of the tables that work exists for — two passes an hour would rebuild 1.5
 * million rows for nothing.
 */
/*
 * THE SWITCH OF BBT AND YELO TO THE LOCAL PRODUCT MIX - 2 Dec 2026.
 *
 * From now on every extract builds those two brands' recipe rows locally
 * (insights/localMix.js), but the hourly refresh only rewrites the last few
 * days and the full rebuild runs at 02:00. So once per brand, on the first
 * start after the switch, the whole recipe copy is rebuilt; a marker in
 * DATA_DIR records it, so it never repeats. Guarded like every extract, and
 * tried again ten minutes later if another extract held the lock.
 */
const LOCAL_MIX_MARKER = () => path.join(DATA_DIR, 'local-mix-v1.json')
const LOCAL_MIX_CHECK = () => path.join(DATA_DIR, 'local-mix-check.json')

/*
 * What the page will do for the locally built brands, written to a file -
 * 2 Dec 2026. The copy lives inside this process, so nothing outside it can
 * look; this says, for each brand, what the copy holds for last month and
 * whether the page's gate will answer that month from it or from Power BI.
 */
async function writeLocalMixCheck() {
  const out = { at: new Date().toISOString() }
  const d = new Date()
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 2, 1)).toISOString().slice(0, 10)
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 0)).toISOString().slice(0, 10)
  for (const b of config.brands.filter((x) => usesLocalMix(x.code))) {
    try {
      const cover = (await coverage()).find((c) => c.brand === b.code) ?? null
      const held = await pg.get(
        'SELECT COUNT(DISTINCT date)::int AS days, SUM(forecast) AS forecast, SUM(actual) AS actual, MIN(date) AS lo, MAX(date) AS hi FROM cube_component_daily WHERE brand = ? AND date >= ? AND date <= ?',
        [b.code, first, last]
      )
      const all = await pg.get('SELECT COUNT(DISTINCT date)::int AS days, MIN(date) AS lo, MAX(date) AS hi FROM cube_component_daily WHERE brand = ?', [b.code])
      out[b.code] = {
        window: `${first}..${last}`,
        held,
        table: all,
        coverage: cover && {
          comp_from: cover.comp_from,
          comp_to: cover.comp_to,
          comp_days: cover.comp_days,
          comp_span: cover.comp_span,
          components: cover.components,
          model_from: cover.model_from,
          model_to: cover.model_to,
        },
        answersFromCopy: canAnswerComponents(b.code, { dateFrom: first, dateTo: last }),
      }
    } catch (err) {
      out[b.code] = { error: String(err.message).slice(0, 200) }
    }
  }
  fs.writeFileSync(LOCAL_MIX_CHECK(), JSON.stringify(out, null, 1))
}
async function localMixIfPending() {
  // { done: [brand], upTo: { brand: last day written } } - progress survives a restart.
  let mark = { done: [], upTo: {} }
  try {
    const held = JSON.parse(fs.readFileSync(LOCAL_MIX_MARKER(), 'utf8'))
    mark = Array.isArray(held)
      ? { done: held, upTo: {} }
      : { done: held.done ?? [], upTo: held.upTo ?? {}, settled: held.settled ?? [] }
  } catch {
    /* none yet */
  }
  mark.settled = mark.settled ?? []
  const save = () => fs.writeFileSync(LOCAL_MIX_MARKER(), JSON.stringify(mark))
  const todo = config.brands.filter((b) => usesLocalMix(b.code) && !mark.done.includes(b.code))
  // Rebuilt before the patchy-start trim existed (BBT, 2 Dec 2026): settle once.
  const unsettled = config.brands.filter(
    (b) => usesLocalMix(b.code) && mark.done.includes(b.code) && !mark.settled.includes(b.code)
  )
  if (!todo.length && !unsettled.length) {
    await writeLocalMixCheck().catch((err) => console.log(`  [local-mix] check failed: ${err.message}`))
    return
  }
  const ran = await guarded('local product mix', async () => {
    for (const brand of unsettled) {
      try {
        await settleLocalCopy(brand)
        mark.settled.push(brand.code)
        save()
      } catch (err) {
        console.log(`  [local-mix] ${brand.code} settle failed: ${String(err.message).slice(0, 120)}`)
      }
    }
    for (const brand of todo) {
      try {
        const out = await rebuildComponents(brand, {
          after: mark.upTo[brand.code] ?? null,
          onSpan: (end) => {
            mark.upTo[brand.code] = end
            save()
            console.log(`  [local-mix] ${brand.code} rebuilt up to ${end}`)
          },
        })
        console.log(`  [local-mix] ${brand.code} recipe copy rebuilt locally: ${out.rows ?? 0} rows ${out.from}..${out.to}`)
        mark.done.push(brand.code)
        mark.settled.push(brand.code) // rebuildComponents settles as it finishes
        save()
      } catch (err) {
        console.log(`  [local-mix] ${brand.code} rebuild failed: ${String(err.message).slice(0, 120)} - Power BI's rows kept`)
      }
    }
    return true
  })
  // Lock busy, or a brand failed (Power BI unreachable, 2 Dec 2026): try again
  // in ten minutes, carrying on from the last month written.
  // The page's gate reads the coverage cache, loaded before any of this ran.
  await loadCoverage()
  /*
   * And every answer held from BEFORE the switch goes - 2 Dec 2026. While the
   * copy could not answer for BBT/Yelo, their Product Mix came from Power BI
   * and was held as a lookup that did not read the copy, which
   * `clearCopyDependents` deliberately keeps - so the page went on showing
   * Power BI's figures for hours after the copy was right. Everything, once.
   */
  if (ran) {
    clearCache()
    await clearResponses().catch(() => {})
  }
  await writeLocalMixCheck().catch((err) => console.log(`  [local-mix] check failed: ${err.message}`))
  const pending = config.brands.some(
    (b) => usesLocalMix(b.code) && (!mark.done.includes(b.code) || !mark.settled.includes(b.code))
  )
  if (ran === null || pending)
    setTimeout(
      () => localMixIfPending().catch((err) => console.log(`  [local-mix] retry failed: ${String(err.message).slice(0, 120)}`)),
      10 * 60_000
    ).unref?.()
}

/*
 * THE RECIPE COPY RE-EXTRACTED UNROUNDED, ONCE - 2 Dec 2026, on request.
 *
 * Product Mix Forecast Qty no longer takes the model's rounding (see
 * FORECAST_UNROUNDED in powerbi/dax.js), but the days already copied were
 * extracted rounded. This rebuilds the recipe copy of every brand that still
 * reads Power BI's product table (BBT and Yelo are built locally, unrounded
 * already) through `rebuildComponents`, a month at a time, resumable after a
 * restart from DATA_DIR/unrounded-mix-v1.json, retried in ten minutes when
 * Power BI cannot be reached. Then the answers held from before are dropped.
 */
const UNROUNDED_MARKER = () => path.join(DATA_DIR, 'unrounded-mix-v1.json')
async function unroundedMixIfPending() {
  let mark = { done: [], upTo: {} }
  try {
    const held = JSON.parse(fs.readFileSync(UNROUNDED_MARKER(), 'utf8'))
    mark = { done: held.done ?? [], upTo: held.upTo ?? {} }
  } catch {
    /* none yet */
  }
  const save = () => fs.writeFileSync(UNROUNDED_MARKER(), JSON.stringify(mark))
  const todo = config.brands.filter((b) => b.datasetId && !usesLocalMix(b.code) && !mark.done.includes(b.code))
  if (!todo.length) return
  let failed = false
  const ran = await guarded('unrounded product mix', async () => {
    for (const brand of todo) {
      try {
        const out = await rebuildComponents(brand, {
          after: mark.upTo[brand.code] ?? null,
          onSpan: (end) => {
            mark.upTo[brand.code] = end
            save()
            console.log(`  [unrounded-mix] ${brand.code} re-extracted up to ${end}`)
          },
        })
        console.log(`  [unrounded-mix] ${brand.code} recipe copy re-extracted unrounded: ${out.rows ?? 0} rows ${out.from}..${out.to}`)
        mark.done.push(brand.code)
        save()
      } catch (err) {
        failed = true
        console.log(`  [unrounded-mix] ${brand.code} failed: ${String(err.message).slice(0, 120)} - will carry on later`)
      }
    }
    return true
  })
  await loadCoverage()
  if (ran) {
    clearCache()
    await clearResponses().catch(() => {})
  }
  if (ran === null || failed)
    setTimeout(
      () => unroundedMixIfPending().catch((err) => console.log(`  [unrounded-mix] retry failed: ${String(err.message).slice(0, 120)}`)),
      10 * 60_000
    ).unref?.()
}

export const refreshRecentAll = () =>
  guarded('recent', async () => {
    const out = await refreshAllRecent()
    await refreshAllPlans()
    return out
  })
export const runBackfill = () => guarded('backfill', () => backfillAll())

/**
 * Outbound, the article master and the constants.
 *
 * Runs after the forecast side rather than beside it: the constants are worked
 * out from rows the other tables hold, so they need those in place first.
 */
async function refreshOutboundAll() {
  const today = new Date()
  const y = today.getUTCFullYear()
  const m = today.getUTCMonth()
  const day = (yy, mm, d) => new Date(Date.UTC(yy, mm, d)).toISOString().slice(0, 10)

  // A year back covers every window the pages offer; last whole month is what
  // the constants are measured over.
  const window = { from: day(y - 1, m, 1), to: day(y, m + 2, 0) }
  const last = { from: day(y, m - 1, 1), to: day(y, m, 0) }

  return refreshAllOutbound({
    ...window,
    month: last.from.slice(0, 7),
    lastFrom: last.from,
    lastTo: last.to,
  })
}

export const runOutbound = () => guarded('outbound', refreshOutboundAll)

/**
 * How long an outbound copy stays good enough to skip re-pulling at startup.
 *
 * A restart used to re-fetch a year of warehouse movement whatever had happened
 * five minutes earlier — twelve heavy queries and a rewrite of the whole table,
 * during which the copy is locked and the server answers nothing. It changes
 * once a day at most. Anything fresher than this is left alone; the hourly
 * schedule brings it forward soon enough either way.
 */
const OUTBOUND_FRESH_HOURS = Number(process.env.CUBE_OUTBOUND_FRESH_HOURS) || 6

async function outboundIsFresh() {
  /*
   * Ask the outbound copy itself, not a timestamp another job writes.
   *
   * This read `cube_coverage.refreshed_at`, which `noteCoverage` stamps during
   * the BRAND backfill. Outbound runs last on the startup chain - deliberately,
   * because the constants derive from what the others hold - so by the time
   * this was asked, nine freshly written coverage rows made outbound look
   * pulled minutes ago when on a new database it had never been pulled at all.
   *
   * Seen twice on 29 Sep 2026 on a rebuilt copy: all nine brands filled, zero
   * outbound rows, "outbound is recent" logged on both startups, and the
   * Warehouse Accuracy cards blank with no way to fix themselves before 02:00.
   * The same trap is documented below for the wide tables - having a coverage
   * row is not the same as being backfilled.
   *
   * So the test gains one precondition: does the month the constants are
   * measured over actually hold rows? If it does, a pull inside the freshness
   * window is still skipped, which is the saving this was written for. If it
   * does not, no timestamp may claim otherwise.
   */
  const now = new Date()
  const lastWholeMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    .toISOString()
    .slice(0, 7)
  const held = await pg.get(
    'SELECT COUNT(*)::int AS n FROM cube_outbound_monthly WHERE month = ? AND qty > 0',
    [lastWholeMonth]
  )
  if (!(Number(held?.n) > 0)) return false

  /*
   * The SITE copy is deliberately NOT tested here - see `siteIfStale`.
   *
   * It was, for about five minutes on 29 Sep 2026, and the result was the outage
   * this function's own comment predicts: an empty site table made outbound
   * permanently stale, so every startup re-fetched a year of warehouse movement,
   * and the copy is locked for the whole rewrite. The app answered "the server
   * did not answer in time" instead of showing the new column.
   *
   * The two pulls are not the same size and must not share a gate. The warehouse
   * pull is twelve heavy queries and a full table rewrite; the site pull is seven
   * light ones. Tying the cheap job's freshness to the expensive job's trigger
   * bought a year of warehouse traffic to fetch seven months of kitchen history.
   */

  const rows = await coverage()
  if (!rows.length) return false
  const stamps = rows.map((r) => r.refreshed_at).filter(Boolean)
  if (stamps.length !== rows.length) return false
  const newest = Date.parse(`${stamps.sort().pop().replace(' ', 'T')}Z`)
  if (!Number.isFinite(newest)) return false
  return Date.now() - newest < OUTBOUND_FRESH_HOURS * HOUR
}

/** The startup pull, skipped when the copy is already current. */
async function outboundIfStale() {
  /*
   * Repair before deciding, from 1 Oct 2026.
   *
   * `outboundIsFresh` reads coverage TIMESTAMPS. A rollup lost to an
   * interrupted refresh still carries a recent stamp, so it looked current on
   * every boot and was never rebuilt - the copy stayed broken, and the only
   * symptom was a blank WH forecast column with no error anywhere.
   *
   * Rebuilding it from the daily rows costs a sum over a table that is already
   * local, so it is cheap enough to check on every start, and it asks the data
   * rather than the clock.
   */
  await repairOutboundRollup().catch((err) => {
    // A repair that fails must not stop the server coming up; the refresh below
    // is still there and the startup chain carries on.
    console.warn(`  [cube] rollup repair failed: ${String(err.message).slice(0, 90)}`)
  })

  if (await outboundIsFresh().catch(() => false)) {
    console.log('  [cube] outbound is recent — not re-pulling it on startup')
    return null
  }
  return runOutbound()
}

/**
 * The site history, on its own gate and its own trigger.
 *
 * Separate from `outboundIfStale` above because the two jobs are nothing like
 * the same size. This is seven light queries writing one small table; that one
 * is twelve heavy queries rewriting the warehouse copy while the database is
 * locked. Sharing a gate made the cheap work unreachable without paying for the
 * expensive work, which is what took the app down on 29 Sep 2026.
 *
 * The test is the honest one for this table: does the month the rate model
 * trains up to actually hold rows? A coverage timestamp would repeat the
 * mistake documented in `outboundIsFresh` - a stamp another job wrote says
 * nothing about whether THIS table was ever filled.
 *
 * `refreshSiteOutbound` still runs inside the hourly outbound job as well, which
 * is what keeps the months rolling forward. This only exists so a missing or
 * empty table repairs itself at startup instead of waiting for 02:00.
 */
async function siteIfStale() {
  const now = new Date()
  const lastWholeMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
    .toISOString()
    .slice(0, 7)
  const held = await pg
    .get(
      'SELECT COUNT(*)::int AS n FROM cube_site_outbound_monthly WHERE month = ? AND qty > 0',
      [lastWholeMonth]
    )
    .catch(() => null)
  if (Number(held?.n) > 0) {
    // Said out loud, because the silent version of this is indistinguishable
    // from the task never running - which is exactly how it was misread.
    console.log(`  [cube] site outbound present for ${lastWholeMonth} — not re-pulling it`)
    return null
  }
  console.log('  [cube] site outbound missing — pulling the PA forecast history')
  return guarded('site-outbound', refreshSiteOutbound)
}

/** Tomorrow's plan, alongside the hourly refresh that keeps the rest current. */
export const runPlans = () => guarded('plans', refreshAllPlans)

/**
 * The shortest window a brand's copy has to cover to be worth having.
 *
 * The pages open on the last thirty days and the date picker offers ninety, so
 * a copy holding less than ninety is a copy the dashboard will refuse for most
 * of what people ask it — and refusing means Power BI, per brand, per request.
 */
const MIN_WIDE_DAYS = Number(process.env.CUBE_MIN_WIDE_DAYS) || 90

const DAY_MS = 86_400_000
const spanDays = (from, to) =>
  from && to ? Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1 : 0

/**
 * Why this brand's copy cannot be trusted with a normal question, or null.
 *
 * Having a coverage row is not the same as being backfilled, and treating the
 * two as equivalent is what let this sit unnoticed. The hourly refresh writes a
 * coverage row for every brand whether or not the wide tables were ever filled,
 * so a copy holding eight days looked, to the startup check, exactly like one
 * holding a year — and the only thing that would have repaired it was the 02:00
 * backfill, which a process that restarts more often than daily never reaches.
 *
 * Measured on 1 Sep 2026: all nine brands held eight days of the branch rollup
 * and eight of the recipe copy against a thirty-day window, so every page for
 * every brand was served from Power BI. The copy could answer the same nine
 * brands in about two hundred milliseconds.
 */
function thinness(cover) {
  if (!cover) return 'nothing stored'
  const wide = spanDays(cover.from_date, cover.to_date)
  if (wide < MIN_WIDE_DAYS) return `branch and article tables hold ${wide} days`
  const comp = spanDays(cover.comp_from, cover.comp_to)
  if (comp < MIN_WIDE_DAYS) return `recipe copy holds ${comp} days`
  return null
}

/**
 * Brands whose copy cannot answer, filled one at a time on startup.
 *
 * A brand with nothing stored gets the full backfill, one branch at a time. A
 * brand that has rows but thin wide tables gets only those three tables — about
 * seventeen queries rather than one per branch on top — because the expensive
 * per-branch table is not the one that goes short.
 */
async function backfillThin() {
  const have = new Map((await coverage()).map((c) => [c.brand, c]))
  const work = []
  for (const brand of config.brands) {
    const cover = have.get(brand.code)
    const why = thinness(cover)
    if (why) work.push({ brand, cover, why })
  }
  if (!work.length) return

  for (const { brand, why } of work) console.log(`  [cube] ${brand.code} needs filling: ${why}`)

  await guarded('initial backfill', async () => {
    for (const { brand, cover } of work) {
      try {
        // No coverage row at all means no rows anywhere, so the per-branch table
        // has to be built too. Otherwise only the wide tables are short.
        if (cover) await backfillWide(brand)
        else await backfillBrand(brand)
        console.log(`  [cube] ${brand.code} filled`)
      } catch (err) {
        console.log(`  [cube] ${brand.code} failed: ${err.message.slice(0, 80)}`)
      }
    }
  })

  // The gate reads this cache, and it was loaded before any of that ran.
  await loadCoverage()

  // Say plainly whether it worked, because "the dashboard is slow" is what this
  // looks like from the outside and nothing else in the log names the cause.
  const after = new Map((await coverage()).map((c) => [c.brand, c]))
  const stillThin = config.brands.filter((b) => thinness(after.get(b.code)))
  if (stillThin.length) {
    raise({
      source: 'cube',
      key: 'cube:thin',
      severity: 'warning',
      title: `${stillThin.length} brand${stillThin.length === 1 ? '' : 's'} answering from Power BI rather than the copy`,
      detail: [
        ...stillThin.map((b) => `${b.code}: ${thinness(after.get(b.code))}`),
        '',
        'Every page for these brands is fetched live on every request, which is',
        'the slowness people notice with several brands selected.',
      ].join('\n'),
    })
  } else {
    clear('cube:thin')
  }
}

/** Milliseconds until the next time the local clock passes `hour`. */
function untilHour(hour) {
  const now = new Date()
  const next = new Date(now)
  next.setHours(hour, 0, 0, 0)
  if (next <= now) next.setDate(next.getDate() + 1)
  return next.getTime() - now.getTime()
}

/**
 * Fill the sales value once, if the copy has never held any.
 *
 * The constant divides by sales value, and that table arrives empty on any copy
 * built before 9 Sep 2026 — so without this the warehouse forecast is blank
 * until somebody finds a button and presses it. A migration that repairs itself
 * is worth more than one that has to be discovered.
 *
 * Only when the table is completely empty. Once there is a single row the
 * scheduled refresh keeps it current, and re-pulling six months an hour would
 * be a waste of a capacity that throttles.
 */
/**
 * A file record of what the sales fill did, and when.
 *
 * The console is not always readable — a dev server started in the background
 * writes to somewhere nobody is looking — and this is the one job whose silent
 * failure blanks every warehouse forecast without producing an error. Appended
 * rather than replaced, so an interrupted run and its retry are both visible.
 */
function noteSales(line) {
  try {
    fs.appendFileSync(
      path.join(DATA_DIR, 'cube-sales.log'),
      `[${new Date().toISOString()}] ${line}
`
    )
  } catch {
    /* a diagnostic that cannot be written must not stop the job it describes */
  }
}

async function salesValuesIfEmpty() {
  /*
   * Empty, or missing a brand.
   *
   * "Empty" alone was not enough: a fill interrupted part way through leaves
   * some brands present and the rest absent, and the constant for a missing
   * brand has no denominator at all — so the check asks whether every brand is
   * represented, not merely whether anything is.
   */
  /*
   * Checked per brand, on depth as well as presence.
   *
   * Two traps caught this in turn. Counting rows alone passed once the hourly
   * refresh had topped up the last few days. Adding a global MIN(date) passed
   * too, because Forevermore carries January and masked nine brands that had
   * five days each. The rate is an average over six whole months, so a brand
   * short of history has no usable month at all and every one of its warehouse
   * forecasts is blank — with no error, because an empty denominator is not a
   * failure, it is just nothing to average.
   */
  const now = new Date()
  const oldest = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1))
    .toISOString()
    .slice(0, 10)

  const per = await pg.all(
    `SELECT brand, COUNT(*)::int AS n, MIN(date) AS lo, MAX(date) AS hi,
            COUNT(actual)::int AS acted,
            MAX(CASE WHEN actual IS NOT NULL THEN date END) AS act_hi
       FROM cube_sales_daily GROUP BY brand`
  )
  const held = new Map(per.map((r) => [String(r.brand), r]))
  // How far forward the last extract actually reached, per brand.
  const horizons = readFromFiles()
    ? fileCoverageAll().map((r) => ({ brand: r.brand, sales_to: r.sales_to }))
    : await pg.all(`SELECT brand, sales_to FROM cube_coverage`, [])
  const salesTo = new Map(
    horizons.filter((r) => r.sales_to).map((r) => [String(r.brand), String(r.sales_to).slice(0, 10)])
  )
  const short = config.brands.filter((b) => {
    const r = held.get(b.code)
    if (!r || !r.lo || String(r.lo) > oldest) return true
    /*
     * A third trap, caught 20 Sep 2026: depth alone passes a brand whose rows
     * are all there but whose `actual` is not.
     *
     * The hourly refresh rewrites only the last few days, so when the actual
     * column was added every brand ended up with actuals for three days and
     * nulls for the other 259 - and this check, looking only at row count and
     * earliest date, called that "deep enough" and skipped for ever. The page
     * then showed three days of sales under a heading of the year: BBT read
     * 75,363 where the year is 4,258,610.
     *
     * So a brand whose actuals do not reach back through its own history is
     * short too, and one full refresh repairs it.
     */
    /*
     * A fourth trap, caught 21 Oct 2026: depth was only ever measured at the
     * OLD end.
     *
     * Every check above asks how far back the rows reach. None asked how far
     * FORWARD, because until now the copy stopped where the Power BI calendar
     * stopped and there was nothing further to want. The sales window now
     * reaches into 2027 - 'FORECAST (2)' carries it - and a brand holding 2026
     * alone satisfied every test here and was skipped for ever, so the widened
     * window would never have been fetched by this job at all.
     *
     * Compared against the horizon the last extract actually REACHED, recorded
     * in `cube_coverage.sales_to`, rather than against a computed date. A
     * computed date would fire every hour for ever on any brand whose model
     * stops earlier than it - nine extra Power BI queries an hour, against a
     * gate that has had 429 trouble before. A null means no extract has run
     * since the column appeared, which is exactly the one catch-up wanted.
     */
    const horizon = salesTo.get(b.code) ?? null
    if (!horizon) return true
    if (!r.hi || String(r.hi) < String(horizon)) return true

    const acted = Number(r.acted ?? 0)
    if (!acted) return true
    const reach = r.act_hi ? String(r.act_hi) : null
    if (!reach) return true
    // Days from the brand's earliest row to its latest actual. Far fewer
    // actuals than that means the middle of the series was never written.
    const span =
      Math.round((Date.parse(`${reach}T00:00:00Z`) - Date.parse(`${String(r.lo)}T00:00:00Z`)) / 86400000) + 1
    return acted < span
  })

  if (!short.length) {
    noteSales(
      `skipped — every brand deep enough: ` +
        per.map((r) => `${r.brand}:${r.n}@${r.lo}`).join(' ')
    )
    return { skipped: 'already filled' }
  }
  noteSales(
    `starting — need history back to ${oldest}; short: ${short.map((b) => b.code).join(', ')} · ` +
      `held: ${per.map((r) => `${r.brand}:${r.n}@${r.lo}`).join(' ') || 'nothing'}`
  )
  console.log(
    `  [cube] sales value short for ${short.length} brand(s) — filling it`
  )
  const results = await refreshSalesValues((r) =>
    noteSales(
      r.error
        ? `  ${r.brand}: FAILED — ${r.error}`
        : `  ${r.brand}: ${r.rows} days, ${r.from} to ${r.to}`
    )
  )
  /*
   * And the brands that have sales and no model of their own.
   *
   * Forevermore belongs in the same total — its outbound is already counted
   * against it — so filling the nine and leaving it out would produce exactly
   * the mismatch this table exists to fix.
   */
  const extra = await refreshAllSalesOnly().catch((err) => {
    console.log(`  [cube] sales-only fill failed: ${err.message.slice(0, 100)}`)
    return []
  })
  /*
   * Drop cached answers as well as cached constants.
   *
   * This job does not run inside `guarded`, which is what normally clears the
   * response cache after an extract — so without this a request answered while
   * the table was empty would keep being served from the cache, blank, after
   * the numbers behind it had arrived.
   */
  clearCopyDependents()

  const all = [...results, ...extra]
  const rows = all.reduce((n, r) => n + (r.rows ?? 0), 0)
  console.log(`  [cube] sales value filled: ${rows} brand-days`)
  noteSales(
    `finished — ${rows} brand-days · ` +
      all.map((r) => `${r.brand}:${r.error ? 'ERROR ' + r.error : (r.rows ?? 0)}`).join(' ')
  )
  return { results: all }
}

export function startCubeSchedule() {
  if (!enabled()) return false

  /*
   * A background job must never be able to take the site down.
   *
   * These run detached from any request, so a rejection here is nobody's to
   * catch and Node ends the process for it — which is how a fault in filling the
   * copy came to stop the server answering at all. Keeping stale figures is a
   * far better failure than serving none, so the error is recorded and the site
   * carries on reading live.
   */
  const detached = (label, run) => {
    Promise.resolve()
      .then(run)
      .catch((err) => {
        lastError = `${label}: ${err.message}`
        console.log(`  [cube] ${label} failed: ${err.message.slice(0, 120)}`)
      })
  }

  // Populate caches from JSON backups on disk before anything else,
  // so reads can be served while Snowflake builds run.
  loadOutputCache()
  loadUnitCachesFromDisk()
  loadComponentCacheFromDisk()
  clearResponses().catch(() => {})

  // After boot, check for stale unit caches in the background,
  // then rebuild component caches (recipe explosion) for instant Stock Article.
  const brandCodes = config.brands.filter(b => b.datasetId).map(b => b.code)
  detached('year-unit-cache refresh', () => refreshUnitCaches(brandCodes).then(() => refreshComponentCaches(brandCodes)).then(() => clearResponses().catch(() => {})))

  /*
   * Outbound files on its own task, independent of the backfill chain.
   *
   * With FORECAST_READ_SOURCE=files, the outbound-daily JSON files are the
   * ONLY source for the warehouse forecast. If the backfill chain hangs or
   * fails, the outbound extract never runs and every non-recipe article
   * disappears from Stock Article. This was the root cause of TISSUE Z FOLD -
   * BLUE missing on production: the backfill chain hung and outboundIfStale
   * was chained after it, so the outbound files were never created.
   *
   * This calls refreshOutboundAll directly, bypassing the guarded lock,
   * because the lock may be held by the hung backfill. The file writes are
   * safe without the lock — they use atomic rename, and PGlite writes are
   * off in production.
   */
  detached('outbound-files', async () => {
    const today = new Date()
    const y = today.getUTCFullYear()
    const m = today.getUTCMonth()
    const day = (yy, mm, d) => new Date(Date.UTC(yy, mm, d)).toISOString().slice(0, 10)
    const neededMonth = day(y, m - 1, 1).slice(0, 7)
    const cubeDir = path.join(DATA_DIR, 'forecast-cube')
    const hasRecent = config.brands.some(b => {
      const dir = path.join(cubeDir, b.code, 'outbound-daily')
      try { return fs.readdirSync(dir).some(f => f.endsWith('.json') && f.slice(0, 7) >= neededMonth) } catch { return false }
    })
    if (hasRecent) {
      console.log('  [outbound-files] recent outbound-daily files exist — skipping early pull')
      return
    }
    const from = day(y, m - 7, 1)
    const to = day(y, m + 2, 0)
    console.log(`  [outbound-files] no recent files — pulling ${from} to ${to}`)
    await refreshOutboundAllBrands({ from, to })
    forgetConstants()
    console.log('  [outbound-files] critical months written — queuing full backfill')
    refreshOutboundAll().catch(err =>
      console.log(`  [outbound-files] full backfill failed: ${err.message?.slice(0, 80)}`)
    )
  })

/**
 * Re-read every brand's seasonal shape for the years that have a plan.
 *
 * Shapes were fetched once, when a figure was saved, and never revisited. That
 * drifted the moment the upstream models gained data: audited on 21 Sep 2026,
 * BBT, PAT and SLC had each gained a full twelve months of 2027
 * `FORECAST (2)[Totalsale]` since their shape was cached, and MM's own series
 * had been revised - so four of the nine brands were still spreading their
 * target by a fallback pattern while a better source sat unread. BBT's July was
 * 13% out and MM's February 40%.
 *
 * Nothing about the mechanism was wrong; it simply had no trigger. This is the
 * trigger. It runs with the nightly job rather than hourly because a seasonal
 * shape changes when somebody edits a model, which is nothing like per hour,
 * and each run is two Power BI queries per brand.
 *
 * Only years that actually have a saved plan are refreshed - there is no point
 * reading a shape for a year nobody is planning - and a brand whose model
 * cannot answer keeps the shape it has rather than losing it.
 */
async function refreshShapesForPlannedYears() {
  const years = [...new Set(salesPlans().map((p) => p.year))]
  if (!years.length) return

  for (const year of years) {
    const results = await refreshPlanShapes(year).catch((err) => {
      console.log(`  [plan] shape refresh ${year} failed: ${err.message.slice(0, 100)}`)
      return []
    })
    const moved = results.filter((r) => r.source).map((r) => `${r.brand}:${r.source}@${r.from}`)
    const skipped = results.filter((r) => r.skipped || r.error)
    console.log(
      `  [plan] ${year} shapes: ${moved.length} read${moved.length ? ` (${moved.join(' ')})` : ''}` +
        `${skipped.length ? `, ${skipped.length} unchanged` : ''}`
    )

    /*
     * The SIZE, on the same trigger as the shape.
     *
     * 'FORECAST (2)'[Totalsale] is revised upstream - planShape.js records MM's
     * series moving between two audits a day apart - so a figure read once at
     * boot would drift away from the model. This re-reads it nightly, next to
     * the shape, for the same reason and at the same cost of one query a brand.
     */
    const sized = await refreshPlanSources(year).catch((err) => {
      console.log(`  [plan] size refresh ${year} failed: ${err.message.slice(0, 100)}`)
      return []
    })
    const read = sized.filter((r) => r.total)
    const missed = sized.filter((r) => r.skipped || r.error)
    console.log(
      `  [plan] ${year} sizes: ${read.length} read` +
        `${read.length ? ` (${read.map((r) => `${r.brand}:${Math.round(r.total).toLocaleString('en-US')}`).join(' ')})` : ''}` +
        `${missed.length ? `, ${missed.length} unchanged` : ''}`
    )
  }

  /*
   * Both, in this order. `loadSalesPlans` picks the new weights up, and
   * `loadCoverage` re-widens each brand's calendar from the plans it then
   * holds - the same pairing the save path uses.
   */
  await loadSalesPlans()
  await loadCoverage()
  clearCache()
}

  setTimeout(() => {
    /*
     * The sales value goes first, on its own.
     *
     * It used to run at the end of the chain below, and during a day of rapid
     * edits the server restarted before ever reaching it — so the table stayed
     * empty and every warehouse forecast was blank, with no error anywhere
     * because an empty denominator is not a failure, it is just no months to
     * average. It is nine quick queries and everything downstream depends on
     * it, so it no longer queues behind an hour of backfill.
     */
    detached('sales value', () =>
      salesValuesIfEmpty().catch((err) => {
        noteSales(`ABORTED — ${err.message}`)
        throw err
      })
    )

    detached('initial backfill', () =>
      backfillThin()
        // BBT and Yelo's recipe copy, rebuilt once from the local Product Mix.
        .then(() => localMixIfPending())
        // The other brands' recipe copy, re-extracted once without rounding.
        .then(() => unroundedMixIfPending())
        .then(() => refreshRecentAll())
        // Each step above catches its own errors, but a truly unexpected throw
        // must not prevent the outbound files from being written — they are the
        // only source for the warehouse forecast when FORECAST_READ_SOURCE=files.
        .catch((err) => console.log(`  [cube] backfill chain error before outbound: ${err.message?.slice(0, 120)}`))
        // Outbound last: the constants are derived from what the others hold.
        .then(() => outboundIfStale())
    )

    /*
     * The site history, on its own task - third attempt, 29 Sep 2026.
     *
     * It was the last link of the chain above, with a comment claiming it was
     * independent of the steps before it. It was not: a `.then` chain
     * short-circuits, so any rejection in the thin backfill, the recent refresh
     * or the outbound pull skipped it silently. Power BI DNS was failing
     * intermittently that afternoon, so it never ran once and the PA forecast
     * column stayed blank with nothing in the log to say why.
     *
     * It genuinely is independent: it reads the site table and Power BI, writes
     * only `cube_site_outbound_monthly`, and nothing above produces anything it
     * consumes. So it gets its own task, like the sales-value pull, and a
     * network failure in one no longer decides whether the other happens.
     *
     * Third attempt because the first two both coupled this cheap job to
     * expensive ones - once through a shared freshness gate, once through a
     * shared promise chain. Same mistake, two shapes.
     */
    detached('site outbound', () => siteIfStale())

    /*
     * The local product forecast, on its own task.
     *
     * It must be IN the database before anybody opens a page: the admin table
     * and the new-store forecast both read it directly, and a reader changing
     * a filter cannot wait for seven datasets to be extracted. Built here on
     * boot if stale, and again nightly below.
     *
     * Its own task for the same reason as the two above - it shares no input
     * with the backfill chain, so a Power BI failure there must not decide
     * whether this runs.
     */
    detached('local forecast', () => buildAllLocalForecasts())
    // The next-year product forecast the Products page reads for 2027 - see
    // insights/yearForecast.js. Its own task, built on boot if stale.
    detached('year forecast', () => buildAllYearForecasts().then(() => buildAllYearOutputs()).then(() => refreshUnitCaches(brandCodes)).then(() => refreshComponentCaches(brandCodes)).then(() => clearResponses().catch(() => {})))
    // Stock Article's PM Forecast (store) was built ahead of the page here
    // (`warmRawL1`, every 5 hours). The column was removed on 2 Dec 2026, on
    // request - Forecast qty is the page's forecast - so nothing is warmed.
    setInterval(
      () => detached('recent refresh', refreshRecentAll),
      REFRESH_MINUTES * 60_000
    ).unref?.()
  }, FIRST_RUN_MS).unref?.()

  setTimeout(() => {
    // VACUUM FULL only overnight: it rewrites each table under an exclusive
    // lock — half a minute for cube_daily — which is fine at two in the morning
    // and not fine while somebody is reading a page.
    const nightly = () =>
      runBackfill()
        .then(() => runOutbound())
        // The seasonal shapes, once the models behind them have been read.
        .then(() => refreshShapesForPlannedYears())
        // Before the vacuum, so the space the prune frees is actually returned.
        .then(() => pruneSalesVintages())
        /*
         * Forced: the spine rolls forward as TODAY() + 210 and every rate
         * re-anchors on the item's last actual date, so an overnight rebuild
         * is the point rather than a freshness check that would skip it.
         */
        .then(() => buildAllLocalForecasts({ force: true }))
        // Rebuilt nightly for the same reason: every rate re-anchors on the
        // item's last sale, and the 3-day activity window moves with it.
        .then(() => buildAllYearForecasts({ force: true }))
        .then(() => buildAllYearOutputs())
        .then(() => refreshUnitCaches(brandCodes))
        .then(() => refreshComponentCaches(brandCodes))
        .then(() => clearResponses().catch(() => {}))
        .then(() => vacuum({ full: true }))
    detached('nightly backfill', nightly)
    setInterval(() => detached('nightly backfill', nightly), 24 * HOUR).unref?.()
  }, untilHour(BACKFILL_HOUR)).unref?.()

  return true
}
