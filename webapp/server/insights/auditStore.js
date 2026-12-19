import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../db/driver.js'

const ARCHIVE_DIR = path.join(DATA_DIR, 'forecast', 'archive')
const ACTIVE_DIR = path.join(DATA_DIR, 'forecast', 'active')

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

function filePath(name) { return path.join(ACTIVE_DIR, `${name}.json`) }
function archivePath(name) { return path.join(ARCHIVE_DIR, `${name}.json`) }

function timestamp() {
  const d = new Date()
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 19).replace('T', ' ')
}

// ─── Generic ring buffer ─────────────────────────────────────────────────

class RingStore {
  constructor(name, maxActive) {
    this.name = name
    this.maxActive = maxActive
    this._rows = null
    this._nextId = null
  }

  _load() {
    if (this._rows !== null) return
    this._rows = readJson(filePath(this.name), null)
    if (this._rows === null) {
      this._rows = readJson(archivePath(this.name), [])
    }
    this._nextId = this._rows.length
      ? Math.max(...this._rows.map(r => r.id)) + 1
      : 1
  }

  rows() { this._load(); return this._rows }

  append(row) {
    this._load()
    const id = this._nextId++
    const created_at = row.created_at || timestamp()
    const full = { id, ...row, created_at }
    this._rows.push(full)
    if (this.maxActive && this._rows.length > this.maxActive * 1.2) {
      this._rows = this._rows.slice(-this.maxActive)
    }
    atomicWrite(filePath(this.name), this._rows)
    return full
  }

  findById(id) {
    this._load()
    return this._rows.find(r => r.id === id) ?? null
  }

  findByKey(key, value) {
    this._load()
    return this._rows.filter(r => r[key] === value)
  }

  update(id, patch) {
    this._load()
    const idx = this._rows.findIndex(r => r.id === id)
    if (idx < 0) return null
    this._rows[idx] = { ...this._rows[idx], ...patch }
    atomicWrite(filePath(this.name), this._rows)
    return this._rows[idx]
  }

  updateWhere(predicate, patch) {
    this._load()
    let changed = 0
    for (let i = 0; i < this._rows.length; i++) {
      if (predicate(this._rows[i])) {
        this._rows[i] = { ...this._rows[i], ...patch }
        changed++
      }
    }
    if (changed) atomicWrite(filePath(this.name), this._rows)
    return changed
  }

  all() { this._load(); return [...this._rows] }
  count() { this._load(); return this._rows.length }
}

// ─── Stores ──────────────────────────────────────────────────────────────

export const loginEvents = new RingStore('login_events', 5000)
export const auditLog    = new RingStore('audit_log', 5000)
export const emailLog    = new RingStore('email_log', 2000)
export const digests     = new RingStore('digests', null)
export const alerts      = new RingStore('alerts', null)

// ─── login_events operations ─────────────────────────────────────────────

export function fileRecordLogin({ userId, email, success, reason, ip, userAgent }) {
  return loginEvents.append({
    user_id: userId ?? null,
    email_attempted: email ?? '',
    success: success ? 1 : 0,
    reason: reason ?? null,
    ip: ip ?? null,
    user_agent: userAgent ?? null,
  })
}

export function fileLoginDaily(since) {
  const rows = loginEvents.rows().filter(r => r.success === 1 && r.created_at >= since)
  const byDay = new Map()
  for (const r of rows) {
    const day = r.created_at.slice(0, 10)
    if (!byDay.has(day)) byDay.set(day, new Set())
    byDay.get(day).add(r.user_id)
  }
  return [...byDay.entries()]
    .map(([day, users]) => ({ day, logins: users.size, users: users.size }))
    .sort((a, b) => a.day.localeCompare(b.day))
}

export function fileLoginFailures(since) {
  const rows = loginEvents.rows().filter(r => r.success === 0 && r.created_at >= since)
  const byDay = new Map()
  for (const r of rows) {
    const day = r.created_at.slice(0, 10)
    byDay.set(day, (byDay.get(day) || 0) + 1)
  }
  return [...byDay.entries()]
    .map(([day, failures]) => ({ day, failures }))
    .sort((a, b) => a.day.localeCompare(b.day))
}

export function fileLoginCountForUser(userId) {
  return loginEvents.rows().filter(r => r.user_id === userId && r.success === 1).length
}

export function fileRecentLogins(limit = 50) {
  const rows = loginEvents.rows()
  return rows.slice(-limit).reverse()
}

export function fileLoginsByUserIds(userIds, since) {
  const idSet = new Set(userIds)
  return loginEvents.rows().filter(
    r => idSet.has(r.user_id) && r.success === 1 && r.created_at >= since
  )
}

// ─── audit_log operations ────────────────────────────────────────────────

export function fileRecordAudit({ actorUserId, action, target, detail }) {
  return auditLog.append({
    actor_user_id: actorUserId,
    action,
    target: target ?? null,
    detail_json: detail ? JSON.stringify(detail) : null,
  })
}

export function fileRecentAudit(limit = 200) {
  const rows = auditLog.rows()
  return rows.slice(-limit).reverse()
}

// ─── alerts operations ───────────────────────────────────────────────────

