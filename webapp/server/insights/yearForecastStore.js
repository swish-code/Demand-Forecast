/**
 * Where the next-year product forecast LIVES - Snowflake, from 2 Dec 2026.
 *
 * WHY IT MOVED
 *
 * `insights/yearForecast.js` works out the 2027 forecast from Power BI and used
 * to store it in this server's own Postgres. That made the forecast a PER-SERVER
 * BUILD JOB rather than data: every machine had to re-read seven datasets a
 * brand and fill its own tables, and `yearForecastCovers` answered "no" on any
 * machine where that had not happened - which is why demand.swishhh.net showed
 * January 2027 as 0 while the same code, on the same commit, showed the right
 * figures on a developer's laptop. Nothing was wrong with the arithmetic; the
 * numbers simply were not there.
 *
 * So the rates and branch-day orders now go to Snowflake, beside the warehouse,
 * and every server READS them. One build fills every machine at once, a deploy
 * cannot discard them, and a machine that has never run the build still answers
 * 2027 correctly the moment it boots.
 *
 * WHICH CONNECTION. `costing/snowflake.js` - the one place in this app that may
 * write to Snowflake. `snowflake/read.js` is deliberately locked to two Foodics
 * schemas and refuses anything that is not a single SELECT, so it cannot be
 * used for this.
 *
 * THIS FILE TOUCHES THREE TABLES AND NO OTHERS: YEAR_FORECAST_RATE,
 * YEAR_FORECAST_ORDERS and YEAR_FORECAST_META, all in the configured
 * SNOWFLAKE_DATABASE.SNOWFLAKE_SCHEMA. Every statement below names one of them
 * through `table()`, which builds the qualified name itself, and every value a
 * caller supplies is bound rather than spliced.
 *
 * WHAT IS STORED - rates and orders, not quantities. A year of
 * item x branch x day for nine brands is tens of millions of rows; the rate
 * depends only on item, branch and WEEKDAY, so ~10k rates and ~12k branch-days
 * a brand reconstruct it exactly. The quantity is computed on read, by the same
 * ROUND(rate x orders, 0) the model uses.
 *
 * THE WEEKDAY IS STORED, NOT DERIVED. `YEAR_FORECAST_ORDERS.DOW` is written by
 * the same `weekday()` helper that keys the rates, so the join is a plain
 * equality. Deriving it at read time would make the answer depend on two
 * engines agreeing about what day 2027-03-29 is, and the Postgres original did
 * exactly that (`EXTRACT(ISODOW ...)`) for no gain.
 *
 * ---------------------------------------------------------------------------
 * A BUILD IS PUBLISHED, NOT WRITTEN IN PLACE - 2 Dec 2026, after it bit us.
 *
 * The first version replaced a brand inside one transaction: DELETE both
 * tables, then insert nine thousand rows in chunks, then COMMIT. That holds a
 * write lock on the table for the WHOLE of the insert - over a minute - and if
 * the process dies in the middle, Snowflake keeps the transaction open until it
 * reaps the session. Seen the same day: three forecast transactions left
 * holding locks on YEAR_FORECAST_RATE, each one blocking the next build of the
 * same brand, so a brand that took 30 seconds to compute took half an hour to
 * store and TBL did not land at all until the locks aged out.
 *
 * There is now NO TRANSACTION ANYWHERE IN THE BUILD. Instead every row carries
 * a BUILD_ID, and a brand's live build is named by one column in
 * YEAR_FORECAST_META:
 *
 *   1  STAGE     insert the new rows under a fresh BUILD_ID. Plain appends:
 *                they lock nothing a reader can feel, and the rows are invisible
 *                because no reader is looking for that BUILD_ID yet.
 *   2  VALIDATE  count what actually landed and refuse to publish unless it
 *                matches what was sent, row for row.
 *   3  PUBLISH   ONE single-row UPDATE moves META.BUILD_ID to the new build.
 *                That statement is the whole commit: before it every reader
 *                sees the old forecast, after it every reader sees the new one,
 *                and no reader can ever see half of either.
 *   4  RETIRE    delete the superseded rows, after publishing and outside any
 *                transaction. If this fails it leaves rows nobody reads.
 *
 * What that buys: a build that is interrupted at any point leaves the PREVIOUS
 * forecast published and readable, holds no lock, and blocks nothing. Its
 * half-written rows are orphans under an unreferenced BUILD_ID, cleaned up by
 * the next successful build of that brand.
 */
import fs from 'node:fs'
import path from 'node:path'
import { query, table, snowflakeConfigured, snowflakeMissing } from '../costing/snowflake.js'

const isProd = () => /^https:\/\/.*\.swishhh\.net/i.test(process.env.APP_ORIGIN ?? '')
  || /^[A-Z]:\\Demand/i.test(process.cwd())
const outputSuffix = () => isProd() ? '' : '_DEV'

const RATE = () => table('YEAR_FORECAST_RATE')
const ORDERS = () => table('YEAR_FORECAST_ORDERS')
const META = () => table('YEAR_FORECAST_META')
const PRODUCT_QTY = () => table('YEAR_FORECAST_PRODUCT_QTY' + outputSuffix())
const INGREDIENT_QTY = () => table('YEAR_FORECAST_INGREDIENT_QTY' + outputSuffix())
const OUTPUT_META = () => table('YEAR_FORECAST_OUTPUT_META' + outputSuffix())

