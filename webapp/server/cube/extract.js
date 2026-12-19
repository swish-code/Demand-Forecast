import { config } from '../config.js'
import { refreshAllSalesOnly } from './salesOnly.js'
import { pg } from '../db/accounts.js'
import { loadCoverage, forgetRecipeArticles } from './query.js'
import { executeQuery } from '../powerbi/client.js'
import { isTypeMismatch } from '../data/powerbi.js'
import * as dax from '../powerbi/dax.js'
import { forgetConstants } from '../insights/whConstant.js'
import { usesLocalMix, localComponentRows } from '../insights/localMix.js'
import {
  fileCoverageUpsert, filePlanKpisUpsert,
  fileSalesDailyReplace, fileSalesDailyMasterActual,
  fileSalesVintageAppend, fileSalesVintagePrune,
  fileDailyReplace, fileDailyAll,
  fileLocationDailyReplace, fileLocationDailyAll,
  fileArticleDailyReplace, fileArticleDailyAll,
  fileComponentDailyReplace, fileComponentDailyAll,
  filePlanWrite,
} from './cubeStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) {
    console.error(`[file-write-behind] ${label}: ${err.message}`)
  }
}

/**
 * Filling the local copy of the forecast.
 *
 * Two passes, deliberately different sizes:
 *
 *   backfill    the whole window, one branch at a time. Ninety days of every
 *               product for one branch is a few thousand rows, which the query
 *               API returns comfortably; ninety days of every branch at once is
 *               not. Runs overnight.
 *
 *   recent      the last few days only, every branch in one query per brand.
 *               Yesterday's actuals settle, but today's are still arriving and
 *               a late voucher can move a day that has already been extracted.
 *               Runs hourly, and costs nine queries rather than a hundred.
 *
 * The split matters. Re-pulling ninety days every hour is the same burst that
 * makes the capacity answer 429 with a sixty-second Retry-After, so it would
 * have made the problem it exists to solve worse.
 */

