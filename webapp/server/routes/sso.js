import { Router } from 'express'
import { pg } from '../db/accounts.js'
import { clearedCookie, createSession, revokeSession, sessionCookie } from '../auth/sessions.js'
import { EVENT, record as logUsage, sessionKey } from '../usage/log.js'
import { syncAccess } from '../usage/access.js'
import { config } from '../config.js'
import { record as recordSignIn } from './auth.js'
import {
  createThrottle,
  landingPath,
  matchOutcome,
  normalizeEmail,
  sharedSecret,
  sourceCode,
  verifyHandoffToken,
} from '../auth/hubHandoff.js'
import { fileUsersByEmail, fileUsersById, fileUserLoginSuccess, fileScopeCountForUser } from '../auth/userStore.js'

const pgliteWrites = () => String(process.env.FORECAST_PGLITE_WRITES ?? 'on').trim() !== 'off'
const readFromFiles = () => String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'

function fileWriteBehind(label, fn) {
  try { fn() } catch (err) { console.error(`[migration] JSON write failed: ${label}:`, err.message) }
}

/**
 * SWiSH World single sign-on — the handoff route.
 *
 *     GET /api/sso/handoff?token=<60-second JWT>
 *
 * SWiSH World (world.swishhh.net) sends the browser here when somebody opens
 * the Demand Forecast tile. The token is verified with the shared secret (see
 * auth/hubHandoff.js), the e-mail in it is matched to an ACTIVE row in `users`,
 * and from there this does exactly what the Microsoft callback does on success:
 * reset the lockout columns, createSession, record the sign-in, set the
 * df_session cookie and 302 to the app. No new kind of session, no new cookie,
 * and the role comes from the row — the token's `role` is never read.
 *
 * Mounted in server/index.js as app.use('/api/sso', sso), beside /api/auth:
 * after attachUser (which never rejects) and before every router that requires
 * a session, so it is public, as a sign-in route has to be. There is no CSRF
 * check to sit outside of; the app has none because every write needs the
 * SameSite cookie.
 *
 * Answers:
 *   302  signed in, to the requested page or "/"
 *   302  to /login?sso=no-user|disabled|mapping-refused|ambiguous (the login
 *        page explains; nothing is created). A session the browser already
 *        held for ANOTHER account is signed out first, or the SPA would show
 *        that account and the notice would never be seen.
 *   401  text/plain — bad, expired or missing token
 *   429  text/plain — too many failed attempts from one address
 *   500  text/plain — TASK_HUB_SSO_SECRET missing or shorter than 32 characters
 *
 * Addresses: everything here uses req.ip. index.js sets `trust proxy` to
 * TRUST_PROXY_HOPS (1 behind IIS), which makes req.ip the address ARR APPENDED
 * to X-Forwarded-For — the real client's. The FIRST element of that header is
 * whatever the client itself sent and is never read here: keyed on it, one
 * remote client could block a store's shared address with sixty junk tokens,
 * or rotate invented addresses past the throttle altogether.
 *
 * The token is never logged. perfMiddleware, usageMiddleware and the error
 * handler all drop the query string before they write anything, and nothing
 * here prints req.url. (IIS's own W3C log is another matter: it records the
 * query string unless cs-uri-query is unticked for the site — README-SSO.txt.)
 *
 * Configuration (.env):
 *   TASK_HUB_SSO_SECRET=<same value as SSO_SECRET_DEMAND in SWiSH World's .env>
 *   TASK_HUB_SOURCE_CODE=DEMAND        optional; the audience, default DEMAND
 *   APP_ORIGIN=https://demand.swishhh.net   already set; the redirects are built
 *                                           on it, never on the proxied Host header
 */

export const sso = Router()

const APP_NAME = 'Demand Forecast'
const FIELDS = 'id, email, name, role, status, department, pages'

