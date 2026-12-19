import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../db/driver.js'

const CUBE_DIR = path.join(DATA_DIR, 'forecast-cube')
const SHARED_DIR = path.join(CUBE_DIR, '_shared')

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, filePath)
}

function readJson(filePath, fallback) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  catch { return fallback }
}

function sharedPath(name) { return path.join(SHARED_DIR, `${name}.json`) }
function brandPath(brand, name) { return path.join(CUBE_DIR, brand, `${name}.json`) }

// ─── In-memory cache with lazy loading ───────────────────────────────────

const cache = new Map()

function cacheGet(key, loader) {
  if (cache.has(key)) return cache.get(key)
  const data = loader()
  cache.set(key, data)
  return data
}

function cacheInvalidate(key) { cache.delete(key) }
function cacheInvalidatePrefix(prefix) {
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) cache.delete(k)
  }
}

// ─── cube_coverage (10 rows, single file) ────────────────────────────────

export function fileCoverageAll() {
  return cacheGet('coverage', () => readJson(sharedPath('coverage'), []))
}

export function fileCoverageGet(brand) {
  return fileCoverageAll().find(r => r.brand === brand) ?? null
}

export function fileCoverageWrite(rows) {
  atomicWrite(sharedPath('coverage'), rows)
  cacheInvalidate('coverage')
}

export function fileCoverageUpsert(brand, updates) {
  const rows = [...fileCoverageAll()]
  const idx = rows.findIndex(r => r.brand === brand)
  if (idx >= 0) {
    rows[idx] = { ...rows[idx], ...updates }
  } else {
    rows.push({ brand, ...updates })
  }
  fileCoverageWrite(rows)
  return rows[idx >= 0 ? idx : rows.length - 1]
}

// ─── cube_sales_plan (9 rows, user-entered, single file) ────────────────

export function fileSalesPlanAll() {
  return cacheGet('sales-plan', () => readJson(sharedPath('sales-plan'), []))
}

export function fileSalesPlanSave(brand, year, value, who = null) {
  const rows = [...fileSalesPlanAll()]
  const idx = rows.findIndex(r => r.brand === brand && r.year === year)
  const entry = {
    brand, year, value,
    updated_at: new Date().toISOString(),
    updated_by: who,
  }
  if (idx >= 0) rows[idx] = entry
  else rows.push(entry)
  atomicWrite(sharedPath('sales-plan'), rows)
  cacheInvalidate('sales-plan')
  return entry
}

export function fileSalesPlanDelete(brand, year) {
  const rows = fileSalesPlanAll().filter(r => !(r.brand === brand && r.year === year))
  atomicWrite(sharedPath('sales-plan'), rows)
  cacheInvalidate('sales-plan')
}

// ─── cube_plan_kpis (9 rows, per brand, single file) ────────────────────

export function filePlanKpisAll() {
  return cacheGet('plan-kpis', () => readJson(sharedPath('plan-kpis'), []))
}

export function filePlanKpisGet(brand) {
  return filePlanKpisAll().find(r => r.brand === brand) ?? null
}

export function filePlanKpisWrite(rows) {
  atomicWrite(sharedPath('plan-kpis'), rows)
  cacheInvalidate('plan-kpis')
}

export function filePlanKpisUpsert(brand, data) {
  const rows = [...filePlanKpisAll()]
  const idx = rows.findIndex(r => r.brand === brand)
  const entry = { brand, ...data }
  if (idx >= 0) rows[idx] = entry
  else rows.push(entry)
  filePlanKpisWrite(rows)
  return entry
}

// ─── cube_plan_shape (108 rows, single file) ─────────────────────────────

export function filePlanShapeAll() {
  return cacheGet('plan-shape', () => readJson(sharedPath('plan-shape'), []))
}

export function filePlanShapeFor(brand, year) {
  return filePlanShapeAll().filter(r => r.brand === brand && r.year === year)
}

export function filePlanShapeWrite(rows) {
  atomicWrite(sharedPath('plan-shape'), rows)
  cacheInvalidate('plan-shape')
}

