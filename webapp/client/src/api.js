/**
 * Raised when the session has gone (expired, revoked, or an admin suspended the
 * account). The shell listens for this and returns to the login screen instead
 * of showing a generic error.
 */
export class UnauthorizedError extends Error {}

/*
 * Telling "the server broke" apart from "the server was not there".
 *
 * The API answers a fault with {"error": "..."} and the message goes on screen.
 * Nothing answers at all when the server is between restarts — in development
 * the dev proxy replies 500 with a plain-text body, in production the platform
 * replies 502 or 503, and a dropped connection makes fetch reject outright.
 * All three used to arrive as the bare "Request failed (500)", which reads as a
 * fault in the data somebody has just selected and sends them looking in
 * entirely the wrong place.
 *
 * So a response with no error field in it is reported as what it is, and marked
 * for one retry.
 */
const UNREACHABLE = new Set([500, 502, 503, 504])
const UNREACHABLE_TEXT =
  'The server is not responding — it may be restarting. Press Retry in a moment.'

function unreachable(message) {
  const err = new Error(message)
  err.retryable = true
  return err
}


/**
 * The page the reader is on, sent with each report request.
 *
 * A module-level value rather than a parameter on fifty call sites: every
 * request made while a tab is open belongs to that tab, so the shell sets it
 * once when the tab changes and nothing else has to carry it.
 */
let currentPage = null
export const setRequestPage = (page) => {
  currentPage = typeof page === 'string' && page ? page.slice(0, 60) : null
}

/**
 * What went wrong, in the console, in enough detail to act on.
 *
 * The banner on screen carries one sentence, which is right for the reader and
 * useless for anybody diagnosing it: it names neither the endpoint, nor the
 * status, nor the filters that produced it. Pressing F12 should answer "what
 * broke and with what" without having to reproduce anything.
 *
 * Grouped and collapsed so a page with three failing calls is three lines
 * until one is opened, and timed so a slow failure can be told from a fast one.
 */
function logFailure({ method, path, status, error, body, ms }) {
  /* eslint-disable no-console */
  try {
    console.groupCollapsed(
      `%c[API]%c ${method} /api${path} %c${status ?? 'network'}%c — ${error?.message ?? error}`,
      'color:#fff;background:#b3243f;padding:1px 5px;border-radius:3px',
      'font-weight:600',
      'color:#b3243f;font-weight:700',
      'color:inherit;font-weight:400'
    )
    console.log('endpoint   ', `${method} /api${path}`)
    console.log('status     ', status ?? '(no response — server unreachable)')
    console.log('took       ', `${ms} ms`)
    console.log('message    ', error?.message ?? String(error))
    if (body && typeof body === 'object') {
      console.log('brands     ', body.brands ?? '(none)')
      console.log('dates      ', body.dateFrom || body.dateTo ? `${body.dateFrom} .. ${body.dateTo}` : '(none)')
      const slicers = ['locations', 'products', 'articles', 'items', 'nodeTypes', 'prepStatus']
        .filter((k) => body[k]?.length)
        .map((k) => `${k}=${body[k].length}`)
      console.log('slicers    ', slicers.length ? slicers.join(' · ') : '(none)')
      console.log('full body  ', body)
    }
    if (error?.stack) console.log('stack      ', error.stack)
    console.log('what next  ', 'Check the server console for the matching [api] line, or webapp/data/error.log')
    console.groupEnd()
  } catch {
    /* a console that refuses must not break the request path */
  }
  /* eslint-enable no-console */
}

/*
 * Anything that escapes entirely still gets named.
 *
 * A render error or a stray rejection otherwise reaches the console as a bare
 * stack with no indication that it came from this application at all.
 */
if (typeof window !== 'undefined' && !window.__dfErrorHooks) {
  window.__dfErrorHooks = true
  window.addEventListener('error', (e) => {
    // eslint-disable-next-line no-console
    console.error('[app] uncaught error', { message: e.message, source: e.filename, line: e.lineno, error: e.error })
  })
  window.addEventListener('unhandledrejection', (e) => {
    if (e.reason?.name === 'AbortError') return // a superseded request, not a fault
    // eslint-disable-next-line no-console
    console.error('[app] unhandled promise rejection', e.reason)
  })
}

