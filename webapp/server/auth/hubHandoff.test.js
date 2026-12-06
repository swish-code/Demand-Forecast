import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  CLOCK_SKEW_S,
  createThrottle,
  landingPath,
  matchOutcome,
  normalizeEmail,
  sharedSecret,
  sourceCode,
  verifyHandoffToken,
} from './hubHandoff.js'

/*
 * The SWiSH World handoff, pinned.
 *
 * Everything here runs with nothing installed: the token is signed the way
 * SWiSH World signs it (jsonwebtoken, HS256) using node:crypto alone, so a
 * token this verifier accepts is one the hub could have minted, and one it
 * refuses is one the hub never would.
 */

const SECRET = 'f5875e93'.repeat(8) // 64 hex characters, like the real one
const NOW = 1_800_000_000 // seconds

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

/** A token exactly as jsonwebtoken would produce it, with any claim overridable. */
function mint(claims = {}, { secret = SECRET, header = { alg: 'HS256', typ: 'JWT' }, signature } = {}) {
  const payload = {
    email: 'Fawzan@swishhh.net',
    name: 'Fawzan Ajward',
    role: 'ADMIN',
    returnUrl: 'https://demand.swishhh.net/?page=summary',
    iat: NOW,
    exp: NOW + 60,
    aud: 'DEMAND',
    iss: 'swish-task-hub',
    ...claims,
  }
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k]
  const head = `${b64(header)}.${b64(payload)}`
  const sig = signature ?? createHmac('sha256', secret).update(head).digest('base64url')
  return `${head}.${sig}`
}

const verify = (token, extra = {}) => verifyHandoffToken(token, { secret: SECRET, audience: 'DEMAND', now: NOW, ...extra })

/* ------------------------------------------------------------- the token --- */

test('a token SWiSH World would mint is accepted, claims intact', () => {
  const got = verify(mint())
  assert.equal(got.ok, true)
  assert.equal(got.claims.email, 'Fawzan@swishhh.net')
  assert.equal(got.claims.returnUrl, 'https://demand.swishhh.net/?page=summary')
})

test('aud may be a list, as long as DEMAND is in it', () => {
  assert.equal(verify(mint({ aud: ['KPI', 'DEMAND'] })).ok, true)
  assert.equal(verify(mint({ aud: ['KPI', 'GROWTH'] })).reason, 'audience')
})

test('the algorithm is pinned to HS256 — "none" and anything else are refused', () => {
  /*
   * The classic forgery: a header saying alg "none" with an empty signature.
   * It must fail on the algorithm, before any signature check could be fooled
   * into agreeing with nothing.
   */
  assert.equal(verify(mint({}, { header: { alg: 'none', typ: 'JWT' }, signature: '' })).reason, 'alg')
  assert.equal(verify(mint({}, { header: { alg: 'none' } })).reason, 'alg')
  assert.equal(verify(mint({}, { header: { alg: 'RS256', typ: 'JWT' } })).reason, 'alg')
  assert.equal(verify(mint({}, { header: { alg: 'hs256', typ: 'JWT' } })).reason, 'alg')
  assert.equal(verify(mint({}, { header: { typ: 'JWT' } })).reason, 'alg')
})

test('a wrong secret, a tampered payload or a damaged signature is a signature failure', () => {
  assert.equal(verify(mint({}, { secret: 'a'.repeat(64) })).reason, 'signature')

  const good = mint()
  const [h, , s] = good.split('.')
  const tampered = `${h}.${b64({ ...JSON.parse(Buffer.from(good.split('.')[1], 'base64url')), email: 'ceo@swishhh.net' })}.${s}`
  assert.equal(verify(tampered).reason, 'signature')

  assert.equal(verify(`${h}.${good.split('.')[1]}.${s.slice(0, -2)}AA`).reason, 'signature')
  assert.equal(verify(`${h}.${good.split('.')[1]}.${s.slice(0, 10)}`).reason, 'signature', 'a short signature never compares equal')
})

