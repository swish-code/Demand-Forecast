import { Router } from 'express'
import { data } from '../data/sources.js'
import { DATA_DIR } from '../db/driver.js'
import { pg } from '../db/accounts.js'
import { buildContext, explain, trustNote } from '../insights/context.js'
import {
  deriveKpis,
  mergeDateRange,
  mergeKpis,
  mergeOptions,
  mergeRows,
  mergeTrend,
} from '../data/merge.js'
import { cached, clearCache, ttlForWindow } from '../cache.js'
import { tag } from '../perf.js'
import { remembered, clearResponses } from '../responseCache.js'
import { refreshRecentAll, cubeState } from '../cube/schedule.js'
import { config, missingSettings, missingWarehouse, missingMcOracle } from '../config.js'
import { allowedPages, seesStockDetail, seesRecipeDetail } from '../departments.js'
import * as cube from '../cube/query.js'
import {
  consumptionByArticle,
  outboundFromWarehouse,
  OTHER_BUCKET,
  warehouseSourcedArticles,
} from '../powerbi/warehouse.js'
import { fmOnlyArticles, recipeMasterArticles, recipeOwnership, ownersFrom, FM } from '../powerbi/fmArticles.js'
import { channelsForWindow } from '../powerbi/orderingChannel.js'
/*
 * Named for Oracle, because `consumptionByArticle` is already imported above.
 *
 * That one is the CENTRAL WAREHOUSE's issuing, out of the warehouse model.
 * This is the OUTLETS' own consumption, out of Oracle via the FM Sales model.
 * Two different measurements that deserve the same English word, which is
 * exactly how they collided.
 */
import {
  canonArticle,
  oracleConsumptionByArticle,
  oracleConsumptionTrend,
  UNMAPPED_BRAND,
  varianceFlag,
  CATERING_BRANCHES,
  mcTheoreticalClass,
  mcScore,
  mcStatus,
  variancePct,
  monthStartOf,
} from '../powerbi/consumption.js'
import {
  formatChannels,
  formatPaths,
  pathsForBrand,
  transferStatus,
  matchesChannelFilter,
  effectiveChannels,
} from '../insights/orderingChannel.js'
import { executeQuery } from '../powerbi/client.js'
import { nonRecipeRows } from '../insights/nonRecipe.js'
/*
 * Applied in BOTH component pipelines, immediately outside `withFmArticles`.
 *
 * The order is the correctness argument: that function writes `CHAINID: FM`
 * onto FM's own articles after the merge, so narrowing before it ran would let
 * every one of them through as a blank. See brandScope.js for the three row
 * sources and which of them the brand fan-out does not reach.
 */
import { narrowToBrands } from '../insights/brandScope.js'
/*
 * Level 1 PM theoretical, for the Variance Analysis page alone - 15 Nov 2026.
 * See `insights/recipeLevel.js` for why it cannot come from the local copy.
 */
import { level1ByArticle, level1ByArticleMonth, level1ForecastByArticle } from '../insights/recipeLevel.js'
import { pmByArticle, toFoodics } from '../insights/powerbiMethod.js'
import { rawL1ForecastByArticle } from '../insights/rawL1Forecast.js'
import { pmForecastByArticle } from '../insights/pmForecast.js'
import { negativeConsumptionFlags, stampNegativeForecast, stampNegativeConsumption } from '../insights/negativeConsumption.js'
import { withNonRecipeRawForecast, withPerBrandNonRecipeForecast, nonRecipeRowsFromMcConsumption } from '../insights/nonRecipeRawForecast.js'
import { monthPieces, monthOf } from '../insights/brandFinalForecast.js'
import { mcDecisionInputs, nrBranchWeigher, kitchenIngredients } from '../insights/finalForecastData.js'
import {
  stampBrandFinal,
  stampMonthlyFinal,
  combineMonthlyEntries,
  reconcileFinalTop,
  allocateBranchFinal,
  nativePmOf,
  entriesFromRows,
  entriesForBrand,
  stampNonBrandFinal,
  nonBrandBranchFinal,
} from '../insights/finalForecastStamp.js'
import { withIngredientDemand } from '../insights/ingredientDemand.js'
import { storeProducts, storeArticles } from '../insights/storeWorkspace.js'
import { snowflakeSalesDaily } from '../snowflake/foodicsSales.js'

/**
 * How far back the incidence window needs sales history: 28 days for the
 * rolling rate plus 14 for the two weekday look-backs, rounded up.
 */
export const forecastHistoryFrom = (filters) => {
  const asked = String(filters?.dateFrom ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asked)) return asked
  // A window in the future still forecasts from the latest history (2 Dec
  // 2026: the forecast is sized from forecast sales for every day, and a
  // future day takes its mix from the most recent complete weeks).
  const today = new Date().toISOString().slice(0, 10)
  const from = asked < today ? asked : today
  const d = new Date(from + 'T00:00:00Z')
  d.setUTCDate(d.getUTCDate() - 45)
  return d.toISOString().slice(0, 10)
}
import { placerFor, countsTowardPm } from '../insights/paScope.js'
import { branchMonthlyVariance } from '../insights/branchVariance.js'
import { theoreticalDrivers } from '../insights/theoreticalDrivers.js'
import { mcPotentialCos } from '../mc/potentialCos.js'
import { mcConsumptionByArticle, mcConsumptionTrend } from '../mc/consumptionLive.js'
import { withMethodForecast, withMethodForecastByLocation } from '../insights/productForecast.js'
import { yearForecastStatus } from '../insights/yearForecast.js'
/*
 * The year gate, applied here as well as in the data layer - 3 Dec 2026. See
 * insights/futureYear.js: the copy of data/index.js on the production server
 * is preserved by the installer and never carried the gate, so a future year
 * was answered from Power BI with an empty table and no error. Routes do reach
 * that server, so the decision is made here too.
 */
import {
  needsYearForecast,
  futureYearProductRows,
  futureYearComponentRows,
  futureYearTrendRows,
  futureYearLocationRows,
  futureYearTopProducts,
  kpisFromRows,
} from '../insights/futureYear.js'
import { yearStoreConfigured, yearStoreMissing } from '../insights/yearForecastStore.js'
import { salesFromSnowflake } from '../snowflake/foodicsSales.js'
import { newStoreForecast, newStoreProducts } from '../insights/newStore.js'
import { siteOnlyRows } from '../insights/siteArticles.js'
import { hasNonRecipeCache } from '../insights/yearComponentCache.js'
import { coveredByStock } from '../insights/stockCover.js'
import { forecastFromConstants, constantsFor, pastMonths } from '../insights/whConstant.js'
import { pageStarted, pageFinished } from '../cube/pageActivity.js'
import {
  productionSourceByArticle,
  UNCLASSIFIED,
  SOURCE,
  SITE_COST_CENTRES,
  isPrepRow,
  prepSurvives,
} from '../insights/productionSource.js'
import {
  DEPARTMENT,
  DEPARTMENTS,
  DIRECTION,
  DIRECTIONS,
  counterpartiesFor,
  departmentsForRow,
  grnByArticle,
  legFor,
  pathsForDepartment,
  purchasesByArticle,
  receiptsByArticle,
  rowBelongs,
  supplySourceForSite,
  transferTypeFor,
  transfersByArticle,
} from '../insights/responsibility.js'
import {
  NEW_ARTICLE_LABEL,
  RETURNING_ARTICLE_LABEL,
  articleStatusForWindow,
} from '../insights/newArticles.js'
import { siteOutboundByArticle, siteOutboundTotalByArticle } from '../powerbi/siteOutbound.js'
import { siteForecastFor, siteForecastAllDestinations } from '../insights/siteForecast.js'
import { warehouseDiagnostics } from '../insights/whDiagnostics.js'
import {
  classifyArticles,
  classifySiteArticles,
  classifyOne,
  clampAsAt,
  statusOf,
} from '../insights/whClassify.js'
import { sohTrend } from '../insights/sohTrend.js'
import { storeStock, stockColumnsFor, warehouseStockNow } from '../insights/storeStock.js'
import { openPoByArticle } from '../insights/openPo.js'
import { categoryByArticle, categoryOptions, PREPARED } from '../insights/articleCategory.js'
import { packByArticle, canRound, roundToPack } from '../insights/stdPkg.js'
import {
  safetyStockByArticle,
  safetyStockQty,
  warehouseByArticle,
  articleKey,
} from '../insights/replanPlanning.js'
import { salesRunRate } from '../insights/salesRunRate.js'
import {
  allowedBrands,
  applyLocationScope,
  locationsForBrand,
  loadScope,
  requireAuth,
  requireRole,
  resolveScopedBrand,
  resolveScopedBrands,
} from '../auth/middleware.js'

export const api = Router()

/** Wrap a handler so thrown errors reach the Express error middleware. */
const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next)

/** A read-only route whose answers are kept and served again - see responseCache.js. */
const handleKept = (route, fn) => handle(remembered(route, fn))


// Health is deliberately public so a monitor can reach it without credentials;
// everything below it requires a session.


/*
 * Every multi-select the client can send.
 *
 * `parseFilters` builds its filter object from this list and nothing else, so a
 * slicer missing from it is dropped in silence - the request arrives, the key
 * is ignored, and the page renders unfiltered as though the filter did nothing.
 * That is how the category slicer behaved on the day it was added: the column
 * was stamped on every row, the dropdown read "Food", and every category was
 * still on screen.
 */
/**
 * Do these filters still admit RAW rows?
 *
 * Two places synthesise rows for articles no recipe names - the warehouse
 * catch-all and `nonRecipeRows` - and both stamp them `Node Type: 'RAW'`,
 * because that is what they are. Neither asked whether the page had been
 * narrowed to a production type, so picking PREP or PA still got a table of
 * RAW rows appended underneath. Reported 27 Sep 2026.
 *
 * Phrased as "does the filter admit RAW" rather than "is any filter set", so
 * choosing RAW still shows them - they are RAW, and hiding them there would
 * trade one wrong answer for another.
 */
function allowsRaw(filters) {
  const wanted = filters?.nodeTypes
  if (!wanted?.length) return true
  return wanted.some((t) => String(t).trim().toUpperCase() === 'RAW')
}

/*
 * `prodSources` is the production-source pages' own filter. Post-hoc like
 * `categories` and `statuses`: it is stamped on the assembled rows rather than
 * being a column any query can narrow on, so the copy must not treat it as a
 * reason to go live - see COMPONENT_FILTERS in cube/query.js.
 */
/*
 * `channels` is the Transaction Type slicer. Post-hoc like `supply`: it is
 * stamped on the assembled rows from the warehouse model, not a column any
 * brand query can narrow on.
 *
 * `transferStatus` is the Transfer Status slicer, and the same in every
 * respect - stamped by `withOrderingChannel` off the same read.
 */
/*
 * `varianceFlags` is the Consumption page's own slicer, and post-hoc for the
 * same reason as `channels` - `withOracleConsumption` stamps it on the
 * assembled rows from the FM Sales model, so no brand query can narrow on it.
 */
/*
 * `responsibility` is the departmental pin the four supply-chain pages carry -
 * Stock Article, Production, Swish Bakery and Others. Post-hoc like the two
 * above: `withResponsibility` works it out from the warehouse supply set, the
 * production-source map and the purchase destinations, none of which a brand
 * query can narrow on.
 */
const LIST_KEYS = ['brands', 'locations', 'products', 'articles', 'items', 'recipeGroups', 'nodeTypes', 'categories', 'supply', 'recipeKinds', 'statuses', 'prodSources', 'responsibility', 'transferTypes', 'newArticle', 'channels', 'transferStatus', 'varianceFlags']

/**
 * Our theoretical consumption against Oracle's, per article per brand.
 *
 * TWO RECIPE ENGINES, ONE QUESTION
 *
 * The app explodes `'RECIPE TABLE'[QTY BU]` over the products that actually
 * sold; Oracle explodes its own recipe over the same sales and books the answer
 * as `Potential COS QTY`. Both are THEORETICAL, which makes them the only pair
 * on this page that can honestly be differenced - that difference is a recipe
 * disagreement and nothing else.
 *
 * `CONSUMPTION` is carried beside them and is NOT the same kind of figure: it
 * is reconciled from stock (Opening + Transfers + Purchase - Closing + Usage)
 * so it includes waste, over-portioning and shrinkage. Differencing ours
 * against it folds a recipe fault and an operational loss into one number. The
 * two variances are therefore kept apart:
 *
 *   Consumption_Variance    ours - Oracle's theoretical   recipe
 *   Operational_Variance    Oracle's actual - theoretical  waste
 *
 * and the figure originally asked for is the first minus the second, so nothing
 * is lost by decomposing it.
 *
 * STAMPED ONCE PER ARTICLE, LIKE THE WAREHOUSE FIGURES
 *
 * An article is spread over one row per recipe group, and Oracle's figures
 * belong to the article rather than to any one of those rows. Repeating them on
 * each would make every total count them once per recipe - the same trap
 * `withOpenPo` and `withSiteOutbound` already avoid - so they land on the FIRST
 * row carrying that article and brand and are null on the rest.
 *
 * Our side is summed over those same rows before the comparison, for the same
 * reason: scoring one recipe line's quantity against the whole article's
 * consumption is exactly the mistake that made Actual ACC% print 387.7%.
 */
/*
 * NAMED FOR ORACLE, because `withConsumption` was already taken.
 *
 * That one is about `Consumed_Qty` - what the CENTRAL WAREHOUSE issued, out of
 * the warehouse model. This is the OUTLETS' own consumption, out of Oracle via
 * the FM Sales model, and the two are different measurements of different
 * things. Function declarations hoist, so a second `withConsumption` did not
 * fail at startup: it silently replaced the first, and every call in this file
 * reached whichever one was declared last.
 */
