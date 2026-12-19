import { config } from '../config.js'
import { cached } from '../cache.js'
import { db as pg } from '../db/driver.js'
import { fileLocalRateAll, fileLocalOrdersAll } from '../cube/cubeStore.js'
import { executeQuery } from '../powerbi/client.js'

const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'
import { recipeGroupNamesFor } from './recipeBrands.js'
import { explodeArticles } from './planArticles.js'

/**
 * A planned year's ARTICLE requirement, exploded from the LOCAL product build.
 *
 * WHY THIS EXISTS
 *
 * There is a 2027 product forecast. It is built in the admin page by
 * `localForecast.js`, which reproduces Power BI's own method - the weekday rate
 * times forecast orders - and stores it per brand, branch, PLU and day. The New
 * Store page already reads it.
 *
 * The recipe side did not. For a planned year `cube.componentLevel` took the
 * EQUIVALENT BASE-YEAR window's component rows and multiplied the whole table
 * by one factor, which has three faults the local build does not:
 *
 *   - it needs base-year component rows to exist for that window. BBT's recipe
 *     copy starts 9 Feb 2026 and CHP's 25 Feb, so January 2027 scaled an empty
 *     table and came back with nothing at all.
 *   - one factor for every article means the 2027 product MIX is the 2026 mix
 *     exactly. A product launched late in the base year stays small for ever,
 *     and a discontinued one never goes away.
 *   - it describes 2027 using a year in which 2027's menu did not exist.
 *
 * This explodes the real 2027 product quantities through the recipe tree
 * instead, which is the same arithmetic the model does for 2026:
 *
 *     article requirement = SUM over menu items of ( units x qty per unit )
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * It does not replace the factor path. Where the local build has no rows for a
 * window - a brand that was never built, or dates past the rate spine - the
 * caller keeps the old behaviour rather than reporting nothing. The local build
 * is an improvement on the estimate, not a precondition for having one.
 */

const brandOf = (code) => config.brands.find((b) => b.code === String(code ?? '').trim())

/**
 * The local build's product units per PLU over a window, brand-wide.
 *
 * Summed across branches and days, because the recipe explosion is a brand-level
 * question: how much of each article does this brand need over this window. The
 * per-branch detail the build stores is not thrown away, it is simply not what
 * this caller asks.
 *
 * `o.orders IS NOT NULL` and the rate join are what make this safe to ask past
 * the spine: a day with no stored rate produces no row, so the horizon enforces
 * itself rather than needing to be known here.
 */
// Unrounded since 2 Dec 2026, on request: these units feed Product Mix's recipe
// explosion, which no longer takes the model's per-cell rounding.
export async function localUnitsByPlu(brandCode, from, to) {
  const brand = brandOf(brandCode)
  if (!brand || !from || !to) return new Map()

  const out = new Map()
  if (readFromFiles()) {
    const f = String(from).slice(0, 10)
    const t = String(to).slice(0, 10)
    const rates = fileLocalRateAll(brand.code)
    const rateMap = new Map()
    for (const r of rates) {
      const k = `${r.brand}|${r.location}|${r.dow}`
      if (!rateMap.has(k)) rateMap.set(k, [])
      rateMap.get(k).push(r)
    }
    for (const o of fileLocalOrdersAll(brand.code)) {
      if (o.brand !== brand.code || o.date < f || o.date > t || o.orders == null) continue
      const dow = new Date(o.date + 'T00:00:00Z').getUTCDay() || 7
      const key = `${o.brand}|${o.location}|${dow}`
      const matched = rateMap.get(key)
      if (!matched) continue
      for (const r of matched) {
        const qty = (r.rate ?? 0) * o.orders
        if (!(qty > 0)) continue
        const plu = String(r.plu ?? '').trim()
        if (plu) out.set(plu, (out.get(plu) ?? 0) + qty)
      }
    }
    return out
  }

  const rows = await pg.all(
    `SELECT r.plu AS plu,
            SUM((r.rate * o.orders)::numeric) AS qty
       FROM local_forecast_orders o
       JOIN local_forecast_rate  r
         ON r.brand = o.brand AND r.location = o.location
        AND r.dow = EXTRACT(ISODOW FROM o.date::date)
      WHERE o.brand = ?
        AND o.date >= ? AND o.date <= ?
        AND o.orders IS NOT NULL
      GROUP BY r.plu
     HAVING SUM((r.rate * o.orders)::numeric) > 0`,
    [brand.code, String(from).slice(0, 10), String(to).slice(0, 10)]
  )

  for (const r of rows) {
    const plu = String(r.plu ?? '').trim()
    const qty = Number(r.qty) || 0
    if (!plu || !(qty > 0)) continue
    out.set(plu, (out.get(plu) ?? 0) + qty)
  }
  return out
}

/**
 * Recipe lines as article-per-product-unit rates, carrying the recipe group.
 *
 * Deliberately its own query rather than a call into `planArticles.js`. That
 * module's `recipeRates` groups without the recipe group - it only filters by
 * it - and the component rows this feeds have a `Recipe Group` column to fill.
 * Adding a grouping column there would change the shape of a result the Sales
 * Plan page already depends on, to no benefit for that page.
 *
 * Everything else follows it exactly, and for the same reasons:
 *
 *   - scoped by recipe group, because 'RECIPE TABLE' is a company-wide master
 *     with no brand column and Product PLU collides across brands
 *   - both sides of the PLU match converted to numbers, because `Product PLU`
 *     is Integer in BBT's model and Text in the others
 *   - a non-numeric PLU is dropped rather than allowed to raise, because
 *     VALUE() throws on the first one it meets and takes the query with it
 *   - summed per group: one article can sit on several paths of one product,
 *     and those are separate real requirements that must add
 */
