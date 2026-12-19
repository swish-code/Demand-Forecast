import { Router } from 'express'
import { pg } from '../db/accounts.js'
import { raise } from '../insights/alerts.js'
import { fileRecordLogin } from '../insights/auditStore.js'
import { fileUserLoginSuccess } from '../auth/userStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) { console.error(`[migration] JSON write failed: ${label}:`, err.message) }
}
import {
  clearedCookie,
  createSession,
  revokeSession,
  sessionCookie,
} from '../auth/sessions.js'
import { allowedBrands, loadScope, requireAuth } from '../auth/middleware.js'
/*
 * The Snowflake usage log, beside the PGlite one - 28 Nov 2026.
 *
 * ADDITIVE: `record` below still writes `login_events` exactly as it did, and
 * the admin analytics page still reads it. This mirrors the same facts into
 * the warehouse so sign-ins sit in the same table as what people then did.
 */
import { EVENT, record as logUsage, sessionKey } from '../usage/log.js'
import { syncAccess } from '../usage/access.js'
import {
  allowedPages,
  maySeeSalesPlan,
  seesStockDetail,
  seesRecipeDetail,
  seesEverything,
} from '../departments.js'
import { config } from '../config.js'
import { beginSignIn, completeSignIn, accountFor, isConfigured } from '../auth/microsoft.js'
import { isConnectState, completeConnect } from '../mail/delegated.js'

export const auth = Router()

/*
 * Brute force was a password problem, and the passwords are gone.
 *
 * A per-IP throttle and a per-account lockout guarded the one endpoint that
 * took a guessable secret. Microsoft sign-in has no such endpoint here: the
 * guessing, the lockout and the second factor all happen in the tenant, and
 * what comes back is a signed token that is either valid or is not.
 *
 * The sign-in log stays. It is how somebody notices an account being used
 * from somewhere it should not be, which is a question the tenant cannot
 * answer for them.
 */
const clientIp = (req) => (req.headers['x-forwarded-for'] ?? '').toString().split(',')[0].trim() || req.ip

/**
 * The sign-in log. Awaited by callers that can, and never allowed to fail a
 * response: a login that worked must not 500 because its audit row did not.
 *
 * Exported for routes/sso.js, so a SWiSH World sign-in lands in the same log
 * as a Microsoft one and the admin analytics page sees both.
 */
