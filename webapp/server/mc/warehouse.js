/**
 * Warehouse and inventory data, read directly from MC (Oracle).
 *
 * Replaces the Power BI reads from Warehouse Analytics and Inventory Control
 * with direct Oracle queries against the same tables those models are built
 * from. Added 8 Dec 2026.
 *
 * Every function returns data in the same shape its Power BI predecessor did,
 * so the callers (openPo.js, sohTrend.js, storeStock.js, cube/outbound.js)
 * need only swap the import, not rewrite their logic.
 *
 * COST CENTRE SCOPING
 *
 * Warehouse locations share the KST_INDEX prefix 'AAAPAB%' (SPS's
 * SPS_CC_PREFIX). Production sites use AAAB%, AAATAA%, AAATAB%, AAATAC%.
 * Store locations are everything else that is active and not a statistics
 * node (KST_TYPLAGER != 0).
 */
import { mcSelect, mcOracleConfigured, chunks, intList } from './oracle.js'
import { cached, ttlForWindow, MC_LIVE_TTL } from '../cache.js'
import { throughDisk } from '../powerbi/diskCache.js'

// ─── Oracle health gate ─────────────────────────────────────────────────────
//
// If Oracle is unreachable (ORA-01033, NJS-040 timeout, etc.) every caller
// that tries it first waits 60 s for the pool's queueTimeout before falling
// back to Power BI. With 7+ callers during startup that is 7+ minutes of
// dead time — enough to fail the deploy health check.
//
// The gate runs ONE fast probe on first use. If it fails, every function in
// this module returns null immediately for BACKOFF_MS (5 minutes) so startup
// is not blocked. After the backoff the next call retries.

const BACKOFF_MS = 5 * 60_000
let oracleDown = false
let downUntil = 0

function oracleAvailable() {
  if (!mcOracleConfigured()) return false
  if (oracleDown && Date.now() < downUntil) return false
  if (oracleDown && Date.now() >= downUntil) oracleDown = false
  return true
}

function markOracleDown(err) {
  const msg = String(err?.message ?? '')
  if (/NJS-040|ORA-01033|ORA-12541|ORA-12170|ECONNREFUSED|ETIMEDOUT|queueTimeout/i.test(msg)) {
    oracleDown = true
    downUntil = Date.now() + BACKOFF_MS
    console.warn(`  [mc/warehouse] Oracle unreachable — skipping for ${BACKOFF_MS / 1000}s: ${msg.slice(0, 100)}`)
    return true
  }
  return false
}

/**
 * Run an Oracle query; if it fails with a connection error, mark Oracle as
 * down so no other function in this module waits for another timeout.
 */
async function mcSelectSafe(sql, binds) {
  try {
    return await mcSelect(sql, binds)
  } catch (err) {
    markOracleDown(err)
    throw err
  }
}

const WH_PREFIX = 'AAAPAB%'
const PROD_PREFIXES = ['AAAB', 'AAATAA', 'AAATAB', 'AAATAC']

// ─── Brand mapping (MC tree approach) ───────────────────────────────────────

const BRAND_NODES = {
  'bbt brand': 'BBT',
  'just c brand': 'BUR',
  'chili pepper brand': 'CHP',
  'chilli pepper brand': 'CHP',
  'forever more': 'FM',
  'mishmash brand': 'MM',
  'pattie -pattie brand': 'PAT',
  'pattie-pattie brand': 'PAT',
  'pattie pattie brand': 'PAT',
  'slice brand': 'SLC',
  'shakir brand': 'SS',
  'tabel brand': 'TBL',
  'yelo pizza outlet': 'YP',
  'yelo pizza company': 'YP',
  'love bird brand': 'LVB',
}

const low = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()

function groupOf(tree, id) {
  const me = tree.get(Number(id))
  if (!me) return null
  if (Number(me.prod) === 1) return 'CKU/CPU'
  if (/\bco-?op\b/i.test(me.name)) return String(me.name).trim().toUpperCase().replace(/\s+/g, ' ')
  if (/shopify/i.test(me.name)) return 'Merchandise'
  for (let k = me, hops = 0; k && hops < 8; k = tree.get(Number(k.parent)), hops++) {
    const n = low(k.name)
    if (/\(statistics\)/.test(n)) {
      const key = n.replace(/\s*\(statistics\)\s*/, '').trim()
      return BRAND_NODES[key] || String(k.name).replace(/\s*\(Statistics\)\s*/i, '').trim()
    }
  }
  return null
}