async function withOracleConsumption(
  rows,
  filters,
  brands,
  { brandSplit = false, fullTable = false, includeUnmapped = false, branchGrain = false, fullBreakdown = false } = {}
) {
  /*
   * The brands come from the request's own parts, not from `filters`.
   *
   * `window` is the FIRST brand's scoped filters - it is what every other
   * decorator on this route reads for its dates - so taking the brand list off
   * it would narrow a nine-brand page to whichever brand happened to be first.
   */
  /*
   * THE TWO MC READS RUN CONCURRENTLY - 11 Nov 2026.
   *
   * They were awaited one after the other, and they do not depend on each
   * other: the window read answers the table, the trend read answers the
   * charts, and neither takes anything from the other. Measured against the
   * live model for October 2026 over all nine brands:
   *
   *   oracleConsumptionByArticle   15.1 s
   *   oracleConsumptionTrend        6.8 s
   *   sequential                   21.9 s   ->   concurrent  ~15.1 s
   *
   * Nothing about the RESULTS changes - same queries, same arguments, same
   * cache keys, same figures - only when they are issued. Both still swallow
   * their own failure and return null, so one going down still costs only its
   * own half of the page.
   *
   * The one behavioural difference: the trend read is now issued even when the
   * window read fails, where before the early return skipped it. That costs a
   * cached call on a path that is already broken, and it buys the saving on
   * every path that is not.
   */
  /*
   * THE VARIANCE ANALYSIS PAGE READS MC DIRECTLY - 25 Nov 2026, on request:
   * "In the MC Reconciliation tab as well, query the data directly from MC
   * instead of using Power BI." `fullTable` is that page; Stock Article and
   * Procurement keep the Power BI reads. Same arguments, same return shapes
   * (see mc/consumptionLive.js, which reproduced Power BI's August-October
   * figures to the unit, all nine brands, both columns). No fallback to Power
   * BI: when MC cannot be read the page's MC figures are missing and the log
   * says why. (The other pages read MC as well from 1 Dec 2026 - see below.)
   */
  /*
   * PRODUCTION AND STOCK ARTICLE READ MC TOO - 1 Dec 2026, on request: "make
   * production page read consumption directly from MC". The same MC reads, so
   * every page shows the same consumption and a month MC has counted appears
   * without waiting for the Power BI table to be refreshed. Unlike Variance
   * Analysis these pages fall back to the Power BI table when MC cannot be read
   * (not configured here, or down): a figure from the older copy beats a blank
   * column on a page people order from.
   */
  const mcFirst = (mc, pbi, label) => async (args) => {
    if (fullTable) return mc(args)
    const mcPromise = mc(args)
    const fast = new Promise((_, reject) => setTimeout(() => reject(new Error('MC slow')), 3_000))
    const v = await Promise.race([mcPromise, fast]).catch((err) => {
      if (err.message !== 'MC slow') return null
      console.warn(`  [${label}] MC slow, trying Power BI`)
      return 'FALLBACK'
    })
    if (v !== 'FALLBACK') return v ?? pbi(args)
    const pbiFast = new Promise((_, reject) => setTimeout(() => reject(new Error('PBI slow')), 3_000))
    const pv = await Promise.race([pbi(args), pbiFast]).catch((err) => {
      console.warn(`  [${label}] Power BI also unavailable: ${String(err.message).slice(0, 90)}`)
      return null
    })
    if (pv) return pv
    const mcLong = new Promise((_, reject) => setTimeout(() => reject(new Error('MC timeout')), 30_000))
    return Promise.race([mcPromise, mcLong]).catch((err) => {
      console.warn(`  [${label}] both sources failed: ${String(err.message).slice(0, 90)}`)
      return null
    })
  }
  const byArticleRead = mcFirst(mcConsumptionByArticle, oracleConsumptionByArticle, 'consumption')
  const trendRead = mcFirst(mcConsumptionTrend, oracleConsumptionTrend, 'consumption-trend')
  const [held, trend, live] = await Promise.all([
    byArticleRead({
      from: filters?.dateFrom ?? null,
      to: filters?.dateTo ?? null,
      brands: brands ?? null,
      includeUnmapped,
      /*
       * Catering's THEORETICAL is ignored on this page - 15 Nov 2026, on
       * request. Its CONSUMPTION is still counted, which is what was asked.
       *
       * `fullTable` keeps it here: Stock Article and Procurement share this
       * route and must keep every branch on both sides.
       */
      noTheoreticalFrom: fullTable ? CATERING_BRANCHES : [],
      // Stock Article: every PA carried down to its ingredients (mc/paBreakdown.js).
      fullBreakdown,
    }).catch((err) => {
      console.warn(`  [consumption] unavailable: ${String(err.message).slice(0, 90)}`)
      return null
    }),
    /*
     * The month-by-month figures behind the charts.
     *
     * It covers every month the table holds, not the selected range, so it has
     * its own cache key and one fetch serves whatever dates the reader moves
     * to. Same `includeUnmapped` scope as the window read, or an unmapped row
     * would have figures in the table and no trend beside it.
     */
    trendRead({
      brands: brands ?? null,
      includeUnmapped,
      // The same exclusion as the window read above, or the monthly table and
      // the cards would disagree about the same articles.
      noTheoreticalFrom: fullTable ? CATERING_BRANCHES : [],
    }).catch((err) => {
      console.warn(`  [consumption-trend] unavailable: ${String(err.message).slice(0, 90)}`)
      return null
    }),
    /*
     * MC THEORETICAL FOR THE PM TAB, READ LIVE FROM MC - 25 Nov 2026, on
     * request: "MC must be the direct source of theoretical quantities. Do not
     * rely on the existing Power Query/Power BI table."
     *
     * The same definition the Power Query used (INVPOSWES.INP_SALES over closed
     * monthly counts), read from MC itself - see `mc/potentialCos.js`. It feeds
     * `MC_Live_Theoretical` and the MC side of `Engine_Trend`, which are what
     * the PM Historical Reconciliation tab reads. `Sys_Potential_COS` - the MC
     * Reconciliation tab's figure - is untouched.
     *
     * NO FALLBACK TO POWER BI. When MC cannot be read the PM tab's MC column is
     * blank and the page says why, rather than quietly showing the figure it
     * was asked to stop using.
     */
    fullTable
      ? mcPotentialCos().then(
          (v) => v ?? { error: `not connected - missing ${missingMcOracle().join(', ')}` },
          (err) => {
            console.warn(`  [mc-potential-cos] unavailable: ${String(err.message).slice(0, 120)}`)
            return { error: String(err.message).slice(0, 200) }
          }
        )
      : null,
  ])
  if (!held) return rows

  /*
   * The live MC side, shaped for the rows below.
   *
   * `liveOk` is false when MC could not be read; every MC figure on the PM tab
   * is then null. A month MC has not closed its count for is null too - not
   * zero - because MC has not yet produced a theoretical for it.
   */
  const liveOk = Boolean(live && !live.error && live.series)
  const liveMonthSet = new Set(liveOk ? live.months : [])
  const wantedBrands = new Set((brands ?? []).map((b) => String(b).trim().toUpperCase()))
  const windowMonths = (() => {
    const from = filters?.dateFrom ? monthStartOf(filters.dateFrom) : null
    const to = filters?.dateTo ? monthStartOf(filters.dateTo) : null
    if (!from || !to) return []
    const out = []
    for (let m = from; m <= to; ) {
      out.push(m)
      const [y, mo] = m.split('-').map(Number)
      m = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10)
    }
    return out
  })()
  const windowClosed = windowMonths.filter((m) => liveMonthSet.has(m))
  /** article -> month -> qty over the brands asked for, for brand-less rows. */
  const liveByArticle = new Map()
  if (liveOk) {
    for (const [k, inner] of live.series) {
      const cut = k.lastIndexOf('|')
      if (wantedBrands.size && !wantedBrands.has(k.slice(cut + 1))) continue
      const article = k.slice(0, cut)
      const acc = liveByArticle.get(article) ?? new Map()
      for (const [m, q] of inner) acc.set(m, (acc.get(m) ?? 0) + q)
      liveByArticle.set(article, acc)
    }
  }
  const liveSeries = (k) => (k.includes('|') ? live.series.get(k) : liveByArticle.get(k))
  /** MC's theoretical for the window on screen; null where MC has none to give. */
  const liveWindow = (k) => {
    if (!liveOk || !k || !windowClosed.length) return null
    const inner = liveSeries(k)
    let sum = 0
    for (const m of windowClosed) sum += inner?.get(m) ?? 0
    return sum
  }
  /** What the PM tab says about its MC column. One object, shared by every row. */
  const liveInfo = !fullTable
    ? null
    : {
        source: 'MC live (INVPOSWES.INP_SALES, closed monthly counts)',
        status: !liveOk ? 'unavailable' : windowClosed.length === windowMonths.length ? 'live' : windowClosed.length ? 'partial' : 'pending',
        error: liveOk ? null : live?.error ?? 'MC was not read',
        closedMonths: liveOk ? live.months : [],
        pendingMonths: windowMonths.filter((m) => !liveMonthSet.has(m)),
        /*
         * The month in progress (25 Nov 2026): month-to-date from MC's daily
         * totals, read in the background. `status` 'loading' while that read
         * runs, 'ready' with `through` the last day MC has booked.
         */
        openMonth: liveOk && live.open && live.open.status !== 'closed' ? live.open : null,
        /*
         * For the MC Reconciliation tab (25 Nov 2026): the window's months MC
         * has not counted yet, whose CONSUMPTION is therefore unknown, and
         * where its figures came from.
         */
        consumptionUncounted: held?.uncountedMonths ?? [],
        mcSource: held?.source === 'mc' ? 'mc' : 'powerbi',
      }

  /*
   * The branch breakdown, indexed once - 10 Nov 2026, on request.
   *
   * `held.byBranch` is keyed article|BRAND|CODE. Scanning it per row would be
   * a pass over thirty-odd thousand entries for each of eight thousand rows,
   * so it is turned into article|BRAND -> [branch rows] once, here.
   *
   * Attached to the row rather than splitting the row: these rows are one per
   * article per brand, and `withConsumption` blanks Outbound entirely when the
   * grain is a location, so splitting would cost the page its Outbound, PM vs
   * Outbound and Consumption vs Outbound columns. The branch detail travels
   * WITH the row and the table that needs it unfolds it client-side.
   */
  const branchIndex = new Map()
  if (held?.byBranch) {
    for (const [bk, v] of held.byBranch) {
      const cut = bk.lastIndexOf('|')
      const owner = bk.slice(0, cut)
      const code = bk.slice(cut + 1)
      const brand = owner.slice(owner.lastIndexOf('|') + 1)
      const list = branchIndex.get(owner) ?? []
      // Once, not three times: this runs over 34,720 branch rows per request.
      const branchStatus = mcStatus(v.potential, v.consumption)
      list.push({
        code,
        name: held.branchNames?.get(`${brand}|${code}`) ?? code,
        potential: v.potential,
        consumption: v.consumption,
        /*
         * CLASSIFIED AND SCORED HERE, at the branch grain - 11 Nov 2026.
         *
         * The client used to work these out itself with `plainWhScore` and a
         * bare `potential > 0` test, which meant the branch grain and the
         * article grain could classify the same article differently: a branch
         * with net-negative consumption scored a negative percentage, and a
         * branch where nothing happened at all was scored rather than
         * excluded. The brief asks that "article-brand summaries reconcile
         * with the corresponding branch-level details", and two grains cannot
         * reconcile while they are applying two different rules.
         *
         * So the same three functions decide both, and the client renders
         * what it is given rather than deriving anything.
         */
        status: branchStatus,
        pct: variancePct(v.consumption, v.potential),
        accuracy:
          branchStatus === 'Match' || branchStatus === 'Variance'
            ? mcScore(v.potential, v.consumption)
            : null,
      })
      branchIndex.set(owner, list)
    }
    // Biggest first, so a reader opening one article sees where the quantity is.
    for (const [, list] of branchIndex) list.sort((a, b) => (b.consumption ?? 0) - (a.consumption ?? 0))
  }

  /*
   * PM THEORETICAL, MONTH BY MONTH - 15 Nov 2026, on request.
   *
   * "For our theoretical and MC theoretical comparison, show monthly variance
   * as well as monthly variance % trend."
   *
   * The MC trend above is MC against itself and comes from MC's own monthly
   * table. This is the other half of the pair: the recipe explosion over the
   * sales that actually happened, per article per month.
   *
   * LEVEL 1 RECIPE LINES ONLY - 15 Nov 2026, on request, and only here.
   *
   * It used to read `cube_component_monthly`. The copy carries no Level
   * column, so it cannot answer the question at all, and adding one means a
   * schema change and a full re-extract of a table four other pages read -
   * which is precisely what "update the logic on this page only" rules out.
   * `insights/recipeLevel.js` reads it from Power BI instead, cached for an
   * hour, and explains why the restriction cannot be a list of articles.
   *
   * Over the MONTHS THE MC TREND HOLDS, not the page's window. The two series
   * have to line up month for month or the comparison is between different
   * spans, and the MC side deliberately ignores the date filter so that a page
   * set to one month still has a trend to draw.
   *
   * Only for the Consumption page (`fullTable`): Stock Article and Procurement
   * share this route, neither draws this trend, and neither should pay for the
   * read - nor have their figures restricted.
   */
  const pmMonthly = new Map()
  /** Brands whose Level 1 read failed, so the page can say so rather than lie. */
  const levelUnavailable = new Set()
  /*
   * The months the PM tab pairs - 25 Nov 2026. The Power BI table's months,
   * plus any month MC has closed since, so a newly closed month appears as
   * soon as MC has it rather than when the extract is next refreshed.
   */
  const engineMonths = (() => {
    const base = trend?.months ?? []
    if (!liveOk) return base
    const floor = base[0] ?? live.months[Math.max(0, live.months.length - 7)] ?? ''
    return [...new Set([...base, ...live.months.filter((m) => m >= floor)])].sort()
  })()
  if (fullTable && engineMonths.length && brands?.length) {
    await Promise.all(
      brands.map(async (code) => {
        const key = String(code).trim().toUpperCase()
        try {
          /*
           * Null is a REFUSAL, not an empty answer.
           *
           * Falling back to the unfiltered figure would quietly restore the
           * behaviour this change removed, and nobody would see it happen.
           */
          const held = await level1ByArticleMonth(code, engineMonths)
          if (held) pmMonthly.set(key, held)
          else levelUnavailable.add(key)
        } catch (err) {
          levelUnavailable.add(key)
          console.warn(
            `  [pm-trend] ${code} unavailable: ${String(err.message).slice(0, 90)}`
          )
        }
      })
    )
  }

  /**
   * The two theoreticals side by side, a month at a time.
   *
   * Returns null unless at least one month has BOTH sides, because a chart of
   * one series against nothing is not a comparison. A month missing on either
   * side is left out rather than zeroed: PM has no theoretical for an article
   * no recipe names, and MC has none for an article it does not explode, and
   * neither absence means "nothing was needed that month".
   */
  const engineTrendFor = (article, brand) => {
    if (!article || !brand) return null
    const byArticle = pmMonthly.get(String(brand).trim().toUpperCase())
    const mine = byArticle?.get(canonArticle(article))
    /*
     * MC's side is MC LIVE, never the Power BI table - 25 Nov 2026, on request.
     *
     * In a month MC has closed, an article MC booked nothing for IS a zero:
     * MC's count is complete and says so. In a month MC has not closed there
     * is no MC figure at all, and the point carries null.
     */
    const theirs = liveOk
      ? live.series.get(`${canonArticle(article)}|${String(brand).trim().toUpperCase()}`)
      : null
    if (!mine && !theirs) return null

    const points = []
    for (const month of engineMonths) {
      const pm = mine?.get(month)
      const hasPm = Number.isFinite(Number(pm))
      const booked = theirs?.get(month)
      const mc = liveMonthSet.has(month) && (booked !== undefined || hasPm) ? booked ?? 0 : undefined
      const hasMc = Number.isFinite(Number(mc))
      if (!hasPm && !hasMc) continue
      const a = hasPm ? Number(pm) : null
      const b = hasMc ? Number(mc) : null
      points.push({
        month,
        pm: a,
        mc: b,
        diff: a === null || b === null ? null : a - b,
        // Against MC, the side being checked. No denominator, no percentage -
        // never a zero, which would read as the two engines agreeing.
        pct: a === null || !(b > 0) ? null : (a - b) / b,
      })
    }
    // One point is not a trend, and a pair needs both sides at least once.
    return points.some((p) => p.diff !== null) ? points : null
  }

  const trendFor = (k) => {
    if (!trend) return null
    const inner = k.includes('|') ? trend.series.get(k) : trend.byMonth.get(k)
    if (!inner) return null
    const points = []
    for (const month of trend.months) {
      const held = inner.get(month)
      if (!held) continue
      const theirs = held.potential
      const v = held.consumption - theirs
      points.push({
        month,
        variance: v,
        // Same rule as the column: no theoretical is no percentage.
        pct: theirs <= 0 ? null : v / theirs,
        /*
         * The denominator, carried - 12 Nov 2026.
         *
         * The month-by-month table can now be read as a PERCENTAGE as well as
         * a quantity, and a six-month percentage has to be the summed variance
         * over the summed theoretical. Averaging the six monthly percentages
         * would weight a month that moved four units the same as one that
         * moved forty thousand.
         *
         * It cannot be recovered from the two fields above either: `pct` is
         * null wherever the theoretical is nothing, and dividing `variance` by
         * `pct` to get it back blows up exactly where the data is thinnest.
         * One more number per month per row is the honest way to carry it.
         */
        theoretical: theirs,
      })
    }
    // One point is not a trend. Returning null rather than a single dot keeps
    // the column honest about what it can show.
    return points.length > 1 ? points : null
  }


  /*
   * Our theoretical, summed per article and brand.
   *
   * Keyed on the brand too where the row carries one, because Oracle's figures
   * are per brand and a row split by brand must not be compared against every
   * brand's consumption at once. A merged row has no CHAINID, and then the
   * article total is the right answer - `byArticle` is already narrowed to the
   * brands this request asked for, so the two sides still agree about scope.
   */
  const mine = new Map()
  /*
   * STRICT PER-BRAND KEYING WHEN THE ROWS ARE BRAND-SPLIT - fixed 9 Nov 2026.
   *
   * The fallback below - no brand on the row, so take the article's total
   * across every brand - is right for a page whose rows are MERGED across the
   * brands asked for. It was badly wrong on a brand-split page, because the row
   * set is a mixture: `component-level` stamps `CHAINID` per brand but
   * deliberately leaves `__unattributed` rows blank (api.js, "the brand column
   * has nothing true to say"). Those blank rows then matched `byArticle` and
   * picked up all nine brands' consumption at once, on top of the per-brand
   * rows for the same article.
   *
   * Measured over October 2026, all nine brands: the table holds 7,551,686
   * Potential COS QTY and the page showed 8,631,756 - 14.3% too much - with
   * consumption 6.2% too high for the same reason.
   *
   * So when the rows carry brands, a row without one cannot be matched: Oracle
   * keeps a figure per article per BRAND, and there is no honest way to read a
   * brand's figure off a row that belongs to no brand. Nothing is lost - the
   * pairs those rows would have covered are appended below from Oracle itself.
   */
  const keyOf = (r) => {
    const article = canonArticle(r['Item No.'])
    if (!article) return null
    const brand = String(r.CHAINID ?? '').trim().toUpperCase()
    if (brandSplit) return brand ? `${article}|${brand}` : null
    return brand ? `${article}|${brand}` : article
  }
  for (const r of rows) {
    const k = keyOf(r)
    if (!k) continue
    const v = r.Component_Actual_Qty
    if (v === null || v === undefined) continue
    mine.set(k, (mine.get(k) ?? 0) + (Number(v) || 0))
  }

  /*
   * STOP AT PA, on this page - 22 Nov 2026, on request. `level1ByArticle` now
   * returns Level 1 lines plus the lines inside PREP sub-recipes, stopping at
   * PA articles (see `insights/paScope.js` for the rule and the evidence).
   * Measured against MC for the seven brands other than BBT and YP, October
   * 2026: 73.6% under Level 1 lines, 88.4% under stop-at-PA. Everything else
   * below - replacing rather than filtering, `fullTable`, failed reads - is
   * unchanged. The note on PREP lines no longer holds for the quantity inside
   * them: their ingredients are now counted; only the PREP node itself, which
   * has no article number, is not.
   *
   * WAS: LEVEL 1 LINES ONLY, on this page - 15 Nov 2026, on request.
   *
   * The rows above carry `Component_Actual_Qty` summed over EVERY recipe line
   * that names the article, at any depth. The request is for the quantity
   * supplied directly to the brand, which is the Level 1 lines alone, and the
   * two differ: measured across the nine brands over April-October 2026, the
   * Level 1 restriction keeps 73.2% of the quantity and 1,215 of the 2,230
   * article-brands.
   *
   * It REPLACES the figures above rather than filtering them, because the same
   * article can be a Level 1 line in one recipe and a Level 3 line inside a
   * prep in another - 6,975 article-brands are - so there is no subset of
   * these rows that answers it.
   *
   * `fullTable` keeps it to the Consumption page. Stock Article and
   * Procurement share this route and must keep every level, which is what
   * "keep the existing logic for the other pages unchanged" asks for.
   *
   * A brand whose read FAILED keeps its unrestricted figures and is named in
   * `levelUnavailable`, which is LOGGED rather than shown on screen. That is a
   * gap worth knowing about: if Power BI is unreachable for one brand, its
   * column quietly reads at every level while the others read at Level 1, and
   * only the server log says so. Surfacing it on the page is the obvious next
   * step and has not been built.
   *
   * PREP LINES CARRY NO ARTICLE NUMBER and are dropped, as everywhere else on
   * this route. Measured for BBT over April-October 2026, that is 1,938,749 of
   * 11,647,818 Level 1 units - 16.6% - sitting on recipe lines with nothing to
   * join to. It is not lost quantity, it is quantity that was never per
   * article; the page has always worked this way.
   */
  /** The window's PM per article, per brand - kept for the Snowflake brands' extra rows below. */
  const byBrand = new Map()
  if (fullTable && brands?.length) {
    const windowFrom = filters?.dateFrom ?? null
    const windowTo = filters?.dateTo ?? null
    await Promise.all(
      brands.map(async (code) => {
        const key = String(code).trim().toUpperCase()
        const held = await level1ByArticle(code, { from: windowFrom, to: windowTo }).catch(
          () => null
        )
        if (held) byBrand.set(key, held)
        else levelUnavailable.add(key)
      })
    )

    if (byBrand.size) {
      for (const k of [...mine.keys()]) {
        const cut = k.lastIndexOf('|')
        const article = cut === -1 ? k : k.slice(0, cut)
        const brand = cut === -1 ? null : k.slice(cut + 1)
        // A row with no brand cannot be restricted to one brand's Level 1
        // lines; it is left as it was and the brand is reported unrestricted.
        if (!brand || levelUnavailable.has(brand)) continue
        const held = byBrand.get(brand)
        if (!held) continue
        const qty = held.get(article)
        if (qty === undefined || !(qty > 0)) mine.delete(k)
        else mine.set(k, qty)
      }
    }

    /*
     * BBT AND YELO NEVER FALL BACK TO POWER BI - 25 Nov 2026. Their PM comes
     * from Snowflake sales; when that read fails, the figures the rows arrived
     * with are Power BI's, so they are removed rather than shown as if nothing
     * had changed. The brand's PM column is blank and the server log says why.
     */
    for (const k of [...mine.keys()]) {
      const brand = k.slice(k.lastIndexOf('|') + 1)
      if (salesFromSnowflake(brand) && !byBrand.has(brand)) mine.delete(k)
    }
  }

  /*
   * The MC classification, status and scores, in one place - 11 Nov 2026.
   *
   * Stamped on the row as REAL FIELDS rather than worked out when the cell is
   * drawn, for the same reason `Variance_Flag` is: DataTable sorts, groups,
   * filters and exports on `row[key]`, so anything computed at display time
   * sorts wrongly and exports blank.
   *
   * Used by both row builders below - the recipe-side rows and the appended
   * MC-only ones - so the two cannot classify the same article differently.
   */
  const mcFields = (theoretical, consumption, row, key) => {
    const status = mcStatus(theoretical, consumption)
    const klass = mcTheoreticalClass(theoretical, consumption)
    const article = key ? key.split('|')[0] : canonArticle(row?.['Item No.'])

    /*
     * Where the record sits in the two mappings it depends on, as ONE field.
     *
     * The brief's four statuses, in precedence order - a row can be more than
     * one of these at once and the reader needs the blocking one first:
     *
     *   Ambiguous      MC writes this article number under more than one
     *                  name, so which article it is cannot be settled here.
     *   Unresolved     the KST MAP has no brand for the outlet. The record is
     *                  KEPT and its quantities are real; what is unknown is
     *                  whose it is.
     *   Not in PM      no recipe names the article, so there is no PM
     *                  theoretical to compare. Not a fault - most of MC's
     *                  non-recipe articles are simply bought goods.
     *   Mapped         resolves on both sides.
     */
    const unresolvedBrand = !String(row?.CHAINID ?? '').trim()
    const mapping = held.ambiguous?.has(article)
      ? 'Ambiguous'
      : unresolvedBrand
        ? 'Unresolved'
        : row?.Oracle_Only
          ? 'Not in PM'
          : 'Mapped'

    return {
      MC_Theoretical_Class: klass,
      MC_Status: status,
      /*
       * Scored with the bounded formula, so a net reversal cannot produce a
       * negative percentage - see `mcScore`. Null for every status that is not
       * a real comparison, which is what keeps Not Scored and Non-recipe rows
       * out of the accuracy figures entirely rather than dragging them down.
       */
      MC_Match_Pct: status === 'Match' || status === 'Variance'
        ? mcScore(theoretical, consumption)
        : null,
      Mapping_Status: mapping,
      /*
       * MC's own ratio, carried per row for the adjusted scenario in §7.
       *
       * Per ARTICLE AND BRAND, never a brand-wide or article-wide rate applied
       * to its neighbours - the brief is explicit about that, and it is the
       * difference between an adjustment and a fudge. Null unless MC holds a
       * positive theoretical for this exact row, which is the condition the
       * brief sets.
       */
      MC_Adjust_Factor:
        Number(theoretical) > 0 && consumption !== null && consumption !== undefined ? Number(consumption) / Number(theoretical) : null,
    }
  }

  const stamped = new Set()
  const labelled = rows.map((r) => {
    const k = keyOf(r)
    // A prep step has no article number, so Oracle has nothing to say about it.
    if (!k || stamped.has(k)) return r
    const found = k.includes('|') ? held.byKey.get(k) : held.byArticle.get(k)
    if (!found) {
      /*
       * An article PM costs that the Power BI table has no row for - 25 Nov
       * 2026. It used to be left off the PM tab entirely, because its MC
       * figure came from that table. MC live answers for it now, so it is
       * stamped with the PM-tab fields only; the MC Reconciliation fields stay
       * absent, as before.
       */
      if (!fullTable || !mine.has(k)) return r
      stamped.add(k)
      return {
        ...r,
        // For the PM tab only: the client keeps these off the MC views.
        Pm_Only: true,
        Our_Theoretical: mine.get(k),
        MC_Live_Theoretical: liveWindow(k),
        MC_Live_Info: liveInfo,
        Engine_Trend: engineTrendFor(r['Item No.'], r.CHAINID),
      }
    }
    stamped.add(k)

    const ours = mine.has(k) ? mine.get(k) : null
    const theirs = found.potential
    const actual = found.consumption

    /*
     * THE PAGE'S VARIANCE, CHANGED 9 NOV 2026 ON REQUEST.
     *
     * It was `ours - theirs`: our recipe explosion against Oracle's. It is now
     * Oracle's ACTUAL consumption against Oracle's OWN theoretical, which is
     * what the business wanted to see - how far the outlets ran from what the
     * recipes said, rather than how far two recipe engines are from each other.
     *
     * A second reason to prefer it, found the same day: both sides come from
     * Oracle, so this figure does not depend on `Component_Actual_Qty` and is
     * therefore immune to the local copy being stale. The recipe comparison
     * read 412,765 against 195,488 for PAT while the copy still held doubled
     * quantities; this variance was correct throughout.
     */
    // Null while MC has not counted the month (25 Nov 2026): never a zero.
    const variance = actual === null || actual === undefined ? null : actual - theirs
    const points = trendFor(k)
    /*
     * Our own theoretical is KEPT as a column, without its variance.
     *
     * It is still the only independent check on Oracle's theoretical, so
     * dropping it would cost the page the thing that first showed the doubling.
     * It simply stops being what the Variance column measures.
     */
    return {
      ...r,
      Our_Theoretical: ours,
      Sys_Potential_COS: theirs,
      // The PM tab's MC figure, from MC itself. Null off the Consumption page.
      MC_Live_Theoretical: fullTable ? liveWindow(k) : undefined,
      MC_Live_Info: liveInfo ?? undefined,
      Sys_Consumption: actual,
      ...directDerived(found),
      Consumption_Variance: variance,
      // Divided by the theoretical, which is the side being checked against.
      // No denominator is no percentage, never a zero.
      Consumption_Variance_Pct: variancePct(actual, theirs),
      ...mcFields(theirs, actual, r, k),
      /*
       * Marked rather than left to the reader's eye.
       *
       * A real field, not something a render function works out: DataTable
       * sorts and searches on `row[key]`, so a flag computed only at display
       * time would sort wrongly and export blank. Asked for on 8 Nov 2026.
       */
      Variance_Flag: varianceFlag(actual, theirs),
      /*
       * Every month this article has, so the table can draw its trend.
       *
       * Stamped from a read that ignores the date filter on purpose - a page
       * set to one month would otherwise have a one-point trend. Null where
       * the trend read failed, which the column renders as nothing rather than
       * as a flat line.
       */
      /*
       * Every month this article has, for the chart panels on the page.
       *
       * Not a table column - it was one briefly on 9 Nov 2026 and a 112px
       * sparkline in a row was too small to read. It drives the visuals above
       * the table instead.
       */
      Variance_Trend: points,
      /* PM against MC, month by month - the PM view's trend. */
      Engine_Trend: engineTrendFor(r['Item No.'], r.CHAINID),
      /*
       * Which branches this article's MC figures came from, biggest first.
       *
       * One entry per branch of THIS brand - the codes repeat across brands,
       * so the index is keyed on article and brand together and a branch can
       * never be attributed to the wrong one. Absent where the KST MAP placed
       * none of the article's outlets.
       */
      MC_By_Branch: branchIndex.get(k) ?? null,
    }
  })

  /*
   * The Variance slicer, applied here beside the stamp that feeds it.
   *
   * A row the column left BLANK is never returned by a selection, the same
   * rule the Transfer Status slicer follows: blank means "no theoretical of
   * ours to compare", and a reader asking for Match has not asked for the rows
   * where the question does not arise.
   *
   * Only the Consumption page offers this slicer, so no other page's
   * population can change because of it - and when nothing is selected the
   * rows pass through untouched, which is what keeps Stock Article and
   * Procurement identical to what they were.
   */
  /*
   * EVERY ARTICLE THE CONSUMPTION TABLE HOLDS - 9 Nov 2026, on request.
   *
   * The rows above come from the recipe explosion, so until now the page could
   * only ever show the INTERSECTION: an article Oracle consumed but no recipe
   * names had nowhere to appear. Measured over October 2026, that left 1,809 of
   * Oracle's 4,581 article-brand pairs off the page entirely.
   *
   * Those articles were deliberately dropped on 8 Nov, and the reason was
   * sound AT THE TIME: the variance was then OUR theoretical against Oracle's,
   * and an article with no recipe of ours scored -100%, so a third of the
   * volume arrived as noise. The 9 Nov change removed that reason - the
   * variance is now Oracle against Oracle, which needs no recipe at all. Only
   * the `Our theoretical` cross-check column stays blank for them, which is
   * honest: we have no figure for an article no recipe names.
   *
   * `fullTable` keeps this to the Consumption page. The same route serves Stock
   * Article and Procurement, and those are recipe views - appending articles
   * with no recipe line to them would be a different page.
   */
  const branchView = !fullTable && (branchGrain || filters?.locations?.length)
  const complete = fullTable ? labelled.concat(missingRows(labelled)) : branchView ? byBranchConsumption(labelled) : labelled

  /*
   * BBT AND YELO ARTICLES ONLY THE SNOWFLAKE SALES REACH - 25 Nov 2026.
   *
   * The rows arrive from the Power BI recipe explosion, so an article whose
   * only sales are lines Power BI never held - BBT's PRODUCT lines, Yelo's
   * combo pizzas - has no row to carry its PM figure. It gets a PM-tab row of
   * its own here, named and unit-stamped from its recipe lines. Same guards
   * as `missingRows`: a recipe-side slicer suppresses them, `articles` narrows.
   */
  if (fullTable && byBrand.size) {
    const recipeSide =
      filters?.items?.length ||
      filters?.categories?.length ||
      filters?.recipeGroups?.length ||
      filters?.nodeTypes?.length
    const only = filters?.articles?.length ? new Set(filters.articles.map((a) => canonArticle(a))) : null
    const present = new Set()
    for (const r of complete) {
      if (r.Our_Theoretical === null || r.Our_Theoretical === undefined) continue
      present.add(`${canonArticle(r['Item No.'])}|${String(r.CHAINID ?? '').trim().toUpperCase()}`)
    }
    for (const [brand, held] of byBrand) {
      if (!salesFromSnowflake(brand) || recipeSide) continue
      for (const [article, qty] of held) {
        const k = `${article}|${brand}`
        if (present.has(k) || !(qty > 0) || (only && !only.has(article))) continue
        const meta = held.info?.get(article)
        // A shown row for the same pair (MC-only, or a recipe row Power BI had no
        // sales for) takes the figure instead of a second row being added.
        const twin = complete.findIndex(
          (r) =>
            (r.Pm_Only || (r.Sys_Potential_COS !== null && r.Sys_Potential_COS !== undefined)) &&
            canonArticle(r['Item No.']) === article &&
            String(r.CHAINID ?? '').trim().toUpperCase() === brand
        )
        const row = {
          CHAINID: brand,
          'Item No.': article,
          Item: meta?.item || live?.names?.get?.(article) || `Article ${article}`,
          Unit: meta?.bu || 'Unknown',
          Pm_Only: true,
          Our_Theoretical: qty,
          MC_Live_Theoretical: liveWindow(k),
          MC_Live_Info: liveInfo ?? undefined,
          Engine_Trend: engineTrendFor(article, brand),
        }
        if (twin < 0) complete.push(row)
        else if (complete[twin].Pm_Only) complete[twin] = { ...complete[twin], ...row, Oracle_Only: undefined }
        else {
          // A row the MC tabs also show: only its PM-tab fields change.
          const t = complete[twin]
          complete[twin] = {
            ...t,
            Our_Theoretical: qty,
            Unit: t.Unit || row.Unit,
            Engine_Trend: row.Engine_Trend,
            MC_Live_Theoretical: row.MC_Live_Theoretical,
            MC_Live_Info: row.MC_Live_Info,
          }
        }
      }
    }
  }

  /*
   * WHAT MC LIVE BOOKS THAT NO ROW CARRIES - 25 Nov 2026.
   *
   * An article MC costs in the window that neither PM nor the Power BI table
   * has a row for. For a month the Power BI table holds, that is rare; for the
   * month in progress, which it does not hold at all, it is every article MC
   * costs and PM does not - and leaving them out would score November's
   * accuracy without its MC-only gaps. So they are added as PM-tab rows
   * (`Pm_Only`), built from MC live alone, under the same rules as
   * `missingRows`: suppressed by a recipe-side slicer, narrowed by `articles`.
   */
  if (liveInfo && liveOk && windowClosed.length) {
    const recipeSideFilter =
      filters?.items?.length ||
      filters?.categories?.length ||
      filters?.recipeGroups?.length ||
      filters?.nodeTypes?.length
    const onlyArticles = filters?.articles?.length
      ? new Set(filters.articles.map((a) => canonArticle(a)))
      : null
    const onPage = new Set()
    for (const r of complete) {
      const a = canonArticle(r['Item No.'])
      const b = String(r.CHAINID ?? '').trim().toUpperCase()
      if (a && b) onPage.add(`${a}|${b}`)
    }
    let articles = 0
    let qty = 0
    for (const [k, inner] of live.series) {
      const cut = k.lastIndexOf('|')
      const article = k.slice(0, cut)
      const brand = k.slice(cut + 1)
      if (wantedBrands.size && !wantedBrands.has(brand)) continue
      if (onPage.has(k)) continue
      let q = 0
      for (const m of windowClosed) q += inner.get(m) ?? 0
      if (!q) continue
      if (recipeSideFilter || (onlyArticles && !onlyArticles.has(article))) {
        articles += 1
        qty += q
        continue
      }
      complete.push({
        CHAINID: brand,
        'Item No.': article,
        Item: live.names.get(article) ?? `Article ${article}`,
        Oracle_Only: true,
        Pm_Only: true,
        Our_Theoretical: null,
        MC_Live_Theoretical: q,
        MC_Live_Info: liveInfo,
        Engine_Trend: engineTrendFor(article, brand),
      })
    }
    // What a recipe-side slicer kept off the page, so it can be said.
    liveInfo.notOnPage = { articles, qty }
  }

  const wanted = filters?.varianceFlags
  if (!wanted?.length) return complete
  const want = new Set(wanted.map((v) => String(v).trim()))
  return complete.filter((r) => r.Variance_Flag && want.has(r.Variance_Flag))

  /**
   * CONSUMPTION BY BRANCH - 2 Dec 2026, on request ("show branch wise
   * consumption as well"). Stock Article, Production and Procurement only.
   *
   * MC counts every outlet, so its consumption and theoretical are known per
   * branch (`held.byBranch`, article|BRAND|MC code). The MC code is put into
   * the page's own outlet code (`toFoodics`, e.g. MC VIB -> YRD) and:
   *
   *   Location filter   the brand figures are replaced by the picked branches' sum
   *   Location column   one figure per article per branch, on that branch's first
   *                     row; a branch MC counted that has no row gets one, copied
   *                     from the article's descriptive columns
   *
   * Rows merged across brands (no CHAINID) take every brand's branch of that code,
   * the way the Product mix rows beside them are merged.
   */
  /**
   * Direct (as MC books it at the store) and derived (carried down from a PA
   * through its MC recipe) - present only when the full breakdown was asked for.
   */
  function directDerived(h) {
    if (!h || h.directPotential === undefined) return {}
    return {
      Sys_Consumption_Direct: h.directConsumption ?? null,
      Sys_Consumption_Derived: h.derivedConsumption ?? null,
      Sys_Potential_Direct: h.directPotential ?? null,
      Sys_Potential_Derived: h.derivedPotential ?? null,
    }
  }

  function byBranchConsumption(rowsIn) {
    const pickedRaw = filters?.locations?.length ? filters.locations.map((l) => String(l)) : null
    const pickedOf = new Map()
    const isPicked = (brand, loc) => {
      if (!pickedRaw) return true
      let s = pickedOf.get(brand)
      if (!s) pickedOf.set(brand, (s = new Set(pickedRaw.map((l) => toFoodics(brand, l)))))
      return s.has(loc)
    }
    const per = new Map() // `article|brand|loc` and `article||loc` -> { c, p }
    const add = (k, v) => {
      const h = per.get(k) ?? { c: null, p: 0 }
      if (v.consumption !== null && v.consumption !== undefined) h.c = (h.c ?? 0) + Number(v.consumption)
      h.p += Number(v.potential) || 0
      if (v.directPotential !== undefined) {
        h.split = true
        if (v.directConsumption !== null && v.directConsumption !== undefined) h.dc = (h.dc ?? 0) + Number(v.directConsumption)
        if (v.derivedConsumption !== null && v.derivedConsumption !== undefined) h.xc = (h.xc ?? 0) + Number(v.derivedConsumption)
        h.dp = (h.dp ?? 0) + (Number(v.directPotential) || 0)
        h.xp = (h.xp ?? 0) + (Number(v.derivedPotential) || 0)
      }
      per.set(k, h)
    }
    for (const [bk, v] of held.byBranch ?? []) {
      const parts = bk.split('|')
      if (parts.length < 3) continue
      const code = parts.pop()
      const brand = parts.pop()
      const article = canonArticle(parts.join('|'))
      const loc = toFoodics(brand, code)
      if (!article || !isPicked(brand, loc)) continue
      add(`${article}|${brand}|${loc}`, v)
      add(`${article}||${loc}`, v)
    }
    const fieldsOf = (h, r, k) => {
      const actual = h?.c ?? null
      const theirs = h ? h.p : null
      return {
        Sys_Potential_COS: theirs,
        Sys_Consumption: actual,
        ...(h?.split
          ? {
              Sys_Consumption_Direct: actual === null ? null : h.dc ?? 0,
              Sys_Consumption_Derived: actual === null ? null : h.xc ?? 0,
              Sys_Potential_Direct: h.dp ?? 0,
              Sys_Potential_Derived: h.xp ?? 0,
            }
          : {}),
        Consumption_Variance: actual === null || theirs === null ? null : actual - theirs,
        Consumption_Variance_Pct: variancePct(actual, theirs),
        Variance_Flag: varianceFlag(actual, theirs),
        ...mcFields(theirs, actual, r, k),
      }
    }
    const brandOfRow = (r) => String(r.CHAINID ?? '').trim().toUpperCase()

    if (!branchGrain) {
      // Location filter only: the stamped (anchor) rows take the picked branches' sum.
      const sums = new Map()
      for (const [k, h] of per) {
        const cut = k.lastIndexOf('|')
        const owner = k.slice(0, cut) // article|brand or article|
        const s = sums.get(owner) ?? { c: null, p: 0 }
        if (h.c !== null) s.c = (s.c ?? 0) + h.c
        s.p += h.p
        if (h.split) {
          s.split = true
          if (h.dc !== undefined) s.dc = (s.dc ?? 0) + h.dc
          if (h.xc !== undefined) s.xc = (s.xc ?? 0) + h.xc
          s.dp = (s.dp ?? 0) + (h.dp ?? 0)
          s.xp = (s.xp ?? 0) + (h.xp ?? 0)
        }
        sums.set(owner, s)
      }
      return rowsIn.map((r) => {
        if (r.Sys_Consumption === undefined && r.Sys_Potential_COS === undefined) return r
        const article = canonArticle(r['Item No.'])
        const h = sums.get(`${article}|${brandOfRow(r)}`)
        return { ...r, ...fieldsOf(h ?? { c: null, p: 0 }, r, keyOf(r)) }
      })
    }

    // Location column: one figure per article per branch.
    const blank = {
      Sys_Potential_COS: null,
      Sys_Consumption: null,
      Consumption_Variance: null,
      Consumption_Variance_Pct: null,
      Variance_Flag: null,
    }
    const template = new Map()
    const placed = new Set()
    const out = rowsIn.map((r) => {
      const article = canonArticle(r['Item No.'])
      if (!article) return r
      const b = brandOfRow(r)
      if (!template.has(`${article}|${b}`)) template.set(`${article}|${b}`, r)
      const raw = String(r.LocationID ?? '').trim()
      if (!raw) return { ...r, ...blank }
      const loc = b ? toFoodics(b, raw) : raw.toUpperCase()
      const k = `${article}|${b}|${loc}`
      const h = per.get(k)
      if (!h || placed.has(k)) return { ...r, ...blank }
      placed.add(k)
      return { ...r, ...fieldsOf(h, r, keyOf(r)) }
    })
    const brandRows = rowsIn.some((r) => brandOfRow(r))
    for (const [k, h] of per) {
      if (placed.has(k) || (h.c === null && !h.p)) continue
      const [article, b, loc] = k.split('|')
      if (brandRows ? !b : b) continue
      // Merged rows key on `article||loc`; brand rows on `article|brand|loc` - append in the shape the page has.
      const t = template.get(`${article}|${b}`)
      if (!t) continue
      const row = {}
      for (const c of DESCRIPTIVE) if (c in t) row[c] = t[c]
      out.push({ ...row, LocationID: loc, ...fieldsOf(h, row, keyOf(row)) })
    }
    return out
  }

  /**
   * One row per Oracle article-brand pair that no recipe row carried.
   *
   * Built from Oracle's own figures, so the page's totals come to exactly what
   * the source table holds. The recipe-side fields are left absent rather than
   * zeroed: `BU`, `Recipe Group` and our theoretical are things we genuinely do
   * not know for an article no recipe names, and a zero would assert we do.
   */
  function missingRows(already) {
    /*
     * A RECIPE-SIDE SLICER SUPPRESSES THE COMPLETION ENTIRELY.
     *
     * The appended rows are added outermost, after every filter the route
     * applies, so they do not see those filters at all. Left unguarded that
     * inverted the slicers: narrowing to one Item reduced the recipe rows to
     * one, which left 8,653 pairs "missing", which were then all appended - a
     * filter that EXPANDED the page to the whole table.
     *
     * Suppressing rather than filtering, because these rows genuinely cannot
     * answer a recipe-side question. `items`, `categories`, `recipeGroups` and
     * `nodeTypes` are all properties of 'RECIPE TABLE', and an article no
     * recipe names has none of them; the slicers' own option lists are built
     * from the recipe side, so such an article can never be one of the values
     * chosen. Claiming it matched would be false, and dropping it silently is
     * what a filter is for.
     *
     * `articles` is different - it is the article NUMBER, which Oracle also
     * has - so it narrows these rows instead of suppressing them.
     */
    const recipeSideFilter =
      filters?.items?.length ||
      filters?.categories?.length ||
      filters?.recipeGroups?.length ||
      filters?.nodeTypes?.length
    if (recipeSideFilter) return []

    const onlyArticles = filters?.articles?.length
      ? new Set(filters.articles.map((a) => canonArticle(a)))
      : null

    const seen = new Set()
    for (const r of already) {
      if (r.Sys_Potential_COS === null || r.Sys_Potential_COS === undefined) continue
      const article = canonArticle(r['Item No.'])
      const brand = String(r.CHAINID ?? '').trim().toUpperCase()
      if (article && brand) seen.add(`${article}|${brand}`)
    }

    const out = []
    for (const [k, found] of held.byKey) {
      if (seen.has(k)) continue
      const [article, brand] = k.split('|')
      if (onlyArticles && !onlyArticles.has(article)) continue
      const theirs = found.potential
      const variance = found.consumption === null || found.consumption === undefined ? null : found.consumption - theirs
      out.push({
        /*
         * An unmapped outlet gets a BLANK brand, not the sentinel.
         *
         * The sentinel exists so `article|BRAND` keys stay unambiguous; it is
         * not a brand and must never reach the screen. Blank is what the Brand
         * column already renders as a dash, and a dash is the honest answer:
         * the KST MAP does not say whose outlet this is.
         */
        CHAINID: brand === UNMAPPED_BRAND ? '' : brand,
        Unmapped_Brand: brand === UNMAPPED_BRAND || undefined,
        'Item No.': article,
        Item: held.names?.get(article) ?? `Article ${article}`,
        /*
         * Marks the row as Oracle's rather than the recipe's. The client reads
         * it to explain a blank cross-check column, and nothing else keys on it.
         */
        Oracle_Only: true,
        Our_Theoretical: null,
        Sys_Potential_COS: theirs,
        MC_Live_Theoretical: liveWindow(k),
        MC_Live_Info: liveInfo ?? undefined,
        Sys_Consumption: found.consumption,
        Consumption_Variance: variance,
        Consumption_Variance_Pct: variancePct(found.consumption, theirs),
        Variance_Flag: varianceFlag(found.consumption, theirs),
        ...mcFields(
          theirs,
          found.consumption,
          // These rows are MC's own: no recipe names the article, so the PM
          // side is absent by definition and the mapping says so.
          { CHAINID: brand === UNMAPPED_BRAND ? '' : brand, Oracle_Only: true },
          k
        ),
        Variance_Trend: trendFor(k),
        // No recipe names the article, so there is no PM side to pair - but the
        // call still runs, because an article absent from THIS window's recipe
        // rows may well have had one in an earlier month.
        Engine_Trend: engineTrendFor(article, brand === UNMAPPED_BRAND ? '' : brand),
        // The appended rows carry the branch detail too, or an article MC
        // consumed and no recipe names would have a blank branch column while
        // its neighbours were filled.
        MC_By_Branch: branchIndex.get(k) ?? null,
      })
    }
    return out
  }
}

/**
 * Which extra dimensions the reader has asked the table to split by.
 *
 * Showing Branch or Date is not a display choice — a row summed across every
 * branch cannot be split back apart in the browser, so the request has to be
 * grouped that way in the first place. Anything else in the list is ignored.
 */
function grainOf(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  const raw = src.grain
  const asked = Array.isArray(raw) ? raw : String(raw ?? '').split(',')
  const want = new Set(asked.map((v) => String(v).trim().toLowerCase()))
  /*
   * Brand joins date and branch as a dimension the table can be split by.
   *
   * The rows are merged across brands by default — a component in two brands is
   * one thing to order — so showing which brand a line belongs to is not a
   * display choice: the merge has to not happen in the first place.
   */
  return { date: want.has('date'), location: want.has('location'), brand: want.has('brand') }
}

/**
 * Enrichment the caller has said it will not use.
 *
 * Some of the columns this route adds cost a great deal to produce and are not
 * wanted by every caller. The open-PO book is the clearest case: one Power BI
 * query against the inventory model, measured at about twenty-one seconds, and
 * the Procurement page reads it for exactly ONE of the months it asks about -
 * the order book is the position now, so it is meaningless against a month
 * that has not happened. The other five were computed and discarded.
 *
 * Opt-OUT rather than opt-in, and read from the body rather than from the
 * filters, so that a caller which says nothing gets precisely the response it
 * has always had. `parseFilters` is a whitelist, so this key never reaches the
 * query layer and cannot affect which rows are returned or how they are
 * cached.
 *
 * This asks for LESS, never for different. Anything named here is omitted from
 * the response; nothing here changes how a figure is computed.
 */
/**
 * Is this the Consumption page asking?
 *
 * `component-level` serves Stock Article, Procurement and Consumption, and the
 * client sends no page id, so the Consumption view says so for itself. Read
 * straight off the request rather than through `parseFilters`, exactly as
 * `omit` below is: it must not reach the query layer or the cache key, because
 * it changes what is APPENDED to a response, never what is queried.
 */
function consumptionViewOf(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  return src.consumptionView === true || String(src.consumptionView ?? '') === 'true'
}

function omitsOf(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  const raw = src.omit
  const asked = Array.isArray(raw) ? raw : String(raw ?? '').split(',')
  return new Set(asked.map((v) => String(v).trim()).filter(Boolean))
}

/** Accept filters from a JSON body (POST) or query string (GET). */
function parseFilters(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  const f = {}

  for (const key of LIST_KEYS) {
    const raw = src[key]
    if (raw === undefined || raw === null || raw === '') continue
    const list = Array.isArray(raw) ? raw : String(raw).split(',')
    f[key] = list.map((v) => (typeof v === 'string' ? v.trim() : v)).filter((v) => v !== '')
  }

  const date = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined)
  f.dateFrom = date(src.dateFrom)
  f.dateTo = date(src.dateTo)
  // Prep status is multi-select like every other slicer. A bare string is still
  // accepted so an older client or a hand-built query keeps working.
  const prep = src.prepStatus
  if (prep !== undefined && prep !== null && prep !== '') {
    const list = (Array.isArray(prep) ? prep : String(prep).split(','))
      .map((v) => String(v).trim())
      .filter((v) => v !== '' && v !== 'All')
    if (list.length) f.prepStatus = list
  }

  return f
}

/**
 * Which brand this request is for, narrowed to what the signed-in user may see.
 * Returns null when the user has no brands at all — callers refuse rather than
 * fall back to everything.
 */
function brandOf(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  return resolveScopedBrand(req.scope, src.brand)
}

/**
 * The brands this request covers.
 *
 * `brands` (an array) is the current shape; a single `brand` is still accepted
 * so an older client or a hand-built query keeps working.
 */
function brandsOf(req) {
  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  const asked = src.brands ?? src.brand
  return resolveScopedBrands(req.scope, asked)
}

/**
 * Filters for the chosen brand, narrowed to the user's grants.
 *
 * Two models hold more than one chain (SLC-BUR has SLC + BUR, ERMG has
 * MM + TBL), so the brand's own chain is pinned here — one row in the picker
 * always means exactly one brand.
 *
 * The location narrowing is the security-critical part: it is derived from the
 * session, never from the request, so editing the payload cannot widen access.
 */
function scopedFilters(req, brand) {
  const f = parseFilters(req)
  // Carried so the local copy can be looked up by brand. The DAX builder
  // ignores it, and two brands sharing one model — SLC with BUR, MM with TBL —
  // are otherwise indistinguishable once you are past the dataset id.
  if (brand?.code) f.brand = brand.code
  if (brand?.chain) f.brands = [brand.chain]

  // Narrowed within this brand: a branch granted on another brand must not
  // widen this one, and branch codes are not unique across chains.
  return applyLocationScope(f, req.scope, brand?.code ?? null)
}

/**
 * Public on purpose: an uptime monitor must reach it without credentials, and
 * it exposes only configuration facts, never data.
 */
/**
 * Is this instance actually serving?
 *
 * A platform health check that only proves the process is listening will keep
 * routing traffic to an instance whose database has gone. So the database is
 * touched here — one trivial read — and a failure is reported as unhealthy
 * rather than as a cheerful ok.
 */
api.get('/health', handle(async (req, res) => {
  let database = 'ok'
  try {
    await pg.get('SELECT 1 AS ok')
  } catch (err) {
    database = err.message
  }
  /*
   * Can the copy actually answer? Added 1 Oct 2026.
   *
   * "database: ok" only says the connection works. A copy whose derived tables
   * are empty answers every query successfully and returns nothing, which is
   * how a blank WH forecast column reaches a page with no error anywhere. These
   * are row counts and date bounds - no business figures - so they stay on the
   * unauthenticated health route where somebody diagnosing a deployment can
   * actually reach them.
   */
  let copy = null
  try {
    copy = {
      outboundMonthly: (await pg.get('SELECT COUNT(*)::int AS n FROM cube_outbound_monthly'))?.n ?? 0,
      outboundDaily: (await pg.get('SELECT COUNT(*)::int AS n FROM cube_outbound_daily'))?.n ?? 0,
      salesDays: (await pg.get('SELECT COUNT(*)::int AS n FROM cube_sales_daily'))?.n ?? 0,
      salesActuals: (await pg.get('SELECT COUNT(actual)::int AS n FROM cube_sales_daily'))?.n ?? 0,
      outboundMonths: (
        await pg.get('SELECT MIN(month) AS lo, MAX(month) AS hi FROM cube_outbound_monthly')
      ) ?? null,
    }
  } catch (err) {
    copy = { error: String(err.message).slice(0, 120) }
  }

  const ok = database === 'ok'
  res.status(ok ? 200 : 503).json({
    ok,
    database,
    copy,
    storage: DATA_DIR,
    mode: data.mode,
    workspaceId: config.pbi.workspaceId,
    signedIn: Boolean(req.user),
    missingSettings: config.demoMode ? [] : missingSettings(),
    missingWarehouse: config.demoMode ? [] : missingWarehouse(),
  })
}))

/** Everything past this point needs a session and carries a scope. */
api.use(requireAuth, (req, res, next) => {
  loadScope(req.user.id, req.user.role, req.user.department, req.user.pages)
    .then((scope) => {
      req.scope = scope
      next()
    })
    .catch(next)
})

/*
 * Pages a restricted department may not open, refused rather than hidden.
 *
 * The rail hides them too, but a hidden tab is a decoration: the request is
 * what has to be refused, because a bookmark, a drill-through link or a typed
 * URL all reach the same route without going near the rail.
 */
/*
 * The pages that share the component endpoint.
 *
 * Stock Article, Production and the four production-source pages are one route
 * and one query; they differ only in the node types and production source they
 * pin. So the guard has to accept ANY of them, not just `component` - an
 * account granted only `src-bakery` was refused with 403 by a check that names
 * one page, which made a department grant look like it had done nothing.
 *
 * Found on 29 Sep 2026 while wiring the per-site departments, before it could
 * be reported: the rail would have shown the tab and the page behind it would
 * have failed to load.
 */
