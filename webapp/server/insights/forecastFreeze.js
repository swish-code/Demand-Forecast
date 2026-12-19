import { pg as defaultPg } from '../db/accounts.js'
import { pgliteSkipped } from '../db/driver.js'
import {
  snowflakeConfigured,
  sfInsertFreeze,
  sfInsertRevision,
  sfLoadFreeze,
  sfIsFrozen,
  sfListFrozenMonths,
} from '../forecast/db/snowflake.js'

/**
 * Monthly Procurement Forecast Freeze.
 *
 * Captures the v2 Final Forecast for a Procurement month into a persistent
 * snapshot. Once frozen, the official order quantity stays fixed even as the
 * live forecast continues to move with cache refreshes and upstream data
 * changes. Only an explicit revision — with a reason — can change it.
 *
 * DUAL-WRITE / READ-SOURCE (Phase 1 migration, 18 Dec 2026)
 *
 * Two feature flags control the migration from PGlite to Snowflake:
 *
 *   FORECAST_PGLITE_WRITES   "on" (default) or "off"
 *     Controls whether PGlite receives writes. Set to "off" after the
 *     dual-write period is verified clean.
 *
 *   FORECAST_READ_SOURCE     "pglite" (default) or "snowflake"
 *     Controls where reads come from. Switch to "snowflake" only after
 *     data is verified in Snowflake.
 *
 * During dual-write, PGlite is the source of truth. A Snowflake write
 * failure is logged but does not fail the request.
 */

let pg = defaultPg

/** Swap the database connection (for isolated testing only). */
export function useDb(db) { pg = db || defaultPg }

const pgliteWritesOn = () => String(process.env.FORECAST_PGLITE_WRITES || 'on').toLowerCase() !== 'off'
const readFromSnowflake = () => String(process.env.FORECAST_READ_SOURCE || 'pglite').toLowerCase() === 'snowflake'
const sfAvailable = () => snowflakeConfigured()

function sfWriteBehind(label, fn) {
  if (!sfAvailable()) return
  fn().catch((err) => {
    console.error(`[forecast] Snowflake ${label} write failed: ${err.message}`)
  })
}

/**
 * Freeze the live v2 forecast for a Procurement month.
 *
 * `articles` is the array returned by `articlesFromRows` in
 * finalForecastStamp.js — the same shape the v2 endpoint serves.
 *
 * Idempotent: if the month is already frozen, returns `{ alreadyFrozen: true }`
 * without overwriting. A deliberate re-freeze must revise individual articles
 * or the administrator must unfreeze first.
 */