// ─── Location helpers ───────────────────────────────────────────────────────

let locationCache = null
let brandMapCache = null

async function costCentreTree() {
  if (locationCache) return locationCache
  const rows = await mcSelectSafe(`
    SELECT KST_ID, KST_NAME, KST_PARENT, KST_TYPPROD, KST_INDEX, KST_TYPLAGER, AKTIV
      FROM KOSTST`)
  const tree = new Map()
  for (const r of rows) {
    tree.set(Number(r.KST_ID), {
      name: String(r.KST_NAME ?? '').trim(),
      parent: r.KST_PARENT,
      prod: r.KST_TYPPROD,
      index: String(r.KST_INDEX ?? '').trim(),
      lager: r.KST_TYPLAGER,
      active: String(r.AKTIV ?? '').trim() === '',
    })
  }
  locationCache = tree
  return tree
}

/**
 * Map of KST_NAME → brand code for every active cost centre.
 *
 * Uses the MC hierarchy (walk up to the "(Statistics)" node) to auto-discover
 * new stores. The same approach Swish Analytics uses in mctransfers-core.js.
 */
export async function brandMap() {
  if (brandMapCache) return brandMapCache

  const tree = await costCentreTree()
  const out = new Map()
  for (const [id, cc] of tree) {
    if (!cc.active) continue
    const group = groupOf(tree, id)
    if (group) out.set(cc.name, group)
  }
  brandMapCache = out
  return out
}

async function warehouseLocationIds() {
  const tree = await costCentreTree()
  const ids = []
  for (const [id, cc] of tree) {
    if (cc.active && cc.index.startsWith('AAAPAB') && cc.lager !== 0) ids.push(id)
  }
  return ids
}

async function storeLocationIds() {
  const tree = await costCentreTree()
  const ids = []
  for (const [id, cc] of tree) {
    if (!cc.active || cc.lager === 0) continue
    const idx = cc.index
    if (idx.startsWith('AAAPAB')) continue
    if (PROD_PREFIXES.some((p) => idx.startsWith(p))) continue
    ids.push(id)
  }
  return ids
}

export function clearLocationCache() {
  locationCache = null
  brandMapCache = null
}

// ─── 1. Open PO ─────────────────────────────────────────────────────────────

/**
 * Article number → { qty, value } outstanding with suppliers.
 *
 * Fixed ±1 year rolling window from today — independent of the page's date
 * slicer. Only open PO lines (BP_STATUS = 21) at warehouse locations.
 *
 * Received quantity is calculated from actual delivery note + invoice lines
 * (LIEFERPOS/RECHPOS), excluding status 64 duplicates and open returns.
 * Does NOT use SB_GELIEF, which double-counts when a delivery note date is
 * changed (old copy stays as status 64).
 */
