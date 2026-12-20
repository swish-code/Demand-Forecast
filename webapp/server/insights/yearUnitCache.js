/**
 * In-memory + JSON cache for yearUnitRows results.
 *
 * The RATE × ORDERS cross-join in Snowflake produces ~1M rows per brand and
 * takes 10-30 seconds. This module caches the result per brand so that page
 * requests filter from memory (~5ms) instead of hitting Snowflake on every
 * distinct filter combination.
 *
 * Two variants are cached at the finest grain (PLU + LOC + DT):
 *   rounded   — with PRODUCT name, for the Products page
 *   unrounded — without PRODUCT, for the Component / Stock Article page
 *
 * Coarser grains (trend = by-date, location = by-branch) are derived by
 * in-memory aggregation. Date/location/PLU filters are applied in memory.
 */
import fs from 'node:fs'
import path from 'node:path'
import v8 from 'node:v8'
import { yearUnitRows, yearCoverage, yearStoreConfigured } from './yearForecastStore.js'

const DATA_DIR = process.env.DATA_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')), '..', '..', 'data')
const CACHE_DIR = path.join(DATA_DIR, 'year-unit-cache')

const cache = new Map()
const building = new Set()

function ensureDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true })
}

function brandFile(brand, variant) {
  return path.join(CACHE_DIR, `${brand}-${variant}.json`)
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

/* ---- public: status ---- */

export function isUnitCacheReady(brand) {
  return cache.has(brand)
}

export function unitCacheBuildId(brand) {
  return cache.get(brand)?.buildId ?? null
}

export function isUnitCacheBuilding(brand) {
  return building.has(brand)
}

export function unitCacheStatus() {
  const out = []
  for (const [brand, entry] of cache) {
    out.push({
      brand,
      buildId: entry.buildId,
      builtAt: entry.builtAt,
      productRows: entry.rounded.length,
      unroundedRows: entry.unrounded.length,
    })
  }
  return out
}

/* ---- public: read from cache ---- */

function filterRows(rows, f) {
  let out = rows
  if (f.dateFrom) {
    const d = String(f.dateFrom).slice(0, 10)
    out = out.filter(r => r.date >= d)
  }
  if (f.dateTo) {
    const d = String(f.dateTo).slice(0, 10)
    out = out.filter(r => r.date <= d)
  }
  if (f.locations?.length) {
    const s = new Set(f.locations.map(String))
    out = out.filter(r => s.has(r.location))
  }
  if (f.articles?.length) {
    const s = new Set(f.articles.map(String))
    out = out.filter(r => s.has(r.plu))
  }
  return out
}

function aggregateRows(rows, grain, withProduct) {
  if (grain.location && grain.date) return rows

  const grouped = new Map()
  for (const r of rows) {
    const parts = [r.plu]
    if (withProduct) parts.push(r.product)
    if (grain.location) parts.push(r.location)
    if (grain.date) parts.push(r.date)
    const k = parts.join('\x00')

    const g = grouped.get(k)
    if (g) {
      g.qty += r.qty
    } else {
      grouped.set(k, {
        plu: r.plu,
        product: withProduct ? r.product : '',
        location: grain.location ? r.location : undefined,
        date: grain.date ? r.date : undefined,
        qty: r.qty,
      })
    }
  }
  return [...grouped.values()]
}

/**
 * Returns cached yearUnitRows for a brand, filtered and aggregated to match
 * what yearUnitRows would return from Snowflake. Returns null if the brand
 * is not cached.
 */
export function cachedUnitRows(brand, f = {}, { grain = {}, withProduct = true, rounded = true } = {}) {
  const entry = cache.get(brand)
  if (!entry) return null

  const source = rounded ? entry.rounded : entry.unrounded
  if (!source) return null

  const filtered = filterRows(source, f)
  return aggregateRows(filtered, grain, withProduct)
}

/* ---- public: build ---- */

export async function buildUnitCache(brand) {
  if (building.has(brand)) return { skipped: true, reason: 'already building' }
  if (!yearStoreConfigured()) return { error: 'Snowflake not configured' }
  const heapLimit = v8.getHeapStatistics().heap_size_limit
  if (heapLimit < MIN_HEAP_BYTES) return { skipped: true, reason: `heap limit ${Math.round(heapLimit / 1024 / 1024)}MB below 4GB` }

  const cov = await yearCoverage(brand)
  if (!cov?.buildId) return { error: `no published forecast for ${brand}` }

  const existing = cache.get(brand)
  if (existing?.buildId === cov.buildId) return { skipped: true, reason: 'up to date', buildId: cov.buildId }

  building.add(brand)
  const t0 = Date.now()

  try {
    const f = { dateFrom: cov.ordersFrom, dateTo: cov.ordersTo }
    const buildId = cov.buildId

    console.log(`  [year-unit-cache] ${brand}: building from ${buildId} ...`)

    const rounded = await yearUnitRows(brand, f, {
      grain: { location: true, date: true },
      withProduct: true,
      rounded: true,
      buildId,
    })

    const unrounded = await yearUnitRows(brand, f, {
      grain: { location: true, date: true },
      withProduct: false,
      rounded: false,
      buildId,
    })

    const builtAt = new Date().toISOString()
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

    if (!rounded.length) {
      return { brand, error: 'rounded query returned 0 rows — not cached' }
    }

    const meta = { buildId, builtAt, ordersFrom: cov.ordersFrom, ordersTo: cov.ordersTo }
    writeSafe(brandFile(brand, 'rounded'), { ...meta, rowCount: rounded.length, rows: rounded })
    writeSafe(brandFile(brand, 'unrounded'), { ...meta, rowCount: unrounded.length, rows: unrounded })

    cache.set(brand, { buildId, builtAt, rounded, unrounded })

    const rSize = fs.statSync(brandFile(brand, 'rounded')).size
    const uSize = fs.statSync(brandFile(brand, 'unrounded')).size
    const diskMB = ((rSize + uSize) / (1024 * 1024)).toFixed(1)

    const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(0)
    console.log(`  [year-unit-cache] ${brand}: ${rounded.length} rounded + ${unrounded.length} unrounded rows, ${diskMB}MB disk, ${elapsed}s (heap ${heapMB}MB)`)

    return { brand, buildId, builtAt, productRows: rounded.length, unroundedRows: unrounded.length, diskMB, elapsedSeconds: elapsed, heapMB }
  } catch (err) {
    console.warn(`  [year-unit-cache] ${brand}: build failed — ${String(err.message).slice(0, 200)}`)
    return { brand, error: err.message }
  } finally {
    building.delete(brand)
  }
}

/* ---- public: boot + refresh ---- */

const MIN_HEAP_BYTES = 4 * 1024 * 1024 * 1024

export function loadUnitCachesFromDisk() {
  if (!fs.existsSync(CACHE_DIR)) return
  const heapLimit = v8.getHeapStatistics().heap_size_limit
  if (heapLimit < MIN_HEAP_BYTES) {
    console.log(`  [year-unit-cache] skipping disk load — heap limit ${Math.round(heapLimit / 1024 / 1024)}MB is below 4GB (set NODE_OPTIONS="--max-old-space-size=6144")`)
    return
  }
  let loaded = 0
  for (const file of fs.readdirSync(CACHE_DIR)) {
    const m = file.match(/^([A-Z0-9]+)-rounded\.json$/)
    if (!m) continue
    const brand = m[1]
    if (cache.has(brand)) continue
    try {
      const roundedData = readSafe(brandFile(brand, 'rounded'))
      const unroundedData = readSafe(brandFile(brand, 'unrounded'))
      if (roundedData?.rows?.length && roundedData.buildId) {
        cache.set(brand, {
          buildId: roundedData.buildId,
          builtAt: roundedData.builtAt,
          rounded: roundedData.rows,
          unrounded: unroundedData?.rows ?? [],
        })
        loaded++
        console.log(`  [year-unit-cache] ${brand}: loaded from disk (${roundedData.rows.length} rounded, ${unroundedData?.rows?.length ?? 0} unrounded, build ${roundedData.buildId})`)
      }
    } catch (err) {
      console.warn(`  [year-unit-cache] ${brand}: disk load failed — ${err.message}`)
    }
  }
  if (loaded) {
    const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(0)
    console.log(`  [year-unit-cache] loaded ${loaded} brand(s) from disk (heap ${heapMB}MB)`)
  }
}

export async function refreshStaleCaches(brandCodes) {
  if (!yearStoreConfigured()) return []
  const results = []
  for (const code of brandCodes) {
    const entry = cache.get(code)
    try {
      const cov = await yearCoverage(code)
      if (!cov?.buildId) continue
      if (entry?.buildId === cov.buildId) continue
      console.log(`  [year-unit-cache] ${code}: stale (cached=${entry?.buildId ?? 'none'}, source=${cov.buildId})`)
      const r = await buildUnitCache(code)
      results.push(r)
    } catch (err) {
      results.push({ brand: code, error: err.message })
    }
  }
  return results
}
