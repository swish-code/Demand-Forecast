/**
 * What one production site should make on one day - 1 Dec 2026, on request.
 *
 * "Create a new page prepare production plan ... it should have filters cost
 * center and production date, and then a table with columns item name and
 * quantity (PM Forecast (PA) qty)."
 *
 * It is a WORK LIST, not an analysis: one row per prepared article, the
 * quantity the forecast implies for the chosen day, for the site that makes
 * it. Nothing is scored against anything here - there is no actual to compare
 * a future day against.
 *
 * THE QUANTITY IS THE PAGES' OWN PM FORECAST (PA), by the same two-step the
 * component pages use, so a number read here and a number read there can never
 * disagree about the method:
 *
 *   1  `pmByArticle`  - Power BI's method over the Foodics tills.
 *   2  `level1ForecastByArticle` - Power BI's own [Component_Forecast_Qty]
 *      under the same stop-at-PA rule.
 *
 * AND STEP 2 IS WHAT USUALLY ANSWERS, because this page asks about a FUTURE
 * day. The till method forecasts a date from that branch-day's own takings
 * (`Total_Sales = MAX('FORECAST (2)'[Totalsale])`, which for a past date is
 * its NET); a day that has not happened has no takings, so the method skips it
 * and returns nothing. The model's forecast table does carry forward dates, so
 * it is the one that answers for tomorrow. `basis` says which ran, and the
 * page shows it rather than leaving the reader to guess.
 *
 * ACROSS BRANDS, BECAUSE A SITE IS NOT A BRAND. Swish Bakery bakes for several
 * chains, so the plan sums every brand's requirement for the article and then
 * keeps the articles this site makes.
 *
 * WHICH SITE MAKES WHAT comes from `productionSourceByArticle` - the movement
 * facts, where an article has actually been issued from - and never from the
 * recipe, which does not say where a thing is made.
 */
import { config } from '../config.js'
import { cached } from '../cache.js'
import { pmByArticle } from './powerbiMethod.js'
import { level1ForecastByArticle } from './recipeLevel.js'
import { snowflakeSalesDaily } from '../snowflake/foodicsSales.js'
import { productionSourceByArticle, SOURCES, UNCLASSIFIED } from './productionSource.js'
import { canonArticle } from '../powerbi/consumption.js'
import { mcSelect, mcOracleConfigured, chunks, intList } from '../mc/oracle.js'

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** 28 days of incidence plus the two weekday look-backs. */
const HISTORY_DAYS = 45

const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export const PLAN_SOURCES = SOURCES

/** Article names, from MC - the master every other name on these pages comes from. */
export async function namesFor(articles) {
  /*
   * `intList`, not binds: MC's driver here takes NAMED binds, and an IN list
   * of nine hundred of them is what that helper exists to avoid. It checks
   * every id is digits before any of it reaches the SQL text, which is the
   * only reason splicing is safe.
   */
  const want = intList(articles.map((a) => canonArticle(a)).filter(Boolean))
  if (!want.length || !mcOracleConfigured()) return new Map()
  const out = new Map()
  for (const part of chunks(want, 900)) {
    const rows = await mcSelect(
      `SELECT ART_NUMMER, ART_NAME FROM ARTIKEL WHERE ART_NUMMER IN (${part.join(',')})`
    ).catch(() => [])
    for (const r of rows) {
      const a = canonArticle(r.ART_NUMMER)
      if (a) out.set(a, String(r.ART_NAME ?? '').trim())
    }
  }
  return out
}

/**
 * One brand's PA forecast for the day, by the two-step above.
 *
 * `snowflakeSalesDaily` is NOT async and throws for a brand whose tills this
 * app cannot read, so the call is wrapped rather than given a bare `.catch` -
 * the trap that failed the Production page outright on 30 Nov 2026.
 */
async function forecastForBrand(brand, date) {
  const daily = await Promise.resolve()
    .then(() => snowflakeSalesDaily(brand.code, addDays(date, -HISTORY_DAYS), date))
    .catch(() => null)
  const method = daily
    ? await pmByArticle(brand.code, { from: date, to: date, daily }).catch(() => null)
    : null
  if (method?.size) return { map: method, basis: 'method' }
  const model = await level1ForecastByArticle(brand.code, { from: date, to: date }).catch(() => null)
  return model?.size ? { map: model, basis: 'powerbi' } : { map: null, basis: 'none' }
}

/**
 * `{ date, source, basis, rows: [{ article, item, qty }] }`, heaviest first.
 *
 * `brands` narrows to what the reader may see; omitted means every configured
 * brand, because a site makes for all of them.
 */
export async function productionPlan({ date, source, brands = null } = {}) {
  const day = String(date ?? '').slice(0, 10)
  if (!DAY.test(day)) throw new Error(`production date "${date}" is not a date`)
  const site = String(source ?? '').trim()
  if (!PLAN_SOURCES.includes(site)) {
    throw new Error(`cost centre "${source}" is not one of ${PLAN_SOURCES.join(', ')}`)
  }

  const wanted = (brands ?? []).map((b) => String(b).trim().toUpperCase()).filter(Boolean)
  const scope = config.brands.filter((b) => !wanted.length || wanted.includes(b.code))

  return cached(
    `production-plan:${site}:${day}:${scope.map((b) => b.code).sort().join(',')}`,
    async () => {
      const [perBrand, bySource] = await Promise.all([
        Promise.all(scope.map((b) => forecastForBrand(b, day))),
        productionSourceByArticle().catch(() => new Map()),
      ])

      /* Summed across brands: the site makes one batch, not one per chain. */
      const total = new Map()
      const bases = new Set()
      for (const { map, basis } of perBrand) {
        if (basis !== 'none') bases.add(basis)
        for (const [article, qty] of map ?? []) {
          const a = canonArticle(article)
          if (!a || !(qty > 0)) continue
          total.set(a, (total.get(a) ?? 0) + qty)
        }
      }

      /*
       * Only what THIS site makes. An article the movement facts cannot place
       * is `Unclassified` and belongs on that list alone - putting it on a real
       * site's work list would be asking somebody to make something nobody can
       * show they have ever made.
       */
      const mine = [...total].filter(([a]) => (bySource.get(a) ?? UNCLASSIFIED) === site)
      const names = await namesFor(mine.map(([a]) => a))

      const rows = mine
        .map(([article, qty]) => ({
          article,
          item: names.get(article) || `Article ${article}`,
          qty,
        }))
        .sort((x, y) => y.qty - x.qty)

      return {
        date: day,
        source: site,
        /* 'method', 'powerbi', both, or none - never a silent mixture. */
        basis: bases.size === 0 ? 'none' : [...bases].sort().join('+'),
        brands: scope.map((b) => b.code),
        rows,
      }
    },
    { seconds: 900 }
  )
}
