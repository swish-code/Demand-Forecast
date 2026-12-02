import { inRequest, note, tag, timed } from '../perf.js'
import { config } from '../config.js'
import { cacheLifetime } from '../cache.js'
import { createDiskCache, keyFor } from './diskCache.js'
import { getAccessToken } from './auth.js'
import { HttpError } from './errors.js'

/**
 * Run one DAX query against the BBT semantic model.
 *
 * The Power BI REST API accepts only one query per executeQueries request, so
 * callers that need several should Promise.all them - each is independently
 * cached upstream in cache.js. Under that concurrency Power BI intermittently
 * answers 500 "An error has occurred", so transient statuses are retried.
 *
 * @param {string} dax        a complete EVALUATE statement
 * @param {string} datasetId  which brand's semantic model to run it against
 * @returns {Promise<object[]>} rows with friendly keys (see normalizeRows)
 */
/** Power BI occasionally returns these under concurrent load; they retry cleanly. */
const TRANSIENT = new Set([429, 500, 502, 503, 504])
// A fourth attempt, and longer gaps: a throttle that clears in ten seconds
// should not cost the page its data.
const RETRY_DELAYS = [600, 1800, 4500, 9000]

/** No response at all: DNS, TCP, TLS or a socket that died mid-flight. */
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
])

/**
 * Bounds on how long one query may take.
 *
 * A healthy query against any of the nine models answers in about 300ms, so
 * these are generous. They exist because this network stalls intermittently —
 * whole loads have hung, at every concurrency level, on every model, which
 * points at the connection rather than at Power BI.
 *
 * The deadline is the important one. Per-attempt timeouts alone multiply: four
 * attempts at twelve seconds each, plus backoff, let a single stalled query
 * hold a page for over a minute. Capping the *total* time a query may consume
 * turns that into a bounded twenty seconds, after which the page says plainly
 * that Power BI could not be reached instead of appearing frozen.
 */
/**
 * Eight seconds is right for a query somebody is waiting on: past that, an
 * error they can retry beats a spinner. It is wrong for a bulk extract, which
 * legitimately takes half a minute to return forty thousand rows — so callers
 * doing that pass their own.
 */
/*
 * 25 seconds per attempt and 60 in all, from 1 Dec 2026 (were 8 and 20).
 *
 * On 1 Dec Power BI was slow rather than stalled: perf.log shows ten queries
 * averaging 8.3 seconds and one slicer query taking 20.4, and Production and
 * Overview failed with "Could not reach Power BI - it did not answer within
 * 8s. Tried 2 times." for answers that were on their way. 25 seconds covers
 * the slowest single answer measured; 60 still bounds a genuinely hung
 * connection, so a page cannot sit frozen indefinitely.
 */
const REQUEST_TIMEOUT_MS = Number(process.env.PBI_TIMEOUT_MS) || 25_000
const BULK_TIMEOUT_MS = Number(process.env.PBI_BULK_TIMEOUT_MS) || 90_000
const REQUEST_DEADLINE_MS = Number(process.env.PBI_DEADLINE_MS) || 60_000

/**
 * Throttling gets its own, larger budget.
 *
 * The deadline above exists to bound a *hang*. A 429 is not a hang — it is the
 * service telling us exactly how long to wait, and giving up on that
 * instruction because a hang-budget expired is how a page that would have
 * loaded fine ends up showing "Power BI throttled the request". Waiting is the
 * correct response to being asked to wait.
 *
 * 150 seconds from 30 Nov 2026 (was 75). Power BI's Retry-After is 60 seconds,
 * so 75 covered ONE wait: a second refusal in a busy minute - a server restart
 * with an empty cache while the prewarm runs - failed the Stock Article page
 * with "Power BI throttled the request (429)". 150 rides out two.
 */
const THROTTLE_DEADLINE_MS = Number(process.env.PBI_THROTTLE_DEADLINE_MS) || 150_000