async function request(method, path, body, { signal } = {}) {
  const started = Date.now()
  let res
  try {
    res = await fetch(
      `/api${path}`,
      method === 'GET' && !signal
        ? undefined
        : {
            method,
            signal,
            ...(method === 'GET'
              ? {}
              : {
                  headers: {
                    'Content-Type': 'application/json',
                    /*
                     * Which page asked - 28 Nov 2026, for the usage log.
                     *
                     * The route alone cannot say: Stock Article, Production
                     * and Swish Bakery all draw /api/component-level, so a
                     * server-side guess would attribute three pages to one.
                     * Sent on the report POSTs only; the GET fast path above
                     * passes no init at all and is left exactly as it was.
                     */
                    ...(currentPage ? { 'X-Df-Page': currentPage } : {}),
                  },
                  body: JSON.stringify(body ?? {}),
                }),
          }
    )
  } catch (err) {
    // A caller that walked away is not a failure to report — the effect that
    // started this has already been replaced by a newer one.
    if (err?.name === 'AbortError') throw err
    // fetch rejects only when the request never reached a server at all.
    logFailure({ method, path, status: null, error: err, body, ms: Date.now() - started })
    throw unreachable(UNREACHABLE_TEXT)
  }

  const json = await res.json().catch(() => null)

  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent('df:unauthorized'))
    throw new UnauthorizedError(json?.error || 'Session expired')
  }
  /*
   * A refused page means the shell is out of date, so it goes and finds out.
   *
   * Permissions are read fresh from the account row on every request, but the
   * shell is built once from the session it fetched when the tab was opened.
   * Take a page away from somebody while they are looking at it and the server
   * starts refusing them while the rail carries on offering the tab — which is
   * exactly what "he can still see the whole dashboard" looks like from the
   * outside, and it lasts until they happen to reload.
   *
   * Re-reading the session on a 403 closes that window: the rail rebuilds from
   * what they may open now, and the page they cannot open is no longer one of
   * them. The error still surfaces — this only makes the shell agree with it.
   */
  if (res.status === 403) window.dispatchEvent(new CustomEvent('df:forbidden'))

  if (!res.ok) {
    const err = json?.error
      ? new Error(json.error)
      : UNREACHABLE.has(res.status)
        ? unreachable(`${UNREACHABLE_TEXT} (${res.status})`)
        : new Error(`Request failed (${res.status})`)
    /*
     * The status travels with the error, from 1 Oct 2026.
     *
     * Without it every caller sees only a message, so a refusal that is part of
     * normal operation - a 409 meaning "that job is already running" - is
     * indistinguishable from a server fault and gets shown as one. A caller
     * that wants to treat a particular status as information now can; nothing
     * that ignores it behaves any differently.
     */
    err.status = res.status
    logFailure({ method, path, status: res.status, error: err, body, ms: Date.now() - started })
    throw err
  }
  return json ?? {}
}

/**
 * One retry, for reads only.
 *
 * A restart takes a second or two, and a page that fails for the whole of it
 * makes the reader press Retry for something they did not cause. Reads are safe
 * to repeat; writes are not, so they go through `send` and fail on the spot
 * rather than risk sending an email or creating a user twice.
 */
/**
 * Reads survive a restart; writes do not get the chance.
 *
 * The server reopens a two-gigabyte local database before it listens, so a
 * restart is several seconds during which nothing answers and the dev proxy
 * returns a bare 500. One retry after 900ms was not enough to cover that, and
 * the reader got an error banner for something that fixed itself a moment
 * later. Three attempts over five seconds were not enough either.
 *
 * Timed on 8 Sep 2026 rather than guessed at again: touching a server file and
 * polling until the health endpoint reported the database open, the API was
 * unreachable for 9.0 seconds and fully answering at 12.4. Against that, a
 * five-second budget expires while the server is still starting, which is
 * exactly the banner it was meant to prevent — reported from the Stock Article
 * page, where every filter change is one of these reads.
 *
 * Six attempts over about twenty-five seconds covers that with room for a
 * colder start. The cost is stated plainly: a genuinely dead server now takes
 * twenty-five seconds to say so instead of five. That is the right trade for a
 * read, because the common case by far is a server that is coming back.
 *
 * Reads only. A write repeated is an email sent twice or a user created twice,
 * so those go through `send` and fail on the spot.
 */
const RETRY_DELAYS = [900, 1800, 3000, 5000, 7000, 7000]

