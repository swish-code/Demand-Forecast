import { Router } from 'express'
import { pg } from '../db/accounts.js'
import { EVENT, enabled as usageEnabled, record as logUsage } from '../usage/log.js'
import { recordAccessChange } from '../usage/access.js'
import { generatePassword, hashPassword } from '../auth/passwords.js'
import { revokeAllForUser } from '../auth/sessions.js'
import { requireRole } from '../auth/middleware.js'
import {
  DEPARTMENTS,
  PAGE_ONLY_DEPARTMENTS,
  DEPARTMENT_PAGES,
  PAGE_IDS,
  maySeeSalesPlan,
  isDepartment,
  seesEverything,
} from '../departments.js'
import { calculationsPayload } from '../calculations.js'
import {
  salesPlans,
  saveSalesPlan,
  clearSalesPlan,
  baseYearTotals,
  salesPlanBaseYear,
  planShape,
  planMonthlyValues,
  loadSalesPlans,
  MAIN_PLAN_BRANDS,
  OTHERS_KEY,
  isMainPlanBrand,
  splitAcrossBrands,
} from '../insights/salesPlan.js'
import { loadCoverage, productLevel } from '../cube/query.js'
import { forecastFromConstants } from '../insights/whConstant.js'
import { ensurePlanShape, refreshPlanShapes } from '../cube/planShape.js'
import { ensurePlanSource, refreshPlanSources } from '../cube/planSource.js'
import { nonRecipeForecast } from '../insights/nonRecipe.js'
import { beginConnect, connectedMailbox, disconnectMailbox } from '../mail/delegated.js'
import { verifyTransport, transportName } from '../mail/transport.js'
import { buildDigest, latestDigest, digestFor, recentDigests, today } from '../insights/digest.js'
import { openAlerts, recentlyResolved, resolve, resolveAll, SOURCES } from '../insights/alerts.js'
import { reviewModels } from '../insights/modelReview.js'
import { sendDailyReports, sendLog, sendSummary } from '../mail/runner.js'
import { buildForRecipient } from '../mail/reports.js'
import { cubeState, runBackfill, runOutbound } from '../cube/schedule.js'
import { refreshSalesValues } from '../cube/extract.js'
import {
  REPORTS,
  listRecipients,
  dueRecipients,
  createRecipient,
  updateRecipient,
  deleteRecipient,
  setAllActive,
} from '../mail/recipients.js'
import { planImport, applyImport, templateCsv } from '../mail/bulk.js'
import { parseSalesCsv, importSales, importedSales } from '../cube/salesImport.js'
import { refreshAllSalesOnly, forgetSalesSchema } from '../cube/salesOnly.js'
import { forgetConstants } from '../insights/whConstant.js'
import { articleNodeTypes } from '../insights/nodeTypes.js'
import { planArticleRows } from '../insights/planArticles.js'
import { config } from '../config.js'
import {
  buildLocalForecast,
  buildAllLocalForecasts,
  localForecastRows,
  localForecastStatus,
  localForecastBranches,
  verifyAgainstPowerBI,
} from '../insights/localForecast.js'
import { buildAllYearOutputs } from '../insights/yearForecast.js'
import {
  fileRecordAudit, fileRecentAudit, fileDigestRow, fileAckDigest,
  fileLoginCountForUser, fileLoginDaily, fileLoginFailures,
  fileRecentLogins, fileLoginsByUserIds, fileRecordLogin, fileLogEmail,
  fileSendLog, fileSendSummary, fileEmailLogExists,
} from '../insights/auditStore.js'
import {
  fileGetUser, fileGetUserByEmail, fileGetAllUsers, fileCreateUser,
  fileUpdateUser, fileDeleteUser, fileWriteScopes, fileGetScopes,
  fileGetAllScopes, fileScopeCountForUser,
} from '../auth/userStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'
const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) { console.error(`[migration] JSON write failed: ${label}:`, err.message) }
}
import {
  readProductQtyCached,
  readIngredientQtyCached,
  productQtyStatus,
  ingredientQtyStatus,
  outputCoverageAll,
} from '../insights/yearForecastStore.js'

export const admin = Router()

/**
 * Admin-only, with one deliberate exception: the Sales Plan.
 *
 * The guard is still applied once, at the router, so a new route added here is
 * admin-only by default — the safe direction for that mistake to fail in.
 *
 * Finance was granted the Sales Plan page on 24 Sep 2026, and the page lives on
 * this router because it WRITES. Granting the page alone would have produced an
 * account that could open it and then got 403 from every call it made, which
 * reads as a broken page rather than a refused one.
 *
 * So four paths, named individually, are opened to any account whose page grant
 * includes `sales-plan` — the same `allowedPages` answer the rail and the page
 * router already use, so a department default, an explicit per-account grant and
 * this check can never disagree about who may be here.
 *
 * `/sales-plan/shapes` is NOT among them. It rewrites the seasonal shape every
 * brand's whole year is distributed by, which is a different and much larger
 * act than typing one brand's target, and nobody asked for it.
 */
const PLAN_OPEN = new Map([
  ['/sales-plan', new Set(['GET', 'POST'])],
  ['/sales-plan/products', new Set(['GET'])],
  ['/sales-plan/articles', new Set(['GET'])],
])

/*
 * Read-only routes a full-access department may call - 5 Oct 2026.
 *
 * The Calculations drawer is served from here, so a department given the button
 * and not the route would get a control that answers 403. GET only, and named
 * individually for the same reason the plan paths are: this router is admin by
 * default and each exception is a decision.
 *
 * `/calculations` is a catalogue of the formulas this app computes. It reads
 * nothing about accounts, writes nothing, and says only what the pages already
 * show - which is why it is safe to open and the user and recipient routes
 * beside it are not.
 */
const FULL_ACCESS_OPEN = new Map([['/calculations', new Set(['GET'])]])

admin.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' })
  if (req.user.role === 'admin') return next()

  // A full-access department reads the handful of GET routes named above.
  const open = FULL_ACCESS_OPEN.get(req.path)
  if (open?.has(req.method) && seesEverything(req.user)) return next()

  // Path first, then the grant. An account without the page never reaches the
  // grant lookup, and a path not on the list is refused whatever it holds.
  const methods = PLAN_OPEN.get(req.path)
  if (!methods || !methods.has(req.method)) {
    return res.status(403).json({ error: 'Not allowed' })
  }

  /*
   * `maySeeSalesPlan`, not `allowedPages(...).includes('sales-plan')`.
   *
   * The page list falls through to EVERY report page for an unrestricted
   * account, so testing it here would have opened the plan — reads and writes —
   * to Marketing, Management and any account with no department set. Access to
   * this one page has to be granted on purpose; see the note on the helper.
   */
  if (maySeeSalesPlan(req.user)) return next()
  return res.status(403).json({ error: 'Not allowed' })
})

const ROLES = ['admin', 'stakeholder', 'store', 'viewer']
const STATUSES = ['pending', 'active', 'suspended', 'disabled']


const handle = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next)

/**
 * Every change an admin makes is recorded, so the trail exists from day one.
 *
 * Not awaited by its callers: an audit row that cannot be written must not turn
 * a change that did happen into an error. A failure is logged instead.
 */
function audit(actorId, action, target, detail) {
  /*
   * MIRRORED TO SNOWFLAKE TOO, from 28 Nov 2026.
   *
   * Done inside this helper rather than at the twenty call sites, so an
   * administrative action that is audited is recorded in both places by
   * construction and a new route cannot be added to one and forgotten in the
   * other. The PGlite write below is untouched and still the trail the admin
   * page reads.
   *
   * The actor is looked up for its email and name: an admin action is rare -
   * a few a day - so one small read is nothing, and a usage table where half
   * the rows name a person and half carry a bare id is a table people have to
   * join before they can read it.
   */
  mirrorAudit(actorId, action, target, detail)
  fileWriteBehind('audit_log:insert', () =>
    fileRecordAudit({ actorUserId: actorId, action, target, detail })
  )

  if (!pgliteWrites()) return Promise.resolve()

  return pg
    .run(
      'INSERT INTO audit_log (actor_user_id, action, target, detail_json) VALUES (?, ?, ?, ?)',
      [actorId, action, target ?? null, detail ? JSON.stringify(detail) : null]
    )
    .catch((err) => console.warn(`  [admin] could not write an audit row (${err.message})`))
}

/** Which actions change what somebody is allowed to do. */
const CHANGES_ACCESS = /^user\.(create|update|delete)$/

async function mirrorAudit(actorId, action, target, detail) {
  if (!usageEnabled()) return
  try {
    const actor = actorId
      ? (readFromFiles() ? fileGetUser(actorId) : await pg.get('SELECT id, email, name, role, department FROM users WHERE id = ?', [actorId]))
      : null
    if (CHANGES_ACCESS.test(action)) {
      // Writes the event AND re-mirrors the access table, so the two cannot
      // disagree about who holds what.
      recordAccessChange({ actor, action, target, detail })
      return
    }
    logUsage({ type: EVENT.ADMIN, user: actor, action, target, detail, success: true })
  } catch {
    /* an audit mirror must never fail the change it is describing */
  }
}

async function scopesOf(userId) {
  if (readFromFiles()) {
    return fileGetScopes(userId).map(r => ({ brand: r.brand_code, location: r.location_id }))
  }
  const rows = await pg.all(
    'SELECT brand_code, location_id FROM user_scopes WHERE user_id = ? ORDER BY brand_code, location_id',
    [userId]
  )
  return rows.map((r) => ({ brand: r.brand_code, location: r.location_id }))
}