let openKeyCache = new Set()

export function fileLoadOpenAlerts() {
  const rows = alerts.rows().filter(r => r.resolved_at === null)
  openKeyCache = new Set(rows.map(r => r.key))
  return openKeyCache.size
}

export function fileIsOpen(key) {
  return openKeyCache.has(key)
}

export function fileRaise({ source, key, severity = 'warning', title, detail = null }) {
  openKeyCache.add(key)
  const existing = alerts.rows().find(r => r.key === key && r.resolved_at === null)
  if (existing) {
    alerts.update(existing.id, {
      count: (existing.count || 1) + 1,
      last_seen_at: timestamp(),
      severity, title, detail,
    })
    return existing.id
  }
  const row = alerts.append({
    source, key, severity, title, detail,
    count: 1,
    first_seen_at: timestamp(),
    last_seen_at: timestamp(),
    resolved_at: null,
    resolved_by: null,
  })
  return row.id
}

export function fileClear(key) {
  openKeyCache.delete(key)
  return alerts.updateWhere(
    r => r.key === key && r.resolved_at === null,
    { resolved_at: timestamp() }
  )
}

export function fileOpenAlerts(limit = 50) {
  const severityOrder = { critical: 0, warning: 1 }
  return alerts.rows()
    .filter(r => r.resolved_at === null)
    .sort((a, b) =>
      (severityOrder[a.severity] ?? 2) - (severityOrder[b.severity] ?? 2)
      || (b.last_seen_at || '').localeCompare(a.last_seen_at || '')
    )
    .slice(0, limit)
}

export function fileRecentlyResolved(limit = 10) {
  return alerts.rows()
    .filter(r => r.resolved_at !== null)
    .sort((a, b) => (b.resolved_at || '').localeCompare(a.resolved_at || ''))
    .slice(0, limit)
}

export function fileResolveAlert(id, userId) {
  const row = alerts.findById(id)
  if (!row || row.resolved_at !== null) return 0
  alerts.update(id, { resolved_at: timestamp(), resolved_by: userId })
  fileLoadOpenAlerts()
  return 1
}

export function fileResolveAll(userId) {
  const ts = timestamp()
  const changed = alerts.updateWhere(
    r => r.resolved_at === null,
    { resolved_at: ts, resolved_by: userId }
  )
  fileLoadOpenAlerts()
  return changed
}

// ─── digests operations ──────────────────────────────────────────────────

export function fileUpsertDigest({ day, generated_at, reason, payload_json }) {
  const existing = digests.rows().find(r => r.day === day)
  if (existing) {
    digests.update(existing.id, { generated_at, reason, payload_json })
    return existing.id
  }
  const row = digests.append({ day, generated_at, reason, payload_json, acked_by: null, acked_at: null })
  return row.id
}

export function fileLatestDigest() {
  const rows = digests.rows()
  if (!rows.length) return null
  const latest = rows.reduce((best, r) => (r.day > best.day ? r : best))
  return latest.payload_json ? JSON.parse(latest.payload_json) : null
}

export function fileDigestFor(day) {
  const row = digests.rows().find(r => r.day === day)
  return row?.payload_json ? JSON.parse(row.payload_json) : null
}

export function fileRecentDigests(limit = 14) {
  return digests.rows()
    .sort((a, b) => b.day.localeCompare(a.day))
    .slice(0, limit)
    .map(({ day, generated_at, reason }) => ({ day, generated_at, reason }))
}

export function fileDigestRow(day) {
  return digests.rows().find(r => r.day === day) ?? null
}

export function fileAckDigest(day, userId) {
  const row = digests.rows().find(r => r.day === day)
  if (!row) return 0
  return digests.update(row.id, { acked_by: userId, acked_at: timestamp() }) ? 1 : 0
}

// ─── email_log operations ────────────────────────────────────────────────

export function fileLogEmail({ day, userId, email, role, subject, status, error, meta }) {
  return emailLog.append({
    day,
    user_id: userId ?? null,
    email,
    role,
    subject: subject ?? null,
    status,
    error: error ?? null,
    meta_json: meta ? JSON.stringify(meta) : null,
  })
}

export function fileSendLog(limit = 100) {
  const rows = emailLog.rows()
  return rows.slice(-limit).reverse()
}

export function fileSendSummary(days = 14) {
  const cutoff = new Date(Date.now() - days * 86_400_000)
  const since = cutoff.toISOString().slice(0, 19).replace('T', ' ')
  const rows = emailLog.rows().filter(r => r.created_at >= since)
  const byDay = new Map()
  for (const r of rows) {
    if (!byDay.has(r.day)) byDay.set(r.day, { sent: 0, failed: 0, skipped: 0 })
    const d = byDay.get(r.day)
    if (r.status === 'sent') d.sent++
    else if (r.status === 'failed') d.failed++
    else if (r.status === 'skipped') d.skipped++
  }
  return [...byDay.entries()]
    .map(([day, c]) => ({ day, ...c }))
    .sort((a, b) => b.day.localeCompare(a.day))
}

export function fileEmailLogExists(day) {
  return emailLog.rows().some(r => r.day === day)
}