async function read(method, path, body, options) {
  let lastError
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      return await request(method, path, body, options)
    } catch (err) {
      lastError = err
      // Only a server that could not be reached is worth asking again.
      if (!err.retryable) throw err
      // Nobody is waiting for this any more.
      if (options?.signal?.aborted) throw err
      if (attempt === RETRY_DELAYS.length) break
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]))
    }
  }
  throw lastError
}

/*
 * One request at a time for any given GET, however many callers ask.
 *
 * React runs every effect twice in development, so a component that fetches on
 * mount fetches twice. Measured on 15 Oct 2026 from the request ledger, opening
 * the Admin page issued two of each of its eight reads — and the expensive one
 * is not cheap to double: /admin/model-review is eighteen Power BI queries and
 * took 61 and 76 seconds running alongside itself. Those two copies occupied
 * the Power BI concurrency gate between them, which is shared, so every other
 * page waited behind a duplicate of something nobody asked for twice.
 *
 * The debounce in `useData` already absorbs this for the pages, because the
 * first mount's timer is cleared before it fires. Nothing absorbed it for the
 * calls made straight from an effect, which is most of the admin screens.
 *
 * This is DEDUPE and not a cache: the entry lives exactly as long as the
 * request does, so nobody is ever handed a figure that was already on screen.
 * The only thing it rules out is asking the same question twice at the same
 * moment, which has no answer of its own.
 */
const inflightGets = new Map()

/** Reads a JSON endpoint, routing an expired session back to the login screen. */
const get = (path) => {
  const held = inflightGets.get(path)
  if (held) return held

  const promise = read('GET', path)
  inflightGets.set(path, promise)
  /*
   * Cleared by identity, so a later request for the same path cannot be
   * removed by an earlier one finishing. The trailing catch is not
   * indifference — the rejection belongs to whoever called `get`, and without
   * it this derived promise is one nothing handles, which Node and the browser
   * both report as an unhandled rejection.
   */
  promise
    .finally(() => {
      if (inflightGets.get(path) === promise) inflightGets.delete(path)
    })
    .catch(() => {})
  return promise
}

/** POST/PATCH/DELETE share one path so they share one set of error rules. */
const send = (method, path, body) => request(method, path, body)

const post = (path, body) => send('POST', path, body)

/** `month` and `brands` as a query string for the Monthly MC Analysis reads. */
const costingQs = ({ month, brands }) => {
  const p = new URLSearchParams()
  if (month) p.set('month', month)
  if (Array.isArray(brands) && brands.length) p.set('brands', brands.join(','))
  return p.toString()
}

/** The report queries: reads, whatever verb carries their filters. */
const query = (path, body, options) => read('POST', path, body, options)

/**
 * The query string both Sales Plan downloads share.
 *
 * Empty values are dropped rather than sent blank, so "all brands, whole year"
 * is the same request it has always been and the routes keep their defaults.
 */
const planQuery = (year, { brand, month } = {}) => {
  const q = new URLSearchParams()
  if (year) q.set('year', String(year))
  if (brand) q.set('brand', String(brand))
  if (month) q.set('month', String(month))
  const s = q.toString()
  return s ? `?${s}` : ''
}