async function scopesByUser() {
  if (readFromFiles()) {
    const out = new Map()
    for (const s of fileGetAllScopes()) {
      if (!out.has(s.user_id)) out.set(s.user_id, [])
      out.get(s.user_id).push({ brand: s.brand_code, location: s.location_id })
    }
    return out
  }
  const rows = await pg.all(
    'SELECT user_id, brand_code, location_id FROM user_scopes ORDER BY brand_code, location_id'
  )
  const out = new Map()
  for (const r of rows) {
    if (!out.has(r.user_id)) out.set(r.user_id, [])
    out.get(r.user_id).push({ brand: r.brand_code, location: r.location_id })
  }
  return out
}

/**
 * Projection for anything sent to the client. Explicit field list rather than
 * a spread: `SELECT *` would carry password_hash out to the browser, and a
 * denylist only stays correct until someone adds a column.
 */
/**
 * A stored page grant, read back as a list.
 *
 * Held as JSON text rather than a table because it is a short fixed list read
 * whole every time and never joined on — a `user_pages` table would be three
 * queries and a migration to express what one column already says.
 *
 * Anything unparseable reads as "no grant", which falls back to the department
 * rule rather than to no access. A corrupt value should not lock somebody out.
 */
function parsePages(value) {
  if (!value) return null
  try {
    const list = JSON.parse(value)
    return Array.isArray(list) && list.length ? list.filter((p) => PAGE_IDS.includes(p)) : null
  } catch {
    return null
  }
}

/** The other direction, with the same rule: an empty grant is stored as none. */
function serialisePages(list) {
  if (!Array.isArray(list)) return null
  const valid = [...new Set(list.filter((p) => PAGE_IDS.includes(p)))]
  return valid.length ? JSON.stringify(valid) : null
}

function userRow(row, scopes = []) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    department: row.department ?? null,
    // The account's own page grant, or null where the department decides.
    pages: parsePages(row.pages),
    created_at: row.created_at,
    last_login_at: row.last_login_at,
    locked_until: row.locked_until,
    login_count: Number(row.login_count ?? 0),
    scopes,
  }
}

// ---------------------------------------------------------------- users

admin.get(
  '/users',
  handle(async (req, res) => {
    let rows
    if (readFromFiles()) {
      rows = fileGetAllUsers()
        .sort((a, b) => (b.status === 'pending' ? 1 : 0) - (a.status === 'pending' ? 1 : 0) || (b.created_at || '').localeCompare(a.created_at || ''))
      for (const r of rows) r.login_count = fileLoginCountForUser(r.id)
    } else {
      rows = await pg.all(
        `SELECT u.id, u.email, u.name, u.role, u.status, u.department, u.pages, u.created_at, u.last_login_at,
                u.locked_until,
                (SELECT COUNT(*) FROM login_events e
                  WHERE e.user_id = u.id AND e.success = 1) AS login_count
           FROM users u
          ORDER BY (u.status = 'pending') DESC, u.created_at DESC`
      )
    }
    const scopes = await scopesByUser()
    res.json({
      users: rows.map((r) => userRow(r, scopes.get(r.id) ?? [])),
      roles: ROLES,
      statuses: STATUSES,
      departments: DEPARTMENTS,
      // What a department restricts on its own, sent so the form can say so
      // while it is being filled in rather than after the account is made. One
      // Which pages a department is confined to, where that is not implied by
      // its production types — the form has to be able to say so either way.
      departmentPages: DEPARTMENT_PAGES,
      /*
       * Departments the form must NOT offer page, brand or branch pickers for.
       * Sent rather than hard-coded in the form, so the rule is stated once on
       * the server that enforces it.
       */
      pageOnlyDepartments: PAGE_ONLY_DEPARTMENTS,
      // Every page a grant may name, so the form offers exactly what the
      // server will accept rather than a list that has to be kept in step.
      pageIds: PAGE_IDS,
    })
  })
)

admin.post(
  '/users',
  handle(async (req, res) => {
    const email = String(req.body?.email ?? '').trim()
    const name = String(req.body?.name ?? '').trim()
    const role = String(req.body?.role ?? 'store')
    const status = String(req.body?.status ?? 'active')
    const department = req.body?.department ? String(req.body.department) : null
    const scopes = Array.isArray(req.body?.scopes) ? req.body.scopes : []

    if (!email.includes('@')) return res.status(400).json({ error: 'A valid email is required' })
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role' })
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status' })
    if (department && !isDepartment(department)) {
      return res.status(400).json({ error: 'Unknown department' })
    }
    const dupe = readFromFiles()
      ? fileGetUserByEmail(email)
      : await pg.get('SELECT 1 FROM users WHERE lower(email) = lower(?)', [email])
    if (dupe) {
      return res.status(409).json({ error: 'That email already has an account' })
    }

    /*
     * Created with no password, because there is nothing to sign in with one.
     *
     * The account is an entry in the access list: it says this address may sign
     * in with Microsoft, as this role, over these brands and branches. Handing
     * the admin a password to pass on was a credential to lose in a chat window
     * for a door that is no longer there.
     *
     * The column is NOT NULL, so it takes an unusable random value — not an
     * empty string, which would be a hash somebody could work back from, and
     * not a fixed placeholder, which would be the same unusable value on every
     * account everywhere.
     */
    // Nothing reads this column any more — there is no route that verifies a
    // password — but it is NOT NULL, so it takes a value nobody holds rather
    // than a blank or a placeholder repeated on every account.
    const unusable = await hashPassword(generatePassword())
    const pages = serialisePages(req.body?.pages)

    fileWriteBehind('users:create', () => {
      const u = fileCreateUser({ email, name, password_hash: unusable, role, status, department, pages, auth_provider: 'microsoft' })
      fileWriteScopes(u.id, scopes)
    })

    let row
    if (pgliteWrites()) {
      const { rows } = await pg.run(
        `INSERT INTO users (email, name, password_hash, role, status, department, pages, auth_provider)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'microsoft')
         RETURNING *`,
        [email, name, unusable, role, status, department, pages]
      )
      row = rows[0]
      await writeScopes(row.id, scopes)
    } else {
      row = fileGetUserByEmail(email)
    }

    audit(req.user.id, 'user.create', email, { role, status, department, scopes })
    res.status(201).json({ user: userRow(row, readFromFiles() ? fileGetScopes(row.id) : await scopesOf(row.id)) })
  })
)

admin.patch(
  '/users/:id',
  handle(async (req, res) => {
    const id = Number(req.params.id)
    const user = readFromFiles()
      ? fileGetUser(id)
      : await pg.get('SELECT * FROM users WHERE id = ?', [id])
    if (!user) return res.status(404).json({ error: 'No such user' })

    const patch = {}
    if (req.body?.name !== undefined) patch.name = String(req.body.name).trim()
    if (req.body?.role !== undefined) {
      if (!ROLES.includes(req.body.role)) return res.status(400).json({ error: 'Unknown role' })
      patch.role = req.body.role
    }
    if (req.body?.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Unknown status' })
      patch.status = req.body.status
    }
    if (req.body?.department !== undefined) {
      const d = req.body.department ? String(req.body.department) : null
      if (d && !isDepartment(d)) return res.status(400).json({ error: 'Unknown department' })
      patch.department = d
    }
    /*
     * An explicit grant, or null to hand the decision back to the department.
     *
     * Sent as an array to set it and as null to clear it; absent leaves it
     * alone, so a form that does not know about pages cannot wipe one.
     */
    if (req.body?.pages !== undefined) {
      patch.pages = req.body.pages === null ? null : serialisePages(req.body.pages)
    }

    // An admin must not be able to lock every admin out of the system.
    if ((patch.role && patch.role !== 'admin') || (patch.status && patch.status !== 'active')) {
      if (user.role === 'admin' && (await lastActiveAdmin(user.id))) {
        return res.status(409).json({ error: 'This is the last active admin — promote someone else first' })
      }
    }

    if (Object.keys(patch).length) {
      fileWriteBehind('users:update', () => fileUpdateUser(id, patch))
      if (pgliteWrites()) {
        const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ')
        await pg.run(`UPDATE users SET ${sets} WHERE id = ?`, [...Object.values(patch), id])
      }
    }
    if (Array.isArray(req.body?.scopes)) {
      fileWriteBehind('users:writeScopes', () => fileWriteScopes(id, req.body.scopes))
      if (pgliteWrites()) await writeScopes(id, req.body.scopes)
    }

    // Losing access should take effect now, not whenever the session expires.
    if (patch.status && patch.status !== 'active') await revokeAllForUser(id)
    /*
     * A narrowed grant takes effect on the next request, not the next sign-in.
     *
     * The session carries the account's row, and the rail is built from what
     * the session says — so without this, taking a page away left it open until
     * the reader happened to sign out. Both the page list and the department it
     * can be derived from are reloaded, so either one changing is enough.
     */
    if (
      patch.pages !== undefined ||
      patch.department !== undefined ||
      // A demotion is an access change like any other. Without this, an admin
      // moved down to Viewer kept an admin's shell — including the Admin tab —
      // until they happened to sign out.
      patch.role !== undefined
    ) {
      await revokeAllForUser(id)
    }

    audit(req.user.id, 'user.update', user.email, { ...patch, scopes: req.body?.scopes })
    const fresh = readFromFiles()
      ? fileGetUser(id)
      : await pg.get('SELECT * FROM users WHERE id = ?', [id])
    res.json({ user: userRow(fresh, readFromFiles() ? fileGetScopes(id) : await scopesOf(id)) })
  })
)

/*
 * Resetting a password was removed with password sign-in itself — asked for on
 * 26 Aug 2026. An account that cannot get in is a question for the tenant, not
 * for this app: check the person exists in Entra, then check their row here is
 * active and has the brands and branches they need.
 */