/**
 * The client's address as Express derives it through `trust proxy`: the hop
 * IIS appended, never a header the client wrote. routes/auth.js still reads
 * the first X-Forwarded-For element for its own rows (pre-existing, unchanged);
 * the rows written here carry the same address the throttle is keyed on.
 */
const clientIp = (req) => req.ip || 'unknown'

/** Sixty failed attempts in five minutes per address; successes are not counted. */
const throttle = createThrottle({ limit: 60, windowMs: 5 * 60_000 })

function plain(res, status, message) {
  res.status(status).set('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send(message)
}

/**
 * Back to the sign-in page with a one-word reason the page knows how to word.
 *
 * The SPA serves its login screen at "/", but the redirect names /login so the
 * address says what happened — SWiSH World's "Test sign-in" reads it that way
 * too. The catch-all in index.js serves the same index.html for it.
 */
function toLogin(res, reason, email, extra = {}) {
  const params = new URLSearchParams({ sso: reason, ...(email ? { email } : {}), ...extra })
  res.set('Cache-Control', 'no-store')
  res.redirect(302, `${config.appOrigin}/login?${params}`)
}

/**
 * Rows whose e-mail is this one. The unique index on lower(email) means one at
 * most in practice; the ORDER BY mirrors accountFor() for the day it is not.
 */
const byEmail = (email) => {
  if (readFromFiles()) return Promise.resolve(fileUsersByEmail(email))
  return pg.all(
    `SELECT ${FIELDS} FROM users
      WHERE lower(trim(email)) = ?
      ORDER BY (status = 'active') DESC, last_login_at DESC NULLS LAST, id`,
    [email]
  )
}

/**
 * The account SWiSH World's Identity mapping would name for this person when
 * the e-mail found nobody: the Demand user id first, then a mapped login.
 *
 * Kept for the day it is needed, and it is not needed today. SWiSH World only
 * adds sourceUserId / sourceUsername to a token for apps that have a Source
 * system row, and Demand Forecast deliberately has none (an SSO-only tile), so
 * the claims never arrive; and every Demand account has an e-mail (users.email
 * is NOT NULL and Admin insists on an "@"), so a mapped row with another e-mail
 * is refused by matchOutcome and one with the same e-mail was already found
 * above. The one fix for "not registered" is Demand -> Admin: add the person,
 * or correct the stored e-mail to the mailbox SWiSH World knows (README-SSO.txt).
 */
async function byMapping(claims, email) {
  const candidates = [claims.sourceUserId, claims.sourceUsername].map((v) => String(v ?? '').trim()).filter(Boolean)
  for (const value of candidates) {
    if (/^\d{1,9}$/.test(value)) {
      const rows = readFromFiles()
        ? fileUsersById(Number(value))
        : await pg.all(`SELECT ${FIELDS} FROM users WHERE id = ?`, [Number(value)])
      if (rows.length) return rows
    } else if (value.includes('@') && normalizeEmail(value) !== email) {
      const rows = await byEmail(normalizeEmail(value))
      if (rows.length) return rows
    }
  }
  return []
}

/** A refused handoff goes into the sign-in log like a refused Microsoft sign-in does. */
function refused(req, outcome, email, user) {
  const reason = `sso_${outcome}`
  logUsage({
    type: EVENT.SIGN_IN_FAILED,
    userId: user?.id ?? null,
    email,
    success: false,
    reason,
    ip: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
  })
  return recordSignIn(user?.id ?? null, email, false, reason, req)
}

/**
 * The session the browser arrived with, when it belongs to somebody else.
 *
 * A till shared by a store: one person's df_session is still in the browser
 * when SWiSH World sends the next person here and the handoff cannot sign
 * them in. Left alone, Shell.jsx would ask /api/auth/me, get the first person
 * back and render the app as them, with "/login?sso=no-user" sitting in the
 * address bar and the notice never shown. SWiSH World has said who is at the
 * browser now, so that session is revoked and the cookie cleared — the same
 * two steps as POST /api/auth/logout — and the sign-in page is really shown.
 * (A session for the SAME e-mail cannot be here: an active row matches "ok",
 * and a row that is not active cannot hold a session.)
 */
async function signOutOther(req, res, outcome) {
  if (!req.user) return
  logUsage({
    type: EVENT.SIGN_OUT,
    user: req.user,
    success: true,
    sessionKey: sessionKey(req.sessionToken),
    ip: clientIp(req),
    userAgent: req.headers['user-agent'] ?? null,
    detail: { via: 'swish-world', reason: `sso_${outcome}` },
  })
  await revokeSession(req.sessionToken)
  res.setHeader('Set-Cookie', clearedCookie())
}

sso.get('/handoff', async (req, res) => {
  const secret = sharedSecret()
  if (secret.length < 32) {
    plain(
      res,
      500,
      `TASK_HUB_SSO_SECRET is not configured on ${APP_NAME} (it must be the 64-character value from SWiSH World and at least 32 characters long). Ask IT.`
    )
    return
  }

  const ip = clientIp(req)
  if (throttle.blocked(ip)) {
    plain(res, 429, `Too many sign-in attempts. Wait a few minutes, then open ${APP_NAME} from SWiSH World again.`)
    return
  }

  const token = typeof req.query.token === 'string' ? req.query.token : ''
  const verified = verifyHandoffToken(token, { secret, audience: sourceCode() })
  if (!verified.ok) {
    throttle.fail(ip)
    plain(
      res,
      401,
      `This SWiSH World sign-in link is invalid or has expired (links last 60 seconds). Go back to SWiSH World and open ${APP_NAME} again.`
    )
    return
  }

  const { claims } = verified
  const email = normalizeEmail(claims.email)
  if (!email.includes('@')) {
    throttle.fail(ip)
    plain(res, 401, 'The SWiSH World sign-in token did not include an e-mail address.')
    return
  }

  try {
    const matchedByEmail = await byEmail(email)
    const matchedByMapping = matchedByEmail.length ? [] : await byMapping(claims, email)
    const { outcome, user } = matchOutcome(email, { byEmail: matchedByEmail, byMapping: matchedByMapping })

    if (outcome !== 'ok') {
      await refused(req, outcome, email, user)
      await signOutOther(req, res, outcome)
      // A pending account is "disabled" to SWiSH World, but the sign-in page
      // can still say the more useful thing: that it is waiting for approval.
      toLogin(res, outcome, email, outcome === 'disabled' && user?.status === 'pending' ? { status: 'pending' } : {})
      return
    }

    // From here on, the success branch of GET /api/auth/microsoft/callback.
    fileWriteBehind('users:loginSuccess', () => fileUserLoginSuccess(user.id))
    if (pgliteWrites()) {
      await pg.run(
        `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = to_char(now(), 'YYYY-MM-DD HH24:MI:SS') WHERE id = ?`,
        [user.id]
      )
    }
    const session = await createSession(user.id, { ip: req.ip, userAgent: req.headers['user-agent'] })
    await recordSignIn(user.id, user.email, true, 'swish-world-sso', req)
    logUsage({
      type: EVENT.SIGN_IN,
      user,
      success: true,
      sessionKey: sessionKey(session),
      ip: clientIp(req),
      userAgent: req.headers['user-agent'] ?? null,
      detail: { via: 'swish-world' },
    })
    void syncAccess({ reason: 'sign_in' })
    throttle.clear(ip)

    res.setHeader('Set-Cookie', sessionCookie(session))
    res.set('Cache-Control', 'no-store, private')
    res.set('Referrer-Policy', 'no-referrer')
    res.redirect(302, `${config.appOrigin}${landingPath(claims.returnUrl, { appOrigin: config.appOrigin })}`)
  } catch (err) {
    // The message only — never the URL, which carries the token.
    console.error(`  [sso] handoff failed: ${err?.message ?? err}`)
    plain(res, 500, `${APP_NAME} could not complete the SWiSH World sign-in. Try again, or sign in with Microsoft.`)
  }
})