/** The tables this module may touch. Nothing else is ever named. */
export const APPROVED_TABLES = [
  'YEAR_FORECAST_RATE', 'YEAR_FORECAST_ORDERS', 'YEAR_FORECAST_META',
  'YEAR_FORECAST_PRODUCT_QTY', 'YEAR_FORECAST_INGREDIENT_QTY',
  'YEAR_FORECAST_OUTPUT_META',
]

export const RATE_COLS = ['BRAND', 'LOCATION', 'PLU', 'PRODUCT', 'DOW', 'RATE', 'SOURCE']
export const ORDER_COLS = ['BRAND', 'LOCATION', 'DT', 'DOW', 'TOTAL_SALES', 'AOV', 'ORDERS']

/** What the rows written before BUILD_ID existed are called. */
export const LEGACY_BUILD = 'legacy'

export const yearStoreConfigured = snowflakeConfigured
export const yearStoreMissing = snowflakeMissing

/* ------------------------------------------------------------------ schema */

/*
 * `DT`, not `DATE`. Snowflake accepts `DATE` as a column name and then needs it
 * quoted or qualified in half the places it appears; a column whose name is
 * also a type is a trap nobody needs to step in twice.
 *
 * VARCHAR(10) dates, as in the Postgres original, because every comparison in
 * this app is a string comparison on 'YYYY-MM-DD' and an ISO date sorts and
 * ranges identically as text. Nothing here does date arithmetic in SQL - the
 * one thing that needed the calendar, the weekday, is a stored column.
 */
const DDL = [
  `CREATE TABLE IF NOT EXISTS ${RATE()} (
     BRAND VARCHAR(16) NOT NULL,
     LOCATION VARCHAR(128) NOT NULL,
     PLU VARCHAR(64) NOT NULL,
     PRODUCT VARCHAR(512) DEFAULT '',
     DOW NUMBER(1,0) NOT NULL,
     RATE FLOAT DEFAULT 0,
     SOURCE VARCHAR(16) DEFAULT 'model',
     BUILD_ID VARCHAR(64)
   )`,
  `CREATE TABLE IF NOT EXISTS ${ORDERS()} (
     BRAND VARCHAR(16) NOT NULL,
     LOCATION VARCHAR(128) NOT NULL,
     DT VARCHAR(10) NOT NULL,
     DOW NUMBER(1,0) NOT NULL,
     TOTAL_SALES FLOAT,
     AOV FLOAT,
     ORDERS FLOAT,
     BUILD_ID VARCHAR(64)
   )`,
  `CREATE TABLE IF NOT EXISTS ${META()} (
     BRAND VARCHAR(16) NOT NULL,
     BUILT_AT VARCHAR(32),
     MODEL_TODAY VARCHAR(10),
     ORDERS_FROM VARCHAR(10),
     ORDERS_TO VARCHAR(10),
     MODEL_RATES NUMBER(18,0) DEFAULT 0,
     ADDED_RATES NUMBER(18,0) DEFAULT 0,
     ORDER_ROWS NUMBER(18,0) DEFAULT 0,
     NOTE VARCHAR(512) DEFAULT '',
     LOCKED_AT VARCHAR(32),
     LOCKED_BY VARCHAR(128),
     BUILD_ID VARCHAR(64)
   )`,
  `CREATE TABLE IF NOT EXISTS ${PRODUCT_QTY()} (
     BRAND VARCHAR(16) NOT NULL,
     LOCATION VARCHAR(128) NOT NULL,
     PLU VARCHAR(64) NOT NULL,
     PRODUCT VARCHAR(512) DEFAULT '',
     DT VARCHAR(10) NOT NULL,
     QTY NUMBER(38,10) NOT NULL,
     SOURCE_BUILD_ID VARCHAR(64) NOT NULL,
     BUILD_ID VARCHAR(64) NOT NULL,
     BUILT_AT VARCHAR(32)
   )`,
  `CREATE TABLE IF NOT EXISTS ${INGREDIENT_QTY()} (
     BRAND VARCHAR(16) NOT NULL,
     LOCATION VARCHAR(128) NOT NULL,
     PLU VARCHAR(64) NOT NULL,
     DT VARCHAR(10) NOT NULL,
     RECIPE_GROUP VARCHAR(512) DEFAULT '',
     ITEM VARCHAR(512) DEFAULT '',
     ARTICLE VARCHAR(128) DEFAULT '',
     BU VARCHAR(64) DEFAULT '',
     NODE_TYPE VARCHAR(64) DEFAULT '',
     RECIPE_RATE NUMBER(38,10) DEFAULT 0,
     QTY NUMBER(38,10) NOT NULL,
     SOURCE_BUILD_ID VARCHAR(64) NOT NULL,
     BUILD_ID VARCHAR(64) NOT NULL,
     BUILT_AT VARCHAR(32)
   )`,
  `CREATE TABLE IF NOT EXISTS ${OUTPUT_META()} (
     BRAND VARCHAR(16) NOT NULL,
     SOURCE_BUILD_ID VARCHAR(64) NOT NULL,
     PRODUCT_BUILD_ID VARCHAR(64) NOT NULL,
     INGREDIENT_BUILD_ID VARCHAR(64),
     BUILT_AT VARCHAR(32),
     PRODUCT_ROWS NUMBER(18,0) DEFAULT 0,
     INGREDIENT_ROWS NUMBER(18,0) DEFAULT 0
   )`,
]

