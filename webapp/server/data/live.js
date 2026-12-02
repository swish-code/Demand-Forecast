import { executeQuery } from '../powerbi/client.js'
import { cached } from '../cache.js'
import * as dax from '../powerbi/dax.js'

/**
 * One DAX query, cached on the query text itself.
 *
 * Option lists are fetched a few at a time as the reader opens each slicer, so
 * the same list gets asked for again inside a larger request moments later. The
 * outer cache is keyed by which lists were requested and cannot see that those
 * two requests overlap; this one can, because a DAX string and a dataset fully
 * determine the answer.
 */
const once = (datasetId, query) => cached(`${datasetId}:dax:${query}`, () => executeQuery(query, datasetId))

/** Power BI dates come back as ISO date-times; the UI only wants the day. */
const day = (v) => (typeof v === 'string' ? v.slice(0, 10) : v)

/** One row expected - SUMMARIZECOLUMNS with only measures returns 0 or 1 rows. */
const single = (rows, fallback = {}) => rows[0] ?? fallback

/**
 * Is this one of the deliberately detailed queries?
 *
 * Splitting a month of products by both branch and day multiplies the result by
 * a couple of orders of magnitude, and Power BI takes correspondingly longer.
 * The eight-second limit exists so an ordinary page never hangs on a slow
 * answer; somebody who has just ticked two extra dimensions has asked for the
 * long one, so give it the room the extract gets rather than failing it.
 */
const heavy = (grain = {}) => Boolean(grain?.date && grain?.location)

/**
 * Is this the model's own measure refusing to compare a Text with an Integer?
 *
 * Narrow on purpose. Anything else - a throttle, a timeout, a bad filter - has
 * to keep failing, because retrying those with a different query would turn a
 * plain error into a slower plain error and hide which one it was.
 */
export function isTypeMismatch(err) {
  const m = String(err?.message ?? '')
  return m.includes('do not support comparing values of type') || m.includes('does not support comparing values of type')
}

/**
 * Component rows, from the model's measure where it works and from our own
 * join where it does not.
 *
 * BBT's [Component_Forecast_Qty] raises on every evaluation - see
 * `componentLevelFallbackQuery` in powerbi/dax.js for why, and for the
 * verification that the two agree everywhere the measure can answer at all.
 * Falling back on the error rather than on the brand means the eight working
 * models never touch the second query, and any model that breaks the same way
 * later is covered without anybody noticing it had to be.
 */
export async function componentLevelRows(filters, datasetId, grain) {
  /*
   * Always the bulk time limit - 1 Dec 2026. A month's recipe explosion for a
   * brand is a big query even at month grain: on 1 Dec, with the capacity
   * busy, ten of them averaged 31 seconds and Stock Article failed with "did
   * not answer within 25s. Tried 2 times." for an answer that was on its way.
   */
  const bulk = { bulk: true }
  try {
    return await executeQuery(dax.componentLevelQuery(filters, grain), datasetId, bulk)
  } catch (err) {
    if (!isTypeMismatch(err)) throw err
    console.warn(
      `  [components] model measure cannot compare Product PLU with Clean_ItemID — rebuilding the join (${datasetId})`
    )
    return executeQuery(dax.componentLevelFallbackQuery(filters, grain), datasetId, { bulk: true })
  }
}