export const api = {
  /*
   * The session check, with a deadline.
   *
   * This is the first request the application makes and nothing renders until
   * it answers, so a request that never answers is a spinner that never stops.
   * That is not hypothetical: the server restarts on every code change and
   * spends a moment opening a two-gigabyte local database before it listens, and
   * anybody who reloads inside that window waited for ever on "Checking your
   * session".
   *
   * Eight seconds, then an error the shell can act on — offering to try again is
   * a far better answer than a spinner, and much better than silently deciding
   * the visitor is signed out when the truth is the server was busy.
   */
  me: async () => {
    let res
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch('/api/auth/me', { signal: AbortSignal.timeout(10000) })
        break
      } catch (err) {
        lastErr = err
        // eslint-disable-next-line no-console
        console.warn(`[app] session check attempt ${attempt + 1} failed`, err?.name)
        if (attempt < 2) await new Promise((r) => setTimeout(r, 3000))
      }
    }
    if (!res) {
      const timedOut = lastErr?.name === 'TimeoutError' || lastErr?.name === 'AbortError'
      // eslint-disable-next-line no-console
      console.error('[app] session check failed after retries', { timedOut, error: lastErr })
      throw unreachable(
        timedOut
          ? 'The server did not answer in time — it may still be starting up.'
          : UNREACHABLE_TEXT
      )
    }
    if (res.status === 401) return null
    if (!res.ok) {
      if (UNREACHABLE.has(res.status)) throw unreachable(`${UNREACHABLE_TEXT} (${res.status})`)
      throw new Error(`Could not read session (${res.status})`)
    }
    return res.json()
  },
  logout: () => post('/auth/logout'),
  brands: async () => {
    const res = await fetch('/api/brands')
    if (res.status === 401) {
      window.dispatchEvent(new CustomEvent('df:unauthorized'))
      throw new UnauthorizedError('Session expired')
    }
    if (!res.ok) throw new Error(`Could not load brands (${res.status})`)
    return res.json()
  },
  health: async () => {
    const res = await fetch('/api/health')
    if (!res.ok) throw new Error(`Server not reachable (${res.status})`)
    return res.json()
  },
  slicers: (filters, options) => query('/slicers', filters, options),
  summary: (filters, options) => query('/summary', filters, options),
  context: (filters, options) => query('/context', filters, options),
  productLevel: (filters, options) => query('/product-level', filters, options),
  componentLevel: (filters, options) => query('/component-level', filters, options),
  // PM vs MC theoretical per branch per month - the Variance page's branch tab.
  branchVariance: (filters, options) => query('/consumption/branch-monthly', filters, options),
  // Why PM and MC theoretical differ, live from MC's Oracle - the "Why they differ" tab.
  theoreticalDrivers: (filters, options) =>
    query('/consumption/theoretical-drivers', filters, options),
  /*
   * Monthly MC Analysis - 19 Nov 2026. Its own router, /api/costing, because it
   * is the page that writes classifications (to Snowflake, server-side).
   * Reads go through `read` so they survive a restart; the classification
   * change goes through `post` and is never repeated.
   */
  costingAnalysis: ({ month, brands } = {}, options) =>
    read('GET', `/costing/analysis?${costingQs({ month, brands })}`, undefined, options),
  costingAlerts: ({ month, brands } = {}, options) =>
    read('GET', `/costing/alerts?${costingQs({ month, brands })}`, undefined, options),
  costingHistory: (article) => read('GET', `/costing/history?article=${encodeURIComponent(article)}`),
  costingClassify: ({ articleId, classification, expectedVersion }) =>
    post('/costing/classification', { articleId, classification, expectedVersion }),
  costingRunAlerts: () => post('/costing/alerts/run', {}),
  /*
   * The new-branch forecast - a POST, because it is defined by what the user
   * typed rather than by a resource that exists, and nothing is stored.
   */
  newStoreForecast: (body) => post('/new-store/forecast', body),
  newStoreProducts: ({ brand, openingDate }) =>
    get(`/new-store/products?brand=${encodeURIComponent(brand)}&openingDate=${encodeURIComponent(openingDate)}`),
  // Which menu items use one article, and how much of it each takes.
  articleUsage: (filters, options) => query('/article-usage', filters, options),
  /* The lookup behind "Find an article" — a GET, because it takes one term and
     no filters, and it must work whatever the page is currently showing. */
  articleLookup: (q) => get(`/article-lookup?q=${encodeURIComponent(q)}`),
  // Warehouse Insights reads the article figures from componentLevel above —
  // the same rows the Stock Article page draws — and only the daily series from
  // its own endpoint, which is aggregated on the server.
  warehouseTrend: (filters, options) => query('/warehouse-trend', filters, options),
  // Warehouse stock against what left it, week by week.
  sohTrend: (filters, options) => query('/soh-trend', filters, options),
  // Sales value by month, and the pace the current month is running at.
  salesRunRate: (filters, options) => query('/sales-runrate', filters, options),
  // Admin-only: why the warehouse forecast misses, article by article.
  warehouseDiagnostics: (filters, options) => query('/warehouse-diagnostics', filters, options),
  productionPlan: (filters, options) => query('/production-plan', filters, options),
  // Store Supply & Forecast - 3 Dec 2026: on the page's own filters.
  storeProducts: (filters, options) => query('/store-workspace/products', filters, options),
  storeArticles: (filters, options) => query('/store-workspace/articles', filters, options),
  // Tomorrow's totals without tomorrow's rows, for the Overview card.
  productionPlanKpis: (filters, options) => query('/production-plan/kpis', filters, options),
  clearCache: () => post('/cache/clear'),

  admin: {
    users: () => get('/admin/users'),
    /*
     * The locally built product forecast.
     *
     * `rows` is a GET with its filters in the query string rather than a POST
     * body, because it is a read and nothing about it is created - which also
     * means the browser and the `get` de-duplicator can both do their jobs.
     */
    localForecastStatus: () => get('/admin/local-forecast/status'),
    localForecastBuild: (body) => post('/admin/local-forecast/build', body ?? {}),
    localForecastVerify: (brand, date) =>
      get(`/admin/local-forecast/verify?brand=${encodeURIComponent(brand)}&date=${encodeURIComponent(date)}`),
    localForecastRows: ({ from, to, brands = [], branches = [], limit } = {}) => {
      const q = new URLSearchParams()
      if (from) q.set('from', from)
      if (to) q.set('to', to)
      if (brands.length) q.set('brands', brands.join(','))
      if (branches.length) q.set('branches', branches.join(','))
      if (limit) q.set('limit', String(limit))
      return get(`/admin/local-forecast?${q.toString()}`)
    },
    yearOutputStatus: () => get('/admin/year-output/status'),
    yearOutputProduct: ({ brand, dateFrom, dateTo, location, plu, product, limit, offset } = {}) => {
      const q = new URLSearchParams()
      if (brand) q.set('brand', brand)
      if (dateFrom) q.set('dateFrom', dateFrom)
      if (dateTo) q.set('dateTo', dateTo)
      if (location) q.set('location', location)
      if (plu) q.set('plu', plu)
      if (product) q.set('product', product)
      if (limit) q.set('limit', String(limit))
      if (offset) q.set('offset', String(offset))
      return get(`/admin/year-output/product?${q.toString()}`)
    },
    yearOutputIngredient: ({ brand, dateFrom, dateTo, location, plu, article, item, limit, offset } = {}) => {
      const q = new URLSearchParams()
      if (brand) q.set('brand', brand)
      if (dateFrom) q.set('dateFrom', dateFrom)
      if (dateTo) q.set('dateTo', dateTo)
      if (location) q.set('location', location)
      if (plu) q.set('plu', plu)
      if (article) q.set('article', article)
      if (item) q.set('item', item)
      if (limit) q.set('limit', String(limit))
      if (offset) q.set('offset', String(offset))
      return get(`/admin/year-output/ingredient?${q.toString()}`)
    },
    yearOutputBuild: () => post('/admin/year-output/build'),
    analytics: (days) => get(`/admin/analytics${days ? `?days=${days}` : ''}`),
    audit: () => get('/admin/audit'),
    // The catalogue of every figure and the measure or formula behind it.
    calculations: () => get('/admin/calculations'),
    createUser: (body) => post('/admin/users', body),
    updateUser: (id, body) => send('PATCH', `/admin/users/${id}`, body),
    deleteUser: (id) => send('DELETE', `/admin/users/${id}`),
    insights: () => get('/admin/insights'),
    runInsights: () => post('/admin/insights/run'),
    ackInsights: (day) => post('/admin/insights/ack', { day }),
    alerts: () => get('/admin/alerts'),
    modelReview: (refresh) => get(`/admin/model-review${refresh ? '?refresh=1' : ''}`),
    nonRecipeForecast: (refresh) => get(`/admin/non-recipe-forecast${refresh ? '?refresh=1' : ''}`),
    cube: () => get('/cube'),
    // Deliberately the admin route, not the read-only one: this starts work.
    rebuildCube: () => post('/admin/cube/backfill'),
    // Fills cube_outbound_monthly, which the warehouse forecast is measured over.
    // Started by an admin only; nothing calls it automatically.
    refreshOutbound: () => post('/admin/cube/outbound'),
    emailTransport: () => get('/admin/email/transport'),
    connectMailbox: () => get('/admin/email/mailbox/connect'),
    disconnectMailbox: () => post('/admin/email/mailbox/disconnect'),
    resolveAlert: (id) => post(`/admin/alerts/${id}/resolve`),
    resolveAllAlerts: () => post('/admin/alerts/resolve-all'),
    emailRecipients: () => get('/admin/email/recipients'),
    createRecipient: (body) => post('/admin/email/recipients', body),
    updateRecipient: (id, body) => send('PATCH', `/admin/email/recipients/${id}`, body),
    deleteRecipient: (id) => send('DELETE', `/admin/email/recipients/${id}`),
    // Two calls, same body: without `commit` the server only says what it would do.
    importRecipients: (text, commit = false) => post('/admin/email/recipients/import', { text, commit }),
    setRecipientsActive: (active) => post('/admin/email/recipients/active', { active }),
    // Sales for a brand with no semantic model — same two-step as the import above.
    importedSales: (brand = 'FM') => get(`/admin/sales/imported?brand=${encodeURIComponent(brand)}`),
    importSales: (brand, text, commit = false) => post('/admin/sales/import', { brand, text, commit }),
    // A brand sales figure for a year the models do not reach — see
    // server/insights/salesPlan.js. An empty value removes the plan.
    salesPlan: (year) => get(`/admin/sales-plan${year ? `?year=${year}` : ''}`),
    saveSalesPlan: (brand, year, value) => post('/admin/sales-plan', { brand, year, value }),
    // The plan exploded to product and article level, for download. Read
    // through the same paths the pages use, so the figures cannot drift.
    // `brand` and `month` narrow both the table and the sheet it downloads, so
    // the two are built by the same call and cannot disagree.
    salesPlanProducts: (year, opts = {}) =>
      get(`/admin/sales-plan/products${planQuery(year, opts)}`),
    salesPlanArticles: (year, opts = {}) =>
      get(`/admin/sales-plan/articles${planQuery(year, opts)}`),
    refreshSales: (brand) => post('/admin/sales/refresh', { brand }),
    // Refill the value columns the constant divides by, without a whole backfill.
    refillSalesValues: () => post('/admin/cube/sales-values'),
    emailCheck: () => get('/admin/email/check'),
    sendEmail: (opts) => post('/admin/email/send', opts ?? {}),
    freezeStatus: (month) => get(`/integration/freeze/status?month=${encodeURIComponent(month)}`),
    freezeList: () => get('/integration/freeze/list'),
    freezeSnapshot: (month) => get(`/integration/freeze/snapshot?month=${encodeURIComponent(month)}`),
    freezeExecute: (month) => post('/integration/freeze/execute', { month }),
    freezeRevise: (body) => post('/integration/freeze/revise', body),
  },
  supplierPreview: (month, { breakdown } = {}) => {
    const q = new URLSearchParams({ month })
    if (breakdown) q.set('breakdown', breakdown)
    return get(`/integration/preview?${q.toString()}`)
  },
}