export async function openPoFromMc() {
  if (!oracleAvailable()) return null

  const today = todayKuwait()
  const [y, m, d] = today.split('-')
  const fixedFrom = `${Number(y) - 1}-${m}-${d}`
  const fixedTo = `${Number(y) + 1}-${m}-${d}`

  return cached(`mc:open-po:warehouse:${today}`, async () => {
    const rows = await mcSelectSafe(`
SELECT a.ART_NUMMER AS ARTICLE_NO,
       SUM(GREATEST(
         s.BP_MENGE * v.VPK_GRMENGE
         - COALESCE((
             SELECT SUM(p.LFP_MENGEGE)
               FROM LIEFERPOS p
               JOIN LIEFERSCHEIN l ON l.LFS_ID = p.LFS_ID
              WHERE p.SB_NR = s.SB_ID
                AND NVL(p.LFP_STATUS, 0) <> 64
                AND NOT (l.LFS_STATUS = 32 AND NVL(l.LFS_RTS, 0) = 1)
                AND p.LFP_MENGEGE > 0
           ), 0)
         - COALESCE((
             SELECT SUM(p.LFP_MENGEGE)
               FROM RECHPOS p
               JOIN RECHNUNG l ON l.RNG_ID = p.RNG_ID
              WHERE p.SB_NR = s.SB_ID
                AND NVL(p.LFP_STATUS, 0) <> 64
                AND NVL(p.LFP_MENGEGE, 0) <> 0
           ), 0),
       0)) AS OPEN_QTY,
       SUM(GREATEST(
         s.BP_MENGE * s.BP_EKP
         - COALESCE((
             SELECT SUM(p.LFP_EKP)
               FROM LIEFERPOS p
               JOIN LIEFERSCHEIN l ON l.LFS_ID = p.LFS_ID
              WHERE p.SB_NR = s.SB_ID
                AND NVL(p.LFP_STATUS, 0) <> 64
                AND NOT (l.LFS_STATUS = 32 AND NVL(l.LFS_RTS, 0) = 1)
                AND p.LFP_MENGEGE > 0
           ), 0)
         - COALESCE((
             SELECT SUM(p.LFP_EKP)
               FROM RECHPOS p
               JOIN RECHNUNG l ON l.RNG_ID = p.RNG_ID
              WHERE p.SB_NR = s.SB_ID
                AND NVL(p.LFP_STATUS, 0) <> 64
                AND NVL(p.LFP_MENGEGE, 0) <> 0
           ), 0),
       0)) AS OPEN_VALUE
  FROM SAMMELPOS s
  JOIN ARTIKEL a   ON a.ART_ID = s.ART_ID
  JOIN VPCKEINH v  ON v.VPK_ID = s.VPK_ID
  JOIN KOSTST k    ON k.KST_ID = s.KST_ID
 WHERE k.KST_INDEX LIKE '${WH_PREFIX}'
   AND (
     (s.BP_LTERM >= TO_DATE(:fixedFrom, 'YYYY-MM-DD')
      AND s.BP_LTERM <= TO_DATE(:fixedTo, 'YYYY-MM-DD'))
     OR EXISTS (
       SELECT 1
         FROM LIEFERPOS lp
         JOIN LIEFERSCHEIN ls ON ls.LFS_ID = lp.LFS_ID
        WHERE lp.SB_NR = s.SB_ID
          AND ls.LFS_DATUM >= TO_DATE(:fixedFrom, 'YYYY-MM-DD')
          AND ls.LFS_DATUM <= TO_DATE(:fixedTo, 'YYYY-MM-DD'))
   )
 GROUP BY a.ART_NUMMER
HAVING SUM(GREATEST(
         s.BP_MENGE * v.VPK_GRMENGE
         - COALESCE((SELECT SUM(p.LFP_MENGEGE) FROM LIEFERPOS p JOIN LIEFERSCHEIN l ON l.LFS_ID = p.LFS_ID WHERE p.SB_NR = s.SB_ID AND NVL(p.LFP_STATUS, 0) <> 64 AND NOT (l.LFS_STATUS = 32 AND NVL(l.LFS_RTS, 0) = 1) AND p.LFP_MENGEGE > 0), 0)
         - COALESCE((SELECT SUM(p.LFP_MENGEGE) FROM RECHPOS p JOIN RECHNUNG l ON l.RNG_ID = p.RNG_ID WHERE p.SB_NR = s.SB_ID AND NVL(p.LFP_STATUS, 0) <> 64 AND NVL(p.LFP_MENGEGE, 0) <> 0), 0),
       0)) > 0
    OR SUM(GREATEST(
         s.BP_MENGE * s.BP_EKP
         - COALESCE((SELECT SUM(p.LFP_EKP) FROM LIEFERPOS p JOIN LIEFERSCHEIN l ON l.LFS_ID = p.LFS_ID WHERE p.SB_NR = s.SB_ID AND NVL(p.LFP_STATUS, 0) <> 64 AND NOT (l.LFS_STATUS = 32 AND NVL(l.LFS_RTS, 0) = 1) AND p.LFP_MENGEGE > 0), 0)
         - COALESCE((SELECT SUM(p.LFP_EKP) FROM RECHPOS p JOIN RECHNUNG l ON l.RNG_ID = p.RNG_ID WHERE p.SB_NR = s.SB_ID AND NVL(p.LFP_STATUS, 0) <> 64 AND NVL(p.LFP_MENGEGE, 0) <> 0), 0),
       0)) > 0`,
      { fixedFrom, fixedTo })

    const out = new Map()
    for (const r of rows) {
      const article = String(r.ARTICLE_NO ?? '').trim()
      if (!article) continue
      out.set(article, {
        qty: Math.max(0, Number(r.OPEN_QTY) || 0),
        value: Math.max(0, Number(r.OPEN_VALUE) || 0),
      })
    }
    return out.size ? out : null
  }, { seconds: 5 * 3600 })
}

// ─── 2. Warehouse SOH (closing stock) ───────────────────────────────────────