test('issuer and audience must both be exactly right', () => {
  assert.equal(verify(mint({ iss: 'somebody-else' })).reason, 'issuer')
  assert.equal(verify(mint({ iss: undefined })).reason, 'issuer')
  assert.equal(verify(mint({ aud: 'demand' })).reason, 'audience', 'the code is case-sensitive, as jsonwebtoken treats it')
  assert.equal(verify(mint({ aud: undefined })).reason, 'audience')
  assert.equal(verify(mint(), { audience: 'RISKIMPACT' }).reason, 'audience')
})

test('expiry: 60-second tokens, with 60 seconds of clock tolerance and no more', () => {
  assert.equal(verify(mint(), { now: NOW + 59 }).ok, true, 'still inside its minute')
  assert.equal(verify(mint(), { now: NOW + 60 + CLOCK_SKEW_S - 1 }).ok, true, 'expired, but within the tolerated clock drift')
  assert.equal(verify(mint(), { now: NOW + 60 + CLOCK_SKEW_S }).reason, 'expired')
  assert.equal(verify(mint({ exp: undefined })).reason, 'expired', 'no exp is no token')
  assert.equal(verify(mint({ exp: '1900000000' })).reason, 'expired', 'exp must be a number')
})

test('nbf and iat: a token from the future is refused, within the same tolerance', () => {
  assert.equal(verify(mint({ nbf: NOW + CLOCK_SKEW_S - 1 })).ok, true)
  assert.equal(verify(mint({ nbf: NOW + CLOCK_SKEW_S + 1 })).reason, 'not-yet-valid')
  assert.equal(verify(mint({ iat: NOW + CLOCK_SKEW_S + 1, exp: NOW + CLOCK_SKEW_S + 61 })).reason, 'not-yet-valid')
})

test('a token claiming to live far longer than a handoff is not a handoff', () => {
  assert.equal(verify(mint({ iat: NOW, exp: NOW + 14 * 60 })).ok, true)
  assert.equal(verify(mint({ iat: NOW, exp: NOW + 24 * 3600 }), { now: NOW }).reason, 'lifetime')
})

test('garbage is malformed, never a crash', () => {
  for (const bad of ['', 'a', 'a.b', 'a.b.c.d', '..', 'a.b.', '%%%.%%%.%%%', `${b64('[1]')}.${b64({})}.AAAA`, 42, null, undefined, {}]) {
    const got = verifyHandoffToken(bad, { secret: SECRET, audience: 'DEMAND', now: NOW })
    assert.equal(got.ok, false, `${JSON.stringify(bad)} must be refused`)
  }
  // A header that is valid base64url but not a JSON object.
  assert.equal(verify(`${b64('"HS256"')}.${b64({})}.AAAA`).reason, 'alg')
  // A payload that is an array, with a genuine signature over it.
  const head = `${b64({ alg: 'HS256' })}.${b64([1, 2])}`
  const sig = createHmac('sha256', SECRET).update(head).digest('base64url')
  assert.equal(verify(`${head}.${sig}`).reason, 'malformed')
})

test('no secret, or one shorter than 32 characters, is "not configured" whatever the token', () => {
  assert.equal(verifyHandoffToken(mint(), { secret: '', audience: 'DEMAND', now: NOW }).reason, 'no-secret')
  assert.equal(verifyHandoffToken(mint({}, { secret: 'short' }), { secret: 'short', audience: 'DEMAND', now: NOW }).reason, 'no-secret')
  assert.equal(verifyHandoffToken(mint(), { secret: undefined, audience: 'DEMAND', now: NOW }).reason, 'no-secret')
})

test('the secret and the code come from the environment, trimmed, with DEMAND as the default code', () => {
  assert.equal(sharedSecret({ TASK_HUB_SSO_SECRET: `  ${SECRET} ` }), SECRET)
  assert.equal(sharedSecret({}), '')
  assert.equal(sourceCode({}), 'DEMAND')
  assert.equal(sourceCode({ TASK_HUB_SOURCE_CODE: ' demand-x ' }), 'demand-x')
  assert.equal(sourceCode({ TASK_HUB_SOURCE_CODE: '   ' }), 'DEMAND')
})

/* ---------------------------------------------------------- where to land --- */

const ORIGIN = 'https://demand.swishhh.net'

