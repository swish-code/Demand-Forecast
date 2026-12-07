import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { cached, ttlForWindow } from '../cache.js'
import { DATA_DIR } from '../db/driver.js'
import { usesLocalMix, localBranchSupported, localComponentRowsByBranch } from '../insights/localMix.js'
import * as cube from '../cube/query.js'
import { deriveKpis } from './merge.js'
import { raise } from '../insights/alerts.js'
import { isPlannedYearWindow } from '../insights/salesPlan.js'
import {
  needsYearForecast,
  yearForecastCovers,
  yearForecastProductRows,
  yearForecastComponentRows,
  yearForecastTrendRows,
  yearForecastLocationRows,
  yearForecastUnavailable,
} from '../insights/yearForecast.js'
import { demoProvider } from './demo.js'
import { liveProvider } from './powerbi.js'

const provider = config.demoMode ? demoProvider : liveProvider

/*
 * TEMPORARY DIAGNOSTIC - 2 Dec 2026. BBT and Yelo's Product Mix is built in
 * the copy (insights/localMix.js); when a page's request is refused by the
 * copy's gate it goes to Power BI and shows Power BI's figures instead. This
 * records which filters such a request carried, so the refusal can be fixed.
 */
function noteLocalMixLive(f, grain) {
  try {
    if (!usesLocalMix(f?.brand)) return
    const keys = Object.entries(f ?? {})
      .filter(([, v]) => !(v === undefined || v === null || (Array.isArray(v) && v.length === 0)))
      .map(([k, v]) => `${k}=${Array.isArray(v) ? v.slice(0, 3).join('|') : String(v).slice(0, 20)}`)
    fs.appendFileSync(
      path.join(DATA_DIR, 'local-mix-live.log'),
      `${new Date().toISOString()} ${f.brand} grain=${JSON.stringify(grain)} supported=${cube.componentFiltersSupported(f)} answers=${cube.canAnswerComponents(f.brand, f)} ${keys.join(' ')}\n`
    )
  } catch {
    /* a diagnostic never fails a request */
  }
}

/**
 * Should this window be answered from the next-year forecast - and if it must
 * be, can it?
 *
 * Three answers, not two:
 *
 *   false  a current-year window. Nothing here applies and nothing changes;
 *          `needsYearForecast` is pure, so these never reach Snowflake at all.
 *   true   a future-year window the shared store covers. Answer from it.
 *   throw  a future-year window the store cannot answer.
 *
 * THE THIRD CASE USED TO BE `false`, AND THAT WAS THE BUG. Falling through sent
 * a 2027 question to Power BI, whose product table ends on 31 Dec of the
 * current year, and Power BI answered it - with an empty table and no error.
 * The Products page then showed a forecast of 0 and Stock Article showed "–"
 * in Product Mix, both of them looking like findings rather than like a missing
 * build. There is nothing for a future year to fall back TO, so the only honest
 * answer is to say so.
 *
 * THIS FILE MUST COME FROM GIT, NEVER FROM AN EDIT MADE ON THE SERVER.
 *
 * 3 Dec 2026. The fix above was on `main` and the deploy console reported the
 * service up to date, yet production still answered a 2027 window with an empty
 * table - because its copy of THIS file had been edited directly on the server
 * and the install preserved it instead of overwriting. Nothing was visible from
 * outside: git was current, the Snowflake store was built and covered
 * 2026-12-02 to 2027-12-31, and `/api/year-forecast` showed all nine brands.
 *
 * What finally showed it: asking for 2028, a year the store cannot cover. The
 * fixed code must raise `yearForecastUnavailable` for that window; the server
 * returned 200 with no rows, which only the pre-fix fall-through can do. If a
 * future-year window ever goes quiet again, ask for a year beyond the build
 * before suspecting the forecast - a silent empty means this file is stale.
 */
async function yearPath(code, f) {
  if (!needsYearForecast(f)) return false
  try {
    if (await yearForecastCovers(code, f)) return true
  } catch (err) {
    const e = yearForecastUnavailable(code, f)
    e.message += ` (${String(err?.message ?? err).slice(0, 160)})`
    throw e
  }
  throw yearForecastUnavailable(code, f)
}

