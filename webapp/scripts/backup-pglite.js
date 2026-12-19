#!/usr/bin/env node
/**
 * Pre-migration PGlite backup: exports EVERY table to JSON files.
 *
 * Usage:
 *   node scripts/backup-pglite.js
 *
 * Output:
 *   server/data/pglite-backup-YYYY-MM-DD/
 *     {table-name}.json   — full contents of each table
 *     _row-counts.json    — { tableName: rowCount } for verification
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'

const today = new Date().toISOString().slice(0, 10)
const backupDir = path.resolve('server/data', `pglite-backup-${today}`)

if (fs.existsSync(backupDir)) {
  console.log(`Backup directory already exists: ${backupDir}`)
  console.log('Remove it first if you want to re-run.')
  process.exit(1)
}

fs.mkdirSync(backupDir, { recursive: true })

const TABLES = [
  'users',
  'user_scopes',
  'sessions',
  'login_events',
  'audit_log',
  'digests',
  'alerts',
  'email_log',
  'email_recipients',
  'mail_identity',
  'mail_consents',
  'cube_daily',
  'cube_product_daily',
  'cube_article_daily',
  'cube_location_daily',
  'cube_component_daily',
  'cube_article_monthly',
  'cube_component_monthly',
  'cube_outbound_daily',
  'cube_outbound_monthly',
  'cube_site_outbound_monthly',
  'cube_article',
  'cube_article_elsewhere',
  'cube_constant',
  'cube_coverage',
  'cube_sales_daily',
  'cube_sales_plan',
  'cube_plan_shape',
  'cube_plan_source',
  'cube_sales_vintage',
  'cube_plan',
  'cube_plan_kpis',
  'local_forecast_rate',
  'local_forecast_orders',
  'local_forecast_meta',
  'forecast_freeze',
  'forecast_freeze_revision',
  'mc_recipe_version',
  'mc_product_version',
  'mc_recipe_probe',
  'mc_posting',
]

console.log(`\nPGlite backup → ${backupDir}`)
console.log(`Tables to export: ${TABLES.length}\n`)

let pg = null
try {
  const { initDatabase, pg: pgInstance } = await import('../server/db/accounts.js')
  await initDatabase()
  pg = pgInstance
} catch (err) {
  const msg = String(err.message)
  if (msg.includes('already open') || msg.includes('one process')) {
    console.error('PGlite is locked by the running dev server. Stop it first.')
  } else {
    console.error(`Could not open PGlite: ${msg}`)
  }
  process.exit(1)
}

// MC tables need their DDL run
try {
  const { startRecipeCapture } = await import('../server/mc/recipeVersions.js')
} catch {}
try {
  await pg.exec(`ALTER TABLE mc_recipe_probe ADD COLUMN IF NOT EXISTS full_read BOOLEAN`)
} catch {}

const rowCounts = {}
let totalRows = 0

for (const table of TABLES) {
  try {
    const rows = await pg.all(`SELECT * FROM ${table}`)
    const filePath = path.join(backupDir, `${table}.json`)
    fs.writeFileSync(filePath, JSON.stringify(rows, null, 2))
    rowCounts[table] = rows.length
    totalRows += rows.length
    console.log(`  ${table}: ${rows.length} rows`)
  } catch (err) {
    console.log(`  ${table}: SKIPPED (${err.message.slice(0, 80)})`)
    rowCounts[table] = -1
  }
}

fs.writeFileSync(
  path.join(backupDir, '_row-counts.json'),
  JSON.stringify(rowCounts, null, 2)
)

console.log(`\n--- Summary ---`)
console.log(`  Total tables: ${TABLES.length}`)
console.log(`  Total rows: ${totalRows}`)
console.log(`  Backup directory: ${backupDir}`)
console.log(`  Row counts file: ${path.join(backupDir, '_row-counts.json')}`)
console.log(`\nBackup complete. This directory must NEVER be modified or deleted during migration.`)

await pg.close().catch(() => {})
process.exit(0)