export const COMPONENT_PAGES = [
  'component',
  /*
   * Procurement's ordering view - 8 Oct 2026.
   *
   * It reads this endpoint with no production source pinned, exactly as Stock
   * Article does, and differs only in how the rows are laid out on screen. It
   * has to be listed or an account granted `procurement` alone is refused the
   * data behind the page it was given.
   */
  'procurement',
  /*
   * The consumption variance view - 8 Nov 2026.
   *
   * Same endpoint and the same figures as Stock Article, with Oracle's own
   * consumption joined on beside them. Listed for the same reason Procurement
   * is: an account granted `consumption` alone would otherwise be refused the
   * data behind the only page it was given.
   */
  'consumption',
  'madeinhouse',
  'src-ck',
  'src-bakery',
  'src-factory',
  'src-none',
  // Prepare Production Plan - 6 Dec 2026: reads component-level for the PM forecast.
  'prod-plan',
]

function pageDenied(req, res, page) {
  const allowed = allowedPages(req.user)
  // A list means "any of these opens it", for a route several pages share.
  const wanted = Array.isArray(page) ? page : [page]
  if (!allowed || wanted.some((p) => allowed.includes(p))) return false
  /*
   * Named for the page rather than the department.
   *
   * The message used to explain the Ingredients restriction whatever the reason
   * was, which was wrong as soon as access could be granted per account: a
   * reader denied the Overview was told about production types they may not
   * even be restricted by.
   */
  res.status(403).json({
    error:
      'Your account does not have access to this page. ' +
      'Ask an administrator if you need it.',
  })
  return true
}

/** Refuse cleanly when a user's grants cover nothing in the requested brand. */
function guard(req, res) {
  const brand = brandOf(req)
  if (!brand) {
    res.status(403).json({ error: 'No brands are assigned to your account. Contact an administrator.' })
    return null
  }
  const { filters, denied } = scopedFilters(req, brand)
  if (denied) {
    res.status(403).json({ error: 'You do not have access to the requested locations.' })
    return null
  }
  return { brand, ds: brand.datasetId, f: filters }
}

/**
 * The multi-brand form of `guard`. Returns one entry per selected brand, each
 * with its own dataset and its own chain-pinned filters, plus a `fanOut` helper
 * that runs a query across all of them.
 *
 * Queries go out in parallel; the Power BI client's own concurrency gate keeps
 * that from turning into a burst it will throttle.
 */
function guardMany(req, res) {
  const brands = brandsOf(req)
  if (!brands.length) {
    res.status(403).json({ error: 'No brands are assigned to your account. Contact an administrator.' })
    return null
  }

  const parts = []
  // Why the last brand was refused, so the message can say which restriction
  // did it. A branch outside the grant and a production type outside it are
  // different problems with different answers, and telling somebody to check
  // their locations when they filtered by production type sends them looking in
  // the wrong place.
  let refusal = null
  for (const brand of brands) {
    const { filters, denied, reason } = scopedFilters(req, brand)
    if (denied) {
      refusal = reason ?? refusal
      continue
    }
    parts.push({ brand, ds: brand.datasetId, f: filters })
  }

  if (!parts.length) {
    res.status(403).json({ error: refusal ?? 'You do not have access to the requested locations.' })
    return null
  }

  tag('brands', parts.length)

  return {
    parts,
    brands: parts.map((p) => p.brand),
    single: parts.length === 1,
    fanOut: (fn) => Promise.all(parts.map((p) => fn(p))),
  }
}


/*
 * Temporary diagnostic endpoint — trace why a specific article is missing
 * from non-recipe. Requires login. REMOVE after the issue is resolved.
 */
api.get('/diag/non-recipe', requireAuth, handle(async (req, res) => {
  const article = String(req.query.article ?? '104200081').trim()
  const dateFrom = String(req.query.dateFrom ?? '2026-12-17')
  const dateTo = String(req.query.dateTo ?? '2027-02-28')
  const filters = { dateFrom, dateTo }

  const { forecastFromConstants, constantsFor, resolveBasis } = await import('../insights/whConstant.js')
  const { fileOutboundMonthly, fileOutboundDailyAll } = await import('../cube/cubeStore.js')
  const { nonRecipeRows } = await import('../insights/nonRecipe.js')
  const { monthlySales } = await import('../cube/query.js')
  const { pastMonths } = await import('../insights/whConstant.js')
  const fs = await import('node:fs')
  const path = await import('node:path')

  const brands = config.brands.filter(b => b.datasetId)
  const results = []

  // Check file system state
  const cubeDir = path.join(DATA_DIR, 'forecast-cube')
  let cubeDirExists = false
  try { cubeDirExists = fs.statSync(cubeDir).isDirectory() } catch {}

  for (const brand of brands) {
    const entry = { brand: brand.code }
    try {
      // Check if outbound-daily directory exists and has files
      const obDir = path.join(cubeDir, brand.code, 'outbound-daily')
      let obFiles = []
      try { obFiles = fs.readdirSync(obDir).filter(f => f.endsWith('.json')) } catch {}
      entry.outboundDirFiles = obFiles.length

      // Check total rows in outbound-daily files
      const allDaily = fileOutboundDailyAll(brand.code)
      entry.outboundDailyRows = allDaily.length
      const uniqueArticles = new Set(allDaily.map(r => String(r.article)))
      entry.outboundUniqueArticles = uniqueArticles.size

      // Check monthly aggregated
      const monthly = fileOutboundMonthly(brand.code)
      entry.outboundMonthlyRows = monthly.length
      const articleMonths = monthly.filter(r => String(r.article) === article)
      entry.articleOutboundMonths = articleMonths.length
      if (articleMonths.length) {
        entry.articleOutboundDetail = articleMonths.map(r => ({ month: r.month, qty: r.qty }))
      }

      // Check sales data for training months
      const { anchor } = resolveBasis(filters)
      const months = pastMonths(anchor, 6)
      entry.trainingMonths = months
      try {
        const sales = await monthlySales(brand.code, months)
        const salesSummary = months.map(m => ({ month: m, actual: sales.get(m)?.actual ?? null }))
        entry.sales = salesSummary
        entry.usableMonths = salesSummary.filter(s => (s.actual ?? 0) > 0).length
      } catch (err) {
        entry.salesError = err.message.slice(0, 120)
      }

      // Check forecastFromConstants
      const forecasts = await forecastFromConstants(brand.code, filters)
      entry.totalForecasts = forecasts.size
      entry.articleInForecasts = forecasts.has(article)
      if (forecasts.has(article)) entry.forecastQty = forecasts.get(article)
    } catch (err) {
      entry.error = err.message.slice(0, 200)
    }
    results.push(entry)
  }

  res.json({
    article, filters,
    dataDir: DATA_DIR,
    cubeDirExists,
    readSource: process.env.FORECAST_READ_SOURCE ?? '(not set)',
    pgliteWrites: process.env.FORECAST_PGLITE_WRITES ?? '(not set)',
    brands: results,
  })
}))

api.get('/brands', requireAuth, handle(async (req, res) => {
  const scope = await loadScope(req.user.id, req.user.role, req.user.department, req.user.pages)
  res.json({ brands: allowedBrands(scope).map(({ code, label }) => ({ code, label })) })
}))

/**
 * Slicer options for the selected brands.
 *
 * `need` names the lists the calling page actually shows. It matters: each list
 * is its own DAX query, so the summary page asking for the four it uses instead
 * of all nine is the single biggest saving on a page load.
 */
api.all('/slicers', handleKept('slicers', async (req, res) => {
  const g = guardMany(req, res)
  if (!g) return

  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  /*
   * Absent and empty are different questions.
   *
   * Absent means "everything", which is what an older client or a hand-built
   * URL means by leaving it out. Empty means "none of them" — the page has not
   * had a single dropdown opened yet, so nothing but the calendar is wanted.
   *
   * Reading empty as absent was costing nine brands about seventy live queries
   * on every page load, for eight lists nobody had asked to see. One page load
   * was measured at 10.7 seconds and 76 Power BI queries before it gave up.
   */
  const raw = src.need
  const need = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? raw.split(',').map((v) => v.trim()).filter(Boolean)
      : null

  /*
   * The branch list is a grant, not a catalogue.
   *
   * The model answers with every branch the brand has, which is right for an
   * administrator and wrong for everybody else: a store account was being shown
   * the names of fifteen branches it could not open, and picking one returned a
   * 403 rather than data. The figures were never exposed — every query is
   * narrowed server-side — but the names were, and a dropdown whose entries
   * refuse to work is its own kind of broken.
   *
   * Narrowed per brand for the same reason the queries are: branch codes repeat
   * across chains.
   */
  const results = await g.fanOut(async ({ f, ds, brand }) => {
    const out = await data.slicers(f, ds, need)
    const granted = locationsForBrand(req.scope, brand?.code ?? null)

    const narrowed = { ...out }
    if (granted && out?.locations) {
      narrowed.locations = out.locations.filter((l) => granted.has(String(l)))
    }
    /*
     * Warehouse supply is raw materials, so the production type list says so.
     *
     * The rows are already narrowed to RAW by `withSupply`; leaving PA and PREP
     * in this dropdown offered two choices that would return nothing, which
     * reads as a broken filter rather than as a rule.
     */
    const supply = (f?.supply ?? []).filter(Boolean)
    if (supply.includes(SUPPLY_WAREHOUSE) && !supply.includes(SUPPLY_DIRECT) && out?.nodeTypes) {
      narrowed.nodeTypes = out.nodeTypes.filter((t) => String(t) === 'RAW')
    }
    return narrowed
  })
  if (g.single) return res.json(results[0])

  res.json({
    brands: mergeOptions(results.map((r) => r.brands)),
    locations: mergeOptions(results.map((r) => r.locations)),
    products: mergeOptions(results.map((r) => r.products)),
    articles: mergeOptions(results.map((r) => r.articles)),
    articleNames: mergeOptions(results.map((r) => r.articleNames)),
    items: mergeOptions(results.map((r) => r.items)),
    recipeGroups: mergeOptions(results.map((r) => r.recipeGroups)),
    nodeTypes: mergeOptions(results.map((r) => r.nodeTypes)),
    /*
     * Brand-independent, so asked once rather than merged per brand: an
     * article's category is a property of the article master and does not
     * change with which brand is selected.
     */
    categories: await categoryOptions().catch(() => []),
    prepStatus: mergeOptions(results.map((r) => r.prepStatus)),
    dateRange: mergeDateRange(results.map((r) => r.dateRange)),
  })
}))

/**
 * The window immediately before the selected one, same length. Used to answer
 * "is this period unusual or business as usual?" next to the variance figure.
 */
// Exported so the cache prewarmer can compute the identical window. Two copies
// of this arithmetic would drift by a day and the warmer would silently fill
// cache entries nothing ever asks for.
export function previousWindow(f) {
  if (!f.dateFrom || !f.dateTo) return null
  const DAY = 86400000
  const from = new Date(f.dateFrom + 'T00:00:00Z').getTime()
  const to = new Date(f.dateTo + 'T00:00:00Z').getTime()
  const span = Math.round((to - from) / DAY) + 1
  const prevTo = from - DAY
  const prevFrom = prevTo - (span - 1) * DAY
  const iso = (t) => new Date(t).toISOString().slice(0, 10)
  return { ...f, dateFrom: iso(prevFrom), dateTo: iso(prevTo) }
}

api.all('/summary', handleKept('summary', async (req, res) => {
  if (pageDenied(req, res, 'summary')) return
  const g = guardMany(req, res)
  if (!g) return
  const src = req.method === 'POST' ? req.body : req.query
  // 0 or absent means every product; the client scrolls the full list.
  const top = Number(src?.top) || 0

  const results = await g.fanOut(async ({ ds, f, brand }) => {
    const prevFilters = previousWindow(f)

    // One trend query covering both windows rather than two.
    //
    // The previous period's KPIs used to be their own query per brand — nine of
    // the thirty-six a nine-brand load fires, for a parenthetical on one card.
    // Widening this query to span both windows and splitting the rows here
    // costs nothing extra and removes a quarter of the page's requests, which
    // matters on a capacity that answers 429 with a sixty-second Retry-After.
    /*
     * A PLANNED YEAR IS NEVER SPANNED - 3 Dec 2026.
     *
     * Widening the window to cover the previous month is what made the Overview
     * read zero for January 2027 while the Products page beside it showed
     * 703,088 units for the same brand and window. The widened window runs
     * 2026-12-01 to 2027-01-31, and `needsYearForecast` refuses a window
     * straddling two calendar years - correctly, since half of it is in a year
     * the forecast store does not cover. The gate therefore never fired, the
     * query went to Power BI, and Power BI has nothing past 31 Dec 2026.
     *
     * So the comparison is dropped for a planned year rather than the window
     * widened. There is nothing to compare to anyway: the month before a
     * planned year is a real month with real sales.
     */
    const future = needsYearForecast(f)
    const spanning = prevFilters && !future ? { ...f, dateFrom: prevFilters.dateFrom } : f

    const [rows, topProducts, byLocation, productRows] = future
      ? await Promise.all([
          futureYearTrendRows(f.brand, f),
          futureYearTopProducts(f.brand, f, top),
          futureYearLocationRows(f.brand, f),
          futureYearProductRows(f.brand, f, {}),
        ])
      : await Promise.all([
      data.trend(spanning, ds),
      data.topProducts(f, top, ds),
      data.byLocation(f, ds),
      /*
       * The product grain, purely so the Accuracy card can agree with Products.
       *
       * The card used to read `Forecast_Accuracy` - the model's measure applied
       * to the window TOTALS, `1 - |SUM(A) - SUM(F)| / SUM(A)`. That answers
       * "how well did we forecast the business", where the Products page
       * answers "how well did we forecast each product, weighted by what it
       * sold". Both are defensible and they are not the same number: 95.3%
       * against 93.0% on the same window, which reads as one of the two pages
       * being wrong.
       *
       * Read at the SAME grain the Products page reads - product level, no
       * date or location split - because a weighted mean depends on the grain
       * it is taken over. Summing to product names instead, which the
       * `topProducts` list beside this already has, would have cost nothing and
       * still disagreed.
       */
      data.productLevel(f, ds, {}).catch(() => null),
        ])

    /*
     * The Overview's accuracy and variance cards read the SAME restated
     * forecast the Products page shows - 1 Dec 2026. Leaving this on the
     * model's figure while the Products page moved would have put two
     * different forecasts behind one brand on two pages, which is the exact
     * disagreement the comment above this call was written about.
     */
    const productRowsM = productRows
      ? await withMethodForecast(productRows, brand, f, {})
      : productRows

    /*
     * The branch panel too - 1 Dec 2026. It is its own aggregated query with
     * no product column, which is why it kept showing FAH, PC, ASM, MOD and
     * WL at 0 after the product rows were already restated.
     */
    const byLocationM = byLocation
      ? await withMethodForecastByLocation(byLocation, brand, f)
      : byLocation

    /*
     * Held as the two halves of the weighted mean, not as the mean.
     *
     * Brands are merged below, and an average of averages is not an average -
     * a brand selling a thousand units would count for exactly as much as one
     * selling ten. Carrying the numerator and the denominator lets the merge
     * add them and divide once.
     */
    const productAccuracy = { weight: 0, sum: 0 }
    /*
     * The variance over the SAME products the accuracy scores - 30 Sep 2026.
     *
     * The Variance card read `[Variance%]` over the daily trend, and the
     * Accuracy card a volume-weighted mean over products with sales on both
     * sides. Two populations and two grains, so the pair could not be
     * reconciled: a window could show a healthy variance and a poor accuracy
     * and both were right about different things.
     *
     * Two causes, and this fixes the one that is a defect:
     *
     *   POPULATION  the trend includes products the accuracy excludes - one
     *               that sold nothing, or that nobody forecast. Those cannot be
     *               scored but were still moving the variance. Same gate now.
     *   CANCELLING  a net variance lets one product's over-forecast cancel
     *               another's under-forecast, where accuracy cannot. That is
     *               inherent to what a variance IS, not a fault, so it stays -
     *               the two cards answer different questions about one set of
     *               products, which is the most they can honestly share.
     *
     * Carried as the two totals rather than the ratio, for the same reason the
     * accuracy is: brands are merged below and a ratio of ratios is not a ratio.
     */
    const productVariance = { weight: 0, sum: 0, qty: 0 }
    for (const r of productRowsM ?? []) {
      const a = Number(r.Actual_Qty) || 0
      const fq = Number(r.Forecast_Qty) || 0
      // Blank on either side is unscoreable, exactly as the column is: a
      // product that sold nothing has no accuracy, nor has one nobody forecast.
      if (!(a > 0) || !(fq > 0)) continue
      productAccuracy.weight += a
      productAccuracy.sum += a * (1 - Math.abs(a - fq) / Math.max(a, fq))
      /*
       * The AVERAGE of each product's variance, not the variance of the totals
       * - asked for on 30 Sep 2026.
       *
       * A net variance cancels: one product 200 over and another 200 under read
       * as nought, while the accuracy beside it showed both misses. Averaging
       * per product removes the cancellation, so the two cards move together.
       *
       * Weighted by units sold, exactly as the accuracy is. An UNWEIGHTED mean
       * of ratios is dominated by the smallest forecasts - a product forecast
       * at 1 that sells 100 scores +9,900% and would swamp a thousand good
       * ones. That is the same failure the accuracy hit when it divided by
       * actual, and the fix is the same weighting, so the pair stays comparable.
       */
      productVariance.weight += a
      productVariance.sum += a * ((a - fq) / fq)
      productVariance.qty += a - fq
    }

    const inWindow = (r, from, to) => (!from || r.Date >= from) && (!to || r.Date <= to)
    const trend = rows.filter((r) => inWindow(r, f.dateFrom, f.dateTo))
    const total = (list, field) => list.reduce((n, r) => n + (Number(r[field]) || 0), 0)

    // The headline KPIs are the trend summed over the window — verified equal
    // to the dedicated KPI query for all nine models, to the unit.
    const kpis = deriveKpis(total(trend, 'Actual_Qty'), total(trend, 'Forecast_Qty'))

    const prevRows = prevFilters
      ? rows.filter((r) => inWindow(r, prevFilters.dateFrom, prevFilters.dateTo))
      : []
    const prev = prevRows.length
      ? deriveKpis(total(prevRows, 'Actual_Qty'), total(prevRows, 'Forecast_Qty'))
      : null

    return { brand, kpis, trend, topProducts, byLocation: byLocationM, prev, productAccuracy, productVariance }
  })

  /*
   * One divide, after the brands are added together.
   *
   * Null rather than zero when nothing was scoreable - a window with no sales
   * has no accuracy, and 0% would read as a total miss.
   */
  const weighted = (parts) => {
    let weight = 0
    let sum = 0
    for (const p of parts) {
      weight += p?.weight ?? 0
      sum += p?.sum ?? 0
    }
    return weight > 0 ? sum / weight : null
  }

  /*
   * The average product variance, merged across brands.
   *
   * Numerator and denominator added then divided once, never an average of
   * per-brand averages - the same rule `weighted` above follows and for the
   * same reason. `qty` stays a plain sum of units, which does add up. Null when
   * no product is scorable, so the card says nothing rather than 0%.
   */
  const netVariance = (parts) => {
    let weight = 0
    let sum = 0
    let qty = 0
    for (const p of parts) {
      weight += p?.weight ?? 0
      sum += p?.sum ?? 0
      qty += p?.qty ?? 0
    }
    return weight > 0 ? { pct: sum / weight, qty } : null
  }

  if (g.single) {
    const { kpis, trend, topProducts, byLocation, prev, productAccuracy, productVariance } =
      results[0]
    return res.json({
      kpis: {
        ...kpis,
        Product_Accuracy: weighted([productAccuracy]),
        ...(() => {
          const v = netVariance([productVariance])
          return v ? { Product_Variance_Pct: v.pct, Product_Variance_Qty: v.qty } : {}
        })(),
      },
      trend,
      topProducts,
      byLocation,
      prev,
    })
  }

  res.json({
    kpis: {
      ...mergeKpis(results.map((r) => r.kpis)),
      Product_Accuracy: weighted(results.map((r) => r.productAccuracy)),
    ...(() => {
      const v = netVariance(results.map((r) => r.productVariance))
      return v ? { Product_Variance_Pct: v.pct, Product_Variance_Qty: v.qty } : {}
    })(),
    },
    trend: mergeTrend(results.map((r) => r.trend)),
    // Product names repeat across brands, so the brand is part of the key and a
    // combined view lists "Chilli Lime" once per brand that sells it.
    topProducts: mergeRows(
      results.map((r) => r.topProducts.map((x) => ({ ...x, CHAINID: x.CHAINID ?? r.brand.code }))),
      {
        key: (x) => `${x.CHAINID}|${x.ProductName_Fixed_Option}`,
        sum: ['Actual_Qty', 'Forecast_Qty'],
        sort: (a, b) => Number(b.Actual_Qty) - Number(a.Actual_Qty),
      }
    ),
    byLocation: mergeRows(
      results.map((r) => r.byLocation.map((x) => ({ ...x, CHAINID: x.CHAINID ?? r.brand.code }))),
      { key: (x) => `${x.CHAINID}|${x.LocationID}`, sum: ['Actual_Qty', 'Forecast_Qty'] }
    ),
    prev: results.some((r) => r.prev) ? mergeKpis(results.map((r) => r.prev)) : null,
  })
}))

api.all('/product-level', handleKept('product-level', async (req, res) => {
  if (pageDenied(req, res, 'product')) return
  const g = guardMany(req, res)
  if (!g) return

  const results = await g.fanOut(async ({ ds, f, brand }) => {
  const grain = grainOf(req)
  const prevFilters = previousWindow(f)

  /*
   * What "the same thing, last month" means depends on the grain.
   *
   * Split by branch, it is that branch's own history — comparing one branch
   * against the chain's total would read as a collapse everywhere. Split by
   * day, there is nothing to compare to: the row is a single Tuesday and the
   * window before it is a month, so the comparison is dropped rather than
   * invented. Left as it was, it read +1,665% on a row that had barely moved.
   */
  const prevGrain = { date: false, location: grain.location }
  const sameThing = (r) =>
    prevGrain.location ? `${r.LocationID}|${r.Clean_ItemID}` : String(r.Clean_ItemID)
  /*
   * A FUTURE-YEAR WINDOW IS ANSWERED HERE, NOT THROUGH `data` - 3 Dec 2026.
   *
   * See insights/futureYear.js for why the same decision is made twice. The
   * short version: the production server's copy of the data layer is preserved
   * by its installer and never carried the gate, so 2027 went to Power BI and
   * came back as an empty table with no error. Rows, or a thrown sentence.
   *
   * Nothing is compared against last month either. The window before a planned
   * year is a real month with real sales, and setting a future forecast beside
   * it reads as a collapse on every row.
   */
  const future = needsYearForecast(f)
  const comparable = Boolean(prevFilters) && !grain.date && !future

  let kpis
  let modelRows
  let prevRows = null
  if (future) {
    modelRows = await futureYearProductRows(f.brand, f, grain)
    kpis = kpisFromRows(modelRows)
  } else {
    ;[kpis, modelRows, prevRows] = await Promise.all([
      data.kpis(f, ds),
      data.productLevel(f, ds, grain),
      // The same articles over the window immediately before. Without it a large
      // variance is just a number; with it you can tell a product whose demand
      // moved from one the forecast simply got wrong.
      comparable ? data.productLevel(prevFilters, ds, prevGrain).catch(() => null) : null,
    ])
  }

  /*
   * The forecast half restated from the tills - 1 Dec 2026, on request.
   *
   * The model holds no forecast at all for some outlets (Yelo's FAH, PC, ASM
   * and MOD in October 2026), so the page showed 0 beside a real actual. The
   * same method over Foodics covers them. Actuals are untouched; see
   * insights/productForecast.js.
   */
  const rows = await withMethodForecast(modelRows, brand, f, grain)

  let withShift = rows
  if (prevRows) {
    const before = new Map(prevRows.map((r) => [sameThing(r), Number(r.Actual_Qty) || 0]))
    withShift = rows.map((r) => {
      const was = before.get(sameThing(r))
      return {
        ...r,
        Prev_Actual_Qty: was ?? null,
        // Null rather than zero when there is nothing to compare against: a
        // product that did not exist last month has no demand change, and
        // showing it as +100% would be a lie about a new listing.
        Demand_Shift_Pct: was ? (Number(r.Actual_Qty) - was) / was : null,
      }
    })
  }

    return {
      brand,
      kpis,
      rows: withShift.map((r) => ({ ...r, CHAINID: r.CHAINID ?? brand.code })),
      comparedWith: comparable ? { from: prevFilters.dateFrom, to: prevFilters.dateTo } : null,
    }
  })

  if (g.single) {
    const { kpis, rows, comparedWith } = results[0]
    return res.json({ kpis, rows, comparedWith })
  }

  res.json({
    kpis: mergeKpis(results.map((r) => r.kpis)),
    // One row per article per brand: the same article code can exist in two
    // chains and mean two different things.
    rows: results.flatMap((r) => r.rows),
    comparedWith: results[0].comparedWith,
  })
}))

/**
 * What actually left the warehouse, attached to what the recipes asked for.
 *
 * Consumption is a fact about an article, not about a recipe: the warehouse
 * issues "Flour All Purpose", not "flour for the burger recipe". The same
 * article appears on several rows here, once per recipe group it belongs to, so
 * writing the figure onto every one of them would count it as many times as the
 * article is used the moment anybody totals the column.
 *
 * So it goes on one row per article — the largest, by what the forecast implies
 * — and the others carry null. Null means "counted on another line", which is
 * why the column has no total in the table: a measured quantity cannot be split
 * across recipes without inventing an allocation nobody asked for.
 */
async function withWhForecast(rows, brand, filters) {
  const byConstant = await forecastFromConstants(brand.code ?? brand, filters).catch((err) => {
    console.warn(`  [wh-constant] ${brand.code ?? brand}: ${err.message}`)
    return new Map()
  })
  if (!byConstant.size) return rows
  const owner = new Map()
  for (const r of rows) {
    const a = String(r['Item No.'] ?? '').trim()
    if (!a) continue
    const size = Number(r.Component_Forecast_Qty) || 0
    const held = owner.get(a)
    if (!held || size > held.size) owner.set(a, { row: r, size })
  }
  return rows.map(r => {
    const a = String(r['Item No.'] ?? '').trim()
    if (!a || owner.get(a)?.row !== r) return r
    const constant = byConstant.get(a) ?? null
    if (constant === null) return r
    return { ...r, WH_Constant_Forecast_Qty: constant }
  })
}

async function withConsumption(rows, brand, filters, grain = {}, mtd = null) {
  /*
   * Split by branch, there is nothing truthful to show.
   *
   * Consumption is known per brand, not per shop: outbound names its
   * destinations and the forecast uses codes, and the two lists do not yet
   * correspond. Attributing a brand's whole consumption to one branch's row
   * would be a plainly wrong number rather than a missing one.
   */
  if (grain.location) return rows.map((r) => ({ ...r, Consumed_Qty: null }))

  const byDate = Boolean(grain.date)

  /*
   * The copy first, Power BI only if it cannot answer.
   *
   * Nine brands used to mean nine warehouse queries at once, which is the burst
   * the capacity refuses with a sixty-second back-off: 62 seconds measured for
   * one page. From the copy it is a local aggregate per brand.
   */
  const fromCopy = byDate
    ? await cube.outboundByArticleDay(brand.code, filters)
    : await cube.outboundByArticle(brand.code, filters)

  const consumed =
    fromCopy ??
    (await consumptionByArticle(brand.code, filters, { byDate }).catch((err) => {
      console.warn(`  [warehouse] consumption unavailable for ${brand.code}: ${err.message}`)
      return null
    }))
  if (!consumed) return rows.map((r) => ({ ...r, Consumed_Qty: null, Consumed_Unknown: true }))

  /*
   * Absent from the window is not the same as absent from the warehouse.
   *
   * An article this warehouse ships to this brand every month and did not ship
   * in the window really did move nothing, and a requirement for it really is a
   * miss. An article it has never once shipped to this brand cannot be measured
   * at all — it reaches the shops another way, or the code does not match — and
   * writing zero against it turned "we have no evidence" into "the forecast was
   * completely wrong". Measured on 1 Sep 2026: 363 of 1,132 components showed no
   * movement in the window and 265 of those had never appeared in outbound at
   * all, each scored zero, which is most of what the accuracy card was reporting.
   */
  const shipped = await cube.articlesShippedTo(brand.code).catch(() => null)

  // Only read to explain a blank: where an article goes when it goes nowhere
  // near a shop. Nothing here is ever added to a brand's figure.
  const elsewhere = await cube.outboundElsewhere().catch(() => new Map())


  /*
   * The same articles, forecast a completely different way.
   *
   * Not from the recipes at all: from the ratio between what the warehouse
   * shipped and what the brand sold, averaged over the last six whole months,
   * applied to the sales forecast for the window on screen. Where it disagrees
   * with the recipe forecast beside it, one of the two is wrong — and that is
   * worth being able to see.
   */
  const byConstant = await forecastFromConstants(brand.code, filters).catch((err) => {
    console.warn(`  [wh-constant] ${brand.code}: ${err.message}`)
    return new Map()
  })

  const keyOf = (r) => {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) return null
    return byDate ? `${article}|${String(r.Date ?? '').slice(0, 10)}` : article
  }

  /*
   * One row carries each figure, and the rest are blank.
   *
   * Consumption belongs to an article; these rows are split by recipe group as
   * well, so the same article appears several times. Writing it onto every one
   * would count it once per recipe the moment anybody totals the column, so it
   * goes on the largest by forecast and the others read as a dash.
   */
  const owner = new Map()
  for (const r of rows) {
    const k = keyOf(r)
    if (!k) continue
    const size = Number(r.Component_Forecast_Qty) || 0
    const held = owner.get(k)
    if (!held || size > held.size) owner.set(k, { row: r, size })
  }

  return rows.map((r) => {
    const k = keyOf(r)
    const isOwner = k && owner.get(k)?.row === r
    // All three of these belong to the article, so all three sit on the same
    // single row and are blank on the rest. Splitting them differently would
    // put an article's figures on two different lines.
    if (!isOwner) {
      /*
       * Two reasons a row is not the owner, and they are not the same.
       *
       * Usually it is another line of an article whose figure sits elsewhere.
       * But a PREP step has no article number at all — every one of the 941 of
       * them, because a kitchen step is not a thing the ERP stocks — so there
       * is nothing for the warehouse to be matched against, ever. Saying
       * "counted on another line" about a row that has no line to be counted on
       * is the wrong answer to the wrong question.
       */
      const noArticle = !String(r['Item No.'] ?? '').trim()
      return {
        ...r,
        Consumed_Qty: null,
        Live_Outbound_MTD: null,
        WH_Constant_Forecast_Qty: null,
        ...(noArticle ? { No_Article: true } : {}),
      }
    }

    // The article number, without the day, is what the warehouse knows.
    const article = String(r['Item No.'] ?? '').trim()
    /*
     * Live outbound to date.
     *
     * `mtd === undefined` means the window has already ended, and then this is
     * the same figure as Outbound beside it — the window and the window-to-date
     * are the same range — so the copy's answer is used and no query is made.
     * A Map means the window includes today and the warehouse was asked; null
     * means the window has not started.
     */
    const constant = byConstant.get(article) ?? null

    // Live outbound follows Outbound's rules, not its own. An article the
    // warehouse has never shipped is blank in both — reading "0" in one column
    // and "–" in the other says the warehouse shipped none of it, when the
    // truth is that it has no record of it at all.
    // Always the month to date, or nothing when it could not be asked for.
    const live = () => (mtd ? (mtd.get(article) ?? 0) : null)

    if (consumed.has(k)) {
      const qty = consumed.get(k)
      return {
        ...r,
        Consumed_Qty: qty,
        Live_Outbound_MTD: live(),
        WH_Constant_Forecast_Qty: constant,
      }
    }
    // No shipping history at all, so there is nothing to compare against.
    if (shipped && !shipped.has(article)) {
      const other = elsewhere.get(article)
      return {
        ...r,
        Consumed_Qty: null,
        Consumed_Unknown: true,
        // "The warehouse has none of this" and "the warehouse has plenty of
        // this and none of it comes here" are different answers, and the page
        // was giving the same dash to both.
        Consumed_Elsewhere: other
          ? { destination: other.top?.destination ?? null, qty: other.total }
          : null,
        Live_Outbound_MTD: null,
        WH_Constant_Forecast_Qty: constant,
      }
    }
    return {
      ...r,
      Consumed_Qty: 0,
      Live_Outbound_MTD: live(),
      WH_Constant_Forecast_Qty: constant,
    }
  })
}

/**
 * Live outbound for the current month, up to today, for every bucket.
 *
 * A fixed window, deliberately independent of the date slicer: the first of
 * this month to today, whatever the rest of the page is showing. Look at July
 * and this still answers for September, because the question it exists for is
 * "how much of what I am about to order has already gone out this month".
 *
 * It asks the same question as the copy — issued *from* the central warehouse,
 * to anywhere but itself — and buckets the answer the same way, so the articles
 * that only ever reach the central kitchen are here too. Asking only about the
 * brands, as this did at first, left MTD blank on exactly the rows the outbound
 * rule had just filled in.
 *
 * One query for every destination together, held for five minutes: live cannot
 * mean a fresh query per request, and a burst is what the capacity refuses.
 */
async function liveOutboundToDate(parts) {
  // Outbound names a destination, not a branch, so a branch filter gets nothing.
  if (parts.some((p) => p.f.locations?.length)) return null

  const codes = parts.map((p) => p.brand.code)
  const today = cube.todayFor(codes[0]) ?? new Date().toISOString().slice(0, 10)
  const from = `${today.slice(0, 7)}-01`

  return cached(
    `mtd:${from}:${today}`,
    async () => {
      const lines = await outboundFromWarehouse({ dateFrom: from, dateTo: today }).catch((err) => {
        console.warn(`  [warehouse] live outbound unavailable: ${err.message}`)
        return null
      })
      if (!lines) return null

      const out = new Map()
      for (const l of lines) {
        let byArticle = out.get(l.bucket)
        if (!byArticle) out.set(l.bucket, (byArticle = new Map()))
        byArticle.set(l.article, (byArticle.get(l.article) ?? 0) + l.qty)
      }
      return out
    },
    { seconds: 300 }
  )
}



/**
 * Brands added together, with consumption's blank kept blank.
 *
 * Consumption sits on one row per article and the rest of that article's rows
 * are blank; adding two brands that both carry the blank side of the same
 * component turned two "not known"s into a measured zero. `keepNull` stops that.
 * The unknown flag is then reconciled: if any brand did measure the article, the
 * merged row is measured whatever the others said.
 */
