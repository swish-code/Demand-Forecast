#!/usr/bin/env node
/**
 * Migrate forecast_freeze and forecast_freeze_revision from PGlite to Snowflake.
 *
 * Usage:
 *   node scripts/migrate-freeze-to-snowflake.js --env dev
 *   node scripts/migrate-freeze-to-snowflake.js --env prod --yes
 *
 * Safety:
 *   - Requires explicit --env flag (refuses without it)
 *   - Prints target database.schema and asks for confirmation
 *   - Idempotent: uses INSERT ... WHERE NOT EXISTS
 *   - Verifies row counts after insertion
 *   - Spot-checks random rows
 */
import 'dotenv/config'
import readline from 'node:readline'

// ─── Argument parsing ───────────────────────────────────────────────────────

const args = process.argv.slice(2)
const envIndex = args.indexOf('--env')
const envFlag = envIndex >= 0 ? args[envIndex + 1] : null
const autoConfirm = args.includes('--yes')

if (!envFlag || !['dev', 'prod'].includes(envFlag)) {
  console.error('Usage: node scripts/migrate-freeze-to-snowflake.js --env <dev|prod> [--yes]')
  console.error('  --env dev   → DEMAND_FORECAST_DEV schema')
  console.error('  --env prod  → DEMAND_FORECAST schema (requires --yes for unattended)')
  process.exit(1)
}

// ─── Environment detection ──────────────────────────────────────────────────

function isProduction() {
  if (String(process.env.NODE_ENV ?? '').trim() === 'production') return true
  if (String(process.env.SERVE_STATIC ?? '').trim() === '1') return true
  const url = String(process.env.APP_URL || process.env.MS_REDIRECT_URI || '').trim()
  if (url && /^https:/i.test(url)) return true
  if (/^A:\\/i.test(process.cwd())) return true
  return false
}

if (envFlag === 'prod' && !isProduction()) {
  console.warn('\n⚠ WARNING: --env prod on a machine that does not look like production.')
  console.warn('  Current directory:', process.cwd())
  if (!autoConfirm) {
    console.error('  Pass --yes to proceed anyway.')
    process.exit(1)
  }
}

if (envFlag === 'dev') {
  process.env.FORECAST_SNOWFLAKE_SCHEMA = 'DEMAND_FORECAST_DEV'
} else {
  process.env.FORECAST_SNOWFLAKE_SCHEMA = 'DEMAND_FORECAST'
}

// ─── Imports (after env is set) ─────────────────────────────────────────────

const {
  forecastDatabase, forecastSchema, snowflakeConfigured,
  sfBulkInsertFreezes, sfBulkInsertRevisions,
  ensureForecastSchema,
} = await import('../server/forecast/db/snowflake.js')
const { query: sfQuery } = await import('../server/costing/snowflake.js')

// ─── Preflight ──────────────────────────────────────────────────────────────

if (!snowflakeConfigured()) {
  console.error('Snowflake is not configured. Set SNOWFLAKE_ACCOUNT, SNOWFLAKE_USER, etc.')
  process.exit(1)
}

const db = forecastDatabase()
const schema = forecastSchema()
console.log(`\nTarget: ${db}.${schema}`)
console.log(`Environment: ${envFlag}`)

if (!autoConfirm) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await new Promise((resolve) =>
    rl.question('\nProceed with migration? (yes/no): ', resolve)
  )
  rl.close()
  if (answer.trim().toLowerCase() !== 'yes') {
    console.log('Aborted.')
    process.exit(0)
  }
}

// ─── Step 0: Create Snowflake schema (always) ───────────────────────────────

console.log('\n--- Creating Snowflake schema ---')
await ensureForecastSchema()
console.log(`  Schema ${db}.${schema} ready`)
console.log(`  Tables: FORECAST_FREEZE, FORECAST_FREEZE_REVISION`)

// ─── Step 1: Read from PGlite ───────────────────────────────────────────────

console.log('\n--- Reading from PGlite ---')

let pg = null
let freezeRows = []
let revisionRows = []

try {
  const { initDatabase, pg: pgInstance } = await import('../server/db/accounts.js')
  await initDatabase()
  pg = pgInstance
} catch (err) {
  const msg = String(err.message)
  if (msg.includes('already open') || msg.includes('one process')) {
    console.log('  PGlite is locked by the running dev server.')
    console.log('  To migrate existing data: stop the dev server first, then re-run.')
    console.log('  If the freeze tables are empty (no freeze has run yet), this is fine —')
    console.log('  the Snowflake schema is created and dual-write will populate it going forward.')
  } else {
    console.error(`  Could not open PGlite: ${msg}`)
  }
}