async function localRecipeRates(brand, plus) {
  const groups = recipeGroupNamesFor(brand.code)
  if (!groups?.length || !plus.length) return []

  const numeric = plus.map((p) => Number(p)).filter((n) => Number.isFinite(n))
  if (!numeric.length) return []

  // Past a few thousand the literal costs more than it saves, and the recipe
  // group filter alone already cuts the master to one brand's share.
  const pluFilter =
    numeric.length <= 3000
      ? `,
  FILTER(
    ALL('RECIPE TABLE'[Product PLU]),
    NOT ISERROR(VALUE('RECIPE TABLE'[Product PLU]))
      && VALUE('RECIPE TABLE'[Product PLU]) IN {${numeric.join(', ')}}
  )`
      : ''

  const dax = `EVALUATE
SUMMARIZECOLUMNS(
  'RECIPE TABLE'[Product PLU],
  'RECIPE TABLE'[Recipe Group],
  'RECIPE TABLE'[Item No.],
  'RECIPE TABLE'[Item],
  'RECIPE TABLE'[Node Type],
  'RECIPE TABLE'[BU],
  TREATAS({${groups.map((g) => `"${g.replace(/"/g, '""')}"`).join(', ')}}, 'RECIPE TABLE'[Recipe Group])${pluFilter},
  "rate", SUM('RECIPE TABLE'[QTY BU])
)`

  const key = `${brand.datasetId}:local-recipe-rates:${groups.length}:${
    numeric.length <= 3000 ? numeric.slice().sort().join(',') : 'all'
  }`
  return cached(key, async () => {
    const rows = await executeQuery(dax, brand.datasetId, { bulk: true }).catch((err) => {
      console.warn(`  [local-components] ${brand.code}: recipe rates unavailable (${err.message})`)
      return null
    })
    if (!rows) return null
    const out = []
    for (const r of rows) {
      const plu = Number(r['Product PLU'] ?? r['[Product PLU]'])
      const article = String(r['Item No.'] ?? r['[Item No.]'] ?? '').trim()
      const item = String(r.Item ?? r['[Item]'] ?? '').trim()
      const rate = Number(r.rate ?? r['[rate]']) || 0
      // An article number OR a name is enough to identify a requirement; with
      // neither there is nothing to report it against.
      if (!Number.isFinite(plu) || !(rate > 0) || (!article && !item)) continue
      out.push({
        plu,
        article,
        item,
        recipe: String(r['Recipe Group'] ?? r['[Recipe Group]'] ?? '').trim(),
        nodeType: String(r['Node Type'] ?? r['[Node Type]'] ?? '').trim(),
        unit: String(r.BU ?? r['[BU]'] ?? '').trim(),
        rate,
      })
    }
    return out
  })
}

/**
 * Component rows for a planned window, in the shape `componentLevel` returns.
 *
 * Returns null - never an empty array - when this path cannot answer, so the
 * caller can tell "the local build has nothing for this window" apart from
 * "this window genuinely needs nothing". The first keeps the old estimate; the
 * second would be a real answer, and this path never produces one.
 *
 * `Component_Actual_Qty` is zero rather than null, matching the factor path:
 * a year that has not happened has no actuals, and the column is a number.
 */
export async function localComponentRows(brandCode, from, to) {
  const brand = brandOf(brandCode)
  if (!brand) return null

  const units = await localUnitsByPlu(brand.code, from, to)
  if (!units.size) return null

  const rates = await localRecipeRates(brand, [...units.keys()])
  // Null is a failed or unavailable read. Empty is a brand whose recipe groups
  // name none of these PLUs, which is also not an answer worth showing.
  if (!rates?.length) return null

  /*
   * Both sides of the PLU match keyed the same way, or nothing matches.
   *
   * `explodeArticles` looks units up by `String(rate.plu)`, and `rate.plu` is a
   * Number by the time it gets there - so "020443" and "20443.0" from the build
   * would both miss a map keyed on the raw text, silently, producing an empty
   * explosion that looks exactly like a brand with no recipes. Keyed through
   * Number here so the two sides cannot drift apart.
   */
  const keyed = new Map()
  for (const [plu, qty] of units) {
    const n = Number(plu)
    if (!Number.isFinite(n)) continue
    keyed.set(String(n), (keyed.get(String(n)) ?? 0) + qty)
  }
  if (!keyed.size) return null

  /*
   * Exploded per recipe group, then keyed the way the page reads rows.
   *
   * `explodeArticles` keys on the article alone, which is right for the Sales
   * Plan's article total but loses the recipe group this page shows as its own
   * column. So the explosion is run once per group and the group carried onto
   * the rows it produced - the same article under two groups is two rows here,
   * exactly as the recipe copy returns it for a measured year.
   */
  const byGroup = new Map()
  for (const r of rates) {
    const g = r.recipe || ''
    if (!byGroup.has(g)) byGroup.set(g, [])
    byGroup.get(g).push(r)
  }

  const rows = []
  for (const [group, lines] of byGroup) {
    for (const v of explodeArticles(keyed, lines).values()) {
      if (!(v.qty > 0)) continue
      rows.push({
        'Recipe Group': group,
        Item: v.item,
        'Item No.': v.article,
        BU: v.unit,
        'Node Type': v.nodeType,
        Component_Forecast_Qty: v.qty,
        Component_Actual_Qty: 0,
      })
    }
  }
  return rows.length ? rows : null
}
