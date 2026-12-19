import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { gzip } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { config, missingSettings } from './config.js'
import { DATA_DIR } from './db/driver.js'
import { seedFirstAdmin } from './db/seed.js'
import { initDatabase } from './db/accounts.js'
import { attachUser } from './auth/middleware.js'
import { purgeExpiredSessions } from './auth/sessions.js'
import { api } from './routes/api.js'
import { integration } from './routes/integration.js'
import { perfMiddleware } from './perf.js'
import { usageMiddleware } from './usage/middleware.js'
import { startUsageLog, usageLogStatus } from './usage/log.js'
import { syncAccess } from './usage/access.js'
import { auth } from './routes/auth.js'
import { sso } from './routes/sso.js'
import { admin } from './routes/admin.js'
import { costing } from './routes/costing.js'
import { startCostingAlertSchedule } from './costing/alerts.js'
import { startDigestSchedule } from './insights/digest.js'
import { startMailSchedule } from './mail/runner.js'
import { startPrewarm } from './warm.js'
import { startReplayWarm } from './replayWarm.js'
import { rememberedRoutes } from './responseCache.js'
import { profileIfAsked } from './cpuProfile.js'
import { loadScope } from './auth/middleware.js'
import { startCubeSchedule, cubeState } from './cube/schedule.js'
import { loadCoverage } from './cube/query.js'
import { loadSalesPlans, salesPlans } from './insights/salesPlan.js'
import { ensurePlanShape } from './cube/planShape.js'
import { ensurePlanSource } from './cube/planSource.js'
import { startRecipeCapture } from './mc/recipeVersions.js'
import { readDailyTotals } from './insights/datedPm.js'
import { pg } from './db/accounts.js'
import { fileGetUser } from './auth/userStore.js'
import { startFreezeSchedule, CHECK_INTERVAL_MS } from './insights/freezeScheduler.js'
import { cachedMonthV2, monthsBetween, SYSTEM_USER } from './routes/integration.js'

/**
 * Give every saved plan the seasonal shape it needs, once, at boot.
 *
 * Figures typed before the shape existed have none, and without one a plan is
 * not usable and its year goes quiet. Fetching here means an existing plan
 * starts working on the first boot after this change rather than waiting for
 * somebody to re-save it.
 *
 * Failures are logged and swallowed. A model that cannot be reached must not
 * stop the server coming up; the plan simply stays unusable until the next try,
 * which is the same state it was already in.
 */
async function backfillPlanShapes() {
  const wanted = salesPlans().filter((p) => !p.shape)
  if (!wanted.length) return
  for (const plan of wanted) {
    try {
      const got = await ensurePlanShape(plan.brand, plan.year)
      if (got.source) console.log(`  [plan] ${plan.brand} ${plan.year} shape from ${got.source} ${got.from}`)
      else console.log(`  [plan] ${plan.brand} ${plan.year} ${got.skipped ?? 'no shape'}`)
    } catch (err) {
      console.log(`  [plan] ${plan.brand} ${plan.year} shape failed: ${String(err.message).slice(0, 80)}`)
    }
  }
  await loadSalesPlans()
}

/**
 * The model's own annual figure for each planned year, fetched once.
 *
 * The same argument as `backfillPlanShapes` above, for the other half of a
 * plan. A plan year with no stored source figure falls back to whatever was
 * typed, and the typed figures were measured on 20 Oct 2026 at 16-78% above
 * the model's own forecast - so a plan left un-backfilled is not merely
 * incomplete, it is inflated. Fetching here means the correction applies on
 * the first boot after this change rather than at the next nightly run.
 *
 * Failures are logged and swallowed, for the same reason: an unreachable model
 * must not stop the server, and the brand simply keeps the state it had.
 */