/**
 * Warehouse closing stock per article on a given date.
 *
 * Returns Map of article number → units (base units, summed across warehouse
 * locations). Also returns the as-of date (the actual date in the data).
 *
 * Replaces sohTrend.js's Power BI read of cc_daily_inventory[Closing Stock Qty]
 * for warehouse locations.
 */
export async function warehouseSohFromMc(asOfDate = null) {
  if (!oracleAvailable()) return null

  const dateStr = asOfDate || todayKuwait()
  return cached(`mc:wh-soh:${dateStr}`, async () => {
    const fullQuery = async () => {
      const rows = await mcSelectSafe(
        `SELECT a.ART_NUMMER AS ARTICLE_NO,
                SUM(d.DAY_SOHEND) AS SOH
           FROM DAILYTOTALS d
           JOIN ARTIKEL a ON a.ART_ID = d.ART_ID
           JOIN KOSTST k ON k.KST_ID = d.KST_ID
          WHERE k.KST_INDEX LIKE :prefix
            AND d.DAY_DATE = TO_DATE(:as_of, 'YYYY-MM-DD')
            AND a.ART_NOTINV = 0
          GROUP BY a.ART_NUMMER`,
        { prefix: 'AAAPAB%', as_of: dateStr }
      )
      const out = new Map()
      for (const r of rows) {
        const article = String(r.ARTICLE_NO ?? '').trim()
        if (!article) continue
        out.set(article, Number(r.SOH) || 0)
      }
      return { soh: out, asOf: dateStr }
    }

    // Nightly disk cache: the full query runs only during 03:00–05:00 Kuwait
    // time and its result serves every daytime request until the next night.
    // If the disk is empty outside the window the query runs anyway — a page
    // with no data is worse than a slow query — but logs a warning.
    return throughDisk(
      'oracle-nightly',
      `wh-soh\0${dateStr}`,
      NIGHTLY_TTL_MS,
      async () => {
        if (!isNightWindow()) console.warn(`  [mc/warehouse] warehouseSohFromMc: no nightly cache for ${dateStr} — running full query during the day`)
        return fullQuery()
      }
    )
  }, { seconds: ttlForWindow(dateStr, { live: MC_LIVE_TTL }) })
}

/**
 * Warehouse SOH at multiple dates (for the SOH trend chart).
 *
 * Returns Map of date → Map of article → SOH.
 */
export async function warehouseSohAtDates(dates) {
  if (!oracleAvailable() || !dates.length) return new Map()

  const key = `mc:wh-soh-multi:${dates.sort().join(',')}`
  return cached(key, async () => {
    const dateList = dates.map((d) => `TO_DATE('${d}', 'YYYY-MM-DD')`).join(',')
    const rows = await mcSelectSafe(`
      SELECT a.ART_NUMMER AS ARTICLE_NO,
             TO_CHAR(d.DAY_DATE, 'YYYY-MM-DD') AS DAY_,
             SUM(d.DAY_SOHEND) AS SOH
        FROM DAILYTOTALS d
        JOIN ARTIKEL a ON a.ART_ID = d.ART_ID
        JOIN KOSTST k ON k.KST_ID = d.KST_ID
       WHERE k.KST_INDEX LIKE '${WH_PREFIX}'
         AND d.DAY_DATE IN (${dateList})
         AND a.ART_NOTINV = 0
       GROUP BY a.ART_NUMMER, d.DAY_DATE`)

    const out = new Map()
    for (const r of rows) {
      const article = String(r.ARTICLE_NO ?? '').trim()
      const date = String(r.DAY_ ?? '').trim()
      if (!article || !date) continue
      if (!out.has(date)) out.set(date, new Map())
      out.get(date).set(article, Number(r.SOH) || 0)
    }
    return out
  }, { seconds: 5 * 3600 })
}

// ─── 3. Store SOH and store inbound ─────────────────────────────────────────

/**
 * Store closing stock per article on a given date, summed across all store
 * locations that belong to the given brand buckets.
 *
 * Returns { soh: Map<article, qty>, known: Set<article> }.
 *
 * IMPORTANT: Queries one location at a time to use the (KST_ID, ART_ID,
 * DAY_DATE) index. A broad date scan reads the entire 138M-row table.
 */