/*
 * For tables created before BUILD_ID existed. ADD COLUMN is metadata only in
 * Snowflake - it rewrites nothing and cannot lose a row - and the backfill
 * names the rows already there so the first read after an upgrade finds them
 * rather than finding a brand whose live build is NULL.
 */
const UPGRADE = [
  `ALTER TABLE ${RATE()} ADD COLUMN IF NOT EXISTS BUILD_ID VARCHAR(64)`,
  `ALTER TABLE ${ORDERS()} ADD COLUMN IF NOT EXISTS BUILD_ID VARCHAR(64)`,
  `ALTER TABLE ${META()} ADD COLUMN IF NOT EXISTS BUILD_ID VARCHAR(64)`,
  `UPDATE ${RATE()} SET BUILD_ID = '${LEGACY_BUILD}' WHERE BUILD_ID IS NULL`,
  `UPDATE ${ORDERS()} SET BUILD_ID = '${LEGACY_BUILD}' WHERE BUILD_ID IS NULL`,
  `UPDATE ${META()} SET BUILD_ID = '${LEGACY_BUILD}' WHERE BUILD_ID IS NULL`,
]

let ready = null
export function ensureYearTables() {
  ready ??= (async () => {
    for (const sql of DDL) await query(sql)
    for (const sql of UPGRADE) await query(sql)
  })().catch((err) => {
    // Not cached as a rejection: a Snowflake blip at boot must not make every
    // later call fail for the life of the process.
    ready = null
    throw err
  })
  return ready
}

/** Only for tests: forget that the tables were checked. */
export function resetYearTables() {
  ready = null
  coverage = null
  coverageAt = 0
  outputCov = null
  outputCovAt = 0
}

/* ------------------------------------------------------------------- write */

/*
 * 700 rows a statement.
 *
 * Snowflake caps the bind variables in one statement, and a row here is eight
 * of them, so the chunk is sized by binds (700 x 8 = 5,600) rather than by rows
 * - which keeps the margin if a column is ever added. A brand is ~9,000 rows,
 * so a build is around a dozen statements rather than nine thousand.
 */
const CHUNK = 700

async function insertMany(into, cols, rows) {
  if (!rows.length) return 0
  const marks = `(${cols.map(() => '?').join(', ')})`
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK)
    await query(`INSERT INTO ${into} (${cols.join(', ')}) VALUES ${part.map(() => marks).join(', ')}`, part.flat())
  }
  return rows.length
}

/** A build's name: readable, sortable, and unique even within the same second. */
export function newBuildId(brandCode, now = new Date(), rand = Math.random) {
  const stamp = now.toISOString().replace(/[-:T.]/g, '').slice(0, 14)
  return `${String(brandCode).toUpperCase()}-${stamp}-${rand().toString(36).slice(2, 8)}`
}

/** Throw away one staged build. Narrow by brand AND build - never broader. */
async function discardBuild(code, buildId) {
  await query(`DELETE FROM ${RATE()} WHERE BRAND = ? AND BUILD_ID = ?`, [code, buildId])
  await query(`DELETE FROM ${ORDERS()} WHERE BRAND = ? AND BUILD_ID = ?`, [code, buildId])
}

/** Remove the builds this brand no longer publishes. Only ever this brand's. */
async function retireOtherBuilds(code, keep) {
  await query(`DELETE FROM ${RATE()} WHERE BRAND = ? AND BUILD_ID <> ?`, [code, keep])
  await query(`DELETE FROM ${ORDERS()} WHERE BRAND = ? AND BUILD_ID <> ?`, [code, keep])
}

/**
 * Stage, validate, publish, retire. No transaction at any point.
 *
 * `meta` is what the published row should say once this build is live. If
 * anything before the publish fails, the previously published build stays
 * exactly where it was and only the new rows are thrown away.
 */
export async function replaceYearForecast({ brand, rateRows, orderRows, meta }) {
  await ensureYearTables()
  const code = String(brand).toUpperCase()
  const buildId = newBuildId(code)

  if (!rateRows.length || !orderRows.length) {
    throw new Error(`${code}: refusing to publish an empty build (${rateRows.length} rates, ${orderRows.length} orders)`)
  }

  const rate = rateRows.map((r) => [...r, buildId])
  const ord = orderRows.map((r) => [...r, buildId])

  try {
    /* 1. STAGE - appends under a build nobody is reading yet. */
    await insertMany(RATE(), [...RATE_COLS, 'BUILD_ID'], rate)
    await insertMany(ORDERS(), [...ORDER_COLS, 'BUILD_ID'], ord)

    /* 2. VALIDATE - publish only what actually arrived, row for row. */
    const [a] = await query(`SELECT COUNT(*) AS N FROM ${RATE()} WHERE BRAND = ? AND BUILD_ID = ?`, [code, buildId])
    const [b] = await query(`SELECT COUNT(*) AS N FROM ${ORDERS()} WHERE BRAND = ? AND BUILD_ID = ?`, [code, buildId])
    if (Number(a.N) !== rate.length || Number(b.N) !== ord.length) {
      throw new Error(
        `${code}: staged build is short - sent ${rate.length}/${ord.length} rows, found ${a.N}/${b.N}; not publishing`
      )
    }

    /* 3. PUBLISH - one row, one statement. This is the commit. */
    await publishBuild(code, buildId, meta)
  } catch (err) {
    // Leave the published build alone; take back only what this attempt wrote.
    await discardBuild(code, buildId).catch(() => {})
    throw err
  }

  /* 4. RETIRE - after publishing, so a failure here costs only disk. */
  await retireOtherBuilds(code, buildId).catch(() => {})
  coverage = null
  return { brand: code, buildId, rateRows: rate.length, orderRows: ord.length }
}