async function backfillPlanSources() {
  const years = [...new Set(salesPlans().map((p) => p.year))]
  if (!years.length) return
  for (const year of years) {
    for (const brand of config.brands) {
      try {
        const got = await ensurePlanSource(brand.code, year)
        if (got.cached) continue
        if (got.total) {
          console.log(`  [plan] ${brand.code} ${year} size ${Math.round(got.total).toLocaleString('en-US')} from the model`)
        } else {
          console.log(`  [plan] ${brand.code} ${year} ${got.skipped ?? got.error ?? 'no source figure'}`)
        }
      } catch (err) {
        console.log(`  [plan] ${brand.code} ${year} size failed: ${String(err.message).slice(0, 80)}`)
      }
    }
  }
  await loadSalesPlans()
}
import { raise, clear, isOpen, loadOpenAlerts } from './insights/alerts.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const clientDist = path.join(__dirname, '..', 'client', 'dist')

/**
 * The route an alert belongs to, stable wherever it is read from.
 *
 * `originalUrl` is the one property Express never rewrites; the query string is
 * dropped so two calls to the same endpoint with different filters fold into a
 * single alert rather than one per parameter combination.
 */
const routePath = (req) => req.originalUrl.split('?')[0]
const routeKey = (req) => `app:${req.method}:${routePath(req)}`

const app = express()

/*
 * Readiness gate — 7 Dec 2026, fixed 13 Dec 2026.
 *
 * The port opens BEFORE the database, so the deploy's health check gets an
 * HTTP response within seconds. The liveness endpoint below answers 200
 * immediately — even while the database is still initialising — so the
 * deploy system sees a working page and passes the health check. Every OTHER
 * request gets 503 until the database is ready.
 */
let dbReady = false
let dbFailed = false
let dbError = null
let shuttingDown = false

app.get('/', (req, res, next) => {
  if (dbReady && !shuttingDown) return next()
  const status = shuttingDown ? 'shutting-down' : dbFailed ? 'failed' : 'starting'
  res.status(200).json({ status, ...(dbError ? { detail: dbError } : {}) })
})

app.use((req, res, next) => {
  if (dbReady && !shuttingDown) return next()

  if (shuttingDown) {
    res.set('Connection', 'close')
    return res.status(503).json({ error: 'Server is shutting down.' })
  }

  if (dbFailed) {
    return res.status(503).json({
      error: 'Database initialization failed — the server cannot serve requests.',
      detail: dbError ?? 'Unknown error',
    })
  }
  res.status(503).json({ error: 'Starting up — the database is still initialising.' })
})
// Behind IIS or a reverse proxy this makes req.ip the real client address.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 0)
app.use(express.json({ limit: '1mb' }))

// Every request learns who is signed in; individual routes decide what that means.
app.use(attachUser)
/**
 * A route that starts working again clears its own alert.
 *
 * Without this, a fault recorded during a network blip sits on the admin page
 * indefinitely even though the route recovered minutes later — which teaches
 * people to ignore the alert list. Power BI alerts already self-heal this way
 * when the digest next reads a brand successfully; this does the same for
 * routes.
 */
app.use((req, res, next) => {
  // Captured now, not inside the listener. Express rewrites req.url as a
  // request passes through a mounted router, so by the time 'finish' fires
  // req.path can read "/slicers" rather than "/api/slicers" — which silently
  // produced a key that matched nothing and cleared nothing.
  const key = routeKey(req)
  res.on('finish', () => {
    if (res.statusCode >= 500) return
    if (isOpen(key)) clear(key)
  })
  next()
})

// Before the routers, so every API request carries a ledger.
app.use('/api', perfMiddleware)

/*
 * And a usage row, for the people side of the same question - 28 Nov 2026.
 *
 * After `attachUser` above, so the event can name who made the request, and
 * after `perfMiddleware` so the two listeners fire in a settled order. It
 * records on 'finish' and never awaits anything; see usage/log.js.
 */
app.use('/api', usageMiddleware)