test('a same-host returnUrl is honoured as a path; the host itself is dropped', () => {
  assert.equal(landingPath('https://demand.swishhh.net/?page=costing', { appOrigin: ORIGIN }), '/?page=costing')
  assert.equal(landingPath('https://DEMAND.swishhh.net/', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('/?page=admin#top', { appOrigin: ORIGIN }), '/?page=admin#top', 'relative paths resolve against APP_ORIGIN')
  assert.equal(landingPath('https://demand.swishhh.net/?page=summary', { appOrigin: 'http://localhost:7006' }), '/?page=summary', 'the known public host counts even when APP_ORIGIN is the dev one')
})

test('any other host lands on "/" — a token can never redirect off-site', () => {
  for (const foreign of [
    'https://evil.example/',
    'https://world.swishhh.net/',
    'https://demand.swishhh.net.evil.example/?page=costing',
    'https://demand.swishhh.net@evil.example/',
    '//evil.example/x',
    'javascript:alert(1)',
    'https://127.0.0.1:7005/?page=costing',
  ]) {
    assert.equal(landingPath(foreign, { appOrigin: ORIGIN }), '/', foreign)
  }
})

test('the API, the login page and sign-in query keys are not landing pages', () => {
  assert.equal(landingPath('https://demand.swishhh.net/api/auth/me', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/API', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/login', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/login?sso=no-user', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/?signin=ok', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/?page=x&token=abc', { appOrigin: ORIGIN }), '/')
  assert.equal(landingPath('https://demand.swishhh.net/apiary', { appOrigin: ORIGIN }), '/apiary', 'only the API prefix itself is reserved')
})

test('nothing, rubbish or a malformed origin falls back to "/"', () => {
  for (const v of [undefined, null, '', '   ', 42, {}]) {
    assert.equal(landingPath(v, { appOrigin: ORIGIN }), '/', JSON.stringify(v))
  }
  // Words without a scheme resolve as a path on our own origin — harmless, and
  // what every browser would do with them too.
  assert.equal(landingPath('not a url', { appOrigin: ORIGIN }), '/not%20a%20url')
  assert.equal(landingPath('/?page=costing', { appOrigin: undefined }), '/', 'a relative path with no origin to resolve against')
  assert.equal(landingPath('https://demand.swishhh.net/?page=costing', { appOrigin: 'nonsense' }), '/?page=costing', 'the known host still works without a usable APP_ORIGIN')
})

/* --------------------------------------------------------- which account --- */

const row = (over = {}) => ({ id: 7, email: 'fawzan@swishhh.net', name: 'Fawzan Ajward', role: 'stakeholder', status: 'active', ...over })

test('the e-mail match wins, and only an active row signs in', () => {
  const ok = matchOutcome('fawzan@swishhh.net', { byEmail: [row()] })
  assert.equal(ok.outcome, 'ok')
  assert.equal(ok.user.id, 7)
  for (const status of ['pending', 'suspended', 'disabled']) {
    const got = matchOutcome('fawzan@swishhh.net', { byEmail: [row({ status })] })
    assert.equal(got.outcome, 'disabled', status)
    assert.equal(got.user.status, status, 'the row travels with the verdict so the page can say "pending"')
  }
})

test('two rows with the same e-mail are ambiguous, whatever the mapping says', () => {
  const got = matchOutcome('fawzan@swishhh.net', { byEmail: [row(), row({ id: 8 })], byMapping: [row({ id: 9 })] })
  assert.equal(got.outcome, 'ambiguous')
  assert.equal(got.user, null)
})

test('nobody by e-mail and nobody mapped is no-user — never a new account', () => {
  assert.equal(matchOutcome('new@swishhh.net', {}).outcome, 'no-user')
  assert.equal(matchOutcome('new@swishhh.net', { byEmail: [], byMapping: [] }).outcome, 'no-user')
})

test('a mapped account is accepted only with no e-mail of its own, or the same one', () => {
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: '' })] }).outcome, 'ok')
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: null })] }).outcome, 'ok')
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: ' Store5@swishhh.net ' })] }).outcome, 'ok')
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: 'somebody@swishhh.net' })] }).outcome, 'mapping-refused')
})

test('a mapping may never point at an administrator', () => {
  const got = matchOutcome('store5@swishhh.net', { byMapping: [row({ email: '', role: 'admin' })] })
  assert.equal(got.outcome, 'mapping-refused')
  assert.equal(got.user.role, 'admin')
})