/** `fetch` buries the real reason one or two levels down in `cause`. */
function causeChain(err) {
  const out = []
  let e = err
  for (let depth = 0; e && depth < 5; depth++) {
    if (e.code) out.push(e.code)
    e = e.cause
  }
  return out
}

/**
 * Whether another attempt is worth making.
 *
 * This used to test `TRANSIENT.has(err.status)` alone, which quietly meant no
 * network failure was ever retried: `fetch` rejects with a TypeError carrying
 * no status, so a single dropped socket failed a whole page that a 600ms retry
 * would have fixed.
 */
/**
 * Power BI reports some transient conditions as 400 rather than 429.
 *
 * "The operation was throttled by Power BI because the server is under memory
 * pressure. Please try again later." arrives as a Bad Request, which is exactly
 * what it is not — the query was fine and the same query succeeds a minute
 * later. Left unretried it fails a page for a reason that has already passed.
 */
const TRANSIENT_TEXT = /throttled|memory pressure|try again later|temporarily unavailable|timeout/i

function isRetryable(err) {
  if (TRANSIENT.has(err.status)) return true
  if (err.status === 400 && TRANSIENT_TEXT.test(err.message ?? '')) return true
  if (err.status) return false // a real HTTP answer we have already classified
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true
  return causeChain(err).some((code) => NETWORK_CODES.has(code)) || err.name === 'TypeError'
}

/** Something a person can act on, instead of the bare "fetch failed". */
/*
 * `timeoutMs` is passed in rather than read from the module.
 *
 * It used to print REQUEST_TIMEOUT_MS unconditionally, so a bulk query that
 * gave up after ninety seconds still told the user it waited eight -- which
 * sends whoever reads it looking for a fast query that does not exist.
 */
function describeNetworkError(err, attempts, timeoutMs = REQUEST_TIMEOUT_MS) {
  const codes = causeChain(err)
  const code = codes[codes.length - 1] ?? codes[0]
  const detail =
    err.name === 'TimeoutError'
      ? `it did not answer within ${Math.round(timeoutMs / 1000)}s`
      : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
        ? 'the address could not be resolved — check DNS or the network connection'
        : code === 'ECONNRESET'
          ? 'the connection was reset mid-request'
          : code === 'UND_ERR_CONNECT_TIMEOUT'
            ? 'the connection could not be established'
            : code
              ? `the connection failed (${code})`
              : 'the connection failed'
  return `Could not reach Power BI — ${detail}. Tried ${attempts} time${attempts === 1 ? '' : 's'}.`
}

/**
 * Power BI rate-limits executeQueries per capacity, and a page load fans out
 * several queries per selected brand. Without a cap those all land together and
 * the whole page fails with 429.
 *
 * Eight, raised from three once nine brands became selectable: that is 45
 * queries a load, and a gate of three serialised them into fifteen rounds.
 * Sweeping 3 to 16 against the live capacity produced no throttling at any
 * level, so this is set to the point where the gate stops being the limit
 * rather than to the point where the service complains.
 */
const MAX_IN_FLIGHT = Number(process.env.PBI_MAX_CONCURRENCY) || 8
const MIN_IN_FLIGHT = 2

/**
 * The gate adapts rather than sitting at a fixed number.
 *
 * A fixed limit cannot be right: the capacity's spare headroom depends on what
 * else is running on it, so a number that sweeps cleanly on a quiet afternoon
 * throttles at nine brands on a busy one. On a 429 the gate halves; after a run
 * of clean responses it creeps back up one at a time.
 *
 * Halve down, step up — the usual asymmetry. Backing off has to be immediate
 * because the service is already unhappy; recovering has to be gradual or it
 * just walks back into the wall.
 */
let limit = MAX_IN_FLIGHT
let inFlight = 0
let cleanRun = 0
/*
 * Two queues, and the first always goes first - 1 Dec 2026.
 *
 * `waiting` is for queries a person is waiting on (made inside an API request);
 * `background` is for the prewarm and the boot and nightly jobs. They used to
 * share one first-come queue, and every boot starts those jobs twenty seconds
 * in - which, with the dev server restarting every few minutes, is exactly when
 * somebody is reloading the page. A warmer exists to save a reader time; it
 * must not be the thing the reader queues behind.
 *
 * Background work is not starved for long: it gets every slot nobody is
 * waiting for, and a page's queries finish in bursts.
 */
