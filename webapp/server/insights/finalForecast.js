/**
 * FINAL FORECAST QTY, per article - 15 Dec 2026.
 *
 * The figure Stock Article shows in its "Final Forecast Qty" column, worked out
 * on the server so the integration feed can send it. The page builds the column
 * in the browser (pages/ComponentLevel.jsx, `storeBlock`); this is the same rule
 * for the view the feed needs - every brand together, no Brand / Branch / Date
 * split - and must be kept in step with it.
 *
 * Per article, from the component-level rows:
 *
 *   Recipe article AND MC Theoretical > 0   -> Product Mix forecast
 *   Non-recipe or MC Theoretical = 0:
 *     All consumption months negative       -> WH Forecast only
 *     Latest consumption month negative     -> WH Forecast, else NR Brand
 *     Normal (latest non-negative)          -> NR Brand, else WH Forecast
 *   the selected figure is missing          -> no figure (no fall-through)
 *
 * The details that decide the number, exactly as the page has them:
 *   - "Recipe" is read from the article's FIRST row (`Recipe Kind`, else its
 *     Recipe Group not starting "No recipe").
 *   - MC Theoretical is `Sys_Potential_COS` summed over all the article's rows,
 *     i.e. across all brands, for the months requested.
 *   - Product Mix and WH are the UNROUNDED figures (`*_Unrounded` where the
 *     server sent one), summed over the article's rows.
 *   - An article with no consumption, no Product Mix figure and no MC
 *     Theoretical is blank on the page, whatever WH / NR Brand say.
 *   - The figures are never added together; 0 is a figure, missing is not.
 */

export const isRecipeRow = (r) =>
  r?.['Recipe Kind']
    ? r['Recipe Kind'] === 'Recipe'
    : !String(r?.['Recipe Group'] ?? '').startsWith('No recipe')

export const SOURCE = {
  PRODUCT_MIX: 'Product Mix',
  WAREHOUSE: 'WH Forecast',
  NR_BRAND: 'NR Brand',
}

const has = (v) => v !== null && v !== undefined
const add = (m, k, v) => m.set(k, (m.get(k) ?? 0) + v)

export function selectFinalSource({ recipe, mcTheo, mix, wh, nr, latestNeg, allNeg }) {
  if (recipe && mcTheo > 0) {
    return { qty: mix ?? null, source: has(mix) ? SOURCE.PRODUCT_MIX : null }
  }
  if (allNeg) {
    return { qty: wh ?? null, source: has(wh) ? SOURCE.WAREHOUSE : null }
  }
  if (latestNeg) {
    const qty = wh ?? nr ?? null
    const source = has(wh) ? SOURCE.WAREHOUSE : has(nr) ? SOURCE.NR_BRAND : null
    return { qty, source }
  }
  const qty = nr ?? wh ?? null
  const source = has(nr) ? SOURCE.NR_BRAND : has(wh) ? SOURCE.WAREHOUSE : null
  return { qty, source }
}

/** The page's row key without a brand or branch split. */
export const articleKey = (r) =>
  String(r?.['Item No.'] ?? '').trim() || String(r?.Item ?? '').trim()

/**
 * One entry per article, in first-seen order:
 *   { key, article_number, article, unit, qty, source, recipe, mcTheoretical }
 * `qty` and `source` are null where the page shows a dash.
 */
export function finalForecastByArticle(rows) {
  const first = new Map()
  const used = new Map()
  const mix = new Map()
  const mcTheo = new Map()
  const wh = new Map()
  const nr = new Map()
  const names = new Map()
  const negFlags = new Map()
  for (const r of rows ?? []) {
    const key = articleKey(r)
    if (!key) continue
    if (!first.has(key)) first.set(key, r)
    const n = names.get(key) ?? { name: '', unit: null }
    n.name = n.name || String(r.Item ?? '').trim()
    n.unit = n.unit || r.BU || null
    names.set(key, n)
    if (has(r.Sys_Potential_COS)) add(mcTheo, key, Number(r.Sys_Potential_COS))
    if (has(r.Component_Forecast_Qty))
      add(mix, key, Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0)
    if (has(r.WH_Constant_Forecast_Qty))
      add(wh, key, Number(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty) || 0)
    if (has(r.NR_Brand_Forecast_Qty)) add(nr, key, Number(r.NR_Brand_Forecast_Qty) || 0)
    if (has(r.Sys_Consumption)) add(used, key, Number(r.Sys_Consumption))
    if (!negFlags.has(key) && has(r.NR_Latest_Neg))
      negFlags.set(key, { latestNeg: !!r.NR_Latest_Neg, allNeg: !!r.NR_All_Neg })
  }
  const out = []
  for (const [key, r] of first) {
    const recipe = isRecipeRow(r)
    const mt = mcTheo.get(key)
    const base = {
      key,
      article_number: String(r['Item No.'] ?? '').trim(),
      article: names.get(key)?.name ?? '',
      unit: names.get(key)?.unit ?? null,
      recipe,
      mcTheoretical: mt ?? null,
    }
    if (!used.has(key) && !mix.has(key) && !mcTheo.has(key)) {
      out.push({ ...base, qty: null, source: null })
      continue
    }
    const flags = negFlags.get(key) ?? { latestNeg: false, allNeg: false }
    const { qty, source } = selectFinalSource({
      recipe, mcTheo: mt, mix: mix.get(key), wh: wh.get(key), nr: nr.get(key),
      latestNeg: flags.latestNeg, allNeg: flags.allNeg,
    })
    out.push({ ...base, qty: has(qty) ? qty : null, source: has(qty) ? source : null })
  }
  return out
}