/**
 * Every figure the app shows, and the expression behind it.
 *
 * A read of a static catalogue, so it costs nothing and cannot be out of step
 * with a model that has since been refreshed — it describes what this app
 * sends and computes, which is the thing somebody troubleshooting a number
 * actually needs to see.
 */
admin.get(
  '/calculations',
  handle(async (req, res) => res.json(calculationsPayload()))
)

admin.delete(
  '/users/:id',
  handle(async (req, res) => {
    const id = Number(req.params.id)
    const user = readFromFiles()
      ? fileGetUser(id)
      : await pg.get('SELECT email, role FROM users WHERE id = ?', [id])
    if (!user) return res.status(404).json({ error: 'No such user' })
    if (id === req.user.id) return res.status(409).json({ error: 'You cannot delete your own account' })
    if (user.role === 'admin' && (await lastActiveAdmin(id))) {
      return res.status(409).json({ error: 'This is the last active admin' })
    }

    fileWriteBehind('users:delete', () => fileDeleteUser(id))
    if (pgliteWrites()) await pg.run('DELETE FROM users WHERE id = ?', [id])
    audit(req.user.id, 'user.delete', user.email, null)
    res.json({ ok: true })
  })
)

async function lastActiveAdmin(excludingId) {
  if (readFromFiles()) {
    const n = fileGetAllUsers().filter(u => u.role === 'admin' && u.status === 'active' && u.id !== excludingId).length
    return n === 0
  }
  const { n } = await pg.get(
    `SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND status = 'active' AND id != ?`,
    [excludingId]
  )
  return n === 0
}

/** Scopes are replaced wholesale — simpler to reason about than diffing rows. */
async function writeScopes(userId, scopes) {
  await pg.run('DELETE FROM user_scopes WHERE user_id = ?', [userId])
  for (const s of scopes) {
    const brand = s?.brand ? String(s.brand) : null
    const location = s?.location ? String(s.location) : null
    if (!brand && !location) continue
    await pg.run('INSERT INTO user_scopes (user_id, brand_code, location_id) VALUES (?, ?, ?)', [
      userId,
      brand,
      location,
    ])
  }
}

// ------------------------------------------------------------ analytics

admin.get(
  '/analytics',
  handle(async (req, res) => {
    const days = Math.min(180, Math.max(7, Number(req.query.days) || 30))

    const sinceDate = new Date(Date.now() - days * 86_400_000)
    const sinceStr = sinceDate.toISOString().slice(0, 19).replace('T', ' ')

    const since = `${days} days`
    const SINCE = "to_char(now() - ?::interval, 'YYYY-MM-DD HH24:MI:SS')"

    let totals
    if (readFromFiles()) {
      const allUsers = fileGetAllUsers()
      totals = {
        total: allUsers.length,
        active: allUsers.filter(u => u.status === 'active').length,
        pending: allUsers.filter(u => u.status === 'pending').length,
        inactive: allUsers.filter(u => u.status === 'suspended' || u.status === 'disabled').length,
        seen_recently: allUsers.filter(u => u.last_login_at && u.last_login_at >= sinceStr).length,
        never_signed_in: allUsers.filter(u => !u.last_login_at).length,
      }
    } else {
      totals = await pg.get(
        `SELECT
           COUNT(*)::int                                                            AS total,
           SUM(CASE WHEN status = 'active'  THEN 1 ELSE 0 END)::int                 AS active,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END)::int                 AS pending,
           SUM(CASE WHEN status IN ('suspended','disabled') THEN 1 ELSE 0 END)::int AS inactive,
           SUM(CASE WHEN last_login_at >= ${SINCE} THEN 1 ELSE 0 END)::int          AS seen_recently,
           SUM(CASE WHEN last_login_at IS NULL THEN 1 ELSE 0 END)::int              AS never_signed_in
         FROM users`,
        [since]
      )
    }

    let daily, failures, byRole, byBrand, byLocation, byDepartment, recent

    if (readFromFiles()) {
      daily = fileLoginDaily(sinceStr)
      failures = fileLoginFailures(sinceStr)

      const allUsers = fileGetAllUsers()
      const allScopes = fileGetAllScopes()

      const events = fileLoginsByUserIds(allUsers.map(u => u.id), sinceStr)
      const loginsByUser = new Map()
      for (const e of events) {
        loginsByUser.set(e.user_id, (loginsByUser.get(e.user_id) || 0) + 1)
      }

      const roleMap = new Map()
      for (const u of allUsers) {
        if (!roleMap.has(u.role)) roleMap.set(u.role, { role: u.role, users: 0, logins: 0 })
        const r = roleMap.get(u.role)
        r.users++
        r.logins += loginsByUser.get(u.id) || 0
      }
      byRole = [...roleMap.values()].sort((a, b) => a.role.localeCompare(b.role))

      const brandMap = new Map()
      for (const s of allScopes.filter(s => s.brand_code)) {
        if (!brandMap.has(s.brand_code)) brandMap.set(s.brand_code, { userIds: new Set(), logins: 0 })
        const b = brandMap.get(s.brand_code)
        b.userIds.add(s.user_id)
        b.logins += loginsByUser.get(s.user_id) || 0
      }
      const labels = new Map(config.brands.map((b) => [b.code, b.label]))
      byBrand = [...brandMap.entries()]
        .map(([brand, v]) => ({ brand, users: v.userIds.size, logins: v.logins, label: labels.get(brand) ?? brand }))
        .sort((a, b) => b.logins - a.logins || b.users - a.users)

      const locMap = new Map()
      for (const s of allScopes.filter(s => s.location_id)) {
        if (!locMap.has(s.location_id)) locMap.set(s.location_id, { userIds: new Set(), logins: 0 })
        const l = locMap.get(s.location_id)
        l.userIds.add(s.user_id)
        l.logins += loginsByUser.get(s.user_id) || 0
      }
      byLocation = [...locMap.entries()]
        .map(([location, v]) => ({ location, users: v.userIds.size, logins: v.logins }))
        .sort((a, b) => b.logins - a.logins || b.users - a.users)
        .slice(0, 20)

      const deptMap = new Map()
      for (const u of allUsers) {
        const dept = u.department || 'Not set'
        if (!deptMap.has(dept)) deptMap.set(dept, { userIds: new Set(), logins: 0 })
        const d = deptMap.get(dept)
        d.userIds.add(u.id)
        d.logins += loginsByUser.get(u.id) || 0
      }
      byDepartment = [...deptMap.entries()]
        .map(([department, v]) => ({ department, users: v.userIds.size, logins: v.logins }))
        .sort((a, b) => b.logins - a.logins || b.users - a.users)

      const recentRaw = fileRecentLogins(50)
      const nameMap = new Map(allUsers.map(u => [u.id, u]))
      recent = recentRaw.map(e => ({
        created_at: e.created_at, email_attempted: e.email_attempted,
        success: e.success, reason: e.reason, ip: e.ip,
        name: nameMap.get(e.user_id)?.name ?? null,
        role: nameMap.get(e.user_id)?.role ?? null,
      }))
    } else {
      const DAY = 'substr(created_at, 1, 10)'

      daily = await pg.all(
        `SELECT ${DAY} AS day,
                COUNT(*)::int AS logins,
                COUNT(DISTINCT user_id)::int AS users
           FROM login_events
          WHERE success = 1 AND created_at >= ${SINCE}
          GROUP BY ${DAY} ORDER BY day`,
        [since]
      )

      failures = await pg.all(
        `SELECT ${DAY} AS day, COUNT(*)::int AS failures
           FROM login_events
          WHERE success = 0 AND created_at >= ${SINCE}
          GROUP BY ${DAY} ORDER BY day`,
        [since]
      )

      byRole = await pg.all(
        `SELECT u.role,
                COUNT(DISTINCT u.id)::int AS users,
                COUNT(e.id)::int          AS logins
           FROM users u
           LEFT JOIN login_events e
                  ON e.user_id = u.id AND e.success = 1 AND e.created_at >= ${SINCE}
          GROUP BY u.role ORDER BY u.role`,
        [since]
      )

      const brandRows = await pg.all(
        `SELECT g.brand_code AS brand,
                COUNT(DISTINCT g.user_id)::int AS users,
                COUNT(e.id)::int               AS logins
           FROM (SELECT DISTINCT user_id, brand_code FROM user_scopes
                  WHERE brand_code IS NOT NULL) g
           LEFT JOIN login_events e
                  ON e.user_id = g.user_id AND e.success = 1 AND e.created_at >= ${SINCE}
          GROUP BY g.brand_code
          ORDER BY logins DESC, users DESC`,
        [since]
      )
      const labels = new Map(config.brands.map((b) => [b.code, b.label]))
      byBrand = brandRows.map((r) => ({ ...r, label: labels.get(r.brand) ?? r.brand }))

      byLocation = await pg.all(
        `SELECT g.location_id AS location,
                COUNT(DISTINCT g.user_id)::int AS users,
                COUNT(e.id)::int               AS logins
           FROM (SELECT DISTINCT user_id, location_id FROM user_scopes
                  WHERE location_id IS NOT NULL) g
           LEFT JOIN login_events e
                  ON e.user_id = g.user_id AND e.success = 1 AND e.created_at >= ${SINCE}
          GROUP BY g.location_id
          ORDER BY logins DESC, users DESC
          LIMIT 20`,
        [since]
      )

      byDepartment = await pg.all(
        `SELECT COALESCE(u.department, 'Not set') AS department,
                COUNT(DISTINCT u.id)::int AS users,
                COUNT(e.id)::int          AS logins
           FROM users u
           LEFT JOIN login_events e
                  ON e.user_id = u.id AND e.success = 1 AND e.created_at >= ${SINCE}
          GROUP BY COALESCE(u.department, 'Not set')
          ORDER BY logins DESC, users DESC`,
        [since]
      )

      recent = await pg.all(
        `SELECT e.created_at, e.email_attempted, e.success, e.reason, e.ip, u.name, u.role
           FROM login_events e
           LEFT JOIN users u ON u.id = e.user_id
          ORDER BY e.id DESC LIMIT 50`
      )
    }

    res.json({ days, totals, daily, failures, byRole, byBrand, byLocation, byDepartment, recent })
  })
)

