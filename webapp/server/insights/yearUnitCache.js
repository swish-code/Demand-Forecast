/**
 * On-disk + on-demand cache for yearUnitRows results, split by month.
 *
 * The RATE × ORDERS cross-join in Snowflake produces ~1M rows per brand and
 * takes 10-30 seconds. This module caches the result per brand so that page
 * requests read from disk (~100ms) instead of hitting Snowflake on every
 * distinct filter combination.
 *
 * Two variants are cached at the finest grain (PLU + LOC + DT):
 *   rounded   — with PRODUCT name, for the Products page
 *   unrounded — without PRODUCT, for the Component / Stock Article page
 *
 * Files are split by month (12 per brand per variant) so that a request for
 * Jan–Mar reads only 3 files × ~12MB instead of one 150MB file. This keeps
 * peak memory well within the default Node.js heap limit even with 9 brands
 * selected — no --max-old-space-size needed.
 *
 * Coarser grains (trend = by-date, location = by-branch) are derived by
 * in-memory aggregation. Date/location/PLU filters are applied in memory.
 */
import fs from 'node:fs'
import path from 'node:path'
import { yearUnitRows, yearCoverage, yearStoreConfigured } from './yearForecastStore.js'

const DATA_DIR = process.env.DATA_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')), '..', '..', 'data')
const CACHE_DIR = path.join(DATA_DIR, 'year-unit-cache')

const building = new Set()
const buildMeta = new Map()

function ensureDir() {
  if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true })
}

function monthFile(brand, variant, month) {
  const mm = String(month).padStart(2, '0')
  return path.join(CACHE_DIR, `${brand}-${variant}-${mm}.json`)
}

function metaFile(brand) {
  return path.join(CACHE_DIR, `${brand}-meta.json`)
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
  if (buildMeta.has(brand)) return true
  const meta = readSafe(metaFile(brand))
  if (meta?.buildId) { buildMeta.set(brand, meta); return true }
  return false
}

export function unitCacheBuildId(brand) {
  return buildMeta.get(brand)?.buildId ?? readSafe(metaFile(brand))?.buildId ?? null
}

export function isUnitCacheBuilding(brand) {
  return building.has(brand)
}

export function unitCacheStatus() {
  ensureDir()
  const out = []
  for (const file of fs.readdirSync(CACHE_DIR)) {
    const m = file.match(/^([A-Z0-9]+)-meta\.json$/)
    if (!m) continue
    const meta = readSafe(path.join(CACHE_DIR, file))
    if (meta) out.push({ brand: m[1], buildId: meta.buildId, builtAt: meta.builtAt, months: meta.months ?? 12 })
  }
  return out
}

/* ---- public: read from cache ---- */

function monthsForRange(dateFrom, dateTo) {
  const from = String(dateFrom ?? '').slice(0, 10)
  const to = String(dateTo ?? '').slice(0, 10)
  if (!from || !to) return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
  const mFrom = Number(from.slice(5, 7)) || 1
  const mTo = Number(to.slice(5, 7)) || 12
  const months = []
  for (let m = mFrom; m <= mTo; m++) months.push(m)
  return months
}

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
 * has no cache on disk.
 *
 * Reads only the monthly files needed for the date range — a Jan–Mar request
 * reads 3 files, not 12. Each file is ~10-15MB, read and released per request.
 */
export function cachedUnitRows(brand, f = {}, { grain = {}, withProduct = true, rounded = true } = {}) {
  if (!isUnitCacheReady(brand)) return null

  const variant = rounded ? 'rounded' : 'unrounded'
  const months = monthsForRange(f.dateFrom, f.dateTo)

  let allRows = []
  for (const m of months) {
    const data = readSafe(monthFile(brand, variant, m))
    if (!data?.rows) continue
    allRows = allRows.concat(data.rows)
  }
  if (!allRows.length) return null

  const filtered = filterRows(allRows, f)
  return aggregateRows(filtered, grain, withProduct)
}

/* ---- public: build ---- */

function splitByMonth(rows) {
  const buckets = new Map()
  for (const r of rows) {
    const m = Number(String(r.date ?? '').slice(5, 7)) || 0
    if (!m) continue
    if (!buckets.has(m)) buckets.set(m, [])
    buckets.get(m).push(r)
  }
  return buckets
}

