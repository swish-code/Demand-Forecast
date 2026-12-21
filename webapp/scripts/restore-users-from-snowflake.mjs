/**
 * One-time recovery: read APP_USER_ACCESS from Snowflake and rebuild
 * forecast-users.json. Run from the webapp directory:
 *
 *   node scripts/restore-users-from-snowflake.mjs
 *
 * Requires the same .env as the server (Snowflake credentials + DATA_DIR).
 */
import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { query, table, snowflakeConfigured } from '../server/costing/snowflake.js'

const DATA_DIR = process.env.DATA_DIR || path.join(import.meta.dirname, '..', 'data')
const USERS_FILE = path.join(DATA_DIR, 'forecast-users.json')

if (!snowflakeConfigured()) {
  console.error('Snowflake is not configured. Set SNOWFLAKE_* env vars.')
  process.exit(1)
}

console.log(`Reading users from Snowflake ${table('APP_USER_ACCESS')}...`)

const rows = await query(`
  SELECT USER_ID, EMAIL, NAME, ROLE, STATUS, DEPARTMENT, AUTH_PROVIDER,
         PAGES, BRAND_CODES, LOCATION_IDS, CREATED_AT, LAST_LOGIN_AT
  FROM ${table('APP_USER_ACCESS')}
  ORDER BY USER_ID
`)

if (!rows.length) {
  console.error('No users found in APP_USER_ACCESS.')
  process.exit(1)
}

console.log(`Found ${rows.length} users in Snowflake.`)

const users = rows.map(r => {
  const scopes = []
  const brands = r.BRAND_CODES ? r.BRAND_CODES.split(',').map(s => s.trim()).filter(Boolean) : []
  const locations = r.LOCATION_IDS ? r.LOCATION_IDS.split(',').map(s => s.trim()).filter(Boolean) : []
  for (const b of brands) scopes.push({ brand_code: b, location_id: null })
  for (const l of locations) scopes.push({ brand_code: null, location_id: l })

  return {
    id: Number(r.USER_ID),
    email: r.EMAIL,
    name: r.NAME || '',
    password_hash: '',
    role: r.ROLE,
    status: r.STATUS || 'active',
    failed_attempts: 0,
    locked_until: null,
    created_at: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
    last_login_at: r.LAST_LOGIN_AT ? new Date(r.LAST_LOGIN_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
    department: r.DEPARTMENT || null,
    auth_provider: r.AUTH_PROVIDER || 'microsoft',
    pages: r.PAGES ? JSON.stringify(r.PAGES.split(',').map(s => s.trim()).filter(Boolean)) : null,
    scopes,
  }
})

if (fs.existsSync(USERS_FILE)) {
  const backup = `${USERS_FILE}.bak-${Date.now()}`
  fs.copyFileSync(USERS_FILE, backup)
  console.log(`Backed up existing file to ${backup}`)
}

fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true })
fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2))

console.log(`Wrote ${users.length} users to ${USERS_FILE}`)
console.log('Restart the server to pick up the restored users.')

for (const u of users) {
  console.log(`  ${u.id}  ${u.role.padEnd(12)} ${u.status.padEnd(10)} ${u.email}`)
}

process.exit(0)