function merged(results) {
  const rows = mergeRows(results, {
    /*
     * Two parts added 16 Dec 2026, both empty on every row that existed before:
     *
     *   LocationID  a branch split with Brand hidden used to add different
     *               branches into one row; the branch Final Forecast has to
     *               reconcile per branch, so branches stay apart
     *
     * Brand-level Recipe Kind is NOT part of the key (changed the same day, on
     * request): one row per article, reading 'Mixed' where the brands differ,
     * with every brand's kind kept in `Recipe_Kinds` for the Recipe slicer.
     */
    key: (r) => `${r['Recipe Group']}|${r.Item}|${r.BU}|${r.LocationID ?? ''}`,
    // Final Forecast's per-brand entries are joined, not first-wins (16 Dec 2026).
    concat: ['Final_Forecast_Brands', 'Recipe_Kinds'],
    sum: [
      'Component_Forecast_Qty',
      'Component_Actual_Qty',
      'Consumed_Qty',
      'Live_Outbound_MTD',
      'WH_Constant_Forecast_Qty',
      // The negative-consumption rule's forecast, per brand (2 Dec 2026).
      'Neg_Excl_Fc',
      'NR_Brand_Forecast_Qty',
      // Each brand's Final Forecast, decided before this line (16 Dec 2026).
      'Final_Forecast_Qty',
      'Final_Forecast_Unallocated',
    ],
    /*
     * The demand side needs the same protection, added 13 Sep 2026.
     *
     * It was listed under `sum` without being listed here, and `num(null)` is
     * 0, so two brands that both carry a blank for the same component added up
     * to a measured zero. Articles no recipe names carry null on both of these
     * deliberately - `nonRecipeRows` and the catch-all block below set them so
     * - which meant the Product Mix columns showed "0" for a non-recipe article
     * whenever two or more brands were selected, and "-" for the very same
     * article when one was, because `mergeRows` returns the single list
     * untouched. Same article, same situation, two different displays decided
     * by nothing but how many brands were on screen.
     *
     * The copy has no zeros on either column anywhere in the extracted span, so
     * every "0" a reader saw here was manufactured at this line.
     *
     * The guard only fires when BOTH sides are missing, so a real figure in one
     * brand and a blank in another still sums to the real figure.
     */
    keepNull: [
      'Consumed_Qty',
      'Live_Outbound_MTD',
      'WH_Constant_Forecast_Qty',
      'Component_Forecast_Qty',
      'Component_Actual_Qty',
      'Neg_Excl_Fc',
      'NR_Brand_Forecast_Qty',
      'Final_Forecast_Qty',
      'Final_Forecast_Unallocated',
    ],
    sort: (a, b) => Number(b.Component_Forecast_Qty) - Number(a.Component_Forecast_Qty),
  })
  for (const r of rows) {
    if (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) delete r.Consumed_Unknown
    if (Array.isArray(r.Recipe_Kinds)) {
      const kinds = [...new Set(r.Recipe_Kinds)]
      r.Recipe_Kinds = kinds
      if (kinds.length > 1) r['Recipe Kind'] = 'Mixed'
    }
  }
  return rows
}

/**
 * The warehouse's issues that belong to no single brand, added to the page once.
 *
 * The central kitchen, the bakery, head office, R&D and FM are all real
 * consumers of real stock — 2,501,566 units in a month — but none of them is a
 * forecast brand, so there is nothing to attribute them to. Discarding them was
 * what left raw beef and sauce containers showing a requirement of thousands
 * against a blank: every unit of those articles leaves the warehouse for the
 * kitchen and never reaches a shop under its own code.
 *
 * Added after the brands are merged, and exactly once, because the figure is a
 * property of the article rather than of any brand — adding it inside the
 * per-brand fan-out would have multiplied it by however many brands were ticked.
 *
 * It lands on the row that already carries that article's figure, so the column
 * still totals correctly: one number per article, wherever that article sits.
 */
async function addWarehouseWide(rows, filters, grain, otherMtd = null) {
  if (grain.date || grain.location) return rows

  const other = await cube.outboundByArticle(OTHER_BUCKET, filters).catch(() => null)
  const otherForecast = await forecastFromConstants(OTHER_BUCKET, filters).catch(() => new Map())
  if (!other && !otherForecast.size && !otherMtd?.size) return rows

  // One row per article carries the figures: the one that already has them, or
  // failing that the largest by requirement.
  const owner = new Map()
  for (const r of rows) {
    const a = String(r['Item No.'] ?? '').trim()
    if (!a) continue
    const held = owner.get(a)
    const measured = r.Consumed_Qty !== null && r.Consumed_Qty !== undefined
    if (!held) {
      owner.set(a, r)
      continue
    }
    const heldMeasured = held.Consumed_Qty !== null && held.Consumed_Qty !== undefined
    if (measured && !heldMeasured) owner.set(a, r)
    else if (measured === heldMeasured &&
             (Number(r.Component_Forecast_Qty) || 0) > (Number(held.Component_Forecast_Qty) || 0)) {
      owner.set(a, r)
    }
  }

  for (const [article, row] of owner) {
    const extra = other?.get(article) ?? 0
    const extraForecast = otherForecast.get(article) ?? 0
    const extraMtd = otherMtd?.get(article) ?? 0
    if (!extra && !extraForecast && !extraMtd) continue

    if (extraMtd) {
      row.Live_Outbound_MTD = (Number(row.Live_Outbound_MTD) || 0) + extraMtd
    }

    if (extra) {
      row.Consumed_Qty = (Number(row.Consumed_Qty) || 0) + extra
      // It is measured now, so the blank and its explanation both go.
      delete row.Consumed_Unknown
      delete row.Consumed_Elsewhere
    }
    if (extraForecast) {
      row.WH_Constant_Forecast_Qty = (Number(row.WH_Constant_Forecast_Qty) || 0) + extraForecast
    }
  }

  /*
   * Articles the warehouse ships that reach no brand at all.
   *
   * 304 of them: raw materials that only ever go to the central kitchen, plus
   * everything issued to the bakery, head office and R&D. No recipe names them
   * and no brand receives them, so nothing put them on this page — and this is
   * the page somebody orders from, so leaving them off means they are ordered
   * from a spreadsheet or not at all.
   *
   * Forecast the same way as every other warehouse-only article: the six-month
   * average of outbound per unit sold, applied to the sales forecast for the
   * window on screen. Added once, after the brands are merged, and only when
   * they are not already on the page under a brand.
   */
  /*
   * Not while the page is narrowed to particular articles. Fixed 23 Sep 2026.
   *
   * These rows belong to no brand, no recipe and no product, so there is no
   * column on them for the Article, Recipe, Product or PLU slicer to match
   * against - and they were appended regardless of it. Selecting one article
   * gave its single row plus all 763 catch-all articles, and the slicer looked
   * broken when it had in fact worked: the filtered query returned exactly the
   * one row asked for, and these were added back afterwards.
   *
   * `nonRecipeRows` has always been suppressed this way by its caller; this is
   * the same guard on the sibling injection that was missing it.
   *
   * Only the APPEND is skipped. The merge above still runs, so an article that
   * IS on the page keeps the catch-all outbound and forecast belonging to it -
   * filtering must not change the figures on the row you filtered to.
   */
  const narrowed =
    filters?.items?.length ||
    filters?.recipeGroups?.length ||
    filters?.products?.length ||
    filters?.articles?.length
  if (narrowed) return rows
  // Every row below is RAW, so a page narrowed to PREP or PA must not get them.
  if (!allowsRaw(filters)) return rows

  const names = await cube.articleMaster().catch(() => new Map())
  const already = new Set(
    rows.map((r) => String(r['Item No.'] ?? '').trim()).filter(Boolean)
  )

  for (const [article, forecast] of otherForecast) {
    if (already.has(article)) continue
    if (!Number.isFinite(forecast) || forecast <= 0) continue
    const known = names.get(article)
    rows.push({
      'Recipe Group': 'No recipe — from outbound',
      Item: known?.name || article,
      'Item No.': article,
      BU: known?.unit || '',
      'Node Type': 'RAW',
      // Same reasoning as the non-recipe rows: no recipe, so no demand figure.
      // The warehouse columns carry these articles.
      Component_Forecast_Qty: null,
      Component_Actual_Qty: null,
      Consumed_Qty: other?.get(article) ?? null,
      Live_Outbound_MTD: otherMtd?.get(article) ?? null,
      WH_Constant_Forecast_Qty: forecast,
    })
  }

  return rows
}

/**
 * Every row says where its stock comes from.
 *
 * An article the warehouse has not issued in six months is not a hole in the
 * data — it is a **direct supply** item, delivered straight to the CPU or to
 * the warehouse by its supplier without ever being issued out again. It has a
 * real requirement and somebody still has to order it; what it does not have is
 * a warehouse movement to measure against, which is why every measured column
 * beside it is blank.
 *
 * So the rows are labelled rather than dropped. An earlier version excluded
 * them, which lost the requirement along with the blanks.
 *
 * Decided from the inbound source, changed on 14 Sep 2026.
 *
 * The question is the business one: did this article's inbound supply come from
 * the Central Warehouse? Every outbound line carries both ends of the movement,
 * so `fact_outbound_line[Mapped Cost Center/Store]` answers it directly.
 *
 * It replaces a six-month outbound-history test. That test asked "has the
 * warehouse issued this lately", which is a different question and got a
 * different answer: 304 of the page's articles were labelled Direct Supply
 * purely because their last warehouse movement fell outside the window, 289 of
 * them having last shipped in August 2025. Shipping history, frequency, stock
 * on hand and open purchase orders are all still on the page, but none of them
 * decides this label any more.
 *
 * No time window at all. An article the warehouse supplied last year is
 * warehouse-supplied; whether it moved recently is what the outbound and
 * forecast columns are for.
 */
const SUPPLY_WAREHOUSE = 'Warehouse'
const SUPPLY_DIRECT = 'Direct Supply'
/*
 * Offered only where Warehouse is not - see `withSupply` for what it selects.
 * It is a third CHOICE, not a third label: no row is ever tagged with it.
 */
const SUPPLY_IN_HOUSE = 'Made In-House'

/*
 * One set, two callers, so the table and the trend can never disagree.
 *
 * The copy stands in when the warehouse model cannot be reached. It is a near
 * miss rather than a match - the catch-all side of `cube_outbound_monthly` is
 * not source-filtered, and the two differed on 616 articles when measured - but
 * a degraded label beats a blank column and a supply slicer that returns
 * nothing, which is what returning null here would cause.
 */
async function warehouseSuppliedArticles() {
  const sourced = await warehouseSourcedArticles().catch(() => null)
  if (sourced?.size) return sourced
  console.warn('  [supply] inbound source unavailable — falling back to the outbound copy')
  return cube.articlesEverShipped().catch(() => null)
}

async function withSupply(rows, filters) {
  const moved = await warehouseSuppliedArticles()

  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    r.Supply = !article || !moved ? null : moved.has(article) ? SUPPLY_WAREHOUSE : SUPPLY_DIRECT
  }

  const wanted = (filters?.supply ?? []).filter(Boolean)
  if (!wanted.length) return rows
  const keep = new Set(wanted)

  /*
   * Warehouse supply means raw materials.
   *
   * Prep steps and the items a kitchen produces are made where they are used —
   * a warehouse does not issue "Brined Chicken Breast", it issues the chicken.
   * A row of either kind carrying a Warehouse label is the six-month lookup
   * matching an article number that also happens to appear in a recipe as a
   * produced item, not a statement that the warehouse ships it.
   *
   * So asking for Warehouse supply narrows to RAW as well. Asked for on 6 Sep
   * 2026, and it only applies to the Warehouse side: picking Direct Supply, or
   * both, leaves production type alone, because a direct-supplied prep item is
   * a real thing and hiding it would answer a question nobody asked.
   */
  const rawOnly = keep.has(SUPPLY_WAREHOUSE) && !keep.has(SUPPLY_DIRECT)

  /*
   * The other side of Direct Supply, for the pages that have no Warehouse.
   *
   * Production offers Direct Supply alone, because Warehouse means RAW and that
   * page holds none - which left the slicer with one value and no way to ask
   * for its opposite. This is that opposite: everything the supplier does NOT
   * deliver straight to the shop.
   *
   * Defined as "not Direct Supply" rather than as a label of its own, and that
   * matters for the rows carrying no label at all. A prep step has no ERP
   * article number, so there is nothing to look up and `Supply` is null - a
   * kitchen step is neither warehouse-supplied nor direct-supplied, it is made
   * on site. Under the two original values those rows dropped out of every
   * selection; here they are the answer.
   */
  const inHouse = keep.has(SUPPLY_IN_HOUSE)

  return rows.filter((r) => {
    if (inHouse && r.Supply !== SUPPLY_DIRECT) return true
    if (!r.Supply || !keep.has(r.Supply)) return false
    if (rawOnly && String(r['Node Type'] ?? '') !== 'RAW') return false
    return true
  })
}

/**
 * HOW each article reached its cost centre, in the window on screen.
 *
 * Separate from `withSupply` above in every respect, and deliberately so. That
 * one is a per-article global fact read from outbound alone; this is a set of
 * channels observed between two dates, read from inbound receipts and internal
 * transfers. Neither touches the other's column.
 *
 * `Transaction Type` names the article's latest movement from its RECEIVING
 * end, and `Path` names the two cost centres that movement ran between. One row
 * per article either way: the columns answer a question about the row rather
 * than expanding it, and nothing here sums a quantity, so an article supplied
 * two ways cannot be counted twice.
 *
 * No brand scope is passed any more (31 Oct 2026) - the brand/Swish split is a
 * classification inside the rule now, not a filter on what the rule may see.
 *
 * A null column means "not known" - the warehouse model could not be reached -
 * and is left blank rather than being asserted as "no channel".
 */
async function withOrderingChannel(rows, filters) {
  const channels = await channelsForWindow(
    filters?.dateFrom ?? null,
    filters?.dateTo ?? null
  ).catch((err) => {
    console.warn(`  [channel] unavailable — column left blank: ${String(err.message).slice(0, 90)}`)
    return null
  })

  /*
   * FM's brand, which this row does not carry yet.
   *
   * `withFmArticles` stamps `CHAINID: FM` on an FM-only article, and it runs
   * LAST in the chain - after this function. So the brand the Path column would
   * narrow by is not on the row at the moment it is read, and every FM article
   * fell through to the no-brand case and printed all of its legs. Measured
   * 2 Nov 2026 over 1-31 Oct: 83 of the 112 PA articles showing more than one
   * leg on Production and Swish Bakery were exactly this.
   *
   * The same lookup `withFmArticles` uses, so the two cannot disagree about who
   * an article belongs to; asking for it here costs nothing, because that
   * function has already started the fetch and this joins the same promise.
   */
  const fmOnly = await fmOnlyArticles().catch(() => null)

  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    const found = !article || !channels ? null : channels.get(article) ?? null
    const held = found?.channels ?? null
    const brand =
      String(r.CHAINID ?? '').trim() || (article && fmOnly?.has(article) ? FM : null)
    r['Transaction Type'] = channels ? formatChannels(held) : null
    r.Path = channels ? formatPaths(pathsForBrand(found?.paths, brand, found?.issuedTo)) : null
    r['Transfer Status'] = transferStatus({
      article,
      issuedTo: found?.issuedTo,
      moved: Boolean(found),
      known: Boolean(channels),
    })
    r.__channels = held ? [...effectiveChannels(held)] : null
  }

  /*
   * The Transfer Status slicer, applied here beside the Transaction Type one.
   *
   * A row the column left BLANK is never returned by a selection: blank means
   * "no brand to ask about", and a reader asking for No Direct Transfer has
   * not asked for rows where the question does not arise.
   */
  const statuses = (filters?.transferStatus ?? []).filter(Boolean)
  const narrowed = statuses.length
    ? rows.filter((r) => statuses.includes(r['Transfer Status']))
    : rows

  const wanted = (filters?.channels ?? []).filter(Boolean)
  const result = wanted.length
    ? narrowed.filter((r) => matchesChannelFilter(r.__channels, wanted))
    : narrowed
  for (const r of result) delete r.__channels
  return result
}

/**
 * Rows a recipe asks for, rows only the warehouse ships, or both.
 *
 * Decided by the recipe group the row arrived with — the non-recipe rows are
 * stamped "No recipe — from outbound" when they are built, so this is reading
 * the answer rather than working it out a second way. The page's Recipe column
 * makes the same test, which is why it has to stay one test.
 */
/*
 * `Recipe Kind`, where it is set, is the answer.
 *
 * Added 22 Oct 2026 for the FM articles. The recipe-group test below is a
 * DEFAULT, not evidence: it only asks whether the row was stamped "No recipe -
 * from outbound" when it was appended, and an FM article is always stamped
 * that way because no forecast brand's recipe explosion can produce it. For 37
 * of the 87, a recipe does name the article - under FM's own groups - so the
 * stamp was wrong. `withFmArticles` sets this field for exactly those rows and
 * leaves every other row to the test it has always used.
 */
const RECIPE_KIND = (r) =>
  r['Recipe Kind'] ??
  (String(r['Recipe Group'] ?? '').startsWith('No recipe') ? 'Non-recipe' : 'Recipe')

/**
 * FM's own articles: whose they are.
 *
 * Display-only, applied after the brands are merged so no grouping, row count
 * or quantity moves. The brand is stamped FM where the cell is empty, for
 * articles that reach FM and no forecast brand. The ten that reach both are
 * left exactly as they were - see fmArticles.js for why.
 *
 * The recipe side of this used to live here too, as an FM-only promotion. It
 * is now `withRecipeFile` below, which asks the same question of every row.
 */
async function withFmArticles(rows) {
  const fmOnly = await fmOnlyArticles().catch(() => null)
  if (!fmOnly?.size) return rows

  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article || !fmOnly.has(article)) continue
    if (String(r.CHAINID ?? '').trim()) continue
    r.CHAINID = FM
  }
  return rows
}

/**
 * Recipe or not, decided by the recipe FILE - 26 Oct 2026, at the user's
 * instruction: "consider only recipe articles listed in the recipe file".
 *
 * WHAT THIS REPLACES
 *
 * The badge used to be inferred from the Recipe Group string the row arrived
 * with: rows appended from outbound are stamped "No recipe - ..." when they
 * are built, and `RECIPE_KIND` called everything else Recipe. That reads the
 * row's PROVENANCE, not the recipe master, so an article could be badged
 * Recipe while its number appears nowhere in the workbook - which is what a
 * reader matching the page against the file kept running into.
 *
 * Now the article number is looked up. In the file it is Recipe; not in the
 * file it is Non-recipe. The badge and the Recipe slicer therefore agree with
 * the workbook by construction, in both directions - a row the explosion
 * produced is demoted if the file does not name it, and a row appended from
 * outbound is promoted if it does.
 *
 * DISPLAY ONLY. It sets one field on rows that are already assembled. No
 * quantity, forecast, accuracy or row count depends on it; the only behaviour
 * that changes is the Recipe column and the slicer that reads it.
 *
 * A row with no article number keeps whatever it came with. A kitchen prep
 * step is a recipe node in its own right and has no ERP article to look up, so
 * there is nothing here to decide it with.
 */
async function withRecipeFile(rows) {
  const named = await recipeMasterArticles().catch(() => null)
  // Unreachable master means unknown, not "nothing is a recipe".
  if (!named?.size) return rows

  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) continue
    if (String(r['Recipe Group'] ?? '').includes('from MC consumption')) continue
    /*
     * Decided per BRAND already (16 Dec 2026, Final Forecast): Recipe, Recipe —
     * No Demand or Non-recipe from that brand's own recipe ownership. The
     * article-level file test below would overwrite it with "is it anywhere in
     * the file", which is exactly the conflation that was corrected.
     */
    if (r.Recipe_Kind_Basis === 'brand') continue
    const asNumber = Number(article)
    const inFile =
      named.has(article) || (Number.isFinite(asNumber) && named.has(String(asNumber)))
    const kind = inFile ? 'Recipe' : 'Non-recipe'
    if (kind !== RECIPE_KIND(r)) r['Recipe Kind'] = kind
  }
  return rows
}

/**
 * Each row's article status, and the slicer that filters on it.
 *
 * The same ladder the forecast routes on — Active through To Be Deactivated —
 * so a reader who filters to Non-Moving sees exactly the articles the forecast
 * decided not to forecast, rather than a second definition that happens to
 * agree most of the time.
 *
 * Cut to the end of the window on screen, like everywhere else this status is
 * used: looking at March must show what was true in March.
 */
async function withStatus(rows, filters) {
  /*
   * Measured to the end of the window, but never past the last real day.
   *
   * `filters.dateTo` was used as it came, so a window ending in the future
   * counted idle days that had not happened - see `clampAsAt` for the article
   * that found it. A window ending on or before the last actual date is
   * unchanged by the clamp, which is every historical range; only a forward
   * window moves, and it moves to the last day there is evidence for.
   *
   * With no date filter at all the previous expression stands untouched, rather
   * than being clamped a day back to the last actual - that path was not the
   * defect and nothing is gained by disturbing it.
   */
  const selected = filters?.dateTo ? String(filters.dateTo).slice(0, 10) : null
  const asAt = clampAsAt(selected, cube.lastActualDate()) ?? new Date().toISOString().slice(0, 10)

  /*
   * Whose issuing dates the ladder, from 5 Nov 2026.
   *
   * A page that pins a real production site asks about THAT SITE - "how many
   * days since CK/CPU last issued this article" - because the warehouse never
   * handles what those sites make, and dating it from the warehouse marked the
   * whole page Never shipped.
   *
   * Keyed on the page's own pin, so Stock Article (no pin) and the Unclassified
   * page (pinned to a label that is not a site) both keep the warehouse ladder
   * untouched. `SITE_COST_CENTRES` has an entry only for the three real sites,
   * which is what makes that distinction without naming the pages here.
   */
  /*
   * The departmental pin dates the ladder too - fixed 21 Nov 2026.
   *
   * This read `prodSources` alone, which Production and Swish Bakery stopped
   * sending on 18 Nov when they moved to `lockResponsibility`. So both pages
   * silently fell back to the WAREHOUSE ladder - the exact fault the 5 Nov
   * change fixed - and every PA article the warehouse never handles read
   * "Never shipped".
   *
   * Both pins are consulted now. `SOURCE_FOR_DEPARTMENT` is the bridge: the
   * departments that own a production site map to that site, and the ones
   * that do not - Central Warehouse, Others - map to nothing and keep the
   * warehouse ladder, which is correct for them.
   */
  const pinned = [
    ...(filters?.prodSources ?? []),
    ...(filters?.responsibility ?? []).map((d) => SOURCE_FOR_DEPARTMENT.get(d)).filter(Boolean),
  ]
  const sites = [...new Set(pinned)].flatMap((s) => SITE_COST_CENTRES.get(s) ?? [])
  const classes = sites.length
    ? await classifySiteArticles({ asAt, sites }).catch(() => null)
    : await classifyArticles({ asAt }).catch(() => new Map())

  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article || !classes) {
      r.Status = null
      r.Days_Idle = null
    } else {
      const c = classes.get(article) ?? classifyOne(null, asAt)
      r.Status = statusOf(c.status)?.label ?? null
      r.Days_Idle = c.daysIdle
    }
  }

  const wanted = (filters?.statuses ?? []).filter(Boolean)
  if (!wanted.length) return rows
  const keep = new Set(wanted)
  return rows.filter((r) => r.Status && keep.has(r.Status))
}

/**
 * What the shops are holding, and what the next shipment ought to be.
 *
 * Added beside the warehouse columns rather than folded into them: the forecast
 * says what the shops will need, this says what they already have, and the two
 * are different questions that a single number cannot answer. Nothing here
 * changes WH forecast — see the note at the top of `insights/storeStock.js` for
 * the backtest that settled that.
 *
 * Silent under the same filters that blank the warehouse forecast. Stock can be
 * read per shop, but the forecast beside it cannot be split that way, so a
 * branch-filtered cover figure would divide this branch's stock by every
 * branch's demand.
 */
/*
 * Store inventory is withheld again, asked for on 14 Sep 2026.
 *
 * On for a day. The posting gap never closed: store closing stock rose on 58 of
 * the 60 days to 13 Sep, never fell in September, and ended 28.8% above where
 * the month started, with 5.9% of articles carrying a negative book balance at
 * the last month end. A stock level that only ever rises is not a stock level,
 * so the fields do not go into the response at all rather than being hidden in
 * the browser one network tab away.
 *
 * Set WH_STORE_COLUMNS=1 to bring them back. Admin-only regardless — the
 * `admin` check below is the real gate. Warehouse stock is a separate switch
 * and is unaffected.
 */
const STORE_COLUMNS_ON = process.env.WH_STORE_COLUMNS === '1'

/*
 * Warehouse stock gets its own switch, because it is its own data quality story.
 *
 * The store figures are behind a switch because the inventory model stopped
 * posting sales depletion. That gap does not reach the warehouse locations:
 * measured 14 Sep 2026, warehouse closing stock rose on 29 of the previous
 * sixty days and fell on 31, with no negative balances anywhere. Tying the two
 * together would have meant switching off a sound set of columns the next time
 * the store ones had to go.
 */
const WH_STOCK_COLUMNS_ON = process.env.WH_WAREHOUSE_STOCK !== '0'

/*
 * Store SOH is back on its own, asked for on 15 Sep 2026.
 *
 * Just the stock level. Stock cover and SOH status are derived from it and
 * stayed off: both divide by a monthly forecast, and the stock figure they
 * divide is the one with the data problem below, so a level somebody can see
 * and judge is useful where a ratio built on it is not.
 *
 * The data caveat has not gone away. Measured 13 Sep 2026, store closing stock
 * rose on 58 of the previous 60 days and never fell once in September, ending
 * 28.8% above where the month started, because the inventory model stopped
 * posting sales depletion on 1 September. So this column reads roughly double
 * the real holding. It is shown because seeing it is better than a blank, not
 * because it is right.
 *
 * WH_STORE_SOH=0 withholds it. WH_STORE_COLUMNS=1 brings cover and status back.
 */
const STORE_SOH_ON = process.env.WH_STORE_SOH !== '0'

// Store DTL divides Store SOH, so it is withheld by the same switch. Showing a
// ratio whose numerator the page is not allowed to show would be worse than
// showing neither.
const STORE_SOH_FIELDS = ['Store_SOH', 'Store_DTL']
const STORE_DERIVED_FIELDS = ['Stock_Cover', 'SOH_Status']
// The two reading dates go with the figures they caption. Left behind when the
// columns are withheld they would describe a column that is not there, and say
// which day an article last held stock to a caller not allowed to see how much.
const WAREHOUSE_ONLY_FIELDS = [
  'WH_Opening_SOH',
  'WH_Closing_SOH',
  'WH_Opening_Read_On',
  'WH_Closing_Read_On',
]

/*
 * Replenishment is off, asked for on 14 Sep 2026.
 *
 * "Required" and "Shipment" were the two columns that told somebody what to do
 * rather than what happened, and they are not wanted on the page. Nothing is
 * deleted - `stockColumnsFor` still works them out and the backtest behind them
 * still stands - but the fields no longer reach the browser. Set
 * WH_REPL_COLUMNS=1 to bring them back.
 *
 * Worth knowing what goes with them: Shipment carried the one signal that was
 * not a quantity, "Supply constraint", which flagged an article the warehouse
 * itself had none of. WH opening and WH closing now show that directly.
 */
const REPL_COLUMNS_ON = process.env.WH_REPL_COLUMNS === '1'

/*
 * Pending PO value, on its own switch like the other two blocks.
 *
 * Set WH_OPEN_PO=0 to withhold it. It reads a different table from the stock
 * columns and carries its own reconciliation caveat, so it is switched
 * separately from both of them.
 */
const OPEN_PO_COLUMN_ON = process.env.WH_OPEN_PO !== '0'

/*
 * Safety stock, on its own switch. WH_SAFETY_STOCK=0 withholds it.
 *
 * Two columns from one source: the policy as the planning sheet writes it, and
 * the quantity that policy implies at the window's own rate. See
 * `insights/replanPlanning.js` for why it is not one column.
 */
const SAFETY_STOCK_ON = process.env.WH_SAFETY_STOCK !== '0'
const REPLENISHMENT_FIELDS = ['Required_Shipment', 'Shipment_Status']

/*
 * What is outstanding with suppliers, beside the warehouse stock columns.
 *
 * Asked for on 14 Sep 2026. Wraps `withStoreStock` rather than joining it: the
 * open-PO book takes no window and no brand, so folding it into a function
 * keyed on both would have cached one copy per window of a figure that is the
 * same in every one. See `insights/openPo.js` for why the dashboard's own
 * measure could not be used, and for the reconciliation gap that comes with it.
 *
 * Guarded exactly as the stock columns are, so nobody gains sight of something
 * they could not already see: admin only, and silent under the grains that make
 * a warehouse-wide figure meaningless on a row.
 */
/*
 * Planning policy per article: safety stock, lead time, delivery frequency.
 *
 * Asked for on 16 Sep 2026. Keyed on the article number, one row per article in
 * the source, so this is a lookup rather than an aggregation. All three come
 * from one row of one sheet, so they are stamped in one pass.
 *
 * The quantity needs the window's length, which is why this takes `filters`
 * where the open-PO stamp beside it does not: a policy of 15 days is a
 * different number of units over a week than over a quarter.
 */
async function withSafetyStock(rows, filters, grain, admin) {
  if (!SAFETY_STOCK_ON || !admin) return rows
  if (grain.date || grain.location) return rows

  /*
   * Two lookups, both window-independent, fetched together.
   *
   * `warehouseStockNow` is the warehouse balance as the feed last knew it, and
   * it is here rather than beside the opening and closing columns because it
   * answers a different question - see the note on the function itself. The
   * planning table below Article Detail needs it for DTL; nothing already on
   * the page can stand in for it.
   */
  const [held, now, whOf] = await Promise.all([
    safetyStockByArticle().catch((err) => {
      console.warn(`  [safety-stock] ${err.message.slice(0, 90)}`)
      return null
    }),
    warehouseStockNow().catch((err) => {
      console.warn(`  [wh-stock-now] ${err.message.slice(0, 90)}`)
      return null
    }),
    // Same query as the policy above, read once - see `insights/replanPlanning.js`.
    warehouseByArticle().catch(() => null),
  ])
  if (!held) return rows

  const windowDays =
    filters?.dateFrom && filters?.dateTo
      ? Math.max(
          1,
          Math.round(
            (Date.parse(`${filters.dateTo}T00:00:00Z`) - Date.parse(`${filters.dateFrom}T00:00:00Z`)) /
              86_400_000
          ) + 1
        )
      : null

  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    /*
     * On the row carrying the warehouse figures, and only that one - the same
     * rule the stock and open-PO stamps follow. A per-article policy repeated
     * on every recipe line would be counted once per recipe by any total.
     */
    const carries =
      (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) ||
      (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined)
    if (!article || !carries) return r

    /*
     * The current warehouse balance is stamped even for an article with no
     * planning row, because DTL can be answered without a policy - stock and a
     * forecast are enough - and a blank there would read as "no stock".
     */
    const nowSoh = now?.soh?.has(article) ? now.soh.get(article) : null
    /*
     * The day THIS article's balance was read. The feed's own last day for most
     * articles, and an earlier one for an article that has run out - the feed
     * stops writing rows at nil, so its last reading is the day it emptied. Only
     * stamped when the two differ, so the column shows a date exactly where the
     * panel heading would otherwise be wrong about it.
     *
     * `WH_SOH_As_Of` stays the FEED's day. The planning panel builds its heading
     * from the first row that carries one, so making it per-article would caption
     * the whole table with one arbitrary article's reading date.
     */
    const readOn = now?.readOn?.get(article) ?? null
    const stock =
      nowSoh === null
        ? null
        : {
            WH_SOH_Now: nowSoh,
            WH_SOH_As_Of: now.asOf ?? null,
            WH_SOH_Read_On: readOn && now?.asOf && readOn !== now.asOf ? readOn : null,
          }

    /*
     * Warehouse ID, 30 Nov 2026: SPS V3's "Current WHS ID" for the article, on
     * the same row as the other planning stamps. Stamped with or without a
     * policy row; an article the sheet does not list gets nothing, and the
     * table shows a dash.
     */
    const wh = whOf?.get(articleKey(article))
    const whStamp = wh ? { Warehouse_ID: wh } : null

    const policy = held.get(article)
    if (!policy) return stock || whStamp ? { ...r, ...stock, ...whStamp } : r
    return {
      ...r,
      ...stock,
      ...whStamp,
      // All three as written in the sheet: "15", "NoNeed", "OnDemand", "3".
      Safety_Stock_Days: policy.ss.text,
      Safety_Stock_Qty: safetyStockQty(policy.ss.days, r.WH_Constant_Forecast_Qty, windowDays),
      Lead_Time_Days: policy.lead.text,
      Delivery_Freq: policy.freq.text,
      // Descriptive columns for the planning table, from the same sheet row.
      Supplier_Name: policy.supplier,
      Purchase_Unit: policy.purchaseUnit,
      Base_Unit: policy.baseUnit,
      // Article-level, per base unit. Never a menu-item cost - see the note in
      // `insights/replanPlanning.js` for why that is structurally impossible.
      Avg_Cost: policy.avgCost,
    }
  })
}

/**
 * What kind of thing each article is, and the slicer that filters on it.
 *
 * Stamps `Category` from the Inventory Control article master - see
 * `insights/articleCategory.js` for why a plain lookup is safe and what the
 * master does not cover.
 *
 * Unlike the warehouse stamps beside it, this goes on EVERY row rather than on
 * the one carrying the warehouse figures. Category is a property of the
 * article, not a quantity, so repeating it across an article's recipe lines
 * cannot be double-counted by a total - and the filter has to see it on every
 * row or it would drop the lines it did not stamp.
 *
 * Three ways a row gets its category:
 *
 *   the master has the article      -> whatever the master says
 *   a PA item, or a kitchen step    -> `Prepared`, because "we make this" is a
 *                                      real answer and a dash would read as
 *                                      missing data
 *   anything else                   -> null
 *
 * That last case is two articles out of 1,217. A bought-in article the master
 * has never heard of is genuinely uncategorised, and calling it Prepared would
 * be a guess dressed as a fact.
 *
 * Filtering happens here, after the stamp, because the category lives in a
 * different model from the rows and cannot be a predicate in the query that
 * fetched them. A row with no category matches no category filter, which is
 * what "uncategorised" should do.
 */