export function filePlanShapeReplace(brand, year, monthRows) {
  const kept = filePlanShapeAll().filter(r => !(r.brand === brand && r.year === year))
  const rows = [...kept, ...monthRows]
  filePlanShapeWrite(rows)
}

// ─── cube_plan_source (108 rows, single file) ───────────────────────────

export function filePlanSourceAll() {
  return cacheGet('plan-source', () => readJson(sharedPath('plan-source'), []))
}

export function filePlanSourceFor(brand, year) {
  return filePlanSourceAll().filter(r => r.brand === brand && r.year === year)
}

export function filePlanSourceWrite(rows) {
  atomicWrite(sharedPath('plan-source'), rows)
  cacheInvalidate('plan-source')
}

export function filePlanSourceReplace(brand, year, monthRows) {
  const kept = filePlanSourceAll().filter(r => !(r.brand === brand && r.year === year))
  const rows = [...kept, ...monthRows]
  filePlanSourceWrite(rows)
}

// ─── cube_article (3,692 rows, single file — global lookup) ─────────────

export function fileArticleAll() {
  return cacheGet('article', () => {
    const rows = readJson(sharedPath('article'), [])
    return new Map(rows.map(r => [String(r.article), { name: r.name ?? '', unit: r.unit ?? '' }]))
  })
}

export function fileArticleGet(article) {
  return fileArticleAll().get(String(article)) ?? null
}

export function fileArticleWrite(rows) {
  atomicWrite(sharedPath('article'), rows)
  cacheInvalidate('article')
}

// ─── cube_article_elsewhere (5,075 rows, single file — global lookup) ───

export function fileElsewhereAll() {
  return cacheGet('elsewhere', () => readJson(sharedPath('article-elsewhere'), []))
}

export function fileElsewhereWrite(rows) {
  atomicWrite(sharedPath('article-elsewhere'), rows)
  cacheInvalidate('elsewhere')
}

// ─── cube_constant (per brand, pre-joined with article) ─────────────────

export function fileConstantFor(brand) {
  return cacheGet(`constant/${brand}`, () => readJson(brandPath(brand, 'constant'), []))
}

export function fileConstantWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'constant'), rows)
  cacheInvalidate(`constant/${brand}`)
}

// ─── cube_sales_daily (per brand, single file each) ────────────────────

export function fileSalesDailyAll(brand) {
  return cacheGet(`sales-daily/${brand}`, () => readJson(brandPath(brand, 'sales-daily'), []))
}

export function fileSalesDailyWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'sales-daily'), rows)
  cacheInvalidate(`sales-daily/${brand}`)
}

export function fileSalesDailyReplace(brand, scope, rows) {
  let existing = [...fileSalesDailyAll(brand)]
  if (scope) {
    existing = existing.filter(r => !(r.date >= scope.from && r.date <= scope.to))
  }
  const byDate = new Map(existing.map(r => [r.date, r]))
  for (const r of rows) byDate.set(r.date, r)
  const merged = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1))
  fileSalesDailyWrite(brand, merged)
}

export function fileSalesDailyMasterActual(brand, rows) {
  const existing = [...fileSalesDailyAll(brand)]
  const byDate = new Map(existing.map(r => [r.date, r]))
  for (const r of rows) {
    const held = byDate.get(r.date)
    if (held) {
      held.actual_fc = r.actual_fc
    } else {
      byDate.set(r.date, r)
    }
  }
  const merged = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1))
  fileSalesDailyWrite(brand, merged)
}

// ─── cube_sales_vintage (per brand, single file each) ──────────────────

export function fileSalesVintageAll(brand) {
  return cacheGet(`sales-vintage/${brand}`, () => readJson(brandPath(brand, 'sales-vintage'), []))
}

export function fileSalesVintageWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'sales-vintage'), rows)
  cacheInvalidate(`sales-vintage/${brand}`)
}