/** Move this brand's live build. One statement, and it also frees the claim. */
async function publishBuild(code, buildId, meta) {
  const values = [
    buildId,
    new Date().toISOString(),
    meta.modelToday,
    meta.ordersFrom,
    meta.ordersTo,
    Number(meta.modelRates) || 0,
    Number(meta.addedRates) || 0,
    Number(meta.orderRows) || 0,
    String(meta.note ?? '').slice(0, 512),
  ]
  const rows = await query(
    `UPDATE ${META()} SET BUILD_ID = ?, BUILT_AT = ?, MODEL_TODAY = ?, ORDERS_FROM = ?, ORDERS_TO = ?,
            MODEL_RATES = ?, ADDED_RATES = ?, ORDER_ROWS = ?, NOTE = ?, LOCKED_AT = NULL, LOCKED_BY = NULL
      WHERE BRAND = ?`,
    [...values, code]
  )
  if (updatedCount(rows) > 0) return
  // No row for this brand yet - the very first build.
  await query(
    `INSERT INTO ${META()} (BUILD_ID, BUILT_AT, MODEL_TODAY, ORDERS_FROM, ORDERS_TO,
       MODEL_RATES, ADDED_RATES, ORDER_ROWS, NOTE, LOCKED_AT, LOCKED_BY, BRAND)
     VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?)`,
    [...values, code]
  )
}

/* -------------------------------------------------------------------- lock */

/*
 * ONE SERVER BUILDS, NOT ALL OF THEM.
 *
 * The whole point of moving the store to Snowflake is that the build happens
 * once. But every server still runs the same boot task, so without a claim they
 * would all find the same stale row at the same moment and all start reading
 * Power BI - nine brands' worth of datasets, several times over, against a
 * capacity this app already competes for.
 *
 * The claim is a single-row UPDATE under autocommit, so it holds no lock of its
 * own, and it expires - a server that dies mid-build delays the next attempt by
 * `LOCK_MINUTES` and nothing more. It guards Power BI effort, not correctness:
 * two builds racing would each publish a complete, valid forecast.
 */
const LOCK_MINUTES = 45

const olderThan = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()

/**
 * Try to become the server that builds `brand`. True if the claim is ours.
 *
 * The UPDATE is the claim: Snowflake applies it to one row atomically, and the
 * affected-row count says whether we won. A brand with no meta row yet is
 * claimed by inserting one, which collides harmlessly - both servers then build
 * once, which is the old behaviour and no worse.
 */
export async function claimYearBuild(brandCode, by = 'server') {
  await ensureYearTables()
  const code = String(brandCode).toUpperCase()
  const now = new Date().toISOString()
  const stale = olderThan(LOCK_MINUTES)
  const rows = await query(
    `UPDATE ${META()} SET LOCKED_AT = ?, LOCKED_BY = ?
      WHERE BRAND = ? AND (LOCKED_AT IS NULL OR LOCKED_AT < ?)`,
    [now, String(by).slice(0, 128), code, stale]
  )
  if (updatedCount(rows) > 0) return true
  // No row to claim at all means this brand has never been built.
  const [existing] = await query(`SELECT BRAND FROM ${META()} WHERE BRAND = ?`, [code])
  if (existing) return false
  await query(
    `INSERT INTO ${META()} (BRAND, BUILT_AT, LOCKED_AT, LOCKED_BY, NOTE) VALUES (?, NULL, ?, ?, 'first build')`,
    [code, now, String(by).slice(0, 128)]
  )
  coverage = null
  return true
}

/** Give the claim back without having published a forecast. */
export async function releaseYearBuild(brandCode) {
  await ensureYearTables()
  await query(`UPDATE ${META()} SET LOCKED_AT = NULL, LOCKED_BY = NULL WHERE BRAND = ?`, [
    String(brandCode).toUpperCase(),
  ])
}

/**
 * Drop claims this machine left behind when it last stopped.
 *
 * Seen on 2 Dec 2026, within minutes of the claim going in: a dev server under
 * `node --watch` claimed YP, was restarted by a file save a second later, and
 * its claim sat there owned by a process that no longer existed. The expiry
 * would have cleared it in `LOCK_MINUTES`, which is right for a machine that
 * has genuinely vanished and needlessly slow for one that is back and asking
 * again. A deploy restart is the same shape.
 *
 * Matched on the HOST and not on the pid, so it can only ever release a claim
 * this machine itself made. Where each process gets a fresh hostname - a pod
 * per deploy, say - nothing matches and the expiry does the work as before.
 */
export async function releaseOwnStaleLocks(host, pid) {
  await ensureYearTables()
  const rows = await query(
    `UPDATE ${META()} SET LOCKED_AT = NULL, LOCKED_BY = NULL
      WHERE LOCKED_BY LIKE ? AND LOCKED_BY <> ?`,
    [`${String(host)}:%`, `${String(host)}:${pid}`]
  )
  const n = updatedCount(rows)
  if (n) coverage = null
  return n
}

/**
 * How many rows a DML statement touched.
 *
 * Snowflake returns that as a row of counters rather than through the driver's
 * update counter, and the column is named for the statement ("number of rows
 * updated"), so it is read by shape rather than by name.
 */
export function updatedCount(rows) {
  const first = rows?.[0]
  if (!first) return 0
  for (const [k, v] of Object.entries(first)) {
    if (/^number of rows /i.test(k)) return Number(v) || 0
  }
  return 0
}