test('a mapped account that is not active is disabled, not signed in', () => {
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: '', status: 'suspended' })] }).outcome, 'disabled')
  assert.equal(matchOutcome('store5@swishhh.net', { byMapping: [row({ email: '' }), row({ id: 8, email: '' })] }).outcome, 'ambiguous')
})

test('e-mails are compared trimmed and lower-cased', () => {
  assert.equal(normalizeEmail('  Fawzan@Swishhh.NET '), 'fawzan@swishhh.net')
  assert.equal(normalizeEmail(null), '')
  assert.equal(normalizeEmail(undefined), '')
})

/* --------------------------------------------------------------- throttle --- */

test('the throttle counts failures only, per address, inside a sliding window', () => {
  let t = 0
  const th = createThrottle({ limit: 3, windowMs: 1000, now: () => t })
  assert.equal(th.blocked('1.2.3.4'), false)
  th.fail('1.2.3.4')
  th.fail('1.2.3.4')
  assert.equal(th.blocked('1.2.3.4'), false, 'two of three')
  th.fail('1.2.3.4')
  assert.equal(th.blocked('1.2.3.4'), true, 'the third failure blocks')
  assert.equal(th.blocked('5.6.7.8'), false, 'another address is untouched')
  t = 1001
  assert.equal(th.blocked('1.2.3.4'), false, 'the window has slid past the failures')
  th.fail('1.2.3.4')
  th.fail('1.2.3.4')
  th.fail('1.2.3.4')
  th.clear('1.2.3.4')
  assert.equal(th.blocked('1.2.3.4'), false, 'a success clears the address')
  assert.equal(th.size, 0)
})

/* --------------------------------------------------- the route, by its source --- */

const routeSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'routes', 'sso.js'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

test('the route never prints the request URL, which carries the token', () => {
  /*
   * Structural, like usage/access.test.js: the rule "the token is never
   * logged" is one a reviewer checks by reading, and this makes the reading
   * repeatable. Every console call in the route is inspected for anything
   * that could carry the query string.
   */
  const consoleCalls = routeSource.match(/console\.\w+\([^)]*\)/g) ?? []
  assert.ok(consoleCalls.length > 0, 'the route does log its failures')
  for (const call of consoleCalls) {
    assert.doesNotMatch(call, /req\.url|originalUrl|token|req\.query/, call)
  }
  assert.doesNotMatch(routeSource, /logError\(/, 'the error log writes the request line')
})

test('the route reuses the real session, cookie and sign-in log — no second kind of session', () => {
  assert.match(routeSource, /createSession\(user\.id/)
  assert.match(routeSource, /sessionCookie\(session\)/)
  assert.match(routeSource, /record as recordSignIn/)
  assert.match(routeSource, /EVENT\.SIGN_IN\b/)
  assert.doesNotMatch(routeSource, /INSERT INTO users/i, 'accounts are never created by a handoff')
  assert.doesNotMatch(routeSource, /claims\.role/, 'the role comes from the users row, not the token')
  assert.doesNotMatch(routeSource, /req\.get\(['"]host['"]\)|req\.hostname|req\.protocol/, 'redirects are built on APP_ORIGIN, not the proxied Host header')
})

test('the throttle and the log rows key on req.ip, never on a header the client can write', () => {
  /*
   * Behind IIS, ARR APPENDS the client's address to X-Forwarded-For, so the
   * first element is whatever the client sent. `trust proxy` (TRUST_PROXY_HOPS
   * in index.js) makes req.ip the appended one. Keyed on the first element,
   * sixty junk tokens under a forged header would block a whole store for five
   * minutes, and invented addresses would walk past the limit.
   */
  assert.doesNotMatch(routeSource, /x-forwarded-for/i)
  assert.match(routeSource, /req\.ip/)
})

test('a refused handoff signs out a session the browser held for another account, so the notice is seen', () => {
  assert.match(routeSource, /revokeSession\(req\.sessionToken\)/)
  assert.match(routeSource, /clearedCookie\(\)/)
  assert.match(routeSource, /EVENT\.SIGN_OUT\b/)
})