/*
 * Nothing was compressed. Not the JSON, not the bundle.
 *
 * Express does not compress anything by default and nothing here had been added
 * to. The production plan for nine brands is 4.7 MB of JSON on the wire; the
 * client bundle is another half a megabyte. Both are text, both compress about
 * ten to one, and on any connection slower than a local socket that transfer is
 * most of what the reader is waiting for — the server had already finished its
 * work in a tenth of a second.
 *
 * Written against node's own zlib rather than pulling in a package, and
 * asynchronous rather than gzipSync: compressing four megabytes on the event
 * loop would stall every other request in flight to save one of them some
 * bytes.
 */
const MIN_GZIP = Number(process.env.GZIP_MIN_BYTES) || 1400

const wantsGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '')

app.use((req, res, next) => {
  if (!wantsGzip(req)) return next()
  const plain = res.json.bind(res)

  res.json = (body) => {
    const pre = res.locals._serializedJson
    let text
    if (typeof pre === 'string') {
      text = pre
      res.locals._serializedJson = undefined
    } else {
      try {
        text = JSON.stringify(body)
      } catch {
        return plain(body)
      }
    }
    // Below about one packet the gzip header costs more than it saves.
    if (text.length < MIN_GZIP) return plain(body)

    gzip(text, (err, buf) => {
      if (err) return plain(body)
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Content-Encoding', 'gzip')
      res.setHeader('Vary', 'Accept-Encoding')
      res.setHeader('Content-Length', buf.length)
      res.end(buf)
    })
    return res
  }

  next()
})

/*
 * The bundle, compressed once and kept.
 *
 * A build produces a handful of hashed files that never change, so they are
 * gzipped the first time somebody asks and held in memory afterwards. The hash
 * is in the filename, so a new build is a new key and the old entries fall out
 * of use rather than going stale.
 */
const packed = new Map()

app.use((req, res, next) => {
  if (!wantsGzip(req) || req.method !== 'GET') return next()
  if (!/\.(js|css|svg|json|map)$/.test(req.path)) return next()

  const file = path.join(clientDist, req.path)
  if (!file.startsWith(clientDist)) return next()

  const serve = (buf) => {
    res.setHeader('Content-Type', TYPES[path.extname(req.path)] ?? 'application/octet-stream')
    res.setHeader('Content-Encoding', 'gzip')
    res.setHeader('Vary', 'Accept-Encoding')
    // Hashed filenames, so this can be cached hard; index.html is not served here.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    res.setHeader('Content-Length', buf.length)
    res.end(buf)
  }

  const held = packed.get(req.path)
  if (held) return serve(held)

  fs.readFile(file, (readErr, raw) => {
    if (readErr) return next()
    gzip(raw, (err, buf) => {
      if (err) return next()
      packed.set(req.path, buf)
      serve(buf)
    })
  })
})

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

app.use('/api/auth', auth)
// SWiSH World single sign-on: GET /api/sso/handoff?token=… creates the same
// df_session as a Microsoft sign-in. Public by nature, so beside /api/auth and
// ahead of every router that requires a session. See routes/sso.js.
app.use('/api/sso', sso)
app.use('/api/admin', admin)
// Bearer-token machine access; ahead of `api`, which requires a session.
app.use('/api/integration', integration)
// The Costing Department's Monthly MC Analysis page - its own router because
// it is the one that writes to Snowflake. Ahead of `api` like the others.
app.use('/api/costing', costing)
app.use('/api', api)

/*
 * The one file that must never be cached.
 *
 * Every build gives the bundles new hashed names, and those are served with a
 * year of immutable caching because a hashed file's content can never change.
 * index.html is the opposite: it is the only thing that knows which hashes are
 * current, and a browser holding yesterday's copy asks for bundles that no
 * longer exist — a blank page that a hard reload fixes and nothing else does.
 *
 * So the shell revalidates every time. It is 833 bytes; the round trip costs
 * nothing next to being served a page that cannot start.
 */