export async function storeSohFromMc(date, brandLocationIds) {
  if (!oracleAvailable()) return null

  const ids = brandLocationIds ?? await storeLocationIds()
  if (!ids.length) return { soh: new Map(), known: new Set() }

  const key = `mc:store-soh:${date}:${ids.length}`
  return cached(key, async () => {
    const soh = new Map()
    const known = new Set()

    for (const batch of chunks(ids, 50)) {
      const idList = batch.join(',')
      const rows = await mcSelectSafe(
        `SELECT a.ART_NUMMER AS ARTICLE_NO, SUM(d.DAY_SOHEND) AS SOH
           FROM DAILYTOTALS d
           JOIN ARTIKEL a ON a.ART_ID = d.ART_ID
          WHERE d.KST_ID IN (${idList})
            AND d.DAY_DATE = TO_DATE(:as_of, 'YYYY-MM-DD')
          GROUP BY a.ART_NUMMER`,
        { as_of: date }
      )
      for (const r of rows) {
        const article = String(r.ARTICLE_NO ?? '').trim()
        if (!article) continue
        known.add(article)
        soh.set(article, (soh.get(article) ?? 0) + (Number(r.SOH) || 0))
      }
    }

    return { soh, known }
  }, { seconds: ttlForWindow(date, { live: MC_LIVE_TTL }) })
}

/**
 * Store inbound (purchase + transfer in) over a date range.
 *
 * Returns Map of article → combined inbound qty.
 */
export async function storeInboundFromMc(fromDate, toDate, brandLocationIds) {
  if (!oracleAvailable()) return null

  const ids = brandLocationIds ?? await storeLocationIds()
  if (!ids.length) return new Map()

  const key = `mc:store-inbound:${fromDate}:${toDate}:${ids.length}`
  return cached(key, async () => {
    const fullQuery = async () => {
      const out = new Map()
      for (const batch of chunks(ids, 50)) {
        const idList = batch.join(',')
        const rows = await mcSelectSafe(
          `SELECT a.ART_NUMMER AS ARTICLE_NO,
                  SUM(d.DAY_QTYPURCH + d.DAY_QTYTRSFIN) AS COMBINED
             FROM DAILYTOTALS d
             JOIN ARTIKEL a ON a.ART_ID = d.ART_ID
            WHERE d.KST_ID IN (${idList})
              AND d.DAY_DATE >= TO_DATE(:from_day, 'YYYY-MM-DD')
              AND d.DAY_DATE <= TO_DATE(:to_day, 'YYYY-MM-DD')
            GROUP BY a.ART_NUMMER`,
          { from_day: fromDate, to_day: toDate }
        )
        for (const r of rows) {
          const article = String(r.ARTICLE_NO ?? '').trim()
          if (!article) continue
          out.set(article, (out.get(article) ?? 0) + (Number(r.COMBINED) || 0))
        }
      }
      return out
    }

    return throughDisk(
      'oracle-nightly',
      `store-inbound\0${fromDate}\0${toDate}\0${ids.length}`,
      NIGHTLY_TTL_MS,
      async () => {
        if (!isNightWindow()) console.warn(`  [mc/warehouse] storeInboundFromMc: no nightly cache for ${fromDate}..${toDate} — running full query during the day`)
        return fullQuery()
      }
    )
  }, { seconds: ttlForWindow(toDate, { live: MC_LIVE_TTL }) })
}

// ─── 4. Warehouse outbound ──────────────────────────────────────────────────

/**
 * What the Central Warehouse shipped to the shops, per article × destination
 * × day.
 *
 * Replaces the Power BI read of fact_outbound_line via outboundFromWarehouse.
 * Combines open transfers (LAGERBEW/LAGBEWPOS) and booked transfers (HIS_*).
 * Filtered to warehouse senders, fulfilled statuses, and no self-transfers.
 *
 * Returns rows shaped like `outboundFromWarehouse` output:
 *   { bucket, destination, article, date, qty }
 * where `bucket` is the brand code from the MC tree, or OTHER_BUCKET.
 */
