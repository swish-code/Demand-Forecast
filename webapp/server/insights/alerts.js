import { pg } from '../db/accounts.js'
import {
  fileRaise, fileClear, fileOpenAlerts, fileRecentlyResolved,
  fileResolveAlert, fileResolveAll, fileLoadOpenAlerts, fileIsOpen,
} from './auditStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'
const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) { console.error(`[migration] JSON write failed: ${label}:`, err.message) }
}

export const SOURCES = {
  powerbi: 'Power BI',
  email: 'Email',
  digest: 'Daily digest',
  auth: 'Sign-in',
  app: 'Application',
}

/**
 * Which keys currently have an open alert.
 *
 * Held in memory so the common case — a request that worked — costs a Set
 * lookup rather than a database round trip. Seeded from the table on first use
 * and after any resolve, so a restart does not lose track of what is open.
 */
let openKeyCache = new Set()

/**
 * Seeded once at boot, kept in memory afterwards.
 *
 * Deliberately not read on demand: isOpen() is called from ordinary request
 * paths that are not async, and a database round trip there would have meant
 * making a dozen callers asynchronous to answer a question the process already
 * knows the answer to.
 */
export async function loadOpenAlerts() {
  if (readFromFiles()) {
    const count = fileLoadOpenAlerts()
    openKeyCache = new Set() // file store manages its own cache
    return count
  }
  const rows = await pg.all('SELECT key FROM alerts WHERE resolved_at IS NULL')
  openKeyCache = new Set(rows.map((r) => r.key))
  return openKeyCache.size
}

function openKeys() {
  return openKeyCache
}

/** True when this key has an unresolved alert against it. */
export function isOpen(key) {
  if (readFromFiles()) return fileIsOpen(key)
  return openKeys().has(key)
}

/**
 * Records a fault.
 *
 * `key` is what makes two occurrences "the same alert" — include the brand or
 * the recipient, but never a timestamp or a row count, or nothing will ever
 * fold together.
 */
export function raise({ source, key, severity = 'warning', title, detail = null }) {
  openKeys().add(key)
  fileWriteBehind(`alerts:raise:${key}`, () => fileRaise({ source, key, severity, title, detail }))

  if (!pgliteWrites()) return Promise.resolve(null)

  return (async () => {
    const existing = await pg.get(
      `SELECT id, count FROM alerts WHERE key = ? AND resolved_at IS NULL`,
      [key]
    )

    if (existing) {
      await pg.run(
        `UPDATE alerts
            SET count = count + 1,
                last_seen_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
                severity = ?,
                title = ?,
                detail = ?
          WHERE id = ?`,
        [severity, title, detail, existing.id]
      )
      return existing.id
    }

    const { rows } = await pg.run(
      `INSERT INTO alerts (source, key, severity, title, detail)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
      [source, key, severity, title, detail]
    )
    return rows[0]?.id ?? null
  })().catch((err) => {
    console.warn(`  [alerts] could not record "${key}" (${err.message})`)
    return null
  })
}

/** Clears an alert because the underlying thing started working again. */
export function clear(key) {
  openKeys().delete(key)
  fileWriteBehind(`alerts:clear:${key}`, () => fileClear(key))

  if (!pgliteWrites()) return Promise.resolve(0)

  return pg
    .run(`UPDATE alerts SET resolved_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE key = ? AND resolved_at IS NULL`, [key])
    .then((r) => r.changes)
    .catch((err) => {
      console.warn(`  [alerts] could not clear "${key}" (${err.message})`)
      return 0
    })
}

async function enrichWithUser(rows) {
  const ids = [...new Set(rows.map(r => r.resolved_by).filter(Boolean))]
  if (!ids.length) return rows.map(r => ({ ...r, resolved_by_name: null, resolved_by_email: null }))
  let map
  if (readFromFiles()) {
    const { fileGetUser } = await import('../auth/userStore.js')
    map = new Map()
    for (const id of ids) {
      const u = fileGetUser(id)
      if (u) map.set(id, u)
    }
  } else {
    const users = await pg.all(`SELECT id, name, email FROM users WHERE id IN (${ids.join(',')})`)
    map = new Map(users.map(u => [u.id, u]))
  }
  return rows.map(r => {
    const u = map.get(r.resolved_by)
    return { ...r, resolved_by_name: u?.name ?? null, resolved_by_email: u?.email ?? null }
  })
}

export async function openAlerts(limit = 50) {
  if (readFromFiles()) return enrichWithUser(fileOpenAlerts(limit))
  return pg.all(
    `SELECT a.*, u.name AS resolved_by_name, u.email AS resolved_by_email
       FROM alerts a
       LEFT JOIN users u ON u.id = a.resolved_by
      WHERE a.resolved_at IS NULL
      ORDER BY CASE a.severity WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
               a.last_seen_at DESC
      LIMIT ?`,
    [limit]
  )
}

export async function recentlyResolved(limit = 10) {
  if (readFromFiles()) return enrichWithUser(fileRecentlyResolved(limit))
  return pg.all(
    `SELECT a.*, u.name AS resolved_by_name, u.email AS resolved_by_email
       FROM alerts a
       LEFT JOIN users u ON u.id = a.resolved_by
      WHERE a.resolved_at IS NOT NULL
      ORDER BY a.resolved_at DESC
      LIMIT ?`,
    [limit]
  )
}

/** Dismissed by a person, who is recorded — a fault should not vanish namelessly. */
export async function resolve(id, userId) {
  fileWriteBehind(`alerts:resolve:${id}`, () => fileResolveAlert(id, userId))

  if (!pgliteWrites()) {
    await loadOpenAlerts()
    return 1
  }

  const { changes } = await pg.run(
    `UPDATE alerts SET resolved_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), resolved_by = ?
      WHERE id = ? AND resolved_at IS NULL`,
    [userId, id]
  )
  await loadOpenAlerts()
  return changes
}

export async function resolveAll(userId) {
  fileWriteBehind(`alerts:resolveAll`, () => fileResolveAll(userId))

  if (!pgliteWrites()) {
    await loadOpenAlerts()
    return 1
  }

  const { changes } = await pg.run(
    `UPDATE alerts SET resolved_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS'), resolved_by = ? WHERE resolved_at IS NULL`,
    [userId]
  )
  await loadOpenAlerts()
  return changes
}