export async function buildUnitCache(brand) {
  if (building.has(brand)) return { skipped: true, reason: 'already building' }
  if (!yearStoreConfigured()) return { error: 'Snowflake not configured' }

  const cov = await yearCoverage(brand)
  if (!cov?.buildId) return { error: `no published forecast for ${brand}` }

  const existing = buildMeta.get(brand) ?? readSafe(metaFile(brand))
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

    if (!rounded.length) {
      return { brand, error: 'rounded query returned 0 rows — not cached' }
    }

    const unrounded = await yearUnitRows(brand, f, {
      grain: { location: true, date: true },
      withProduct: false,
      rounded: false,
      buildId,
    })

    const builtAt = new Date().toISOString()
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1)

    const roundedByMonth = splitByMonth(rounded)
    const unroundedByMonth = splitByMonth(unrounded)

    let diskBytes = 0
    for (let m = 1; m <= 12; m++) {
      const rRows = roundedByMonth.get(m) ?? []
      const uRows = unroundedByMonth.get(m) ?? []
      writeSafe(monthFile(brand, 'rounded', m), { buildId, month: m, rowCount: rRows.length, rows: rRows })
      writeSafe(monthFile(brand, 'unrounded', m), { buildId, month: m, rowCount: uRows.length, rows: uRows })
      try {
        diskBytes += fs.statSync(monthFile(brand, 'rounded', m)).size
        diskBytes += fs.statSync(monthFile(brand, 'unrounded', m)).size
      } catch { /* ok */ }
    }

    const meta = { buildId, builtAt, ordersFrom: cov.ordersFrom, ordersTo: cov.ordersTo, months: 12, roundedRows: rounded.length, unroundedRows: unrounded.length }
    writeSafe(metaFile(brand), meta)
    buildMeta.set(brand, meta)

    const diskMB = (diskBytes / (1024 * 1024)).toFixed(1)
    const heapMB = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(0)
    console.log(`  [year-unit-cache] ${brand}: ${rounded.length} rounded + ${unrounded.length} unrounded rows across 12 months, ${diskMB}MB disk, ${elapsed}s (heap ${heapMB}MB)`)

    return { brand, buildId, builtAt, productRows: rounded.length, unroundedRows: unrounded.length, diskMB, elapsedSeconds: elapsed, heapMB }
  } catch (err) {
    console.warn(`  [year-unit-cache] ${brand}: build failed — ${String(err.message).slice(0, 200)}`)
    return { brand, error: err.message }
  } finally {
    building.delete(brand)
  }
}

/* ---- public: boot + refresh ---- */

export function loadUnitCachesFromDisk() {
  if (!fs.existsSync(CACHE_DIR)) return

  // Migrate old single-file format → monthly split files
  for (const file of fs.readdirSync(CACHE_DIR)) {
    const m = file.match(/^([A-Z0-9]+)-rounded\.json$/)
    if (!m) continue
    const brand = m[1]
    if (fs.existsSync(metaFile(brand))) continue
    try {
      const roundedData = readSafe(path.join(CACHE_DIR, file))
      const unroundedData = readSafe(path.join(CACHE_DIR, `${brand}-unrounded.json`))
      if (!roundedData?.rows?.length || !roundedData.buildId) continue
      const roundedByMonth = splitByMonth(roundedData.rows)
      const unroundedByMonth = splitByMonth(unroundedData?.rows ?? [])
      for (let mo = 1; mo <= 12; mo++) {
        const rRows = roundedByMonth.get(mo) ?? []
        const uRows = unroundedByMonth.get(mo) ?? []
        writeSafe(monthFile(brand, 'rounded', mo), { buildId: roundedData.buildId, month: mo, rowCount: rRows.length, rows: rRows })
        writeSafe(monthFile(brand, 'unrounded', mo), { buildId: roundedData.buildId, month: mo, rowCount: uRows.length, rows: uRows })
      }
      const meta = { buildId: roundedData.buildId, builtAt: roundedData.builtAt, ordersFrom: roundedData.ordersFrom, ordersTo: roundedData.ordersTo, months: 12, roundedRows: roundedData.rows.length, unroundedRows: unroundedData?.rows?.length ?? 0 }
      writeSafe(metaFile(brand), meta)
      console.log(`  [year-unit-cache] ${brand}: migrated to monthly split (${roundedData.rows.length} rounded, ${unroundedData?.rows?.length ?? 0} unrounded)`)
    } catch (err) {
      console.warn(`  [year-unit-cache] ${brand}: migration failed — ${err.message}`)
    }
  }

  let loaded = 0
  for (const file of fs.readdirSync(CACHE_DIR)) {
    const m = file.match(/^([A-Z0-9]+)-meta\.json$/)
    if (!m) continue
    const brand = m[1]
    if (buildMeta.has(brand)) continue
    const meta = readSafe(path.join(CACHE_DIR, file))
    if (meta?.buildId) {
      buildMeta.set(brand, meta)
      loaded++
      console.log(`  [year-unit-cache] ${brand}: index ready (${meta.roundedRows ?? '?'} rounded, ${meta.unroundedRows ?? '?'} unrounded, build ${meta.buildId})`)
    }
  }
  if (loaded) console.log(`  [year-unit-cache] ${loaded} brand(s) indexed from disk — monthly files read on demand`)
}

export async function refreshStaleCaches(brandCodes) {
  if (!yearStoreConfigured()) return []
  const results = []
  for (const code of brandCodes) {
    try {
      const cov = await yearCoverage(code)
      if (!cov?.buildId) continue
      const existing = buildMeta.get(code)
      if (existing?.buildId === cov.buildId) continue
      console.log(`  [year-unit-cache] ${code}: stale (cached=${existing?.buildId ?? 'none'}, source=${cov.buildId})`)
      const r = await buildUnitCache(code)
      results.push(r)
    } catch (err) {
      results.push({ brand: code, error: err.message })
    }
  }
  return results
}