const noStore = (res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.setHeader('Expires', '0')
}

// Serve the built SPA in production; in dev, Vite serves it and proxies /api.
app.use(
  express.static(clientDist, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) noStore(res)
    },
  })
)
app.get(/^\/(?!api\/).*/, (req, res, next) => {
  noStore(res)
  res.sendFile(path.join(clientDist, 'index.html'), (err) => {
    if (err) next()
  })
})

/**
 * Faults, on disk as well as on the console.
 *
 * The console is fine while somebody is watching it. Nobody is watching the
 * deployment's, and by the time a fault is reported the scrollback that held it
 * has usually gone — which is how "the calculated columns are blank" arrives
 * with no way to find out why.
 *
 * One file, capped and rotated, holding the last stack traces and the request
 * that produced them. Read it at <DATA_DIR>/error.log, or through the admin
 * alerts, which record the same faults but only their messages.
 */
const ERROR_LOG = path.join(DATA_DIR, 'error.log')
const ERROR_LOG_MAX = 1024 * 1024

export function logError(where, err, extra = null) {
  const line = [
    `[${new Date().toISOString()}] ${where}`,
    extra ? `  ${JSON.stringify(extra)}` : null,
    `  ${err?.stack || err?.message || String(err)}`,
    '',
  ]
    .filter((v) => v !== null)
    .join('\n')

  try {
    if (fs.existsSync(ERROR_LOG) && fs.statSync(ERROR_LOG).size > ERROR_LOG_MAX) {
      fs.renameSync(ERROR_LOG, `${ERROR_LOG}.1`)
    }
    fs.appendFileSync(ERROR_LOG, line)
  } catch {
    /* a log that cannot be written must never be the thing that breaks */
  }
}

// eslint-disable-next-line no-unused-vars -- Express identifies error middleware by arity
app.use((err, req, res, next) => {
  const status = err.status || 500
  if (status >= 500) {
    console.error('[api]', err)
    logError(`${req.method} ${routePath(req)}`, err, {
      brands: req.body?.brands,
      dateFrom: req.body?.dateFrom,
      dateTo: req.body?.dateTo,
      user: req.user?.email ?? null,
    })
    // Server faults are recorded so the admin sees them, rather than only the
    // one user who happened to hit the failing page.
    raise({
      source: 'app',
      // Keyed on the route, not the message, so a failing endpoint folds into
      // one alert however many people trip over it.
      key: routeKey(req),
      severity: 'critical',
      title: `${req.method} ${routePath(req)} failed`,
      detail: err.message,
    })
  }
  res.status(status).json({ error: err.message || 'Internal error' })
})

/*
 * A stray promise must not be able to take the site down.
 *
 * Node ends the process on an unhandled rejection. Inside a request that is
 * fine — Express catches it and answers 500. Outside one it is not: a rejection
 * in a scheduled job, a timer or a fire-and-forget write kills a server that
 * was otherwise answering perfectly, and every request in flight dies with it.
 * On a hosted deployment the platform restarts the container and the person
 * using the app sees an error with no message in it, on whatever page they
 * happened to be on — which is exactly how this presented.
 *
 * Staying up with one broken background task beats dropping every request, so a
 * rejection is logged, recorded as an alert an administrator can actually see,
 * and otherwise ignored.
 *
 * An uncaught exception is treated differently. That one can leave state
 * genuinely broken, so it is recorded and then allowed to end the process, and
 * the platform restarts it clean. The exit is deferred a moment so the alert
 * has a chance to reach the database first.
 */
function recordCrash(kind, err) {
  const message = err instanceof Error ? err.stack || err.message : String(err)
  console.error(`  [${kind}]`, message)
  return raise({
    source: 'app',
    key: `process:${kind}`,
    severity: 'critical',
    title: `Unhandled ${kind} in a background task`,
    detail: message.slice(0, 2000),
  })
}

