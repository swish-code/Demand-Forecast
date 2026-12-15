import { paBreakdown } from '../mc/paBreakdown.js'
import { productionSourceByArticle } from './productionSource.js'
import { level1ByArticle } from './recipeLevel.js'
import { canonArticle } from '../powerbi/consumption.js'
import { db } from '../db/driver.js'
import { splitWindow } from '../cube/query.js'
import { appendFileSync } from 'fs'
import { join } from 'path'

const SOURCE_FOR_DEPT = {
  'Central Kitchen / CPU': 'Central Kitchen / CPU',
  'Swish Bakery': 'Bakery',
}

async function queryPaForecast(brands, window) {
  if (!brands?.length || !window?.dateFrom || !window?.dateTo) return new Map()
  const span = splitWindow(window.dateFrom, window.dateTo)
  const placeholders = brands.map(() => '?').join(', ')
  const pieces = []
  const args = []
  const piece = (table, dateCol, lo, hi) => {
    pieces.push(
      `SELECT article, forecast FROM ${table}
       WHERE brand IN (${placeholders}) AND ${dateCol} >= ? AND ${dateCol} <= ?
         AND TRIM(node_type) = 'PA'`
    )
    args.push(...brands, lo, hi)
  }
  if (span.head) piece('cube_component_daily', 'date', span.head.from, span.head.to)
  if (span.months) piece('cube_component_monthly', 'month', span.months.from, span.months.to)
  if (span.tail) piece('cube_component_daily', 'date', span.tail.from, span.tail.to)
  if (!pieces.length) return new Map()

  const sql = `SELECT TRIM(article) AS article, SUM(forecast) AS forecast
    FROM (${pieces.join(' UNION ALL ')}) t
    GROUP BY TRIM(article)`
  const rows = await db.all(sql, args)
  const m = new Map()
  for (const r of rows) {
    const fc = Number(r.forecast) || 0
    const article = canonArticle(r.article)
    if (fc && article) m.set(article, (m.get(article) ?? 0) + fc)
  }
  return m
}

/**
 * Stamp `Ingredient_Demand_Qty` on RAW rows and create rows for missing
 * ingredients that PA production requires.
 *
 * When `department` names a known site, only that site's PA articles are
 * used. When null, all PA articles contribute — for pages that span
 * every department (e.g. Production).
 */
