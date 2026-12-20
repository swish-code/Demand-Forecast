/**
 * Pre-computed component-level cache for the 2027 year forecast.
 *
 * The year-unit-cache holds PLU × location × date rows. To answer the Stock
 * Article page those rows must be exploded through the recipe master (one PLU
 * → many component articles), which requires a Power BI call for recipe lines
 * and a CPU-intensive cross-join. This module does that ONCE — on boot or
 * daily — and keeps the result in memory so every Stock Article request for
 * 2027 is an instant filter, no Power BI or Snowflake involved.
 *
 * Memory strategy: rows are stored per brand at MONTHLY grain (12 buckets).
 * A request for Jan–Mar sums months 1, 2, 3. This keeps memory at ~1/30 of
 * daily grain while supporting any date-range filter.
 */
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config.js'
import { cachedUnitRows, isUnitCacheReady } from './yearUnitCache.js'
import { recipeLines, explodeYearComponents } from './yearForecast.js'
import { nonRecipeRows } from './nonRecipe.js'
import { nonRecipeRowsFromMcConsumption } from './nonRecipeRawForecast.js'

const DATA_DIR = process.env.DATA_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')), '..', '..', 'data')
const CACHE_DIR = path.join(DATA_DIR, 'year-component-cache')

const cache = new Map()
const building = new Set()

function ensureDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true })
}

function brandFile(brand) {
  return path.join(CACHE_DIR, `${brand}-components.json`)
}

function recipeFile(brand) {
  return path.join(CACHE_DIR, `${brand}-recipes.json`)
}

function writeSafe(filePath, data) {
  ensureDir()
  const tmp = filePath + '.tmp.' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
  fs.renameSync(tmp, filePath)
}

function readSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  catch { return null }
}

/**
 * Aggregate daily-grain component rows into monthly buckets.
 *
 * Returns Map<month(1-12), Map<articleKey, row>>. Each row has the same shape
 * as explodeYearComponents output but without Date.
 */
function toMonthlyBuckets(dailyRows) {
  const buckets = new Map()
  for (let m = 1; m <= 12; m++) buckets.set(m, new Map())

  for (const r of dailyRows) {
    const month = Number(String(r.Date).slice(5, 7))
    if (!(month >= 1 && month <= 12)) continue
    const bucket = buckets.get(month)
    const k = `${r['Recipe Group']}|${r.Item}|${r['Item No.']}|${r.BU}|${r['Node Type']}`
    const e = bucket.get(k)
    if (e) {
      e.Component_Forecast_Qty += r.Component_Forecast_Qty
    } else {
      bucket.set(k, {
        'Recipe Group': r['Recipe Group'],
        Item: r.Item,
        'Item No.': r['Item No.'],
        BU: r.BU,
        'Node Type': r['Node Type'],
        Component_Forecast_Qty: r.Component_Forecast_Qty,
        Component_Actual_Qty: 0,
      })
    }
  }
  return buckets
}

/** Which months (1-12) does a date range touch? */
function monthsInRange(dateFrom, dateTo, year) {
  const from = String(dateFrom ?? '').slice(0, 10)
  const to = String(dateTo ?? '').slice(0, 10)
  const months = []
  for (let m = 1; m <= 12; m++) {
    const mStart = `${year}-${String(m).padStart(2, '0')}-01`
    const daysInM = new Date(year, m, 0).getDate()
    const mEnd = `${year}-${String(m).padStart(2, '0')}-${String(daysInM).padStart(2, '0')}`
    if ((!from || mEnd >= from) && (!to || mStart <= to)) months.push(m)
  }
  return months
}

/* ---- public: status ---- */

export function isComponentCacheReady(brand) {
  return cache.has(brand)
}

export function isComponentCacheBuilding(brand) {
  return building.has(brand)
}

export function hasNonRecipeCache(brand) {
  const entry = cache.get(brand)
  return Boolean(entry?.nonRecipe?.length)
}

/* ---- public: read from cache ---- */

