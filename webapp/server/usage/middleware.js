/**
 * Every API request a signed-in person makes, as one usage event.
 *
 * Mounted on `/api` after `attachUser`, so `req.user` is already resolved and
 * the event can name who did it without a second lookup.
 *
 * WHAT IS DELIBERATELY NOT RECORDED:
 *
 *   unauthenticated requests  there is nobody to attribute them to. A failed
 *                             sign-in is recorded by the auth route itself,
 *                             which knows the email that was attempted.
 *   the session check         `/api/auth/me` fires on every page load and on
 *                             every reconnect. Recording it would double the
 *                             table and say nothing a `view` row does not.
 *   health and slicers        polled, not chosen by anybody.
 *
 * WHAT THE PAGE NAME COSTS. The route alone cannot say which page a reader
 * was on - Stock Article, Production and Swish Bakery all draw
 * `/api/component-level`. The client sends its current tab as `X-Df-Page` and
 * that is what PAGE holds; the route is kept beside it, so a request that
 * arrives without the header is still attributable to an endpoint.
 */
import { EVENT, record, sessionKey } from './log.js'

/** Polled or redundant endpoints, recorded by nothing. */
const SKIP = new Set([
  '/api/auth/me',
  '/api/health',
  '/api/slicers',
  '/api/admin/usage-log',
])

/** A page name from the client, trusted only as far as its shape. */
const pageOf = (req) => {
  const raw = String(req.headers['x-df-page'] ?? '').trim()
  // It is written into a VARCHAR and read back onto an admin page, so it is
  // bounded and stripped of anything that is not a plain name.
  return /^[A-Za-z0-9 _.\-/]{1,60}$/.test(raw) ? raw : null
}

const clientIp = (req) =>
  (req.headers['x-forwarded-for'] ?? '').toString().split(',')[0].trim() || req.ip || null

/**
 * The filters worth keeping, out of a report request's body.
 *
 * NOT the whole body. A component request carries every slicer on screen,
 * which is several kilobytes of article lists on a narrowed page, and storing
 * it would make the table mostly copies of the user interface. What is kept
 * is what somebody asking "what were they looking at" actually wants: the
 * window, the brands, and the names of whichever other slicers were set.
 */
export function filtersOf(body) {
  if (!body || typeof body !== 'object') return {}
  const brands = Array.isArray(body.brands) ? body.brands.map(String) : null
  const set = Object.keys(body).filter((k) => {
    const v = body[k]
    if (v === null || v === undefined || v === '') return false
    return Array.isArray(v) ? v.length > 0 : true
  })
  return {
    brands: brands && brands.length ? brands.slice(0, 40) : null,
    dateFrom: body.dateFrom ?? null,
    dateTo: body.dateTo ?? null,
    detail: set.length ? { filters: set.sort() } : null,
  }
}

export function usageMiddleware(req, res, next) {
  // Captured now rather than in the listener: Express rewrites req.url as a
  // request passes through a mounted router, so by 'finish' the path can read
  // "/component-level" rather than "/api/component-level". The same trap the
  // alert-clearing middleware documents in index.js.
  const route = (req.originalUrl || req.url || '').split('?')[0]
  const started = Date.now()

  res.on('finish', () => {
    try {
      if (!req.user || SKIP.has(route)) return
      const { brands, dateFrom, dateTo, detail } = filtersOf(req.body)
      record({
        // A refusal is the most interesting row in the table: it is
        // somebody reaching for a page their grant does not cover.
        type: res.statusCode === 403 ? EVENT.DENIED : EVENT.VIEW,
        user: req.user,
        page: pageOf(req),
        route,
        method: req.method,
        status: res.statusCode,
        ms: Date.now() - started,
        success: res.statusCode < 400,
        brands,
        dateFrom,
        dateTo,
        detail,
        sessionKey: sessionKey(req.sessionToken),
        ip: clientIp(req),
        userAgent: req.headers['user-agent'] ?? null,
      })
    } catch {
      /* a request must not fail because its usage row did not */
    }
  })

  next()
}