// ---------------------------------------------------------------- audit

admin.get(
  '/audit',
  handle(async (req, res) => {
    let rows
    if (readFromFiles()) {
      const raw = fileRecentAudit(200)
      const actorIds = [...new Set(raw.map(r => r.actor_user_id).filter(Boolean))]
      const userMap = new Map()
      if (actorIds.length) {
        if (readFromFiles()) {
          for (const id of actorIds) {
            const u = fileGetUser(id)
            if (u) userMap.set(u.id, u.email)
          }
        } else {
          const users = await pg.all(`SELECT id, email FROM users WHERE id IN (${actorIds.join(',')})`)
          for (const u of users) userMap.set(u.id, u.email)
        }
      }
      rows = raw.map(r => ({ ...r, actor: userMap.get(r.actor_user_id) ?? null }))
    } else {
      rows = await pg.all(
        `SELECT a.created_at, a.action, a.target, a.detail_json, u.email AS actor
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
          ORDER BY a.id DESC LIMIT 200`
      )
    }
    res.json({ entries: rows })
  })
)

// ------------------------------------------------------------- insights

/**
 * The morning digest. Findings are computed on a schedule rather than per
 * request so that the message stays the same all morning — an alert that
 * changes wording every time the page is refreshed is one nobody trusts.
 */
admin.get(
  '/insights',
  handle(async (req, res) => {
    const day = req.query.day ? String(req.query.day) : null
    const digest = day ? await digestFor(day) : await latestDigest()
    const row = digest
      ? (readFromFiles() ? fileDigestRow(digest.day) : await pg.get('SELECT acked_by, acked_at FROM digests WHERE day = ?', [digest.day]))
      : null
    const ackedBy = row?.acked_by
      ? (readFromFiles() ? fileGetUser(row.acked_by) : await pg.get('SELECT email, name FROM users WHERE id = ?', [row.acked_by]))
      : null

    res.json({
      digest,
      today: today(),
      stale: digest ? digest.day !== today() : true,
      acknowledged: row?.acked_at ? { at: row.acked_at, by: ackedBy?.name || ackedBy?.email } : null,
      history: await recentDigests(),
    })
  })
)

/** Rebuild now. Slow by nature — it walks every brand — so it is explicit. */
admin.post(
  '/insights/run',
  handle(async (req, res) => {
    const digest = await buildDigest({ reason: `manual:${req.user.email}` })
    audit(req.user.id, 'digest.run', digest.day, { counts: digest.counts })
    res.json({ digest, today: today(), stale: false, acknowledged: null, history: await recentDigests() })
  })
)

/** Marks the day's findings as seen, so tomorrow's digest reads as new. */
admin.post(
  '/insights/ack',
  handle(async (req, res) => {
    const day = String(req.body?.day || today())
    fileWriteBehind('digests:ack', () => fileAckDigest(day, req.user.id))

    let changes = 1
    if (pgliteWrites()) {
      const result = await pg.run(
        `UPDATE digests SET acked_by = ?, acked_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE day = ?`,
        [req.user.id, day]
      )
      changes = result.changes
    }
    if (!changes) return res.status(404).json({ error: 'No digest for that day' })
    audit(req.user.id, 'digest.ack', day, null)
    res.json({ ok: true })
  })
)

// --------------------------------------------------------------- alerts

/**
 * Faults, as opposed to forecast findings. Kept separate from the digest
 * because they are cleared by fixing something, not by reading them.
 */
admin.get(
  '/alerts',
  handle(async (req, res) => {
    res.json({ open: await openAlerts(), resolved: await recentlyResolved(), sources: SOURCES })
  })
)

admin.post(
  '/alerts/:id/resolve',
  handle(async (req, res) => {
    const changed = await resolve(Number(req.params.id), req.user.id)
    if (!changed) return res.status(404).json({ error: 'No open alert with that id' })
    audit(req.user.id, 'alert.resolve', req.params.id, null)
    res.json({ open: await openAlerts(), resolved: await recentlyResolved(), sources: SOURCES })
  })
)

admin.post(
  '/alerts/resolve-all',
  handle(async (req, res) => {
    const changed = await resolveAll(req.user.id)
    audit(req.user.id, 'alert.resolve_all', null, { changed })
    res.json({ open: await openAlerts(), resolved: await recentlyResolved(), sources: SOURCES, changed })
  })
)

// ---------------------------------------------------------------- email

/**
 * Who is due to receive what, without sending anything. Answers the question an
 * admin actually has before turning this on: "who is this going to reach?"
 */
admin.get(
  '/email/recipients',
  handle(async (req, res) => {
    res.json({
      recipients: await listRecipients(),
      reports: REPORTS,
      departments: DEPARTMENTS,
      brands: config.brands.map(({ code, label }) => ({ code, label })),
      mailbox: config.mail.from,
      testTo: config.mail.testTo,
      enabled: config.mail.enabled,
      hour: config.mail.hour,
      log: await sendLog(50),
      summary: await sendSummary(),
    })
  })
)

/**
 * A spreadsheet of recipients, read but not written.
 *
 * Two steps on purpose: this returns what the file would do, and nothing
 * happens until the same file comes back with `commit`. Sixty addresses is
 * exactly the size of mistake that should be visible before it is made.
 */
admin.post(
  '/email/recipients/import',
  handle(async (req, res) => {
    const text = String(req.body?.text ?? '')
    if (!text.trim()) return res.status(400).json({ error: 'Nothing to import — the file is empty.' })

    const plan = await planImport(text)
    if (plan.error) return res.status(400).json({ error: plan.error })

    if (!req.body?.commit) {
      return res.json({ ...plan, committed: false })
    }

    const usable = plan.entries.filter((e) => e.action !== 'unchanged')
    const counts = applyImport(plan.entries, req.user.id)
    audit(req.user.id, 'email.recipient.import', `${usable.length} recipients`, counts)
    res.json({ ...plan, committed: true, counts, recipients: await listRecipients() })
  })
)

/* ------------------------------------------------- sales for a brand ---- */

/**
 * Daily sales for a brand that has no semantic model behind it.
 *
 * Forevermore is the case: its warehouse outbound is already in the system and
 * correctly coded, but with no forecast model its sales were absent from the
 * all-brands total — which is the denominator its own outbound is measured
 * against. The numbers come from a spreadsheet because that is where they live.
 *
 * Two steps, the same as the recipient import above and for the same reason:
 * this says what the file would do, and nothing is written until the same file
 * comes back with `commit`. A sales import lands on dates, and a date column
 * read the wrong way round is the kind of mistake that balances perfectly and
 * is still completely wrong.
 */
admin.get(
  '/sales/imported',
  handle(async (req, res) => {
    const brand = String(req.query?.brand ?? 'FM').trim()
    const model = config.salesOnly.find((b) => b.code.toUpperCase() === brand.toUpperCase()) ?? null
    res.json({
      brand,
      loaded: await importedSales(brand),
      // Which of the two ways these sales arrive, so the screen can stop
      // offering a manual import for a brand that refreshes itself.
      source: model ? 'model' : 'file',
      model: model ? { label: model.label, datasetId: model.datasetId } : null,
    })
  })
)

/**
 * Pull a sales-only brand now, rather than waiting for the next refresh.
 *
 * The point at which somebody needs this is the moment they publish the model:
 * without it, "did the table come through, and did it find the right columns?"
 * is a question you wait an hour to answer.
 */
admin.post(
  '/sales/refresh',
  handle(async (req, res) => {
    if (!config.salesOnly.length) {
      return res.status(400).json({
        error: 'No sales-only brands are configured. Set PBI_SALES_ONLY to CODE|Label|datasetId.',
      })
    }
    forgetSalesSchema()
    const results = await refreshAllSalesOnly()
    forgetConstants()
    audit(req.user.id, 'sales.refresh', results.map((r) => r.brand).join(', '), { results })
    const brand = String(req.body?.brand ?? config.salesOnly[0].code)
    res.json({ results, loaded: await importedSales(brand) })
  })
)