if (pg) {
  try {
    freezeRows = await pg.all(
      `SELECT id, month, article_number, article_name, unit,
              forecast_qty, basis, incomplete, brands_json, frozen_at, frozen_by
       FROM forecast_freeze
       ORDER BY id`
    )
    console.log(`  forecast_freeze: ${freezeRows.length} rows`)
  } catch (err) {
    console.log(`  forecast_freeze: empty or missing (${err.message})`)
  }

  try {
    revisionRows = await pg.all(
      `SELECT id, freeze_id, previous_qty, new_qty, reason, revised_at, revised_by
       FROM forecast_freeze_revision
       ORDER BY id`
    )
    console.log(`  forecast_freeze_revision: ${revisionRows.length} rows`)
  } catch (err) {
    console.log(`  forecast_freeze_revision: empty or missing (${err.message})`)
  }
}

if (!freezeRows.length && !revisionRows.length) {
  console.log('\nNo data to migrate — Snowflake schema is ready for dual-write.')
  if (pg) await pg.close().catch(() => {})
  process.exit(0)
}

// ─── Step 2: Create schema & insert into Snowflake ──────────────────────────

console.log('\n--- Writing to Snowflake ---')

await ensureForecastSchema()
console.log(`  Schema ${db}.${schema} ready`)

if (freezeRows.length) {
  const inserted = await sfBulkInsertFreezes(freezeRows)
  console.log(`  FORECAST_FREEZE: ${inserted} rows processed`)
}

if (revisionRows.length) {
  const inserted = await sfBulkInsertRevisions(revisionRows)
  console.log(`  FORECAST_FREEZE_REVISION: ${inserted} rows processed`)
}

// ─── Step 3: Verify row counts ──────────────────────────────────────────────

console.log('\n--- Verification ---')

const T = (name) => `${db}.${schema}.${name}`

const [sfFreezeCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('FORECAST_FREEZE')}`)
const [sfRevisionCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('FORECAST_FREEZE_REVISION')}`)

const sfF = Number(sfFreezeCount?.N ?? 0)
const sfR = Number(sfRevisionCount?.N ?? 0)

console.log(`  PGlite freeze rows:    ${freezeRows.length}`)
console.log(`  Snowflake freeze rows: ${sfF}`)
console.log(`  ${sfF >= freezeRows.length ? '✓ Match' : '✗ MISMATCH — investigate before proceeding'}`)

console.log(`  PGlite revision rows:    ${revisionRows.length}`)
console.log(`  Snowflake revision rows: ${sfR}`)
console.log(`  ${sfR >= revisionRows.length ? '✓ Match' : '✗ MISMATCH — investigate before proceeding'}`)

// ─── Step 4: Spot-check random rows ────────────────────────────────────────

if (freezeRows.length) {
  console.log('\n--- Spot-check: 20 random freeze rows ---')
  const sample = freezeRows.length <= 20 ? freezeRows : shuffle(freezeRows).slice(0, 20)
  let mismatches = 0

  for (const local of sample) {
    const [remote] = await sfQuery(
      `SELECT MONTH, ARTICLE_NUMBER, FORECAST_QTY, FROZEN_AT, FROZEN_BY
       FROM ${T('FORECAST_FREEZE')} WHERE ID = ?`,
      [local.id]
    )
    if (!remote) {
      console.log(`  ✗ ID ${local.id}: not found in Snowflake`)
      mismatches++
      continue
    }
    const checks = [
      ['MONTH', local.month, remote.MONTH],
      ['ARTICLE_NUMBER', local.article_number, remote.ARTICLE_NUMBER],
      ['FORECAST_QTY', Number(local.forecast_qty), Number(remote.FORECAST_QTY)],
      ['FROZEN_AT', local.frozen_at, remote.FROZEN_AT],
    ]
    for (const [field, expected, actual] of checks) {
      if (String(expected) !== String(actual)) {
        console.log(`  ✗ ID ${local.id} ${field}: PGlite=${expected}, Snowflake=${actual}`)
        mismatches++
      }
    }
  }
  console.log(`  ${mismatches === 0 ? '✓ All spot-checks passed' : `✗ ${mismatches} mismatches found`}`)
}

// ─── Done ───────────────────────────────────────────────────────────────────

console.log('\n--- Summary ---')
console.log(`  Freeze rows:    ${freezeRows.length} → Snowflake ${db}.${schema}.FORECAST_FREEZE`)
console.log(`  Revision rows:  ${revisionRows.length} → Snowflake ${db}.${schema}.FORECAST_FREEZE_REVISION`)
console.log(`\nMigration complete. Next steps:`)
console.log(`  1. Enable dual-write: set FORECAST_PGLITE_WRITES=on (default)`)
console.log(`  2. After verification: set FORECAST_READ_SOURCE=snowflake`)
console.log(`  3. After 2 weeks clean: set FORECAST_PGLITE_WRITES=off`)

if (pg) await pg.close().catch(() => {})
process.exit(0)

// ─── Helpers ────────────────────────────────────────────────────────────────

function shuffle(arr) {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]]
  }
  return a
}
