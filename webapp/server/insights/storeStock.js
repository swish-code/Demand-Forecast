/**
 * What the shops are already holding, and what that means for the next shipment.
 *
 * The warehouse columns answer "how much did we expect to ship, and how much
 * did we ship". They cannot answer the question that follows every argument
 * about them: was the difference a bad forecast, or did the shops simply not
 * need anything because they were already full? These columns answer that, and
 * they answer it without touching the forecast.
 *
 * WHY THE FORECAST IS NOT TOUCHED
 *
 * Backtested on 9 Sep 2026 over five months (April to August), replaying the
 * live engine and scoring the way the card scores:
 *
 *   A  the forecast as it stands                        53.5%
 *   B  MAX(0, forecast − store SOH)                     42.1%
 *   C  MAX(0, target stock − store SOH), best target    44.3%
 *
 * Every SOH-subtracting variant lost, in every month, in every segment. The
 * reason is in the weekly data: across 28,147 brand-article-weeks, store stock
 * on hand correlates with what the warehouse shipped at r = +0.80 — positively.
 * Shops that hold more of an article receive more of it, because stock and
 * shipment are both driven by how much that shop sells. Subtracting stock
 * removes the very thing that predicts the shipment; it would have driven 20%
 * of forecasts to zero, 566 of which then shipped 2.15 million units.
 *
 * So warehouse outbound is a demand flow, not a replenish-to-target behaviour,
 * and the replenishment quantity below is published as its own column rather
 * than as a correction to the forecast.
 *
 * WHERE THE NUMBERS COME FROM
 *
 *   Source        `cc_daily_inventory` in the inventory model (INV_DATASET_ID),
 *                 the same table the SOH trend chart reads.
 *   Article key   `cc_daily_inventory[Article No.]`, the ERP's nine-digit code —
 *                 the same key `fact_outbound_line[Article No.]` uses, so no
 *                 mapping is needed between stock and outbound.
 *   Location key  `cc_daily_inventory[Location]`, resolved to a brand through
 *                 the warehouse model's own `Transfer To -> Mapped Transfer To`
 *                 mapping. That mapping is the warehouse's, not ours: it is
 *                 what decides which brand a shipment counted against, so stock
 *                 and outbound are attributed by one rule rather than two.
 *                 Warehouse locations are excluded from store stock and read
 *                 separately. Measured on 9 Sep 2026, two locations out of 158
 *                 could not be resolved, holding −1,932 units between them.
 *   Grain         Daily. One reading per location per article per day, from
 *                 1 Jan 2026.
 *   Date logic    STORE stock is read on the window's LAST day — closing
 *                 stock for the period selected, changed 15 Sep 2026. The
 *                 WAREHOUSE opening figure still reads the day before the
 *                 window, because that is the balance which explains a
 *                 shipment decided before the window opened.
 *
 *                 The store side used to read that same day-before balance for
 *                 the same reason, and it is the better question for judging a
 *                 zero-outbound row. It is not the question the column was
 *                 being read as: on a 1-31 Aug window it answered with the
 *                 31 July balance. Closing stock is what a reader expects from
 *                 a selected period, and it matches the New Required Qty
 *                 column.
 *   Aggregation   Summed across every shop of every brand in scope, in the
 *                 article's own base unit. Brands not selected are not counted.
 *   Missing       A blank, never a zero. An article the inventory model has
 *                 never seen in these shops (5.2% of forecast rows) tells us
 *                 nothing, and calling that "no stock" would invent a shortage.
 */
import { config } from '../config.js'
import { executeQuery } from '../powerbi/client.js'
import { destinationBuckets, SUPPLY_SOURCE } from '../powerbi/warehouse.js'
import { cached, ttlForWindow } from '../cache.js'
import { warehouseSohDetailed, storeSohFromMc, storeInboundFromMc, brandMap as mcBrandMap } from '../mc/warehouse.js'
import { mcOracleConfigured } from '../mc/oracle.js'

const DAY = 86_400_000
const DAYS_PER_MONTH = 30.44
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const daxDate = (s) => {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number)
  return `DATE(${y},${m},${d})`
}
const literal = (values) => values.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')

const isConfigured = () => Boolean(config.inventory.workspaceId && config.inventory.datasetId)

/**
 * How much cover the replenishment column aims to leave in the shops.
 *
 * Not assumed — swept. Scored against what the warehouse actually shipped over
 * June to August, target stock of 1.00 month scored 42.3%, 1.10 gave 44.2%,
 * 1.20 gave 45.2%, 1.25 gave 45.3%, 1.30 gave 45.3%, 1.50 gave 44.2% and 1.75
 * gave 41.6%. The optimum is flat between 1.2 and 1.3 months, so 1.25 is taken.
 *
 * Read this for what it is: the best of a family of rules that is still nine
 * points behind forecasting the flow directly. It is the right number for a
 * replenishment suggestion, not evidence that replenishment beats the forecast.
 */
export const TARGET_COVER_MONTHS = 1.25