admin.post(
  '/sales/import',
  handle(async (req, res) => {
    const brand = String(req.body?.brand ?? '').trim().toUpperCase()
    const text = String(req.body?.text ?? '')
    if (!brand) return res.status(400).json({ error: 'Which brand are these sales for?' })
    if (!text.trim()) return res.status(400).json({ error: 'Nothing to import — the file is empty.' })

    /*
     * Not a brand that has its own model.
     *
     * Those are refreshed from Power BI, and the extract would overwrite an
     * import on its next run — so accepting one here would look like it worked
     * and quietly undo itself hours later.
     */
    if (config.brands.some((b) => b.code.toUpperCase() === brand)) {
      return res.status(400).json({
        error: `${brand} has its own Power BI model, so its sales come from the extract. Importing them here would be overwritten on the next refresh.`,
      })
    }

    const plan = parseSalesCsv(text)
    if (plan.error) return res.status(400).json({ error: plan.error })
    if (!plan.rows.length) {
      return res.status(400).json({ error: 'No usable rows were found in the file.' })
    }

    const preview = {
      brand,
      rows: plan.rows.length,
      from: plan.rows[0].date,
      to: plan.rows[plan.rows.length - 1].date,
      actual: plan.rows.reduce((s, r) => s + r.actual, 0),
      forecast: plan.rows.reduce((s, r) => s + r.forecast, 0),
      locations: [...new Set(plan.rows.map((r) => r.location))],
      skipped: plan.skipped,
      dateWarning: plan.dateWarning,
      missingForecast: plan.missingForecast,
      sample: plan.rows.slice(0, 5),
    }

    if (!req.body?.commit) return res.json({ ...preview, committed: false })

    const written = await importSales(brand, plan.rows)
    /*
     * The rate is an average over whole months of these very sales, held for
     * the life of the process. Without this the import lands and every figure
     * derived from it keeps using the totals from before it.
     */
    forgetConstants()
    audit(req.user.id, 'sales.import', brand, {
      rows: written.written,
      from: written.from,
      to: written.to,
    })
    res.json({ ...preview, committed: true, written, loaded: await importedSales(brand) })
  })
)

/** The file to start from. */
admin.get(
  '/email/recipients/template',
  handle((req, res) => {
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="recipients-template.csv"')
    res.send(templateCsv())
  })
)

admin.post(
  '/email/recipients',
  handle(async (req, res) => {
    const email = String(req.body?.email ?? '').trim()
    const report = String(req.body?.report ?? '')
    if (!email.includes('@')) return res.status(400).json({ error: 'A valid email is required' })
    if (!REPORTS[report]) return res.status(400).json({ error: 'Unknown report' })
    const department = req.body?.department ? String(req.body.department) : null
    if (department && !isDepartment(department)) {
      return res.status(400).json({ error: 'Unknown department' })
    }

    try {
      const id = await createRecipient(
        {
          email,
          name: req.body?.name,
          report,
          department,
          brands: req.body?.brands,
          locations: req.body?.locations,
          active: req.body?.active !== false,
        },
        req.user.id
      )
      audit(req.user.id, 'email.recipient.create', email, { report, department })
      res.status(201).json({ id, recipients: await listRecipients() })
    } catch (err) {
      // The unique index is the guard against the same person being added to
      // the same report twice and getting two copies every morning.
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'That address already receives this report' })
      }
      throw err
    }
  })
)

admin.patch(
  '/email/recipients/:id',
  handle(async (req, res) => {
    const updated = await updateRecipient(Number(req.params.id), req.body ?? {})
    if (!updated) return res.status(404).json({ error: 'No such recipient' })
    audit(req.user.id, 'email.recipient.update', updated.email, req.body)
    res.json({ recipient: updated, recipients: await listRecipients() })
  })
)

/**
 * Every recipient on or off at once.
 *
 * The switch a person reaches for before a test send: it stops the morning
 * without dismantling the list.
 */
admin.post(
  '/email/recipients/active',
  handle(async (req, res) => {
    const active = req.body?.active === true
    const changed = await setAllActive(active)
    audit(req.user.id, active ? 'email.recipients.resume_all' : 'email.recipients.pause_all', null, { changed })
    res.json({ changed, recipients: await listRecipients() })
  })
)

admin.delete(
  '/email/recipients/:id',
  handle(async (req, res) => {
    if (!(await deleteRecipient(Number(req.params.id)))) {
      return res.status(404).json({ error: 'No such recipient' })
    }
    audit(req.user.id, 'email.recipient.delete', req.params.id, null)
    res.json({ recipients: await listRecipients() })
  })
)

/** Checks the mailbox and the Mail.Send permission are actually usable. */
admin.get(
  '/email/check',
  handle(async (req, res) => {
    // Checks whichever route is actually selected, not Graph regardless.
    // Telling somebody who has chosen Power Automate that they need a tenant
    // administrator's consent sends them to ask for something they do not need.
    const state = await verifyTransport()
    res.json({
      ok: Boolean(state.ok),
      error: state.ok ? null : state.detail || `Not configured: ${(state.missing ?? []).join(', ')}`,
      transport: state.transport,
    })
  })
)

/**
 * Renders one recipient's report and returns it, sending nothing. This is how
 * you find out the email is wrong before sixty branches do.
 */
admin.get(
  '/email/preview/:userId',
  handle(async (req, res) => {
    const person = (await dueRecipients()).find((p) => p.id === Number(req.params.userId))
    if (!person) return res.status(404).json({ error: 'Not a report recipient' })
    if (person.skip) return res.status(409).json({ error: person.skip })

    const messages = await buildForRecipient(person, await latestDigest())
    if (!messages?.length) return res.status(409).json({ error: 'Nothing to report for tomorrow' })

    if (req.query.html === '1') {
      res.type('html').send(messages[0].html)
      return
    }
    res.json({
      recipient: { email: person.email, report: person.report },
      messages: messages.map((m) => ({ subject: m.subject, meta: m.meta, html: m.html })),
    })
  })
)

/** Sends now. `dryRun` builds without sending; `userId` limits it to one person. */
admin.post(
  '/email/send',
  handle(async (req, res) => {
    const dryRun = Boolean(req.body?.dryRun)
    const onlyUserId = req.body?.userId ?? null
    const run = await sendDailyReports({
      dryRun,
      onlyUserId,
      reason: `manual:${req.user.email}`,
    })
    audit(req.user.id, dryRun ? 'email.dry_run' : 'email.send', onlyUserId ? String(onlyUserId) : 'all', run.counts)
    res.json({ run, log: await sendLog(50), summary: await sendSummary() })
  })
)

// --------------------------------------------------------- model review

/**
 * How the forecast is built, brand by brand — problems in the measures and in
 * the shape of the data, with the change that would fix each one.
 *
 * Cached for an hour: it is nine heavy queries and the answer is about the
 * model's design, which does not change between page loads.
 */
let reviewCache = null

/*
 * The non-recipe forecast, cached.
 *
 * It reads two months of sales from every brand's model and a month of
 * outbound from the warehouse, so it costs a couple of dozen queries and takes
 * a while. The answer only changes when a month closes, so an hour is a
 * generous refresh and ?refresh=1 forces one.
 */
let nonRecipeCache = null

admin.get(
  '/non-recipe-forecast',
  handle(async (req, res) => {
    const fresh = req.query.refresh === '1'
    if (!fresh && nonRecipeCache && nonRecipeCache.expires > Date.now()) {
      return res.json(nonRecipeCache.payload)
    }
    const payload = await nonRecipeForecast()
    nonRecipeCache = { payload, expires: Date.now() + 60 * 60_000 }
    res.json(payload)
  })
)

admin.get(
  '/model-review',
  handle(async (req, res) => {
    const fresh = req.query.refresh === '1'
    if (!fresh && reviewCache && reviewCache.expires > Date.now()) {
      return res.json(reviewCache.payload)
    }

    const digest = latestDigest()
    const window =
      digest?.windows?.[0]?.from && digest?.windows?.[0]?.to
        ? { from: digest.windows[0].from, to: digest.windows[0].to }
        : (() => {
            const to = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
            const from = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
            return { from, to }
          })()

    const review = await reviewModels(window)
    const payload = { window, ...review, generatedAt: new Date().toISOString() }
    reviewCache = { payload, expires: Date.now() + 60 * 60_000 }
    res.json(payload)
  })
)


/* ------------------------------------------------- the sending mailbox --- */

/**
 * Which way mail leaves, and whether it is ready to.
 *
 * The delegated route exists because the application permission needs a tenant
 * administrator and that consent has not been granted. This one the sending
 * mailbox grants for itself, which is the whole point of it.
 */
admin.get(
  '/email/transport',
  handle(async (req, res) => {
    // The spread goes first. Graph's own check reports the mailbox it would
    // send *as*, which is not the same thing as a mailbox somebody has
    // connected — letting it land last made an unconnected app claim one.
    res.json({
      ...(await verifyTransport()),
      transport: transportName(),
      connectedMailbox: await connectedMailbox(),
    })
  })
)

/**
 * The local copy, and a way to fill it.
 *
 * A fresh deployment starts with an empty copy, and until it is filled every
 * page goes live to Power BI — which is the difference between the Products
 * page answering in a fifth of a second and in a minute. The schedule fills it
 * on its own, but somebody standing in front of a slow deployment should not
 * have to wait for a timer they cannot see.
 */
admin.get(
  '/cube',
  handle(async (req, res) => {
    res.json(await cubeState())
  })
)

admin.post(
  '/cube/backfill',
  handle(async (req, res) => {
    const state = await cubeState()
    if (state.running) return res.status(409).json({ error: 'A refresh is already running' })
    audit(req.user.id, 'cube.backfill', null, null)
    // Deliberately not awaited: it walks every brand one branch at a time and
    // takes minutes. The page polls /cube to watch it fill.
    runBackfill()
    res.json({ started: true })
  })
)

/**
 * Fill the warehouse outbound history, on demand.
 *
 * `cube_outbound_monthly` is what the warehouse constant measures its rate
 * over, and until 1 Oct 2026 the only thing that filled it was the nightly
 * chain at `CUBE_BACKFILL_HOUR`. On a newly set-up deployment that left WH
 * forecast and WH ACC% blank on every row until two in the morning, with
 * nothing on screen saying why: outbound in the window comes from
 * `cube_outbound_daily` and keeps working, so it reads as one broken column
 * rather than one unfilled table.
 *
 * Admin only, by the guard at the top of this router - not opened to the stock
 * departments like the Sales Plan is, because this one WRITES to the copy every
 * page reads.
 *
 * Started, not awaited, exactly as the backfill above: it reads a year of
 * outbound for every brand and takes minutes, which no request should hold
 * open. The panel polls /cube and reports what happened.
 *
 * Nothing calls this on its own. It is not on the hourly task, not on startup,
 * and not reached by any page - the nightly chain still runs it as before.
 */