/**
 * Round the warehouse forecast up to whole standard packages, in place.
 *
 * Asked for on 21 Sep 2026. The figure on screen is now what you would order,
 * not what the engine predicted, for the articles that have a package size.
 *
 * WHAT IS PRESERVED, AND WHY IT HAD TO BE
 *
 * Rounding the forecast where it stands would have changed two things nobody
 * asked to change, silently:
 *
 *   WH ACC%       is scored by comparing the forecast with what the warehouse
 *                 actually issued. Scored against a figure deliberately lifted
 *                 to a pack boundary it no longer grades the forecast — it
 *                 grades the packaging.
 *   Replenishment per-day rate, days to last, required quantity and every
 *                 delivery date divide this number. A rounded-up rate empties
 *                 stock sooner on paper and pulls every delivery date earlier.
 *
 * So the original travels beside the rounded one as `WH_Forecast_Unrounded`,
 * and those two consumers read it instead. The displayed and summed figure is
 * the rounded one; the measurement is unchanged.
 *
 * `WH_Rounded` marks the rows this happened to, so a reader can tell at a
 * glance that a quantity is a package figure rather than a forecast, and so the
 * set can be listed or filtered later.
 *
 * Only on the row carrying the warehouse figures, the same rule `withOpenPo`
 * uses: an article is spread over one row per recipe group, and a per-article
 * quantity repeated on each of them would be counted once per recipe by any
 * total.
 *
 * Untouched — and therefore honestly blank — in three cases:
 *
 *   no entry in STD PKG          93.4% of forecast volume today
 *   a yield with no number       `PORTION`, `AS PER REQUEST`, blank
 *   a unit that cannot round it  193 GM against a forecast counted in Each
 */
async function withRoundedForecast(rows, admin) {
  if (!admin) return rows
  const packs = await packByArticle().catch((err) => {
    console.warn(`  [std-pkg] ${String(err.message).slice(0, 90)}`)
    return null
  })
  if (!packs) return rows

  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) return r

    const held = packs.get(article)
    if (!held) return r
    // The pack has to be able to round THIS article's unit. A weight cannot
    // round a count, and nothing in any model says what one portion weighs.
    if (!canRound(held.unit, r.BU)) return r

    const out = { ...r }
    let touched = false

    /*
     * The warehouse forecast, as before.
     *
     * Only on the row carrying it - an article is spread over one row per
     * recipe group, and a per-article quantity repeated on each would be
     * counted once per recipe by any total.
     */
    if (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined) {
      const rounded = roundToPack(r.WH_Constant_Forecast_Qty, held.pack)
      if (rounded !== null) {
        out.WH_Constant_Forecast_Qty = rounded
        // The engine's own figure, kept so accuracy and replenishment can go on
        // reading what was actually predicted.
        out.WH_Forecast_Unrounded = Number(r.WH_Constant_Forecast_Qty)
        touched = true
      }
    }

    /*
     * And the product-mix forecast, asked for on 27 Sep 2026.
     *
     * These are the PA rows of the STD PKG sheet - 517 of its 531 PA entries
     * are the CK ones this map already holds - and the reasoning is the same
     * one the warehouse column follows: a prep item is made in whole packs, so
     * a requirement of 10,656.33 kg against a 4 kg pack is really 2,664 packs,
     * which is 10,660 kg.
     *
     * Measured over 1-27 Sep before building it: 265 articles round, and the
     * total moves 452,391.60 -> 452,744.07, up 0.08%. Small, because a pack is
     * small next to a month of demand - it is the individual row that matters,
     * not the total.
     *
     * Unlike the warehouse figure this one sits on EVERY recipe row, because
     * the mix is per recipe line rather than per article. Each line is rounded
     * on its own: a line asking for 3.2 packs and another asking for 1.4 are
     * two orders, not one order of 4.6.
     */
    if (r.Component_Forecast_Qty !== null && r.Component_Forecast_Qty !== undefined) {
      const rounded = roundToPack(r.Component_Forecast_Qty, held.pack)
      if (rounded !== null) {
        out.Component_Forecast_Qty = rounded
        // Same contract as the warehouse side: the displayed and summed figure
        // is the rounded one, the MEASUREMENT is unchanged. Sales ACC% reads
        // this, so that it grades the forecast rather than the packaging.
        out.Component_Forecast_Unrounded = Number(r.Component_Forecast_Qty)
        touched = true
      }
    }

    if (!touched) return r
    return { ...out, WH_Rounded: true, Pack_Size: held.pack, Pack_Unit: held.unit }
  })
}

/**
 * Where each PA article is produced, and the filter that narrows to one site.
 *
 * Stamped on the row rather than queried per page, so the four production-source
 * pages, the CSV and the cards all read one classification - see
 * `productionSource.js` for how it is decided and what the audit settled.
 *
 * An article with no production evidence is `Unclassified` rather than blank: it
 * has a page of its own, and a blank would read as a fault instead of a gap.
 */
/**
 * What the production sites issued of each article, for the pages that make things.
 *
 * Separate from `Consumed_Qty`, which measures the Central Warehouse. A
 * prepared article never leaves the warehouse - it is made at the kitchen or
 * the bakery and issued from there - so the two answer different questions and
 * both are worth having. See `siteOutbound.js`.
 *
 * Blank rather than zero where nothing can be measured, exactly as the
 * warehouse column does: a zero against an article no site has ever issued
 * reads as a forecast that missed completely, when the truth is that this is
 * not where that article comes from.
 */
async function withSiteOutbound(rows, brand, filters, grain = {}, allDestinations = false) {
  // Split by branch there is nothing truthful to show - outbound names a brand,
  // not a shop - and the warehouse column makes the same call for the same
  // reason.
  if (grain.location) return rows.map((r) => ({ ...r, Site_Outbound_Qty: null }))

  /*
   * One page asks a different question - the YELO Factory, from 30 Sep 2026.
   *
   * Everywhere else the figure is "what this brand received", because it sits
   * beside that brand's forecast. The factory supplies other parts of the
   * business as well as branded shops, so a brand-scoped total made most of its
   * work invisible; there the question is "what did the factory send out".
   *
   * Read once per brand either way, and the all-destination total is not
   * brand-scoped - so on that page every brand's pass sees the same figure, and
   * the one-row-per-article anchor is what keeps it from being counted twice.
   */
  const byArticle = allDestinations
    ? await siteOutboundTotalByArticle(filters).catch(() => null)
    : await siteOutboundByArticle(brand.chain ?? brand.code, filters).catch(() => null)
  if (!byArticle) return rows.map((r) => ({ ...r, Site_Outbound_Qty: null }))

  /*
   * One row per article when the figure is not brand-scoped.
   *
   * The all-destination total is a company-wide number, so stamping it on every
   * row of an article received by two brands would count it twice in the totals
   * - the same trap the brand-scoped figure avoids by being different per row.
   */
  const claimedAll = new Set()

  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) return { ...r, Site_Outbound_Qty: null }
    if (allDestinations) {
      if (claimedAll.has(article)) return { ...r, Site_Outbound_Qty: null }
      claimedAll.add(article)
    }
    const held = byArticle.get(article)
    /*
     * Brand destinations only, confirmed 30 Sep 2026.
     *
     * The sites also send to FM, back to the Central Warehouse, and to each
     * other - 7.6% of their outbound over Mar-Aug, including the 2,189.8 of
     * `BBT BEEF FILLING DYNAMITE (PA)` that went from the Centeral Kitchen to
     * SWISH BAKERY. A destination-agnostic fallback for those was written and
     * then removed on request: a quantity has to belong to the brand whose
     * shops received it before it can sit beside that brand's forecast, and
     * blending the two meanings in one column would break the accuracy figures
     * built on it. Blank is the correct answer for a transfer that reached no
     * brand.
     */
    return { ...r, Site_Outbound_Qty: held === undefined ? null : held }
  })
}

/**
 * PM FORECAST ON THE STOP-AT-PA BASIS, for the shop-consumption comparison.
 *
 * ADDED 29 NOV 2026, after measuring October across all nine brands.
 *
 * WHAT WAS WRONG. `Component_Forecast_Qty` is the FULL recipe explosion - every
 * line at every level, `QTY BU x forecast sales`. Scored against what the shops
 * actually consumed, that is not a like-for-like comparison, and the measurement
 * is unambiguous (October 2026, PA articles, volume-weighted, the page's own
 * formula):
 *
 *                      full explosion     stop at PA
 *   BBT                      22.2%           93.6%
 *   YELO                     56.2%           90.8%
 *   all nine brands          52.8%           89.3%
 *
 * WHY. A shop consumes the PREPARED ARTICLE - it receives `Marinated BBT
 * Chicken tender (PA)` and books that against its stock count. The full
 * explosion keeps walking INTO that article's own recipe and asks for its raw
 * ingredients as well, which the shop never sees: those are consumed at the
 * kitchen. So the same food is counted at two levels on the forecast side and
 * at one on the consumption side, and the PA article's own requirement is left
 * looking far too small beside its real usage - BBT's marinated tender forecast
 * 16,583 against 210,023 consumed.
 *
 * This is the rule the business already approved on 22 Nov 2026 for Variance
 * Analysis ("include sub-recipe ingredients, but stop at prepared (PA)
 * articles"), and it was independently validated there against MC's own
 * Potential COS at 88.4%. The same rule, the same function - `level1ByArticle`
 * - now answers the same question on this page.
 *
 * NOTHING IS REPLACED. `Component_Forecast_Qty` keeps its column, its figure
 * and every page that reads it - Stock Article, Procurement and the supplier
 * integration are untouched. This is a SECOND forecast stamped beside it, so
 * the two bases can be compared row by row, which is what the brief asked for.
 *
 * WHOLE MONTHS ONLY. `level1ByArticle` falls back to a dated read otherwise,
 * and consumption is a whole-month figure in any case - there is nothing to
 * compare a part-month against.
 *
 * ONE ROW PER ARTICLE, like `Site_Forecast_Qty` beside it: a per-article
 * quantity repeated down recipe lines is a trap for every total that meets it.
 */
async function withPaScopeForecast(rows, brand, filters, grain = {}) {
  // Per brand, never per branch or per day: both are finer than this figure
  // is known, exactly as the consumption it is scored against.
  if (grain.location || grain.date) return rows.map((r) => ({ ...r, PM_Forecast_PA: null }))

  /*
   * FORECAST SALES ONLY. NEVER ACTUAL SALES - 29 Nov 2026, on instruction.
   *
   * This column is the forecast side of a forecast-vs-consumption comparison,
   * so the only quantity allowed into it is
   *
   *     forecast menu-item quantity x recipe QTY BU
   *
   * It previously fell back to `level1ByArticle` when no forecast could be
   * built. That function costs ACTUAL menu-item sales, so for the five brands
   * whose sales this app cannot read from Snowflake the column was showing a
   * reconciliation of what was sold under a heading that says "PM Forecast" -
   * 403,846 units, 26.8% of the scored weight for October 2026. It flattered
   * every accuracy figure that used it, and it is exactly the substitution the
   * business asked never to happen.
   *
   * There is no fallback now. A brand this app cannot forecast reports MISSING
   * COVERAGE, which is a true statement, rather than a number of the wrong
   * kind. `PM_Forecast_Basis` carries which it is so the page and any
   * downstream total can tell a forecast from an absence:
   *
   *     'forecast'  a genuine forecast - the only case carrying a quantity
   *     'none'      no forecast could be built; the quantity is null
   *
   * `countsTowardPm`/`level1ByArticle` remain in use elsewhere for the ACTUAL
   * theoretical figure, which is a legitimate and differently-labelled number.
   */
  /*
   * The units are Power BI's own methodology, reproduced over every PLU the
   * tills recorded (`insights/powerbiMethod.js`, 30 Nov 2026). The read of
   * `snowflakeSalesDaily` happens inside `pmForecastByArticle`'s async
   * producer, so its synchronous throw for a brand outside `SNOWFLAKE_SALES`
   * becomes a rejection and is caught there (the 30 Nov crash cannot return).
   */
  /*
   * ON THE PM THEORETICAL RULE - 2 Dec 2026, on request: "PM Forecast (PA)
   * should follow PM theoretical in Variance Analysis, with forecast sales
   * instead of actual". `pmForecastByArticle` costs the forecast units exactly
   * as `level1ByArticle` costs actual sales - captured MC recipes on proven
   * days, the recipe file stopped at PA on the rest, catering out - and, like
   * PM theoretical, never falls back to Power BI's own figures: the second
   * choice that used to sit here ([Component_Forecast_Qty]) carried Power BI's
   * PLU coverage, a fifth to a third of BBT's till sales.
   */
  const forecast = await pmForecastByArticle(brand.code, {
    from: filters?.dateFrom ?? null,
    to: filters?.dateTo ?? null,
  })
  const byArticle = forecast?.size ? forecast : null
  const basis = byArticle ? 'forecast' : 'none'

  if (!byArticle?.size) {
    console.warn(
      `  [pm-pa-fcst] ${brand.code}: no forecast coverage for ${filters?.dateFrom}..${filters?.dateTo}` +
        ` - the column is left blank rather than filled with actual sales`
    )
    return rows.map((r) => ({ ...r, PM_Forecast_PA: null, PM_Forecast_Basis: 'none' }))
  }

  const claimed = new Set()
  return rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (!article || claimed.has(article)) return { ...r, PM_Forecast_PA: null }
    const held = byArticle.get(article)
    // Absent means no counting line reaches this article - not a forecast of
    // zero, which would score it as a total miss against real consumption.
    if (held === undefined) return { ...r, PM_Forecast_PA: null }
    claimed.add(article)
    return { ...r, PM_Forecast_PA: held, PM_Forecast_Basis: basis }
  })
}

/**
 * PM THEORETICAL beside consumption, on Stock Article and the production pages -
 * 2 Dec 2026, on request. The very figure Variance Analysis (PM Historical
 * Reconciliation) shows - `level1ByArticle`: actual till sales x the recipe,
 * stopped at PA, catering out, captured MC recipes on proven days - so the
 * forecast, the theoretical and the consumption can be read as one chain:
 * forecast vs theoretical is the forecast's own error, theoretical vs
 * consumption is the store's variance.
 *
 * One row per article per brand, like the forecast and consumption beside it;
 * blank on a branch or day split, which is finer than consumption is known.
 * A failed read leaves the column blank - never another brand's or Power BI's
 * figure - exactly as Variance Analysis treats it.
 */
async function withPmTheoretical(rows, brand, filters, grain = {}, { includeCatering = false, allLevels = false } = {}) {
  // A branch filter too (2 Dec 2026): PM theoretical is a brand figure, and beside
  // one branch's forecast and consumption it would read as that branch's.
  if (grain.location || grain.date || filters?.locations?.length) return rows.map((r) => ({ ...r, PM_Theoretical: null }))
  const byArticle = await level1ByArticle(brand.code, {
    from: filters?.dateFrom ?? null,
    to: filters?.dateTo ?? null,
    // Stock Article (2 Dec 2026): catering counted, as its consumption is - and
    // every recipe level, through PA articles, as its consumption now is.
    includeCatering,
    allLevels,
  }).catch(() => null)
  if (!byArticle?.size) return rows.map((r) => ({ ...r, PM_Theoretical: null }))
  const claimed = new Set()
  return rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (!article || claimed.has(article) || !byArticle.has(article)) return { ...r, PM_Theoretical: null }
    claimed.add(article)
    return { ...r, PM_Theoretical: byArticle.get(article) }
  })
}

/**
 * Stock Article's RAW Level-1 PM forecast, stamped once per article per brand
 * as `PM_Forecast_L1` - 1 Dec 2026. Brand level only, like the consumption it
 * is compared with, so a branch or day split leaves it blank.
 */
async function withRawL1Forecast(rows, brand, filters, grain = {}, { wait = false } = {}) {
  if (grain.date) return rows.map((r) => ({ ...r, PM_Forecast_L1: null }))
  /*
   * Not allowed to hold the page. A cold build reads Snowflake and MC and
   * takes 40-130s a brand (measured 1 Dec 2026), so after 20s the rows go out
   * without it and the build finishes into its 6-hour cache for the next load.
   */
  const building = rawL1ForecastByArticle(brand.code, {
    from: filters?.dateFrom ?? null,
    to: filters?.dateTo ?? null,
  })
  const PENDING = Symbol('pending')
  // A background rebuild (replay, or a kept answer refreshed behind a reader)
  // has nobody waiting, so it waits for the column - otherwise it could never
  // leave a whole answer behind for the next reader.
  const byArticle = wait
    ? await building
    : await Promise.race([building, new Promise((resolve) => setTimeout(() => resolve(PENDING), 20_000).unref?.())])
  // Still building: say so, so the page shows it and asks again shortly.
  if (byArticle === PENDING) return rows.map((r) => ({ ...r, PM_Forecast_L1: null, PM_Forecast_L1_Pending: true }))
  if (!byArticle?.size) return rows.map((r) => ({ ...r, PM_Forecast_L1: null }))
  /*
   * THE LOCATION FILTER - 2 Dec 2026 (reported: one branch picked, Product mix
   * showed that branch and PM Forecast (store) still showed the whole brand).
   * Only the picked branches' forecasts count, summed per article.
   */
  const picked = filters?.locations?.length ? new Set(filters.locations.map((l) => toFoodics(brand.code, l))) : null
  const branches = picked
    ? new Map([...(byArticle.byBranch ?? [])].filter(([, b]) => picked.has(toFoodics(brand.code, b.loc))))
    : byArticle.byBranch
  if (grain.location) return stampRawL1ByBranch(rows, brand, branches)
  if (picked) return stampRawL1Picked(rows, branches)
  /*
   * PM_Forecast_L1 is the forecast from forecast sales and recipes ALONE
   * (2 Dec 2026). The usage adjustment rides beside it - its factor and the
   * adjusted figure - and is null where it could not be measured, so it can
   * never stand in for, or hide, the original forecast.
   */
  const claimed = new Set()
  const none = { PM_Forecast_L1: null, PM_Forecast_L1_Adj: null, PM_Usage_Factor: null }
  return rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (!article || claimed.has(article) || !byArticle.has(article)) return { ...r, ...none }
    claimed.add(article)
    const u = byArticle.usage?.get(article)
    return {
      ...r,
      PM_Forecast_L1: byArticle.get(article),
      PM_Forecast_L1_Adj: u?.adjusted ?? null,
      PM_Usage_Factor: u?.factor ?? null,
    }
  })
}

/**
 * PM Forecast (store) BY BRANCH - 2 Dec 2026, on request.
 *
 * One figure per article per branch, on that article's first row at that
 * branch (matched on the forecast's own outlet code, `toFoodics`). A branch
 * the forecast covers but the Product mix has no row for - and BBT and YELO,
 * whose Product mix carries no branch at all - gets a row of its own, copied
 * from the article's descriptive columns with every quantity left empty, so a
 * branch's forecast is never lost for want of a row to sit on. An article the
 * page has no row for anywhere is left out, as at brand level.
 */
/** The picked branches summed per article, stamped once per article like the brand figure. */
function stampRawL1Picked(rows, branches) {
  const none = { PM_Forecast_L1: null, PM_Forecast_L1_Adj: null, PM_Usage_Factor: null }
  const sum = new Map() // article -> { qty, adj, allAdj }
  for (const [, { forecast, usage }] of branches ?? []) {
    for (const [a, q] of forecast) {
      const h = sum.get(a) ?? { qty: 0, adj: 0, allAdj: true }
      h.qty += q
      const adj = usage?.get(a)?.adjusted
      if (adj === null || adj === undefined) h.allAdj = false
      else h.adj += adj
      sum.set(a, h)
    }
  }
  const claimed = new Set()
  return rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    const h = article ? sum.get(article) : undefined
    if (!h || claimed.has(article)) return { ...r, ...none }
    claimed.add(article)
    // Adjusted only where every picked branch has a factor, so it never mixes adjusted and raw.
    const adj = h.allAdj ? h.adj : null
    return { ...r, PM_Forecast_L1: h.qty, PM_Forecast_L1_Adj: adj, PM_Usage_Factor: adj === null || !h.qty ? null : adj / h.qty }
  })
}

const DESCRIPTIVE = ['CHAINID', 'Source', 'Recipe Group', 'Item', 'Node Type', 'Category', 'BU', 'Item No.', 'WH_Rounded', 'Pack_Size', 'Pack_Unit']
function stampRawL1ByBranch(rows, brand, byBranch) {
  const none = { PM_Forecast_L1: null, PM_Forecast_L1_Adj: null, PM_Usage_Factor: null }
  if (!byBranch?.size) return rows.map((r) => ({ ...r, ...none }))
  const locKey = (v) => toFoodics(brand.code, v)
  const want = new Map() // `article|loc` -> { qty, usage }
  for (const [, { loc, forecast, usage }] of byBranch) {
    const l = locKey(loc)
    for (const [a, q] of forecast) want.set(`${a}|${l}`, { qty: q, usage: usage?.get(a) })
  }
  const template = new Map()
  const placed = new Set()
  const out = rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (article && !template.has(article)) template.set(article, r)
    const loc = String(r.LocationID ?? '').trim()
    const k = `${article}|${loc ? locKey(loc) : ''}`
    const w = article && loc ? want.get(k) : undefined
    if (!w || placed.has(k)) return { ...r, ...none }
    placed.add(k)
    return { ...r, PM_Forecast_L1: w.qty, PM_Forecast_L1_Adj: w.usage?.adjusted ?? null, PM_Usage_Factor: w.usage?.factor ?? null }
  })
  for (const [k, w] of want) {
    if (placed.has(k)) continue
    const cut = k.lastIndexOf('|')
    const t = template.get(k.slice(0, cut))
    if (!t) continue
    const row = {}
    for (const c of DESCRIPTIVE) if (c in t) row[c] = t[c]
    out.push({
      ...row,
      LocationID: k.slice(cut + 1),
      PM_Forecast_L1: w.qty,
      PM_Forecast_L1_Adj: w.usage?.adjusted ?? null,
      PM_Usage_Factor: w.usage?.factor ?? null,
    })
  }
  return out
}

/**
 * The PA forecast built from site history, beside the recipe explosion.
 *
 * A SECOND forecast, not a replacement: `Component_Forecast_Qty` is untouched
 * and keeps its column, so the two can be compared row by row. Asked for on
 * 29 Sep 2026 after the backtest in `siteForecast.js` measured this at 85.3%
 * per article against the explosion's 64.8%.
 *
 * Stamped on ONE row per article, unlike `Site_Outbound_Qty` above.
 *
 * That difference is deliberate and hard won. Site outbound repeats the same
 * per-article figure on every recipe line, which made its totals row count one
 * article once per recipe and forced the Actual ACC% column to be scored per
 * article instead of per row. A per-article quantity repeated down recipe lines
 * is a trap for every total that meets it, so this figure is put where the
 * warehouse quantities already sit: on the article's anchor row, blank on the
 * rest, where blank means "counted on another line" rather than zero.
 *
 * The anchor is the article's first row in the set. There is no warehouse
 * figure to hang it on - that is the whole reason this forecast exists - and the
 * first row is deterministic within one response, which is all that is needed
 * for a total to be right.
 */
async function withSiteForecast(rows, brand, filters, grain = {}, allDestinations = false) {
  // Per brand, never per branch - the same rule the quantity above follows, and
  // for the same reason: both halves of the rate are brand-level facts.
  if (grain.location) return rows.map((r) => ({ ...r, Site_Forecast_Qty: null }))

  /*
   * The factory page asks the destination-agnostic question here too.
   *
   * Its Outbound column already does - and leaving the forecast brand-scoped
   * left the two columns measuring different populations, so Outbound showed
   * 26,202 units and Forecast showed nothing. The pair has to come from the
   * same evidence or the Acc% between them means nothing.
   */
  const byArticle = allDestinations
    ? await siteForecastAllDestinations(filters).catch((err) => {
        console.warn(`  [site-forecast-all] ${brand.code}: ${String(err.message).slice(0, 90)}`)
        return null
      })
    : await siteForecastFor(brand.chain ?? brand.code, filters).catch((err) => {
    console.warn(`  [site-forecast] ${brand.code}: ${String(err.message).slice(0, 90)}`)
        return null
      })
  if (!byArticle?.size) return rows.map((r) => ({ ...r, Site_Forecast_Qty: null }))

  const claimed = new Set()
  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article || claimed.has(article)) return { ...r, Site_Forecast_Qty: null }
    const held = byArticle.get(article)
    // Absent from the model means no site history to forecast from, which is
    // not the same as a forecast of zero - the column says so with a dash.
    if (held === undefined) return { ...r, Site_Forecast_Qty: null }
    claimed.add(article)
    return { ...r, Site_Forecast_Qty: held }
  })
}

/**
 * Which production source each of the per-site pages stands for.
 *
 * The client pins these through `lockProdSource`; this is the server's own copy
 * so a grant can be turned into a data restriction without trusting the
 * request to say which page it came from.
 */
/*
 * Production and Swish Bakery left this map on 18 Nov 2026.
 *
 * They are pinned by DEPARTMENT now, not by production source - see
 * `RESPONSIBILITY_BY_PAGE` below, which enforces their grants instead. Leaving
 * them here as well would have been worse than redundant: a `Prod_Source` pin
 * drops every row the new rule admits on other evidence, so the articles the
 * kitchen BUYS (Prod_Source `Unclassified`) would have been filtered out again
 * one step earlier, and the page would have looked unchanged.
 *
 * The YELO Factory and Unclassified pages are deliberately untouched and still
 * work exactly as before.
 */
const SOURCE_BY_PAGE = {
  'src-factory': SOURCE.FACTORY,
  'src-none': UNCLASSIFIED,
}

/**
 * The production sources this account may see at all, or null for every one.
 *
 * A page grant has to be a DATA restriction and not just a hidden tab. All six
 * pages on this route share one endpoint, and the source they show is pinned by
 * the CLIENT - so an account granted only `src-bakery` could ask for the
 * kitchen's rows by changing one field in the request, and be answered. The
 * rail would have looked restricted and the API would not have been.
 *
 * Null - no restriction - for an unrestricted account, and for anyone holding
 * Stock Article or Production, because those pages legitimately span every
 * source. Only an account whose access is limited to the per-site pages is
 * narrowed, and then to exactly the sites it was granted.
 */
function allowedProdSources(user) {
  const allowed = allowedPages(user)
  if (!allowed) return null
  if (allowed.includes('component') || allowed.includes('madeinhouse')) return null
  /*
   * A grant that includes a DEPARTMENT page is not narrowed here at all -
   * fixed 21 Nov 2026.
   *
   * `src-ck` and `src-bakery` left `SOURCE_BY_PAGE` on 18 Nov when they moved
   * to the departmental pin, and this function was not updated with it. An
   * account granted `src-ck` + `src-factory` therefore resolved to
   * `['YELO Factory']` - the Factory alone - and `withProductionSource`
   * emptied the Production tab before `withResponsibility` ever ran.
   *
   * Those pages are restricted by `allowedResponsibilities` instead, so this
   * returns null for them and lets that do its job. Returning null is not a
   * hole: the responsibility filter is the restriction, and it is applied in
   * the same pipeline a few steps later.
   */
  if (allowed.some((p) => RESPONSIBILITY_BY_PAGE[p])) return null
  const list = allowed.map((p) => SOURCE_BY_PAGE[p]).filter(Boolean)
  return list.length ? list : null
}

async function withProductionSource(rows, filters, user) {
  const map = await productionSourceByArticle().catch((err) => {
    console.warn(`  [production-source] ${String(err.message).slice(0, 90)}`)
    return null
  })
  if (!map) return rows

  const asked = filters?.prodSources?.length ? filters.prodSources.map((v) => String(v)) : null
  const permitted = allowedProdSources(user)

  /*
   * The grant wins over the request, and narrows it rather than replacing it.
   *
   * With a restriction in force, a request for something outside it is reduced
   * to the overlap - which for a single-site account is either its own site or
   * nothing. Asking for nothing in particular gets exactly its own sites.
   */
  const effective = permitted
    ? asked
      ? asked.filter((v) => permitted.includes(v))
      : permitted
    : asked

  const wanted = effective?.length ? new Set(effective) : permitted ? new Set() : null

  /*
   * Whether a PREP row may stay on the pages this request resolved to.
   *
   * Worked out once rather than per row: it depends only on `wanted`.
   */
  const keepPrep = prepSurvives(wanted)

  const out = []
  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    const source = (article && map.get(article)) || UNCLASSIFIED
    if (wanted && !wanted.has(source)) {
      /*
       * PREP survives the pin on the Kitchen and Bakery pages - 3 Nov 2026.
       *
       * A prep step has no article number in any model, so it can never resolve
       * to a site and always lands on `Unclassified`; the pin then dropped
       * every one of them from the three site pages, and they were visible only
       * on the admin-only Unclassified page. Power BI shows them because it
       * groups by recipe group and item NAME, which needs no article number.
       *
       * Tested on `Node Type`, deliberately NOT on a blank article number: a PA
       * row that is missing its number is a data fault and must keep being
       * dropped, rather than being quietly rescued by the same rule.
       *
       * The row keeps `Prod_Source: 'Unclassified'` below, because this is an
       * exemption and not an attribution - see `PREP_SOURCES`.
       */
      if (!(keepPrep && isPrepRow(r))) continue
    }
    /*
     * `__unattributed` has done its work by now - the brand stamp happens
     * inside the fan-out, this runs after the merge - so it is dropped rather
     * than shipped to the browser and into the CSV.
     */
    const { __unattributed, ...rest } = r
    out.push({ ...rest, Prod_Source: source })
  }
  return out
}

/**
 * Which department each of the four supply-chain pages stands for.
 *
 * The client pins these through `lockResponsibility`; this is the server's own
 * copy, for the same reason `SOURCE_BY_PAGE` is - so a page grant becomes a
 * data restriction without the request being trusted to say where it came from.
 */
/**
 * The production site a department's own output is classified under.
 *
 * The bridge between the two pins, used wherever code that predates
 * `lockResponsibility` still asks "which site is this page about" - the status
 * ladder and the site-page pre-fan pass. Central Warehouse and Others are
 * deliberately absent: neither is a production site, and both should keep the
 * warehouse behaviour they had.
 */
const SOURCE_FOR_DEPARTMENT = new Map([
  [DEPARTMENT.CK, SOURCE.CK],
  [DEPARTMENT.BAKERY, SOURCE.BAKERY],
])

const RESPONSIBILITY_BY_PAGE = {
  component: DEPARTMENT.WAREHOUSE,
  'src-ck': DEPARTMENT.CK,
  'src-bakery': DEPARTMENT.BAKERY,
  'src-others': DEPARTMENT.OTHERS,
}

/*
 * Pages that legitimately span every department, and so lift the restriction.
 *
 * The same carve-out `allowedProdSources` makes for Stock Article and
 * Production, and for the same reason: Procurement is the whole buying list
 * laid out for ordering and the Consumption page reconciles against Oracle
 * across sites, so narrowing either to one department would answer a different
 * question rather than enforce a boundary. Neither is grantable to a
 * single-site account today.
 */
const SPANS_DEPARTMENTS = ['procurement', 'consumption', 'madeinhouse']

/**
 * The departments this account may see at all, or null for every one.
 *
 * MANDATORY, and the reason is the one `allowedProdSources` already gives: all
 * of these pages share one endpoint and the department is pinned by the CLIENT,
 * so an account granted only `src-bakery` could ask for the kitchen's rows by
 * editing one field. The rail would look restricted and the API would not be.
 *
 * Unlike the production-source rule, holding Stock Article does NOT lift the
 * restriction: under the responsibility model Stock Article is itself one
 * department's page rather than a view across every source, so an account with
 * it is narrowed to the warehouse exactly as a bakery account is to the bakery.
 */
function allowedResponsibilities(user) {
  const allowed = allowedPages(user)
  if (!allowed) return null
  if (allowed.some((p) => SPANS_DEPARTMENTS.includes(p))) return null
  const list = allowed.map((p) => RESPONSIBILITY_BY_PAGE[p]).filter(Boolean)
  return list.length ? [...new Set(list)] : null
}

/**
 * Keep only the rows the pinned department is responsible for.
 *
 * Runs after `withProductionSource`, which has already stamped `Prod_Source`
 * and dropped nothing unless an old-style pin asked it to - the YELO Factory
 * and Unclassified pages still use that mechanism and are untouched here.
 *
 * The three inputs are all already in flight by this point in the request:
 * `warehouseSuppliedArticles` backs the Supply column, `productionSourceByArticle`
 * backs Prod_Source, and the purchase destinations are one cached read per
 * month. A failure of any of them leaves the rows alone rather than emptying a
 * page - a missing classification is not evidence that nobody is responsible.
 */