/**
 * Where the bands sit, and why they sit there.
 *
 * Backtested over 6,815 brand-article-months that had both a forecast and a
 * stock reading. Two lines are drawn by the data and the rest are not:
 *
 *   cover        share   never shipped   shipped / forecast
 *   under 0.25m  35.5%        23%              0.81
 *   0.25 - 0.5m  17.1%        10%              0.85
 *   0.5  - 1m    18.1%        16%              0.76
 *   1    - 2m    13.4%        26%              0.75
 *   2    - 4m     9.0%        31%              0.51
 *   4m and over   6.9%        38%              0.57
 *
 * At two months the behaviour breaks: what ships falls from roughly three
 * quarters of the forecast to about half. That is the "already stocked" line.
 *
 * At the bottom the break is at 0.25, not at 0.5 — a quarter-month band where
 * 23% of articles do not ship at all against 10% in the band above it. The 0.5
 * and 1.0 lines proposed for this separate nothing: 0.85, 0.76 and 0.75 are the
 * same number three times. Drawing "low stock" at half a month would also have
 * coloured half the page red for no reason, because this warehouse delivers
 * fast — 741 of 1,450 articles go out every one to three days, and a shop on a
 * two-day cycle holding a week of stock is not short of anything.
 */
export const SOH_BANDS = {
  low: 0.25,
  stocked: 2,
}

/**
 * Store stock on hand for one day, summed to the article, for these brands.
 *
 * Returns a Map of article to units, and the set of articles the model had a
 * reading for at all — the two are different, because an article can legibly
 * hold zero and that is not the same as never having been seen.
 */
/*
 * Cached on the arguments these actually read, not on the window that asked.
 *
 * `storeStock` below caches its whole answer under the window, which is right
 * for a page that asks about one window and useless for the Procurement page,
 * which asks about six at once. Those six windows do not need six of
 * everything underneath:
 *
 *   stockOn        reads a SINGLE day, `asAt` - and `asAt` is clamped to the
 *                  last day the inventory feed holds, so every window ending
 *                  in the future resolves to the SAME day. Six months of
 *                  ordering ahead ran this identical query against a 6.5m-row
 *                  table six times over.
 *   warehouseStock genuinely differs per window - it samples weekly from the
 *                  window's own start - so it is keyed on all three arguments
 *                  and shares only where a window is repeated.
 *   purchasesOver  likewise, and it is skipped outright for a window the feed
 *                  cannot measure.
 *
 * Measured from data/perf.log on 15 Oct 2026: `miss:store-stock` cost 460
 * seconds over 15 misses - the single most expensive lookup in the
 * application, and the reason a six-month Procurement range took a minute and
 * a half.
 *
 * These are pure functions of their arguments, so memoising them returns the
 * same object the call would have built. Nothing about what is asked, or of
 * which model, changes.
 */
const bucketKey = (buckets) => [...buckets].sort().join(',')

/**
 * Resolve brand codes to MC location IDs for the store stock queries.
 * Builds a reverse map: for each location whose brand group matches one of
 * the requested buckets, collect its KST_ID.
 */
async function locationIdsForBrands(buckets) {
  if (!mcOracleConfigured()) return null
  try {
    const bmap = await mcBrandMap()
    const wanted = new Set(buckets)
    const ids = []
    for (const [name, group] of bmap) {
      if (wanted.has(group)) ids.push(name)
    }
    return ids.length ? ids : null
  } catch {
    return null
  }
}

async function stockOn(date, buckets) {
  // A balance AS AT a past date is settled; as at today it moves all day.
  return cached(`store-stock:on:${date}:${bucketKey(buckets)}`, async () => {
    const mc = await storeSohFromMc(date).catch((err) => {
      console.warn(`  [store-stock] MC Oracle failed for stockOn, falling back to Power BI: ${String(err.message).slice(0, 80)}`)
      return null
    })
    if (mc) return mc
    return stockOnLive(date, buckets)
  }, {
    seconds: ttlForWindow(date),
  })
}

async function stockOnLive(date, buckets) {
  const map = await destinationBuckets()
  if (!map?.size) return null

  const wanted = new Set(buckets)
  const locations = []
  for (const [location, bucket] of map) {
    if (wanted.has(bucket)) locations.push(location)
  }
  if (!locations.length) return { soh: new Map(), known: new Set() }

  const rows = await executeQuery(
    `EVALUATE
SUMMARIZECOLUMNS(
  cc_daily_inventory[Article No.],
  FILTER(ALL(cc_daily_inventory[Movement Date]), cc_daily_inventory[Movement Date] = ${daxDate(date)}),
  FILTER(ALL(cc_daily_inventory[Location]), cc_daily_inventory[Location] IN {${literal(locations)}}),
  "SOH", SUM(cc_daily_inventory[Closing Stock Qty]))`,
    config.inventory.datasetId,
    { bulk: true, workspace: config.inventory.workspaceId }
  )

  const soh = new Map()
  const known = new Set()
  for (const r of rows) {
    const article = String(r['Article No.'] ?? '').trim()
    if (!article) continue
    known.add(article)
    soh.set(article, (soh.get(article) ?? 0) + (Number(r.SOH) || 0))
  }
  return { soh, known }
}

/**
 * What the shops took IN over the window, combined across both supply routes.
 *
 * The denominator of Store DTL. Audited 24 Sep 2026 before anything was built,
 * and every choice below was settled by that audit rather than assumed:
 *
 *   Columns    `Purchase Qty` (direct supply) + `Transfer In Qty` (from the
 *              warehouse). Both are plain source columns of type Number. They
 *              are COMBINED FIRST and averaged once - never averaged separately
 *              and then meaned, which is a different and wrong figure.
 *   Grain      Daily, and provably unique: 6,558,234 rows against 6,558,234
 *              distinct (Movement Date, Location, Article No.) combinations, so
 *              there is exactly one reading per article per shop per day and no
 *              duplicate to guard against.
 *   Stores     The same locations Store SOH uses - every mapped location that
 *              is not the warehouse - so the two halves of the ratio cover the
 *              same shops. Summed across them here, because the page shows one
 *              row per article with the shops added up.
 *   Period     The SELECTED date range, matching Store SOH, which reads the
 *              range's last day. No purchase-averaging rule existed anywhere in
 *              the codebase, so none was inherited and none was invented; the
 *              range is what the panel already says it is reporting on.
 *   Zeros      Zero days are INCLUDED, so the divisor is calendar days. The
 *              table never stores a blank - "no delivery" is an explicit 0 -
 *              and including them is what makes the result read as days of
 *              cover. It matters: over 90 days the median article takes
 *              delivery on 40 of them, so excluding zeros moved the median DTL
 *              from 32.04 to 6.60.
 *
 * One caveat worth keeping in view: this measures INTAKE, not consumption. The
 * ratio answers "how many days of receipts is this stock worth", which is not
 * quite "how long will it last". `Usage Qty` and `Sold Qty` sit in the same
 * table if that question is ever wanted instead.
 */