/** Stable cache key: same filters in any key order produce the same string. */
function keyOf(name, filters, extra) {
  const normalized = Object.keys(filters || {})
    .sort()
    .reduce((acc, k) => {
      const v = filters[k]
      if (v === null || v === undefined || (Array.isArray(v) && v.length === 0)) return acc
      acc[k] = Array.isArray(v) ? [...v].map(String).sort() : v
      return acc
    }, {})
  return `${name}:${JSON.stringify(normalized)}${extra === undefined ? '' : ':' + extra}`
}

/** Part of the cache key: two grains are two different answers. */
const grainKey = (g = {}) => `${g.date ? 'd' : ''}${g.location ? 'l' : ''}` || 'flat'

/**
 * The finest grain, asked for a week at a time.
 *
 * Splitting a month of articles by both branch and day produces around ninety
 * thousand rows for one brand, and Power BI does not return that in one piece:
 * it answers 200 with roughly half the rows and no indication that anything is
 * missing. A month came back reading 1,133,418 units against a true 1,228,977.
 *
 * So the window is cut into weeks, each asked for separately and concatenated.
 * The pieces cover disjoint dates, so no row can appear twice, and each one is
 * small enough to come back whole — the four weekly answers summed to exactly
 * the figure the KPI measure reports.
 */
const CHUNK_DAYS = Number(process.env.PBI_GRAIN_CHUNK_DAYS) || 7

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function dateChunks(from, to) {
  const out = []
  for (let start = from; start <= to; start = addDays(start, CHUNK_DAYS)) {
    const end = addDays(start, CHUNK_DAYS - 1)
    out.push({ dateFrom: start, dateTo: end > to ? to : end })
  }
  return out
}

/**
 * Run one query per week and join the answers.
 *
 * Two at a time: these are the heaviest queries the app makes, and firing all
 * five at once is how the capacity starts answering 429 — but pure serial
 * doubled the wall time for no reason when each chunk takes 2-4s. Two in
 * flight keeps the queue moving without saturating the allowance.
 */
const CHUNK_CONCURRENCY = 2

async function inChunks(f, run) {
  if (!f.dateFrom || !f.dateTo) return run(f)
  const spans = dateChunks(f.dateFrom, f.dateTo)
  if (spans.length < 2) return run(f)

  const results = new Array(spans.length)
  let next = 0

  async function worker() {
    while (next < spans.length) {
      const i = next++
      results[i] = await run({ ...f, ...spans[i] })
    }
  }

  await Promise.all(Array.from({ length: Math.min(CHUNK_CONCURRENCY, spans.length) }, () => worker()))
  return results.flat()
}

/**
 * Read from the copy, and fall back to Power BI if that goes wrong.
 *
 * The copy is an optimisation. Power BI is still there, still correct, and
 * still the thing the copy is a copy of — so a fault on the fast path has an
 * obvious right answer: take the slow one. What must never happen is the page
 * showing a database error to somebody who asked for last month's sales.
 *
 * This is not theoretical. Three list functions mapped over a promise without
 * awaiting it, which threw on every call; it stayed invisible for as long as
 * the copy was empty, because nothing reached that code. The first deployment
 * where the copy actually filled put "rowsOf(...).map is not a function" on the
 * Overview instead of the figures.
 *
 * The fault is logged and raised as an alert so it gets fixed rather than
 * quietly absorbed for ever — degrading silently is how a copy ends up broken
 * for a month and nobody knowing.
 */
async function fromCopyOrLive(what, fromCopy, fromLive) {
  try {
    return await fromCopy()
  } catch (err) {
    /*
     * A REFUSAL IS AN ANSWER, NOT A FAULT - and must not be retried live.
     *
     * `guardPlanBoundary` and `guardForecastSource` throw on purpose, carrying a
     * status and a sentence written for whoever picked the dates. Everything
     * above treats a throw as "the fast path broke, take the slow one", which
     * for those two is exactly wrong: Power BI cannot answer a planned year
     * either, so the fallback returned no rows and no message, and the refusal
     * the guards exist to deliver was never seen.
     *
     * That is how a 2027 window lost the entire recipe side of Stock Article in
     * silence. The page kept its non-recipe rows - every one of them with a
     * blank Forecast qty, because those carry only a warehouse figure - so it
     * read as "there is little to make" rather than "2027 cannot be sized for
     * this brand yet, and here is the missing piece".
     *
     * Only a deliberate status is re-thrown. A genuine copy fault - bad SQL, a
     * closed database - has no status and still falls back, which is the
     * behaviour this function was written for and keeps.
     */
    if (err?.status) throw err
    console.error(`  [cube] ${what} failed, falling back to Power BI:`, err.message)
    raise({
      source: 'app',
      key: `cube:${what}`,
      severity: 'warning',
      title: `The local copy could not answer ${what}`,
      detail: `${err.message}\n\nThe page was served from Power BI instead, so the figures are right but slower.`,
    })
    return fromLive()
  }
}