admin.post(
  '/cube/outbound',
  handle(async (req, res) => {
    const state = await cubeState()
    if (state.running) return res.status(409).json({ error: 'A refresh is already running' })
    audit(req.user.id, 'cube.outbound', null, null)
    runOutbound()
    res.json({ started: true })
  })
)

/**
 * Refill the sales table for every brand, without a whole backfill.
 *
 * The constant divides by sales value, and those columns start empty on an
 * existing database — so this is what turns the warehouse forecast back on
 * after the change of basis. One query per brand rather than the branch-by-
 * branch walk a full backfill does.
 */
admin.post(
  '/cube/sales-values',
  handle(async (req, res) => {
    const state = await cubeState()
    if (state.running) return res.status(409).json({ error: 'A refresh is already running' })
    const results = await refreshSalesValues()
    audit(req.user.id, 'cube.sales-values', null, { results })
    res.json({ results })
  })
)

/** Where to send the browser to connect the sending mailbox. */
admin.get(
  '/email/mailbox/connect',
  handle(async (req, res) => {
    res.json(await beginConnect())
  })
)

admin.post(
  '/email/mailbox/disconnect',
  handle(async (req, res) => {
    await disconnectMailbox()
    res.json({ ok: true })
  })
)


/**
 * Brand sales for a year the models do not reach.
 *
 * The forecast models end on 31 Dec 2026, so a 2027 figure cannot be read from
 * anywhere and has to be typed. Only the figure is stored; the product and
 * article quantities it implies are worked out on read - see
 * `insights/salesPlan.js` for why that is not the same as generating rows.
 *
 * `loadCoverage()` is re-run after every write because it is what widens each
 * brand's calendar to include a planned year. Without it the date picker would
 * still stop at 31 Dec 2026 and the new figure would be unreachable.
 */
/*
 * Re-read every brand's seasonal shape for a year.
 *
 * Shapes are fetched once, when a figure is saved, because they change about as
 * often as a financial year does. This is the way to pick up a change without
 * re-saving nine figures — most usefully when a brand's plan-year Totalsale
 * gets populated upstream, which promotes it from the seasonal index to the
 * model's own forecast.
 */
admin.post(
  '/sales-plan/shapes',
  handle(async (req, res) => {
    const year = Number(req.body?.year) || (salesPlanBaseYear() ?? 0) + 1
    const results = await refreshPlanShapes(year)
    // The size alongside the shape: both halves of a plan are re-read from the
    // model by this one button, so a revision upstream needs no re-typing.
    const sizes = await refreshPlanSources(year)
    await loadSalesPlans()
    await loadCoverage()
    res.json({ year, results, sizes })
  })
)

/*
 * One brand's row on the plan page.
 *
 * Shared by the read and the save so the two cannot describe the same plan
 * differently — they returned identical shapes built twice before.
 *
 * `months` is what the target actually becomes once the shape has spread it,
 * and it is sent whether or not a figure is saved: with one, the twelve values;
 * without, the twelve shares on their own, so somebody can see the shape their
 * number is about to be spread by before they commit to it.
 */
function planRow(brand, year, entered, totals) {
  const plan = entered.get(`${brand.code}|${year}`) ?? null
  const base = totals.get(brand.code) ?? {
    total: 0,
    actual: null,
    actualTo: null,
    actualDays: 0,
    expectedDays: 0,
    actualComplete: false,
  }
  const baseTotal = base.total
  const shape = planShape(brand.code, year)
  const values = planMonthlyValues(brand.code, year)

  return {
    code: brand.code,
    label: brand.label ?? brand.code,
    /*
     * Both readings of the base year, and they are not interchangeable.
     *
     * `baseActual` is what the brand has actually sold and is what the page
     * shows. `baseTotal` is the Totalsale series - part forecast - and stays
     * because it is what the growth figure and the usability gate have always
     * meant, and what every scaling calculation divides by.
     */
    baseTotal,
    baseActual: base.actual,
    baseActualTo: base.actualTo,
    // Coverage, so a part-year sum is never shown as the year. See
    // `baseYearTotals` for the 74,647-against-4,258,610 case that made this
    // necessary.
    baseActualDays: base.actualDays,
    baseExpectedDays: base.expectedDays,
    baseActualComplete: base.actualComplete,
    value: plan?.value ?? null,
    ratio: plan?.ratio ?? null,
    /*
     * The model's own figure for the year, beside the typed target.
     *
     * `value` above is what somebody entered here and is this page's own
     * number. `forecastValue` is what the warehouse, product, mix and article
     * forecasts actually run on, and nothing on this page feeds it. Carried so
     * the page can show both and make the distinction visible - the two ran
     * 16-78% apart on 20 Oct 2026 with nothing on screen to say so.
     */
    forecastValue: plan?.forecastValue ?? null,
    forecastRatio: plan?.forecastRatio ?? null,
    forecastUsable: plan?.forecastUsable ?? false,
    updatedAt: plan?.updatedAt ?? null,
    updatedBy: plan?.updatedBy ?? null,
    /*
     * Two things are needed before a typed figure drives anything: a seasonal
     * shape, and some base-year sales to read a product mix from. Said here
     * rather than discovered as a blank column later.
     */
    usable: Boolean(shape) && baseTotal > 0,
    /*
     * Whether a figure can be TYPED, which is a lower bar than whether one
     * drives anything - and deliberately so.
     *
     * A shape is fetched when a figure is saved, so requiring one before
     * letting somebody type would deadlock: the box would be disabled until a
     * save that the disabled box prevents. Only the base-year sales are a real
     * precondition, because nothing can borrow a product mix without them.
     */
    canPlan: baseTotal > 0,
    hasShape: Boolean(shape),
    // 'forecast' - the plan year's own monthly forecast, which only MM has.
    // 'seasonal' - the brand's twelve monthly seasonal factors.
    shapeSource: shape?.source ?? null,
    shares: shape?.weights ?? null,
    months: values ?? null,
  }
}

/** The brands that are planned together rather than one at a time. */
const otherBrands = () => config.brands.filter((b) => !isMainPlanBrand(b.code))

/**
 * The Others bucket as one row, built from its members' rows.
 *
 * Every figure is a sum of the members, so the row says the same thing the
 * brands inside it say - there is no second calculation that could drift from
 * them. `members` travels with it so the page can show what the bucket holds
 * and how a target was divided.
 */
function othersRow(year, entered, totals) {
  const members = otherBrands().map((b) => planRow(b, year, entered, totals))
  const withValue = members.filter((m) => m.value !== null && m.value !== undefined)
  const withActual = members.filter((m) => m.baseActual !== null && m.baseActual !== undefined)
  const withMonths = members.filter((m) => Array.isArray(m.months))

  const months = withMonths.length
    ? Array.from({ length: 12 }, (_, i) => withMonths.reduce((n, m) => n + m.months[i], 0))
    : null
  const monthTotal = months ? months.reduce((n, v) => n + v, 0) : 0

  const baseTotal = members.reduce((n, m) => n + (Number(m.baseTotal) || 0), 0)
  const value = withValue.length ? withValue.reduce((n, m) => n + Number(m.value), 0) : null

  return {
    code: OTHERS_KEY,
    label: 'Others',
    isGroup: true,
    members: members.map((m) => ({
      code: m.code,
      label: m.label,
      value: m.value,
      baseTotal: m.baseTotal,
      shapeSource: m.shapeSource,
    })),
    baseTotal,
    baseActual: withActual.length ? withActual.reduce((n, m) => n + Number(m.baseActual), 0) : null,
    baseActualTo: members.map((m) => m.baseActualTo).filter(Boolean).sort().pop() ?? null,
    baseActualDays: Math.min(...members.map((m) => m.baseActualDays ?? 0)),
    baseExpectedDays: Math.max(...members.map((m) => m.baseExpectedDays ?? 0)),
    baseActualComplete: members.every((m) => m.baseActualComplete),
    value,
    // Growth for the bucket, against the same base its members use.
    ratio: value !== null && baseTotal > 0 ? value / baseTotal : null,
    updatedAt: members.map((m) => m.updatedAt).filter(Boolean).sort().pop() ?? null,
    updatedBy: withValue[0]?.updatedBy ?? null,
    usable: members.some((m) => m.usable),
    canPlan: baseTotal > 0,
    hasShape: members.some((m) => m.hasShape),
    // Each member keeps its own seasonality, so the bucket has no single
    // source. The months below are what those shapes add up to.
    shapeSource: withMonths.length ? 'group' : null,
    months,
    shares: months && monthTotal > 0 ? months.map((v) => v / monthTotal) : null,
  }
}

admin.get(
  '/sales-plan',
  handle(async (req, res) => {
    const totals = await baseYearTotals()
    const base = salesPlanBaseYear()
    const entered = new Map(salesPlans().map((p) => [`${p.brand}|${p.year}`, p]))
    const year = Number(req.query?.year) || (base ? base + 1 : null)

    res.json({
      baseYear: base,
      year,
      // Every brand, unchanged, for anything that wants the full list.
      brands: config.brands.map((b) => planRow(b, year, entered, totals)),
      // What the page puts an input box against: five brands and one bucket.
      groups: [
        ...MAIN_PLAN_BRANDS.map((code) => config.brands.find((b) => b.code === code))
          .filter(Boolean)
          .map((b) => planRow(b, year, entered, totals)),
        othersRow(year, entered, totals),
      ],
    })
  })
)