process.on('unhandledRejection', (reason) => {
  logError('unhandledRejection', reason)
  recordCrash('rejection', reason)
})

process.on('uncaughtException', (err) => {
  logError('uncaughtException', err)
  recordCrash('exception', err).finally(() => {
    setTimeout(() => process.exit(1), 250).unref?.()
  })
})

/*
 * Open the port FIRST, initialise the database BEHIND it — 7 Dec 2026.
 *
 * The deploy's health check requires HTTP 200 from GET /. The old sequence
 * was: open PGlite (minutes when recovering a WAL), THEN listen. That made
 * the check see ECONNREFUSED and fail after 60 s.
 *
 * Now the port opens in under a second, and GET / answers 200 immediately
 * (the liveness handler above). While the database is still coming up,
 * every OTHER request gets 503. The health check passes, the deploy
 * succeeds, and the app starts serving once it is actually ready.
 */
const server = app.listen(config.port, () => {
  console.log(`\n  Port ${config.port} open — waiting for database…`)
  initServer()
})

/*
 * Stop accepting requests as soon as the process is asked to die.
 *
 * `--watch` sends SIGTERM on every code-change restart. Without this the old
 * process kept its port open and accepted requests while PGlite was already
 * closing, which made in-flight queries hang (the serial chain never resolved)
 * and left the response unfinished. The client saw a perpetual loading spinner
 * because useData swallows AbortErrors but never gets a response.
 *
 * The gate blocks new requests immediately; server.close() tells Node to stop
 * accepting connections once every in-flight response has been sent. The actual
 * exit comes from driver.js's shutdown handler, which calls process.exit(0)
 * after closing PGlite — that terminates any connection still lingering.
 */
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.prependOnceListener(sig, () => {
    if (shuttingDown) return
    shuttingDown = true
    dbReady = false
    server.close()
  })
}

