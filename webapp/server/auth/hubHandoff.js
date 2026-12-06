import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * SWiSH World single sign-on — the pure parts.
 *
 * SWiSH World (world.swishhh.net) opens Demand Forecast through
 *
 *     GET /api/sso/handoff?token=<60-second JWT>
 *
 * The token is an HS256 JWT signed with a secret the two servers share
 * (TASK_HUB_SSO_SECRET here, SSO_SECRET_DEMAND there), issued by
 * "swish-task-hub" for audience "DEMAND", carrying the person's e-mail.
 *
 * Everything in this file is a plain function of its arguments: no database,
 * no request, no environment read except through the two small accessors at
 * the top. That is what lets routes/sso.js stay short and lets
 * hubHandoff.test.js run with nothing installed.
 *
 * Verified by hand with node:crypto rather than a JWT package, for the same
 * reason the Microsoft sign-in decodes its id_token by hand (auth/microsoft.js):
 * the whole of what is needed is one HMAC and a dozen claim checks, and a
 * dependency the server does not otherwise have is one more thing to install
 * on a machine that has no network access to speak of.
 */

export const HUB_ISSUER = 'swish-task-hub'
export const DEFAULT_SOURCE_CODE = 'DEMAND'

/** Seconds of clock difference tolerated between SWiSH World and this server. */
export const CLOCK_SKEW_S = 60

/**
 * The hub mints 60-second tokens. One that claims to live much longer was not
 * minted by the hub's handoff code, whatever its signature says, so it is
 * refused — a leaked long-lived token would otherwise be a standing key.
 */
export const MAX_LIFETIME_S = 15 * 60

/** Hosts this app answers on, besides whatever APP_ORIGIN names. */
export const KNOWN_HOSTS = ['demand.swishhh.net']

/** The shared secret, trimmed; empty when it is not configured. */
export const sharedSecret = (env = process.env) => String(env.TASK_HUB_SSO_SECRET ?? '').trim()

/** The audience SWiSH World puts in the token: its app code for this tile. */
export const sourceCode = (env = process.env) =>
  String(env.TASK_HUB_SOURCE_CODE ?? '').trim() || DEFAULT_SOURCE_CODE

/** How every e-mail is compared here: trimmed, lower-cased, never null. */
export const normalizeEmail = (v) => String(v ?? '').trim().toLowerCase()

/* ----------------------------------------------------------- the token --- */

const B64URL = /^[A-Za-z0-9_-]+$/

/** base64url to bytes, or null for anything that is not base64url. */
const fromBase64url = (s) => (B64URL.test(s) ? Buffer.from(s, 'base64url') : null)

