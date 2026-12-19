/**
 * Snowflake schema and helpers for the Demand Forecast module.
 *
 * Uses the shared connection pool from `costing/snowflake.js` — no second
 * pool, no second set of credentials. The module-specific env vars below
 * override the database and schema so the forecast tables can live in their
 * own namespace while sharing the same Snowflake account.
 *
 * Env vars (all optional — defaults follow the platform convention):
 *   FORECAST_SNOWFLAKE_DATABASE   default: SNOWFLAKE_DATABASE (shared)
 *   FORECAST_SNOWFLAKE_SCHEMA     default: DEMAND_FORECAST in production,
 *                                          DEMAND_FORECAST_DEV on dev
 *   FORECAST_SNOWFLAKE_WAREHOUSE  default: SNOWFLAKE_WAREHOUSE (shared)
 */
import {
  query as sfQuery,
  transaction as sfTransaction,
  snowflakeConfigured,
} from '../../costing/snowflake.js'

const env = (k) => String(process.env[k] ?? '').trim()

function isProduction() {
  if (env('NODE_ENV') === 'production') return true
  if (env('SERVE_STATIC') === '1') return true
  const url = env('APP_URL') || env('MS_REDIRECT_URI')
  if (url && /^https:/i.test(url)) return true
  if (/^A:\\/i.test(process.cwd())) return true
  return false
}

function forecastDatabase() {
  return env('FORECAST_SNOWFLAKE_DATABASE') || env('SNOWFLAKE_DATABASE')
}