export function record(userId, email, success, reason, req) {
  fileWriteBehind('login_events:insert', () =>
    fileRecordLogin({ userId, email, success, reason, ip: clientIp(req), userAgent: req.headers['user-agent'] ?? null })
  )

  if (!pgliteWrites()) return Promise.resolve()

  return pg
    .run(
      `INSERT INTO login_events (user_id, email_attempted, success, reason, ip, user_agent)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId ?? null, email ?? '', success ? 1 : 0, reason ?? null, clientIp(req), req.headers['user-agent'] ?? null]
    )
    .catch((err) => console.warn(`  [auth] could not record a sign-in attempt (${err.message})`))
}

/** Everything the client needs to render the shell for this user. */
async function sessionPayload(user) {
  const scope = await loadScope(user.id, user.role, user.department, user.pages)
  return {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      department: user.department ?? null,
      /*
       * Whether this account sees the stock page in full.
       *
       * Sent as a decided answer rather than as a department name the client
       * would have to interpret. Two lists of department names, one per side,
       * is exactly how "Warehouse" and "Warehouse " become different things —
       * the server owns the rule and says yes or no.
       */
      fullDetail: seesRecipeDetail(user),
      /*
       * Whether this account sees the warehouse stock columns and the
       * Replenishment Planning table.
       *
       * Separate from `fullDetail` above and not a duplicate of it: that one
       * says "this department works across every branch", which is true of
       * Production and Bakery too. This one says "this department places the
       * orders", which was asked for on 16 Sep 2026 for Warehouse and Supply
       * Chain alone. Decided by the server for the same reason fullDetail is -
       * one owner of the rule, and no department names to match on the client.
       */
      stockDetail: seesStockDetail(user),
      /*
       * Reads every report as an administrator does - the columns, the detail
       * and the whole data scope - WITHOUT being an administrator.
       *
       * Separate from `role` on purpose. The role still decides the Admin page
       * and every write on the admin router; this decides what the report pages
       * show. Sending them as two answers is what lets Analytics have the
       * second without the first.
       */
      fullAccess: seesEverything(user),
    },
    brands: allowedBrands(scope).map(({ code, label }) => ({ code, label })),
    scope: {
      allBrands: scope.brands === null,
      allLocations: scope.locations === null,
      locations: scope.locations ? [...scope.locations] : null,
      // What the rail should show. Enforced on the server as well — this is so
      // the shell does not offer a tab that would answer 403.
      pages: allowedPages(user),
      /*
       * The Sales Plan is asked separately, because `pages` cannot answer it.
       *
       * That list falls through to every report page for an unrestricted
       * account, so the rail reading it would show the Sales Plan tab to
       * Marketing and to anyone with no department — and the router behind it
       * would then refuse them. One rule, owned by the server, decided by the
       * same function the guard uses, so the tab and the API always agree.
       */
      salesPlan: maySeeSalesPlan(user),
    },
  }
}

/*
 * There is no password sign-in, and no route that would accept one.
 *
 * Staff already have a work account with the tenant's password policy and
 * whatever second factor it enforces behind it. A password kept here was a
 * way in that survived all of that: someone disabled in Entra could still
 * open this, and every account meant a credential handed over somewhere.
 *
 * POST /auth/login is gone rather than disabled, so there is nothing to
 * re-enable by setting a variable and nothing to find by guessing. Getting
 * back in after a broken app registration means fixing the registration.
 */

auth.post('/logout', async (req, res, next) => {
  try {
    logUsage({
      type: EVENT.SIGN_OUT,
      user: req.user,
      success: true,
      sessionKey: sessionKey(req.sessionToken),
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
    })
    await revokeSession(req.sessionToken)
  } catch (err) {
    return next(err)
  }
  res.setHeader('Set-Cookie', clearedCookie())
  res.json({ ok: true })
})

/** Who am I — used on boot to decide between the login page and the app. */
auth.get('/me', requireAuth, (req, res, next) => {
  sessionPayload(req.user).then((payload) => res.json(payload), next)
})

/* -------------------------------------------------- Microsoft sign-in ---- */

/** Whether the login page should offer the Microsoft button at all. */
auth.get('/methods', (req, res) => {
  /*
   * Who to ask when you have no access.
   *
   * ADMIN_CONTACT if it is set, otherwise the administrator the deployment was
   * seeded with. Sent to the sign-in page so "Request access" reaches a person
   * rather than looping the visitor back through a sign-in that will only tell
   * them to wait again.
   */
  const contact = process.env.ADMIN_CONTACT || process.env.ADMIN_EMAIL || null
  res.json({ microsoft: isConfigured(), password: false, contact })
})

auth.get('/microsoft/start', (req, res) => {
  if (!isConfigured()) {
    return res.status(503).json({ error: 'Microsoft sign-in is not configured on this server.' })
  }
  const { url } = beginSignIn()
  res.redirect(url)
})

/**
 * Where Microsoft returns the browser.
 *
 * Every outcome ends in a redirect back to the app rather than a JSON body,
 * because a person is looking at this in a browser tab. Failures carry a short
 * reason in the query string so the login page can say what went wrong instead
 * of silently returning them to an empty form.
 */
auth.get('/microsoft/callback', async (req, res) => {
  const back = (params) => res.redirect(`${config.appOrigin}/?${new URLSearchParams(params)}`)

  if (req.query.error) {
    return back({ signin: 'failed', reason: String(req.query.error_description || req.query.error).slice(0, 200) })
  }

  const code = String(req.query.code || '')
  const state = String(req.query.state || '')
  if (!code || !state) return back({ signin: 'failed', reason: 'Microsoft did not return a sign-in code.' })

  // A mailbox consent comes back through the same redirect URI, because adding
  // a second one would mean another change in Entra. The state says which it is.
  if (isConnectState(state)) {
    try {
      const { email } = await completeConnect({ code, state, actorId: req.user?.id ?? null })
      return back({ mailbox: 'connected', email })
    } catch (err) {
      return back({ mailbox: 'failed', reason: String(err.message).slice(0, 200) })
    }
  }

  try {
    const identity = await completeSignIn({ code, state })
    const { user, created } = await accountFor(identity)

    if (created) {
      record(user.id, identity.email, false, 'status_pending', req)
      return back({ signin: 'pending', email: identity.email })
    }

    if (user.status !== 'active') {
      record(user.id, identity.email, false, `status_${user.status}`, req)
      logUsage({
        type: EVENT.SIGN_IN_FAILED,
        userId: user.id,
        email: identity.email,
        success: false,
        reason: `status_${user.status}`,
        ip: clientIp(req),
        userAgent: req.headers['user-agent'] ?? null,
      })
      return back({ signin: user.status === 'pending' ? 'pending' : 'blocked', email: identity.email })
    }

    fileWriteBehind('users:loginSuccess', () => fileUserLoginSuccess(user.id))
    if (pgliteWrites()) {
      await pg.run(
        `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
        [user.id]
      )
    }

    const token = await createSession(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] })
    await record(user.id, identity.email, true, null, req)
    logUsage({
      type: EVENT.SIGN_IN,
      user,
      success: true,
      sessionKey: sessionKey(token),
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
    })
    /*
     * A sign-in is the cheapest moment to repair the access mirror: it runs
     * once per visit rather than per request, and it means an account whose
     * change was missed - the app down, Snowflake throttled - is correct in
     * the warehouse the next time its owner appears. Not awaited; a sign-in
     * must not wait on it.
     */
    void syncAccess({ reason: 'sign_in' })
    res.setHeader('Set-Cookie', sessionCookie(token))
    return back({ signin: 'ok' })
  } catch (err) {
    return back({ signin: 'failed', reason: err.message.slice(0, 200) })
  }
})