export async function freezeMonth(month, articles, { frozenBy = 'system' } = {}) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new Error(`Invalid month: ${month}`)
  }

  if (pgliteSkipped()) {
    if (sfAvailable()) {
      const sf = await sfIsFrozen(month)
      if (sf && sf.frozen) return { alreadyFrozen: true, month }
    }
  } else {
    const existing = await pg.get(
      'SELECT id FROM forecast_freeze WHERE month = ? LIMIT 1',
      month
    )
    if (existing) return { alreadyFrozen: true, month }
  }

  const incomplete = articles.filter((a) => a.incomplete)
  if (incomplete.length) {
    const sample = incomplete.slice(0, 5).map((a) => a.article_number)
    throw new Error(
      `Cannot freeze ${month}: ${incomplete.length} article(s) have incomplete forecasts ` +
        `(e.g. ${sample.join(', ')}). Resolve data gaps before freezing.`
    )
  }

  if (!articles.length) {
    throw new Error(`Cannot freeze ${month}: no forecast data available`)
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

  if (pgliteWritesOn()) {
    await pg.tx(async () => {
      for (const a of articles) {
        await pg.run(
          `INSERT INTO forecast_freeze
             (month, article_number, article_name, unit, forecast_qty, basis, incomplete, brands_json, frozen_at, frozen_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          month,
          a.article_number,
          a.article,
          a.unit,
          a.forecast_qty,
          a.basis,
          a.incomplete,
          JSON.stringify(a.brands),
          now,
          frozenBy
        )
      }
    })
  }

  sfWriteBehind('freezeMonth', () => sfInsertFreeze(month, articles, { frozenBy, frozenAt: now }))

  return { frozen: true, month, articles: articles.length, frozenAt: now }
}

/**
 * Revise a single article's frozen quantity.
 *
 * The original and every previous revision are preserved. The effective order
 * quantity becomes `newQty`.
 */
export async function reviseArticle(month, articleNumber, newQty, reason, revisedBy) {
  if (!reason || !reason.trim()) throw new Error('A reason is required for every revision')
  if (!revisedBy) throw new Error('revisedBy is required')
  if (typeof newQty !== 'number' || !Number.isFinite(newQty)) {
    throw new Error('newQty must be a finite number')
  }

  let freeze, previousQty
  if (pgliteSkipped()) {
    if (!sfAvailable()) throw new Error('Revisions require Snowflake when PGlite is off')
    const snapshot = await sfLoadFreeze(month)
    if (!snapshot) throw new Error(`No frozen forecast for ${articleNumber} in ${month}`)
    const art = snapshot.articles.find(a => a.article_number === articleNumber)
    if (!art) throw new Error(`No frozen forecast for ${articleNumber} in ${month}`)
    freeze = { id: art.id ?? `${month}/${articleNumber}`, forecast_qty: art.original_forecast_qty }
    previousQty = art.order_qty
  } else {
    freeze = await pg.get(
      'SELECT id, forecast_qty FROM forecast_freeze WHERE month = ? AND article_number = ?',
      month,
      articleNumber
    )
    if (!freeze) throw new Error(`No frozen forecast for ${articleNumber} in ${month}`)

    const latestRevision = await pg.get(
      `SELECT new_qty FROM forecast_freeze_revision
       WHERE freeze_id = ? ORDER BY id DESC LIMIT 1`,
      freeze.id
    )
    previousQty = latestRevision ? latestRevision.new_qty : freeze.forecast_qty
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

  if (pgliteWritesOn()) {
    await pg.run(
      `INSERT INTO forecast_freeze_revision
         (freeze_id, previous_qty, new_qty, reason, revised_at, revised_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      freeze.id,
      previousQty,
      newQty,
      reason.trim(),
      now,
      revisedBy
    )
  }

  sfWriteBehind('reviseArticle', () =>
    sfInsertRevision(freeze.id, previousQty, newQty, reason.trim(), revisedBy, now)
  )

  return { revised: true, month, articleNumber, previousQty, newQty, revisedAt: now }
}

/**
 * Load the frozen snapshot for a month: each article's official order quantity,
 * its freeze metadata, and any revisions.
 *
 * Returns `null` if the month is not frozen.
 */
export async function loadFreeze(month) {
  if (readFromSnowflake() && sfAvailable()) {
    try {
      return await sfLoadFreeze(month)
    } catch (err) {
      console.error(`[forecast] Snowflake loadFreeze failed, falling back to PGlite: ${err.message}`)
    }
  }
  return loadFreezeFromPglite(month)
}

async function loadFreezeFromPglite(month) {
  let rows
  try {
    rows = await pg.all(
      `SELECT f.id, f.article_number, f.article_name, f.unit,
              f.forecast_qty, f.basis, f.incomplete, f.brands_json,
              f.frozen_at, f.frozen_by
       FROM forecast_freeze f
       WHERE f.month = ?
       ORDER BY f.article_number`,
      month
    )
  } catch {
    return null
  }
  if (!rows.length) return null

  const freezeIds = rows.map((r) => r.id)
  const placeholders = freezeIds.map(() => '?').join(',')
  const revisions = await pg.all(
    `SELECT freeze_id, previous_qty, new_qty, reason, revised_at, revised_by
     FROM forecast_freeze_revision
     WHERE freeze_id IN (${placeholders})
     ORDER BY id`,
    ...freezeIds
  )

  const revMap = new Map()
  for (const rev of revisions) {
    let list = revMap.get(rev.freeze_id)
    if (!list) revMap.set(rev.freeze_id, (list = []))
    list.push(rev)
  }

  const articles = rows.map((r) => {
    const revs = revMap.get(r.id) ?? []
    const latestRev = revs.length ? revs[revs.length - 1] : null
    return {
      article_number: r.article_number,
      article_name: r.article_name,
      unit: r.unit,
      original_forecast_qty: r.forecast_qty,
      order_qty: latestRev ? latestRev.new_qty : r.forecast_qty,
      basis: r.basis,
      incomplete: r.incomplete,
      brands: r.brands_json ? JSON.parse(r.brands_json) : null,
      frozen_at: r.frozen_at,
      frozen_by: r.frozen_by,
      order_status: revs.length ? 'revised' : 'frozen',
      revisions: revs.map((v) => ({
        previous_qty: v.previous_qty,
        new_qty: v.new_qty,
        reason: v.reason,
        revised_at: v.revised_at,
        revised_by: v.revised_by,
      })),
    }
  })

  return {
    month,
    frozen_at: rows[0].frozen_at,
    frozen_by: rows[0].frozen_by,
    article_count: articles.length,
    articles,
  }
}

/**
 * Quick check: is a given month frozen?
 */
export async function isFrozen(month) {
  if (readFromSnowflake() && sfAvailable()) {
    try {
      return await sfIsFrozen(month)
    } catch (err) {
      console.error(`[forecast] Snowflake isFrozen failed, falling back to PGlite: ${err.message}`)
    }
  }
  try {
    const row = await pg.get(
      'SELECT frozen_at FROM forecast_freeze WHERE month = ? LIMIT 1',
      month
    )
    return row ? { frozen: true, frozenAt: row.frozen_at } : { frozen: false }
  } catch {
    return { frozen: false }
  }
}

/**
 * List all frozen months, most recent first.
 */
export async function listFrozenMonths() {
  if (readFromSnowflake() && sfAvailable()) {
    try {
      const rows = await sfListFrozenMonths()
      return rows.map((r) => ({
        month: r.MONTH,
        frozen_at: r.FROZEN_AT,
        frozen_by: r.FROZEN_BY,
        article_count: Number(r.ARTICLE_COUNT),
      }))
    } catch (err) {
      console.error(`[forecast] Snowflake listFrozenMonths failed, falling back to PGlite: ${err.message}`)
    }
  }
  try {
    return await pg.all(
      `SELECT month, frozen_at, frozen_by, COUNT(*)::int AS article_count
       FROM forecast_freeze
       GROUP BY month, frozen_at, frozen_by
       ORDER BY month DESC`
    )
  } catch {
    return []
  }
}