export function cachedComponentRows(brand, f = {}, grain = {}) {
  const entry = cache.get(brand)
  if (!entry) return null

  const year = entry.year || 2027
  const months = monthsInRange(f.dateFrom, f.dateTo, year)
  if (!months.length) return []

  // Merge the relevant months into one aggregated set.
  const merged = new Map()
  for (const m of months) {
    const bucket = entry.months.get(m)
    if (!bucket) continue
    for (const [k, r] of bucket) {
      const e = merged.get(k)
      if (e) {
        e.Component_Forecast_Qty += r.Component_Forecast_Qty
      } else {
        merged.set(k, { ...r })
      }
    }
  }

  let rows = [...merged.values()]

  if (f.items?.length) {
    const s = new Set(f.items.map(String))
    rows = rows.filter(r => s.has(r.Item))
  }
  if (f.recipeGroups?.length) {
    const s = new Set(f.recipeGroups.map(String))
    rows = rows.filter(r => s.has(r['Recipe Group']))
  }
  if (f.nodeTypes?.length) {
    const s = new Set(f.nodeTypes.map(String))
    rows = rows.filter(r => s.has(r['Node Type']))
  }

  // Append non-recipe articles (no date dimension, not in monthly buckets).
  // Only when no item/recipeGroup/nodeType filter narrows the result to recipe rows.
  if (entry.nonRecipe?.length && !f.items?.length && !f.recipeGroups?.length) {
    let nr = entry.nonRecipe
    if (f.nodeTypes?.length) {
      const s = new Set(f.nodeTypes.map(String))
      nr = nr.filter(r => s.has(r['Node Type']))
    }
    rows = [...rows, ...nr]
  }

  return rows.sort((a, b) => (b.Component_Forecast_Qty ?? 0) - (a.Component_Forecast_Qty ?? 0))
}

/* ---- public: build ---- */