export function fileSalesVintageAppend(brand, asOf, rows) {
  const existing = [...fileSalesVintageAll(brand)]
  for (const r of rows) existing.push({ ...r, as_of: asOf })
  fileSalesVintageWrite(brand, existing)
}

export function fileSalesVintagePrune(brand, keepDays = 62) {
  const cut = new Date(Date.now() - keepDays * 86_400_000).toISOString().slice(0, 10)
  const all = fileSalesVintageAll(brand)
  const byMonth = new Map()
  for (const r of all) {
    if (r.as_of >= cut) continue
    const m = String(r.as_of).slice(0, 7)
    if (!byMonth.has(m) || r.as_of > byMonth.get(m)) byMonth.set(m, r.as_of)
  }
  const keepAsOf = new Set(byMonth.values())
  const kept = all.filter(r => r.as_of >= cut || keepAsOf.has(r.as_of))
  if (kept.length < all.length) fileSalesVintageWrite(brand, kept)
}

// ─── cube_outbound_daily (per brand, partitioned by month) ─────────────

function outboundDailyPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'outbound-daily', `${month}.json`)
}

function outboundDailyMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'outbound-daily')
  try {
    return fs.readdirSync(dir)
      .filter(f => f.endsWith('.json'))
      .map(f => f.slice(0, -5))
      .sort()
  } catch { return [] }
}

export function fileOutboundDailyFor(brand, month) {
  return cacheGet(`outbound-daily/${brand}/${month}`, () =>
    readJson(outboundDailyPath(brand, month), [])
  )
}

export function fileOutboundDailyAll(brand) {
  const months = outboundDailyMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileOutboundDailyFor(brand, m))
  return all
}

export function fileOutboundDailyWrite(brand, month, rows) {
  atomicWrite(outboundDailyPath(brand, month), rows)
  cacheInvalidate(`outbound-daily/${brand}/${month}`)
}

export function fileOutboundDailyReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  const fromMonth = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  let m = fromMonth
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    const next = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
    m = next
  }
  for (const month of affectedMonths) {
    const existing = fileOutboundDailyFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    const merged = [...existing, ...incoming]
    fileOutboundDailyWrite(brand, month, merged)
  }
}

export function fileOutboundDailyBrands() {
  try {
    return fs.readdirSync(CUBE_DIR)
      .filter(d => d !== '_shared' && fs.statSync(path.join(CUBE_DIR, d)).isDirectory())
  } catch { return [] }
}

// ─── cube_site_outbound_monthly (per brand, single file each) ──────────

export function fileSiteOutboundAll(brand) {
  return cacheGet(`site-outbound/${brand}`, () =>
    readJson(brandPath(brand, 'site-outbound-monthly'), [])
  )
}

export function fileSiteOutboundAllBrands() {
  const brands = fileOutboundDailyBrands()
  const all = []
  for (const b of brands) all.push(...fileSiteOutboundAll(b))
  return all
}

export function fileSiteOutboundWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'site-outbound-monthly'), rows)
  cacheInvalidate(`site-outbound/${brand}`)
}

export function fileSiteOutboundReplace(months, rows) {
  const monthSet = new Set(months)
  const byBrand = new Map()
  for (const r of rows) {
    if (!byBrand.has(r.brand)) byBrand.set(r.brand, [])
    byBrand.get(r.brand).push(r)
  }
  const allBrands = new Set([...byBrand.keys(), ...fileOutboundDailyBrands()])
  for (const brand of allBrands) {
    const existing = fileSiteOutboundAll(brand).filter(r => !monthSet.has(r.month))
    const incoming = byBrand.get(brand) ?? []
    fileSiteOutboundWrite(brand, [...existing, ...incoming])
  }
}

// ─── cube_plan (per brand, single file each) ───────────────────────────

export function filePlanAll(brand) {
  return cacheGet(`plan/${brand}`, () => readJson(brandPath(brand, 'plan'), []))
}

export function filePlanWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'plan'), rows)
  cacheInvalidate(`plan/${brand}`)
}

// ─── cube_location_daily (per brand, single file each) ─────────────────