admin.post(
  '/sales-plan',
  handle(async (req, res) => {
    const brand = String(req.body?.brand ?? '').trim()
    const year = Number(req.body?.year)
    const raw = req.body?.value
    const blank = raw === null || raw === undefined || String(raw).trim() === ''

    if (brand !== OTHERS_KEY && !config.brands.some((b) => b.code === brand)) {
      return res.status(400).json({ error: 'That is not one of the configured brands.' })
    }

    /*
     * A figure against the bucket is divided and stored per brand.
     *
     * Split here, on the way in, rather than held as a group row and divided on
     * every read: everything downstream already works one brand at a time, and
     * this way not a line of it has to learn what a group is.
     */
    if (brand === OTHERS_KEY) {
      const members = otherBrands()
      const totalsNow = await baseYearTotals()
      try {
        if (blank) {
          for (const b of members) await clearSalesPlan(b.code, year)
        } else {
          const target = Number(String(raw).replace(/[,\s]/g, ''))
          if (!Number.isFinite(target) || target < 0) {
            return res.status(400).json({ error: 'The sales figure has to be a number, and not negative.' })
          }
          const weights = new Map(members.map((b) => [b.code, totalsNow.get(b.code)?.total ?? 0]))
          const split = splitAcrossBrands(target, weights)
          if (!split.size) {
            return res.status(400).json({
              error: 'None of the brands in Others has base-year sales, so a target cannot be divided across them.',
            })
          }
          for (const b of members) {
            const slice = split.get(b.code)
            // A member with no base-year sales gets no plan rather than a zero,
            // which would read as a deliberate forecast of nothing.
            if (!(slice > 0)) {
              await clearSalesPlan(b.code, year)
              continue
            }
            await ensurePlanShape(b.code, year)
            await ensurePlanSource(b.code, year)
            await saveSalesPlan(b.code, year, slice, req.user?.email ?? null)
          }
        }
        await loadCoverage()
      } catch (err) {
        return res.status(400).json({ error: err.message })
      }

      const totals = await baseYearTotals()
      const entered = new Map(salesPlans().map((p) => [`${p.brand}|${p.year}`, p]))
      return res.json({
        saved: true,
        baseYear: salesPlanBaseYear(),
        year,
        brands: config.brands.map((b) => planRow(b, year, entered, totals)),
        groups: [
          ...MAIN_PLAN_BRANDS.map((code) => config.brands.find((b) => b.code === code))
            .filter(Boolean)
            .map((b) => planRow(b, year, entered, totals)),
          othersRow(year, entered, totals),
        ],
      })
    }

    try {
      // An empty box means "remove the plan", which is how the existing figures
      // are put back: with no row, no code path behaves differently.
      if (raw === null || raw === undefined || String(raw).trim() === '') {
        await clearSalesPlan(brand, year)
      } else {
        /*
         * The shape before the figure.
         *
         * A target is only half a plan - it says how big the year is, and the
         * shape says when it happens. Fetching it here means typing a number
         * is the whole of the job, and `saveSalesPlan` re-reads both.
         */
        await ensurePlanShape(brand, year)
        await ensurePlanSource(brand, year)
        await saveSalesPlan(brand, year, Number(String(raw).replace(/[,\s]/g, '')), req.user?.email ?? null)
      }
      await loadCoverage()
    } catch (err) {
      return res.status(400).json({ error: err.message })
    }

    const totals = await baseYearTotals()
    const entered = new Map(salesPlans().map((p) => [`${p.brand}|${p.year}`, p]))
    res.json({
      saved: true,
      baseYear: salesPlanBaseYear(),
      year,
      brands: config.brands.map((b) => planRow(b, year, entered, totals)),
      groups: [
        ...MAIN_PLAN_BRANDS.map((code) => config.brands.find((b) => b.code === code))
          .filter(Boolean)
          .map((b) => planRow(b, year, entered, totals)),
        othersRow(year, entered, totals),
      ],
    })
  })
)


/**
 * The plan, exploded, for download.
 *
 * Both lists are read through the ordinary `productLevel` / `componentLevel`
 * paths, so a downloaded figure is the same number the pages show rather than a
 * second calculation that can drift from it. The plan year's rows are derived
 * by scaling the base year - see `insights/salesPlan.js`.
 *
 * Only brands with a figure saved for the year appear. A brand with no plan has
 * no plan-year forecast, and an empty row for it would read as a forecast of
 * nothing rather than as the absence of one.
 */
/*
 * The window to explode, whole year or one month of it.
 *
 * A month is what somebody ordering actually wants, and both paths below
 * already take a window - `planProductRows` sums the months it covers and the
 * article constant multiplies whatever planned sales the window carries. So
 * the month filter costs nothing beyond reading the parameter.
 */
const planYearWindow = (year, month = null) => {
  const m = Number(month)
  if (!(m >= 1 && m <= 12)) return { dateFrom: `${year}-01-01`, dateTo: `${year}-12-31` }
  const mm = String(m).padStart(2, '0')
  const last = new Date(Date.UTC(year, m, 0)).getUTCDate()
  return { dateFrom: `${year}-${mm}-01`, dateTo: `${year}-${mm}-${last}` }
}

/*
 * The brands to explode. Narrowed to one when asked, so the table and the sheet
 * it downloads are built from the same call and cannot disagree.
 */
const plannedBrands = (year, only = null) =>
  salesPlans()
    // `forecastUsable`, because these two routes explode `productLevel`, which
    // now runs on the model's figure. Listing a brand that has a typed target
    // but no model figure would show it here and then return nothing for it.
    .filter((p) => p.year === year && p.forecastUsable)
    .filter((p) => !only || p.brand === only)
    .map((p) => config.brands.find((b) => b.code === p.brand))
    .filter(Boolean)

admin.get(
  '/sales-plan/products',
  handle(async (req, res) => {
    const year = Number(req.query?.year) || (salesPlanBaseYear() ?? 0) + 1
    const f = planYearWindow(year, req.query?.month)
    const rows = []
    for (const brand of plannedBrands(year, req.query?.brand || null)) {
      const list = await productLevel(brand.code, { ...f, brand: brand.code }).catch(() => [])
      for (const r of list) {
        const qty = Number(r.Forecast_Qty) || 0
        if (qty <= 0) continue
        rows.push({
          brand: brand.code,
          plu: String(r.Clean_ItemID ?? ''),
          product: String(r.ProductName_Fixed_Option ?? ''),
          forecastQty: Math.round(qty * 100) / 100,
        })
      }
    }
    rows.sort((a, b) => a.brand.localeCompare(b.brand) || b.forecastQty - a.forecastQty)
    res.json({ year, rows })
  })
)