/* -------------------------------------------------------------------- read */

/*
 * Coverage is read once every few minutes, not once per process.
 *
 * It is now SHARED STATE: another server may finish the build a minute from
 * now, and a process-lifetime cache would keep answering "not built" until
 * somebody restarted it - the same class of fault as the one this file exists
 * to remove, just moved up a layer. It also carries the live BUILD_ID, so a
 * reader that has started a query goes on reading one consistent build even if
 * another server publishes a new one underneath it.
 */
const COVERAGE_MS = 5 * 60_000
let coverage = null
let coverageAt = 0

async function coverageMap() {
  if (coverage && Date.now() - coverageAt < COVERAGE_MS) return coverage
  await ensureYearTables()
  const rows = await query(`SELECT BRAND, ORDERS_FROM, ORDERS_TO, BUILT_AT, BUILD_ID FROM ${META()}`)
  coverage = new Map(
    rows.map((r) => [
      String(r.BRAND),
      {
        brand: String(r.BRAND),
        ordersFrom: r.ORDERS_FROM,
        ordersTo: r.ORDERS_TO,
        builtAt: r.BUILT_AT,
        buildId: r.BUILD_ID,
      },
    ])
  )
  coverageAt = Date.now()
  return coverage
}

export async function yearCoverage(brandCode) {
  return (await coverageMap()).get(String(brandCode).toUpperCase())
}

/** Every brand's meta row, for the admin page and for checks. */
export async function yearMetaAll() {
  await ensureYearTables()
  const rows = await query(`SELECT * FROM ${META()} ORDER BY BRAND`)
  return rows.map((r) => ({
    brand: r.BRAND,
    built_at: r.BUILT_AT,
    model_today: r.MODEL_TODAY,
    orders_from: r.ORDERS_FROM,
    orders_to: r.ORDERS_TO,
    model_rates: Number(r.MODEL_RATES) || 0,
    added_rates: Number(r.ADDED_RATES) || 0,
    order_rows: Number(r.ORDER_ROWS) || 0,
    note: r.NOTE ?? '',
    locked_at: r.LOCKED_AT ?? null,
    locked_by: r.LOCKED_BY ?? null,
    build_id: r.BUILD_ID ?? null,
  }))
}

const list = (vals) => [...new Set((vals ?? []).map((v) => String(v)))].filter(Boolean)

/**
 * The SQL for one unit query, kept separate so a test can read it without
 * Snowflake. Returns `{ sql, binds }`.
 *
 * `withProduct` groups by the product name as well as the PLU - the Products
 * page needs the name, the article explosion does not and would otherwise
 * split one PLU's units across its aliases before the recipe join.
 *
 * FILTERS. Brand, build and date range always; branch (`locations`) and product
 * PLU (`articles`) when the reader has chosen them - the same two columns the
 * model's own query narrows by, and the only two this table has. The
 * recipe-side slicers (item, recipe group, node type) and the product-name
 * slicer are applied by the caller, because they belong to the recipe master
 * and to the name, neither of which is stored here.
 */
export function unitQuerySql(brandCode, f = {}, { grain = {}, withProduct = true, buildId = null, rounded = true } = {}) {
  const where = ['o.BRAND = ?', 'o.BUILD_ID = ?', 'o.DT >= ?', 'o.DT <= ?', 'o.ORDERS IS NOT NULL']
  const binds = [
    String(brandCode).toUpperCase(),
    String(buildId ?? LEGACY_BUILD),
    String(f.dateFrom ?? '').slice(0, 10),
    String(f.dateTo ?? '').slice(0, 10),
  ]
  const locations = list(f.locations)
  if (locations.length) {
    where.push(`o.LOCATION IN (${locations.map(() => '?').join(', ')})`)
    binds.push(...locations)
  }
  const plus = list(f.articles)
  if (plus.length) {
    where.push(`r.PLU IN (${plus.map(() => '?').join(', ')})`)
    binds.push(...plus)
  }
  const by = [
    'r.PLU',
    ...(withProduct ? ['r.PRODUCT'] : []),
    ...(grain.location ? ['o.LOCATION'] : []),
    ...(grain.date ? ['o.DT'] : []),
  ]
  /*
   * CAST before ROUND. RATE and ORDERS are FLOAT, and rounding a binary float
   * at the .5 boundary is a coin toss decided by the last bit; the Postgres
   * original cast to NUMERIC for the same reason, and DAX's own ROUND is exact
   * decimal. Without this the odd article differs by one unit from the model.
   *
   * BUILD_ID is on BOTH sides of the join as well as in the WHERE, so a rate
   * from a half-retired older build can never meet an order from the live one.
   */
  /*
   * `rounded: false` - 2 Dec 2026, on request: Product Mix (the component
   * rows) takes the forecast WITHOUT the model's per-cell rounding, as the
   * 2026 component query now does (FORECAST_UNROUNDED, powerbi/dax.js). The
   * Products table keeps the rounded figure the model itself shows.
   */
  const qtyExpr = rounded ? 'SUM(ROUND(CAST(r.RATE * o.ORDERS AS NUMBER(38,10)), 0))' : 'SUM(CAST(r.RATE * o.ORDERS AS NUMBER(38,10)))'
  const sql = `SELECT ${by.join(', ')}, ${qtyExpr} AS QTY
  FROM ${ORDERS()} o
  JOIN ${RATE()} r
    ON r.BRAND = o.BRAND AND r.LOCATION = o.LOCATION AND r.DOW = o.DOW AND r.BUILD_ID = o.BUILD_ID
 WHERE ${where.join(' AND ')}
 GROUP BY ${by.join(', ')}`
  return { sql, binds }
}