async function initServer() {
  const t0 = Date.now()
  try {
    await profileIfAsked().catch(() => false)
    await initDatabase()
    await loadOpenAlerts()
    await loadSalesPlans()
    // Plan backfills behind the boot, same as before — see 6 Dec 2026 comment.
    ;(async () => {
      await backfillPlanShapes()
      await backfillPlanSources()
    })().catch((err) => console.log(`  [plan] backfill failed: ${String(err?.message).slice(0, 80)}`))
    await loadCoverage()
    await purgeExpiredSessions()
  } catch (err) {
    dbFailed = true
    dbError = err?.message ?? String(err)
    console.error(`\n  FATAL: database initialisation failed after ${((Date.now() - t0) / 1000).toFixed(1)}s`)
    console.error(`  ${err?.stack || err?.message || String(err)}`)
    console.error('  The server will answer 503 to every request until restarted.\n')
    return
  }

  dbReady = true
  console.log(`  Database ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`)

  const seeded = await seedFirstAdmin()
  if (seeded) {
    console.log('\n  Empty database - created administrators from ADMIN_EMAILS:')
    for (const email of seeded.admins) console.log(`    ${email}`)
    console.log('    They sign in with Microsoft; there is no password to hand out.')
  }

  console.log(`\n  BBT Product Forecast API  ->  http://localhost:${config.port}`)
  if (config.demoMode) {
    console.log('  Mode: DEMO (generated sample data, no Power BI calls)')
    console.log('  Set DEMO_MODE=0 in .env to query the live semantic model.\n')
  } else {
    const missing = missingSettings()
    console.log('  Mode: POWER BI executeQueries')
    console.log(`  Workspace ${config.pbi.workspaceId}`)
    console.log(`  Brands    ${config.brands.map((b) => b.code).join(', ')}`)
    if (missing.length) {
      console.log(`  WARNING: missing .env settings -> ${missing.join(', ')}`)
    }
    console.log('')
  }

  if (!config.demoMode) {
    startDigestSchedule()
    console.log(`  Daily digest scheduled for ${String(process.env.DIGEST_HOUR ?? 7).padStart(2, '0')}:00 local`)

    if (startMailSchedule()) {
      console.log(`  Daily reports scheduled for ${String(config.mail.hour).padStart(2, '0')}:00 local`)
      if (config.mail.testTo) console.log(`  MAIL_TEST_TO is set — every report goes to ${config.mail.testTo}`)
    } else {
      console.log('  Daily reports are off (set MAIL_ENABLED=1 to schedule them)')
    }

    const costingAlerts = startCostingAlertSchedule()
    if (costingAlerts) {
      console.log(`  MC variance alerts scheduled for ${String(costingAlerts.hour).padStart(2, '0')}:00 local`)
    } else {
      console.log('  MC variance alerts are off (Snowflake not configured, or COSTING_ALERTS_ENABLED=false)')
    }

    startRecipeCapture({ pg, dataDir: DATA_DIR, readDailyTotals })
      .then((on) => console.log(on ? '  MC recipe capture on: probe every 10 min, safety run 05:40 Kuwait' : '  MC recipe capture off (MC Oracle not configured)'))
      .catch((err) => console.warn(`  [mc-recipes] could not start: ${String(err.message).slice(0, 120)}`))

    if (startCubeSchedule()) {
      const c = await cubeState()
      console.log(
        `  Local copy on — ${c.rows.toLocaleString()} rows across ${c.brands.length} brand(s), ` +
          `refreshed every ${process.env.CUBE_REFRESH_MINUTES ?? 60} min, full rebuild at ${String(process.env.CUBE_BACKFILL_HOUR ?? 2).padStart(2, '0')}:00`
      )
    }

    if (startUsageLog()) {
      console.log('  Usage log on — sign-ins, page views and access changes go to Snowflake')
      void syncAccess({ reason: 'startup' })
    } else {
      const why = usageLogStatus().enabled ? 'already running' : 'Snowflake not configured, or USAGE_LOG=0'
      console.log(`  Usage log off (${why})`)
    }

    if (startPrewarm()) {
      console.log('  Cache prewarm on — the pages the copy does not cover are fetched between requests')
    }
    if (
      !config.demoMode &&
      startReplayWarm({
        handlers: rememberedRoutes,
        findUser: (id) => {
          const readFromFiles = String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'
          if (readFromFiles) return Promise.resolve(fileGetUser(id))
          return pg.get('SELECT id, email, name, role, status, department FROM users WHERE id = ?', [id])
        },
        loadScope,
      })
    ) {
      console.log('  Replay warm on — recently opened Stock Article views are kept ready')
    }

    if (startFreezeSchedule(async (targetMonth) => {
      const mo = monthsBetween(targetMonth, targetMonth)[0]
      if (!mo) throw new Error(`Invalid target month: ${targetMonth}`)
      return cachedMonthV2(mo, SYSTEM_USER)
    })) {
      console.log(`  Forecast freeze on — auto-freeze at ${String(Number(process.env.FREEZE_HOUR) || 4).padStart(2, '0')}:00 Kuwait on last day of month (check every ${Math.round(CHECK_INTERVAL_MS / 60_000)} min)`)
    } else {
      console.log('  Forecast freeze off (FREEZE_SCHEDULER=0 or demo mode)')
    }

    console.log('')
  }
}

// A dead API behind a live Vite proxy shows up in the browser only as a vague
// "Request failed (500)", so say plainly what happened and how to clear it.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ERROR: port ${config.port} is already in use.\n`)
    console.error('  Another copy of the API is still running. The web page will')
    console.error('  load but every request will fail with 500 until this is fixed.\n')
    console.error('  Free the port, then start again:')
    console.error(`    PowerShell:  Get-NetTCPConnection -LocalPort ${config.port} -State Listen |`)
    console.error('                 ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }\n')
    process.exit(1)
  }
  console.error('[server]', err)
  process.exit(1)
})