/** Every result is cached per dataset, so brands never share a cache entry. */
/*
 * Every data lookup in the app goes through here, and until 22 Nov 2026 every
 * one of them ran on the 120-second default.
 *
 * That is the whole of the cache-miss problem in one line. Measured over
 * 1-22 Nov across 4,351 requests, 78.3% of cache lookups missed and the misses
 * accounted for essentially all of the 100,478 seconds spent inside requests.
 * A reader moving between pages re-asked the SAME question about the SAME
 * finished month every two minutes, and each re-ask queued behind the
 * per-minute Power BI pacing - `pbi-wait` alone was 45,713 seconds, 45% of all
 * time, spent waiting rather than querying.
 *
 * `ttlForWindow` holds an answer about a window that has already ENDED for an
 * hour and leaves everything touching today on the short default. See its own
 * note for why that is honest rather than merely faster.
 */
const call = (name, f, ds, run, extra, { minSeconds = 0 } = {}) =>
  cached(`${ds || 'demo'}:${keyOf(name, f, extra)}`, run, {
    seconds: Math.max(ttlForWindow(f?.dateTo) ?? config.cacheTtl, minSeconds) || null,
  })

/*
 * The slicers' option lists - branches, products, categories - are held half
 * an hour even for a window reaching today (2 Dec 2026). They change when a
 * product is launched, not while someone watches, and on the two-minute
 * default every page of every reader re-asked them: 1,109 misses in a day,
 * the slowest queued 137 seconds behind Stock Article's Power BI work.
 */
const SLICER_MIN_SECONDS = 1800