export function fileLocationDailyAll(brand) {
  return cacheGet(`location-daily/${brand}`, () => readJson(brandPath(brand, 'location-daily'), []))
}

export function fileLocationDailyWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'location-daily'), rows)
  cacheInvalidate(`location-daily/${brand}`)
}

export function fileLocationDailyReplace(brand, scopeFrom, scopeTo, rows) {
  const existing = fileLocationDailyAll(brand)
    .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
  const merged = [...existing, ...rows].sort((a, b) => (a.date < b.date ? -1 : 1))
  fileLocationDailyWrite(brand, merged)
}

// ─── cube_daily (per brand, partitioned by month) ──────────────────────

function dailyPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'daily', `${month}.json`)
}

function dailyMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'daily')
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  } catch { return [] }
}

export function fileDailyFor(brand, month) {
  return cacheGet(`daily/${brand}/${month}`, () => readJson(dailyPath(brand, month), []))
}

export function fileDailyAll(brand) {
  const months = dailyMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileDailyFor(brand, m))
  return all
}

export function fileDailyWrite(brand, month, rows) {
  atomicWrite(dailyPath(brand, month), rows)
  cacheInvalidate(`daily/${brand}/${month}`)
}

export function fileDailyReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  let m = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
  }
  for (const month of affectedMonths) {
    const existing = fileDailyFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    fileDailyWrite(brand, month, [...existing, ...incoming])
  }
}

// ─── cube_article_daily (per brand, partitioned by month) ──────────────

function articleDailyPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'article-daily', `${month}.json`)
}

function articleDailyMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'article-daily')
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  } catch { return [] }
}

export function fileArticleDailyFor(brand, month) {
  return cacheGet(`article-daily/${brand}/${month}`, () => readJson(articleDailyPath(brand, month), []))
}

export function fileArticleDailyAll(brand) {
  const months = articleDailyMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileArticleDailyFor(brand, m))
  return all
}

export function fileArticleDailyWrite(brand, month, rows) {
  atomicWrite(articleDailyPath(brand, month), rows)
  cacheInvalidate(`article-daily/${brand}/${month}`)
}

export function fileArticleDailyReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  let m = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
  }
  for (const month of affectedMonths) {
    const existing = fileArticleDailyFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    fileArticleDailyWrite(brand, month, [...existing, ...incoming])
  }
}

// ─── cube_component_daily (per brand, partitioned by month) ────────────

function componentDailyPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'component-daily', `${month}.json`)
}

function componentDailyMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'component-daily')
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  } catch { return [] }
}

export function fileComponentDailyFor(brand, month) {
  return cacheGet(`component-daily/${brand}/${month}`, () => readJson(componentDailyPath(brand, month), []))
}

export function fileComponentDailyAll(brand) {
  const months = componentDailyMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileComponentDailyFor(brand, m))
  return all
}

export function fileComponentDailyWrite(brand, month, rows) {
  atomicWrite(componentDailyPath(brand, month), rows)
  cacheInvalidate(`component-daily/${brand}/${month}`)
}

export function fileComponentDailyReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  let m = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
  }
  for (const month of affectedMonths) {
    const existing = fileComponentDailyFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    fileComponentDailyWrite(brand, month, [...existing, ...incoming])
  }
}

// ─── Derived: cube_product_daily (from cube_daily, not stored) ─────────

export function rollupByKeys(rows, groupKeys, sumKeys) {
  const map = new Map()
  for (const r of rows) {
    const key = groupKeys.map(k => String(r[k] ?? '')).join('|')
    if (!map.has(key)) {
      const entry = {}
      for (const k of groupKeys) entry[k] = r[k]
      for (const k of sumKeys) entry[k] = 0
      map.set(key, entry)
    }
    const entry = map.get(key)
    for (const k of sumKeys) entry[k] += Number(r[k]) || 0
  }
  return [...map.values()]
}

export function fileProductDaily(brand) {
  const daily = fileDailyAll(brand)
  return rollupByKeys(daily, ['brand', 'date', 'product'], ['actual', 'forecast'])
}