const DAY = 86_400_000
const iso = (ms) => new Date(ms).toISOString().slice(0, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const WINDOW_DAYS = Number(process.env.CUBE_DAYS) || 90
export const RECENT_DAYS = Number(process.env.CUBE_RECENT_DAYS) || 4
const GAP_MS = Number(process.env.CUBE_GAP_MS) || 2_000

/**
 * Rows go in a few hundred at a time, not one at a time.
 *
 * A round trip per row is the difference between a backfill that takes three
 * minutes and one that takes a quarter of an hour: measured here at about two
 * thousand rows a second row-by-row against nine and a half thousand batched.
 * Each batch is one INSERT with many VALUES tuples, which the driver sends as a
 * single statement.
 *
 * The batch size is bounded by PostgreSQL's limit of 65,535 bind parameters per
 * statement — six columns a row puts the ceiling near ten thousand rows, and
 * five hundred leaves plenty of room while still amortising the round trip.
 */
const BATCH = Number(process.env.CUBE_BATCH) || 500

async function insertBatched(table, columns, conflict, rows, toValues) {
  const marks = `(${columns.map(() => '?').join(', ')})`
  const updates = columns
    .filter((c) => !conflict.includes(c))
    .map((c) => `${c} = excluded.${c}`)
    .join(', ')

  for (let i = 0; i < rows.length; i += BATCH) {
    const slice = rows.slice(i, i + BATCH)
    const args = []
    for (const row of slice) args.push(...toValues(row))
    await pg.run(
      `INSERT INTO ${table} (${columns.join(', ')})
       VALUES ${slice.map(() => marks).join(', ')}
       ON CONFLICT (${conflict.join(', ')}) DO UPDATE SET ${updates}`,
      args
    )
  }
}

/**
 * Replace everything in the slice's scope, rather than only overwriting what
 * came back.
 *
 * Upserting alone leaves orphans. When the model restates a day — a product
 * that had sales no longer does, a name changes — the old row stays and is
 * counted alongside the new one. BBT's 22 August held 1,588 rows against the
 * 1,562 the query returned, and read 42,305 units where Power BI said 39,739.
 *
 * Deleting the scope first makes each extract authoritative for the range it
 * covers, which is the only way a copy can stay equal to its source.
 */
async function clearScope(brand, { from, to, location }) {
  const sql = ['brand = ?']
  const args = [brand]
  if (from) { sql.push('date >= ?'); args.push(from) }
  if (to) { sql.push('date <= ?'); args.push(to) }
  if (location !== undefined && location !== null) { sql.push('location = ?'); args.push(String(location)) }
  await pg.run(`DELETE FROM cube_daily WHERE ${sql.join(' AND ')}`, args)
}

/**
 * One transaction per slice, so a half-written window is never visible and a
 * failure leaves the previous copy intact.
 */
async function writeRows(brand, rows, scope) {
  if (!rows.length && !scope) return
  if (scope?.from && scope?.to) {
    const fileRows = rows.map(r => ({
      brand,
      date: String(r.Date ?? '').slice(0, 10),
      location: String(r.LocationID ?? ''),
      product: String(r.ProductName_Fixed_Option ?? ''),
      actual: Number(r.Actual_Qty) || 0,
      forecast: Number(r.Forecast_Qty) || 0,
    }))
    fileWriteBehind('daily:' + brand, () => fileDailyReplace(brand, scope.from, scope.to, fileRows))
  }
  if (!pgliteWrites()) return
  await pg.tx(async () => {
    if (scope) await clearScope(brand, scope)
    await insertBatched(
      'cube_daily',
      ['brand', 'date', 'location', 'product', 'actual', 'forecast'],
      ['brand', 'date', 'location', 'product'],
      rows,
      (r) => [
        brand,
        String(r.Date ?? '').slice(0, 10),
        String(r.LocationID ?? ''),
        String(r.ProductName_Fixed_Option ?? ''),
        Number(r.Actual_Qty) || 0,
        Number(r.Forecast_Qty) || 0,
      ]
    )
  })
}

/**
 * One slice of the cube.
 *
 * Built through the same dax helpers the live pages use, so whatever scoping
 * they apply — today, the chain pin for the two models that hold two brands
 * each — is applied identically. A copy that filtered differently from the
 * live pages would disagree with them, which is the one thing it must never do.
 *
 * The hidden "SM" exclusion used to be part of that scoping and was removed on
 * 5 Nov 2026 (see powerbi/dax.js). ANY SLICE EXTRACTED BEFORE THAT DATE IS
 * STILL FILTERED, and stays that way until it is re-extracted — so a cube and a
 * live query can legitimately disagree until the copy is rebuilt.
 */
async function fetchSlice(brand, filters) {
  const query = `EVALUATE
${dax.summarize({
    groupBy: [
      'Forecast_Product_Table[Date]',
      'Forecast_Product_Table[LocationID]',
      'Forecast_Product_Table[ProductName_Fixed_Option]',
    ],
    filters: dax.filterArgs(filters),
    measures: [dax.M.actualQty, dax.M.forecastQty],
  })}`
  return executeQuery(query, brand.datasetId, { bulk: true })
}

/**
 * The same window at article grain, for the Products page.
 *
 * One query per brand, because dropping the branch column takes it from four
 * hundred thousand rows to thirty-seven thousand.
 */
async function fetchArticles(brand, window) {
  const filters = brandFilters(brand, { dateFrom: window.from, dateTo: window.to })
  const query = `EVALUATE
${dax.summarize({
    groupBy: [
      'Forecast_Product_Table[Date]',
      'Forecast_Product_Table[Clean_ItemID]',
      'Forecast_Product_Table[ProductName_Fixed_Option]',
    ],
    filters: dax.filterArgs(filters),
    measures: [dax.M.actualQty, dax.M.forecastQty],
  })}`
  return executeQuery(query, brand.datasetId, { bulk: true })
}

/*
 * The whole calendar, asked for a stretch at a time.
 *
 * Power BI does not refuse a query that returns too much — it answers 200 with
 * roughly half the rows and says nothing. A month of articles split by branch
 * and day came back reading 1,133,418 units against a true 1,228,977, and that
 * is the failure this guards against: a copy that is quietly missing half its
 * rows is worse than no copy at all, because every page reads it confidently.
 *
 * A year of articles for one brand is around a hundred and ninety thousand
 * rows, well past where truncation was seen, so these windows are cut up and
 * the pieces concatenated. The spans cover disjoint dates, so nothing can be
 * counted twice.
 */
const addDays = (isoDate, n) => {
  const d = new Date(`${isoDate}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

async function inSpans(window, days, run) {
  const out = []
  for (let start = window.from; start <= window.to; start = addDays(start, days)) {
    const end = addDays(start, days - 1)
    out.push(...(await run({ from: start, to: end > window.to ? window.to : end })))
    await sleep(GAP_MS)
  }
  return out
}

/**
 * Branch totals for the whole calendar, in one query per brand.
 *
 * No product column, so a year is a few thousand rows rather than two thirds of
 * a million. This is what the Overview's branch panel and its daily trend read.
 */
async function fetchLocationDaily(brand, window) {
  const filters = brandFilters(brand, { dateFrom: window.from, dateTo: window.to })
  return executeQuery(
    `EVALUATE
${dax.summarize({
      groupBy: ['Forecast_Product_Table[Date]', 'Forecast_Product_Table[LocationID]'],
      filters: dax.filterArgs(filters),
      measures: [dax.M.actualQty, dax.M.forecastQty],
    })}`,
    brand.datasetId,
    { bulk: true }
  )
}

/**
 * What the brand sold each day, in money.
 *
 * Read from FORECAST (2) rather than from Forecast_Product_Table, because that
 * table's Totalsale is already actual for past dates and forecast for future
 * ones — the one series the constant needs on both sides of today, rather than
 * two columns to choose between.
 *
 * Grouped by its own Date and filtered on its own Brand, so nothing depends on
 * how it is related to the rest of the model. In each brand's model only that
 * brand's rows are populated — the others are present and empty — so the filter
 * is what stops nine brands' worth of zeros being read as data.
 */
async function fetchSalesValue(brand, window) {
  const code = brand.chain ?? brand.code
  const d = (iso) => {
    const [y, m, day] = String(iso).slice(0, 10).split('-')
    return `DATE(${Number(y)},${Number(m)},${Number(day)})`
  }
  return executeQuery(
    `EVALUATE
SUMMARIZECOLUMNS('FORECAST (2)'[Date],
  FILTER(ALL('FORECAST (2)'[Brand]), 'FORECAST (2)'[Brand] = "${code}"),
  FILTER(ALL('FORECAST (2)'[Date]),
    'FORECAST (2)'[Date] >= ${d(window.from)} && 'FORECAST (2)'[Date] <= ${d(window.to)}),
  "Value", SUM('FORECAST (2)'[Totalsale]),
  "Actual", SUM('FORECAST (2)'[Actual Sales]))`,
    brand.datasetId,
    { bulk: true }
  )
}

/**
 * What the brand actually sold each day, from the model that holds all brands.
 *
 * A second read of the same measurement, and deliberately not a replacement for
 * `fetchSalesValue`. That one reads 'FORECAST (2)' out of the brand's own model,
 * where the Actual Sales calculated column is maintained per dataset and has
 * drifted in four of the seven. This one reads 'FORECAST'[Actual Sales] from the
 * Swish Runrate model, which covers every brand from one expression.
 *
 * Only the actual is taken. Totalsale stays with the per-brand read, because
 * every window and mix in the app is sized against that series and swapping its
 * source would move numbers on pages nobody asked to change.
 *
 * Grouped and filtered on FORECAST's own Date and Brand, so nothing depends on
 * how the table is related to the rest of the model — the same reasoning, and
 * the same shape, as the per-brand read above. Its own workspace, so the
 * workspace is passed rather than left to default to PBI_WORKSPACE_ID.
 */
async function fetchMasterActual(brand, window) {
  const { datasetId, workspaceId } = config.masterSales
  if (!datasetId) return []
  const code = brand.chain ?? brand.code
  const d = (iso) => {
    const [y, m, day] = String(iso).slice(0, 10).split('-')
    return `DATE(${Number(y)},${Number(m)},${Number(day)})`
  }
  return executeQuery(
    `EVALUATE
SUMMARIZECOLUMNS('FORECAST'[Date],
  FILTER(ALL('FORECAST'[Brand]), 'FORECAST'[Brand] = "${code}"),
  FILTER(ALL('FORECAST'[Date]),
    'FORECAST'[Date] >= ${d(window.from)} && 'FORECAST'[Date] <= ${d(window.to)}),
  "Actual", SUM('FORECAST'[Actual Sales]))`,
    datasetId,
    { bulk: true, workspace: workspaceId }
  )
}

/**
 * Upsert the master actual onto the days it covers, and touch nothing else.
 *
 * No DELETE over the scope, unlike `writeSalesValue`. The rows belong to the
 * per-brand read; this one contributes a single column to them, and a query
 * that fails or returns nothing must leave the previous answer standing rather
 * than blank the column. While 'FORECAST'[Actual Sales] is in an error state
 * the query raises and this never runs, which is the intended behaviour: the
 * readers COALESCE back to the per-brand column until the source is repaired.
 */
async function writeMasterActual(brand, rows) {
  if (!rows.length) return
  fileWriteBehind('salesDaily:masterActual:' + brand, () => {
    const mapped = rows.map(r => {
      const k = Object.keys(r)
      const raw = r.Actual ?? r['[Actual]']
      const actual = raw === null || raw === undefined || !Number.isFinite(Number(raw)) ? null : Number(raw)
      return { brand, date: String(r[k[0]] ?? '').slice(0, 10), actual_fc: actual }
    })
    fileSalesDailyMasterActual(brand, mapped)
  })
  if (!pgliteWrites()) return
  await insertBatched('cube_sales_daily', ['brand', 'date', 'actual_fc'], ['brand', 'date'], rows, (r) => {
    const k = Object.keys(r)
    const raw = r.Actual ?? r['[Actual]']
    const actual =
      raw === null || raw === undefined || !Number.isFinite(Number(raw)) ? null : Number(raw)
    return [brand, String(r[k[0]] ?? '').slice(0, 10), actual]
  })
}

/**
 * Record how far forward the sales copy was just filled.
 *
 * Written whenever sales are, rather than only by `noteCoverage`, because the
 * hourly top-up refreshes sales without touching coverage - and that is the
 * job whose staleness check reads this back.
 */
async function noteSalesHorizon(brand, to) {
  if (!to) return
  fileWriteBehind('coverage:salesHorizon:' + brand, () =>
    fileCoverageUpsert(brand, { sales_to: String(to).slice(0, 10) })
  )
  if (pgliteWrites()) {
    await pg.run(`UPDATE cube_coverage SET sales_to = ? WHERE brand = ?`, [String(to).slice(0, 10), brand])
  }
}

async function writeSalesValue(brand, rows, scope) {
  if (!rows.length && !scope) return

  fileWriteBehind('salesDaily:write:' + brand, () => {
    const mapped = rows.map(r => {
      const k = Object.keys(r)
      const raw = r.Actual ?? r['[Actual]']
      const actual = raw === null || raw === undefined || !Number.isFinite(Number(raw)) ? null : Number(raw)
      return { brand, date: String(r[k[0]] ?? '').slice(0, 10), value: Number(r.Value) || 0, actual }
    })
    fileSalesDailyReplace(brand, scope, mapped)
  })

  const asOf = new Date().toISOString().slice(0, 10)
  const ahead = rows.filter((r) => {
    const k = Object.keys(r)
    return String(r[k[0]] ?? '').slice(0, 10) > asOf
  })
  if (ahead.length) {
    fileWriteBehind('salesVintage:write:' + brand, () => {
      const mapped = ahead.map(r => {
        const k = Object.keys(r)
        return { brand, date: String(r[k[0]] ?? '').slice(0, 10), value: Number(r.Value) || 0 }
      })
      fileSalesVintageAppend(brand, asOf, mapped)
    })
  }

  if (!pgliteWrites()) return
  await pg.tx(async () => {
    if (scope) {
      await pg.run('DELETE FROM cube_sales_daily WHERE brand = ? AND date >= ? AND date <= ?', [
        brand,
        scope.from,
        scope.to,
      ])
    }
    await insertBatched(
      'cube_sales_daily',
      ['brand', 'date', 'value', 'actual'],
      ['brand', 'date'],
      rows,
      (r) => {
        const k = Object.keys(r)
        const raw = r.Actual ?? r['[Actual]']
        const actual = raw === null || raw === undefined || !Number.isFinite(Number(raw))
          ? null
          : Number(raw)
        return [brand, String(r[k[0]] ?? '').slice(0, 10), Number(r.Value) || 0, actual]
      }
    )

    if (ahead.length) {
      await insertBatched(
        'cube_sales_vintage',
        ['brand', 'as_of', 'date', 'value'],
        ['brand', 'as_of', 'date'],
        ahead,
        (r) => {
          const k = Object.keys(r)
          return [brand, asOf, String(r[k[0]] ?? '').slice(0, 10), Number(r.Value) || 0]
        }
      )
    }
  })
}

/**
 * Keep the vintages that can still answer something, drop the rest.
 *
 * Two months of daily vintages, so a recent question can be asked at day
 * resolution, and the last vintage of every month before that, which is the one
 * a "before this month started" question resolves to. Everything else is a
 * duplicate of a finer answer nobody asks for.
 *
 * Deliberately not driven by a row count: the useful vintages are defined by
 * the calendar, not by how many extracts happened to run.
 */
export async function pruneSalesVintages(keepDays = 62) {
  for (const brand of config.brands) {
    fileWriteBehind('salesVintage:prune:' + brand.code, () =>
      fileSalesVintagePrune(brand.code, keepDays)
    )
  }
  if (!pgliteWrites()) return
  const cut = new Date(Date.now() - keepDays * 86_400_000).toISOString().slice(0, 10)
  await pg.run(
    `DELETE FROM cube_sales_vintage
      WHERE as_of < ?
        AND as_of NOT IN (
          SELECT MAX(as_of) FROM cube_sales_vintage
           WHERE as_of < ? GROUP BY brand, LEFT(as_of, 7)
        )`,
    [cut, cut]
  )
}

/**
 * Component requirement by day, for the Ingredients page.
 *
 * Same fallback as the live path, and the same reason: BBT's model cannot
 * evaluate [Component_Forecast_Qty] at all, so this query had been failing for
 * that brand alone on every extract - which does not empty the copy, it freezes
 * it, and a frozen copy reads like a working page. See
 * `componentLevelFallbackQuery` in powerbi/dax.js.
 */
async function fetchComponents(brand, window) {
  /*
   * BBT AND YELO: BUILT LOCALLY - 2 Dec 2026, on request. Power BI's product
   * table is short for these two, so their Product Mix rows are built from the
   * tills' units and the app's forecast (forecast sales only) through the same
   * RECIPE TABLE join - see insights/localMix.js. No fallback to Power BI's
   * rows: a failure throws, and the copy keeps what it holds for the window.
   */
  if (usesLocalMix(brand.code)) return localComponentRows(brand, window)
  const filters = brandFilters(brand, { dateFrom: window.from, dateTo: window.to })
  try {
    return await fetchComponentsViaMeasure(brand, filters)
  } catch (err) {
    if (!isTypeMismatch(err)) throw err
    console.warn(
      `  [components] ${brand.code}: model measure cannot compare Product PLU with Clean_ItemID — rebuilding the join`
    )
    return executeQuery(dax.componentLevelFallbackQuery(filters, { date: true }), brand.datasetId, {
      bulk: true,
    })
  }
}

/*
 * UNROUNDED - 2 Dec 2026, on request. Was the model's [Component_Forecast_Qty]
 * measure, which sums the product forecast ROUNDED per product x branch x day.
 * Now the recipe join with the forecast unrounded (`dax.componentLevelQuery`,
 * see FORECAST_UNROUNDED in powerbi/dax.js) - the same figure otherwise. Days
 * already copied are re-extracted once by `unroundedMixIfPending` (schedule.js).
 */
async function fetchComponentsViaMeasure(brand, filters) {
  return executeQuery(dax.componentLevelQuery(filters, { date: true }), brand.datasetId, { bulk: true })
}

async function writeLocationDaily(brand, rows, scope) {
  if (!rows.length && !scope) return
  if (scope?.from && scope?.to) {
    const fileRows = rows.map(r => ({
      brand,
      date: String(r.Date ?? '').slice(0, 10),
      location: String(r.LocationID ?? ''),
      actual: Number(r.Actual_Qty) || 0,
      forecast: Number(r.Forecast_Qty) || 0,
    }))
    fileWriteBehind('location-daily:' + brand, () => fileLocationDailyReplace(brand, scope.from, scope.to, fileRows))
  }
  if (!pgliteWrites()) return
  await pg.tx(async () => {
    if (scope) {
      await pg.run('DELETE FROM cube_location_daily WHERE brand = ? AND date >= ? AND date <= ?', [
        brand,
        scope.from,
        scope.to,
      ])
    }
    await insertBatched(
      'cube_location_daily',
      ['brand', 'date', 'location', 'actual', 'forecast'],
      ['brand', 'date', 'location'],
      rows,
      (r) => [
        brand,
        String(r.Date ?? '').slice(0, 10),
        String(r.LocationID ?? ''),
        Number(r.Actual_Qty) || 0,
        Number(r.Forecast_Qty) || 0,
      ]
    )
  })
}

async function writeComponents(brand, rows, scope) {
  if (!rows.length && !scope) return
  if (scope?.from && scope?.to) {
    const fileRows = rows.map(r => ({
      brand,
      date: String(r.Date ?? '').slice(0, 10),
      recipe: String(r['Recipe Group'] ?? ''),
      item: String(r.Item ?? ''),
      bu: String(r.BU ?? ''),
      node_type: String(r['Node Type'] ?? ''),
      article: String(r['Item No.'] ?? '').trim(),
      actual: Number(r.Component_Actual_Qty) || 0,
      forecast: Number(r.Component_Forecast_Qty) || 0,
    }))
    fileWriteBehind('component-daily:' + brand, () => fileComponentDailyReplace(brand, scope.from, scope.to, fileRows))
  }
  if (!pgliteWrites()) return
  await pg.tx(async () => {
    if (scope) {
      await pg.run('DELETE FROM cube_component_daily WHERE brand = ? AND date >= ? AND date <= ?', [
        brand,
        scope.from,
        scope.to,
      ])
    }
    await insertBatched(
      'cube_component_daily',
      ['brand', 'date', 'recipe', 'item', 'bu', 'node_type', 'article', 'actual', 'forecast'],
      ['brand', 'date', 'recipe', 'item', 'bu', 'node_type'],
      rows,
      (r) => [
        brand,
        String(r.Date ?? '').slice(0, 10),
        String(r['Recipe Group'] ?? ''),
        String(r.Item ?? ''),
        String(r.BU ?? ''),
        String(r['Node Type'] ?? ''),
        String(r['Item No.'] ?? '').trim(),
        Number(r.Component_Actual_Qty) || 0,
        Number(r.Component_Forecast_Qty) || 0,
      ]
    )
  })
}

/**
 * Rebuild a brand's monthly rollups from its daily rows.
 *
 * One statement each, computed from the table it summarises, so the two can
 * never disagree about a total. Whole brand rather than the touched window: a
 * month straddling the edge of a refresh would otherwise keep half its days.
 */
async function rebuildMonthly(brand) {
  if (!pgliteWrites()) return
  await pg.run('DELETE FROM cube_article_monthly WHERE brand = ?', [brand])
  await pg.run(
    `INSERT INTO cube_article_monthly (brand, month, article, product, actual, forecast)
     SELECT brand, substr(date, 1, 7), article, product, SUM(actual), SUM(forecast)
       FROM cube_article_daily WHERE brand = ?
      GROUP BY brand, substr(date, 1, 7), article, product`,
    [brand]
  )

  await pg.run('DELETE FROM cube_component_monthly WHERE brand = ?', [brand])
  await pg.run(
    `INSERT INTO cube_component_monthly (brand, month, recipe, item, bu, node_type, article, actual, forecast)
     SELECT brand, substr(date, 1, 7), recipe, item, bu, node_type, MAX(article), SUM(actual), SUM(forecast)
       FROM cube_component_daily WHERE brand = ?
      GROUP BY brand, substr(date, 1, 7), recipe, item, bu, node_type`,
    [brand]
  )
}

async function writeArticles(brand, rows, scope) {
  if (!rows.length && !scope) return
  if (scope?.from && scope?.to) {
    const fileRows = rows.map(r => ({
      brand,
      date: String(r.Date ?? '').slice(0, 10),
      article: String(r.Clean_ItemID ?? ''),
      product: String(r.ProductName_Fixed_Option ?? ''),
      actual: Number(r.Actual_Qty) || 0,
      forecast: Number(r.Forecast_Qty) || 0,
    }))
    fileWriteBehind('article-daily:' + brand, () => fileArticleDailyReplace(brand, scope.from, scope.to, fileRows))
  }
  if (!pgliteWrites()) return
  await pg.tx(async () => {
    if (scope) {
      const sql = ['brand = ?']
      const args = [brand]
      if (scope.from) { sql.push('date >= ?'); args.push(scope.from) }
      if (scope.to) { sql.push('date <= ?'); args.push(scope.to) }
      await pg.run(`DELETE FROM cube_article_daily WHERE ${sql.join(' AND ')}`, args)
    }
    await insertBatched(
      'cube_article_daily',
      ['brand', 'date', 'article', 'product', 'actual', 'forecast'],
      ['brand', 'date', 'article', 'product'],
      rows,
      (r) => [
        brand,
        String(r.Date ?? '').slice(0, 10),
        String(r.Clean_ItemID ?? ''),
        String(r.ProductName_Fixed_Option ?? ''),
        Number(r.Actual_Qty) || 0,
        Number(r.Forecast_Qty) || 0,
      ]
    )
  })
}

const brandFilters = (brand, extra = {}) => ({
  brand: brand.code,
  ...(brand.chain ? { brands: [brand.chain] } : {}),
  ...extra,
})

/** Every branch this brand has, so the backfill can go one at a time. */
async function locationsOf(brand) {
  const rows = await executeQuery(
    dax.slicerQuery.locations(brandFilters(brand)),
    brand.datasetId
  )
  return rows.map((r) => r.LocationID).filter((v) => v !== null && v !== undefined)
}

/**
 * Record what the copy holds, measured from the copy.
 *
 * This used to record the window an extract had asked for, and widened it with
 * LEAST and GREATEST so it could only ever grow. Both were wrong in the same
 * direction: a brand whose full backfill never finished, or whose rows were
 * replaced by a four-day refresh, went on claiming months it did not have. The
 * pages believed the claim, asked for thirty days, and drew the four that
 * existed — a chart that is not wrong about any point on it and is wrong about
 * the period it says it covers, which is worse.
 *
 * So every range here is a MIN and MAX over the table that serves it. If a
 * table is empty its range is null, canAnswer refuses, and the request goes to
 * Power BI — slower, and right.
 *
 * The wide range is the overlap of the two tables the wide pages read, not
 * their union: a date the branch rollup has and the article table does not is
 * not a date this copy can answer questions about.
 */
async function noteCoverage(brand, _from, _to, detail = null, model = null, calendar = null) {
  const dayCount = (from, to) => {
    const lo = Date.parse(`${String(from ?? '').slice(0, 10)}T00:00:00Z`)
    const hi = Date.parse(`${String(to ?? '').slice(0, 10)}T00:00:00Z`)
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) return 0
    return Math.round((hi - lo) / 86_400_000) + 1
  }

  const fileSpan = (rows) => {
    let lo = null, hi = null
    for (const r of rows) {
      const d = r.date
      if (!d) continue
      if (!lo || d < lo) lo = d
      if (!hi || d > hi) hi = d
    }
    return { lo, hi, n: rows.length }
  }

  let daily, branches, articles, components, compDays

  if (!pgliteWrites()) {
    daily = fileSpan(fileDailyAll(brand.code))
    branches = fileSpan(fileLocationDailyAll(brand.code))
    articles = fileSpan(fileArticleDailyAll(brand.code))
    const compRows = fileComponentDailyAll(brand.code)
    components = fileSpan(compRows)
    compDays = new Set(compRows.map(r => r.date)).size
  } else {
    const spanOf = async (table) =>
      (await pg.get(
        `SELECT MIN(date) AS lo, MAX(date) AS hi, COUNT(*)::int AS n FROM ${table} WHERE brand = ?`,
        [brand.code]
      )) ?? { lo: null, hi: null, n: 0 }

    daily = await spanOf('cube_daily')
    branches = await spanOf('cube_location_daily')
    articles = await spanOf('cube_article_daily')
    components = await spanOf('cube_component_daily')

    compDays =
      (
        await pg.get(
          'SELECT COUNT(DISTINCT date)::int AS n FROM cube_component_daily WHERE brand = ?',
          [brand.code]
        )
      )?.n ?? 0
  }

  const compSpan = dayCount(components.lo, components.hi)

  // The overlap, and null the moment either side has nothing.
  const wideFrom =
    branches.lo && articles.lo ? (branches.lo > articles.lo ? branches.lo : articles.lo) : null
  const wideTo = branches.hi && articles.hi ? (branches.hi < articles.hi ? branches.hi : articles.hi) : null

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)
  fileWriteBehind('coverage:extract:' + brand.code, () =>
    fileCoverageUpsert(brand.code, {
      from_date: wideFrom,
      to_date: wideTo,
      rows: daily.n,
      refreshed_at: now,
      detail_from: daily.lo,
      detail_to: daily.hi,
      components: components.n,
      model_from: model?.from ?? null,
      model_to: model?.to ?? null,
      comp_from: components.lo,
      comp_to: components.hi,
      cal_today: calendar?.today ?? null,
      cal_last_actual: calendar?.lastActual ?? null,
      comp_days: compDays,
      comp_span: compSpan,
    })
  )
  if (pgliteWrites()) {
    await pg.run(
      `INSERT INTO cube_coverage
         (brand, from_date, to_date, rows, refreshed_at, detail_from, detail_to,
          components, model_from, model_to, comp_from, comp_to, cal_today, cal_last_actual,
          comp_days, comp_span)
       VALUES (?, ?, ?, ?, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (brand) DO UPDATE SET
         from_date = excluded.from_date,
         to_date = excluded.to_date,
         rows = excluded.rows,
         refreshed_at = excluded.refreshed_at,
         detail_from = excluded.detail_from,
         detail_to = excluded.detail_to,
         components = excluded.components,
         comp_from = excluded.comp_from,
         comp_to = excluded.comp_to,
         model_from = COALESCE(excluded.model_from, cube_coverage.model_from),
         model_to = COALESCE(excluded.model_to, cube_coverage.model_to),
         cal_today = COALESCE(excluded.cal_today, cube_coverage.cal_today),
         cal_last_actual = COALESCE(excluded.cal_last_actual, cube_coverage.cal_last_actual),
         comp_days = excluded.comp_days,
         comp_span = excluded.comp_span`,
      [
        brand.code,
        wideFrom,
        wideTo,
        daily.n,
        daily.lo,
        daily.hi,
        components.n,
        model?.from ?? null,
        model?.to ?? null,
        components.lo,
        components.hi,
        calendar?.today ?? null,
        calendar?.lastActual ?? null,
        compDays,
        compSpan,
      ]
    )
  }
  await loadCoverage()
}

/**
 * The window the copy should hold.
 *
 * Anchored to today, not to the end of the calendar. DateTable runs to the end
 * of the year, so taking its maximum extracted ninety days of pure forecast
 * with no actuals in it at all — every figure on the page would have been zero
 * against a forecast, and matched Power BI perfectly while doing it.
 *
 * Forward far enough to cover the "Next 30 days" preset, because the forecast
 * for those days already exists and that preset is the one a production
 * planner actually reaches for. Three days ahead left it falling back to Power
 * BI for exactly that view.
 */
const AHEAD_DAYS = Number(process.env.CUBE_AHEAD_DAYS) || 35

async function windowFor(brand) {
  const rows = await executeQuery(
    dax.slicerQuery.dateRange(brand.chain ?? brand.code),
    brand.datasetId
  )
  const r = rows[0] ?? {}
  const pick = (...names) => {
    for (const n of names) {
      const v = r[n] ?? r[`[${n}]`]
      if (v) return String(v).slice(0, 10)
    }
    return ''
  }
  const today = pick('Today')
  const max = pick('MaxDate')
  const min = pick('MinDate')
  const lastActual = pick('LastActual')
  const salesMax = pick('SalesMax')
  const anchor = today || max
  if (!anchor) return null

  /*
   * Two windows.
   *
   * `detail` is the branch-by-product window: the cross product of those two is
   * what makes the copy big, so it stays a few months either side of today.
   *
   * `wide` is the whole model calendar, and it is what the tables without a
   * branch column carry. Those are small enough to hold the lot, and holding
   * the lot is the difference between "All dates" answering from disk and it
   * fanning out fifty queries to Power BI — which is the one date range in the
   * picker that was still slow.
   */
  const detailTo = iso(Math.min(Date.parse(anchor) + AHEAD_DAYS * DAY, Date.parse(max) || Infinity))
  const detailFrom = iso(Math.max(Date.parse(anchor) - (WINDOW_DAYS - 1) * DAY, Date.parse(min) || 0))

  // `anchor` travels with the window because the hourly refresh needs to know
  // where "now" is, not just where the window ends.
  /*
   * The sales window, which reaches past the model calendar.
   *
   * Only ever WIDER than `wide`, never narrower: `Math.max` means a model whose
   * 'FORECAST (2)' stops early - or a read that returned nothing for SalesMax -
   * leaves the sales copy exactly as it was rather than truncating it, which
   * would delete days the pages already answer from.
   */
  const wideTo = max || detailTo
  const salesTo = iso(Math.max(Date.parse(wideTo), Date.parse(salesMax) || 0))

  return {
    from: detailFrom,
    to: detailTo,
    anchor,
    wide: { from: min || detailFrom, to: wideTo },
    // Totalsale runs past the calendar; see `dateRange`. Separate from `wide`
    // because only the sales table may be filled this far - the product tables
    // genuinely have nothing beyond the calendar.
    sales: { from: min || detailFrom, to: salesTo },
    // Carried so it can be written down: every page needs these four dates and
    // nothing but the extract had any reason to ask for them.
    calendar: { min, max, today, lastActual },
  }
}

/** The full window for one brand, one branch per query. */
/** Recompute one brand's coverage from the tables. Exposed so it can be tested. */
export const noteCoverageForTest = (brand) => noteCoverage(brand, null, null)

export async function backfillBrand(brand, onStep) {
  const window = await windowFor(brand)
  if (!window) return { brand: brand.code, rows: 0, skipped: 'no calendar' }
  await sleep(GAP_MS)

  const locations = await locationsOf(brand)
  await sleep(GAP_MS)

  let rows = 0
  for (const location of locations) {
    const slice = await fetchSlice(
      brand,
      brandFilters(brand, { dateFrom: window.from, dateTo: window.to, locations: [location] })
    )
    await writeRows(brand.code, slice, { from: window.from, to: window.to, location })
    rows += slice.length
    onStep?.(brand.code, location, slice.length)
    await sleep(GAP_MS)
  }

  /*
   * The wide tables: the whole calendar, one query each.
   *
   * Each is tried on its own and a failure is swallowed, because these are
   * independent answers. Losing the recipe copy should not also cost the
   * Products page its year of articles — whichever one failed falls back to
   * Power BI and the others keep working.
   */
  /*
   * The span sizes are set by how many rows each grain produces, measured
   * against this model: articles run about five hundred a day per brand, so a
   * month is roughly sixteen thousand rows; components a few hundred a day, so
   * a quarter is about fourteen thousand; branch totals sixteen a day, which is
   * six thousand for the entire year and needs no splitting at all.
   */
  await fillWide(brand, window.wide, window.sales ?? window.wide)

  await noteCoverage(brand, window.wide.from, window.wide.to, { from: window.from, to: window.to }, window.wide, window.calendar)
  return { brand: brand.code, rows, from: window.wide.from, to: window.wide.to, branches: locations.length }
}

/**
 * The three branch-free tables, filled over the whole model calendar.
 *
 * Split out of backfillBrand because these are what go thin, and repairing them
 * costs about seventeen queries a brand where the full backfill costs one per
 * branch on top. A copy whose branch rollup holds eight days when the pages ask
 * for thirty does not need every branch re-pulled — it needs these three.
 */
async function fillWide(brand, wide, sales = wide) {
  for (const [what, run] of [
    ['articles', async () =>
      writeArticles(brand.code, await inSpans(wide, 30, (w) => fetchArticles(brand, w)), wide)],
    ['branches', async () =>
      writeLocationDaily(brand.code, await fetchLocationDaily(brand, wide), wide)],
    /*
     * Sales take the wider window, everything else the calendar.
     *
     * The scope passed to `writeSalesValue` is also what it DELETEs before
     * inserting, so it has to be the window actually fetched - handing it the
     * narrow one would leave last run's 2027 rows behind and then write over
     * only part of them.
     */
    ['sales', async () => {
      await writeSalesValue(brand.code, await fetchSalesValue(brand, sales), sales)
      await noteSalesHorizon(brand.code, sales.to)
    }],
    /*
     * The master actual stays on the calendar window. It is an ACTUAL, and
     * there is nothing actual about 2027 - asking for it would spend a query
     * to write nulls over days that already hold null.
     */
    ['actual sales', async () =>
      writeMasterActual(brand.code, await fetchMasterActual(brand, wide))],
    ['components', async () => {
      await writeComponents(brand.code, await inSpans(wide, 90, (w) => fetchComponents(brand, w)), wide)
      // A locally built copy (BBT, Yelo) starts where it is complete - see trimLeadingGaps.
      if (usesLocalMix(brand.code)) await trimLeadingGaps(brand.code)
    }],
  ]) {
    try {
      await run()
      await sleep(GAP_MS)
    } catch (err) {
      console.log(`  [cube] ${brand.code} ${what} failed: ${err.message.slice(0, 80)}`)
    }
  }

  await rebuildMonthly(brand.code)
  forgetRecipeArticles()
}

/**
 * Repair one brand's wide tables without re-pulling every branch.
 *
 * The whole application turns on whether these hold the window the pages ask
 * for. cube_location_daily is what the Overview's trend and branch panel read
 * and cube_component_daily is the entire Ingredients page; when either is short,
 * canAnswer() refuses and every request for that brand goes to Power BI — which
 * is a page that takes seconds instead of the two hundred milliseconds the copy
 * answers the same question in.
 *
 * That is not hypothetical. Measured on 1 Sep 2026: the branch rollup held eight
 * days against a thirty-day window, so all nine brands were served live on every
 * page, all day.
 */
export async function backfillWide(brand) {
  const window = await windowFor(brand)
  if (!window) return { brand: brand.code, skipped: 'no calendar' }
  await sleep(GAP_MS)
  await fillWide(brand, window.wide, window.sales ?? window.wide)
  await noteCoverage(brand, window.wide.from, window.wide.to, null, window.wide, window.calendar)
  return { brand: brand.code, from: window.wide.from, to: window.wide.to }
}

/**
 * A locally built recipe copy starts where it is COMPLETE - 2 Dec 2026.
 *
 * BBT's till history is patchy before 8 Feb 2026 (9 empty days in January, 1-7
 * February), and Power BI's own copy for BBT began on 9 Feb. `canAnswerComponents`
 * rightly refuses a copy with any empty day between its first and last, and
 * that refusal sent EVERY BBT question to Power BI - so the local build was
 * written and never read. The patchy leading days are dropped, so the copy
 * begins at the first day from which every day is held; a window before it
 * goes to Power BI, as it did before.
 *
 * Only a LEADING gap, within the copy's first 60 days. A gap later than that is
 * not trimmed - deleting months to hide one empty day would be worse - and is
 * logged so it can be looked at.
 */
export async function trimLeadingGaps(brandCode) {
  if (!pgliteWrites()) return null
  const days = (await pg.all('SELECT DISTINCT date FROM cube_component_daily WHERE brand = ? ORDER BY date', [brandCode])).map(
    (r) => String(r.date).slice(0, 10)
  )
  if (days.length < 2) return null
  let start = days[0]
  let lastGap = null
  for (let i = 1; i < days.length; i++) {
    if (addDays(days[i - 1], 1) !== days[i]) {
      lastGap = days[i]
      if (Date.parse(days[i]) - Date.parse(days[0]) <= 60 * DAY) start = days[i]
    }
  }
  if (lastGap && lastGap !== start)
    console.warn(`  [local-mix] ${brandCode}: recipe copy has an empty day before ${lastGap}, too late to trim - Power BI will answer for it`)
  if (start === days[0]) return null
  await pg.run('DELETE FROM cube_component_daily WHERE brand = ? AND date < ?', [brandCode, start])
  console.log(`  [local-mix] ${brandCode}: recipe copy now starts ${start} (patchy days before it dropped)`)
  return start
}

/**
 * The recipe copy alone, over the brand's whole calendar - 2 Dec 2026, for the
 * switch of BBT and Yelo to the locally built Product Mix (insights/localMix.js).
 * A month a span, so each window's till history is a cached monthly read.
 *
 * RESUMABLE. Each span is written as soon as it is built and `onSpan` is told
 * its last day, so a restart part-way (the dev server restarts on every file
 * edit) carries on from `after` instead of starting again.
 */
export async function rebuildComponents(brand, { after = null, onSpan = null } = {}) {
  const window = await windowFor(brand)
  if (!window) return { brand: brand.code, skipped: 'no calendar' }
  let rows = 0
  for (let start = window.wide.from; start <= window.wide.to; start = addDays(start, 31)) {
    const end = addDays(start, 30) > window.wide.to ? window.wide.to : addDays(start, 30)
    if (after && end <= after) continue
    const span = { from: start, to: end }
    const built = await fetchComponents(brand, span)
    await writeComponents(brand.code, built, span)
    rows += built.length
    await onSpan?.(end)
    await sleep(GAP_MS)
  }
  await settleLocalCopy(brand, window)
  return { brand: brand.code, rows, from: window.wide.from, to: window.wide.to }
}

/** After a local build: trim the patchy start, roll up, and re-measure coverage. */
export async function settleLocalCopy(brand, window = null) {
  const w = window ?? (await windowFor(brand))
  if (!w) return null
  const start = await trimLeadingGaps(brand.code)
  await rebuildMonthly(brand.code)
  forgetRecipeArticles()
  await noteCoverage(brand, w.wide.from, w.wide.to, null, w.wide, w.calendar)
  return start
}

/** The last few days for one brand, every branch in a single query. */
export async function refreshRecent(brand) {
  const window = await windowFor(brand)
  if (!window) return { brand: brand.code, rows: 0 }

  /*
   * Anchored on today, not on the end of the window.
   *
   * This used to count back from window.to, which since the window was extended
   * to reach thirty-five days ahead meant it re-pulled late September every
   * hour — pure forecast, nothing that can change — and never went near the
   * days where actuals were actually landing. Yesterday stayed at zero all day.
   *
   * A few days back because a late voucher moves a day already extracted, and
   * one day forward because tomorrow's forecast is what the prep pages read.
   */
  const from = iso(Math.max(Date.parse(window.anchor) - (RECENT_DAYS - 1) * DAY, Date.parse(window.from)))
  const to = iso(Math.min(Date.parse(window.anchor) + DAY, Date.parse(window.to)))

  const slice = await fetchSlice(brand, brandFilters(brand, { dateFrom: from, dateTo: to }))
  await writeRows(brand.code, slice, { from, to })

  // The recent days in every table that holds them, so a page reading from the
  // copy sees the same freshness whichever one it happens to read.
  const recent = { from, to }
  for (const [what, run] of [
    ['articles', async () => writeArticles(brand.code, await fetchArticles(brand, recent), recent)],
    ['branches', async () => writeLocationDaily(brand.code, await fetchLocationDaily(brand, recent), recent)],
    ['sales', async () => writeSalesValue(brand.code, await fetchSalesValue(brand, recent), recent)],
    ['actual sales', async () =>
      writeMasterActual(brand.code, await fetchMasterActual(brand, recent))],
    ['components', async () => writeComponents(brand.code, await fetchComponents(brand, recent), recent)],
  ]) {
    try {
      await run()
    } catch {
      /* that one page stays live for this brand until the next run */
    }
  }

  await rebuildMonthly(brand.code)

  // No detail window passed: a refresh does not change how far back the
  // branch-by-product table reaches, only how fresh its recent end is.
  // The calendar travels with every refresh: `today` moves on its own, and a
  // page reading a stale one would open on the wrong window.
  await noteCoverage(brand, from, to, null, null, window.calendar)
  return { brand: brand.code, rows: slice.length, from, to }
}

/**
 * Give the copy its space back.
 *
 * Every hourly refresh deletes the last few days and writes them again, and
 * PostgreSQL marks the old rows dead rather than removing them. Nothing ever
 * collected them: measured on 1 Sep 2026 the directory held 3.5 GB for under
 * 400 MB of live rows — cube_component_daily alone was 107 MB of a table that
 * fits in seven, fifteen times its own size in tuples no query can return but
 * every scan still walks past.
 *
 * Plain VACUUM after each extract keeps the file from growing again; it takes
 * no exclusive lock, so a page load during it still answers. VACUUM FULL
 * actually returns the space to the disk but locks each table while it rewrites
 * it — thirty-three seconds for cube_daily — so it is kept for the overnight
 * run, when nobody is reading.
 */
const CUBE_TABLES = [
  'cube_daily',
  'cube_product_daily',
  'cube_location_daily',
  'cube_article_daily',
  'cube_component_daily',
  'cube_article_monthly',
  'cube_component_monthly',
  'cube_outbound_daily',
  'cube_outbound_monthly',
  'cube_article',
  'cube_constant',
  'cube_coverage',
]

export async function vacuum({ full = false } = {}) {
  if (!pgliteWrites()) return { full, seconds: 0, skipped: 'pglite writes off' }
  const started = Date.now()
  for (const table of CUBE_TABLES) {
    try {
      await pg.exec(full ? `VACUUM FULL ANALYZE ${table}` : `VACUUM ANALYZE ${table}`)
    } catch (err) {
      // Reclaiming space is an optimisation; a table that refuses is not worth
      // failing an extract over.
      console.log(`  [cube] vacuum ${table} skipped: ${err.message.slice(0, 60)}`)
    }
  }
  return { full, seconds: Math.round((Date.now() - started) / 1000) }
}

/**
 * Tomorrow's plan for one brand, copied whole.
 *
 * Unfiltered on purpose: the page's branch, product and prep-status slicers are
 * a WHERE clause over this once it is local, and fetching one variant per
 * combination would be the burst this exists to avoid. Two queries a brand.
 */
export async function refreshPlan(brand) {
  const bare = brandFilters(brand, {})

  const [rows, kpis] = await Promise.all([
    executeQuery(dax.productionPlanQuery(bare), brand.datasetId, { bulk: true }),
    executeQuery(dax.productionPlanKpiQuery(bare), brand.datasetId),
  ])

  const k = kpis[0] ?? {}
  const planDate = k.Plan_Date ? String(k.Plan_Date).slice(0, 10) : null

  fileWriteBehind('plan:' + brand.code, () => {
    const fileRows = rows.map(r => ({
      brand: brand.code,
      plan_date: planDate,
      article: String(r.Clean_ItemID ?? ''),
      location: String(r.LocationID ?? ''),
      product: String(r.ProductName_Fixed_Option ?? ''),
      tomorrow_qty: Number(r.Tomorrow_Forecast_Qty) || 0,
      last_avg: r.Last_Avg_Actual === null || r.Last_Avg_Actual === undefined ? null : Number(r.Last_Avg_Actual),
      demand_change: r.Demand_Change_Pct === null || r.Demand_Change_Pct === undefined ? null : Number(r.Demand_Change_Pct),
      prep_status: String(r.Prep_Status ?? ''),
    }))
    filePlanWrite(brand.code, fileRows)
  })

  if (!pgliteWrites()) {
    // Skip PGlite plan write, go straight to KPIs
  } else {
  await pg.run('DELETE FROM cube_plan WHERE brand = ?', [brand.code])
  await insertBatched(
    'cube_plan',
    ['brand', 'plan_date', 'article', 'location', 'product', 'tomorrow_qty', 'last_avg', 'demand_change', 'prep_status'],
    ['brand', 'article', 'location', 'product'],
    rows,
    (r) => [
      brand.code,
      planDate,
      String(r.Clean_ItemID ?? ''),
      String(r.LocationID ?? ''),
      String(r.ProductName_Fixed_Option ?? ''),
      Number(r.Tomorrow_Forecast_Qty) || 0,
      r.Last_Avg_Actual === null || r.Last_Avg_Actual === undefined ? null : Number(r.Last_Avg_Actual),
      r.Demand_Change_Pct === null || r.Demand_Change_Pct === undefined ? null : Number(r.Demand_Change_Pct),
      String(r.Prep_Status ?? ''),
    ]
  )
  }

  const kpiNow = new Date().toISOString().replace('T', ' ').slice(0, 19)
  fileWriteBehind('planKpis:' + brand.code, () =>
    filePlanKpisUpsert(brand.code, {
      plan_date: planDate,
      today_date: k.Today_Date ? String(k.Today_Date).slice(0, 10) : null,
      tomorrow_qty: Number(k.Tomorrow_Forecast_Qty) || 0,
      to_prepare: Number(k.Products_To_Prepare) || 0,
      high_demand: Number(k.High_Demand_Products) || 0,
      low_demand: Number(k.Low_Demand_Products) || 0,
      today_qty: Number(k.Today_Forecast_Qty) || 0,
      refreshed_at: kpiNow,
    })
  )
  if (pgliteWrites()) {
    await pg.run(
      `INSERT INTO cube_plan_kpis
         (brand, plan_date, today_date, tomorrow_qty, to_prepare, high_demand, low_demand, today_qty, refreshed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, to_char(now(), 'YYYY-MM-DD HH24:MI:SS'))
       ON CONFLICT (brand) DO UPDATE SET
         plan_date = excluded.plan_date,
         today_date = excluded.today_date,
         tomorrow_qty = excluded.tomorrow_qty,
         to_prepare = excluded.to_prepare,
         high_demand = excluded.high_demand,
         low_demand = excluded.low_demand,
         today_qty = excluded.today_qty,
         refreshed_at = excluded.refreshed_at`,
      [
        brand.code,
        planDate,
        k.Today_Date ? String(k.Today_Date).slice(0, 10) : null,
        Number(k.Tomorrow_Forecast_Qty) || 0,
        Number(k.Products_To_Prepare) || 0,
        Number(k.High_Demand_Products) || 0,
        Number(k.Low_Demand_Products) || 0,
        Number(k.Today_Forecast_Qty) || 0,
      ]
    )
  }

  return { brand: brand.code, rows: rows.length, planDate }
}

/** Every brand's plan, one at a time so nine of them are not a burst. */
export async function refreshAllPlans() {
  const out = []
  for (const brand of config.brands) {
    try {
      out.push(await refreshPlan(brand))
    } catch (err) {
      out.push({ brand: brand.code, rows: 0, error: err.message.slice(0, 80) })
    }
    await sleep(GAP_MS)
  }
  return out
}

export async function backfillAll(onStep) {
  const out = []
  for (const brand of config.brands) {
    try {
      out.push(await backfillBrand(brand, onStep))
    } catch (err) {
      out.push({ brand: brand.code, error: err.message })
    }
  }
  out.push(...(await refreshAllSalesOnly()))
  return out
}

/**
 * Refill the sales table alone, for every brand.
 *
 * Written for the move from item counts to sales value on 9 Sep 2026: the two
 * value columns arrive empty, and the constant divides by them, so until they
 * are filled every warehouse forecast is blank. A full backfill would do it and
 * walks every brand branch by branch for several minutes; this is the one query
 * per brand that actually matters, and the same call `fillWide` makes.
 *
 * Safe to run at any time — it replaces each brand's own rows over the window it
 * pulled, exactly as the scheduled refresh does.
 */
export async function refreshSalesValues(onBrand = null) {
  const out = []
  for (const brand of config.brands) {
    try {
      const window = await windowFor(brand)
      if (!window) {
        out.push({ brand: brand.code, skipped: 'no calendar' })
        continue
      }
      /*
       * The SALES window, not the calendar one.
       *
       * This is the path the hourly top-up takes, so it is the one that has to
       * reach past the Power BI calendar - filling only `wide` here would have
       * left the widening in `fillWide` to the nightly backfill alone and the
       * copy would still have stopped on 31 Dec 2026 all day.
       */
      const salesWindow = window.sales ?? window.wide
      const rows = await fetchSalesValue(brand, salesWindow)
      await writeSalesValue(brand.code, rows, salesWindow)
      await noteSalesHorizon(brand.code, salesWindow.to)
      const total = rows.reduce((n, r) => n + (Number(r.Value) || 0), 0)
      out.push({
        brand: brand.code,
        rows: rows.length,
        total,
        from: salesWindow.from,
        to: salesWindow.to,
      })
      onBrand?.({ brand: brand.code, rows: rows.length, from: salesWindow.from, to: salesWindow.to })
    } catch (err) {
      out.push({ brand: brand.code, error: err.message.slice(0, 120) })
      onBrand?.({ brand: brand.code, error: err.message.slice(0, 120) })
    }
    await sleep(GAP_MS)
  }
  // The rate is an average over these very numbers, held for the process's life.
  forgetConstants()
  return out
}

/**
 * Fill `actual_fc` over every brand's whole calendar, from Swish Runrate.
 *
 * The per-pass step beside the other writes only covers that pass's window —
 * ninety days for the wide pass, four for the recent one. The warehouse
 * constant trains on the six whole months before its anchor, and the Sales
 * Plan's validity test reads a whole base year, so neither is served by a
 * ninety-day fill. This covers the same span `refreshSalesValues` does, which
 * is the brand's own model calendar, and is what makes the new source actually
 * reach the three consumers rather than sit behind a COALESCE fallback.
 *
 * Mirrors `refreshSalesValues` deliberately, including forgetting the constants
 * at the end — they are an average over exactly these numbers and are held for
 * the process's life, so a fill without it changes the database and not the page.
 */
export async function refreshMasterActual(onBrand = null) {
  const out = []
  for (const brand of config.brands) {
    try {
      const window = await windowFor(brand)
      if (!window) {
        out.push({ brand: brand.code, skipped: 'no calendar' })
        continue
      }
      const rows = await fetchMasterActual(brand, window.wide)
      await writeMasterActual(brand.code, rows)
      const total = rows.reduce((n, r) => n + (Number(r.Actual ?? r['[Actual]']) || 0), 0)
      out.push({ brand: brand.code, rows: rows.length, total, from: window.wide.from, to: window.wide.to })
      onBrand?.({ brand: brand.code, rows: rows.length, total, from: window.wide.from, to: window.wide.to })
    } catch (err) {
      out.push({ brand: brand.code, error: err.message.slice(0, 120) })
      onBrand?.({ brand: brand.code, error: err.message.slice(0, 120) })
    }
    await sleep(GAP_MS)
  }
  forgetConstants()
  return out
}

export async function refreshAllRecent() {
  const out = []
  for (const brand of config.brands) {
    try {
      out.push(await refreshRecent(brand))
    } catch (err) {
      out.push({ brand: brand.code, error: err.message })
    }
    await sleep(GAP_MS)
  }
  /*
   * Then the brands that have sales and nothing else.
   *
   * Last, and with their own error handling inside, because they are an
   * addition to the all-brands total rather than a page anybody opens. A
   * badly-shaped sales model must not stop the nine real brands refreshing.
   */
  out.push(...(await refreshAllSalesOnly()))
  return out
}

/**
 * Rebuild the branch-free rollup from the rows we already hold.
 *
 * Local only — no queries against Power BI — so it is cheap enough to redo in
 * full rather than track which brands changed.
 */
export async function rebuildRollup() {
  if (!pgliteWrites()) return
  await pg.tx(async () => {
    await pg.run('DELETE FROM cube_product_daily')
    await pg.run(`INSERT INTO cube_product_daily (brand, date, product, actual, forecast)
                  SELECT brand, date, product, SUM(actual), SUM(forecast)
                    FROM cube_daily GROUP BY brand, date, product`)
  })
}

export async function coverage() {
  if (!pgliteWrites()) {
    const { fileCoverageAll } = await import('./cubeStore.js')
    return fileCoverageAll()
  }
  return pg.all('SELECT * FROM cube_coverage ORDER BY brand')
}
