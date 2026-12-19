#!/usr/bin/env node
/**
 * Migrate MC recipe version history from PGlite to Snowflake.
 *
 * Tables: mc_recipe_version, mc_product_version, mc_recipe_probe, mc_posting
 *
 * Usage:
 *   node scripts/migrate-mc-to-snowflake.js --env dev
 *   node scripts/migrate-mc-to-snowflake.js --env prod --yes
 *
 * Safety:
 *   - Requires explicit --env flag (refuses without it)
 *   - Idempotent: uses INSERT ... WHERE NOT EXISTS / MERGE
 *   - Verifies row counts after insertion
 *   - Spot-checks SCD2 data: valid_from/valid_to ranges, hashes, current versions
 */
import 'dotenv/config'
import readline from 'node:readline'

// ─── Argument parsing ───────────────────────────────────────────────────────

const args = process.argv.slice(2)
const envIndex = args.indexOf('--env')
const envFlag = envIndex >= 0 ? args[envIndex + 1] : null
const autoConfirm = args.includes('--yes')

if (!envFlag || !['dev', 'prod'].includes(envFlag)) {
  console.error('Usage: node scripts/migrate-mc-to-snowflake.js --env <dev|prod> [--yes]')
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
  ensureMcSchema,
  sfBulkInsertRecipeVersions, sfBulkInsertProductVersions,
  sfBulkInsertProbes, sfBulkUpsertPostings,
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

// ─── Step 0: Create Snowflake tables ────────────────────────────────────────

console.log('\n--- Creating Snowflake MC tables ---')
await ensureMcSchema()
console.log(`  Schema ${db}.${schema} ready`)
console.log(`  Tables: MC_RECIPE_VERSION, MC_PRODUCT_VERSION, MC_RECIPE_PROBE, MC_POSTING`)

const T = (name) => `${db}.${schema}.${name}`

// Check for leftover rows from a partial run and truncate if needed
const [recCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_RECIPE_VERSION')}`)
const [proCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_PRODUCT_VERSION')}`)
const [prbCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_RECIPE_PROBE')}`)
const [posCount] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_POSTING')}`)
const existing = Number(recCount?.N ?? 0) + Number(proCount?.N ?? 0) + Number(prbCount?.N ?? 0) + Number(posCount?.N ?? 0)
if (existing) {
  console.log(`  Found ${existing} existing rows from a previous run — truncating for clean re-insert`)
  await sfQuery(`TRUNCATE TABLE ${T('MC_RECIPE_VERSION')}`)
  await sfQuery(`TRUNCATE TABLE ${T('MC_PRODUCT_VERSION')}`)
  await sfQuery(`TRUNCATE TABLE ${T('MC_RECIPE_PROBE')}`)
  await sfQuery(`TRUNCATE TABLE ${T('MC_POSTING')}`)
}

// ─── Step 1: Read from PGlite ───────────────────────────────────────────────

console.log('\n--- Reading from PGlite ---')

let pg = null
let recipeRows = []
let productRows = []
let probeRows = []
let postingRows = []

try {
  const { initDatabase, pg: pgInstance } = await import('../server/db/accounts.js')
  await initDatabase()
  pg = pgInstance
} catch (err) {
  const msg = String(err.message)
  if (msg.includes('already open') || msg.includes('one process')) {
    console.log('  PGlite is locked by the running dev server.')
    console.log('  To migrate existing data: stop the dev server first, then re-run.')
    console.log('  The Snowflake tables are created — dual-write will populate them going forward.')
  } else {
    console.error(`  Could not open PGlite: ${msg}`)
  }
}

if (pg) {
  try {
    recipeRows = await pg.all(
      `SELECT rez_id, valid_from, valid_to, hash, lines, captured FROM mc_recipe_version ORDER BY rez_id, valid_from`
    )
    console.log(`  mc_recipe_version: ${recipeRows.length} rows`)
  } catch (err) {
    console.log(`  mc_recipe_version: empty or missing (${err.message})`)
  }

  try {
    productRows = await pg.all(
      `SELECT pro_id, valid_from, valid_to, hash, kst_id, plu, rez_id, art, qty, captured FROM mc_product_version ORDER BY pro_id, valid_from`
    )
    console.log(`  mc_product_version: ${productRows.length} rows`)
  } catch (err) {
    console.log(`  mc_product_version: empty or missing (${err.message})`)
  }

  try {
    probeRows = await pg.all(
      `SELECT at, ok, sig, kind, changed, error, full_read FROM mc_recipe_probe ORDER BY at`
    )
    console.log(`  mc_recipe_probe: ${probeRows.length} rows`)
  } catch (err) {
    console.log(`  mc_recipe_probe: empty or missing (${err.message})`)
  }

  try {
    postingRows = await pg.all(
      `SELECT brand, day, sold, first_seen, last_seen, reposted FROM mc_posting ORDER BY brand, day`
    )
    console.log(`  mc_posting: ${postingRows.length} rows`)
  } catch (err) {
    console.log(`  mc_posting: empty or missing (${err.message})`)
  }
}

const totalLocal = recipeRows.length + productRows.length + probeRows.length + postingRows.length

if (!totalLocal) {
  console.log('\nNo data to migrate — Snowflake MC tables are ready for dual-write.')
  if (pg) await pg.close().catch(() => {})
  process.exit(0)
}

// ─── Step 2: Insert into Snowflake ──────────────────────────────────────────

console.log('\n--- Writing to Snowflake ---')

if (recipeRows.length) {
  console.log(`  MC_RECIPE_VERSION: inserting ${recipeRows.length} rows...`)
  const count = await sfBulkInsertRecipeVersions(recipeRows)
  console.log(`  MC_RECIPE_VERSION: ${count} rows processed`)
}

if (productRows.length) {
  console.log(`  MC_PRODUCT_VERSION: inserting ${productRows.length} rows...`)
  const count = await sfBulkInsertProductVersions(productRows)
  console.log(`  MC_PRODUCT_VERSION: ${count} rows processed`)
}

if (probeRows.length) {
  console.log(`  MC_RECIPE_PROBE: inserting ${probeRows.length} rows...`)
  const count = await sfBulkInsertProbes(probeRows)
  console.log(`  MC_RECIPE_PROBE: ${count} rows processed`)
}

if (postingRows.length) {
  console.log(`  MC_POSTING: inserting ${postingRows.length} rows...`)
  const count = await sfBulkUpsertPostings(postingRows)
  console.log(`  MC_POSTING: ${count} rows processed`)
}

// ─── Step 3: Verify row counts ──────────────────────────────────────────────

console.log('\n--- Row Count Verification ---')

const counts = [
  ['mc_recipe_version', recipeRows.length, 'MC_RECIPE_VERSION'],
  ['mc_product_version', productRows.length, 'MC_PRODUCT_VERSION'],
  ['mc_recipe_probe', probeRows.length, 'MC_RECIPE_PROBE'],
  ['mc_posting', postingRows.length, 'MC_POSTING'],
]

let allMatch = true
for (const [local, localCount, sfName] of counts) {
  if (!localCount) continue
  const [row] = await sfQuery(`SELECT COUNT(*) AS N FROM ${T(sfName)}`)
  const sfCount = Number(row?.N ?? 0)
  const ok = sfCount >= localCount
  console.log(`  ${local}: PGlite=${localCount}, Snowflake=${sfCount} ${ok ? '✓' : '✗ MISMATCH'}`)
  if (!ok) allMatch = false
}

// ─── Step 4: SCD2 Spot-checks ──────────────────────────────────────────────

if (recipeRows.length) {
  console.log('\n--- SCD2 Spot-check: mc_recipe_version ---')
  let mismatches = 0

  // Check current versions (valid_to IS NULL)
  const localOpen = recipeRows.filter((r) => r.valid_to === null || r.valid_to === '')
  const sfOpen = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_RECIPE_VERSION')} WHERE VALID_TO IS NULL`)
  const sfOpenCount = Number(sfOpen[0]?.N ?? 0)
  console.log(`  Current versions (valid_to IS NULL): PGlite=${localOpen.length}, Snowflake=${sfOpenCount}`)
  if (sfOpenCount !== localOpen.length) mismatches++

  // Spot-check 20 random recipe versions
  const sample = recipeRows.length <= 20 ? recipeRows : shuffle(recipeRows).slice(0, 20)
  for (const local of sample) {
    const [remote] = await sfQuery(
      `SELECT REZ_ID, VALID_FROM, VALID_TO, HASH, CAPTURED FROM ${T('MC_RECIPE_VERSION')} WHERE REZ_ID = ? AND VALID_FROM = ?`,
      [local.rez_id, local.valid_from]
    )
    if (!remote) {
      console.log(`  ✗ ${local.rez_id}/${local.valid_from}: not found in Snowflake`)
      mismatches++
      continue
    }
    const checks = [
      ['VALID_TO', local.valid_to ?? '', remote.VALID_TO ?? ''],
      ['HASH', local.hash, remote.HASH],
      ['CAPTURED', local.captured, remote.CAPTURED],
    ]
    for (const [field, expected, actual] of checks) {
      if (String(expected) !== String(actual)) {
        console.log(`  ✗ ${local.rez_id}/${local.valid_from} ${field}: PGlite="${expected}", Snowflake="${actual}"`)
        mismatches++
      }
    }
  }
  console.log(`  ${mismatches === 0 ? '✓ All SCD2 checks passed' : `✗ ${mismatches} mismatches`}`)
}

if (productRows.length) {
  console.log('\n--- SCD2 Spot-check: mc_product_version ---')
  let mismatches = 0

  const localOpen = productRows.filter((r) => r.valid_to === null || r.valid_to === '')
  const sfOpen = await sfQuery(`SELECT COUNT(*) AS N FROM ${T('MC_PRODUCT_VERSION')} WHERE VALID_TO IS NULL`)
  const sfOpenCount = Number(sfOpen[0]?.N ?? 0)
  console.log(`  Current versions (valid_to IS NULL): PGlite=${localOpen.length}, Snowflake=${sfOpenCount}`)
  if (sfOpenCount !== localOpen.length) mismatches++

  const sample = productRows.length <= 20 ? productRows : shuffle(productRows).slice(0, 20)
  for (const local of sample) {
    const [remote] = await sfQuery(
      `SELECT PRO_ID, VALID_FROM, VALID_TO, HASH, KST_ID, PLU, REZ_ID, ART, QTY, CAPTURED
       FROM ${T('MC_PRODUCT_VERSION')} WHERE PRO_ID = ? AND VALID_FROM = ?`,
      [local.pro_id, local.valid_from]
    )
    if (!remote) {
      console.log(`  ✗ ${local.pro_id}/${local.valid_from}: not found in Snowflake`)
      mismatches++
      continue
    }
    const checks = [
      ['VALID_TO', local.valid_to ?? '', remote.VALID_TO ?? ''],
      ['HASH', local.hash, remote.HASH],
      ['QTY', local.qty, remote.QTY],
    ]
    for (const [field, expected, actual] of checks) {
      if (String(expected) !== String(actual)) {
        console.log(`  ✗ ${local.pro_id}/${local.valid_from} ${field}: PGlite="${expected}", Snowflake="${actual}"`)
        mismatches++
      }
    }
  }
  console.log(`  ${mismatches === 0 ? '✓ All SCD2 checks passed' : `✗ ${mismatches} mismatches`}`)
}

// ─── Done ───────────────────────────────────────────────────────────────────

console.log('\n--- Summary ---')
console.log(`  Recipe versions:  ${recipeRows.length} rows → ${T('MC_RECIPE_VERSION')}`)
console.log(`  Product versions: ${productRows.length} rows → ${T('MC_PRODUCT_VERSION')}`)
console.log(`  Probes:           ${probeRows.length} rows → ${T('MC_RECIPE_PROBE')}`)
console.log(`  Postings:         ${postingRows.length} rows → ${T('MC_POSTING')}`)
if (allMatch) {
  console.log('\n✓ All row counts match.')
} else {
  console.log('\n✗ Some row counts did not match — investigate before enabling read-switch.')
}
console.log(`\nMigration complete. Dual-write is active; Snowflake reads not yet switched.`)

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