// ─── Derived: cube_article_monthly (from article_daily, not stored) ────

export function fileArticleMonthly(brand) {
  const daily = fileArticleDailyAll(brand)
  return aggregateToMonthly(daily, ['brand', 'article', 'product'], ['actual', 'forecast'])
}

// ─── Derived: cube_component_monthly (from component_daily, not stored)

export function fileComponentMonthly(brand) {
  const daily = fileComponentDailyAll(brand)
  return aggregateToMonthly(daily, ['brand', 'recipe', 'item', 'article', 'bu', 'node_type'], ['actual', 'forecast'])
}

// ─── Derived: cube_outbound_monthly (from daily, not stored) ───────────

export function aggregateToMonthly(rows, groupKeys, sumKeys) {
  const map = new Map()
  for (const r of rows) {
    const month = String(r.date).slice(0, 7)
    const gk = groupKeys.map(k => String(r[k] ?? '')).join('|')
    const key = `${month}|${gk}`
    if (!map.has(key)) {
      const entry = { month }
      for (const k of groupKeys) entry[k] = r[k]
      for (const k of sumKeys) entry[k] = 0
      map.set(key, entry)
    }
    const entry = map.get(key)
    for (const k of sumKeys) entry[k] += Number(r[k]) || 0
  }
  return [...map.values()]
}

export function fileOutboundMonthly(brand) {
  const daily = fileOutboundDailyAll(brand)
  return aggregateToMonthly(daily, ['brand', 'article'], ['qty'])
}

// ─── 4G: local_forecast_meta (_shared, single file) ──────────────────────

export function fileLocalForecastMetaAll() {
  return cacheGet('local-forecast-meta', () => readJson(sharedPath('local-forecast-meta'), []))
}

export function fileLocalForecastMetaWrite(rows) {
  atomicWrite(sharedPath('local-forecast-meta'), rows)
  cacheInvalidate('local-forecast-meta')
}

export function fileLocalForecastMetaUpsert(brand, meta) {
  const all = fileLocalForecastMetaAll().filter(r => r.brand !== brand)
  all.push({ brand, ...meta })
  fileLocalForecastMetaWrite(all)
}

// ─── 4G: local_forecast_rate (per brand, single file) ────────────────────

export function fileLocalRateAll(brand) {
  return cacheGet(`local-rate/${brand}`, () => readJson(brandPath(brand, 'local-forecast/rates'), []))
}

export function fileLocalRateWrite(brand, rows) {
  atomicWrite(brandPath(brand, 'local-forecast/rates'), rows)
  cacheInvalidate(`local-rate/${brand}`)
  cacheInvalidatePrefix(`local-forecast/${brand}`)
}

// ─── 4G: local_forecast_orders (per brand, partitioned by month) ─────────

function localOrdersPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'local-forecast', 'orders', `${month}.json`)
}

function localOrdersMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'local-forecast', 'orders')
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  } catch { return [] }
}

export function fileLocalOrdersFor(brand, month) {
  return cacheGet(`local-orders/${brand}/${month}`, () => readJson(localOrdersPath(brand, month), []))
}

export function fileLocalOrdersAll(brand) {
  const months = localOrdersMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileLocalOrdersFor(brand, m))
  return all
}

export function fileLocalOrdersWrite(brand, month, rows) {
  atomicWrite(localOrdersPath(brand, month), rows)
  cacheInvalidate(`local-orders/${brand}/${month}`)
  cacheInvalidatePrefix(`local-forecast/${brand}`)
}

export function fileLocalOrdersReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  let m = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
  }
  for (const month of affectedMonths) {
    const existing = fileLocalOrdersFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    fileLocalOrdersWrite(brand, month, [...existing, ...incoming])
  }
}

// ─── 4G: pre-joined forecast (per brand, partitioned by month) ───────────

function localForecastPath(brand, month) {
  return path.join(CUBE_DIR, brand, 'local-forecast', 'forecast', `${month}.json`)
}