async function withResponsibility(rows, filters, user) {
  const asked = filters?.responsibility?.length
    ? filters.responsibility.map((v) => String(v)).filter((v) => DEPARTMENTS.includes(v))
    : null
  const permitted = allowedResponsibilities(user)
  if (!asked && !permitted) return rows

  /*
   * The grant wins over the request and narrows it, never replaces it - the
   * same rule `withProductionSource` applies. A request outside the grant is
   * reduced to the overlap, which for a single-department account is either its
   * own department or nothing.
   */
  const effective = permitted ? (asked ? asked.filter((v) => permitted.includes(v)) : permitted) : asked
  const wanted = effective?.length ? new Set(effective) : permitted ? new Set() : null
  if (!wanted) return rows

  const [whSupplied, prodSource, purchases, transfers, receipts] = await Promise.all([
    warehouseSuppliedArticles().catch(() => null),
    productionSourceByArticle().catch(() => null),
    purchasesByArticle().catch(() => null),
    transfersByArticle().catch(() => null),
    /*
     * Deliberately absent from `missing` below. The other four decide which
     * rows a page holds, so losing one is a degraded classification worth
     * warning about; this one only decides whether a direction cell says
     * Inbound. Failing it leaves the column reading as it did before 28 Nov,
     * which is a smaller wrong answer than an unfiltered or empty page.
     */
    receiptsByArticle().catch(() => null),
  ])
  /*
   * ANY missing lookup is a degraded classification, not just all three.
   *
   * This used to bail only when ALL of them failed. With `whSupplied` alone
   * unavailable - the Power BI read refused AND the cube fallback down - no
   * row could be claimed by the Central Warehouse, so every row fell through
   * to Others and Stock Article rendered EMPTY, with no error on screen. An
   * empty page reads as "there is no data", which is the most expensive thing
   * a failure can say.
   *
   * What to do about it depends on what the pin is FOR, and the two cases are
   * genuinely different:
   *
   *   a page pin only (no grant restriction) - showing an unfiltered page is
   *   wrong but visible, and a reader can see there is too much. Showing
   *   nothing is wrong and invisible. So the rows go through unfiltered.
   *
   *   a grant in force - this is the data restriction standing between an
   *   account and another department's rows, and a transient outage must not
   *   open it. The filter stays on, which may leave the page short, and the
   *   warning names the lookup that failed so the cause is findable.
   */
  const missing = [
    !whSupplied && 'warehouse supply',
    !prodSource && 'production source',
    !purchases && 'purchase destinations',
    !transfers && 'transfer directions',
  ].filter(Boolean)

  if (missing.length) {
    const why = missing.join(', ')
    if (!permitted) {
      console.warn(`  [responsibility] ${why} unavailable — rows left unfiltered`)
      return rows
    }
    console.warn(
      `  [responsibility] ${why} unavailable — the grant restriction stays on, so this page may be short`
    )
  }

  /*
   * The Path column is narrowed to this department's own legs - but only where
   * the page is pinned to ONE department, because with two there is no single
   * site whose legs the reader is here to see. See `pathsForDepartment` for why
   * the column needs this at all: it reports the latest movement in the reader's
   * date range, while membership is a responsibility that has no date range, so
   * the two disagree constantly and the disagreement reads as a leaking filter.
   */
  const only = wanted.size === 1 ? [...wanted][0] : null

  /*
   * Which directions the reader asked for, if any.
   *
   * A row with no direction at all - the facility neither sent nor received
   * it, which is normal for something it only buys or only makes - is NOT
   * dropped by an Inbound or Outbound filter. The filter narrows to a
   * direction; it does not assert that everything has one.
   */
  const askedDirections = filters?.transferTypes?.length
    ? new Set(filters.transferTypes.map((v) => String(v)))
    : null

  /*
   * ONE DIRECTION SELECTED IS A DIFFERENT REQUEST - 28 Nov 2026, on request.
   *
   * "when inbound filtered, show all articles transferred inbound... show only
   * inbound path and inbound transaction type."
   *
   * Asking for Inbound ALONE is not a narrowing of the row set, it is a choice
   * of which half of the row to look at. So the row is rebuilt from the latest
   * movement on that side: the direction reads `Inbound` rather than `Inbound +
   * Outbound`, the Path is that movement's path, the Transaction Type is that
   * movement's channel, and the opposite counterparty column is left empty
   * because it describes the half the reader just filtered away.
   *
   * Both directions selected is the whole picture again, and goes down the
   * unchanged path below.
   */
  const oneSide =
    only && askedDirections?.size === 1 && DIRECTIONS.includes([...askedDirections][0])
      ? [...askedDirections][0]
      : null

  /*
   * The movements behind that choice, over the READER'S window.
   *
   * Already in flight - `withOrderingChannel` awaited the same cached promise
   * a few steps earlier in this pipeline - so this joins it rather than asking
   * Power BI a second time.
   */
  /*
   * FETCHED WHENEVER A DEPARTMENT IS PINNED, not only when a direction is
   * filtered - 5 Dec 2026.
   *
   * It used to be read only for `oneSide`, which is why the Path column was
   * right under an Inbound filter and wrong without one. Same cached promise
   * either way, so this costs nothing: `withOrderingChannel` has already
   * awaited it a few steps earlier in this pipeline.
   */
  const legs = only
    ? await channelsForWindow(filters?.dateFrom ?? null, filters?.dateTo ?? null).catch((err) => {
        console.warn(`  [direction] legs unavailable: ${String(err.message).slice(0, 90)}`)
        return null
      })
    : null

  const out = []
  for (const r of rows) {
    const departments = departmentsForRow({
      article: r['Item No.'],
      nodeType: r['Node Type'],
      whSupplied,
      prodSource,
      purchases,
      transfers,
    })
    if (!rowBelongs(departments, wanted)) continue

    /*
     * The direction is relative to the PAGE'S facility, so it is only
     * meaningful where exactly one department is pinned. On an unpinned view
     * - Procurement, the merged report - "Inbound" would have no subject.
     */
    let direction = only ? transferTypeFor(r['Item No.'], only, transfers, receipts) : null

    /*
     * The side the reader asked for, if they asked for exactly one.
     *
     * No leg on that side means this article did not move that way in the
     * window, so the row GOES - unlike the two-direction case below, where a
     * row with no direction at all is deliberately kept. "Show all articles
     * transferred inbound" is a request for a list of articles that moved
     * inbound, and a row that moved neither way does not belong on it.
     *
     * A failed legs read is treated as "we could not tell", not as "nothing
     * moved", so the rows go through on the unfiltered path rather than the
     * page emptying over an outage.
     */
    /*
     * THIS DEPARTMENT'S OWN LATEST LEG, over the whole reader's window.
     *
     * 5 Dec 2026. Until today the unfiltered Path was the article's GLOBAL
     * latest movement, narrowed afterwards by `pathsForDepartment`. That is
     * wrong whenever a later movement elsewhere outranks this department's
     * own: an article received by the warehouse on the 5th and sent on to the
     * bakery on the 15th showed, on Stock Article for October,
     *
     *     No Central Warehouse movement in this window
     *
     * while two warehouse movements sat inside that very window. The sentence
     * was a claim about the WINDOW drawn from evidence about ONE DAY.
     *
     * `legFor` already answers this correctly and has done since 28 Nov - it
     * was simply only reachable with a direction filter applied. Both sides
     * are asked for here and the newer wins, so the cell shows the department's
     * most recent involvement whichever way the goods went. Path, Transaction
     * Type and Transfer Type are then all taken from that ONE leg, so the three
     * cells cannot describe different movements.
     *
     * A null on both sides means this department genuinely had no leg in the
     * window, and the fallback below prints the "No <department> movement"
     * line - which is now true when it appears.
     */
    let leg = null
    if (only && !oneSide && legs) {
      const mine = legs.get(String(r['Item No.'] ?? '').trim())?.legs
      const got = { in: legFor(mine, only, DIRECTION.IN), out: legFor(mine, only, DIRECTION.OUT) }
      const newer = (a, b) =>
        !a ? b : !b ? a : b.date > a.date || (b.date === a.date && (b.stamp ?? '') > (a.stamp ?? '')) ? b : a
      leg = newer(got.in, got.out)
      if (leg) {
        /*
         * THE DIRECTION DESCRIBES THE PATH BESIDE IT, NOT THE WINDOW.
         *
         * Corrected 5 Dec 2026, on request. It first read `Inbound + Outbound`
         * whenever the department had a leg each way in the window, which is a
         * true statement about the MONTH printed next to a Path naming ONE
         * movement: `Central Warehouse → SS` read `Inbound + Outbound`, and a
         * reader comparing the two cells could only conclude one was wrong.
         *
         * So it is read off the chosen leg. Same movement, described twice -
         * which is the rule the Path, Transaction Type and this column have
         * followed since the re-bin fix earlier today.
         *
         * `got.in === got.out` is the re-bin: one leg with this department at
         * both ends, so it satisfied both tests and is neither direction. It
         * stays blank and stays visible, as an internal movement should.
         *
         * `transferTypeFor` still answers the window-wide question for the
         * `Inbound From` / `Outbound To` columns, which are ABOUT the window.
         */
        direction =
          got.in === got.out ? null : leg === got.out ? DIRECTION.OUT : DIRECTION.IN
      }
    }
    if (oneSide && legs) {
      leg = legFor(legs.get(String(r['Item No.'] ?? '').trim())?.legs, only, oneSide)
      if (!leg) continue
      direction = oneSide
    } else if (askedDirections && direction) {
      // "Inbound + Outbound" satisfies either filter: it is one article that
      // did both, not a third kind of movement.
      const parts = direction.split(' + ')
      if (!parts.some((p) => askedDirections.has(p))) continue
    }

    /*
     * The chosen leg IS this department's own leg, by construction, so it
     * needs no narrowing - `pathsForDepartment` exists for the unfiltered
     * case, where the path is whatever moved last and may belong to anyone.
     */
    const Path = leg
      ? leg.path
      : only && typeof r.Path === 'string' && r.Path
        ? formatPaths(pathsForDepartment(r.Path.split(' ; '), only))
        : r.Path
    /*
     * `departments` is NOT stamped onto the row - 22 Nov 2026, on request.
     *
     * It decided whether this row belongs here, which is its whole job, and
     * the `Responsible` column that printed it has been removed. Writing a
     * value nothing renders is the defect found in review on 20 Nov, so the
     * classification stays where it is used and goes no further.
     */
    /*
     * Where the stock came from, and where it went - 21 Nov 2026, on request.
     *
     * "Inbound + Outbound" says an article did both and could not say with
     * whom. These name the OTHER end of each movement this facility was part
     * of. Capped at three with a count of the rest: a staple can touch a dozen
     * cost centres in six months, and a cell that long stops being readable.
     * The CSV gets exactly what the screen shows, so the two never disagree.
     */
    const list = (vals) =>
      !vals.length ? null : vals.length <= 3 ? vals.join(', ') : `${vals.slice(0, 3).join(', ')} +${vals.length - 3} more`

    /*
     * With one side chosen, the opposite counterparty column describes the
     * half the reader filtered away, so it is emptied rather than left to
     * contradict the three cells beside it.
     */
    const wantIn = !oneSide || oneSide === DIRECTION.IN
    const wantOut = !oneSide || oneSide === DIRECTION.OUT

    out.push({
      ...r,
      Path,
      // The chosen leg's own channel, which for a supplier delivery into the
      // warehouse is blank - the 31 Oct 2026 choice, unchanged.
      ...(leg ? { 'Transaction Type': leg.channel } : null),
      'Transfer Type': direction,
      'Inbound From':
        only && wantIn
          ? list(counterpartiesFor(r['Item No.'], only, transfers, 'in', receipts))
          : null,
      'Outbound To':
        only && wantOut ? list(counterpartiesFor(r['Item No.'], only, transfers, 'out')) : null,
    })
  }
  return out
}

/**
 * Stamp New / Returning onto each row, for the period on screen.
 *
 * ITS OWN STEP, not part of `withResponsibility` - 22 Nov 2026.
 *
 * It lived inside that function until today, which quietly meant it ran only
 * where a department was pinned: Stock Article, Production and Swish Bakery.
 * Procurement has no `lockResponsibility`, so `withResponsibility` returned at
 * its first line and no Procurement row ever carried the flag. Lifting the
 * stamp out is what puts the column on the page that asked for it, and it
 * costs the other three pages nothing - they call this too.
 *
 * A failure leaves every row blank and the page otherwise intact. This
 * decorates a row; it never decides whether one belongs on the page.
 */
async function withArticleStatus(rows, filters) {
  const asked = (filters?.newArticle ?? []).map((v) => String(v))
  const wanted = asked.length
    ? new Set(asked.filter((v) => v === NEW_ARTICLE_LABEL || v === RETURNING_ARTICLE_LABEL))
    : null

  const got = await articleStatusForWindow({
    from: filters?.dateFrom ?? null,
    to: filters?.dateTo ?? null,
  }).catch((err) => {
    console.warn(`  [article-status] unavailable (${String(err.message).slice(0, 90)})`)
    return null
  })

  /*
   * No window, no answer - and no filtering either.
   *
   * Dropping rows here when the classification is unknown would turn "we could
   * not tell" into "none of these are new", on a slicer the reader chose
   * deliberately. The filter narrows what is known; it never asserts about
   * what is not.
   */
  if (!got) return rows

  const out = []
  for (const r of rows) {
    const label = got.labels.get(String(r['Item No.'] ?? '').trim()) ?? null
    if (wanted && !(label && wanted.has(label))) continue
    // Blank rather than "Existing": an unflagged article is not proven old,
    // and where the lookback cannot be covered nothing is known at all.
    out.push({ ...r, 'New Article': label })
  }
  return out
}

async function withCategory(rows, filters) {
  const map = await categoryByArticle().catch((err) => {
    console.warn(`  [category] ${String(err.message).slice(0, 90)}`)
    return null
  })
  if (!map) return rows

  const wanted = filters?.categories?.length
    ? new Set(filters.categories.map((c) => String(c)))
    : null

  const out = []
  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    const held = article ? map.get(article) : null
    const madeHere = !article || String(r['Node Type'] ?? '').trim().toUpperCase() === 'PA'
    const category = held ?? (madeHere ? PREPARED : null)
    if (wanted && !(category && wanted.has(category))) continue
    out.push(r === undefined ? r : { ...r, Category: category })
  }
  return out
}

async function withOpenPo(rows, filters, grain, admin) {
  if (!OPEN_PO_COLUMN_ON || !admin) return rows
  if (grain.date || grain.location) return rows

  /*
   * As at the end of the selected range, from 17 Sep 2026.
   *
   * The measure honours it through `[CC End Date]`; see the header of
   * `insights/openPo.js` for why the filter has to land on 'CC Date' and what
   * happens when the range runs past the inventory feed.
   */
  const held = await openPoByArticle(filters?.dateTo ?? null).catch((err) => {
    console.warn(`  [open-po] ${err.message.slice(0, 90)}`)
    return null
  })
  if (!held) return rows

  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    /*
     * On the row carrying the warehouse figures, and only that one.
     *
     * The same rule `withStoreStock` applies: an article is spread over one row
     * per recipe group, and a per-article figure repeated on each of them would
     * be counted once per recipe by any total.
     */
    const carries =
      (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) ||
      (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined)
    if (!article || !carries) return r
    const po = held.get(article)
    // Absent from the open-PO book means nothing is outstanding. Left null so
    // the columns say that in words rather than printing a column of zeros.
    const openQty = po ? po.qty : null
    const openValue = po ? po.value : null

    /*
     * A TEST column. It does not touch WH forecast, the accuracy figures or
     * the cards — asked for on 15 Sep 2026 so the two can be compared.
     *
     *   New Required Warehouse Qty = MAX(0, WH forecast - CLOSING SOH - pending PO)
     *
     * Three deliberate choices, all of them visible on the row beside it:
     *
     *   - SOH is WH CLOSING stock, the reading on the last day of the selected
     *     range. Changed from opening stock on 15 Sep 2026 on request: the
     *     planning question being asked is what is still needed given what is
     *     on the shelf now, so the latest reading in the window is the one that
     *     answers it. `WH_Closing_SOH` is reused as it stands - the same
     *     `cc_daily_inventory[Closing Stock Qty]` sum over warehouse locations
     *     that the column beside it shows, so no extra query was added.
     *
     *     One consequence to know: a window whose last day has not happened has
     *     no closing reading, so the deduction falls to 0 and this column reads
     *     the full forecast less pending PO. The inventory model stops at the
     *     day it was last refreshed.
     *   - A missing SOH or pending figure counts as 0, as asked. A negative
     *     book balance also counts as 0 rather than adding to the requirement,
     *     which is the rule `stockColumnsFor` already applies to store stock.
     *   - Blank, not zero, when there is no WH forecast at all. With nothing
     *     forecast there is no requirement to net down, and MAX(0, ...) would
     *     turn "not forecast" into "nothing needed".
     */
    const forecast = Number(r.WH_Constant_Forecast_Qty)
    const closingSoh = Math.max(0, Number(r.WH_Closing_SOH) || 0)
    const pending = Math.max(0, Number(openQty) || 0)
    const required = Number.isFinite(forecast)
      ? Math.max(0, forecast - closingSoh - pending)
      : null

    return { ...r, Open_PO_Qty: openQty, Open_PO_Value: openValue, New_Required_Qty: required }
  })
}

async function withStoreStock(rows, filters, buckets, grain, admin) {
  if (!STORE_COLUMNS_ON && !STORE_SOH_ON && !WH_STOCK_COLUMNS_ON) return rows
  /*
   * Withheld rather than hidden.
   *
   * These columns are for the people who maintain the numbers: store stock is
   * still settling — negative book balances, and a posting gap that has been
   * inflating September — and a replenishment quantity read as an instruction
   * by somebody who has not been told its limits does real harm. So the fields
   * are never put in the response at all. Dropping them in the browser would
   * leave them one network tab away.
   */
  /*
   * NOT `if (!admin) return rows` any more - changed 5 Oct 2026.
   *
   * It used to leave before the stock was even read, which meant an account
   * without stock detail got no `Store_SOH` AND no stock rule: the client then
   * scored every row on the raw ratio, and the same page reported different
   * accuracy to different people. Outbound vs forecast read 113.6% for one
   * reader and 85.7% for another, from identical rows.
   *
   * So the stock is read for everyone and the RULE is evaluated here, where the
   * quantity is known. What differs by permission is what is put in the
   * response: the full columns for those allowed them, and for everyone else a
   * single boolean saying whether the rule fired. The quantity itself is still
   * never serialised for an account that may not see it - the withholding below
   * is unchanged, only its scope narrowed from "the rule" to "the number".
   *
   * It costs no extra query: `storeStock` is cached on the window and buckets,
   * not on the user, so this shares the entry an admin request already filled.
   */
  if (grain.date || grain.location) return rows
  if (filters?.locations?.length || filters?.products?.length || filters?.articles?.length) return rows

  const held = await storeStock({
    dateFrom: filters?.dateFrom,
    dateTo: filters?.dateTo,
    buckets,
  }).catch((err) => {
    console.warn(`  [store-stock] ${err.message.slice(0, 90)}`)
    return null
  })
  // No inventory model, or nothing to read: the columns stay off rather than
  // filling the page with dashes that look like a fault.
  if (!held) return rows

  /*
   * One row per article carries the stock — but which row?
   *
   * An article is spread over one row per recipe group, so a per-article figure
   * repeated on each of them would be counted once per recipe by any total.
   * Until 29 Sep 2026 the anchor was "the row that already carries the article's
   * warehouse figures", on the reasoning that outbound and WH forecast sit on
   * one row per article and stock belongs to the article the same way.
   *
   * That used "has a warehouse figure" as a proxy for "is this article's
   * primary row". True on Stock Article; false on Production, where a prepared
   * article is made at a kitchen and the warehouse has no line for it and never
   * will. `Marinated BBT Chicken tender` holds 11,337 units across 13 BBT shops
   * on 31 Aug 2026 and read blank, because there was no warehouse figure to
   * hang it on - reported that day.
   *
   * So the anchor is now the article's primary row, found in two steps, each one
   * still yielding exactly one row per article:
   *
   *   1. the row with a warehouse figure, as before, where the article has one
   *      anywhere in the set - so Stock Article behaves exactly as it did;
   *   2. failing that, the first row seen for the article, which is what makes
   *      a prepared article show its stock at last.
   *
   * `anchored` is built first, in a pass over the same rows, because a fallback
   * decided row-by-row would stamp an early recipe line AND the warehouse row
   * further down - the duplication this rule exists to prevent.
   *
   * Site outbound is deliberately NOT an anchor, though it is on the row by now
   * and a prepared article does have it. `withSiteOutbound` stamps the same
   * per-article figure on EVERY recipe line, so its presence identifies no
   * single row; anchoring on it would duplicate the stock once per recipe.
   */
  const anchorOf = (r) =>
    (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) ||
    (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined)

  const anchored = new Set()
  for (const r of rows) {
    const article = String(r['Item No.'] ?? '').trim()
    if (article && anchorOf(r)) anchored.add(article)
  }
  const claimed = new Set()

  return rows.map((r) => {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) return r
    const carries = anchored.has(article) ? anchorOf(r) : !claimed.has(article)
    if (!carries) return r
    claimed.add(article)
    const cols = stockColumnsFor(article, r.WH_Constant_Forecast_Qty, held)

    /*
     * The rule's ANSWER, decided here where the quantity is known.
     *
     * Sent to everyone, because the accuracy it governs must be the same figure
     * whoever is reading. It is a boolean: it says the shops held at least
     * twice the forecast, and nothing about how much they held - two articles
     * with wildly different stock give the same `true`, so it cannot be read
     * backwards into a quantity.
     */
    const covered = coveredByStock(r.WH_Constant_Forecast_Qty, cols.Store_SOH)

    /*
     * An account without stock detail gets the answer and NOT the number.
     *
     * Built as a fresh object rather than by deleting from `cols`, so a field
     * added to `stockColumnsFor` later cannot reach these users by default. The
     * safe direction for that mistake to fail in is "missing", not "leaked".
     */
    if (!admin) return { ...r, Stock_Covered: covered }

    // Whichever half is switched off is never put in the response at all,
    // rather than hidden in the browser one network tab away.
    if (!STORE_SOH_ON) for (const k of STORE_SOH_FIELDS) delete cols[k]
    if (!STORE_COLUMNS_ON) for (const k of STORE_DERIVED_FIELDS) delete cols[k]
    if (!WH_STOCK_COLUMNS_ON) for (const k of WAREHOUSE_ONLY_FIELDS) delete cols[k]
    if (!REPL_COLUMNS_ON) for (const k of REPLENISHMENT_FIELDS) delete cols[k]
    /*
     * Which day these balances were actually read on - 11 Oct 2026.
     *
     * Normally the window's last day. Where that day has not happened yet it is
     * the newest day the inventory feed holds, and the reader has to be told
     * which: a balance shown against October is otherwise indistinguishable
     * from a forecast of October's stock, and it is not one. The column
     * tooltips carry it; see `storeStock` for why the clamp exists at all.
     *
     * Only ever sent to an account that may see the quantities, because it
     * travels with them and means nothing without them.
     */
    return { ...r, ...cols, Stock_Covered: covered, Stock_As_At: held.asAt ?? null }
  })
}

function withRecipeKind(rows, filters) {
  const wanted = (filters?.recipeKinds ?? []).filter(Boolean)
  if (!wanted.length) return rows
  const keep = new Set(wanted)
  // A merged row whose brands differ ('Mixed') matches any kind one of them has.
  return rows.filter((r) => keep.has(RECIPE_KIND(r)) || (r.Recipe_Kinds ?? []).some((k) => keep.has(k)))
}

/**
 * The warehouse forecast and what actually left, day by day.
 *
 * Composed from the same two calculations the Stock Article page uses, at a
 * finer grain — not a second definition of either:
 *
 *   Outbound  `cube_outbound_daily`, the copy the extract fills from
 *             `fact_outbound_line` where the source is the Central Warehouse
 *             and the destination is anything but. Totalled per day here
 *             instead of per article, because a trend needs thirty numbers and
 *             not a hundred thousand.
 *
 *   Forecast  `forecastFromConstants`, unchanged — the six-month rate times the
 *             sales forecast for the window. The rate is a constant, so the
 *             window total decomposes exactly: a day takes its share of the
 *             sales forecast, and the days sum back to the window figure the
 *             cards and the table show. Nothing here can drift from them
 *             without the window total drifting too.
 *
 * Aggregated on the server on purpose. The browser gets one row per day.
 */
/**
 * Why the warehouse forecast misses, for whoever has to improve it.
 *
 * Administrators only: it is a diagnosis of the method rather than a figure to
 * order from, and every row on it is an argument about a calculation.
 */
/**
 * Warehouse stock against what left it, week by week.
 *
 * Not admin-only: it answers an operational question — is the warehouse holding
 * enough — rather than diagnosing the forecast, so it belongs to whoever can
 * see the warehouse pages at all.
 */
api.all('/soh-trend', handleKept('soh-trend', async (req, res) => {
  if (pageDenied(req, res, 'warehouse')) return
  const g = guardMany(req, res)
  if (!g) return
  const f = g.parts[0]?.f ?? {}
  res.json((await sohTrend({ dateFrom: f.dateFrom, dateTo: f.dateTo })) ?? { weeks: [], unavailable: true })
}))

/**
 * Sales value by month, and the pace the current month is running at.
 *
 * On the warehouse pages because it is the warehouse forecast's denominator —
 * every WH figure is the constant times this number.
 */
api.all('/sales-runrate', handleKept('sales-runrate', async (req, res) => {
  if (pageDenied(req, res, 'warehouse')) return
  const g = guardMany(req, res)
  if (!g) return
  const f = g.parts[0]?.f ?? {}
  res.json(await salesRunRate({ dateTo: f.dateTo }))
}))

/*
 * PM vs MC theoretical per BRANCH, month by month - 18 Nov 2026, on request.
 *
 * The Variance Analysis page's branch tab. Read on demand, only when that tab
 * is opened, because it is one query per brand per month on top of the page's
 * own load. `guardMany` narrows to the brands this account may see and
 * `scopedFilters` to its branches, so the answer cannot reach past the grant.
 * See insights/branchVariance.js for how each side is built.
 */
api.all('/consumption/branch-monthly', handleKept('consumption/branch-monthly', async (req, res) => {
  if (pageDenied(req, res, 'consumption')) return
  const g = guardMany(req, res)
  if (!g) return
  const months = Array.isArray(req.body?.months) ? req.body.months : []
  res.json(await branchMonthlyVariance(g.parts, months))
}))

/*
 * Why PM and MC theoretical differ, read live from MC's Oracle - 24 Nov 2026.
 * See insights/theoreticalDrivers.js. Same page grant as the table it sits in.
 */
api.all('/consumption/theoretical-drivers', handleKept('consumption/theoretical-drivers', async (req, res) => {
  if (pageDenied(req, res, 'consumption')) return
  const g = guardMany(req, res)
  if (!g) return
  const months = Array.isArray(req.body?.months) ? req.body.months : []
  res.json(await theoreticalDrivers(g.parts, months))
}))

api.all('/warehouse-diagnostics', handleKept('warehouse-diagnostics', async (req, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'This analysis is available to administrators.' })
    return
  }
  const g = guardMany(req, res)
  if (!g) return
  res.json(await warehouseDiagnostics(g.parts))
}))


api.all('/warehouse-trend', handleKept('warehouse-trend', async (req, res) => {
  // The rail hides the tab; this refuses the request, which is what a bookmark
  // or a typed URL actually reaches.
  if (pageDenied(req, res, 'warehouse')) return
  const g = guardMany(req, res)
  if (!g) return

  /*
   * Supply reaches this query as a list of articles.
   *
   * It is not a column in the outbound copy — it is decided by whether the
   * article's inbound supply came from the Central Warehouse, which is the same
   * rule `withSupply` applies to the table. Read through the same helper, so
   * the two can never disagree about what "Warehouse" means.
   */
  const wanted = new Set((g.parts[0]?.f?.supply ?? []).filter(Boolean))
  let onlyArticles = null
  if (wanted.size === 1) {
    const moved = await warehouseSuppliedArticles()
    if (moved) {
      if (wanted.has(SUPPLY_WAREHOUSE)) onlyArticles = moved
      // Direct supply has no warehouse outbound by definition — that is what
      // makes it direct. An empty set is the honest answer, not a missing one.
      else onlyArticles = new Set()
    }
  }

  const parts = await g.fanOut(async ({ f, brand }) => {
    const allBrands = false
    const [outbound, salesByDay, whForecast] = await Promise.all([
      cube.outboundByDay(brand.code, f, onlyArticles).catch(() => null),
      cube.forecastSalesByDay(brand.code, f, { allBrands }).catch(() => new Map()),
      forecastFromConstants(brand.code, f).catch(() => new Map()),
    ])

    // The window total, from the same map the cards and the table are built
    // from, narrowed by supply the same way.
    let total = 0
    for (const [article, qty] of whForecast) {
      if (onlyArticles && !onlyArticles.has(article)) continue
      total += Number(qty) || 0
    }

    let salesTotal = 0
    for (const v of salesByDay.values()) salesTotal += v

    return { outbound, salesByDay, total, salesTotal }
  })

  const days = new Map()
  const at = (d) => {
    let held = days.get(d)
    if (!held) days.set(d, (held = { Date: d, WH_Forecast: 0, Outbound: 0, measured: false }))
    return held
  }

  for (const p of parts) {
    for (const [d, qty] of p.outbound ?? []) {
      const row = at(d)
      row.Outbound += qty
      row.measured = true
    }
    if (p.salesTotal > 0 && p.total > 0) {
      for (const [d, sales] of p.salesByDay) {
        at(d).WH_Forecast += p.total * (sales / p.salesTotal)
      }
    }
  }

  const rows = [...days.values()].sort((a, b) => a.Date.localeCompare(b.Date))
  for (const r of rows) {
    /*
     * Scored exactly as the table scores an article: symmetric, against the
     * larger of the two, and blank rather than zero when there is nothing to
     * compare. A day the warehouse issued nothing and forecast nothing is not
     * a day it got wrong.
     */
    /*
     * The same formula the column uses:
     *   1 − |Forecast − Actual| / MAX(Forecast, Actual)
     * so a day on the trend and an article in the table are scored alike.
     */
    const bigger = Math.max(r.Outbound, r.WH_Forecast)
    r.WH_Accuracy = r.measured && bigger > 0 ? 1 - Math.abs(r.WH_Forecast - r.Outbound) / bigger : null
  }

  res.json({ rows })
}))


/**
 * Total sales per day, forecast against actual, across the brands in scope.
 *
 * Sales accuracy is a property of the day, not of the article: the same trading
 * day either went the way it was forecast or it did not, and every article sold
 * on it inherits that one answer. Measuring it per component instead — which is
 * what the recipe explosion gives you — only ever restates the same figure
 * multiplied by a recipe quantity, which cancels.
 *
 * Read from `cube.trend`, the reader the Overview page already draws its daily
 * chart from, so this page and that chart cannot disagree about what a day's
 * sales were. Brands are added together, because the reader has chosen them.
 */
async function salesByDay(parts) {
  /*
   * One brand at a time.
   *
   * These are local reads against a single-connection engine, so asking for
   * nine at once buys nothing and was one of the paths handing the engine
   * overlapping statements. Sequential is the same total work.
   */
  const series = []
  for (const p of parts) {
    series.push(await cube.trend(p.brand.code, p.f).catch(() => null))
  }

  const byDate = new Map()
  let actual = 0
  let forecast = 0
  for (const list of series) {
    for (const r of list ?? []) {
      const d = String(r.Date ?? '').slice(0, 10)
      if (!d) continue
      const a = Number(r.Actual_Qty) || 0
      const f = Number(r.Forecast_Qty) || 0
      const held = byDate.get(d) ?? { actual: 0, forecast: 0 }
      held.actual += a
      held.forecast += f
      byDate.set(d, held)
      actual += a
      forecast += f
    }
  }

  return {
    byDate: Object.fromEntries(byDate),
    total: { actual, forecast },
  }
}


/**
 * Which menu items use an article, and how much of it each one takes.
 *
 * Read straight from 'RECIPE TABLE' — the same table the component forecast is
 * exploded from, so the quantities here are the quantities behind Forecast qty
 * rather than a second opinion about the recipe.
 *
 * `QTY BU` is per one unit of the finished product: a burger taking 0.00018 kg
 * of parsley is one row. `Recipe Path` says how it gets there, which matters
 * because most articles arrive through a sub-recipe rather than directly — the
 * parsley is in the ranch sauce, and the ranch sauce is in the burger.
 *
 * Matched on article number where there is one, and on the item name where
 * there is not: every PREP step has a blank `Item No.`, and those are exactly
 * the rows somebody is most likely to be asking this question about.
 */