async function purchasesOver(from, to, buckets) {
  return cached(
    `store-stock:intake:${from}:${to}:${bucketKey(buckets)}`,
    async () => {
      const mc = await storeInboundFromMc(from, to).catch((err) => {
        console.warn(`  [store-stock] MC Oracle failed for purchasesOver, falling back to Power BI: ${String(err.message).slice(0, 80)}`)
        return null
      })
      if (mc) return mc
      return purchasesOverLive(from, to, buckets)
    },
    { seconds: ttlForWindow(to) }
  )
}

async function purchasesOverLive(from, to, buckets) {
  const map = await destinationBuckets()
  if (!map?.size) return null

  const wanted = new Set(buckets)
  const locations = []
  for (const [location, bucket] of map) {
    if (wanted.has(bucket)) locations.push(location)
  }
  if (!locations.length) return new Map()

  const rows = await executeQuery(
    `EVALUATE
SUMMARIZECOLUMNS(
  cc_daily_inventory[Article No.],
  FILTER(ALL(cc_daily_inventory[Movement Date]),
    cc_daily_inventory[Movement Date] >= ${daxDate(from)} && cc_daily_inventory[Movement Date] <= ${daxDate(to)}),
  FILTER(ALL(cc_daily_inventory[Location]), cc_daily_inventory[Location] IN {${literal(locations)}}),
  "Combined", SUM(cc_daily_inventory[Purchase Qty]) + SUM(cc_daily_inventory[Transfer In Qty]))`,
    config.inventory.datasetId,
    { bulk: true, workspace: config.inventory.workspaceId }
  )

  const out = new Map()
  for (const r of rows) {
    const article = String(r['Article No.'] ?? '').trim()
    if (!article) continue
    out.set(article, (out.get(article) ?? 0) + (Number(r.Combined) || 0))
  }
  return out
}

/**
 * The warehouse's own stock through the window, read week by week.
 *
 * Weekly rather than monthly because a month-end reading hides the case this
 * exists to find: an article that ran out on the 8th, stayed empty for a
 * fortnight and was replenished on the 25th reads as fully stocked at both ends
 * of the month. Measured over June to August, 151 zero-outbound cases were
 * explained by a shortage that a monthly reading could not see.
 */
async function warehouseStock(from, to, anchor) {
  return cached(`store-stock:wh:${from}:${to}:${anchor}`, () => warehouseStockLive(from, to, anchor), {
    seconds: ttlForWindow(to),
  })
}

