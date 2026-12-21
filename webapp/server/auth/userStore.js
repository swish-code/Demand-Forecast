import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { DATA_DIR } from '../db/driver.js'

const USERS_FILE = path.join(DATA_DIR, 'forecast-users.json')
const SESSIONS_FILE = path.join(DATA_DIR, 'forecast-sessions.json')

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

function timestamp() {
  const d = new Date()
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 19).replace('T', ' ')
}

const hash = (raw) => createHash('sha256').update(raw).digest('hex')

// ─── Snowflake recovery ─────────────────────────────────────────────────

async function restoreFromSnowflake() {
  try {
    const { query, table, snowflakeConfigured } = await import('../costing/snowflake.js')
    if (!snowflakeConfigured()) return false
    const accessRows = await query(`
      SELECT USER_ID, EMAIL, NAME, ROLE, STATUS, DEPARTMENT, AUTH_PROVIDER,
             PAGES, BRAND_CODES, LOCATION_IDS, CREATED_AT, LAST_LOGIN_AT
      FROM ${table('APP_USER_ACCESS')}
      ORDER BY USER_ID
    `)
    const eventRows = await query(`
      SELECT USER_ID, USER_EMAIL AS EMAIL, USER_NAME AS NAME,
             USER_ROLE AS ROLE, DEPARTMENT,
             MIN(OCCURRED_AT) AS CREATED_AT, MAX(OCCURRED_AT) AS LAST_LOGIN_AT
      FROM ${table('APP_USAGE_EVENT')}
      WHERE USER_ID IS NOT NULL
      GROUP BY USER_ID, USER_EMAIL, USER_NAME, USER_ROLE, DEPARTMENT
      ORDER BY USER_ID
    `).catch(() => [])
    if (!accessRows.length && !eventRows.length) return false
    const seen = new Set()
    const restored = []
    for (const r of accessRows) {
      seen.add(Number(r.USER_ID))
      const scopes = []
      const brands = r.BRAND_CODES ? r.BRAND_CODES.split(',').map(s => s.trim()).filter(Boolean) : []
      const locs = r.LOCATION_IDS ? r.LOCATION_IDS.split(',').map(s => s.trim()).filter(Boolean) : []
      for (const b of brands) scopes.push({ brand_code: b, location_id: null })
      for (const l of locs) scopes.push({ brand_code: null, location_id: l })
      restored.push({
        id: Number(r.USER_ID), email: r.EMAIL, name: r.NAME || '',
        password_hash: '', role: r.ROLE, status: r.STATUS || 'active',
        failed_attempts: 0, locked_until: null,
        created_at: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
        last_login_at: r.LAST_LOGIN_AT ? new Date(r.LAST_LOGIN_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
        department: r.DEPARTMENT || null,
        auth_provider: r.AUTH_PROVIDER || 'microsoft',
        pages: r.PAGES ? JSON.stringify(r.PAGES.split(',').map(s => s.trim()).filter(Boolean)) : null,
        scopes,
      })
    }
    for (const r of eventRows) {
      if (seen.has(Number(r.USER_ID))) continue
      restored.push({
        id: Number(r.USER_ID), email: r.EMAIL, name: r.NAME || '',
        password_hash: '', role: r.ROLE || 'viewer', status: 'active',
        failed_attempts: 0, locked_until: null,
        created_at: r.CREATED_AT ? new Date(r.CREATED_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
        last_login_at: r.LAST_LOGIN_AT ? new Date(r.LAST_LOGIN_AT).toISOString().slice(0, 19).replace('T', ' ') : null,
        department: r.DEPARTMENT || null,
        auth_provider: 'microsoft',
        pages: null,
        scopes: [],
      })
    }
    users = restored
    reindex()
    nextUserId = users.length ? Math.max(...users.map(u => u.id)) + 1 : 1
    persistUsers()
    const fromAccess = accessRows.length
    const fromEvents = restored.length - fromAccess
    console.log(`  [user-store] restored ${restored.length} users from Snowflake (${fromAccess} from access, ${fromEvents} from events)`)
    return true
  } catch (err) {
    console.warn(`  [user-store] Snowflake recovery failed: ${String(err.message).slice(0, 120)}`)
    return false
  }
}

// ─── Users + scopes ──────────────────────────────────────────────────────

let users = readJson(USERS_FILE, [])
let byId = new Map(users.map(u => [u.id, u]))
let byEmail = new Map(users.map(u => [u.email.toLowerCase().trim(), u]))
let nextUserId = users.length ? Math.max(...users.map(u => u.id)) + 1 : 1

if (!users.length) {
  restoreFromSnowflake().catch(() => {})
}

function reindex() {
  byId = new Map(users.map(u => [u.id, u]))
  byEmail = new Map(users.map(u => [u.email.toLowerCase().trim(), u]))
}

function persistUsers() {
  atomicWrite(USERS_FILE, users)
}

export function fileGetUser(id) {
  return byId.get(id) ?? null
}

export function fileGetUserByEmail(email) {
  return byEmail.get(email.toLowerCase().trim()) ?? null
}

export function fileGetAllUsers() {
  return [...users]
}

export function fileCreateUser({ email, name, password_hash, role, status, department, pages, auth_provider }) {
  const id = nextUserId++
  const user = {
    id, email, name: name || '', password_hash, role,
    status: status || 'active',
    failed_attempts: 0, locked_until: null,
    created_at: timestamp(), last_login_at: null,
    department: department ?? null,
    auth_provider: auth_provider || 'local',
    pages: pages ?? null,
    scopes: [],
  }
  users.push(user)
  reindex()
  persistUsers()
  return user
}

export function fileUpdateUser(id, patch) {
  const idx = users.findIndex(u => u.id === id)
  if (idx < 0) return null
  users[idx] = { ...users[idx], ...patch }
  reindex()
  persistUsers()
  return users[idx]
}

export function fileDeleteUser(id) {
  const before = users.length
  users = users.filter(u => u.id !== id)
  if (users.length < before) {
    reindex()
    persistUsers()
    return 1
  }
  return 0
}

export function fileUserLoginSuccess(id) {
  return fileUpdateUser(id, {
    failed_attempts: 0,
    locked_until: null,
    last_login_at: timestamp(),
  })
}

export function fileWriteScopes(userId, scopes) {
  const user = byId.get(userId)
  if (!user) return
  user.scopes = scopes.map(s => ({
    brand_code: s.brand ?? s.brand_code ?? null,
    location_id: s.location ?? s.location_id ?? null,
  })).filter(s => s.brand_code || s.location_id)
  persistUsers()
}

export function fileGetScopes(userId) {
  const user = byId.get(userId)
  return user?.scopes ?? []
}

export function fileGetAllScopes() {
  const result = []
  for (const u of users) {
    for (const s of u.scopes || []) {
      result.push({ user_id: u.id, brand_code: s.brand_code, location_id: s.location_id })
    }
  }
  return result
}

export function fileScopeCountForUser(userId) {
  return (byId.get(userId)?.scopes || []).length
}

export function fileUsersByEmail(email) {
  const norm = email.toLowerCase().trim()
  return users
    .filter(u => u.email.toLowerCase().trim() === norm)
    .sort((a, b) => {
      if (a.status === 'active' && b.status !== 'active') return -1
      if (b.status === 'active' && a.status !== 'active') return 1
      return (b.last_login_at || '').localeCompare(a.last_login_at || '') || a.id - b.id
    })
}

export function fileUsersById(id) {
  const u = byId.get(id)
  return u ? [u] : []
}

// ─── Sessions (in-memory, persisted on create/revoke) ────────────────────

let sessionRows = readJson(SESSIONS_FILE, [])
let sessionMap = new Map(sessionRows.map(s => [s.id, s]))

function persistSessions() {
  atomicWrite(SESSIONS_FILE, [...sessionMap.values()])
}

export function fileCreateSession(raw, userId, { ip, userAgent, ttlHours = 12 } = {}) {
  const id = hash(raw)
  const session = {
    id, user_id: userId,
    created_at: timestamp(),
    expires_at: new Date(Date.now() + ttlHours * 3600_000).toISOString(),
    last_seen_at: timestamp(),
    revoked_at: null,
    ip: ip ?? null,
    user_agent: userAgent ?? null,
  }
  sessionMap.set(id, session)
  persistSessions()
  return session
}

export function fileResolveSession(raw) {
  if (!raw) return null
  const id = hash(raw)
  const s = sessionMap.get(id)
  if (!s) return null
  if (s.revoked_at) return null
  if (s.expires_at < new Date().toISOString()) return null

  const user = byId.get(s.user_id)
  if (!user || user.status !== 'active') return null

  s.last_seen_at = timestamp()

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    department: user.department ?? null,
    pages: user.pages ?? null,
  }
}

export function fileRevokeSession(raw) {
  if (!raw) return
  const id = hash(raw)
  const s = sessionMap.get(id)
  if (s) {
    s.revoked_at = timestamp()
    persistSessions()
  }
}

export function fileRevokeAllForUser(userId, keepRaw = null) {
  const keepId = keepRaw ? hash(keepRaw) : null
  let changed = 0
  for (const s of sessionMap.values()) {
    if (s.user_id === userId && !s.revoked_at && s.id !== keepId) {
      s.revoked_at = timestamp()
      changed++
    }
  }
  if (changed) persistSessions()
  return changed
}

export function filePurgeExpiredSessions() {
  const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString()
  let purged = 0
  for (const [id, s] of sessionMap) {
    if (s.expires_at < cutoff) { sessionMap.delete(id); purged++ }
  }
  if (purged) persistSessions()
  return purged
}