export async function outboundFromMc(fromDate, toDate, { sitePrefix, brands, otherBucket = 'OTHER' } = {}) {
  if (!oracleAvailable()) return null

  const prefix = sitePrefix || 'AAAPAB%'
  /*
   * Moves between the warehouse's own stores are not outbound - 16 Dec 2026, on request.
   *
   * A destination whose cost centre sits under the same prefix as the sender is
   * another store of the same warehouse. MC's brand map labelled one of them,
   * "Warehouse  Non Moving items" (AAAPABAH), as CKU/CPU, so parking dead stock
   * there read as kitchen consumption: 98,000 Sticker Shakir Sauce moved in on
   * 4 Nov 2026 became a WH Forecast of 99,803 for an article nobody uses. Power
   * BI already maps these stores to Central Warehouse, which the fallback skips.
   * `v2` in the key so no answer cached before this rule is reused.
   */
  const key = `mc:outbound:v2:${prefix}:${fromDate}:${toDate}`
  return cached(key, async () => {
    const [rows, bmap] = await Promise.all([
      mcSelect(
        `SELECT q.ART_NO, TO_CHAR(q.D, 'YYYY-MM-DD') AS D,
                q.FROM_CC, q.TO_CC, SUM(q.QTY_BU) AS QTY_BU, MIN(q.PRIO) AS PRIO
           FROM (
             SELECT a.ART_NUMMER AS ART_NO, TRUNC(l.LBW_DATUM) AS D,
                    k.KST_NAME AS FROM_CC, k1.KST_NAME AS TO_CC,
                    z.LBP_MENGEGE AS QTY_BU,
                    CASE l.LBW_STATUS WHEN 40 THEN 1 WHEN 36 THEN 3 WHEN 24 THEN 4 WHEN 20 THEN 5 WHEN 23 THEN 5 ELSE 99 END AS PRIO
               FROM LAGBEWPOS z
               JOIN LAGERBEW l    ON z.LBW_ID = l.LBW_ID
               JOIN ARTIKEL a     ON a.ART_ID = z.ART_NR
               JOIN KOSTST k      ON k.KST_ID = l.KST_ID
               JOIN KOSTST k1     ON k1.KST_ID = l.KST_ID1
              WHERE z.LA_TYP = 0
                AND l.LBW_STATUS NOT IN (10, 51, 12)
                AND l.LBW_DATUM >= TO_DATE(:from_day, 'YYYY-MM-DD')
                AND l.LBW_DATUM < TO_DATE(:to_day, 'YYYY-MM-DD') + 1
                AND k.KST_INDEX LIKE :prefix
                AND k1.KST_INDEX NOT LIKE :prefix
                AND l.KST_ID <> l.KST_ID1
             UNION ALL
             SELECT a.ART_NUMMER AS ART_NO, TRUNC(l.LBW_DATUM) AS D,
                    k.KST_NAME AS FROM_CC, k1.KST_NAME AS TO_CC,
                    z.LBP_MENGEGE AS QTY_BU,
                    CASE l.LBW_STATUS WHEN 51 THEN 2 ELSE 99 END AS PRIO
               FROM HIS_LAGBEWPOS z
               JOIN HIS_LAGERBEW l ON z.LBW_ID = l.LBW_ID
               JOIN ARTIKEL a      ON a.ART_ID = z.ART_NR
               JOIN KOSTST k       ON k.KST_ID = l.KST_ID
               JOIN KOSTST k1      ON k1.KST_ID = l.KST_ID1
              WHERE z.LA_TYP = 0
                AND l.LBW_STATUS = 51
                AND l.LBW_DATUM >= TO_DATE(:from_day, 'YYYY-MM-DD')
                AND l.LBW_DATUM < TO_DATE(:to_day, 'YYYY-MM-DD') + 1
                AND k.KST_INDEX LIKE :prefix
                AND k1.KST_INDEX NOT LIKE :prefix
                AND l.KST_ID <> l.KST_ID1
           ) q
          WHERE q.PRIO IN (1, 2, 3)
          GROUP BY q.ART_NO, q.D, q.FROM_CC, q.TO_CC`,
        { from_day: fromDate, to_day: toDate, prefix }
      ),
      brandMap(),
    ])

    const brandSet = brands ? new Set(brands) : null
    const out = []
    for (const r of rows) {
      const destination = String(r.TO_CC ?? '').trim()
      const article = String(r.ART_NO ?? '').trim()
      const qty = Number(r.QTY_BU) || 0
      if (!destination || !article || !Number.isFinite(qty)) continue

      const mapped = bmap.get(destination) ?? destination
      if (mapped === 'Central Warehouse') continue

      const bucket = brandSet?.has(mapped) ? mapped : otherBucket
      out.push({ bucket, destination: mapped, article, date: String(r.D ?? '').trim(), qty })
    }
    return out
  }, { seconds: ttlForWindow(toDate, { live: MC_LIVE_TTL }) })
}

// ─── 5. Production / site outbound ──────────────────────────────────────────