/**
 * Forecast units for a window: `{ plu, product, location, date, qty }` rows,
 * one per PLU (and branch, and day) the grain asks for.
 *
 * The build is resolved here rather than by the caller, so every reader of a
 * brand sees the same published build.
 */
export async function yearUnitRows(brandCode, f, opts = {}) {
  await ensureYearTables()
  const buildId = opts.buildId ?? (await yearCoverage(brandCode))?.buildId ?? LEGACY_BUILD
  const { sql, binds } = unitQuerySql(brandCode, f, { ...opts, buildId })
  const rows = await query(sql, binds)
  return rows.map((r) => ({
    plu: String(r.PLU),
    product: r.PRODUCT === undefined || r.PRODUCT === null ? '' : String(r.PRODUCT),
    location: r.LOCATION === undefined ? undefined : String(r.LOCATION),
    date: r.DT === undefined ? undefined : String(r.DT),
    qty: Number(r.QTY) || 0,
  }))
}

/* ------------------------------------------------- output tables: write */

const PRODUCT_QTY_COLS = ['BRAND', 'LOCATION', 'PLU', 'PRODUCT', 'DT', 'QTY', 'SOURCE_BUILD_ID', 'BUILD_ID', 'BUILT_AT']
const INGREDIENT_QTY_COLS = [
  'BRAND', 'LOCATION', 'PLU', 'DT', 'RECIPE_GROUP', 'ITEM', 'ARTICLE', 'BU', 'NODE_TYPE',
  'RECIPE_RATE', 'QTY', 'SOURCE_BUILD_ID', 'BUILD_ID', 'BUILT_AT',
]

export async function stageProductQty({ brand, rows, sourceBuildId, buildId, builtAt }) {
  await ensureYearTables()
  const data = rows.map((r) => [brand, r.location, r.plu, r.product ?? '', r.date, r.qty, sourceBuildId, buildId, builtAt])
  await insertMany(PRODUCT_QTY(), PRODUCT_QTY_COLS, data)
  return data.length
}

export async function stageIngredientQty({ brand, rows, sourceBuildId, buildId, builtAt }) {
  await ensureYearTables()
  const data = rows.map((r) => [
    brand, r.location ?? '', r.plu ?? '', r.date ?? '',
    r.recipe ?? '', r.item ?? '', r.article ?? '', r.unit ?? '', r.nodeType ?? '',
    r.rate ?? 0, r.qty, sourceBuildId, buildId, builtAt,
  ])
  await insertMany(INGREDIENT_QTY(), INGREDIENT_QTY_COLS, data)
  return data.length
}

export async function validateProductQtyBuild(brand, buildId, expected) {
  const [row] = await query(`SELECT COUNT(*) AS N FROM ${PRODUCT_QTY()} WHERE BRAND = ? AND BUILD_ID = ?`, [brand, buildId])
  return Number(row.N) === expected
}

export async function validateIngredientQtyBuild(brand, buildId, expected) {
  const [row] = await query(`SELECT COUNT(*) AS N FROM ${INGREDIENT_QTY()} WHERE BRAND = ? AND BUILD_ID = ?`, [brand, buildId])
  return Number(row.N) === expected
}

/**
 * Publish an output build — the atomic gate for output tables.
 *
 * One MERGE per brand in OUTPUT_META: before it, readers see the previous
 * published build; after it, readers see the new one. Staged rows that were
 * never published (failed or interrupted builds) are invisible because no
 * reader looks for their BUILD_ID.
 *
 * MERGE prevents duplicate rows on concurrent first-time builds.
 * The BUILT_AT guard refuses to overwrite a newer published build with an
 * older one — a delayed build from a stale source cannot replace a fresher
 * result. BUILT_AT is an ISO-8601 timestamp (lexicographic order = time order).
 *
 * Previous successful builds are RETAINED in PRODUCT_QTY / INGREDIENT_QTY.
 * They remain queryable by BUILD_ID for historical inspection; only the
 * OUTPUT_META row changes to point readers at the latest.
 */