export async function withIngredientDemand(rows, { department, brands, window } = {}) {
  try { appendFileSync(join(process.cwd(), 'data', 'ingredient-debug.log'), new Date().toISOString() + ` CALLED: department=${department} rows=${rows?.length}\n`) } catch {}
  const siteSource = department ? SOURCE_FOR_DEPT[department] : null

  const [breakdown, prodSource] = await Promise.all([
    paBreakdown().catch((err) => { console.warn(`  [ingredient-demand] paBreakdown failed: ${err.message}`); return null }),
    productionSourceByArticle().catch((err) => { console.warn(`  [ingredient-demand] prodSource failed: ${err.message}`); return null }),
  ])
  if (!breakdown?.perUnit?.size) return rows

  let paForecast = new Map()
  for (const r of rows) {
    if (r['Node Type'] !== 'PA') continue
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) continue
    if (siteSource && prodSource && prodSource.get(article) !== siteSource) continue
    const qty = Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0
    paForecast.set(article, (paForecast.get(article) ?? 0) + qty)
  }
  const paFromRows = paForecast.size
  if (!paForecast.size && !siteSource && brands?.length) {
    try {
      paForecast = await queryPaForecast(brands, window)
    } catch (err) {
      console.warn(`  [ingredient-demand] PA cube query failed:`, err)
    }
  }
  if (!paForecast.size) return rows

  const demand = new Map()
  for (const [pa, fcQty] of paForecast) {
    const parts = breakdown.perUnit.get(pa)
    if (!parts) continue
    for (const [ingredient, perUnitQty] of parts) {
      demand.set(ingredient, (demand.get(ingredient) ?? 0) + fcQty * perUnitQty)
    }
  }
  if (!demand.size) return rows

  // Compute actuals for the specific site (Production/Swish Bakery pages).
  let siteSpecificActual
  try { appendFileSync(join(process.cwd(), 'data', 'ingredient-debug.log'), new Date().toISOString() + ` GATE: siteSource=${siteSource} brands=${brands?.length} dateFrom=${window?.dateFrom} dateTo=${window?.dateTo} demand=${demand.size}\n`) } catch {}
  if (siteSource && brands?.length && window?.dateFrom && window?.dateTo) {
    try {
      const paActual = new Map()
      const perBrand = await Promise.all(
        brands.map((b) => level1ByArticle(b, { from: window.dateFrom, to: window.dateTo }).catch(() => null))
      )
      let totalHeld = 0, hasRecipe = 0, matchesSite = 0
      const nullBrands = []
      for (let i = 0; i < perBrand.length; i++) {
        if (!perBrand[i]) { nullBrands.push(brands[i]); continue }
        for (const [article, qty] of perBrand[i]) {
          totalHeld++
          if (!breakdown.perUnit.has(article)) continue
          hasRecipe++
          if (prodSource && prodSource.get(article) !== siteSource) continue
          matchesSite++
          paActual.set(article, (paActual.get(article) ?? 0) + (Number(qty) || 0))
        }
      }
      const msg = `[ingredient-demand] site actual: site=${siteSource} brands=${brands.length} nullBrands=[${nullBrands.join(',')}] totalHeld=${totalHeld} hasRecipe=${hasRecipe} matchesSite=${matchesSite} paActual=${paActual.size} window=${window.dateFrom}..${window.dateTo}`
      console.log('  ' + msg)
      try { appendFileSync(join(process.cwd(), 'data', 'ingredient-debug.log'), new Date().toISOString() + ' ' + msg + '\n') } catch {}
      if (paActual.size) {
        siteSpecificActual = new Map()
        for (const [pa, actQty] of paActual) {
          const parts = breakdown.perUnit.get(pa)
          if (!parts) continue
          for (const [ingredient, perUnitQty] of parts) {
            siteSpecificActual.set(ingredient, (siteSpecificActual.get(ingredient) ?? 0) + actQty * perUnitQty)
          }
        }
        console.log(`  [ingredient-demand] siteSpecificActual site=${siteSource} PAs=${paActual.size} ingredients=${siteSpecificActual.size}`)
      }
    } catch (err) {
      console.warn(`  [ingredient-demand] site actual failed: ${err.message}`)
    }
  }

  // On Stock Article (no department), also compute per-site demand using the
  // same breakdown and prodSource we already fetched — no second paBreakdown() call.
  let siteDemand, siteActual
  if (!siteSource) {
    siteDemand = {}
    for (const [dept, ss] of Object.entries(SOURCE_FOR_DEPT)) {
      const dm = new Map()
      for (const [pa, fcQty] of paForecast) {
        if (prodSource && prodSource.get(pa) !== ss) continue
        const parts = breakdown.perUnit.get(pa)
        if (!parts) continue
        for (const [ingredient, perUnitQty] of parts) {
          dm.set(ingredient, (dm.get(ingredient) ?? 0) + fcQty * perUnitQty)
        }
      }
      siteDemand[dept] = dm
    }

    // PM Theoretical actuals per site: actual sales × recipe per PA, split by production site.
    if (brands?.length && window?.dateFrom && window?.dateTo) {
      try {
        const paActual = new Map()
        const perBrand = await Promise.all(
          brands.map((b) => level1ByArticle(b, { from: window.dateFrom, to: window.dateTo }).catch(() => null))
        )
        for (const held of perBrand) {
          if (!held) continue
          for (const [article, qty] of held) {
            if (!breakdown.perUnit.has(article)) continue
            paActual.set(article, (paActual.get(article) ?? 0) + (Number(qty) || 0))
          }
        }
        if (paActual.size) {
          siteActual = {}
          for (const [, ss] of Object.entries(SOURCE_FOR_DEPT)) {
            const dm = new Map()
            for (const [pa, actQty] of paActual) {
              if (prodSource && prodSource.get(pa) !== ss) continue
              const parts = breakdown.perUnit.get(pa)
              if (!parts) continue
              for (const [ingredient, perUnitQty] of parts) {
                dm.set(ingredient, (dm.get(ingredient) ?? 0) + actQty * perUnitQty)
              }
            }
            siteActual[ss] = dm
          }
          console.log(`  [ingredient-demand] siteActual PAs=${paActual.size} CK=${siteActual['Central Kitchen / CPU']?.size ?? 0} BK=${siteActual['Bakery']?.size ?? 0}`)
        }
      } catch (err) {
        console.warn(`  [ingredient-demand] PM actual failed: ${err.message}`)
      }
    }
  }
  const existingArticles = new Set()
  const stamped = rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (article) existingArticles.add(article)
    const d = article ? demand.get(article) : undefined
    if (d === undefined) return r
    const extra = {}
    if (siteDemand) {
      const ck = siteDemand['Central Kitchen / CPU']?.get(article)
      const bk = siteDemand['Swish Bakery']?.get(article)
      if (ck !== undefined) extra.Ingredient_Demand_CK = ck
      if (bk !== undefined) extra.Ingredient_Demand_Bakery = bk
    }
    if (siteActual) {
      const ckA = siteActual['Central Kitchen / CPU']?.get(article)
      const bkA = siteActual['Bakery']?.get(article)
      if (ckA !== undefined) extra.Ingredient_Actual_CK = ckA
      if (bkA !== undefined) extra.Ingredient_Actual_Bakery = bkA
    }
    if (siteSpecificActual) {
      const act = siteSpecificActual.get(article)
      if (act !== undefined) extra.Ingredient_Actual_Qty = act
    }
    return { ...r, Ingredient_Demand_Qty: d, ...extra }
  })

  const newRows = []
  for (const [article, qty] of demand) {
    if (existingArticles.has(article)) continue
    const extra = {}
    if (siteDemand) {
      const ck = siteDemand['Central Kitchen / CPU']?.get(article)
      const bk = siteDemand['Swish Bakery']?.get(article)
      if (ck !== undefined) extra.Ingredient_Demand_CK = ck
      if (bk !== undefined) extra.Ingredient_Demand_Bakery = bk
    }
    if (siteActual) {
      const ckA = siteActual['Central Kitchen / CPU']?.get(article)
      const bkA = siteActual['Bakery']?.get(article)
      if (ckA !== undefined) extra.Ingredient_Actual_CK = ckA
      if (bkA !== undefined) extra.Ingredient_Actual_Bakery = bkA
    }
    if (siteSpecificActual) {
      const act = siteSpecificActual.get(article)
      if (act !== undefined) extra.Ingredient_Actual_Qty = act
    }
    newRows.push({
      'Item No.': article,
      Item: breakdown.names.get(article) ?? article,
      'Node Type': 'RAW',
      Ingredient_Demand_Qty: qty,
      Ingredient_Only: true,
      ...extra,
    })
  }

  if (siteDemand) {
    const ckSize = siteDemand['Central Kitchen / CPU']?.size ?? 0
    const bkSize = siteDemand['Swish Bakery']?.size ?? 0
    console.log(`  [ingredient-demand] siteDemand CK=${ckSize} BK=${bkSize} new=${newRows.length}`)
  }
  if (siteSpecificActual) {
    const stampedCount = stamped.filter((r) => r.Ingredient_Actual_Qty !== undefined).length
    const newCount = newRows.filter((r) => r.Ingredient_Actual_Qty !== undefined).length
    const sampleKeys = [...siteSpecificActual.keys()].slice(0, 5)
    const demandSampleKeys = [...demand.keys()].slice(0, 5)
    const rowSampleArticles = rows.slice(0, 5).map((r) => canonArticle(r['Item No.']))
    try { appendFileSync(join(process.cwd(), 'data', 'ingredient-debug.log'), new Date().toISOString() + ` STAMP: existing=${stampedCount}/${stamped.length} new=${newCount}/${newRows.length} actualKeys=${siteSpecificActual.size} demandKeys=${demand.size} sampleActualKeys=[${sampleKeys}] sampleDemandKeys=[${demandSampleKeys}] sampleRowArticles=[${rowSampleArticles}]\n`) } catch {}
  }
  return newRows.length ? [...stamped, ...newRows] : stamped
}