/**
 * What the production sites issued, per article × brand × month.
 *
 * Replaces siteOutbound.js's Power BI read of fact_outbound_line filtered to
 * production cost centres. Uses the same LAGERBEW/HIS_LAGERBEW union as
 * warehouse outbound but with production site prefixes.
 *
 * Returns rows shaped like `siteOutboundByMonth` output:
 *   { brand, month, article, qty }
 */
export async function siteOutboundFromMc(months) {
  if (!oracleAvailable() || !months?.length) return null

  const key = `mc:site-outbound:${months.sort().join(',')}`
  return cached(key, async () => {
    const bmap = await brandMap()
    const out = []

    for (const month of months) {
      const [y, m] = String(month).split('-').map(Number)
      if (!y || !m) continue
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
      const fromDate = `${month}-01`
      const toDate = `${month}-${String(lastDay).padStart(2, '0')}`

      const rows = await mcSelectSafe(
        `SELECT q.ART_NO, q.TO_CC, SUM(q.QTY_BU) AS QTY_BU
           FROM (
             SELECT a.ART_NUMMER AS ART_NO, k1.KST_NAME AS TO_CC,
                    z.LBP_MENGEGE AS QTY_BU,
                    CASE l.LBW_STATUS WHEN 40 THEN 1 WHEN 36 THEN 3 ELSE 99 END AS PRIO
               FROM LAGBEWPOS z
               JOIN LAGERBEW l  ON z.LBW_ID = l.LBW_ID
               JOIN ARTIKEL a   ON a.ART_ID = z.ART_NR
               JOIN KOSTST k    ON k.KST_ID = l.KST_ID
               JOIN KOSTST k1   ON k1.KST_ID = l.KST_ID1
              WHERE z.LA_TYP = 0
                AND l.LBW_STATUS NOT IN (10, 51, 12)
                AND l.LBW_DATUM >= TO_DATE(:from_day, 'YYYY-MM-DD')
                AND l.LBW_DATUM < TO_DATE(:to_day, 'YYYY-MM-DD') + 1
                AND (k.KST_INDEX LIKE 'AAAB%' OR k.KST_INDEX LIKE 'AAATAA%'
                  OR k.KST_INDEX LIKE 'AAATAB%' OR k.KST_INDEX LIKE 'AAATAC%')
                AND l.KST_ID <> l.KST_ID1
             UNION ALL
             SELECT a.ART_NUMMER AS ART_NO, k1.KST_NAME AS TO_CC,
                    z.LBP_MENGEGE AS QTY_BU,
                    CASE l.LBW_STATUS WHEN 51 THEN 2 ELSE 99 END AS PRIO
               FROM HIS_LAGBEWPOS z
               JOIN HIS_LAGERBEW l ON z.LBW_ID = l.LBW_ID
               JOIN ARTIKEL a      ON a.ART_ID = z.ART_NR
               JOIN KOSTST k       ON k.KST_ID = l.KST_ID
               JOIN KOSTST k1      ON k1.KST_ID = l.KST_ID1
              WHERE z.LA_TYP = 0
                AND l.LBW_STATUS = 51
                AND l.LBW_DATUM >= TO_DATE(:from_day, 'YYYY-MM-DD')
                AND l.LBW_DATUM < TO_DATE(:to_day, 'YYYY-MM-DD') + 1
                AND (k.KST_INDEX LIKE 'AAAB%' OR k.KST_INDEX LIKE 'AAATAA%'
                  OR k.KST_INDEX LIKE 'AAATAB%' OR k.KST_INDEX LIKE 'AAATAC%')
                AND l.KST_ID <> l.KST_ID1
           ) q
          WHERE q.PRIO IN (1, 2, 3)
          GROUP BY q.ART_NO, q.TO_CC`,
        { from_day: fromDate, to_day: toDate }
      )

      for (const r of rows) {
        const article = String(r.ART_NO ?? '').trim()
        const destination = String(r.TO_CC ?? '').trim()
        if (!article || !destination) continue
        const brand = bmap.get(destination) ?? destination
        out.push({ brand, month, article, qty: Number(r.QTY_BU) || 0 })
      }
    }

    return out
  }, { seconds: 5 * 3600 })
}

// ─── 6. Warehouse SOH per location (for Replenishment Planning) ─────────────

/**
 * Per-article warehouse SOH with the as-of date and per-article reading date.
 *
 * Returns rows with { articleNo, soh, asOf, readOn } where readOn differs
 * from asOf only for articles that have run out (the feed stopped reporting
 * them, so their last reading is earlier).
 */