export const data = {
  mode: config.demoMode ? 'demo' : 'powerbi',

  // `need` is part of the cache key: a page asking for four lists must not be
  // served — or serve — a cached entry that only ever fetched two.
  /*
   * Whatever the local copy can answer comes from there; the rest goes live.
   *
   * Opening a slicer with nine brands selected cost one query per list per
   * brand — fifty-four of them, about four and a half seconds. Locations,
   * products and article codes are columns the copy already holds, so those are
   * read locally and only the recipe-side lists are still asked for. The
   * provider is always called: it carries the calendar, and that is one cheap
   * row per brand rather than a list scan.
   */
  slicers: (f, ds, need = null) =>
    call(
      'slicers',
      f,
      ds,
      async () => {
        // An empty object is the honest fallback here: whatever the copy could
        // not supply is fetched from the model below, which is what happens for
        // a brand it has never covered.
        const local = need
          ? await fromCopyOrLive('slicerLists', () => cube.listsFor(f.brand, f, need), () => ({}))
          : {}
        const keys = Object.keys(local)
        const rest = need ? need.filter((k) => !keys.includes(k)) : need
        // The calendar too, when the copy has it. It is four dates that change
        // once a day, and asking nine models for them was six seconds of every
        // cold load — the single biggest live cost left on a page.
        const calendar = cube.dateRangeFor(f.brand)
        const live = await provider.slicers(f, ds, rest, { dateRange: calendar })
        // Local values win where present; everything else is as the model gave it.
        return { ...live, ...local }
      },
      need ? [...need].sort().join(',') : 'all',
      { minSeconds: SLICER_MIN_SECONDS }
    ),
  // Derived from the copy the same way /summary derives them, so the two pages
  // cannot show different totals for the same window.
  /*
   * `live` refuses the local copy for this one call.
   *
   * The copy is refreshed hourly, so it can be an hour behind the model — fine
   * for a page, wrong for the morning digest, which states the day it measured.
   * That day was read live from the model while the figures came from a copy
   * that had not caught up: the digest built at 05:55 said 24 August above
   * figures for the 23rd, because the extract landed at 06:33.
   */
  kpis: (f, ds, { live = false } = {}) =>
    call('kpis', f, ds, async () => {
      /*
       * A planned-year window the next-year product forecast covers: the cards
       * total the same rows the Products table shows (1 Dec 2026). Nothing has
       * sold yet, so actual is zero, as the planned year already reads.
       */
      if (!live && (await yearPath(f.brand, f))) {
        const rows = await yearForecastProductRows(f.brand, f)
        return deriveKpis(0, rows.reduce((n, r) => n + (Number(r.Forecast_Qty) || 0), 0))
      }
      if (live || !cube.canAnswer(f.brand, f)) return provider.kpis(f, ds)
      return fromCopyOrLive(
        'kpis',
        async () => {
          const rows = await cube.trend(f.brand, f)
          const total = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0)
          return deriveKpis(total('Actual_Qty'), total('Forecast_Qty'))
        },
        () => provider.kpis(f, ds)
      )
    }, live ? 'live' : undefined),

  /*
   * The three Overview queries prefer the local copy.
   *
   * cube.canAnswer refuses whenever it cannot answer truthfully — a filter it
   * has no column for, or a window reaching past what has been extracted — and
   * the request goes to Power BI as before. Wrong numbers served quickly would
   * be far worse than right numbers served slowly, so the check is deliberately
   * pessimistic.
   *
   * Still cached. A local aggregate is milliseconds for one brand, but the
   * unfiltered view of nine brands groups close to a million rows and then
   * merges fifteen hundred products, which measured at 1.1s — worth keeping.
   * The extract clears the cache when it changes anything, so the two cannot
   * drift apart.
   */
  trend: (f, ds, { live = false } = {}) =>
    call(
      'trend',
      f,
      ds,
      async () =>
        /*
         * A planned year comes from the same published build the Products
         * table reads - see insights/yearForecast.js. Before 2 Dec 2026 this
         * card asked Power BI, whose product table ends on 31 Dec of the
         * current year, so 2027 drew a flat line at zero next to a Products
         * page showing millions of units.
         */
        !live && (await yearPath(f.brand, f))
          ? yearForecastTrendRows(f.brand, f)
          : !live && cube.canAnswer(f.brand, f)
          ? fromCopyOrLive('trend', () => cube.trend(f.brand, f), () => provider.trend(f, ds))
          : provider.trend(f, ds),
      live ? 'live' : undefined
    ),

  topProducts: (f, top, ds) =>
    call(
      'topProducts',
      f,
      ds,
      () =>
        cube.canAnswer(f.brand, f)
          ? fromCopyOrLive(
              'topProducts',
              () => cube.topProducts(f.brand, f, top),
              () => provider.topProducts(f, top, ds)
            )
          : provider.topProducts(f, top, ds),
      top
    ),

  byLocation: (f, ds) =>
    call('byLocation', f, ds, async () =>
      // The same published build as the trend card beside it.
      (await yearPath(f.brand, f))
        ? yearForecastLocationRows(f.brand, f)
        : cube.canAnswer(f.brand, f)
        ? fromCopyOrLive('byLocation', () => cube.byLocation(f.brand, f), () => provider.byLocation(f, ds))
        : provider.byLocation(f, ds)
    ),
  /*
   * The Products page reads the article-grain copy when it can.
   *
   * It cannot when a branch filter is applied — that table has no branch
   * column, because keeping one would have made it four hundred thousand rows
   * per brand instead of thirty-seven thousand. Those requests go to Power BI,
   * which is the honest answer rather than a fast wrong one.
   */
  /*
   * `grain` splits rows by date or branch when the reader asks for it.
   *
   * The local copy cannot serve those: it holds article rows without a branch
   * column and summed across dates. So any request for a finer grain goes to
   * Power BI, and the grain is part of the cache key — otherwise a request for
   * the split view would be answered from the summed one.
   */
  productLevel: (f, ds, grain = {}) =>
    call(
      'productLevel',
      f,
      ds,
      async () =>
        /*
         * 1 Dec 2026: a planned-year window (2027) is answered from the
         * next-year product forecast - Power BI's method carried to the end of
         * the year, 3-day rule, see insights/yearForecast.js. The model's own
         * product table holds nothing past 2026, which is why these windows
         * came back blank.
         */
        (await yearPath(f.brand, f))
          ? yearForecastProductRows(f.brand, f, grain)
          : !grain.date && !grain.location && cube.canAnswerArticles(f.brand, f)
          ? fromCopyOrLive(
              'productLevel',
              () => cube.productLevel(f.brand, f),
              () => provider.productLevel(f, ds, grain)
            )
          : grain.date && grain.location
            ? inChunks(f, (win) => provider.productLevel(win, ds, grain))
            : provider.productLevel(f, ds, grain),
      grainKey(grain)
    ),
  componentLevel: (f, ds, grain = {}) =>
    call(
      'componentLevel',
      f,
      ds,
      async () =>
        /*
         * 1 Dec 2026: a window the next-year product forecast covers (2027) is
         * that forecast exploded through the recipe master - the model's own
         * [Component_Forecast_Qty] arithmetic, so the articles are the Products
         * page's 2027 units. Checked the same day on 2-31 Dec 2026: identical to
         * the model's measure on every article row of all nine brands.
         */
        (await yearPath(f.brand, f))
          ? yearForecastComponentRows(f.brand, f, grain)
          :
        /*
         * Splitting by branch is the one thing the recipe copy cannot do — it
         * has no branch column — so that still goes live.
         *
         * A PLANNED YEAR GOES TO THE COPY WHATEVER `canAnswerComponents` SAYS.
         *
         * That predicate asks whether the recipe copy holds the window's own
         * dates, and for 2027 it truthfully does not - nothing does. But the
         * copy is still the only thing that can answer, because the planned
         * path never reads those dates: `cube.componentLevel` sizes the
         * EQUIVALENT BASE-YEAR window, which the copy does hold, and multiplies
         * it by the plan's factor.
         *
         * Sent live instead, the request asked Power BI for recipe rows in a
         * year whose product table ends on 31 Dec 2026, and got an empty answer
         * with no error attached. Stock Article then showed only its non-recipe
         * rows - around 1,500 of them against 2,700 - and nothing said why.
         *
         * `canAnswerComponents` depends on `comp_days`, `comp_span` and the
         * widened `comp_to`, all measured per server at extract time, which is
         * why the same date range behaved differently on two copies of the same
         * app: it decided routing, and routing decided whether the question was
         * answered or quietly dropped.
         */
        !grain.location &&
        (cube.canAnswerComponents(f.brand, f) ||
          /*
           * The override skips the copy's DATE coverage, never its FILTERS.
           *
           * Corrected 17 Nov 2026, before it shipped: `|| isPlannedYearWindow(f)`
           * alone also skipped the filter test, so a 2027 request narrowed to one
           * article or product would have been answered by a query that has no
           * column to narrow by - returning the whole brand under a heading
           * naming one article. Worse than the empty table it replaced.
           */
          (isPlannedYearWindow(f) && cube.componentFiltersSupported(f)))
          ? fromCopyOrLive(
              'componentLevel',
              () => cube.componentLevel(f.brand, f, grain),
              () => provider.componentLevel(f, ds, grain)
            )
          : /*
             * BBT and YELO BY BRANCH - 2 Dec 2026, on request. Their Product
             * mix is built locally (insights/localMix.js) because Power BI's
             * product table for them is short; a branch split or filter used to
             * fall back to exactly that table here. Now it is built locally too,
             * with the branch kept. A product-name or PLU filter still goes live.
             */
            usesLocalMix(f.brand) && (grain.location || f.locations?.length) && f.dateFrom && f.dateTo && localBranchSupported(f)
            ? localComponentRowsByBranch(config.brands.find((b) => b.code === String(f.brand).toUpperCase()), f, grain)
            : (noteLocalMixLive(f, grain), grain.date && grain.location)
            ? inChunks(f, (win) => provider.componentLevel(win, ds, grain))
            : provider.componentLevel(f, ds, grain),
      grainKey(grain)
    ),
  /*
   * The plan is copied whole and filtered locally.
   *
   * These two were the last queries on any page that always went live: 3.4s and
   * 1.7s for nine brands, on a page opened first thing every morning and a card
   * that sits on the Overview. What the copy holds is Power BI's own answer,
   * refreshed hourly, so the figures are the model's — only the waiting is gone.
   */
  productionPlan: (f, ds) =>
    call('productionPlan', f, ds, async () => {
      const local = await fromCopyOrLive('productionPlan', () => cube.planFor(f.brand, f), () => null)
      return local ?? provider.productionPlan(f, ds)
    }),
  productionPlanKpis: (f, ds) =>
    call('productionPlanKpis', f, ds, async () => {
      // Only when nothing is filtered: the stored measures are the brand's
      // totals, and a branch-filtered card has to be recomputed by the model.
      const plain = !f.locations?.length && !f.products?.length && !f.articles?.length
      const local = plain
        ? await fromCopyOrLive('productionPlanKpis', () => cube.planKpisFor(f.brand), () => null)
        : null
      return local ?? provider.productionPlanKpis(f, ds)
    }),
}