function forecastSchema() {
  return env('FORECAST_SNOWFLAKE_SCHEMA') ||
    (isProduction() ? 'DEMAND_FORECAST' : 'DEMAND_FORECAST_DEV')
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/

export function forecastTable(name) {
  const db = forecastDatabase()
  const schema = forecastSchema()
  if (!IDENT.test(name)) throw new Error(`Bad table name: ${name}`)
  if (!IDENT.test(db)) throw new Error(`Bad database name: ${db}`)
  if (!IDENT.test(schema)) throw new Error(`Bad schema name: ${schema}`)
  return `${db}.${schema}.${name}`
}

export { snowflakeConfigured, isProduction, forecastDatabase, forecastSchema }

const FREEZE = () => forecastTable('FORECAST_FREEZE')
const REVISION = () => forecastTable('FORECAST_FREEZE_REVISION')

let schemaReady = null

export function ensureForecastSchema() {
  if (!snowflakeConfigured()) return Promise.resolve(false)
  if (schemaReady) return schemaReady
  schemaReady = (async () => {
    const db = forecastDatabase()
    const schema = forecastSchema()
    await sfQuery(`CREATE SCHEMA IF NOT EXISTS ${db}.${schema}`)
    await sfQuery(`CREATE TABLE IF NOT EXISTS ${FREEZE()} (
      ID NUMBER(38,0) AUTOINCREMENT START 1 INCREMENT 1 PRIMARY KEY,
      MONTH VARCHAR(7) NOT NULL,
      ARTICLE_NUMBER VARCHAR(64) NOT NULL,
      ARTICLE_NAME VARCHAR(500),
      UNIT VARCHAR(20),
      FORECAST_QTY NUMBER(12,2),
      BASIS VARCHAR(100),
      INCOMPLETE BOOLEAN DEFAULT FALSE,
      BRANDS_JSON VARCHAR,
      FROZEN_AT VARCHAR(19),
      FROZEN_BY VARCHAR(100)
    )`)
    await sfQuery(`CREATE TABLE IF NOT EXISTS ${REVISION()} (
      ID NUMBER(38,0) AUTOINCREMENT START 1 INCREMENT 1 PRIMARY KEY,
      FREEZE_ID NUMBER(38,0) NOT NULL,
      PREVIOUS_QTY NUMBER(12,2),
      NEW_QTY NUMBER(12,2),
      REASON VARCHAR,
      REVISED_AT VARCHAR(19),
      REVISED_BY VARCHAR(100)
    )`)
    return true
  })()
  return schemaReady
}

// ─── Write helpers ──────────────────────────────────────────────────────────

export async function sfInsertFreeze(month, articles, { frozenBy = 'system', frozenAt } = {}) {
  await ensureForecastSchema()
  const now = frozenAt || new Date().toISOString().replace('T', ' ').slice(0, 19)

  return sfTransaction(async (run) => {
    const ids = []
    for (const a of articles) {
      const { rows } = await run(
        `INSERT INTO ${FREEZE()}
           (MONTH, ARTICLE_NUMBER, ARTICLE_NAME, UNIT, FORECAST_QTY, BASIS, INCOMPLETE, BRANDS_JSON, FROZEN_AT, FROZEN_BY)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [month, a.article_number, a.article || a.article_name || '', a.unit, a.forecast_qty,
         a.basis, a.incomplete ?? false, JSON.stringify(a.brands), now, frozenBy]
      )
      ids.push(rows)
    }
    return { inserted: articles.length, frozenAt: now }
  })
}

export async function sfInsertRevision(freezeId, previousQty, newQty, reason, revisedBy, revisedAt) {
  await ensureForecastSchema()
  const now = revisedAt || new Date().toISOString().replace('T', ' ').slice(0, 19)

  const existing = await sfQuery(
    `SELECT ID FROM ${FREEZE()} WHERE ID = ?`, [freezeId]
  )
  if (!existing.length) throw new Error(`FREEZE_ID ${freezeId} does not exist in Snowflake`)

  await sfQuery(
    `INSERT INTO ${REVISION()}
       (FREEZE_ID, PREVIOUS_QTY, NEW_QTY, REASON, REVISED_AT, REVISED_BY)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [freezeId, previousQty, newQty, reason, now, revisedBy]
  )
  return { inserted: 1, revisedAt: now }
}

// ─── Read helpers ───────────────────────────────────────────────────────────

export async function sfLoadFreeze(month) {
  await ensureForecastSchema()

  const rows = await sfQuery(
    `SELECT ID, ARTICLE_NUMBER, ARTICLE_NAME, UNIT,
            FORECAST_QTY, BASIS, INCOMPLETE, BRANDS_JSON,
            FROZEN_AT, FROZEN_BY
     FROM ${FREEZE()}
     WHERE MONTH = ?
     ORDER BY ARTICLE_NUMBER`,
    [month]
  )
  if (!rows.length) return null

  const freezeIds = rows.map((r) => r.ID)
  const placeholders = freezeIds.map(() => '?').join(',')
  const revisions = await sfQuery(
    `SELECT FREEZE_ID, PREVIOUS_QTY, NEW_QTY, REASON, REVISED_AT, REVISED_BY
     FROM ${REVISION()}
     WHERE FREEZE_ID IN (${placeholders})
     ORDER BY ID`,
    freezeIds
  )

  const revMap = new Map()
  for (const rev of revisions) {
    let list = revMap.get(rev.FREEZE_ID)
    if (!list) revMap.set(rev.FREEZE_ID, (list = []))
    list.push(rev)
  }

  const articles = rows.map((r) => {
    const revs = revMap.get(r.ID) ?? []
    const latestRev = revs.length ? revs[revs.length - 1] : null
    return {
      article_number: r.ARTICLE_NUMBER,
      article_name: r.ARTICLE_NAME,
      unit: r.UNIT,
      original_forecast_qty: r.FORECAST_QTY,
      order_qty: latestRev ? latestRev.NEW_QTY : r.FORECAST_QTY,
      basis: r.BASIS,
      incomplete: r.INCOMPLETE,
      brands: r.BRANDS_JSON ? JSON.parse(r.BRANDS_JSON) : null,
      frozen_at: r.FROZEN_AT,
      frozen_by: r.FROZEN_BY,
      order_status: revs.length ? 'revised' : 'frozen',
      revisions: revs.map((v) => ({
        previous_qty: v.PREVIOUS_QTY,
        new_qty: v.NEW_QTY,
        reason: v.REASON,
        revised_at: v.REVISED_AT,
        revised_by: v.REVISED_BY,
      })),
    }
  })

  return {
    month,
    frozen_at: rows[0].FROZEN_AT,
    frozen_by: rows[0].FROZEN_BY,
    article_count: articles.length,
    articles,
  }
}

export async function sfIsFrozen(month) {
  await ensureForecastSchema()
  const rows = await sfQuery(
    `SELECT FROZEN_AT FROM ${FREEZE()} WHERE MONTH = ? LIMIT 1`,
    [month]
  )
  return rows.length ? { frozen: true, frozenAt: rows[0].FROZEN_AT } : { frozen: false }
}

export async function sfListFrozenMonths() {
  await ensureForecastSchema()
  return sfQuery(
    `SELECT MONTH, FROZEN_AT, FROZEN_BY, COUNT(*) AS ARTICLE_COUNT
     FROM ${FREEZE()}
     GROUP BY MONTH, FROZEN_AT, FROZEN_BY
     ORDER BY MONTH DESC`
  )
}

// ─── Bulk insert for migration script ───────────────────────────────────────

export async function sfBulkInsertFreezes(freezeRows) {
  await ensureForecastSchema()
  return sfTransaction(async (run) => {
    let count = 0
    for (const r of freezeRows) {
      await run(
        `INSERT INTO ${FREEZE()}
           (ID, MONTH, ARTICLE_NUMBER, ARTICLE_NAME, UNIT, FORECAST_QTY, BASIS, INCOMPLETE, BRANDS_JSON, FROZEN_AT, FROZEN_BY)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM ${FREEZE()} WHERE MONTH = ? AND ARTICLE_NUMBER = ?)`,
        [r.id, r.month, r.article_number, r.article_name, r.unit, r.forecast_qty,
         r.basis, r.incomplete, r.brands_json, r.frozen_at, r.frozen_by,
         r.month, r.article_number]
      )
      count++
    }
    return count
  })
}

export async function sfBulkInsertRevisions(revisionRows) {
  await ensureForecastSchema()
  return sfTransaction(async (run) => {
    let count = 0
    for (const r of revisionRows) {
      await run(
        `INSERT INTO ${REVISION()}
           (ID, FREEZE_ID, PREVIOUS_QTY, NEW_QTY, REASON, REVISED_AT, REVISED_BY)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM ${REVISION()} WHERE ID = ?)`,
        [r.id, r.freeze_id, r.previous_qty, r.new_qty, r.reason, r.revised_at, r.revised_by, r.id]
      )
      count++
    }
    return count
  })
}