api.all('/article-usage', handleKept('article-usage', async (req, res) => {
  if (pageDenied(req, res, COMPONENT_PAGES)) return
  const g = guardMany(req, res)
  if (!g) return

  const src = req.method === 'POST' ? req.body || {} : req.query || {}
  const articleNo = String(src.articleNo ?? '').trim()
  const item = String(src.item ?? '').trim()
  if (!articleNo && !item) {
    res.status(400).json({ error: 'An article number or an item name is required.' })
    return
  }

  const column = articleNo ? "'RECIPE TABLE'[Item No.]" : "'RECIPE TABLE'[Item]"
  const value = (articleNo || item).replace(/"/g, '""')

  /*
   * LEVEL 1 LINES ONLY, when the caller asks - 15 Nov 2026, on request.
   *
   * Opt-IN, not a default. This panel opens from Stock Article and from
   * Variance Analysis, and only the second was asked to restrict itself:
   * "update the logic on this page only". A default here would change the
   * other page silently.
   *
   * The flag comes from the client rather than being inferred from the page
   * id, because the panel is a shared component and the page that opened it
   * is the only thing that knows which question it is asking.
   */
  const level1 = String(src.level1 ?? '') === 'true' || src.level1 === true

  /*
   * One query per dataset, not one per brand.
   *
   * Two pairs of brands share a model — SLC with BUR, MM with TBL — and
   * 'RECIPE TABLE' has no brand column, so the recipe rows in a shared model
   * belong to both of the brands it covers. Fanning out per brand asked the
   * same model the same question twice and, because the cache is keyed on the
   * dataset, handed back the same rows both times. Merged on a key that
   * included the brand, the two identical answers landed on one line and their
   * quantities were added: "2 filaaa on toast + 2 Fries" reported 4 Kids Fries
   * Sleeves per unit where the recipe says 2, and the second brand vanished.
   *
   * Asking each model once removes both faults. The row is labelled with every
   * brand that model covers, which is what the recipe actually applies to.
   */
  /*
   * One group per BRAND, not per model — corrected 20 Sep 2026.
   *
   * MM and TBL share a model, and this used to ask that model once and label
   * the answer "MM / TBL", because 'RECIPE TABLE' has no brand column and there
   * was nothing on the row to tell the two apart. A reader looking at a menu
   * item could not see which of the two sold it.
   *
   * CHAINID on Forecast_Product_Table does tell them apart, and it is already
   * what scopes the PLU list below. So each brand gets its own query, scoped to
   * its own chain, and carries its own name.
   *
   * The fan-out this replaced was a real fault, but a different one: it asked
   * the same model twice with the SAME scope and added the identical rows
   * together. Scoped per chain the two answers are disjoint — measured on the
   * MM model, MM holds 931 PLUs and TBL 500, and they share NOT ONE. So there
   * is nothing for a second query to double count.
   */
  const byDataset = new Map()
  for (const p of g.parts) {
    const chain = String(p.brand.chain ?? p.brand.code)
    const key = `${p.ds}|${chain}`
    if (!byDataset.has(key)) byDataset.set(key, { ds: p.ds, brand: p.brand, codes: [], chains: new Set() })
    const held = byDataset.get(key)
    held.codes.push(p.brand.code)
    held.chains.add(chain)
  }

  /*
   * What each menu item is forecast to sell, for the window on screen.
   *
   * Asked for on 13 Sep 2026. The panel already said "quantities are per one
   * unit of the menu item; multiply by that product's forecast" - this does the
   * multiplying, so the reader can see which products the requirement actually
   * comes from instead of being told how to work it out.
   *
   * Keyed per dataset rather than per brand for the same reason the recipe
   * rows are: two brands share a model and the recipe applies to both, so the
   * forecast beside it has to be the total across the brands that model covers.
   * Each brand's own copy row is read separately, so nothing is double counted.
   *
   * Only brand and the window are passed on. The page's recipe and status
   * slicers are article-level ideas that have nothing to say about how much of
   * a menu item will sell, and passing them would push this off the local copy
   * and onto a live query with an eight second budget - which is exactly the
   * failure this page had on 13 Sep.
   */
  const forecastByDataset = new Map()
  await Promise.all(
    g.parts.map(async (p) => {
      /*
       * Nothing for a branch-scoped reader, deliberately.
       *
       * Product forecasts live in a copy with no branch column, so the only
       * figure available is the brand's whole. Showing that to somebody granted
       * two shops would report demand they cannot see, and `canAnswerArticles`
       * refuses a location filter rather than quietly ignoring it. A blank that
       * the column explains is the honest answer.
       */
      if (p.f?.locations?.length) return
      const rows = await data
        .productLevel(
          { brand: p.f.brand, brands: p.f.brands, dateFrom: p.f.dateFrom, dateTo: p.f.dateTo },
          p.ds,
          {}
        )
        .catch((err) => {
          console.warn(`  [usage] menu item forecast ${p.brand.code}: ${err.message.slice(0, 90)}`)
          return []
        })
      // Keyed per brand for the same reason the recipe rows now are: two brands
      // share a model and their PLU sets are disjoint, so each brand's forecast
      // belongs to its own row rather than to a combined one.
      const held = forecastByDataset.get(`${p.ds}|${String(p.brand.chain ?? p.brand.code)}`) ?? new Map()
      for (const r of rows) {
        const plu = String(r.Clean_ItemID ?? '').trim()
        if (!plu) continue
        /*
         * Forecast and actual together, from one set of rows.
         *
         * `productLevel` already returns both - asked for on 16 Sep 2026, and
         * the actual side was simply not being read. No extra query, no second
         * source, and the two figures cannot disagree about scope because they
         * come off the same row.
         */
        const seen = held.get(plu) ?? { forecast: 0, actual: 0 }
        seen.forecast += Number(r.Forecast_Qty) || 0
        seen.actual += Number(r.Actual_Qty) || 0
        held.set(plu, seen)
      }
      forecastByDataset.set(`${p.ds}|${String(p.brand.chain ?? p.brand.code)}`, held)
    })
  )

  const parts = await Promise.all(
    [...byDataset.values()].map(({ ds, brand, codes, chains }) => {
      const scope = [...chains].sort()
      const plu = scope.length
        ? `TREATAS({${scope.map((c) => `"${c}"`).join(', ')}}, Forecast_Product_Table[CHAINID])`
        : ''

      /*
       * Scoped to the products this brand actually sells.
       *
       * 'RECIPE TABLE' is a company-wide master and the same 245,874 rows are
       * loaded into every model — it has no brand column at all. Read on its
       * own it says every brand makes every product, which is how "9 Arayes &
       * Wraps Combo" came back under BBT, CHP, PAT and SS when it belongs to
       * Shawarma Station alone.
       *
       * Forecast_Product_Table is the brand-scoped side, and its Clean_ItemID
       * is the recipe's Product PLU. Narrowing the recipe rows to the PLUs that
       * table holds for the selected brands is the same join the
       * [Component_Forecast_Qty] measure makes internally, and the same one the
       * recipe slicers already use — so this answer and the Forecast qty column
       * are now scoped identically.
       */
      /*
       * BOTH sides of the PLU match are converted to numbers, because the
       * models do not agree on the type.
       *
       * `'RECIPE TABLE'[Product PLU]` is an INTEGER in BBT's model and TEXT in
       * all seven others; `Forecast_Product_Table[Clean_ItemID]` is TEXT
       * everywhere. `IN` compiles to CONTAINSROW, which refuses to compare a
       * Text with an Integer — so this query worked in seven models and failed
       * in BBT's with "does not support comparing values of type Text with
       * values of type Integer". The failure was caught below and returned as
       * an empty result, so the panel reported "No menu item uses this article"
       * about every BBT article. 103100002, Bun Glazed Burger 4", is used by 26
       * menu items and showed none.
       *
       * Converting one side would only move the problem: normalising the PLUs
       * to numbers fixes BBT and breaks the seven that were working, which is
       * exactly what the first attempt at this did. Both sides go to numbers,
       * so the comparison holds whichever way round a given model declares
       * them. Verified against all eight models: BBT goes from a hard failure
       * to 26 rows and every other model returns precisely what it returned
       * before.
       *
       * The direction matches the documented join, `Product PLU =
       * VALUE(Clean_ItemID)` — see `recipeSlicer` in powerbi/dax.js.
       *
       * Non-numeric values are dropped rather than allowed to raise: VALUE()
       * throws on the first one it meets and would take the query down exactly
       * as before. There are none today, 0 of 10,964 distinct PLUs, which is
       * precisely why an unguarded VALUE() would sit here working until the day
       * somebody loads a PLU with a letter in it.
       */
      /*
       * NOW A FUNCTION, WHICH FIXES A LATENT BUG - 15 Nov 2026.
       *
       * The fallback below has always called `usageDax(false)`, and
       * `usageDax` was never defined - it was a `const dax` string. The
       * ReferenceError was swallowed by the `.catch(() => [])` beside it, so
       * the widening described in the comment below has never once run: an
       * article whose only recipe belongs to an unforecast product still
       * reported "Nothing in the recipe tree names it", which is the exact
       * fault that comment says was fixed on 29 Sep 2026.
       *
       * Found while adding the Level 1 restriction, not reported.
       *
       * `level1` scopes the recipe lines to the ones the Variance Analysis
       * page counts - only for that page; every other caller leaves it off
       * and sees every level, exactly as before. It was "Level 1 lines only"
       * (15 Nov 2026); since 22 Nov 2026 it is STOP AT PA (`paScope.js`), and
       * the scoping is done on the rows below, by recipe path, rather than in
       * the query - the flag keeps its name so the client does not change.
       */
      const usageDax = (restrictToForecast = true) => `EVALUATE
VAR PLUs =
  SELECTCOLUMNS(
    FILTER(
      CALCULATETABLE(
        VALUES(Forecast_Product_Table[Clean_ItemID])${plu ? `,
        ${plu}` : ''}
      ),
      NOT ISERROR(VALUE(Forecast_Product_Table[Clean_ItemID]))
    ),
    "PLU", VALUE(Forecast_Product_Table[Clean_ItemID])
  )
RETURN
SUMMARIZECOLUMNS(
  'RECIPE TABLE'[Product Name],
  'RECIPE TABLE'[Product PLU],
  'RECIPE TABLE'[Recipe],
  'RECIPE TABLE'[Recipe Path],
  'RECIPE TABLE'[Node Type],
  'RECIPE TABLE'[BU],
  TREATAS({"${value}"}, ${column}),${
    restrictToForecast
      ? `
  FILTER(
    ALL('RECIPE TABLE'[Product PLU]),
    NOT ISERROR(VALUE('RECIPE TABLE'[Product PLU]))
      && VALUE('RECIPE TABLE'[Product PLU]) IN PLUs
  ),`
      : ''
  }
  "Qty_Per_Unit", SUM('RECIPE TABLE'[QTY BU])
)`

      /*
       * The same question with the forecast restriction lifted.
       *
       * `PLUs` above is `VALUES(Forecast_Product_Table[Clean_ItemID])`, so a
       * recipe whose product is not in the forecast table is filtered out and
       * the article looks as though no recipe names it. It is not the same fact,
       * and the panel was stating the stronger one: GARLIC SAUCE (PA) 106400491
       * is named by exactly one recipe - Garlic bread FMCG, PLU 1002010 - which
       * YP does not forecast, and the panel said "Nothing in the recipe tree
       * names it". Reported 29 Sep 2026.
       *
       * Asked ONLY when the restricted query found nothing, so the normal case
       * costs nothing and the rows a reader usually wants are unchanged.
       */
      // `level1` is part of the key: the two answers are different sets of
      // rows, and serving one for the other is how a cache lies.
      // "PA", not the old "L1": rows cached under the Level 1 rule must not be served for stop-at-PA.
      return cached(`${ds}:usage:${column}:${value}:${scope.join(',')}:${level1 ? 'PA' : 'all'}`, async () => {
        const place = level1 ? await placerFor(brand) : null
        const scoped = (rows) =>
          place ? rows.filter((r) => countsTowardPm(place(r['Recipe Path'] ?? r['RECIPE TABLE[Recipe Path]']))) : rows
        // Raw rows in the cache, so nothing stored carries one caller's label.
        const rows = scoped(await executeQuery(usageDax(true), ds, { bulk: true }))
        if (rows.length) return rows
        const wider = scoped(await executeQuery(usageDax(false), ds, { bulk: true }).catch(() => []))
        // Marked, so the panel can say which of the two facts it is looking at.
        return wider.map((r) => ({ ...r, __unforecast: 1 }))
      })
        // `__ds` rides along so the merge below can look the menu item
        // forecast up; it is stripped before the response is built.
        .then((rows) => rows.map((r) => ({ ...r, CHAINID: codes.join(' / '), __ds: `${ds}|${[...chains][0]}` })))
        .catch((err) => {
          /*
           * A failure is reported as a failure, not as an empty recipe.
           *
           * Returning [] here made a broken query indistinguishable from an
           * article no menu item uses, and the panel then stated the stronger
           * of the two as fact: "No menu item uses this article. Nothing in the
           * recipe tree names it." That sentence was wrong for every article in
           * the model for as long as the PLU comparison above was failing.
           *
           * The marker rides back with the rows so a model that answered is
           * still shown — several are queried and one failing should not blank
           * the rest — and the caller counts them to decide what it may claim.
           */
          console.warn(`  [usage] ${codes.join('/')}: ${err.message}`)
          return [{ __failed: `${codes.join('/')}: ${String(err.message).slice(0, 120)}` }]
        })
    })
  )

  /*
   * One line per menu item, per model.
   *
   * The same product can reach an article down more than one path — through a
   * sauce and again directly — and those are genuinely separate requirements,
   * so they are added rather than deduplicated. What must not be added is the
   * same path counted twice, which is what the per-brand fan-out was doing.
   */
  const out = new Map()
  // Models that could not answer at all, kept apart from models that answered
  // with nothing. Only the second is evidence about the recipe.
  const failures = []
  for (const r of parts.flat()) {
    if (r.__failed) {
      failures.push(r.__failed)
      continue
    }
    const key = `${r.CHAINID}|${r['Product PLU'] ?? ''}|${r['Product Name'] ?? ''}`
    const held = out.get(key)
    const qty = Number(r.Qty_Per_Unit) || 0
    if (!held) {
      const plu = String(r['Product PLU'] ?? '').trim()
      const sold = forecastByDataset.get(r.__ds)?.get(plu)
      out.set(key, {
        CHAINID: r.CHAINID,
        Product: r['Product Name'] ?? '',
        PLU: r['Product PLU'] ?? '',
        Qty_Per_Unit: qty,
        BU: r.BU ?? '',
        /*
         * True when this row came from the widened query - the recipe names the
         * article, but its product is not in the forecast. Carried onto the row
         * because the panel has to say which of the two facts it is showing.
         */
        Unforecast: Boolean(r.__unforecast),
        /*
         * Set once, never accumulated.
         *
         * Qty_Per_Unit is added across recipe paths because two paths to the
         * same article are two real requirements. The menu item's forecast is a
         * property of the menu item, so adding it once per path would multiply
         * the product's sales by the number of ways it reaches the article.
         */
        Item_Forecast_Qty: sold === undefined ? null : sold.forecast,
        /*
         * What the menu item actually sold, set once for the same reason.
         *
         * Zero is a real answer here and must not become a blank: a menu item
         * forecast to sell and then selling none is exactly the case a reader
         * is looking for. Only "no figure available at all" is null.
         */
        Item_Actual_Qty: sold === undefined ? null : sold.actual,
        Paths: r['Recipe Path'] ? [r['Recipe Path']] : [],
      })
      continue
    }
    held.Qty_Per_Unit += qty
    if (r['Recipe Path'] && !held.Paths.includes(r['Recipe Path'])) held.Paths.push(r['Recipe Path'])
  }

  /*
   * The requirement this menu item puts on the article.
   *
   * Qty per unit multiplied by the units forecast - the same arithmetic the
   * [Component_Forecast_Qty] measure does internally, per product rather than
   * summed over all of them. Added up over the rows it should land on the
   * article's Forecast qty in the table behind this panel, which is what makes
   * it checkable.
   */
  const rows = [...out.values()]
    .filter((r) => r.Qty_Per_Unit > 0)
    .map(({ __ds, ...r }) => ({
      ...r,
      Article_Required_Qty:
        r.Item_Forecast_Qty === null || r.Item_Forecast_Qty === undefined
          ? null
          : r.Qty_Per_Unit * r.Item_Forecast_Qty,
      /*
       * The same multiplication on the measured side.
       *
       * Added 16 Sep 2026. Summed over the rows it should land on the article's
       * Actual qty in the table behind this panel, exactly as the forecast pair
       * lands on Forecast qty - which is what makes both checkable by eye.
       */
      Article_Actual_Qty:
        r.Item_Actual_Qty === null || r.Item_Actual_Qty === undefined
          ? null
          : r.Qty_Per_Unit * r.Item_Actual_Qty,
    }))
    // Largest requirement first, since that is the question the panel answers.
    // Rows with no forecast sort last rather than to the top as a zero.
    .sort(
      (a, b) =>
        (b.Article_Required_Qty ?? -1) - (a.Article_Required_Qty ?? -1) ||
        b.Qty_Per_Unit - a.Qty_Per_Unit
    )

  /*
   * A count, and not the rows, for accounts that may only see the count.
   *
   * The panel has always drawn either the full breakdown or a bare count
   * depending on the reader, but the rows travelled either way - so "just the
   * count" was a decision about the screen and not about the data, and anybody
   * who opened the response could read the recipe out of it. Gated here from
   * 16 Sep 2026 so the two agree: no recipe detail, no recipe rows.
   *
   * `count` is sent alongside because the panel counted `rows.length`, which
   * would report nought once the rows are withheld.
   */
  if (!seesRecipeDetail(req.user)) {
    /*
     * Names, without the rates - changed 28 Sep 2026.
     *
     * This sent `rows: []` and let the panel draw a bare count. Opening the
     * panel to every reader then produced an empty table under a header saying
     * twenty-six menu items use the article, which reads as a fault.
     *
     * The names are what a reader actually asked for: WHICH menu items drive
     * this article - and, from later the same day, HOW MUCH of it each one
     * takes, which is the other half of that question.
     *
     * What still stays behind the grant is the demand side: each menu item's
     * own forecast and actual, and the requirement derived from them. A rate
     * describes the recipe; those describe the business.
     */
    return res.json({
      rows: rows.map((r) => ({
        CHAINID: r.CHAINID,
        Product: r.Product,
        Qty_Per_Unit: r.Qty_Per_Unit,
        BU: r.BU,
      })),
      count: rows.length,
      unforecast: rows.length > 0 && rows.every((r) => r.Unforecast),
      namesOnly: true,
      partial: failures.length > 0,
    })
  }

  /*
   * `partial` says the answer is incomplete, so the panel can decline to claim
   * the article is unused when the truth is that nothing could be read.
   */
  /*
   * Every row came from the widened query, so nothing that uses this article is
   * forecast. Distinct from an empty result, which means no recipe names it at
   * all - and the panel said the second when it meant the first.
   */
  const unforecast = rows.length > 0 && rows.every((r) => r.Unforecast)
  res.json({ rows, count: rows.length, unforecast, partial: failures.length > 0, failures })
}))


/**
 * "Why is this article not on my page?" — answered from the copy, in one call.
 *
 * This exists because of a question that kept coming back. Somebody compares a
 * warehouse outbound sheet against the page, cannot find an article, and reports
 * it missing. Three completely different situations arrive as the same empty
 * search:
 *
 *   - it IS on the page, but they searched the name and the two systems spell
 *     it differently (this was 468 of 488 reported cases)
 *   - the warehouse has never issued it, so there is nothing to forecast from
 *   - it only ever goes to the central kitchen, so no brand shows it
 *
 * The page's own search box cannot tell them apart, because it filters the rows
 * already on screen — an article that is not there returns nothing whichever
 * reason applies. So this looks the article up in the master and the outbound
 * history directly, whether or not it is on the page, and says which.
 *
 * Read entirely from the local copy: no Power BI call, so it answers instantly
 * and works even when the models are throttled.
 */
api.get('/article-lookup', requireAuth, handle(async (req, res) => {
  const q = String(req.query.q ?? '').trim()
  if (q.length < 2) return res.json({ query: q, matches: [], tooShort: true })

  const matches = await cube.findArticles(q).catch(() => [])
  if (!matches.length) {
    return res.json({
      query: q,
      matches: [],
      verdict: 'unknown-article',
      // Said plainly, because it is the one answer people misread as a fault.
      explain:
        'No article in the warehouse master matches that. Check the number rather ' +
        'than the name — names differ between systems, article numbers do not.',
    })
  }

  // More than one candidate: hand back the list and let the reader choose,
  // rather than guessing which of four similar names they meant.
  if (matches.length > 1 && !matches[0].exact) {
    return res.json({ query: q, matches })
  }

  const article = matches[0].article
  const meta = matches[0]

  const months = pastMonths(new Date(), 12).sort()
  const [history, classes, recipes, elsewhere] = await Promise.all([
    cube.articleHistory(article, months).catch(() => []),
    classifyArticles({ asAt: new Date() }).catch(() => new Map()),
    cube.recipeArticles().catch(() => new Set()),
    cube.outboundElsewhere().catch(() => new Map()),
  ])

  /*
   * Does it carry a forecast right now, and by which method?
   *
   * Asked of the engine itself rather than recomputed here, so the answer
   * cannot drift from what the page shows. The constants are cached, so this
   * costs nothing after the first call.
   */
  const buckets = [...config.brands.map((b) => b.code), OTHER_BUCKET]
  const held = []
  for (const bucket of buckets) {
    /*
     * Anchored on today, explicitly, because this one has no window.
     *
     * "Does this article carry a forecast right now" is the live question, and
     * the live anchor is the right answer to it. Spelled out rather than left
     * to a default: the default is gone, and this is the only caller that
     * genuinely means "now" rather than "the month on screen".
     */
    const constants = await constantsFor(bucket, { anchor: new Date() }).catch(() => new Map())
    const h = constants.get(article)
    if (h) held.push({ bucket, behaviour: h.behaviour, shipMonths: h.shipMonths, months: h.months })
  }

  const byMonth = new Map()
  const byBucket = new Map()
  for (const r of history) {
    const month = String(r.month)
    const qty = Number(r.qty) || 0
    byMonth.set(month, (byMonth.get(month) ?? 0) + qty)
    byBucket.set(String(r.brand), (byBucket.get(String(r.brand)) ?? 0) + qty)
  }
  const total = [...byMonth.values()].reduce((s, v) => s + v, 0)
  const shippedMonths = [...byMonth.values()].filter((v) => v > 0).length

  const status = classes.get(article) ?? classifyOne(null, new Date())

  /*
   * The verdict, in the order a reader needs it.
   *
   * Forecast or not comes first, because that is the question. Everything after
   * it is why.
   */
  const forecast = held.length > 0
  const verdict = forecast
    ? 'in-forecast'
    : total > 0
      ? 'shipped-no-constant'
      : 'never-shipped'

  const explain = forecast
    ? `This article is in the forecast, under ${held.map((h) => (h.bucket === OTHER_BUCKET ? 'the catch-all destinations' : h.bucket)).join(', ')}. ` +
      `If you cannot see it on the page, check the Status, Supply and Recipe slicers, and search by the article number rather than the name.`
    : total > 0
      ? 'The warehouse has issued this article, but not in a month that could be paired with sales, so there is no rate to forecast from. Usually this means every request was fulfilled at zero quantity.'
      : 'The warehouse has never issued this article in the last twelve months. There is no history to forecast from — it is bought some other way, or through another route.'

  res.json({
    query: q,
    article,
    name: meta.name,
    unit: meta.unit,
    verdict,
    explain,
    forecast,
    inRecipe: recipes.has(article),
    status: { label: statusOf(status.status)?.label ?? null, daysIdle: status.daysIdle },
    months: months.map((m) => ({ month: m, qty: byMonth.get(m) ?? 0 })),
    destinations: [...byBucket.entries()]
      .map(([bucket, qty]) => ({
        bucket: bucket === OTHER_BUCKET ? 'Kitchens, bakery, head office, FM' : bucket,
        qty,
      }))
      .sort((a, b) => b.qty - a.qty),
    total,
    shippedMonths,
    held,
    /*
     * Where it goes when it goes nowhere a brand can claim.
     *
     * Flattened to the two fields the reader needs. The stored shape nests the
     * destination under `top`, and the caller should not have to know that.
     */
    elsewhere: (() => {
      const other = elsewhere.get(article)
      if (!other) return null
      return { destination: other.top?.destination ?? null, total: other.total }
    })(),
  })
}))


/**
 * The non-recipe rows for one brand and window, under the route's own key.
 *
 * Extracted from the fan-out below on 17 Nov 2026 so that `warm.js` can fill
 * EXACTLY the entry a live request will look for. Measured over a month of
 * `perf.log`: `miss:nonRecipe` cost 194.8s per miss and `miss:future-demand`
 * 216.5s, and 41% of component-level requests paid one or both - 85% of the
 * endpoint's total time. The warmer could not reach either, because both are
 * reached from this route rather than from `data.componentLevel`.
 *
 * Shared rather than copied. A warmer that rebuilt this key from its own
 * string would warm an entry nobody asks for the moment either side changed -
 * silently, and the symptom would be indistinguishable from the cache simply
 * not helping. One function, so the two cannot drift.
 *
 * `rows` is the recipe explosion this window already produced. It is passed in
 * rather than fetched because both callers have it: the route computed it a
 * line earlier, and the warmer warms it as its own job. Fetching it again here
 * would be a second query for an answer already in hand.
 */
export async function nonRecipeFor({ ds, f, brand, rows, grain = {} }) {
  /*
   * The same guards the route has always applied, moved with the code they
   * guard. Split by day or branch the constant is a monthly brand figure and
   * cutting it finer would invent a shape it does not have; a recipe-side
   * slicer or a non-RAW node filter is asking a different question.
   */
  if (grain.date || grain.location) return []
  if (f.items?.length || f.recipeGroups?.length || !allowsRaw(f)) return []

  return cached(
    /*
     * The row count joins the key, because the answer depends on it.
     * `nonRecipeRows` excludes the articles THIS window's recipe explosion
     * returned, so a window that answers with 2,714 rows and the same window
     * answering with none are two different questions and must not share an
     * entry.
     */
    `${ds}:nonRecipe:${f.dateFrom}:${f.dateTo}:${rows.length}`,
    () =>
      nonRecipeRows(brand, f, {
        /*
         * What the explosion actually produced here - not every article a
         * recipe names somewhere. An article the recipes could not reach this
         * window has no row to be double counted against, and its warehouse
         * forecast is the only figure there is.
         */
        covered: new Set(rows.map((r) => String(r['Item No.'] ?? '').trim()).filter(Boolean)),
      }),
    // A finished window is held for an hour rather than two minutes: 1,535
    // misses and 4,484 seconds over three weeks. See `ttlForWindow`.
    { seconds: ttlForWindow(f?.dateTo) }
  ).catch((err) => {
    console.warn(`  [non-recipe] ${brand.code}: ${err.message}`)
    return []
  })
}

/*
 * Exported so the integration route (routes/integration.js) can run exactly
 * this pipeline in-process. The Procurement page and the supplier portal then
 * read the same figure by construction rather than by agreement.
 */
export async function componentLevel(req, res) {
  if (pageDenied(req, res, COMPONENT_PAGES)) return
  const g = guardMany(req, res)
  if (!g) return
  // Recorded for the replay warmer by its wrapper (responseCache.js).
  const grain = grainOf(req)
  const omit = omitsOf(req)
  /*
   * The per-SITE columns, unless the caller has said it will not read them.
   *
   * `Site_Outbound_Qty` and `Site_Forecast_Qty` are the only things these two
   * passes add, and the Procurement page shows neither - it has no site column
   * at all. Producing them costs `siteForecastFor` once per brand, which is
   * nine Power BI queries on a nine-brand request, and Procurement makes one
   * request per month.
   *
   * `withSiteOutbound` is skipped alongside it for the same reason, though it
   * costs nothing extra on its own: the lookup behind it is already fetched
   * for `siteOnlyRows` below, which decides which rows EXIST and so cannot be
   * skipped.
   */
  const wantSite = !omit.has('site')
  const wantRawL1 = (() => {
    const src = req.method === 'POST' ? req.body || {} : req.query || {}
    return src.rawL1 === true || String(src.rawL1 ?? '') === 'true'
  })()
  /*
   * Non-Recipe Forecast Qty ALONE - 7 Dec 2026, for Procurement, so it carries
   * Stock Article's figure without also paying for the rest of `rawL1`
   * (negative-consumption flags, the full MC breakdown).
   */
  const wantNonRecipe = (() => {
    const src = req.method === 'POST' ? req.body || {} : req.query || {}
    return wantRawL1 || src.nonRecipe === true || String(src.nonRecipe ?? '') === 'true'
  })()
  /*
   * Which production sources this request is really asking for.
   *
   * The intersection of what it asked for and what the account may see, so a
   * page grant narrows the extra rows exactly as it narrows the real ones - one
   * rule, applied in both places. Null when no source is pinned at all, which is
   * Stock Article, and which is how those rows are kept off that page.
   */
  /*
   * The departmental pin counts as asking for its site - fixed 21 Nov 2026.
   *
   * Production and Swish Bakery stopped sending `prodSources` on 18 Nov, so
   * this resolved to null for them and switched off the pre-fan
   * `movedAnywhere` / `forecastBy` pass. That pass is the 29-30 Sep fix for
   * dormant articles: without it they land on the first brand carrying blank
   * Forecast and Acc%, which is exactly what `Asian Chicken Sauce (PA)` and
   * `BACON ERMG` did before it existed.
   */
  const pinnedSources = (g.parts[0]?.f?.responsibility ?? [])
    .map((d) => SOURCE_FOR_DEPARTMENT.get(d))
    .filter(Boolean)
  const asked = [...(g.parts[0]?.f?.prodSources ?? []), ...pinnedSources]
  const permittedSources = allowedProdSources(req.user)
  const sourcesAsked = asked?.length
    ? permittedSources
      ? asked.map(String).filter((v) => permittedSources.includes(v))
      : asked.map(String)
    : permittedSources

  /*
   * Which site-classified articles moved for ANY brand in this window.
   *
   * The per-site pages are a list of what each site is responsible for, so an
   * article must appear whether or not it happened to move in the month on
   * screen - asked for on 29 Sep 2026, after `Asian Chicken Sauce (PA)` and
   * others went missing from a narrow window exactly as `BACON ERMG` had.
   *
   * The two cases need different handling and that is the whole difficulty:
   *
   *   moved for this brand   a row on each brand that received it, carrying
   *                          real outbound - several brands is correct, because
   *                          each really did receive some.
   *   moved for nobody       ONE row, or all nine brands get a blank copy,
   *                          which is the 8,605-row inflation that was reported
   *                          within minutes of the first attempt.
   *
   * So the union is computed here, once, and the leftovers are handed to a
   * single brand's pass below. Every call is cached and the fan-out reads the
   * same entries again, so this costs one set of queries, not two.
   */
  const movedAnywhere = new Set()
  /*
   * And which brand can actually SAY something about each of them.
   *
   * An article that did not move in the window still has six months of site
   * history behind it, so the rate model has a figure for it - but that figure
   * is per brand, and so is the outbound beside it. Attaching the row to an
   * arbitrary brand (the first one) put it where neither lookup could answer,
   * and every column came out blank. Reported immediately, and fairly: a row
   * that exists only to show dashes is barely better than no row.
   *
   * So the row goes to the brand whose site FORECAST covers the article. That
   * is the same map `withSiteForecast` reads a few lines below, so a row placed
   * here is guaranteed to be populated there rather than hoping.
   */
  const forecastBy = new Map()
  if (sourcesAsked && !grain.date && !grain.location) {
    /*
     * Every brand at once, then folded in a fixed order.
     *
     * This loop used to await one brand before starting the next, so nine
     * brands cost nine round trips end to end for two lookups that have
     * nothing to say to each other. Both are cached, which hides it once the
     * entries are warm and does nothing at all for the first request after a
     * restart — which is the one anybody notices.
     *
     * The fold stays sequential and in `g.parts` order. It builds a Set and a
     * Map of Sets, so the result does not actually depend on that order, but
     * pinning it means the answer cannot start varying with which query
     * happened to return first.
     */
    const looked = await Promise.all(
      g.parts.map(async (p) => {
        const code = p.brand.chain ?? p.brand.code
        const [held, fc] = await Promise.all([
          siteOutboundByArticle(code, p.f).catch(() => null),
          siteForecastFor(code, p.f).catch(() => null),
        ])
        return { p, held, fc }
      })
    )
    for (const { p, held, fc } of looked) {
      for (const a of held?.keys() ?? []) movedAnywhere.add(a)
      for (const a of fc?.keys() ?? []) {
        if (!forecastBy.has(a)) forecastBy.set(a, new Set())
        forecastBy.get(a).add(p.brand.code)
      }
    }
  }
  /*
   * The brand that carries an article nothing can say anything about.
   *
   * Only reached when no brand moved it AND no brand forecasts it - a genuinely
   * dormant line. It still gets one row, because these pages are the list of
   * what a site is responsible for, and a dormant article is a fact worth
   * seeing rather than an omission.
   */
  const unmovedCarrier = g.parts[0]?.brand?.code ?? null

  /*
   * Brand destinations only, on Production and Swish Bakery - 30 Sep 2026.
   *
   * Those two pages list what a site makes FOR THE BRANDS. An article a site
   * only ever sends somewhere else - to FM, back to the Central Warehouse, or
   * to another site - has no brand quantity, so every figure on its row is
   * blank and it reads as missing data rather than as work done for someone
   * else.
   *
   * The test is evidence, not a name: an article stays if a brand received it
   * in the window, or if a brand's rate model forecasts it. Only the rows where
   * neither is true - the `unmovedCarrier` case below - are dropped.
   *
   * YELO Factory is deliberately NOT in this set. Every one of its articles
   * sends 100% of its output to non-brand destinations, so this rule would
   * empty the page completely; that page has its own all-destination Outbound
   * for exactly that reason. Unclassified is out of it too - its whole purpose
   * is to show what no rule has placed yet, and hiding half of that defeats it.
   */
  const BRAND_ONLY_SOURCES = new Set(['Central Kitchen / CPU', 'Bakery'])
  const brandDestinationsOnly =
    Boolean(sourcesAsked?.length) && sourcesAsked.every((v) => BRAND_ONLY_SOURCES.has(v))

  // Once, for every brand, before the fan-out — not once per brand inside it.
  const mtdAll = grain.date ? null : await liveOutboundToDate(g.parts)

  /*
   * NEGATIVE-CONSUMPTION EXCLUSION, read-only - 2 Dec 2026, on request. Which
   * brand + article + month pairs have negative consumption in at least one
   * branch, so the page can offer Product mix Cons. Acc% without them. Only on
   * the pages that show that score (Stock Article, the production pages) and
   * never on a day or branch split, where the score is blank anyway. Nothing
   * changes on the rows unless the reader switches the page's filter; see
   * insights/negativeConsumption.js.
   */
  const negFlags =
    (sourcesAsked === null || sourcesAsked?.length || wantRawL1) && !grain.date && !grain.location
      ? await Promise.race([
          negativeConsumptionFlags({
            from: g.parts[0]?.f?.dateFrom ?? null,
            to: g.parts[0]?.f?.dateTo ?? null,
            brands: g.parts.map((p) => p.brand.code),
          }),
          new Promise((r) => setTimeout(() => r(null), 5_000)),
        ]).catch((err) => {
          console.warn(`  [negative-consumption] unavailable: ${String(err.message).slice(0, 90)}`)
          return null
        })
      : null

  /*
   * FINAL FORECAST, ONE SERVER FIGURE - 16 Dec 2026, on approval. See
   * insights/brandFinalForecast.js for the rule and finalForecastStamp.js for
   * the row shape. Decided per brand inside the fan-out below, for one calendar
   * month at a time:
   *
   *   one month          the fan-out stamps it directly
   *   several months     each month is built on its own (`finalPost`), at most
   *                      two at once, and the window's figure is their sum
   *   a branch view      the brand figure comes from a build without the branch
   *                      and is split by branch in the fan-out (WH never is)
   *
   * Only where NR Brand is built (`wantNonRecipe`: Stock Article, Production,
   * Swish Bakery, Procurement) and never on a day split, where MC has nothing to
   * say. `legacyFinal` is Procurement v1, which keeps its own rule unchanged and
   * must see the rows exactly as before - no brand-level Recipe Kind either.
   */
  const finalSrc = req.method === 'POST' ? req.body || {} : req.query || {}
  const legacyFinal = finalSrc.legacyFinal === true || String(finalSrc.legacyFinal ?? '') === 'true'
  const finalSub = finalSrc.__finalSub ?? null
  const finalOn = wantNonRecipe && !grain.date && !legacyFinal
  const finalWindow = g.parts[0]?.f ?? null
  const finalPieces = monthPieces(finalWindow?.dateFrom, finalWindow?.dateTo)
  const finalMulti = finalOn && finalSub !== 'month' && finalPieces.length > 1
  const finalBranch = finalOn && Boolean(grain.location || finalWindow?.locations?.length)
  const finalMonth = finalPieces[0]?.month ?? monthOf(finalWindow?.dateFrom)
  const ownership = legacyFinal
    ? null
    : await recipeOwnership().catch((err) => {
        console.warn(`  [final-forecast] recipe ownership unavailable: ${String(err.message).slice(0, 90)}`)
        return null
      })
  const ownersOf = ownership ? (a) => ownersFrom(ownership, a) : null
  const finalMc = finalOn && !finalMulti && !finalBranch ? await mcDecisionInputs([finalMonth]) : null
  // Articles used at the Central Kitchen / Bakery: MC 0 in a brand's stores keeps Product Mix for them.
  const kitchen =
    finalOn && !finalMulti && !finalBranch
      ? await kitchenIngredients().catch((err) => {
          console.warn(`  [final-forecast] kitchen ingredients unavailable: ${String(err.message).slice(0, 90)}`)
          return null
        })
      : null
  const branchEntries = finalBranch
    ? await componentLevelInProcess(req, { ...finalSrc, grain: [], locations: [], __finalSub: 'brand' })
        .then(entriesFromRows)
        .catch((err) => {
          console.warn(`  [final-forecast] brand figures for the branch split unavailable: ${String(err.message).slice(0, 120)}`)
          return null
        })
    : null

  const results = await g.fanOut(async ({ ds, f, brand }) => {
    // A future-only window (dateFrom > today) has no actual consumption data.
    // Non-recipe articles are pre-computed into the component cache alongside
    // recipe articles, so the separate nonRecipeFor / mcExtra / siteOnly calls
    // can be skipped when the cache covers them.
    const futureWindow = (() => {
      const from = String(f?.dateFrom ?? '').slice(0, 10)
      return /^\d{4}-\d{2}-\d{2}$/.test(from) && from > new Date().toISOString().slice(0, 10)
    })()
    const nrCached = futureWindow && needsYearForecast(f) && hasNonRecipeCache(brand.code)
    /*
     * A planned year's recipe rows come from the forecast store, decided here
     * rather than in the data layer - 3 Dec 2026, insights/futureYear.js. The
     * production server's copy of that layer is preserved by its installer and
     * answered 2027 from Power BI, which returns an empty table and no error;
     * Stock Article then showed its non-recipe rows alone and said nothing.
     */
    /*
     * When the year forecast store is unavailable (Snowflake not configured or
     * the build has not run), the recipe rows genuinely cannot be produced —
     * but the non-recipe pipeline (NR Brand, WH Forecast) still works because
     * it reads Power BI FORECAST (2) and PGlite, neither of which needs
     * Snowflake. Catching the year-forecast error and continuing with empty
     * recipe rows lets that pipeline run; recipe brands will be flagged
     * PM_COVERAGE_UNAVAILABLE while non-recipe brands get their figure.
     */
    let yearForecastFailed = false
    const rows = needsYearForecast(f)
      ? await futureYearComponentRows(f.brand, f, grain).catch((err) => {
          if (err.futureYear) {
            yearForecastFailed = true
            console.warn(`  [year-forecast] ${brand.code} ${monthOf(f.dateFrom)}: recipe unavailable, non-recipe pipeline will run`)
            return []
          }
          throw err
        })
      : await data.componentLevel(f, ds, grain)

    /*
     * The items no recipe covers, appended.
     *
     * Gloves and packaging are as much a warehouse requirement as flour, and
     * leaving them off this page meant the one list somebody orders from was
     * missing a third of what they order. They arrive already forecast, from
     * the constant measured against last month's outbound.
     *
     * Not when the table is split by day or branch: the constant is a monthly
     * figure per brand, and cutting it finer would be inventing a shape it
     * does not have.
     */
    /*
     * Cached like everything else on this page.
     *
     * This was the one call on the route that went straight to its source on
     * every request, so the Ingredients page could never be fully warm however
     * often it was loaded. Keyed on the brand and the window, which is all it
     * depends on.
     */
    const extra = nrCached ? [] : await nonRecipeFor({ ds, f, brand, rows, grain })

    /*
     * NON-RECIPE ROWS FROM MC CONSUMPTION — 10 Dec 2026. Articles a brand's
     * shops consume (MC data) but the warehouse never shipped to that brand.
     * Same guards as the outbound-based rows above: monthly, brand-level only.
     */
    const mcExtra =
      !nrCached && wantNonRecipe && !grain.date && !grain.location && !f.items?.length && !f.recipeGroups?.length && allowsRaw(f)
        ? await nonRecipeRowsFromMcConsumption(brand.code, {
            allBrands: g.parts.map((p) => p.brand.code),
            covered: new Set(rows.map((r) => String(r['Item No.'] ?? '').trim()).filter(Boolean)),
            outboundArticles: new Set(extra.map((r) => String(r['Item No.'] ?? '').trim()).filter(Boolean)),
          }).catch((err) => {
            console.warn(`  [mc-non-recipe] ${brand.code}: ${String(err.message).slice(0, 90)}`)
            return []
          })
        : []

    /*
     * The site-classified articles the recipe explosion never returned.
     *
     * Only for a request that pins a production source - the four per-site
     * pages and the Production page, which is the only caller that sends
     * `prodSources`. Stock Article never asks, and its population is unchanged.
     *
     * Added 29 Sep 2026 after an audit found the per-site pages showing a third
     * of what the classification places: 324 of 954 for the kitchen, 33 of 107
     * for the bakery, and 0 of 9 for the Yelo Factory, whose page was therefore
     * empty. See `siteArticles.js` for the two filters that caused it.
     *
     * Skipped at a finer grain for the same reason `extra` is: these rows carry
     * no date and no branch, so splitting by either would place them arbitrarily.
     */
    const siteOnly =
      nrCached || grain.date || grain.location || f.items?.length || f.recipeGroups?.length
        ? []
        : await siteOnlyRows(new Set(rows.map((r) => String(r['Item No.'] ?? '').trim())), {
            sources: sourcesAsked,
            /*
             * The Prod. type filter, which Power BI applied to `rows` and which
             * nothing applied to these until 30 Sep 2026 - so a page locked to
             * PA and PREP still got the classification's RAW articles here.
             */
            nodeTypes: f.nodeTypes,
            /*
             * Scoped to what THIS brand received, so an article gets a row on
             * the brand that has it and not on all nine. Cached and read again
             * by `withSiteOutbound` a few lines below, so this costs nothing.
             */
            hasOutbound: new Set(
              (await siteOutboundByArticle(brand.chain ?? brand.code, f).catch(() => null))?.keys() ??
                []
            ),
            /*
             * The articles nothing moved, given to ONE brand's pass so they are
             * listed once rather than nine times. `movedAnywhere` is the union
             * computed before the fan; `siteOnlyRows` narrows it to the sites
             * this request asked for, so a page only ever gains its own.
             */
            /*
             * Marks the rows that reached no brand, so the brand column can be
             * left alone for them a few lines below.
             */
            markUnattributed: (a) => !movedAnywhere.has(a) && !forecastBy.get(a)?.size,
            alsoInclude: {
              has: (a) => {
                // It moved somewhere: that brand's own pass takes it, with real
                // outbound on the row.
                if (movedAnywhere.has(a)) return false
                const who = forecastBy.get(a)
                // A brand that forecasts it gets the row, so Forecast and Acc%
                // have something to show.
                if (who?.size) return who.has(brand.code)
                /*
                 * Nobody can say anything: one row, on the carrier - unless
                 * this page is restricted to brand destinations, where an
                 * article with no brand evidence at all does not belong.
                 */
                if (brandDestinationsOnly) return false
                return brand.code === unmovedCarrier
              },
            },
          }).catch((err) => {
            console.warn(`  [site-articles] ${brand.code}: ${String(err.message).slice(0, 90)}`)
            return []
          })

    const mine = mtdAll?.get(brand.code) ?? null

    // Diagnostic: trace article 104200081 through the pipeline
    {
      const TRACE = '104200081'
      const inRows = rows.some(r => String(r['Item No.'] ?? '').trim() === TRACE)
      const inExtra = extra.some(r => String(r['Item No.'] ?? '').trim() === TRACE)
      const inMc = mcExtra.some(r => String(r['Item No.'] ?? '').trim() === TRACE)
      const inSite = siteOnly.some(r => String(r['Item No.'] ?? '').trim() === TRACE)
      if (inRows || inExtra || inMc || inSite) {
        console.warn(`  [trace-104200081] ${brand.code}: rows=${inRows} extra=${inExtra} mc=${inMc} site=${inSite}`)
      }
    }

    /*
     * Stamped here, inside the per-brand fan, because both figures are read
     * per brand - the destination filter is what makes a quantity this brand's
     * rather than another's. After the merge there is no brand to ask with.
     */
    const merged = [...rows, ...extra, ...mcExtra, ...siteOnly]
    const consumed = futureWindow
      ? await withWhForecast(merged, brand, f)
      : await withConsumption(merged, brand, f, grain, mine)
    /*
     * All destinations on the YELO Factory page only - asked for 30 Sep 2026.
     * Tested on the sources the request actually resolved to, so a page grant
     * cannot widen it: an account restricted to the factory gets the factory's
     * rule, and the Production page, which asks for every site, keeps the
     * brand rule.
     */
    const allDestinations = sourcesAsked?.length === 1 && sourcesAsked[0] === 'YELO Factory'
    const withOutbound = wantSite
      ? await withSiteForecast(
          // Same rule on both, so the forecast and the outbound beside it are
          // comparable.
          await withSiteOutbound(consumed, brand, f, grain, allDestinations),
          brand,
          f,
          grain,
          allDestinations
        )
      : consumed

    /*
     * The stop-at-PA forecast, on the production pages only - 29 Nov 2026.
     *
     * Gated on `sourcesAsked`, which is null for Stock Article and empty for
     * Procurement: those pages neither show the column nor should pay for the
     * Power BI read behind it. The read is cached per brand per month and is
     * shared with Variance Analysis, which already asks the same question.
     */
    /*
     * Not built since 2 Dec 2026: the production pages now show what Stock
     * Article shows (Forecast qty against the complete consumption), on
     * request, so PM Forecast (PA) has no column. `withPaScopeForecast` kept.
     */
    const withPaScope0 = withOutbound
    /*
     * Stock Article's RAW Level-1 PM forecast - 1 Dec 2026. Only when the page
     * asks (`rawL1`), so Production, Procurement and the integration route do
     * not pay for it. See insights/rawL1Forecast.js.
     */
    /*
     * PM Forecast (store) is no longer built for Stock Article - 2 Dec 2026,
     * on request: the page keeps one forecast, Forecast qty (measured Aug-Oct
     * 2026 against store consumption: 74.6% vs 74.2% on the seven Power BI
     * brands, identical on BBT and YP). `withRawL1Forecast` is kept, unused.
     * `wantRawL1` still marks a Stock Article request for the rules below.
     */
    const withPaScope1 = withPaScope0
    // PM theoretical beside consumption - 2 Dec 2026. Only on the pages that
    // show it (Stock Article, the production pages), not Procurement.
    // Not for Stock Article since 2 Dec 2026 (column removed on request; Actual
    // qty carries the same figure there) - the production pages keep it.
    // Not built for the production pages either since 2 Dec 2026 (column removed there too).
    const withPaScope2 = withPaScope1
    // The forecast the negative-consumption rule sets aside, per brand (2 Dec 2026).
    const withPaScope = negFlags
      ? await stampNegativeForecast(withPaScope2, brand.code, negFlags, (span) => {
          // Same gate as the rows above: a sub-span of a planned year is still
          // a planned year, and must not fall through to Power BI either.
          const win = { ...f, dateFrom: span.from, dateTo: span.to }
          return needsYearForecast(win)
            ? futureYearComponentRows(win.brand, win, grain)
            : data.componentLevel(win, ds, grain)
        })
      : withPaScope2

    /*
     * PER-BRAND NR_Brand_Forecast_Qty — 10 Dec 2026. Each brand's own MC
     * consumption forecast, stamped inside the fan-out where the brand is known.
     */
    const withBrandForecast =
      wantNonRecipe && !grain.date && !grain.location
        ? await withPerBrandNonRecipeForecast(withPaScope, {
            brand: brand.code,
            allBrands: g.parts.map((p) => p.brand.code),
            filters: f,
            isTarget: (r) => Boolean(String(r['Item No.'] ?? '').trim()),
          })
        : withPaScope

    /*
     * Only stamped when the table is actually split by brand: carrying it
     * otherwise would make every row look brand-specific after the merge.
     *
     * And never on a row that reached no brand. Those are the articles a site
     * issued somewhere that is not a brand - to FM, back to the warehouse, or
     * to another site - and they are put on one brand's pass purely so they
     * appear once. Stamping that brand claimed it had received them:
     * `BBT BEEF FILLING DYNAMITE (PA)` went from the Centeral Kitchen to SWISH
     * BAKERY and the page said BBT, with every figure blank beside it. Reported
     * 29 Sep 2026. The article belongs to the SITE, which is the page it is on;
     * the brand column has nothing true to say and now says nothing.
     */
    /*
     * The brand's own Recipe Kind and Final Forecast (16 Dec 2026), while the
     * rows are still this brand's alone. `rows.length` is the brand's recipe
     * build: it returned something, so a recipe brand with no mix row for an
     * article really has no forecast demand for it (0), rather than no data.
     */
    let withFinal = legacyFinal
      ? withBrandForecast
      : stampBrandFinal(withBrandForecast, {
          brand: brand.code,
          month: finalMonth,
          owners: ownersOf,
          mc: finalMc,
          pmBuildOk: rows.length > 0,
          withFinal: finalOn && !finalBranch,
          relabel: Boolean(ownersOf),
          kitchen,
        })
    if (finalBranch && branchEntries) {
      // The native branch Product Mix over EVERY branch: with a branch filter
      // the rows above hold the picked ones only, and shares need them all.
      const fAll = { ...f, locations: [] }
      const pmSource = f.locations?.length
        ? await (needsYearForecast(fAll)
            ? futureYearComponentRows(fAll.brand, fAll, { location: true })
            : data.componentLevel(fAll, ds, { location: true })
          ).catch(() => [])
        : rows
      const weigher = await nrBranchWeigher(brand, f).catch((err) => {
        console.warn(`  [final-forecast] ${brand.code} branch weights unavailable: ${String(err.message).slice(0, 90)}`)
        return null
      })
      withFinal = allocateBranchFinal(withFinal, {
        brand: brand.code,
        entries: entriesForBrand(branchEntries, brand.code),
        nativePm: nativePmOf(pmSource),
        nrWeigher: weigher,
        splitByBranch: Boolean(grain.location),
        keep: f.locations?.length ? new Set(f.locations.map((l) => toFoodics(brand.code, l))) : null,
      })
    }

    return grain.brand
      ? withFinal.map((r) =>
          r.__unattributed ? r : { ...r, CHAINID: brand.code }
        )
      : withFinal
  })

  /*
   * Several months: each built on its own and added (16 Dec 2026), then the
   * top-level fields of any row carrying several brands read 'Mixed'.
   */
  const finalPost = async (rows) => {
    if (!finalOn) return rows
    let out = rows
    if (finalMulti && !finalBranch) {
      const monthly = []
      const failed = []
      let next = 0
      await Promise.all(
        Array.from({ length: Math.min(2, finalPieces.length) }, async () => {
          while (next < finalPieces.length) {
            const p = finalPieces[next++]
            try {
              monthly.push(
                await componentLevelInProcess(req, { ...finalSrc, dateFrom: p.from, dateTo: p.to, grain: [], __finalSub: 'month' })
              )
            } catch (err) {
              failed.push(p.month)
              console.warn(`  [final-forecast] month ${p.month} unavailable: ${String(err.message).slice(0, 120)}`)
            }
          }
        })
      )
      const combined = combineMonthlyEntries(monthly)
      out = stampMonthlyFinal(out, combined, { brandSplit: grain.brand })
      if (failed.length) {
        const note = `months_unavailable:${failed.sort().join(',')}`
        out = out.map((r) => (r.Final_Forecast_Brands ? { ...r, Final_Forecast_Status: note } : r))
      }
    }
    // Demand no brand carries (16 Dec 2026): the WH Forecast, at brand level only.
    if (finalBranch) {
      if (branchEntries) out = nonBrandBranchFinal(out, branchEntries, { splitByBranch: Boolean(grain.location) })
    } else if (!finalMulti) {
      out = stampNonBrandFinal(out, { month: finalMonth, brandSplit: Boolean(grain.brand) })
    }
    return reconcileFinalTop(out)
  }
  const window = g.parts[0].f
  // A window entirely in a future year has no warehouse actuals, no current
  // stock, no open POs — skip those enrichment lookups entirely so the page
  // loads in milliseconds instead of waiting for Power BI.
  const futureOnly = (() => {
    const from = String(window?.dateFrom ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return false
    const today = new Date().toISOString().slice(0, 10)
    return from > today
  })()
  const pinnedDepartment = window?.responsibility?.length === 1 ? window.responsibility[0] : null
  /*
   * Every brand this request really covers, for `withOracleConsumption`.
   *
   * Oracle's consumption is per brand, so the comparison has to be narrowed to
   * the same brands the forecast side was asked for - otherwise a single-brand
   * page would be scored against all nine brands' consumption. Taken from the
   * parts rather than from `window`, which is only the first brand's filters.
   */
  const brandCodes = g.parts.map((p) => p.brand.code)
  /*
   * Only the Consumption page gets Oracle's own articles appended - see
   * `withOracleConsumption`. Stock Article and Procurement read this same route
   * and are recipe views.
   */
  const consumptionView = consumptionViewOf(req)
  /*
   * Rows whose outlet the KST MAP never mapped to a brand, and when to show them.
   *
   * Measured 9 Nov 2026 over October: 4,073 article rows carry a blank Brand -
   * FM's own sites and the outlets left unresolved - holding 11.7% of the
   * table's consumption. The Consumption page is the whole table, so they
   * belong on it.
   *
   * But only while the reader is looking at EVERY brand. They belong to no
   * brand, so beside a single brand's 571 articles they would add 4,073 rows
   * that are not that brand's and swamp the page - a brand filter has to mean
   * what it says. Narrow to one brand and the page is that brand's rows; widen
   * to all and the unmapped rows come back.
   */
  const allBrands = brandCodes.length >= config.brands.length
  const includeUnmapped = consumptionView && allBrands

  /*
   * No cost-centre scope for Transaction Type any more - removed 31 Oct 2026.
   *
   * This used to narrow the column to the brands on screen. That is what made
   * Internal TRF read as a brand-to-brand idea: every warehouse-to-production
   * movement, which is what an internal transfer actually IS, fell outside the
   * brand codes and was discarded before it could be classified.
   *
   * The brand/Swish distinction now lives in `costCentreKind`, where it decides
   * WHICH value a movement gets rather than whether it is seen at all. So the
   * answer is global per article, which is also what makes it cacheable once
   * per window instead of once per brand selection.
   */
  // One local query per brand, and the answer is a few dozen numbers.
  const sales = await salesByDay(g.parts)

  // The shops whose stock counts: the brands on screen, plus the kitchens and
  // bakery the page already adds under the catch-all.
  const buckets = [...g.parts.map((p) => p.brand.code), OTHER_BUCKET]

  /*
   * The enrichment lookups, started together instead of one after another.
   *
   * The chain below reads as a pipeline and runs as one: each `with…` pass
   * takes the rows the previous pass produced, so they cannot be reordered or
   * overlapped. But the pass itself is two separate things — fetching a map of
   * articles, then stamping it onto the rows — and only the second half
   * genuinely depends on what came before. The first half was paying full
   * latency in series for maps that have nothing to do with each other: what
   * the warehouse supplies, how each article behaves, its category, its pack
   * size, which site makes it, its safety stock, its open purchase orders.
   *
   * Every one of these goes through `cached()`, which shares an in-flight
   * promise for a key rather than issuing a second query. So starting them here
   * does not add work — it moves the waiting to one place, and by the time each
   * pass asks for its map the answer is already on its way or already there.
   *
   * Nothing is read from these promises. They are started for their effect on
   * the cache and the chain below is untouched, so the figures it produces are
   * the same figures in the same order; only the clock is different. The
   * rejections are swallowed here for the same reason — each pass still does
   * its own `.catch`, and an unhandled rejection from a prefetch would take the
   * process down for an error the chain is about to handle properly.
   */
  const admin = seesStockDetail(req.user)
  const fine = Boolean(grain.date || grain.location)
  /*
   * The open-PO book, unless the caller has said it will not read it.
   *
   * Still gated on `admin` exactly as it was — the omission can only narrow
   * what is returned, never widen it past what this account may see.
   */
  const poAdmin = admin && !omit.has('openPo')
  const asAt =
    clampAsAt(window?.dateTo ? String(window.dateTo).slice(0, 10) : null, cube.lastActualDate()) ??
    new Date().toISOString().slice(0, 10)
  const warm = futureOnly
    ? [
        // Future-year windows: only the lookups that label articles (category,
        // classification, recipe file, FM). Warehouse stock, open POs, store
        // stock and ordering channels do not exist for a year that has not
        // started and would only add Power BI latency for empty answers.
        fmOnlyArticles(),
        recipeMasterArticles(),
        classifyArticles({ asAt }),
        categoryByArticle(),
        productionSourceByArticle(),
      ]
    : [
        warehouseSourcedArticles(),
        channelsForWindow(window?.dateFrom ?? null, window?.dateTo ?? null),
        fmOnlyArticles(),
        recipeMasterArticles(),
        classifyArticles({ asAt }),
        categoryByArticle(),
        productionSourceByArticle(),
        ...(admin ? [packByArticle()] : []),
        ...(admin && !fine ? [safetyStockByArticle(), warehouseStockNow()] : []),
        ...(poAdmin && !fine ? [openPoByArticle(window?.dateTo ?? null)] : []),
        ...(!fine ? [storeStock({ dateFrom: window?.dateFrom, dateTo: window?.dateTo, buckets })] : []),
        purchasesByArticle(),
        transfersByArticle(),
        receiptsByArticle(),
        grnByArticle(),
        articleStatusForWindow({ from: window?.dateFrom ?? null, to: window?.dateTo ?? null }),
      ]
  for (const p of warm) p.catch(() => {})

  /*
   * NON-RECIPE FORECAST QTY - 3 Dec 2026, on request. Stock Article only
   * (`wantRawL1` marks its request), outermost, so no existing pass sees it and
   * every existing figure is exactly what it was. One consolidated figure per
   * non-recipe RAW article across the brands on screen - see
   * insights/nonRecipeRawForecast.js. Not on a day or branch split: the figure
   * is the article's for the window and cannot be cut finer without inventing
   * an allocation.
   */
  const finishRows = (rows) =>
    !futureOnly && wantNonRecipe && !grain.date && !grain.location
      ? withNonRecipeRawForecast(rows, {
          brands: brandCodes,
          filters: window,
          isTarget: (r) => Boolean(String(r['Item No.'] ?? '').trim()),
        })
      : rows

  const stampSupplySource = async (rows) => {
    if (!pinnedDepartment) return rows
    const [transfers, grn] = await Promise.all([
      transfersByArticle().catch(() => null),
      grnByArticle().catch(() => null),
    ])
    return rows.map((r) => {
      const nt = String(r['Node Type'] ?? '').trim().toUpperCase()
      if (nt !== 'RAW') return r
      const article = String(r['Item No.'] ?? '').trim()
      if (!article) return r
      const ss = supplySourceForSite(article, pinnedDepartment, transfers, grn)
      return ss ? { ...r, Supply_Source: ss } : r
    })
  }

  // For future-year windows, the warehouse enrichment passes (supply, ordering
  // channel, store stock, open POs, safety stock, warehouse stock) would call
  // Power BI for data that does not exist yet and return empty. Skip them so
  // the page loads in milliseconds instead of waiting for round trips.
  const skipWh = (fn) => futureOnly ? async (rows, ...a) => rows : fn
  const addWarehouseWideFn = futureOnly ? async (rows) => rows : addWarehouseWide
  const withSupplyFn = skipWh(withSupply)
  const withOrderingChannelFn = skipWh(withOrderingChannel)
  const withStatusFn = skipWh(withStatus)
  const withStoreStockFn = skipWh(withStoreStock)
  const withOpenPoFn = skipWh(withOpenPo)
  const withSafetyStockFn = skipWh(withSafetyStock)
  const withOracleConsumptionFn = futureOnly
    ? async (rows) => rows
    : (rows, ...a) => withOracleConsumption(rows, ...a)

  if (g.single) {
    const singleRows = await finalPost(await stampSupplySource(await finishRows(await withArticleStatus(await withOracleConsumptionFn(narrowToBrands(await withFmArticles(await withIngredientDemand(await withResponsibility(await withProductionSource(await withRoundedForecast(await withCategory(withRecipeKind(
        await withRecipeFile(await withSafetyStockFn(
          await withOpenPoFn(
            await withStoreStockFn(
              await withStatusFn(
                await withOrderingChannelFn(await withSupplyFn(
                  await addWarehouseWideFn(results[0], window, grain, mtdAll?.get(OTHER_BUCKET)),
                  window
                ), window),
                window
              ),
              window,
              buckets,
              grain,
              seesStockDetail(req.user)
            ),
            window,
            grain,
            poAdmin
          ),
          window,
          grain,
          seesStockDetail(req.user)
        )),
        window
      ), window), seesStockDetail(req.user)), window, req.user), window, req.user), { department: pinnedDepartment, brands: brandCodes, window })), { brandCodes, brandSplit: grain.brand, totalBrands: config.brands.length }), window, brandCodes, { brandSplit: grain.brand, fullTable: consumptionView, includeUnmapped, branchGrain: Boolean(grain.location) && !grain.date, fullBreakdown: (wantRawL1 || Boolean(sourcesAsked?.length)) && !consumptionView }).then((rs) => stampNegativeConsumption(rs, negFlags, brandCodes)), window))))
    return res.json({ sales, rows: singleRows })
  }

  // Components are shared recipes, so the same item in two brands is genuinely
  // the same thing to order — these do add up.
  const multiRows = await finalPost(await stampSupplySource(await finishRows(await withArticleStatus(await withOracleConsumptionFn(narrowToBrands(await withFmArticles(await withIngredientDemand(await withResponsibility(await withProductionSource(await withRoundedForecast(await withCategory(withRecipeKind(
      await withRecipeFile(await withSafetyStockFn(
        await withOpenPoFn(
          await withStoreStockFn(
            await withStatusFn(
              await withOrderingChannelFn(await withSupplyFn(
                await addWarehouseWideFn(
                  grain.brand ? results.flat() : merged(results),
                  window,
                  grain,
                  mtdAll?.get(OTHER_BUCKET)
                ),
                window
              ), window),
              window
            ),
            window,
            buckets,
            grain,
            seesStockDetail(req.user)
          ),
          window,
          grain,
          poAdmin
        ),
        window,
        grain,
        seesStockDetail(req.user)
      )),
      window
    ), window), seesStockDetail(req.user)), window, req.user), window, req.user), { department: pinnedDepartment, brands: brandCodes, window })), { brandCodes, brandSplit: grain.brand, totalBrands: config.brands.length }), window, brandCodes, { brandSplit: grain.brand, fullTable: consumptionView, includeUnmapped, branchGrain: Boolean(grain.location) && !grain.date, fullBreakdown: (wantRawL1 || Boolean(sourcesAsked?.length)) && !consumptionView }).then((rs) => stampNegativeConsumption(rs, negFlags, brandCodes)), window))))
  res.json({ sales, rows: multiRows })
}

/**
 * The component-level answer for another window, run in-process - 16 Dec 2026,
 * for Final Forecast's month-by-month builds and the brand figures a branch
 * view splits. Same account, same scope, the same handler the page calls (as
 * Procurement's integration does), so nothing is recomputed a second way.
 * Each answer kept 30 minutes, keyed on the account and the exact request.
 */
const FINAL_SUB_TTL = 30 * 60 * 1000
const finalSubCache = new Map()
function componentLevelInProcess(parent, body) {
  const key = JSON.stringify([
    parent.user?.id ?? null,
    parent.user?.role ?? null,
    parent.user?.department ?? null,
    parent.user?.pages ?? null,
    parent.scope ?? null,
    body,
  ])
  const now = Date.now()
  for (const [k, v] of finalSubCache) if (now - v.at >= FINAL_SUB_TTL) finalSubCache.delete(k)
  const hit = finalSubCache.get(key)
  if (hit) return hit.promise
  const promise = (async () => {
    let status = 200
    let out = null
    const res = {
      status(c) {
        status = c
        return this
      },
      json(b) {
        out = b
        return this
      },
      set() {
        return this
      },
      setHeader() {},
    }
    await componentLevel({ method: 'POST', body, query: {}, headers: {}, user: parent.user, scope: parent.scope }, res)
    if (status !== 200) throw new Error(out?.error || `component-level answered ${status}`)
    return out?.rows ?? []
  })()
  finalSubCache.set(key, { at: now, promise })
  promise.catch(() => finalSubCache.delete(key))
  return promise
}

api.all('/component-level', handleKept('component-level', async (req, res) => {
  pageStarted()
  try { await componentLevel(req, res) } finally { pageFinished() }
}))

/**
 * The production plan's measures across however many brands were asked for.
 *
 * Plan_Date is not summed — it is the day the plan covers, which every brand
 * agrees on because they all read it from the same TODAY(). The latest is taken
 * rather than the first so a brand whose model has not refreshed cannot make
 * the whole page claim an older day than it is showing.
 */
function mergePlanKpis(list) {
  const kpis = list.reduce(
    (acc, r) => ({
      Tomorrow_Forecast_Qty: acc.Tomorrow_Forecast_Qty + (Number(r?.Tomorrow_Forecast_Qty) || 0),
      Products_To_Prepare: acc.Products_To_Prepare + (Number(r?.Products_To_Prepare) || 0),
      High_Demand_Products: acc.High_Demand_Products + (Number(r?.High_Demand_Products) || 0),
      Low_Demand_Products: acc.Low_Demand_Products + (Number(r?.Low_Demand_Products) || 0),
      Today_Forecast_Qty: acc.Today_Forecast_Qty + (Number(r?.Today_Forecast_Qty) || 0),
    }),
    {
      Tomorrow_Forecast_Qty: 0,
      Products_To_Prepare: 0,
      High_Demand_Products: 0,
      Low_Demand_Products: 0,
      Today_Forecast_Qty: 0,
    }
  )
  const latest = (key) => {
    const days = list.map((r) => r?.[key]).filter(Boolean).sort()
    return days.length ? days[days.length - 1] : null
  }
  return { ...kpis, Plan_Date: latest('Plan_Date'), Today_Date: latest('Today_Date') }
}

/**
 * Tomorrow's totals without tomorrow's rows.
 *
 * The Overview shows one figure from the production plan. Asking /production-plan
 * for it would ship several thousand article rows to draw a single card, so the
 * measures are fetched on their own.
 */
api.all('/production-plan/kpis', handleKept('production-plan/kpis', async (req, res) => {
  if (pageDenied(req, res, 'production')) return
  const g = guardMany(req, res)
  if (!g) return

  const results = await g.fanOut(({ ds, f }) => data.productionPlanKpis(f, ds))
  res.json({ kpis: mergePlanKpis(results) })
}))

api.all('/production-plan', handleKept('production-plan', async (req, res) => {
  if (pageDenied(req, res, 'production')) return
  const g = guardMany(req, res)
  if (!g) return

  const results = await g.fanOut(async ({ ds, f, brand }) => {
    const [kpis, rows] = await Promise.all([
      data.productionPlanKpis(f, ds),
      data.productionPlan(f, ds),
    ])
    return { brand, kpis, rows }
  })

  if (g.single) return res.json({ kpis: results[0].kpis, rows: results[0].rows })

  res.json({
    kpis: mergePlanKpis(results.map((r) => r.kpis)),
    rows: results.flatMap((r) => r.rows),
  })
}))

/**
 * Why forecast and actual differ, for the pages that show it to end users.
 *
 * Deliberately its own endpoint rather than bolted onto /summary: the
 * production plan needs it too, it is the same answer for both, and computing
 * it once means the explanation a branch reads is word for word the one head
 * office reads.
 *
 * The window is fixed at the last 30 complete days and ignores the date slicer.
 * "Is this normal for us?" is a question about the recent past, not about
 * whatever range someone happens to have selected.
 */
const CONTEXT_DAYS = 30
/** Only the calendar is needed here — an empty list skips every option query. */
const DATE_ONLY = []

api.all('/context', handleKept('context', async (req, res) => {
  if (pageDenied(req, res, 'summary')) return
  const g = guardMany(req, res)
  if (!g) return
  const { ds, f } = g.parts[0]

  const slicers = await data.slicers({ ...f, dateFrom: undefined, dateTo: undefined }, ds, DATE_ONLY)
  const today = slicers?.dateRange?.today ?? null
  const last = slicers?.dateRange?.lastActual ?? slicers?.dateRange?.max ?? null
  if (!last) return res.json({ enough: false, days: 0 })

  const DAY = 86400000
  const from = new Date(Date.parse(`${last}T00:00:00Z`) - (CONTEXT_DAYS - 1) * DAY)
    .toISOString()
    .slice(0, 10)
  // Location and product filters are kept: a branch asking why its own numbers
  // are off should be answered about its own numbers.
  const window = { ...f, dateFrom: from, dateTo: last }

  // Across several brands the explanation is about the combined numbers, so the
  // series are merged before the rules run — the same way the summary page adds
  // them up.
  const results = await g.fanOut(async (part) => {
    const w = { ...part.f, dateFrom: window.dateFrom, dateTo: window.dateTo }
    const [t, l] = await Promise.all([
      data.trend(w, part.ds),
      data.byLocation(w, part.ds).catch(() => []),
    ])
    return { trend: t, byLocation: l.map((x) => ({ ...x, CHAINID: x.CHAINID ?? part.brand.code })) }
  })

  const trend = mergeTrend(results.map((r) => r.trend))
  const byLocation = mergeRows(results.map((r) => r.byLocation), {
    key: (x) => `${x.CHAINID}|${x.LocationID}`,
    sum: ['Actual_Qty', 'Forecast_Qty'],
  })

  const ctx = buildContext({ trend, byLocation, today })
  res.json({ ...ctx, explanation: explain(ctx), trustNote: trustNote(ctx) })
}))

api.post('/cache/clear', handle(async (req, res) => {
  clearCache()
  // The kept page answers too: Refresh means the figures as of now.
  await clearResponses()
  // Refresh in the corner means "give me the current numbers", so it pulls the
  // recent days into the local copy as well. Deliberately not awaited: it is
  // nine queries against a capacity that may be throttling, and the page should
  // not sit on a spinner for it. The next request picks up whatever landed.
  refreshRecentAll()
  res.json({ ok: true, refreshing: true })
}))

/** What the local copy holds, for the admin panel. */
/*
 * NEW STORE OPENING - 11 Nov 2026.
 *
 * A POST because the forecast is defined by what the user typed, not by a
 * resource that exists: brand, branch name, opening date and three monthly
 * sales figures. Nothing is stored - the result is derived on every call, so
 * changing an input and regenerating cannot leave a stale forecast behind.
 *
 * `requireAuth` rather than `requireRole('admin')`: it reads the same brand
 * forecast every other page reads and writes nothing.
 */
/*
 * STORE SUPPLY & FORECAST - 3 Dec 2026, on request (insights/storeWorkspace.js).
 * Reads the page's own brand, location and date filters through `guardMany`,
 * so a store user is only ever served the stores their account is granted.
 * Kept answers (`handleKept`): a repeat visit is served at once and refreshed
 * behind the reader, keyed on the account and the exact filters.
 */
api.all('/store-workspace/products', requireAuth, handleKept('store-products', async (req, res) => {
  if (pageDenied(req, res, 'stores')) return
  const g = guardMany(req, res)
  if (!g) return
  res.json(await storeProducts(g.parts))
}))

api.all('/store-workspace/articles', requireAuth, handleKept('store-articles', async (req, res) => {
  if (pageDenied(req, res, 'stores')) return
  const kind = String(req.body?.kind ?? req.query?.kind ?? 'recipe')
  if (!['recipe', 'nonrecipe'].includes(kind)) return res.status(400).json({ error: 'kind must be recipe or nonrecipe' })
  const g = guardMany(req, res)
  if (!g) return
  res.json(await storeArticles(g.parts, kind))
}))

api.post('/new-store/forecast', requireAuth, handle(async (req, res) => {
  const body = req.body ?? {}
  const periodSales = Array.isArray(body.periodSales) ? body.periodSales.map(Number) : []
  res.json(
    await newStoreForecast({
      brand: body.brand,
      branchName: String(body.branchName ?? '').trim(),
      openingDate: body.openingDate,
      periodSales,
      exclude: Array.isArray(body.exclude) ? body.exclude : [],
    })
  )
}))

/** The brand's menu for the window, so the reader can pick what to exclude. */
api.get('/new-store/products', requireAuth, handle(async (req, res) => {
  res.json({
    products: await newStoreProducts({
      brand: req.query?.brand,
      openingDate: req.query?.openingDate,
    }),
  })
}))

api.get('/cube', requireRole('admin'), handle(async (req, res) => res.json(await cubeState())))

/*
 * What the next-year forecast has in Snowflake - 2 Dec 2026.
 *
 * Added because its absence was the whole difficulty: when the 2027 forecast
 * was a per-server build, a machine that had never run it showed Products as 0
 * and Stock Article's Product Mix as "-", and there was no way to tell that
 * from a real forecast of nothing without reading the server's startup log. One
 * row per brand with the window it covers answers it in a glance.
 */
api.get(
  '/year-forecast',
  requireRole('admin'),
  handle(async (req, res) => {
    const brands = await yearForecastStatus().catch((err) => ({ error: String(err.message).slice(0, 200) }))
    res.json(
      Array.isArray(brands)
        ? { configured: yearStoreConfigured(), missing: yearStoreMissing(), brands }
        : { configured: yearStoreConfigured(), missing: yearStoreMissing(), brands: [], ...brands }
    )
  })
)