const waiting = []
const background = []

function throttled() {
  limit = Math.max(MIN_IN_FLIGHT, Math.floor(limit / 2))
  cleanRun = 0
}

function succeeded() {
  if (limit >= MAX_IN_FLIGHT) return
  cleanRun++
  // Twenty clean responses before widening, so one lucky answer does not undo
  // a back-off that was correct.
  if (cleanRun >= 20) {
    limit++
    cleanRun = 0
  }
}

/*
 * At most this many slots for background work, however many are free - 1 Dec
 * 2026. Ordering the queue was not enough: the boot jobs are bulk extracts,
 * and eight of them in flight slowed the CAPACITY itself, so a reader's query
 * that got a slot straight away still took thirty seconds to answer.
 */
const BACKGROUND_SLOTS = Math.max(1, Number(process.env.PBI_BACKGROUND_SLOTS) || 2)
let backgroundInFlight = 0

/** A slot handed out: count it, and remember whose it was. */
function grant(foreground) {
  inFlight++
  if (!foreground) backgroundInFlight++
}

function acquire(foreground = inRequest()) {
  // A background job does not jump in while a reader's query is queued, even
  // if a slot is momentarily free - that slot is about to be theirs.
  const free = inFlight < limit
  if (foreground ? free : free && !waiting.length && backgroundInFlight < BACKGROUND_SLOTS) {
    grant(foreground)
    return Promise.resolve()
  }
  return new Promise((resolve) => (foreground ? waiting : background).push(resolve))
}

/**
 * The next caller to hand a slot to: readers first, then background work if it
 * is under its share. Null when nobody eligible is waiting.
 */
function nextWaiter() {
  if (waiting.length) return { resolve: waiting.shift(), foreground: true }
  if (background.length && backgroundInFlight < BACKGROUND_SLOTS) {
    return { resolve: background.shift(), foreground: false }
  }
  return null
}