// --- formatting -------------------------------------------------------------

const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const nf2 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export const fmtInt = (v) => (v === null || v === undefined || v === '' ? '–' : nf0.format(Math.round(Number(v))))

/**
 * A quantity, rounded — except when rounding would call it nothing.
 *
 * `fmtInt` rounds 0.35 to "0", which is fine for a total and wrong for a row:
 * a forecast of 0.2 against an actual of 0.4 printed as "0" and "0" beside an
 * accuracy of 50%, and there is no way to check that from what is on screen.
 * The accuracy was right and the two numbers next to it were not.
 *
 * So anything real but under half a unit keeps two decimals, and everything
 * else formats as before. Fractional quantities are ordinary here — a recipe
 * asks for grams of something sold by the kilogram.
 */
export const fmtQty = (v) => {
  if (v === null || v === undefined || v === '') return '–'
  const n = Number(v)
  if (!Number.isFinite(n)) return '–'
  /*
   * Small fractional quantities keep their decimals.
   *
   * Rounding is fine for 296,470 and a lie for 1.09: a forecast of 0.72 against
   * an actual of 1.09 printed as "1" and "1" beside an accuracy of 66.3%, and
   * there is no way to check that from anything on screen. It reads as a broken
   * measure when the measure is right and the display is wrong.
   *
   * Under ten and not a whole number, show two decimals. Above that the
   * fraction cannot move the percentage enough to matter, and the digits would
   * only make a wide column of round numbers harder to scan. Recipes ask for
   * grams of things the warehouse ships by the kilogram, so these rows are
   * ordinary rather than exceptional.
   */
  if (n !== 0 && Math.abs(n) < 10 && !Number.isInteger(n)) return n.toFixed(2)
  return nf0.format(Math.round(n))
}