async function warehouseStockLive(from, to, anchor) {
  const map = await destinationBuckets()
  if (!map?.size) return null
  const locations = []
  for (const [location, bucket] of map) if (bucket === SUPPLY_SOURCE) locations.push(location)
  if (!locations.length) return null

  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  const dates = []
  for (let t = start; t <= end; t += 7 * DAY) dates.push(iso(t))
  // A window shorter than a week still gets one reading — the day it opened.
  if (!dates.length) dates.push(from)
  if (dates[dates.length - 1] !== to && dates.length < 8) dates.push(to)

  /*
   * Opening and closing are asked for on top of the weekly scan.
   *
   * `dates` keeps its own meaning - the in-window samples `supplyShort` walks
   * looking for a dry week - so the two readings the columns need are added to
   * the query rather than to that list. The anchor is the day BEFORE the window
   * opens, for the same reason store stock uses it: closing stock cannot
   * explain a shipment that was decided before it existed.
   */
  const asked = [...new Set([anchor, ...dates, to].filter(Boolean))].sort()
  const where = `FILTER(ALL(cc_daily_inventory[Location]), cc_daily_inventory[Location] IN {${literal(locations)}})`

  /*
   * THE TWO READINGS THE COLUMNS SHOW ARE TAKEN PER ARTICLE - 24 Nov 2026.
   *
   * The weekly scan above answers "was the warehouse ever dry in this window",
   * and for that an exact-day sample is the right instrument. WH opening and WH
   * closing are a different question - what the balance WAS on two particular
   * days - and reading them off the same samples carried the same fault
   * `warehouseStockNow` had: the feed stops writing a row for an article at a
   * location once its balance reaches nil, so an article that has run out has no
   * row on the day asked for and came back blank. On 24 Nov 2026 that was 645 of
   * the 2,069 articles the warehouse has ever held.
   *
   * A balance persists until something changes it and any arrival writes a
   * movement row, so each article's latest reading AT OR BEFORE each of the two
   * days is the honest answer, and it is read here per article rather than
   * sampled. One row per article, so the result is bounded by the article count
   * rather than by the window's length.
   *
   * Both ends move together on purpose. The WH closing column shows the
   * difference across the window in its tooltip - "it moved X" - and the
   * Procurement page prints the pair side by side, so carrying one forward and
   * sampling the other would make that difference a comparison between two
   * different kinds of reading.
   */
  const lastOnOrBefore = (day) => `CALCULATE(
        MAX(cc_daily_inventory[Movement Date]),
        FILTER(ALL(cc_daily_inventory[Movement Date]), cc_daily_inventory[Movement Date] <= ${daxDate(day)}),
        ${where}
      )`
  const balanceOn = (day) => `VAR D = ${lastOnOrBefore(day)}
    RETURN
      CALCULATE(
        SUM(cc_daily_inventory[Closing Stock Qty]),
        FILTER(ALL(cc_daily_inventory[Movement Date]), cc_daily_inventory[Movement Date] = D),
        ${where}
      )`

  const [rows, ends] = await Promise.all([
    executeQuery(
      `EVALUATE
SUMMARIZECOLUMNS(
  cc_daily_inventory[Article No.],
  cc_daily_inventory[Movement Date],
  FILTER(ALL(cc_daily_inventory[Movement Date]),
    cc_daily_inventory[Movement Date] IN {${asked.map(daxDate).join(',')}}),
  ${where},
  "SOH", SUM(cc_daily_inventory[Closing Stock Qty]))`,
      config.inventory.datasetId,
      { bulk: true, workspace: config.inventory.workspaceId }
    ),
    executeQuery(
      `EVALUATE
VAR Arts =
  CALCULATETABLE(
    VALUES(cc_daily_inventory[Article No.]),
    ALL(cc_daily_inventory[Movement Date]),
    ${where}
  )
RETURN
ADDCOLUMNS(
  Arts,
  "OpenDay", ${lastOnOrBefore(anchor)},
  "OpenSOH", ${balanceOn(anchor)},
  "CloseDay", ${lastOnOrBefore(to)},
  "CloseSOH", ${balanceOn(to)}
)`,
      config.inventory.datasetId,
      { bulk: true, workspace: config.inventory.workspaceId }
    ),
  ])

  const held = new Map()
  for (const r of rows) {
    const article = String(r['Article No.'] ?? '').trim()
    const date = String(r['Movement Date'] ?? '').slice(0, 10)
    if (!article || !date) continue
    if (!held.has(article)) held.set(article, new Map())
    const m = held.get(article)
    m.set(date, (m.get(date) ?? 0) + (Number(r.SOH) || 0))
  }

  /*
   * Reduced by `carryForward`, the same rule the planning column uses, so the
   * two cannot drift: newest eligible day wins, nothing past the day asked for
   * is eligible, and the recorded quantity is returned exactly. The rows are
   * renamed into the shape it reads rather than the rule being written twice.
   */
  const endsAs = (day, qty) =>
    carryForward(
      (ends ?? []).map((r) => ({
        'Article No.': r['Article No.'],
        LastDay: r[day] ?? r[`[${day}]`],
        SOH: r[qty] ?? r[`[${qty}]`],
      })),
      { asOf: day === 'OpenDay' ? anchor : to }
    )

  return {
    readings: held,
    dates,
    opening: anchor,
    closing: to,
    openingRead: endsAs('OpenDay', 'OpenSOH'),
    closingRead: endsAs('CloseDay', 'CloseSOH'),
  }
}

/**
 * The warehouse's stock as it stands now, with the day it was read.
 *
 * Separate from `warehouseStock` above, which reads the SELECTED window and is
 * the right source for the opening and closing columns. Replenishment planning
 * asks a different question - "when do I run out from where I am today" - and
 * for that the window's closing balance is the wrong number twice over: on a
 * window that has not finished there is no closing balance at all, and on a
 * window in the past it answers with a balance that has since been overtaken.
 * Asked for on 16 Sep 2026, and the as-of date travels with the figure so the
 * table can say which day it is planning from rather than implying "now".
 *
 * The date is not passed in: it is whatever the feed's last day is, taken from
 * the model in the same round trip as the balances. Hard-coding today's date
 * would return an empty map every time the overnight load was late.
 *
 * EACH ARTICLE'S OWN LAST READING, NOT THE LAST DAY'S READINGS
 *
 * Until 24 Nov 2026 this asked for the balances stamped on the feed's newest day
 * and nothing else. The feed stops writing a row for an article at a location
 * once its balance there reaches nil, so an article that has run out simply
 * stops appearing - and came back absent, which the planning table reads as "no
 * information" and prints as a dash.
 *
 * Found on article 100900053, Kinza Orange. It ran 90 -> 60 -> 30 -> 0 at MAIN
 * WAREHOUSE over 18-21 Nov and has had no row since; the feed's as-of day was
 * the 24th, so the planning row showed its policy, safety stock and lead time
 * beside a dash for SOH - and, because all of them divide SOH, a dash for DTL,
 * Forecasted OOS, Target Cover, Req Qty, Req Date and the delivery schedule.
 *
 * Not a one-off. Measured against the live model on 24 Nov 2026: 2,069 articles
 * have ever been stocked at a warehouse, 1,424 had a reading on the as-of day,
 * and 645 - 571 of them carrying a planning policy - had an earlier reading and
 * no current one. Of those 645, 635 last read exactly zero, 10 read negative and
 * NONE read above zero, so an article never disappears while it still holds
 * stock. The bias ran exactly the wrong way: a row went blank BECAUSE it had
 * emptied, so the articles most urgently needing an order were the silent ones.
 *
 * A balance persists until something changes it, and any arrival writes a
 * movement row, so "no row today" means unchanged rather than unknown. The last
 * reading at or before the as-of day is therefore taken per ARTICLE, and the day
 * it was read travels with it.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not invent a figure. An article the warehouse has never carried is
 * still absent and still prints a dash - see the stamp in `routes/api.js`, where
 * a blank reading as "no stock" is the fault being guarded against.
 *
 * It does not adjust what the feed recorded. Zero, positive and negative
 * balances are all passed through exactly as read, whether they come from the
 * as-of day or an earlier one. A negative balance is a data fault worth seeing,
 * not something to quietly round up, and this function's job is to report the
 * latest recorded balance rather than to improve it.
 *
 * It imposes no age limit. Age does not bear on correctness here: an article
 * that received stock would have a movement row and so would not be in this set
 * at all, which makes a zero from ninety days ago exactly as true as one from
 * Friday. Per-band figures bore that out - of the 27 articles last read 31-45
 * days ago, all 27 read zero.
 */