/** Give back a slot held by a foreground or background caller. */
function release(foreground) {
  inFlight--
  if (!foreground) backgroundInFlight--
  // Hand slots on while the gate - which may have narrowed underneath us - has
  // room and somebody eligible is waiting.
  while (inFlight < limit) {
    const next = nextWaiter()
    if (!next) break
    grant(next.foreground)
    next.resolve()
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * A ceiling on requests per minute, as well as on requests at once.
 *
 * Added 18 Nov 2026 after the hosted Variance Analysis page failed with "Power
 * BI throttled the request (429)". Power BI limits executeQueries per identity
 * per MINUTE (documented as 120 query requests per minute per user; the service
 * principal is that user). The gate above only limits how many are in flight,
 * and queries that answer in two seconds at a gate of eight are ~240 a minute -
 * double the allowance. The local ledger for one Variance load on 18 Nov:
 * 139 Power BI calls, 25 refusals, gate collapsed to 2, 152 seconds.
 *
 * Every refusal costs a sixty-second Retry-After, and the queries that fail
 * the page are the innocent ones queued behind the burst, which run out of
 * their 75-second throttle budget. Pacing the requests turns that burst into a
 * queue that drains at the rate Power BI accepts, which is both faster overall
 * and never fails.
 *
 * Counted per attempt, because a retry is a request too. Per process, so two
 * servers using the same service principal (a dev machine and the hosted app)
 * still share 120 between them: keep the sum of their settings under that.
 */
const MAX_PER_MINUTE = Number(process.env.PBI_MAX_PER_MINUTE) || 100

/**
 * A sliding one-minute window of send times.
 *
 * Exported as a factory so the pacing can be tested without a clock or a
 * network; the module uses one shared instance.
 */
export function createRateLimiter(maxPerMinute, { now = Date.now, wait = sleep, windowMs = 60_000 } = {}) {
  const sent = []
  return {
    /*
     * `reserve` is how much of the allowance this caller must leave untouched -
     * background work passes BACKGROUND_RESERVE, so a burst of warming cannot
     * spend the whole minute and leave a reader's first query paced behind it.
     */
    async take(reserve = 0) {
      const cap = Math.max(1, maxPerMinute - reserve)
      for (;;) {
        const t = now()
        while (sent.length && t - sent[0] >= windowMs) sent.shift()
        if (sent.length < cap) {
          sent.push(t)
          return
        }
        // Sleep until the oldest send leaves the window, then look again:
        // several callers may wake together and only some will get in.
        await wait(windowMs - (t - sent[0]) + 5)
      }
    },
    size: () => sent.length,
  }
}

const perMinute = createRateLimiter(MAX_PER_MINUTE)

/**
 * How many of each minute's requests background work may not touch - so a
 * reader arriving mid-warm always has some allowance to start with.
 */
const BACKGROUND_RESERVE = Math.min(
  MAX_PER_MINUTE - 1,
  Number(process.env.PBI_INTERACTIVE_RESERVE ?? 30)
)

/** One per process, like the gate - see diskCache.js. */
const disk = createDiskCache()

/** For diagnostics: what the gate has settled on. */
export const concurrency = () => ({
  limit,
  inFlight,
  waiting: waiting.length,
  waitingBackground: background.length,
  sentLastMinute: perMinute.size(),
  maxPerMinute: MAX_PER_MINUTE,
})

export async function executeQuery(dax, datasetId, { bulk = false, workspace = null } = {}) {
  /*
   * The answer the previous process already got, if it is still in date.
   *
   * Checked before the gate and the pacing, because the whole saving is not
   * having to queue: a cold page after a restart re-asked sixty-odd questions
   * through a hundred-a-minute allowance. Only queries made inside a cached()
   * lookup have a lifetime, and only those are read or written here.
   */
  const lifetimeMs = cacheLifetime()
  const diskKey = lifetimeMs ? keyFor(dax, datasetId, workspace) : null
  if (diskKey) {
    const held = await disk.read(diskKey, lifetimeMs)
    if (held) {
      note('pbi-disk', 0)
      return held
    }
  }
  const foreground = inRequest()
  /*
   * A reader's query with no cached() lookup around it: paid on every request
   * and never kept anywhere. Named by its caller in the perf ledger, because on
   * 1 Dec 2026 a warm Stock Article load still sent nine of these per request
   * and nothing said where from.
   */
  if (foreground && !lifetimeMs) note(`pbi-uncached:${callerOf(new Error().stack)}`, 0)
  const rows = await ask(dax, datasetId, { bulk, workspace, foreground })
  // Not awaited: the reader should not wait on a disk write.
  if (diskKey) disk.write(diskKey, rows, lifetimeMs).catch(() => {})
  return rows
}

/** `file:line` of the first frame outside this module - for the perf ledger. */
function callerOf(stack) {
  for (const line of String(stack ?? '').split('\n').slice(1)) {
    if (line.includes('powerbi/client.js') || line.includes('node:')) continue
    const m = /server\/(.+?):(\d+):\d+\)?\s*$/.exec(line.replace(/\\/g, '/'))
    if (m) return `${m[1]}:${m[2]}`
  }
  return 'unknown'
}

async function ask(dax, datasetId, { bulk, workspace, foreground }) {
  /*
   * Waiting for a slot is work, and it was invisible.
   *
   * `timed('pbi', ...)` further down wraps the HTTP call only, so the ledger
   * reported how long Power BI took to answer and said nothing about how long
   * the request sat in the queue before it was asked. That is the difference
   * between "Power BI is slow" and "we are asking it too much at once", which
   * are opposite problems with opposite fixes - and on a page issuing a
   * hundred-odd queries the second one dominates.
   *
   * Recorded separately so a request line now reads, for example,
   * `pbi 112x58000ms · pbi-wait 112x61000ms · pbi-429 7`, which says plainly
   * that more time went to queueing than to querying.
   */
  await timed('pbi-wait', () => acquire(foreground))
  /*
   * Whether this call is currently occupying a slot.
   *
   * It gives the slot up while it is asleep between attempts - see the retry
   * below - so the release in `finally` must not fire a second time for a call
   * that is already waiting to get back in.
   */
  let holding = true
  try {
    let lastError
    const started = Date.now()
    let paced = 0

    // Retries are bounded by time, not by a fixed count. A throttle that lasts
    // twenty-five seconds needs more than four attempts two seconds apart, and
    // stopping early there is exactly how a page that would have loaded fine
    // ends up showing "Power BI throttled the request".
    for (let attempt = 0; ; attempt++) {
      try {
        // Recorded apart from `pbi-wait`: a request held here is queued by the
        // per-minute allowance, not by the in-flight gate, and the fixes differ.
        // Time spent here is not spent on Power BI, so it is kept out of the
        // retry budget below - a query that waited its turn must not then give
        // up early on the first refusal.
        const pacedFrom = Date.now()
        await timed('pbi-rate', () => perMinute.take(foreground ? 0 : BACKGROUND_RESERVE))
        paced += Date.now() - pacedFrom
        const rows = await runQuery(dax, datasetId, bulk, workspace)
        succeeded()
        return rows
      } catch (err) {
        lastError = err
        // A memory-pressure 400 means the capacity is struggling just as much
        // as a 429 does, so it narrows the gate and gets the longer budget.
        const overloaded =
          err.status === 429 || (err.status === 400 && TRANSIENT_TEXT.test(err.message ?? ''))
        if (overloaded) {
          // Counted, because a collapsed gate is the thing that makes every
          // OTHER page slow too and nothing recorded that it had happened.
          note('pbi-429', 0)
          throttled()
        }

        const budget = overloaded
          ? THROTTLE_DEADLINE_MS
          : bulk
            ? BULK_TIMEOUT_MS * 3
            : REQUEST_DEADLINE_MS
        const wait = err.retryAfterMs ?? RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]
        const spent = Date.now() - started - paced

        if (!isRetryable(err) || spent + wait >= budget) {
          // Rewrite transport failures on the way out: "fetch failed" tells
          // nobody anything, and this error is shown to end users.
          if (!err.status) {
            throw new HttpError(
              503,
              describeNetworkError(err, attempt + 1, bulk ? BULK_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
              { cause: err }
            )
          }
          throw err
        }

        // Logged because a slow page is otherwise indistinguishable from a
        // broken one, and this is the difference an operator needs to see.
        console.warn(
          `  [pbi] ${err.status === 429 ? 'throttled' : 'retrying'} attempt ${attempt + 1}, waiting ${wait}ms` +
            `${err.status ? ` (${err.status})` : ` (${err.message.slice(0, 60)})`} · gate ${limit}`
        )
        /*
         * THE SLOT IS GIVEN UP WHILE WE WAIT.
         *
         * This used to sleep holding its place in the gate, and that turned a
         * throttle into a stall. Power BI answers a 429 with Retry-After: 60,
         * which this correctly obeys - but a sleeping call is not using any
         * Power BI capacity, so counting it as one of the few in flight means
         * the gate is occupied by calls doing nothing at all. The gate halves
         * on a 429 as well, so two sleepers were enough to close it completely
         * for a minute, and every other query on every other page queued
         * behind them.
         *
         * Measured from data/perf.log on 15 Oct 2026, over 101 component-level
         * requests: 1,841 seconds spent querying Power BI against 16,951
         * seconds spent waiting to be allowed to - a ratio of 9.2 to 1, with
         * only 13 throttles to cause it.
         *
         * This does not weaken the throttling controls. `limit` still bounds
         * how many queries are IN FLIGHT against the capacity; it simply stops
         * counting the ones that are asleep. If anything it makes the back-off
         * more honest, because the gate now measures real pressure.
         */
        holding = false
        release(foreground)
        await sleep(wait)
        await timed('pbi-wait', () => acquire(foreground))
        holding = true
      }
    }
  } finally {
    // The width of the gate as this request left it. A line reporting `gate 2`
    // is a request that spent its life behind a gate that had collapsed, which
    // is a different diagnosis from the same request reporting `gate 8`.
    tag('gate', limit)
    if (holding) release(foreground)
  }
}

async function runQuery(dax, datasetId, bulk = false, workspace = null) {
  return timed('pbi', () => sendQuery(dax, datasetId, bulk, workspace))
}

async function sendQuery(dax, datasetId, bulk, workspace) {
  const token = await getAccessToken()
  // Warehouse Analytics lives in its own workspace, so callers may name one.
  // Everything else is in the forecast workspace and passes nothing.
  const workspaceId = workspace || config.pbi.workspaceId
  const url = `https://api.powerbi.com/v1.0/myorg/groups/${workspaceId}/datasets/${datasetId}/executeQueries`

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      queries: [{ query: dax }],
      serializerSettings: { includeNulls: true },
    }),
    signal: AbortSignal.timeout(bulk ? BULK_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
  })

  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new HttpError(res.status || 502, `Power BI returned a non-JSON response: ${text.slice(0, 400)}`)
  }

  if (!res.ok) {
    const err = new HttpError(res.status, describeError(res.status, json), { dax })
    const retryAfter = Number(res.headers.get('retry-after'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfterMs = retryAfter * 1000
    throw err
  }

  const rows = json?.results?.[0]?.tables?.[0]?.rows ?? []
  return normalizeRows(rows)
}

/**
 * Power BI returns column keys as "Table[Column]" or "[Measure]". Strip them
 * down to the bare name so the client sees Actual_Qty, LocationID, Date, etc.
 * Names that collide across tables keep their table prefix.
 */
export function normalizeRows(rows) {
  if (!rows.length) return []

  const keys = Object.keys(rows[0])
  const shortOf = (k) => {
    const match = /\[([^\]]+)\]\s*$/.exec(k)
    return match ? match[1] : k
  }
  const counts = {}
  for (const k of keys) {
    const s = shortOf(k)
    counts[s] = (counts[s] || 0) + 1
  }
  const rename = {}
  for (const k of keys) {
    const s = shortOf(k)
    rename[k] = counts[s] === 1 ? s : k
  }

  return rows.map((row) => {
    const out = {}
    for (const k of keys) out[rename[k]] = row[k]
    return out
  })
}