export const liveProvider = {
  /**
   * Slicer options.
   *
   * `need` lists which option sets the caller actually renders. Each one is its
   * own DAX round trip, so a page that shows four slicers should not pay for
   * nine — that was most of the wait on a cold load. The date range is always
   * fetched because every page needs it to resolve its window.
   */
  async slicers(filters, datasetId, need = null, { dateRange = null } = {}) {
    const wanted = need ? new Set(need) : null
    const want = (key) => !wanted || wanted.has(key)
    const maybe = (key, run) => (want(key) ? run() : Promise.resolve(null))

    const [
      brands,
      locations,
      products,
      articles,
      articleNames,
      items,
      recipeGroups,
      nodeTypes,
      prep,
      range,
    ] = await Promise.all([
      maybe('brands', () => once(datasetId, dax.slicerQuery.brands(filters))),
      /*
       * THE BRANCH LIST FALLS BACK TO THE WHOLE CALENDAR WHEN THE WINDOW HAS
       * NONE - 1 Dec 2026.
       *
       * Every slicer list is filtered by the selected window, which is right
       * for products and wrong for branches: a branch is not a property of the
       * dates. Pick January 2027 and the model holds no rows there yet, so the
       * query returned nothing and the Location dropdown read "No values
       * available" - a filter that looks broken rather than a window with no
       * data in it.
       *
       * The dated list still wins wherever it has anything, so nothing changes
       * on a window that holds rows. Only the empty case falls back, and it
       * falls back to the same question asked without dates.
       */
      maybe('locations', async () => {
        const dated = await once(datasetId, dax.slicerQuery.locations(filters))
        if (dated?.length) return dated
        const { dateFrom, dateTo, ...undated } = filters ?? {}
        return once(datasetId, dax.slicerQuery.locations(undated))
      }),
      maybe('products', () => once(datasetId, dax.slicerQuery.products(filters))),
      maybe('articles', () => once(datasetId, dax.slicerQuery.articles(filters))),
      maybe('articleNames', () => once(datasetId, dax.slicerQuery.articleNames(filters))),
      // These three take the filters too. They used to be called bare, which is
      // why a model holding two brands offered both brands' components whichever
      // one was chosen.
      maybe('items', () => once(datasetId, dax.slicerQuery.items(filters))),
      maybe('recipeGroups', () => once(datasetId, dax.slicerQuery.recipeGroups(filters))),
      maybe('nodeTypes', () => once(datasetId, dax.slicerQuery.nodeTypes(filters))),
      maybe('prepStatus', () => once(datasetId, dax.slicerQuery.prepStatus())),
      // Supplied by the caller when the copy already holds it. This was the one
      // query no `need` list could turn off, so every cold page load paid for
      // it once per brand.
      dateRange ? Promise.resolve(null) : once(datasetId, dax.slicerQuery.dateRange()),
    ])

    // `range` is null when the caller supplied the calendar, and single()
    // indexes what it is given.
    const r = single(range ?? [])
    return {
      brands: brands ? brands.map((x) => x.CHAINID) : [],
      locations: locations ? locations.map((x) => x.LocationID) : [],
      products: products ? products.map((x) => x.ProductName_Fixed_Option) : [],
      articles: articles ? articles.map((x) => x.Clean_ItemID) : [],
      /*
       * The PLU is the label; the product name is what sits beside it.
       *
       * This slicer is called Product PLU and a PLU is a number, so the number
       * is what the list shows. The name is carried as the hint, which the
       * search also matches — somebody who knows "Beef Arayes" and not 2005 can
       * still type the words and find it.
       */
      articleNames: articleNames
        ? articleNames.map((x) => ({
            value: x.Clean_ItemID,
            label: String(x.Clean_ItemID),
            hint: x.ProductName_Fixed_Option || '',
          }))
        : [],
      items: items ? items.map((x) => x.Item) : [],
      recipeGroups: recipeGroups ? recipeGroups.map((x) => x['Recipe Group']) : [],
      nodeTypes: nodeTypes ? nodeTypes.map((x) => x['Node Type']) : [],
      prepStatus: prep ? prep.map((x) => x['Prep Status']) : [],
      dateRange: dateRange ?? {
        min: day(r.MinDate),
        max: day(r.MaxDate),
        today: day(r.Today),
        lastActual: day(r.LastActual),
      },
    }
  },

  async kpis(filters, datasetId) {
    return single(await executeQuery(dax.kpiQuery(filters), datasetId), {
      Actual_Qty: 0,
      Forecast_Qty: 0,
      Variance_Qty: 0,
      Variance_Pct: 0,
      Forecast_Accuracy: 0,
    })
  },

  async trend(filters, datasetId) {
    const rows = await executeQuery(dax.trendQuery(filters), datasetId)
    return rows.map((r) => ({ ...r, Date: day(r.Date) }))
  },

  topProducts(filters, top, datasetId) {
    return executeQuery(dax.topProductsQuery(filters, top), datasetId)
  },

  byLocation(filters, datasetId) {
    return executeQuery(dax.byLocationQuery(filters), datasetId)
  },

  productLevel(filters, datasetId, grain) {
    return executeQuery(dax.productLevelQuery(filters, grain), datasetId, { bulk: heavy(grain) })
  },

  componentLevel(filters, datasetId, grain) {
    return componentLevelRows(filters, datasetId, grain)
  },

  productionPlan(filters, datasetId) {
    return executeQuery(dax.productionPlanQuery(filters), datasetId)
  },

  async productionPlanKpis(filters, datasetId) {
    return single(await executeQuery(dax.productionPlanKpiQuery(filters), datasetId), {
      Tomorrow_Forecast_Qty: 0,
      Products_To_Prepare: 0,
      High_Demand_Products: 0,
      Low_Demand_Products: 0,
    })
  },
}