export async function warehouseStockNow() {
  const mc = await warehouseSohDetailed().catch((err) => {
    console.warn(`  [wh-stock-now] MC Oracle failed, falling back to Power BI: ${String(err.message).slice(0, 80)}`)
    return null
  })
  if (mc) {
    const soh = new Map()
    const readOn = new Map()
    for (const [article, held] of mc.byArticle) {
      soh.set(article, held.soh)
      readOn.set(article, held.readOn)
    }
    return { soh, asOf: mc.asOf, readOn }
  }

  if (!isConfigured()) return null

  const map = await destinationBuckets()
  if (!map?.size) return null
  const locations = []
  for (const [location, bucket] of map) if (bucket === SUPPLY_SOURCE) locations.push(location)
  if (!locations.length) return null

  /*
   * Cached on nothing but itself. There is no window in the question, so every
   * caller wants the same answer, and it changes once a day at most.
   */
  return cached('warehouse-stock-now', async () => {
    /*
     * One row per ARTICLE, carrying the day that article was last read and the
     * balance recorded on it.
     *
     * `Arts` is the set of articles the warehouse has ever held, taken with the
     * date filter lifted. For each of them `LastDay` is that article's own
     * newest movement date at or before the feed's as-of day, and `SOH` is the
     * closing stock summed over the warehouse locations ON THAT DAY ALONE -
     * earlier days are the same stock counted again, not more of it. The `VAR D`
     * inside the column expression is what keeps the reading per article; a
     * single outer date filter is exactly the bug being fixed.
     *
     * One row per article, so the result is bounded by the article count and
     * not by how much history the model holds - 2,070 rows against Power BI's
     * silent 100,000-row cap, and it cannot drift upward as days accumulate. An
     * article-by-day scan would be the obvious alternative and is not viable:
     * tried over a year it returned exactly 100,000 rows, i.e. truncated.
     */
    const where = `FILTER(ALL(cc_daily_inventory[Location]), cc_daily_inventory[Location] IN {${literal(locations)}})`
    const lastDay = `CALCULATE(
        MAX(cc_daily_inventory[Movement Date]),
        FILTER(ALL(cc_daily_inventory[Movement Date]), cc_daily_inventory[Movement Date] <= AsOf),
        ${where}
      )`
    const rows = await executeQuery(
      `EVALUATE
VAR AsOf = MAXX(ALL(cc_daily_inventory), cc_daily_inventory[Movement Date])
VAR Arts =
  CALCULATETABLE(
    VALUES(cc_daily_inventory[Article No.]),
    ALL(cc_daily_inventory[Movement Date]),
    ${where}
  )
RETURN
ADDCOLUMNS(
  Arts,
  "LastDay", ${lastDay},
  "SOH",
    VAR D = ${lastDay}
    RETURN
      CALCULATE(
        SUM(cc_daily_inventory[Closing Stock Qty]),
        FILTER(ALL(cc_daily_inventory[Movement Date]), cc_daily_inventory[Movement Date] = D),
        ${where}
      ),
  "AsOf", AsOf
)`,
      config.inventory.datasetId,
      { bulk: true, workspace: config.inventory.workspaceId }
    )

    return carryForward(rows, { asOf: asOfFrom(rows) })
  })
}

/** The feed's own last day, as the query reported it alongside the balances. */
function asOfFrom(rows) {
  for (const r of rows ?? []) {
    const v = r.AsOf ?? r['[AsOf]']
    if (v) return String(v).slice(0, 10)
  }
  return null
}

/**
 * The latest reading per article, at or before the feed's as-of day.
 *
 * Pure, and separated from the query so it can be tested without Power BI. It
 * takes rows of article / movement date / closing stock and is indifferent to
 * how many rows an article arrives with: given one row per article - what the
 * query above returns - it validates and groups them; given a day-by-day
 * extract it performs the selection itself. Both reduce to the same answer,
 * which is what makes the rule testable apart from the DAX that normally
 * applies it.
 *
 * Three rules, and nothing else:
 *
 *   - The NEWEST eligible day wins. Rows sharing that day are summed, because
 *     they are the article's separate warehouse locations on one date. Rows on
 *     an older day are discarded, not added.
 *   - A day after `asOf` is not eligible. The as-of day is the feed's own last
 *     day so nothing should exceed it, but a reading the caller has not vouched
 *     for must not become the answer.
 *   - The recorded quantity is returned EXACTLY - zero as zero, negative as
 *     negative - and identically whether it was read on the as-of day or
 *     carried forward from an earlier one. Nothing here floors, rounds or
 *     otherwise adjusts a figure; the feed's number is the answer.
 *
 * An article with no usable row is absent from both maps rather than present
 * with a zero: never stocked and stocked-then-emptied are different facts, and
 * only the second one has a balance.
 *
 * `readOn` carries each article's own reading day. It is set for every article,
 * including those read on the as-of day, so a caller can compare the two
 * without having to guess which case it is looking at.
 */