export async function publishOutputBuild(brand, { sourceBuildId, productBuildId, ingredientBuildId, builtAt, productRows, ingredientRows }) {
  await ensureYearTables()
  const iBuild = ingredientBuildId ?? null
  const pCount = productRows ?? 0
  const iCount = ingredientRows ?? 0
  await query(
    `MERGE INTO ${OUTPUT_META()} t
     USING (SELECT ? AS BRAND) s ON t.BRAND = s.BRAND
     WHEN MATCHED AND (t.BUILT_AT IS NULL OR t.BUILT_AT <= ?) THEN UPDATE SET
       SOURCE_BUILD_ID = ?, PRODUCT_BUILD_ID = ?, INGREDIENT_BUILD_ID = ?,
       BUILT_AT = ?, PRODUCT_ROWS = ?, INGREDIENT_ROWS = ?
     WHEN NOT MATCHED THEN INSERT
       (BRAND, SOURCE_BUILD_ID, PRODUCT_BUILD_ID, INGREDIENT_BUILD_ID, BUILT_AT, PRODUCT_ROWS, INGREDIENT_ROWS)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      brand,
      builtAt,
      sourceBuildId, productBuildId, iBuild, builtAt, pCount, iCount,
      brand, sourceBuildId, productBuildId, iBuild, builtAt, pCount, iCount,
    ]
  )
  outputCov = null
}

let outputCov = null
let outputCovAt = 0
const OUTPUT_COV_MS = 5 * 60_000

async function outputCoverageMap() {
  if (outputCov && Date.now() - outputCovAt < OUTPUT_COV_MS) return outputCov
  await ensureYearTables()
  const rows = await query(`SELECT BRAND, SOURCE_BUILD_ID, PRODUCT_BUILD_ID, INGREDIENT_BUILD_ID, BUILT_AT, PRODUCT_ROWS, INGREDIENT_ROWS FROM ${OUTPUT_META()}`)
  outputCov = new Map(rows.map((r) => [
    String(r.BRAND),
    {
      brand: String(r.BRAND),
      sourceBuildId: r.SOURCE_BUILD_ID,
      productBuildId: r.PRODUCT_BUILD_ID,
      ingredientBuildId: r.INGREDIENT_BUILD_ID,
      builtAt: r.BUILT_AT,
      productRows: Number(r.PRODUCT_ROWS) || 0,
      ingredientRows: Number(r.INGREDIENT_ROWS) || 0,
    },
  ]))
  outputCovAt = Date.now()
  return outputCov
}

export async function outputCoverage(brandCode) {
  return (await outputCoverageMap()).get(String(brandCode).toUpperCase())
}

export async function outputCoverageAll() {
  const m = await outputCoverageMap()
  return [...m.values()]
}

export async function discardProductQtyBuild(brand, buildId) {
  await query(`DELETE FROM ${PRODUCT_QTY()} WHERE BRAND = ? AND BUILD_ID = ?`, [brand, buildId])
}

export async function discardIngredientQtyBuild(brand, buildId) {
  await query(`DELETE FROM ${INGREDIENT_QTY()} WHERE BRAND = ? AND BUILD_ID = ?`, [brand, buildId])
}

/* ------------------------------------------------- output tables: read */

export async function readProductQty(brand, f = {}, { limit = 500, offset = 0 } = {}) {
  await ensureYearTables()
  const cov = await outputCoverage(brand)
  if (!cov?.productBuildId) return { rows: [], buildId: null, builtAt: null }
  const where = ['BRAND = ?', 'BUILD_ID = ?']
  const binds = [brand, cov.productBuildId]
  if (f.dateFrom) { where.push('DT >= ?'); binds.push(String(f.dateFrom).slice(0, 10)) }
  if (f.dateTo) { where.push('DT <= ?'); binds.push(String(f.dateTo).slice(0, 10)) }
  if (f.locations?.length) {
    where.push(`LOCATION IN (${f.locations.map(() => '?').join(', ')})`)
    binds.push(...f.locations.map(String))
  }
  if (f.plu) { where.push('PLU = ?'); binds.push(String(f.plu)) }
  if (f.product) { where.push('PRODUCT ILIKE ?'); binds.push(`%${f.product}%`) }
  const sql = `SELECT * FROM ${PRODUCT_QTY()} WHERE ${where.join(' AND ')} ORDER BY DT, PLU, LOCATION LIMIT ? OFFSET ?`
  binds.push(limit, offset)
  const rows = await query(sql, binds)
  return { rows, buildId: cov.productBuildId, sourceBuildId: cov.sourceBuildId, builtAt: cov.builtAt }
}

export async function readIngredientQty(brand, f = {}, { limit = 500, offset = 0 } = {}) {
  await ensureYearTables()
  const cov = await outputCoverage(brand)
  if (!cov?.ingredientBuildId) return { rows: [], buildId: null, builtAt: null }
  const where = ['BRAND = ?', 'BUILD_ID = ?']
  const binds = [brand, cov.ingredientBuildId]
  if (f.dateFrom) { where.push('DT >= ?'); binds.push(String(f.dateFrom).slice(0, 10)) }
  if (f.dateTo) { where.push('DT <= ?'); binds.push(String(f.dateTo).slice(0, 10)) }
  if (f.locations?.length) {
    where.push(`LOCATION IN (${f.locations.map(() => '?').join(', ')})`)
    binds.push(...f.locations.map(String))
  }
  if (f.plu) { where.push('PLU = ?'); binds.push(String(f.plu)) }
  if (f.article) { where.push('ARTICLE = ?'); binds.push(String(f.article)) }
  if (f.item) { where.push('ITEM ILIKE ?'); binds.push(`%${f.item}%`) }
  const sql = `SELECT * FROM ${INGREDIENT_QTY()} WHERE ${where.join(' AND ')} ORDER BY DT, ARTICLE, LOCATION LIMIT ? OFFSET ?`
  binds.push(limit, offset)
  const rows = await query(sql, binds)
  return { rows, buildId: cov.ingredientBuildId, sourceBuildId: cov.sourceBuildId, builtAt: cov.builtAt }
}

export async function productQtyStatus() {
  await ensureYearTables()
  const published = await outputCoverageAll()
  const rows = await query(`SELECT BRAND, SOURCE_BUILD_ID, BUILD_ID, MIN(BUILT_AT) AS BUILT_AT, COUNT(*) AS ROW_COUNT, MIN(DT) AS DT_FROM, MAX(DT) AS DT_TO FROM ${PRODUCT_QTY()} GROUP BY BRAND, SOURCE_BUILD_ID, BUILD_ID ORDER BY BRAND, BUILT_AT DESC`)
  const pubMap = new Map(published.map((p) => [p.brand, p.productBuildId]))
  return rows.map((r) => ({ ...r, PUBLISHED: r.BUILD_ID === pubMap.get(r.BRAND) }))
}

export async function ingredientQtyStatus() {
  await ensureYearTables()
  const published = await outputCoverageAll()
  const rows = await query(`SELECT BRAND, SOURCE_BUILD_ID, BUILD_ID, MIN(BUILT_AT) AS BUILT_AT, COUNT(*) AS ROW_COUNT, MIN(DT) AS DT_FROM, MAX(DT) AS DT_TO FROM ${INGREDIENT_QTY()} GROUP BY BRAND, SOURCE_BUILD_ID, BUILD_ID ORDER BY BRAND, BUILT_AT DESC`)
  const pubMap = new Map(published.map((p) => [p.brand, p.ingredientBuildId]))
  return rows.map((r) => ({ ...r, PUBLISHED: r.BUILD_ID === pubMap.get(r.BRAND) }))
}

/* ------------------------------------------- in-memory cache + local JSON backup */

const DATA_DIR = process.env.DATA_DIR || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')), '..', '..', 'data')
const OUTPUT_BACKUP_DIR = path.join(DATA_DIR, 'year-output')

const outputCache = {
  product: new Map(),
  ingredient: new Map(),
  status: { product: null, ingredient: null, loadedAt: 0 },
}

function backupPath(type, brand) {
  return path.join(OUTPUT_BACKUP_DIR, `${type}-${brand}.json`)
}

function writeBackup(type, brand, data) {
  try {
    fs.mkdirSync(OUTPUT_BACKUP_DIR, { recursive: true })
    fs.writeFileSync(backupPath(type, brand), JSON.stringify(data), 'utf8')
  } catch (err) {
    console.warn(`  [year output] backup write failed for ${type}/${brand}: ${err.message}`)
  }
}

function readBackup(type, brand) {
  try {
    const raw = fs.readFileSync(backupPath(type, brand), 'utf8')
    return JSON.parse(raw)
  } catch { return null }
}

export async function cacheOutputBuild(brand, productRows, ingredientRows, meta) {
  outputCache.product.set(brand, { rows: productRows, ...meta })
  outputCache.ingredient.set(brand, { rows: ingredientRows, ...meta })
  writeBackup('product', brand, { rows: productRows, ...meta })
  writeBackup('ingredient', brand, { rows: ingredientRows, ...meta })
}

export function getCachedProductQty(brand) {
  return outputCache.product.get(brand) ?? null
}

export function getCachedIngredientQty(brand) {
  return outputCache.ingredient.get(brand) ?? null
}

export async function loadOutputCache() {
  if (!fs.existsSync(OUTPUT_BACKUP_DIR)) return
  for (const file of fs.readdirSync(OUTPUT_BACKUP_DIR)) {
    const m = file.match(/^(product|ingredient)-([A-Z]+)\.json$/)
    if (!m) continue
    const data = readBackup(m[1], m[2])
    if (data) outputCache[m[1]].set(m[2], data)
  }
  console.log(`  [year output] loaded ${outputCache.product.size} product + ${outputCache.ingredient.size} ingredient cache entries from disk`)
}

export async function readProductQtyCached(brand, f = {}, { limit = 500, offset = 0 } = {}) {
  try {
    return await readProductQty(brand, f, { limit, offset })
  } catch (err) {
    const cached = getCachedProductQty(brand)
    if (cached) {
      let rows = cached.rows ?? []
      if (f.dateFrom) rows = rows.filter((r) => r.DT >= String(f.dateFrom).slice(0, 10))
      if (f.dateTo) rows = rows.filter((r) => r.DT <= String(f.dateTo).slice(0, 10))
      if (f.plu) rows = rows.filter((r) => r.PLU === String(f.plu))
      if (f.product) rows = rows.filter((r) => String(r.PRODUCT ?? '').toLowerCase().includes(String(f.product).toLowerCase()))
      if (f.locations?.length) { const s = new Set(f.locations.map(String)); rows = rows.filter((r) => s.has(r.LOCATION)) }
      return { rows: rows.slice(offset, offset + limit), buildId: cached.buildId, builtAt: cached.builtAt, fromCache: true }
    }
    throw err
  }
}

export async function readIngredientQtyCached(brand, f = {}, { limit = 500, offset = 0 } = {}) {
  try {
    return await readIngredientQty(brand, f, { limit, offset })
  } catch (err) {
    const cached = getCachedIngredientQty(brand)
    if (cached) {
      let rows = cached.rows ?? []
      if (f.dateFrom) rows = rows.filter((r) => r.DT >= String(f.dateFrom).slice(0, 10))
      if (f.dateTo) rows = rows.filter((r) => r.DT <= String(f.dateTo).slice(0, 10))
      if (f.plu) rows = rows.filter((r) => r.PLU === String(f.plu))
      if (f.article) rows = rows.filter((r) => r.ARTICLE === String(f.article))
      if (f.item) rows = rows.filter((r) => String(r.ITEM ?? '').toLowerCase().includes(String(f.item).toLowerCase()))
      if (f.locations?.length) { const s = new Set(f.locations.map(String)); rows = rows.filter((r) => s.has(r.LOCATION)) }
      return { rows: rows.slice(offset, offset + limit), buildId: cached.buildId, builtAt: cached.builtAt, fromCache: true }
    }
    throw err
  }
}