function describeError(status, json) {
  const detail =
    json?.error?.['pbi.error']?.details?.[0]?.detail?.value ||
    json?.error?.message ||
    json?.Message ||
    'unknown error'

  if (status === 401) {
    return `Power BI rejected the token (401). Check PBI_CLIENT_ID/PBI_CLIENT_SECRET and that the service principal has access to the workspace. Detail: ${detail}`
  }
  if (status === 403) {
    return `Power BI denied the request (403). The service principal needs Member/Contributor on the workspace, and the tenant settings "Service principals can use Fabric APIs" plus "Dataset Execute Queries REST API" must be enabled. Detail: ${detail}`
  }
  if (status === 404) {
    return `Semantic model not found (404). Check PBI_WORKSPACE_ID and PBI_DATASET_ID. Detail: ${detail}`
  }
  if (status === 429) {
    return `Power BI throttled the request (429). It should clear on its own — press Retry. Raise CACHE_TTL or lower PBI_MAX_CONCURRENCY in .env if it keeps happening. Detail: ${detail}`
  }
  return `Power BI query failed (${status}): ${detail}`
}

/** Test seam: the gate itself, without the network. */
export const _gateForTest = {
  acquire,
  release,
  state: () => ({ inFlight, backgroundInFlight, limit, waiting: waiting.length, background: background.length }),
}