export function carryForward(rows, { asOf = null } = {}) {
  const latest = new Map()

  for (const r of rows ?? []) {
    const article = String(r['Article No.'] ?? r['cc_daily_inventory[Article No.]'] ?? '').trim()
    const day = String(r.LastDay ?? r['[LastDay]'] ?? r['Movement Date'] ?? '').slice(0, 10)
    if (!article || !/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    // Never read past the day the caller vouched for.
    if (asOf && day > asOf) continue

    /*
     * A row with no numeric balance is not a reading. `Number(x) || 0` would
     * turn one into a zero, which is the one thing this function must not do -
     * it would report "empty" for an article the feed said nothing about.
     *
     * The empty string is tested for separately because `Number('')` is 0, not
     * NaN, so a finiteness check alone lets a blank cell through as a balance of
     * zero. Same reasoning for null: an absent figure is absent, not nought.
     */
    const raw = r.SOH ?? r['[SOH]']
    if (raw === null || raw === undefined || raw === '') continue
    const qty = Number(raw)
    if (!Number.isFinite(qty)) continue

    const held = latest.get(article)
    if (!held || day > held.day) latest.set(article, { day, qty })
    else if (day === held.day) held.qty += qty
  }

  const soh = new Map()
  const readOn = new Map()
  for (const [article, held] of latest) {
    soh.set(article, held.qty)
    readOn.set(article, held.day)
  }
  return { soh, asOf, readOn }
}

/**
 * The last day the inventory feed has reported, or null.
 *
 * One tiny query, cached, shared by every window - the answer does not depend
 * on who is asking or what they selected, and it changes once a day when the
 * feed lands.
 *
 * Null rather than a guess when it cannot be read: the caller then uses the
 * date it was given, which is exactly the behaviour this file had before the
 * clamp existed. A fault here must not be able to move a figure.
 */
export async function latestStockDate() {
  if (!isConfigured()) return null
  return cached('store-stock:latest-day', async () => {
    try {
      const rows = await executeQuery(
        `EVALUATE ROW("AsOf", MAX(cc_daily_inventory[Movement Date]))`,
        config.inventory.datasetId,
        { workspace: config.inventory.workspaceId }
      )
      const v = rows?.[0]?.AsOf ?? rows?.[0]?.['[AsOf]']
      const day = v ? String(v).slice(0, 10) : ''
      return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null
    } catch (err) {
      console.warn(`  [store-stock] latest day unreadable: ${String(err.message).slice(0, 80)}`)
      return null
    }
  })
}

/**
 * Everything the store-inventory and replenishment columns need, for one window.
 *
 * Null when there is no inventory model, so the caller leaves the columns off
 * rather than showing a page of blanks that look like missing data.
 */
export async function storeStock({ dateFrom, dateTo, buckets }) {
  if (!isConfigured() || !dateFrom || !dateTo || !buckets?.length) return null

  /*
   * The anchor is the day before the window, and the warehouse side still uses
   * it for its opening reading.
   */
  const anchor = iso(Date.parse(`${dateFrom}T00:00:00Z`) - DAY)

  /*
   * CLAMPED TO THE LAST DAY THE FEED ACTUALLY HOLDS - 11 Oct 2026.
   *
   * Every reading below is taken on the window's last day, and the inventory
   * model only reaches yesterday: measured 11 Oct 2026, `cc_daily_inventory`
   * runs 2026-01-01 to 2026-10-10. So a window ending today or later asked for
   * a date with no rows in it and got none, and Store SOH, Store DTL, WH
   * opening and WH closing all read blank.
   *
   * That was not a rare case. "Month to date" ends today; the current month
   * ends on the 31st; every forward-looking window a person ordering actually
   * uses ends in the future. The four columns were blank for all of them, and
   * blank reads as "this article has no stock" rather than "the feed has not
   * reported that day yet".
   *
   * Stock is a BALANCE, so the honest answer for a day that has not happened is
   * the most recent balance there is - which is also the only answer somebody
   * ordering can act on. `asAt` is returned with the figures and shown in the
   * column tooltip, so a reader is told which day they are looking at rather
   * than being left to assume it is the one they picked.
   *
   * It is a clamp, never an extension: a window that ends inside the feed is
   * unaffected, so every historical figure is exactly what it was.
   */
  const latest = await latestStockDate()
  const asAt = latest && dateTo > latest ? latest : dateTo

  /*
   * A window lying ENTIRELY past the feed has a balance but no flow.
   *
   * The balance is still the latest one - that is what is on the shelf. The
   * intake rate behind Store DTL is a measurement over the window, and there is
   * no part of this window to measure, so it is not asked for and DTL stays
   * blank rather than being divided by days that reported nothing.
   */
  const measurable = asAt >= dateFrom

  const key = `store-stock:${anchor}:${dateTo}:${asAt}:${[...buckets].sort().join(',')}`

  return cached(key, async () => {
    /*
     * Store stock is read on the window's LAST day, changed 15 Sep 2026.
     *
     * It used to read the anchor - the day before the window - because that is
     * the stock that explains a shipment decided before the window opened, and
     * for judging a zero-outbound row that is still the better question. But
     * the column is read as "what is on the shelf for the period I selected",
     * and on a 1-31 Aug window it answered with the 31 July balance. Asked for
     * on 15 Sep 2026, and it also puts Store SOH on the same footing as the
     * New Required Qty column, which moved to closing stock the day before.
     *
     * That consequence - blank for a window whose last day has not happened -
     * is what `asAt` above removes. The reading is still the window's last day
     * wherever the feed has one; it is only a day that does not exist yet that
     * falls back to the newest one that does.
     */
    const [store, warehouse, purchases] = await Promise.all([
      stockOn(asAt, buckets).catch(() => null),
      warehouseStock(dateFrom, asAt, anchor).catch(() => null),
      // Its own catch: Store DTL is one column, and losing it must not take
      // Store SOH and the warehouse readings down with it.
      measurable
        ? purchasesOver(dateFrom, asAt, buckets).catch(() => null)
        : Promise.resolve(null),
    ])
    /*
     * Either side is enough to be worth returning.
     *
     * This bailed whenever the store read came back empty, which was fine while
     * the store columns were the only thing here. The warehouse opening,
     * closing and cover columns now hang off the same object, so a failure on
     * the store locations would blank three columns fed entirely by the
     * warehouse ones - and with store inventory switched off on 14 Sep 2026
     * that would have taken the only surviving half of this feature with it.
     */
    if (!store && !warehouse) return null

    /*
     * Measured to `asAt`, not to the window's end.
     *
     * This is the divisor behind Store DTL - intake over the window, spread
     * over its calendar days. Counting days the feed has not reported would
     * divide a part-window's receipts by a whole window's length, understating
     * the rate and overstating the cover it implies. The two halves of that
     * ratio now cover the same days.
     */
    const days = Math.max(
      1,
      Math.round((Date.parse(`${asAt}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / DAY) + 1
    )
    // `soh` and `known` first so that a missing store side leaves them null
    // rather than absent: `stockColumnsFor` reads both, and null is the
    // truthful answer for "no reading" either way.
    return { soh: null, known: null, ...(store ?? {}), warehouse, purchases, anchor, days, asAt }
  })
}

/**
 * The five figures for one article, from its warehouse forecast for the window.
 *
 * `forecast` is the window's requirement, so it is put on a monthly footing
 * before anything is compared against a stock level — a nine-day forecast
 * against a month of stock would read as ten months of cover on an article that
 * has barely a week of it.
 */
export function stockColumnsFor(article, forecast, held) {
  const blank = {
    Store_SOH: null,
    Store_DTL: null,
    Stock_Cover: null,
    SOH_Status: null,
    Required_Shipment: null,
    Shipment_Status: null,
    WH_Opening_SOH: null,
    WH_Closing_SOH: null,
    WH_Opening_Read_On: null,
    WH_Closing_Read_On: null,
  }
  if (!held || !article) return blank

  const window = Number(forecast)

  /*
   * The warehouse half is worked out first, and on its own terms.
   *
   * It must not sit behind the store `seen` gate below. Plenty of articles the
   * warehouse holds have never been seen in a shop by the inventory model, and
   * returning blank for those would hide the very stock somebody is checking.
   */
  const wh = warehouseColumnsFor(article, held)

  const seen = held.known ? held.known.has(article) : false
  const soh = seen ? (held.soh.get(article) ?? 0) : null
  if (!seen) return { ...blank, ...wh }

  const monthly = Number.isFinite(window) && window > 0 ? (window * DAYS_PER_MONTH) / held.days : null

  /*
   * A balance below zero is an accounting artefact, not stock owed.
   *
   * The ERP lets a shop record consumption against stock the system has already
   * run out of — a delivery booked late, a transfer never posted, a count not
   * yet done — so the book balance goes negative and stays there until somebody
   * counts. Measured across the shops: 2.0% of articles on 30 Jun, 0.6% on
   * 31 Jul, 5.9% on 31 Aug, together −133,701 units, the largest being CPUSH
   * Sunflower Oil at −73,950.
   *
   * Treated as empty rather than as a debt. Subtracting a negative from the
   * target adds it to the requirement, which told the page to ship 66,941 units
   * of an article that needs 15,341 — four times too much, to refill a hole
   * that exists only in the books.
   */
  const onHand = Math.max(0, soh)

  /*
   * No demand, no cover — and no cover from a negative balance either.
   *
   * Dividing by a forecast of zero is infinity, and an article with stock and
   * no forecast is not infinitely well covered — it is an article nobody has
   * asked for. Dividing a negative balance gives "−4.20 months of cover", which
   * is not a length of time. The cell says nothing rather than something absurd.
   */
  const cover = monthly && monthly > 0 && soh >= 0 ? soh / monthly : null

  const short = supplyShort(article, held)
  const status =
    soh <= 0
      ? 'No store stock'
      : cover === null
        ? null
        : cover < SOH_BANDS.low
          ? 'Low stock'
          : cover < SOH_BANDS.stocked
            ? 'Normal'
            : 'Store already stocked'

  const required = monthly === null ? null : Math.max(0, TARGET_COVER_MONTHS * monthly - onHand)

  /*
   * Store DTL — how many days of intake the shelf is currently worth.
   *
   *   Combined Purchase = SUM(Purchase Qty) + SUM(Transfer In Qty)
   *                       over the selected range, this article, these shops
   *   Average Purchase  = Combined Purchase / calendar days in the range
   *   Store DTL         = Store SOH / Average Purchase
   *
   * Store SOH is the EXISTING figure above, untouched — this divides it, it
   * does not recompute it.
   *
   * Every blank below is a refusal to state something the data cannot support,
   * and each is a different refusal:
   *
   *   no purchase feed   the query failed or the model is off; unknown, not zero
   *   average <= 0       nobody ordered it. Not infinite cover — no answer at
   *                      all. 826 of 2,991 articles over a 90-day window
   *   soh < 0            a book balance below zero is an accounting artefact,
   *                      already treated as empty everywhere else here, and a
   *                      negative number of days is not a length of time
   *
   * A Store SOH of exactly zero against real intake is NOT blank: nothing on
   * the shelf is a true and useful answer, and it reads 0.
   */
  const combined = held.purchases ? (held.purchases.get(article) ?? 0) : null
  const avgPurchase = combined === null ? null : combined / held.days
  const dtl =
    avgPurchase === null || !(avgPurchase > 0) || soh < 0 ? null : soh / avgPurchase

  return {
    ...wh,
    Store_SOH: soh,
    Store_DTL: dtl,
    Stock_Cover: cover,
    SOH_Status: status,
    Required_Shipment: required,
    /*
     * The warehouse's ability to ship comes first.
     *
     * A shop that needs stock from a warehouse that has none is not a shipment
     * waiting to be raised — it is a purchase order. Saying "shipment required"
     * about it would send somebody to look for stock that is not there.
     */
    Shipment_Status: short
      ? 'Supply constraint'
      : required === null
        ? null
        : required <= 0
          ? 'No shipment needed'
          : /*
             * Nothing on the shelf is urgent whether the balance reads zero or
             * below it. Testing cover alone missed the negative case, because
             * cover is blank there — so the emptiest shops on the page were the
             * ones not marked urgent.
             */
            soh <= 0 || (cover !== null && cover < SOH_BANDS.low)
            ? 'Low stock — urgent'
            : 'Shipment required',
  }
}

/**
 * What the warehouse itself held at each end of the window, and for how long.
 *
 * Asked for on 14 Sep 2026, beside the store figures. Three things, and they
 * answer a question the store columns cannot: the store columns say whether the
 * shops were already full, and these say whether the warehouse had anything to
 * send them in the first place.
 *
 *   opening  the warehouse balance the day before the window opened
 *   closing  the balance on its last day
 *   cover    how many days the closing balance would last at the rate the
 *            window's own forecast implies
 *
 * Unlike store stock, this data is sound. Measured on 14 Sep 2026 over the
 * previous sixty days, warehouse closing stock rose on 29 days and fell on 31 -
 * real movement in both directions - against store stock's 58 up and 2 down,
 * and no article carried a negative warehouse balance. The posting gap that
 * makes the store figures unreliable does not reach these, so they are
 * published on their own switch rather than behind the store one.
 *
 * One thing to know about cover: the warehouse is a single pool serving every
 * brand, while the forecast it is divided by belongs to the brands currently
 * selected. With everything selected the figure is the real one; with a brand
 * filter applied it is optimistic, because the whole pool is measured against
 * part of the demand. The column says so rather than pretending otherwise.
 */
function warehouseColumnsFor(article, held) {
  const wh = held.warehouse
  if (!wh) return {}
  // Never seen in the warehouse at all: a blank, not a zero. The model having
  // no row for an article says nothing about whether stock is there.
  if (!wh.readings.get(article) && !wh.closingRead?.soh?.has(article)) return {}

  /*
   * Each end read per article, at or before its day - see the note in
   * `warehouseStockLive`. An article that has run out has no row on the day
   * asked for, because the feed stops reporting it at nil, so reading the exact
   * day alone printed a dash where its last recorded balance was the answer.
   *
   * `has` rather than `??`, because zero is a reading and must not fall through
   * to the blank. The day each figure was read travels with it: for most
   * articles it is the day asked for, and for one that has emptied it is the day
   * it emptied, which is the only honest caption for the number.
   */
  const endOf = (read) => {
    if (!read?.soh?.has(article)) return [null, null]
    return [read.soh.get(article), read.readOn?.get(article) ?? null]
  }
  const [opening, openingOn] = endOf(wh.openingRead)
  const [closing, closingOn] = endOf(wh.closingRead)

  /*
   * No demand, no cover - and none from a negative balance either.
   *
   * The same reasoning the store cover figure uses: dividing by a forecast of
   * zero is infinity, and an article with stock nobody has asked for is not
   * infinitely covered. A negative balance would give a negative number of
   * days, which is not a length of time.
   */
  /*
   * Cover in days is gone, removed 14 Sep 2026 on request.
   *
   * It was `closing / (window forecast / days)`. Two things made it awkward to
   * read next to the rest: it was in days while Stock cover beside it was in
   * months, and the warehouse is one pool serving every brand while the
   * forecast it divided by belonged only to the brands selected, so with a
   * brand filter on it always read high. Both numbers it needed are still on
   * the row - WH closing and WH forecast - so anyone who wants it can work it
   * out, and restoring the column is a few lines here and in the table.
   */
  return {
    WH_Opening_SOH: opening,
    WH_Closing_SOH: closing,
    // Only when the reading is older than the day asked for, so a column shows a
    // date exactly where the heading would otherwise be wrong about it.
    WH_Opening_Read_On: openingOn && openingOn !== wh.opening ? openingOn : null,
    WH_Closing_Read_On: closingOn && closingOn !== wh.closing ? closingOn : null,
  }
}

/**
 * Was the warehouse empty of this article at any point in the window?
 *
 * One dry week is enough. A shortage that cleared is still a week nobody could
 * ship in, and it is exactly what a monthly reading loses.
 */
function supplyShort(article, held) {
  const wh = held.warehouse
  if (!wh) return false
  const readings = wh.readings.get(article)
  // Never seen in the warehouse at all is a different fact, and not this one.
  if (!readings) return false
  return wh.dates.some((d) => {
    const v = readings.get(d)
    return v !== undefined && v <= 0
  })
}