/** A JSON object out of bytes, or null — arrays and scalars do not count. */
function jsonObject(buf) {
  try {
    const value = JSON.parse(buf.toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

const isNumber = (v) => typeof v === 'number' && Number.isFinite(v)

/**
 * Check a SWiSH World handoff token.
 *
 * Returns `{ ok: true, claims }` or `{ ok: false, reason }`, where reason is
 * one of: no-secret, malformed, alg, signature, issuer, audience, expired,
 * not-yet-valid, lifetime. The reason is for the log line, never for the
 * person: a bad token always gets the same 401 whatever was wrong with it.
 *
 *   secret    the shared secret; shorter than 32 characters is "not configured"
 *   audience  the code SWiSH World signs for, normally "DEMAND"
 *   now       seconds since the epoch (injectable for the tests)
 *
 * The algorithm is pinned to HS256 before the signature is even looked at:
 * "none", RS256 and anything else are refused outright, so a token that names
 * a different algorithm can never be checked the wrong way.
 */
export function verifyHandoffToken(token, { secret, audience, issuer = HUB_ISSUER, now = Date.now() / 1000 } = {}) {
  if (typeof secret !== 'string' || secret.length < 32) return { ok: false, reason: 'no-secret' }
  if (typeof token !== 'string' || !token || token.length > 8192) return { ok: false, reason: 'malformed' }

  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed' }
  const [h, p, s] = parts

  // The algorithm first, before the signature is so much as decoded: a token
  // that names "none" is refused for naming it, whatever else it carries.
  const headerBytes = fromBase64url(h)
  const header = headerBytes ? jsonObject(headerBytes) : null
  if (!header || header.alg !== 'HS256') return { ok: false, reason: 'alg' }

  const payloadBytes = fromBase64url(p)
  const signature = fromBase64url(s)
  if (!payloadBytes || !signature) return { ok: false, reason: 'malformed' }

  const expected = createHmac('sha256', secret).update(`${h}.${p}`).digest()
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
    return { ok: false, reason: 'signature' }
  }

  const claims = jsonObject(payloadBytes)
  if (!claims) return { ok: false, reason: 'malformed' }
  if (claims.iss !== issuer) return { ok: false, reason: 'issuer' }

  // `aud` may be one string or a list; either way ours has to be in it.
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audience || !audiences.some((a) => typeof a === 'string' && a === audience)) {
    return { ok: false, reason: 'audience' }
  }

  if (!isNumber(claims.exp) || now >= claims.exp + CLOCK_SKEW_S) return { ok: false, reason: 'expired' }
  if (claims.nbf !== undefined && (!isNumber(claims.nbf) || now + CLOCK_SKEW_S < claims.nbf)) {
    return { ok: false, reason: 'not-yet-valid' }
  }
  if (claims.iat !== undefined) {
    if (!isNumber(claims.iat) || claims.iat > now + CLOCK_SKEW_S) return { ok: false, reason: 'not-yet-valid' }
    if (claims.exp - claims.iat > MAX_LIFETIME_S) return { ok: false, reason: 'lifetime' }
  }

  return { ok: true, claims }
}

/* ------------------------------------------------------- where to land --- */

/** Every host this deployment calls its own: APP_ORIGIN's plus the known ones. */
export function ownHosts(appOrigin, known = KNOWN_HOSTS) {
  const hosts = new Set(known.map((h) => String(h).toLowerCase()))
  try {
    hosts.add(new URL(appOrigin).host.toLowerCase())
  } catch {
    /* no usable APP_ORIGIN — the known hosts still apply */
  }
  return hosts
}

const API_PATH = /^\/api(\/|$)/i
const LOGIN_PATH = /^\/(login|signin|sign-in)\/?$/i
/** Query keys that belong to this app's own sign-in plumbing, never to a landing page. */
const RESERVED_QUERY = ['sso', 'signin', 'token']

/**
 * The path to send the browser to after a successful handoff.
 *
 * SWiSH World asks for a returnUrl — the tile's "Dashboard path", for example
 * `https://demand.swishhh.net/?page=costing`. It is honoured only when it is
 * on one of this app's own hosts, is not the API, is not the login page and
 * carries none of the sign-in query keys; everything else lands on "/". So a
 * token, even a genuine one, can never send somebody to a foreign site or
 * into a sign-in loop.
 *
 * Decided against APP_ORIGIN and the known hosts, NOT against the request's
 * Host header: behind IIS that header reads 127.0.0.1:7005, which is nobody's
 * public address.
 */
export function landingPath(returnUrl, { appOrigin, knownHosts = KNOWN_HOSTS } = {}) {
  if (typeof returnUrl !== 'string' || !returnUrl.trim()) return '/'
  let url
  try {
    // Absolute as given; relative against APP_ORIGIN. Tried in that order so a
    // full URL on a known host still works if APP_ORIGIN is ever malformed.
    url = URL.canParse(returnUrl) ? new URL(returnUrl) : new URL(returnUrl, appOrigin)
  } catch {
    return '/'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '/'
  if (!ownHosts(appOrigin, knownHosts).has(url.host.toLowerCase())) return '/'
  if (API_PATH.test(url.pathname) || LOGIN_PATH.test(url.pathname)) return '/'
  if (RESERVED_QUERY.some((k) => url.searchParams.has(k))) return '/'
  const path = `${url.pathname}${url.search}${url.hash}`
  return path.startsWith('/') && !path.startsWith('//') ? path : '/'
}

/* ------------------------------------------------------ which account --- */

/**
 * Which account, if any, a verified token signs in — decided from the rows
 * the route already fetched, so the rule can be tested without a database.
 *
 *   email      the token's e-mail, normalised
 *   byEmail    users whose e-mail equals it (the unique index makes this 0 or
 *              1 in practice; two would be an untrimmed duplicate)
 *   byMapping  rows found through SWiSH World's Identity mapping — the Demand
 *              user id or e-mail an administrator mapped this person to —
 *              looked up only when nothing matched by e-mail. Future-proofing
 *              today: SWiSH World sends no mapping claims for DEMAND (no Source
 *              system row) and every Demand row has an e-mail, so this path
 *              cannot admit anyone yet (see byMapping in routes/sso.js)
 *
 * Outcomes: ok · ambiguous · disabled · mapping-refused · no-user. A mapped
 * account is accepted only when it has no e-mail of its own or the same one,
 * and is not an administrator: a hub administrator cannot map themselves into
 * somebody else's account. Accounts are never created here — Admin does that.
 * The role always comes from the row, never from the token.
 */
export function matchOutcome(email, { byEmail = [], byMapping = [] } = {}) {
  if (byEmail.length > 1) return { outcome: 'ambiguous', user: null }
  if (byEmail.length === 1) return activeOr(byEmail[0])

  if (byMapping.length > 1) return { outcome: 'ambiguous', user: null }
  const mapped = byMapping[0]
  if (!mapped) return { outcome: 'no-user', user: null }

  const ownEmail = normalizeEmail(mapped.email)
  if ((ownEmail && ownEmail !== email) || mapped.role === 'admin') {
    return { outcome: 'mapping-refused', user: mapped }
  }
  return activeOr(mapped)
}

/** Only an active row may hold a session — the same gate resolveSession applies. */
const activeOr = (user) => ({ outcome: user.status === 'active' ? 'ok' : 'disabled', user })

/* ----------------------------------------------------------- throttle --- */

/**
 * Failed handoffs per client address, in memory.
 *
 * A forged token is refused in microseconds and a 256-bit HMAC cannot be
 * guessed, so this is not what keeps the door shut; it keeps a misconfigured
 * or malicious client from filling the sign-in log. Only FAILURES count, so a
 * store where forty people share one address and all open the app at nine
 * can never lock itself out by signing in successfully.
 *
 * The key the route passes is req.ip — the address Express derives through
 * `trust proxy`, i.e. the hop IIS/ARR appended to X-Forwarded-For — never the
 * header's first element, which the client writes itself. Keyed on that, one
 * remote client could block a store's shared address with sixty junk tokens,
 * or walk past the limit on invented addresses.
 */
export function createThrottle({ limit = 60, windowMs = 5 * 60_000, now = Date.now } = {}) {
  const failures = new Map() // key -> [timestamp, ...]
  const MAX_KEYS = 5000

  const recent = (key, t) => (failures.get(key) ?? []).filter((at) => t - at < windowMs)

  return {
    /** True when this key has failed `limit` times inside the window. */
    blocked(key) {
      const list = recent(key, now())
      if (list.length) failures.set(key, list)
      else failures.delete(key)
      return list.length >= limit
    },
    /** Count one failure against the key. */
    fail(key) {
      const t = now()
      const list = recent(key, t)
      list.push(t)
      failures.set(key, list)
      // Bounded: a flood of addresses must not grow the map without limit.
      if (failures.size > MAX_KEYS) {
        for (const [k, v] of failures) {
          if (!v.some((at) => t - at < windowMs)) failures.delete(k)
        }
        if (failures.size > MAX_KEYS) failures.clear()
      }
    },
    /** Forget a key — a successful sign-in from that address. */
    clear(key) {
      failures.delete(key)
    },
    /** How many addresses are being tracked (tests). */
    get size() {
      return failures.size
    },
  }
}