admin.get(
  '/sales-plan/articles',
  handle(async (req, res) => {
    const year = Number(req.query?.year) || (salesPlanBaseYear() ?? 0) + 1
    const f = planYearWindow(year, req.query?.month)

    /*
     * The plan's articles come from the warehouse's own history, not a recipe.
     *
     * Changed on 23 Sep 2026. This used to read `componentLevel`, which scales
     * the base year's recipe explosion — the path the recipe audit found we
     * could not reconcile, and which disagreed with the figure the plan is
     * built on by a factor of two.
     *
     * `flatConstant` asks for the six-month EQUAL-WEIGHT ratio rather than the
     * weighted one the warehouse pages use, and the window's sales are already
     * the typed plan, so each row is exactly
     *
     *     equal-weight six-month constant  x  the year's planned sales
     *
     * Only this route and the plan's own table pass the flag; every warehouse
     * page is untouched.
     */
    let names
    if (readFromFiles()) {
      const { fileArticleAll } = await import('../cube/cubeStore.js')
      names = new Map()
      for (const [article, meta] of fileArticleAll()) {
        names.set(article, { item: meta.name ?? '', unit: meta.unit ?? '' })
      }
    } else {
      names = new Map()
      for (const r of await pg.all('SELECT article, name, unit FROM cube_article')) {
        names.set(String(r.article), { item: String(r.name ?? ''), unit: String(r.unit ?? '') })
      }
    }

    /*
     * Production type, from the recipe master.
     *
     * These rows come from the WAREHOUSE's history rather than from a recipe -
     * that is the whole point of the route, see above - so nothing on the row
     * itself says whether an article is bought, prepped or prepared. See
     * `articleNodeTypes` for why the answer comes from 'RECIPE TABLE' and not
     * from the local component copy, which looked like the obvious source and
     * silently left a fifth of these rows blank.
     */
    const nodeTypes = await articleNodeTypes().catch(() => new Map())
    /*
     * Every brand at once, rather than one after another.
     *
     * `forecastFromConstants` is local-copy arithmetic once its constants are
     * built, so the brands do not contend for anything: warm, all nine together
     * cost about 400ms where the sequential loop cost the sum of them. Any Power
     * BI call underneath is still serialised by the client's own gate, so this
     * cannot turn into nine concurrent queries against the capacity.
     */
    const planned = plannedBrands(year, req.query?.brand || null)
    const perBrand = await Promise.all(
      planned.map(async (brand) => [
        brand,
        await forecastFromConstants(brand.code, { ...f, brand: brand.code }, {
          flatConstant: true,
        }).catch(() => null),
        /*
         * The recipe side, exploded from the PLANNED PRODUCTS.
         *
         * The warehouse method needs six months of outbound to build a constant
         * from, so an article the warehouse has never issued has no constant and
         * would not appear at all - even though the forecast reaches it through
         * its recipes.
         *
         * This used to explode the BASE YEAR and scale it by one factor, which
         * re-derived the products instead of using the ones this same page had
         * already planned - and so inherited none of Method C's last-28-days
         * blend or month-validity rules. See `planArticles.js`.
         */
        await planArticleRows(brand, year, { from: f.dateFrom, to: f.dateTo }).catch(() => ({
          byArticle: new Map(),
          unsplit: 0,
        })),
      ])
    )

    /*
     * Warehouse first, recipes second, and the order is the rule.
     *
     * Both methods can answer for an article a recipe names AND the warehouse
     * ships, and they do not agree - the recipe audit on 23 Sep 2026 found them
     * out by a factor of two on the same articles. Letting the explosion
     * overwrite a warehouse figure would move numbers that are already signed
     * off, so it may only FILL what the warehouse left empty.
     *
     * The effect is additive by construction: every row this table showed
     * before shows the same quantity, and the new rows are the articles that
     * had none.
     *
     * The two are NOT interchangeable and must not be silently added together,
     * which is what the Method column on every row is for.
     */
    const byArticle = new Map()
    for (const [brand, got, exploded] of perBrand) {
      const seen = new Set()
      const picked = []

      for (const [article, value] of got ?? []) {
        const code = String(article ?? '').trim()
        if (!code) continue
        const qty = Number(value?.qty ?? value) || 0
        if (qty <= 0) continue
        seen.add(code)
        picked.push([code, qty, 'Warehouse constant'])
      }

      /*
       * Already one figure per requirement, and already brand-scoped by recipe
       * group - so nothing to fold here beyond skipping what the warehouse has
       * already answered for.
       *
       * A prep step has no ERP article number, so it arrives keyed by its item
       * name and carries its own name, type and unit - there is no article
       * master to look those up in. It cannot collide with a warehouse article
       * because it has no article number to collide on.
       */
      for (const [, held] of exploded?.byArticle ?? new Map()) {
        const code = held.article
        if (code && seen.has(code)) continue
        if (!(held.qty > 0)) continue
        picked.push([code, held.qty, 'Recipe explosion', held])
      }

      for (const [code, qty, method, held] of picked) {
        const meta = names.get(code) ?? {
          item: held?.item ?? '',
          unit: held?.unit ?? '',
        }
        byArticle.set(`${brand.code}|${code || `item:${held?.item ?? ''}`}`, {
          brand: brand.code,
          article: code,
          item: meta.item,
          unit: meta.unit,
          /*
           * RAW is the answer for everything no recipe names.
           *
           * The recipe master can only speak for articles that appear in it,
           * and this table's population does not come from recipes at all - it
           * is the warehouse constant applied to planned sales, so it carries
           * every article the warehouse ships, direct supply included. Leaving
           * those blank was the bug: a blank read as "unknown" when the answer
           * is knowable.
           *
           * PREP and PA are by definition recipe nodes - a prep step, or an
           * article a recipe produces. An article appearing nowhere in the
           * recipe tree can be neither, so it is a purchased good, which is
           * RAW. Direct supply does not change that; it describes how the
           * article reaches the shop, not what kind of thing it is.
           *
           * The same rule the rest of the app already applies to the same
           * population - see `nonRecipe.js`, which tags exactly these articles
           * 'Node Type': 'RAW' on Stock Article. The two agree now; before
           * this they contradicted each other.
           *
           * The one thing it gets wrong is a genuine PA missing from the
           * recipe master, which would be called RAW. That is a master-data
           * gap rather than a rule to work around, and the rule is right far
           * more often than the blank was.
           */
          /*
           * The recipe row's own type where the article master cannot answer -
           * a prep step is PREP, and calling it RAW because it has no article
           * number would be wrong in the one case the fallback exists for.
           */
          nodeType: (code && nodeTypes.get(code)) || held?.nodeType || 'RAW',
          /* Which of the two methods produced the quantity beside it. */
          method,
          forecastQty: qty,
        })
      }
    }
    const rows = [...byArticle.values()]
      .map((r) => ({ ...r, forecastQty: Math.round(r.forecastQty * 100) / 100 }))
      .sort((a, b) => a.brand.localeCompare(b.brand) || b.forecastQty - a.forecastQty)
    res.json({ year, rows })
  })
)

// --------------------------------------------- the locally built forecast

/*
 * Power BI's product forecast, rebuilt here for the dates the models cannot
 * hold. See `server/insights/localForecast.js` for the method and the proof;
 * these routes only drive it.
 *
 * Admin-only, by the guard at the top of this file rather than by anything
 * here: this writes a forecast people order stock against.
 */

/** What has been built, how far it reaches, and the branches to filter by. */
admin.get(
  '/local-forecast/status',
  handle(async (req, res) => {
    const [status, branches] = await Promise.all([
      localForecastStatus(),
      localForecastBranches(),
    ])
    const byBrand = new Map()
    for (const r of branches) {
      if (!byBrand.has(r.brand)) byBrand.set(r.brand, [])
      byBrand.get(r.brand).push(r.location)
    }
    res.json({
      brands: (config.brands ?? []).filter((b) => b.datasetId).map((b) => b.code),
      built: status,
      branches: Object.fromEntries(byBrand),
    })
  })
)

/**
 * Extract one brand, or every brand.
 *
 * Sequential rather than concurrent: each brand is several large Power BI
 * reads, and the client already limits concurrency globally - firing nine
 * brands at once simply queues them behind each other while holding nine
 * result sets in memory at the same time.
 */
admin.post(
  '/local-forecast/build',
  handle(async (req, res) => {
    const want = String(req.body?.brand ?? '').trim().toUpperCase()
    if (want) {
      try {
        return res.json({ built: [await buildLocalForecast(want)], failed: [] })
      } catch (err) {
        return res.json({ built: [], failed: [{ brand: want, error: String(err.message).slice(0, 200) }] })
      }
    }
    /*
     * `force`, because a person who pressed the button meant it. The schedule
     * skips brands built in the last twenty hours; a manual rebuild should not.
     * One brand's failure never discards the brands that succeeded.
     */
    res.json(await buildAllLocalForecasts({ force: true }))
  })
)

/** The generated rows, filtered by brand and branch. */
admin.get(
  '/local-forecast',
  handle(async (req, res) => {
    const list = (v) =>
      String(v ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)

    const from = String(req.query.from ?? '').slice(0, 10)
    const to = String(req.query.to ?? '').slice(0, 10)
    if (!from || !to) return res.status(400).json({ error: 'from and to are required' })

    const limit = Math.min(20000, Math.max(1, Number(req.query.limit) || 2000))
    const rows = await localForecastRows({
      brands: list(req.query.brands).map((s) => s.toUpperCase()),
      locations: list(req.query.branches),
      from,
      to,
      limit,
      offset: Math.max(0, Number(req.query.offset) || 0),
    })
    res.json({
      from,
      to,
      rows,
      /*
       * Stated on every response rather than left to the page to remember.
       * These figures did not come from Power BI and a reader must never be
       * able to mistake them for figures that did.
       */
      source: 'Generated locally from the Power BI method - not read from Power BI',
    })
  })
)

/** Score the local build against Power BI, for a date Power BI can answer. */
admin.get(
  '/local-forecast/verify',
  handle(async (req, res) => {
    const brand = String(req.query.brand ?? '').trim().toUpperCase()
    const date = String(req.query.date ?? '').slice(0, 10)
    if (!brand || !date) return res.status(400).json({ error: 'brand and date are required' })
    res.json(await verifyAgainstPowerBI(brand, date))
  })
)

/* ----------------------------------------- year forecast output tables */

admin.get(
  '/year-output/status',
  handle(async (req, res) => {
    const [product, ingredient, published] = await Promise.all([
      productQtyStatus().catch((e) => ({ error: e.message })),
      ingredientQtyStatus().catch((e) => ({ error: e.message })),
      outputCoverageAll().catch((e) => ({ error: e.message })),
    ])
    res.json({ product, ingredient, published })
  })
)

admin.get(
  '/year-output/product',
  handle(async (req, res) => {
    const brand = String(req.query.brand ?? '').trim().toUpperCase()
    if (!brand) return res.status(400).json({ error: 'brand is required' })
    const f = {}
    if (req.query.dateFrom) f.dateFrom = req.query.dateFrom
    if (req.query.dateTo) f.dateTo = req.query.dateTo
    if (req.query.location) f.locations = [].concat(req.query.location)
    if (req.query.plu) f.plu = req.query.plu
    if (req.query.product) f.product = req.query.product
    const limit = Math.min(Number(req.query.limit) || 500, 5000)
    const offset = Number(req.query.offset) || 0
    res.json(await readProductQtyCached(brand, f, { limit, offset }))
  })
)

admin.get(
  '/year-output/ingredient',
  handle(async (req, res) => {
    const brand = String(req.query.brand ?? '').trim().toUpperCase()
    if (!brand) return res.status(400).json({ error: 'brand is required' })
    const f = {}
    if (req.query.dateFrom) f.dateFrom = req.query.dateFrom
    if (req.query.dateTo) f.dateTo = req.query.dateTo
    if (req.query.location) f.locations = [].concat(req.query.location)
    if (req.query.plu) f.plu = req.query.plu
    if (req.query.article) f.article = req.query.article
    if (req.query.item) f.item = req.query.item
    const limit = Math.min(Number(req.query.limit) || 500, 5000)
    const offset = Number(req.query.offset) || 0
    res.json(await readIngredientQtyCached(brand, f, { limit, offset }))
  })
)

admin.post(
  '/year-output/build',
  handle(async (req, res) => {
    res.json(await buildAllYearOutputs())
  })
)
