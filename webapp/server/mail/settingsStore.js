import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from '../db/driver.js'

const RECIPIENTS_FILE = path.join(DATA_DIR, 'forecast-email-recipients.json')
const IDENTITY_FILE = path.join(DATA_DIR, 'forecast-mail-identity.json')

function atomicWrite(filePath, data) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${filePath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, filePath)
}

function readJson(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  catch { return fallback }
}

// ─── email_recipients ──────────────────────────────────────────────────────

let recipients = readJson(RECIPIENTS_FILE, null)
let nextId = null

function ensureLoaded() {
  if (recipients !== null) return
  recipients = []
}

function initNextId() {
  if (nextId !== null) return
  ensureLoaded()
  nextId = recipients.length ? Math.max(...recipients.map(r => r.id)) + 1 : 1
}

export function fileGetRecipients() {
  ensureLoaded()
  return recipients
}

export function fileSaveRecipients(list) {
  recipients = list
  initNextId()
  const maxId = list.length ? Math.max(...list.map(r => r.id)) : 0
  if (maxId >= nextId) nextId = maxId + 1
  atomicWrite(RECIPIENTS_FILE, list)
}

export function fileCreateRecipient(data) {
  ensureLoaded()
  initNextId()
  const id = data.id ?? nextId++
  if (id >= nextId) nextId = id + 1
  const existing = recipients.findIndex(r => r.id === id)
  const row = { ...data, id }
  if (existing >= 0) recipients[existing] = row
  else recipients.push(row)
  atomicWrite(RECIPIENTS_FILE, recipients)
  return id
}

export function fileUpdateRecipient(id, patch) {
  ensureLoaded()
  const idx = recipients.findIndex(r => r.id === id)
  if (idx < 0) return null
  recipients[idx] = { ...recipients[idx], ...patch }
  atomicWrite(RECIPIENTS_FILE, recipients)
  return recipients[idx]
}

export function fileDeleteRecipient(id) {
  ensureLoaded()
  const before = recipients.length
  recipients = recipients.filter(r => r.id !== id)
  if (recipients.length < before) atomicWrite(RECIPIENTS_FILE, recipients)
  return before - recipients.length
}

export function fileSetAllActive(active) {
  ensureLoaded()
  let changed = 0
  const val = active ? 1 : 0
  for (const r of recipients) {
    if (r.active !== val) { r.active = val; changed++ }
  }
  if (changed) atomicWrite(RECIPIENTS_FILE, recipients)
  return changed
}

// ─── mail_identity ─────────────────────────────────────────────────────────

let identity = readJson(IDENTITY_FILE, null)

export function fileGetIdentity() {
  return identity
}

export function fileSaveIdentity(data) {
  identity = data
  atomicWrite(IDENTITY_FILE, data)
}

export function fileDeleteIdentity() {
  identity = null
  try { fs.unlinkSync(IDENTITY_FILE) } catch {}
}

// ─── mail_consents (in-memory only, ephemeral) ─────────────────────────────

const consents = new Map()

export function fileRememberConsent(state, verifier) {
  consents.set(state, { verifier, expires: Date.now() + 10 * 60_000 })
}

export function fileRedeemConsent(state) {
  const c = consents.get(state)
  consents.delete(state)
  if (!c || c.expires < Date.now()) return null
  return { verifier: c.verifier, expires_at: new Date(c.expires).toISOString().slice(0, 19).replace('T', ' ') }
}

setInterval(() => {
  const now = Date.now()
  for (const [k, v] of consents) if (v.expires < now) consents.delete(k)
}, 300_000).unref?.()

// ─── Bootstrap: export initial data from PGlite backup if files don't exist

export function bootstrapFromBackup(recipientRows, identityRow) {
  if (!fs.existsSync(RECIPIENTS_FILE) && recipientRows?.length) {
    atomicWrite(RECIPIENTS_FILE, recipientRows)
    recipients = recipientRows
    console.log(`  [settings] Bootstrapped ${recipientRows.length} recipients from PGlite`)
  }
  if (!fs.existsSync(IDENTITY_FILE) && identityRow) {
    atomicWrite(IDENTITY_FILE, identityRow)
    identity = identityRow
    console.log(`  [settings] Bootstrapped mail identity from PGlite`)
  }
}