export const fmtNum = (v) => (v === null || v === undefined || v === '' ? '–' : nf2.format(Number(v)))

/** Compact axis label: 60000 -> '60k'. */
export const compactInt = (v) => {
  const n = Number(v)
  if (!Number.isFinite(n)) return ''
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}m`
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(n % 1000 ? 1 : 0)}k`
  return nf0.format(n)
}

export const fmtPct = (v, digits = 1) =>
  v === null || v === undefined || Number.isNaN(Number(v))
    ? '–'
    : `${(Number(v) * 100).toFixed(digits)}%`

export const fmtSignedPct = (v, digits = 1) => {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '–'
  const n = Number(v) * 100
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`
}

export const fmtDate = (iso) => {
  if (!iso) return '–'
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })
}

export const fmtLongDate = (iso) => {
  if (!iso) return '–'
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })
}

/** Download an array of row objects as CSV. */
/**
 * The byte-order mark Excel looks for, written as an escape rather than as the
 * character itself - an invisible literal in source is a thing an editor, a
 * formatter or a careless paste can quietly remove.
 */
const BOM = '\ufeff'

export function downloadCsv(filename, rows, columns, notes) {
  if (!rows?.length) return
  const cols = columns ?? Object.keys(rows[0]).map((key) => ({ key, label: key }))
  const escape = (v) => {
    if (v === null || v === undefined) return ''
    const s = String(v)
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }

  /*
   * A column Excel must not read as a number.
   *
   * A Product PLU is an identifier that happens to be digits - 83001108300122
   * is fourteen of them - and Excel's General format turns anything past
   * eleven digits into scientific notation, so the download showed
   * "8.30011E+13" where the reader needed the code. Past fifteen significant
   * digits it is worse than cosmetic: the value is stored as a double and the
   * trailing digits are replaced by zeros, so the real PLU is gone from the
   * file rather than merely displayed oddly.
   *
   * `="..."` is what forces it, and it has to be a formula: quoting alone does
   * not stop the conversion, and a leading apostrophe survives into the cell
   * as a character. Opt-in per column rather than applied to every long
   * number, so no existing download changes and nothing that genuinely IS a
   * quantity stops being one.
   */
  const cell = (v, col) => {
    if (!col?.text) return escape(v)
    if (v === null || v === undefined || v === '') return ''
    /*
     * The whole field is CSV-quoted, so the formula's own quotes are doubled
     * like any other literal: the field reads `"=""123"""` and unquotes to
     * `="123"`. Emitting a bare `="123"` would be a quote inside an unquoted
     * field - Excel forgives it, strict parsers do not, and a comma in the
     * value would split the row.
     */
    return `"=""${String(v).replace(/"/g, '""')}"""`
  }
  /*
   * Rows appended after the table, for a download that has to explain itself.
   *
   * Added 17 Sep 2026 for the Replenishment Planning export, whose figures are
   * almost all derived - "Target Cover 58" means nothing in a spreadsheet
   * without the arithmetic behind it, and a reader who opens the file a week
   * later has no tooltips to hover.
   *
   * Each entry is one CSV row, so the caller decides the layout rather than
   * this function imposing one. Optional, so every existing download is
   * byte-for-byte unchanged.
   */
  const extra = Array.isArray(notes)
    ? notes.map((line) => (Array.isArray(line) ? line.map(escape).join(',') : escape(line)))
    : []

  const csv = [
    cols.map((c) => escape(c.label)).join(','),
    ...rows.map((r) => cols.map((c) => cell(r[c.key], c)).join(',')),
    ...extra,
  ].join('\n')

  /*
   * A byte-order mark, so Excel reads this as UTF-8.
   *
   * The blob already declares `charset=utf-8`, and Excel ignores it: opening a
   * local CSV it falls back to the system codepage, so every byte outside ASCII
   * is misread. An em dash came out as "a EUR"", and the article names suffer
   * the same way - "4x7x28cm" and "SUUUBER(tm)" carry multi-byte characters
   * that mangle identically.
   *
   * The mark costs three bytes, is invisible in every reader that understands
   * it, and is what Excel looks for. Nothing else in the file changes.
   */
  const url = URL.createObjectURL(
    new Blob([BOM, csv], { type: 'text/csv;charset=utf-8;' })
  )
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}