export async function warehouseSohDetailed(asOfDate = null) {
  if (!oracleAvailable()) return null

  const dateStr = asOfDate || todayKuwait()
  return cached(`mc:wh-soh-detail:${dateStr}`, async () => {
    const fullQuery = async () => {
      const rows = await mcSelectSafe(
        `SELECT a.ART_NUMMER AS ARTICLE_NO,
                d.DAY_SOHEND AS SOH,
                TO_CHAR(d.DAY_DATE, 'YYYY-MM-DD') AS READ_ON,
                k.KST_NAME AS COST_CENTER
           FROM DAILYTOTALS d
           JOIN ARTIKEL a ON a.ART_ID = d.ART_ID
           JOIN KOSTST k ON k.KST_ID = d.KST_ID
          WHERE k.KST_INDEX LIKE :prefix
            AND d.DAY_DATE = TO_DATE(:as_of, 'YYYY-MM-DD')
            AND a.ART_NOTINV = 0`,
        { prefix: 'AAAPAB%', as_of: dateStr }
      )
      const out = new Map()
      for (const r of rows) {
        const article = String(r.ARTICLE_NO ?? '').trim()
        if (!article) continue
        const held = out.get(article) ?? { soh: 0, readOn: dateStr }
        held.soh += Number(r.SOH) || 0
        out.set(article, held)
      }
      return { byArticle: out, asOf: dateStr }
    }

    return throughDisk(
      'oracle-nightly',
      `wh-soh-detail\0${dateStr}`,
      NIGHTLY_TTL_MS,
      async () => {
        if (!isNightWindow()) console.warn(`  [mc/warehouse] warehouseSohDetailed: no nightly cache for ${dateStr} — running full query during the day`)
        return fullQuery()
      }
    )
  }, { seconds: ttlForWindow(dateStr, { live: MC_LIVE_TTL }) })
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function todayKuwait() {
  return new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
}

// ─── Nightly gate (IT request, 15 Dec 2026) ────────────────────────────────
//
// Full DAILYTOTALS reads may only run between 03:00 and 05:00 Kuwait time.
// Oracle's maintenance ends at 02:00 and the backup finishes by 03:00, so
// that two-hour window is the quietest part of the day. During the other 22
// hours the app serves from its disk cache, which the nightly pass fills.
//
// If the disk cache is empty (first run, or after a purge) the query runs
// anyway — a page with no data is worse than a slow query — but logs a
// warning so IT can see it happened.

const NIGHTLY_TTL_MS = 23 * 3_600_000

function kuwaitHour() {
  return new Date(Date.now() + 3 * 3_600_000).getUTCHours()
}

function isNightWindow() {
  const h = kuwaitHour()
  return h >= 3 && h < 5
}

function yesterdayKuwait() {
  return new Date(Date.now() + 3 * 3_600_000 - 86_400_000).toISOString().slice(0, 10)
}

/**
 * Pre-warm the two heavy MC queries during the nightly window, so daytime
 * requests find them on disk and never touch DAILYTOTALS. Called from
 * warm.js's cycle; a no-op outside 03:00–05:00 Kuwait time.
 */
export async function warmMcNightly() {
  if (!isNightWindow() || !oracleAvailable()) return 0
  let warmed = 0
  const today = todayKuwait()
  const yesterday = yesterdayKuwait()
  try {
    await warehouseSohFromMc(today)
    warmed++
  } catch (err) {
    console.warn(`  [mc/warm] warehouseSohFromMc(${today}): ${String(err?.message).slice(0, 100)}`)
  }
  try {
    await warehouseSohFromMc(yesterday)
    warmed++
  } catch (err) {
    console.warn(`  [mc/warm] warehouseSohFromMc(${yesterday}): ${String(err?.message).slice(0, 100)}`)
  }
  // Store inbound is called with the page's date window; warm the default
  // window (last 30 days ending yesterday) which is what most page views ask.
  try {
    const end = yesterday
    const from = new Date(Date.parse(`${end}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10)
    await storeInboundFromMc(from, end)
    warmed++
  } catch (err) {
    console.warn(`  [mc/warm] storeInboundFromMc: ${String(err?.message).slice(0, 100)}`)
  }
  if (warmed) console.log(`  [mc/warm] nightly: ${warmed} MC queries pre-warmed`)
  return warmed
}