export async function buildComponentCache(brand) {
  if (building.has(brand)) return { skipped: true, reason: 'already building' }
  if (!isUnitCacheReady(brand)) return { error: `unit cache not ready for ${brand}` }

  const brandConfig = (config.brands ?? []).find(b => b.code === brand && b.datasetId)
  if (!brandConfig) return { error: `no dataset configured for ${brand}` }

  building.add(brand)
  const t0 = Date.now()

  try {
    console.log(`  [year-component-cache] ${brand}: building ...`)

    const units = cachedUnitRows(brand, {}, { grain: { location: true, date: true }, withProduct: false, rounded: false })
    if (!units?.length) { building.delete(brand); return { brand, error: 'no unit rows' } }

    const plus = [...new Set(units.map(u => u.plu))]

    let lines
    let recipeSource = 'powerbi'
    try {
      lines = await recipeLines(brandConfig, plus)
      if (lines.length) writeSafe(recipeFile(brand), { brand, updatedAt: new Date().toISOString(), lines })
    } catch (err) {
      console.warn(`  [year-component-cache] ${brand}: Power BI recipe fetch failed (${String(err.message).slice(0, 100)}), trying stored recipes`)
      const stored = readSafe(recipeFile(brand))
      lines = stored?.lines ?? []
      recipeSource = 'disk'
    }
    if (!lines.length) { building.delete(brand); return { brand, error: 'no recipe lines (Power BI unavailable and no stored recipes)' } }

    const dailyRows = explodeYearComponents(units, lines, { date: true })
    const monthlyBuckets = toMonthlyBuckets(dailyRows)

    const year = Number(String(units[0]?.date ?? '2027').slice(0, 4)) || 2027
    const builtAt = new Date().toISOString()

    // Build non-recipe articles: warehouse-constant and MC-consumption articles
    // that no recipe covers. These have no date dimension — stored flat.
    const coveredArticles = new Set()
    for (const bucket of monthlyBuckets.values()) {
      for (const r of bucket.values()) coveredArticles.add(String(r['Item No.'] ?? '').trim())
    }
    coveredArticles.delete('')

    const allBrands = (config.brands ?? []).map(b => b.code)
    const fullYearFilter = {
      dateFrom: `${year}-01-01`,
      dateTo: `${year}-12-31`,
    }

    let nrRows = []
    try {
      const outbound = await nonRecipeRows(brandConfig, fullYearFilter, { covered: coveredArticles })
      if (outbound?.length) nrRows.push(...outbound)
    } catch (err) {
      console.warn(`  [year-component-cache] ${brand}: non-recipe fetch failed — ${String(err.message).slice(0, 100)}`)
    }

    const outboundArticles = new Set(nrRows.map(r => String(r['Item No.'] ?? '').trim()).filter(Boolean))
    try {
      const mc = await nonRecipeRowsFromMcConsumption(brand, {
        allBrands,
        covered: coveredArticles,
        outboundArticles,
      })
      if (mc?.length) nrRows.push(...mc)
    } catch (err) {
      console.warn(`  [year-component-cache] ${brand}: MC non-recipe fetch failed — ${String(err.message).slice(0, 100)}`)
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

    // Persist monthly buckets to disk (smaller than daily rows).
    const serialized = {}
    let totalRows = 0
    for (const [m, bucket] of monthlyBuckets) {
      serialized[m] = [...bucket.values()]
      totalRows += serialized[m].length
    }
    writeSafe(brandFile(brand), { brand, year, builtAt, recipeSource, totalRows, nonRecipeCount: nrRows.length, nonRecipe: nrRows, months: serialized })
    cache.set(brand, { builtAt, year, months: monthlyBuckets, nonRecipe: nrRows })

    const diskMB = (fs.statSync(brandFile(brand)).size / (1024 * 1024)).toFixed(1)
    const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(0)
    console.log(`  [year-component-cache] ${brand}: ${totalRows} recipe + ${nrRows.length} non-recipe rows (recipes: ${recipeSource}), ${diskMB}MB disk, ${elapsed}s (heap ${heapMB}MB)`)

    return { brand, builtAt, componentRows: totalRows, nonRecipeRows: nrRows.length, diskMB, elapsedSeconds: elapsed, recipeSource }
  } catch (err) {
    console.warn(`  [year-component-cache] ${brand}: build failed — ${String(err.message).slice(0, 200)}`)
    return { brand, error: err.message }
  } finally {
    building.delete(brand)
  }
}

/* ---- public: boot + refresh ---- */

export function loadComponentCacheFromDisk() {
  if (!fs.existsSync(CACHE_DIR)) return
  let loaded = 0
  for (const file of fs.readdirSync(CACHE_DIR)) {
    const m = file.match(/^([A-Z0-9]+)-components\.json$/)
    if (!m) continue
    const brand = m[1]
    if (cache.has(brand)) continue
    try {
      const data = readSafe(brandFile(brand))
      if (data?.months && data.totalRows > 0) {
        const buckets = new Map()
        for (const [mStr, rows] of Object.entries(data.months)) {
          const bucket = new Map()
          for (const r of rows) {
            const k = `${r['Recipe Group']}|${r.Item}|${r['Item No.']}|${r.BU}|${r['Node Type']}`
            bucket.set(k, r)
          }
          buckets.set(Number(mStr), bucket)
        }
        const nonRecipe = Array.isArray(data.nonRecipe) ? data.nonRecipe : []
        cache.set(brand, { builtAt: data.builtAt, year: data.year || 2027, months: buckets, nonRecipe })
        loaded++
        console.log(`  [year-component-cache] ${brand}: loaded from disk (${data.totalRows} recipe + ${nonRecipe.length} non-recipe rows)`)
      }
    } catch (err) {
      console.warn(`  [year-component-cache] ${brand}: disk load failed — ${err.message}`)
    }
  }
  if (loaded) {
    const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(0)
    console.log(`  [year-component-cache] loaded ${loaded} brand(s) from disk (heap ${heapMB}MB)`)
  }
}

export async function refreshComponentCaches(brandCodes) {
  const results = []
  for (const code of brandCodes) {
    if (!isUnitCacheReady(code)) continue
    try {
      const r = await buildComponentCache(code)
      results.push(r)
    } catch (err) {
      results.push({ brand: code, error: err.message })
    }
  }
  return results
}
