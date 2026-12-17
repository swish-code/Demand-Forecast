import { pg as defaultPg } from '../db/accounts.js'

/**
 * Monthly Procurement Forecast Freeze.
 *
 * Captures the v2 Final Forecast for a Procurement month into a persistent
 * snapshot. Once frozen, the official order quantity stays fixed even as the
 * live forecast continues to move with cache refreshes and upstream data
 * changes. Only an explicit revision — with a reason — can change it.
 */

let pg = defaultPg

/** Swap the database connection (for isolated testing only). */
export function useDb(db) { pg = db || defaultPg }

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

  const existing = await pg.get(
    'SELECT id FROM forecast_freeze WHERE month = ? LIMIT 1',
    month
  )
  if (existing) return { alreadyFrozen: true, month }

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

  const freeze = await pg.get(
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
  const previousQty = latestRevision ? latestRevision.new_qty : freeze.forecast_qty

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19)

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

  return { revised: true, month, articleNumber, previousQty, newQty, revisedAt: now }
}

/**
 * Load the frozen snapshot for a month: each article's official order quantity,
 * its freeze metadata, and any revisions.
 *
 * Returns `null` if the month is not frozen.
 */
export async function loadFreeze(month) {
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