function localForecastMonths(brand) {
  const dir = path.join(CUBE_DIR, brand, 'local-forecast', 'forecast')
  try {
    return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort()
  } catch { return [] }
}

export function fileLocalForecastFor(brand, month) {
  return cacheGet(`local-forecast/${brand}/${month}`, () => readJson(localForecastPath(brand, month), []))
}

export function fileLocalForecastAll(brand) {
  const months = localForecastMonths(brand)
  let all = []
  for (const m of months) all = all.concat(fileLocalForecastFor(brand, m))
  return all
}

export function fileLocalForecastWrite(brand, month, rows) {
  atomicWrite(localForecastPath(brand, month), rows)
  cacheInvalidate(`local-forecast/${brand}/${month}`)
}

export function fileLocalForecastReplace(brand, scopeFrom, scopeTo, rows) {
  const affectedMonths = new Set()
  let m = String(scopeFrom).slice(0, 7)
  const toMonth = String(scopeTo).slice(0, 7)
  while (m <= toMonth) {
    affectedMonths.add(m)
    const [y, mo] = m.split('-').map(Number)
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`
  }
  for (const month of affectedMonths) {
    const existing = fileLocalForecastFor(brand, month)
      .filter(r => !(r.date >= scopeFrom && r.date <= scopeTo))
    const incoming = rows.filter(r => String(r.date).slice(0, 7) === month)
    fileLocalForecastWrite(brand, month, [...existing, ...incoming])
  }
}

// ─── Bootstrap: export from backup ──────────────────────────────────────

export function bootstrapFromBackup(backupDir) {
  const read = (name) => readJson(path.join(backupDir, `${name}.json`), [])

  const coverage = read('cube_coverage')
  fileCoverageWrite(coverage)

  const salesPlan = read('cube_sales_plan')
  atomicWrite(sharedPath('sales-plan'), salesPlan)
  cacheInvalidate('sales-plan')

  const planKpis = read('cube_plan_kpis')
  filePlanKpisWrite(planKpis)

  const planShape = read('cube_plan_shape')
  filePlanShapeWrite(planShape)

  const planSource = read('cube_plan_source')
  filePlanSourceWrite(planSource)

  const article = read('cube_article')
  fileArticleWrite(article)

  const elsewhere = read('cube_article_elsewhere')
  fileElsewhereWrite(elsewhere)

  // cube_constant: pre-join with article master
  const constants = read('cube_constant')
  const articleMap = new Map(article.map(a => [String(a.article), a]))
  const byBrand = new Map()
  for (const c of constants) {
    if (!byBrand.has(c.brand)) byBrand.set(c.brand, [])
    const a = articleMap.get(String(c.article))
    byBrand.get(c.brand).push({
      ...c,
      name: a?.name ?? '',
      unit: a?.unit ?? '',
    })
  }
  for (const [brand, rows] of byBrand) {
    fileConstantWrite(brand, rows)
  }

  // 4B: Sales tables (per brand)
  const salesDaily = read('cube_sales_daily')
  const sdByBrand = new Map()
  for (const r of salesDaily) {
    if (!sdByBrand.has(r.brand)) sdByBrand.set(r.brand, [])
    sdByBrand.get(r.brand).push(r)
  }
  for (const [brand, rows] of sdByBrand) fileSalesDailyWrite(brand, rows)

  const salesVintage = read('cube_sales_vintage')
  const svByBrand = new Map()
  for (const r of salesVintage) {
    if (!svByBrand.has(r.brand)) svByBrand.set(r.brand, [])
    svByBrand.get(r.brand).push(r)
  }
  for (const [brand, rows] of svByBrand) fileSalesVintageWrite(brand, rows)

  // 4C: Outbound tables (per brand, partitioned by month)
  const outboundDaily = read('cube_outbound_daily')
  const odPartitions = new Map()
  let odFileCount = 0
  for (const r of outboundDaily) {
    const month = String(r.date).slice(0, 7)
    const key = `${r.brand}|${month}`
    if (!odPartitions.has(key)) odPartitions.set(key, { brand: r.brand, month, rows: [] })
    odPartitions.get(key).rows.push(r)
  }
  for (const { brand, month, rows } of odPartitions.values()) {
    fileOutboundDailyWrite(brand, month, rows)
    odFileCount++
  }

  const siteOutbound = read('cube_site_outbound_monthly')
  const soByBrand = new Map()
  for (const r of siteOutbound) {
    if (!soByBrand.has(r.brand)) soByBrand.set(r.brand, [])
    soByBrand.get(r.brand).push(r)
  }
  for (const [brand, rows] of soByBrand) fileSiteOutboundWrite(brand, rows)

  // 4D: Plan + location daily (per brand, single file)
  const plan = read('cube_plan')
  const planByBrand = new Map()
  for (const r of plan) {
    if (!planByBrand.has(r.brand)) planByBrand.set(r.brand, [])
    planByBrand.get(r.brand).push(r)
  }
  for (const [brand, rows] of planByBrand) filePlanWrite(brand, rows)

  const locationDaily = read('cube_location_daily')
  const ldByBrand = new Map()
  for (const r of locationDaily) {
    if (!ldByBrand.has(r.brand)) ldByBrand.set(r.brand, [])
    ldByBrand.get(r.brand).push(r)
  }
  for (const [brand, rows] of ldByBrand) fileLocationDailyWrite(brand, rows)

  // 4F: cube_daily (per brand, partitioned by month)
  const daily = read('cube_daily')
  const dPartitions = new Map()
  let dFileCount = 0
  for (const r of daily) {
    const month = String(r.date).slice(0, 7)
    const key = `${r.brand}|${month}`
    if (!dPartitions.has(key)) dPartitions.set(key, { brand: r.brand, month, rows: [] })
    dPartitions.get(key).rows.push(r)
  }
  for (const { brand, month, rows } of dPartitions.values()) {
    fileDailyWrite(brand, month, rows)
    dFileCount++
  }

  // 4E: Article daily + component daily (per brand, partitioned by month)
  const articleDaily = read('cube_article_daily')
  const adPartitions = new Map()
  let adFileCount = 0
  for (const r of articleDaily) {
    const month = String(r.date).slice(0, 7)
    const key = `${r.brand}|${month}`
    if (!adPartitions.has(key)) adPartitions.set(key, { brand: r.brand, month, rows: [] })
    adPartitions.get(key).rows.push(r)
  }
  for (const { brand, month, rows } of adPartitions.values()) {
    fileArticleDailyWrite(brand, month, rows)
    adFileCount++
  }

  const componentDaily = read('cube_component_daily')
  const cdPartitions = new Map()
  let cdFileCount = 0
  for (const r of componentDaily) {
    const month = String(r.date).slice(0, 7)
    const key = `${r.brand}|${month}`
    if (!cdPartitions.has(key)) cdPartitions.set(key, { brand: r.brand, month, rows: [] })
    cdPartitions.get(key).rows.push(r)
  }
  for (const { brand, month, rows } of cdPartitions.values()) {
    fileComponentDailyWrite(brand, month, rows)
    cdFileCount++
  }

  return {
    coverage: coverage.length,
    salesPlan: salesPlan.length,
    planKpis: planKpis.length,
    planShape: planShape.length,
    planSource: planSource.length,
    article: article.length,
    elsewhere: elsewhere.length,
    constant: constants.length,
    salesDaily: salesDaily.length,
    salesVintage: salesVintage.length,
    outboundDaily: outboundDaily.length,
    outboundDailyFiles: odFileCount,
    siteOutbound: siteOutbound.length,
    plan: plan.length,
    locationDaily: locationDaily.length,
    daily: daily.length,
    dailyFiles: dFileCount,
    articleDaily: articleDaily.length,
    articleDailyFiles: adFileCount,
    componentDaily: componentDaily.length,
    componentDailyFiles: cdFileCount,
  }
}
