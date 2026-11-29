import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EVENT_COLUMNS, EVENT_PLACEHOLDER } from './schema.js'
import { bindsFor, sessionKey } from './log.js'
import { accessRowFor, parsePages } from './access.js'
import { filtersOf } from './middleware.js'

/*
 * The usage log, added 28 Nov 2026: who signed in, what they opened, and what
 * each account is allowed to do, mirrored into Snowflake.
 *
 * Everything here is the part that runs WITHOUT a warehouse - the mapping from
 * an event to its binds, the access snapshot, and what a request contributes.
 * Those are where a silent wrong answer would live; the driver is not.
 */

/* ------------------------------------------------- the statement itself - */

test('the placeholder has exactly one slot per column, in order', () => {
  /*
   * The column list and the placeholder list are built from ONE array for
   * this reason: maintained separately they drift, and the failure is silent -
   * values land in the wrong columns and Snowflake still accepts the row.
   */
  const slots = EVENT_PLACEHOLDER.split(',').length
  assert.equal(slots, EVENT_COLUMNS.length)
  assert.equal(bindsFor({}).length, EVENT_COLUMNS.length)
})

test('timestamps and dates are cast in the SQL, not left to the driver', () => {
  const ts = EVENT_COLUMNS.findIndex((c) => c.name === 'OCCURRED_AT')
  const from = EVENT_COLUMNS.findIndex((c) => c.name === 'DATE_FROM')
  const parts = EVENT_PLACEHOLDER.replace(/^\(|\)$/g, '').split(',')
  assert.equal(parts[ts], 'TO_TIMESTAMP_TZ(?)')
  assert.equal(parts[from], 'TO_DATE(?)')
})

/* --------------------------------------------------------- the binding - */

const at = (name) => EVENT_COLUMNS.findIndex((c) => c.name === name)

test('a value too long for its column is trimmed, not refused', () => {
  // USER_AGENT is VARCHAR(500) and a browser can send more. A row rejected
  // for a long header would take its whole batch down with it.
  const binds = bindsFor({ USER_AGENT: 'x'.repeat(900) })
  assert.equal(binds[at('USER_AGENT')].length, 500)
})

test('a number that is not one becomes null rather than NaN', () => {
  const binds = bindsFor({ STATUS_CODE: 'abc', DURATION_MS: '1200.6', ROW_COUNT: '' })
  assert.equal(binds[at('STATUS_CODE')], null)
  assert.equal(binds[at('DURATION_MS')], 1201, 'rounded, because the column is an integer')
  assert.equal(binds[at('ROW_COUNT')], null)
})

test('a date is kept only where it really is one', () => {
  assert.equal(bindsFor({ DATE_FROM: '2026-11-01' })[at('DATE_FROM')], '2026-11-01')
  assert.equal(bindsFor({ DATE_FROM: '2026-11-01T09:00:00Z' })[at('DATE_FROM')], '2026-11-01')
  assert.equal(bindsFor({ DATE_FROM: 'Month to date' })[at('DATE_FROM')], null)
  assert.equal(bindsFor({})[at('DATE_FROM')], null)
})

test('an event with no timestamp is stamped now, never left null', () => {
  // OCCURRED_AT is NOT NULL, and a batch refused for one missing stamp loses
  // every row beside it.
  const got = bindsFor({})[at('OCCURRED_AT')]
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(got))
})

test('false is kept as false, and only absence becomes null', () => {
  assert.equal(bindsFor({ SUCCESS: false })[at('SUCCESS')], false)
  assert.equal(bindsFor({ SUCCESS: true })[at('SUCCESS')], true)
  assert.equal(bindsFor({})[at('SUCCESS')], null)
})

/* ---------------------------------------------------------- the session - */

test('the session cookie is hashed, never stored', () => {
  /*
   * The raw cookie is a bearer token: anybody holding it is signed in as that
   * person. It must not be written to a table analysts read.
   */
  const raw = 'a-real-looking-session-token'
  const got = sessionKey(raw)
  assert.notEqual(got, raw)
  assert.ok(!got.includes(raw))
  assert.match(got, /^[0-9a-f]{32}$/)
  assert.equal(got, sessionKey(raw), 'stable, so one visit groups together')
  assert.notEqual(got, sessionKey(`${raw}!`))
  assert.equal(sessionKey(null), null)
  assert.equal(sessionKey(''), null)
})

/* ------------------------------------------------- what a request gives - */

test('the window and the brands are kept; the slicer contents are not', () => {
  /*
   * A component request carries every slicer on screen - on a narrowed page
   * that is kilobytes of article numbers. Storing it would make the table
   * mostly a copy of the user interface.
   */
  const got = filtersOf({
    dateFrom: '2026-11-01',
    dateTo: '2026-11-25',
    brands: ['BBT', 'SS'],
    articles: ['106400109', '100600111', '106400490'],
    nodeTypes: ['PA'],
    responsibility: [],
    top: null,
  })
  assert.deepEqual(got.brands, ['BBT', 'SS'])
  assert.equal(got.dateFrom, '2026-11-01')
  assert.equal(got.dateTo, '2026-11-25')
  assert.deepEqual(got.detail, { filters: ['articles', 'brands', 'dateFrom', 'dateTo', 'nodeTypes'] })
  const text = JSON.stringify(got.detail)
  assert.ok(!text.includes('106400109'), 'the article numbers must not travel')
})

test('an empty slicer is not a slicer that was set', () => {
  const got = filtersOf({ brands: [], articles: [], dateFrom: '' })
  assert.equal(got.brands, null)
  assert.equal(got.detail, null)
})

test('a body that is not an object is handled, not thrown on', () => {
  for (const body of [null, undefined, 'text', 42]) {
    assert.deepEqual(filtersOf(body), {})
  }
})

/* ----------------------------------------------------- the access mirror - */

test('no pages column means the department default, not "no pages"', () => {
  /*
   * NULL and [] are opposite facts: one is "whatever the department gets",
   * the other is "nothing". Collapsing them would publish the wrong access
   * for every account that has never been given an explicit page list.
   */
  assert.equal(parsePages(null), null)
  assert.equal(parsePages(''), null)
  assert.deepEqual(parsePages('["summary","stock"]'), ['summary', 'stock'])
  assert.deepEqual(parsePages('[]'), [])
  assert.equal(parsePages('not json'), null, 'a corrupt value is unknown, not empty')

  const row = accessRowFor({ id: 1, email: 'a@b.c', role: 'viewer', status: 'active', pages: null }, [])
  assert.equal(row.PAGES, null)
  assert.equal(row.PAGE_COUNT, null, 'unknown, rather than a count of zero')
})

test('the scopes become sorted, de-duplicated lists with counts beside them', () => {
  const row = accessRowFor(
    { id: 7, email: 'z@b.c', name: 'Z', role: 'stakeholder', status: 'active', pages: '["stock"]' },
    [
      { brand_code: 'SS', location_id: 'ARD' },
      { brand_code: 'BBT', location_id: null },
      { brand_code: 'SS', location_id: 'ARD' },
    ]
  )
  assert.equal(row.BRAND_CODES, 'BBT,SS')
  assert.equal(row.BRAND_COUNT, 2)
  assert.equal(row.LOCATION_IDS, 'ARD')
  assert.equal(row.LOCATION_COUNT, 1)
  assert.equal(row.PAGES, 'stock')
  assert.equal(row.PAGE_COUNT, 1)
})

test('an administrator reads as unrestricted, not as holding no brands', () => {
  /*
   * An admin has no scope rows, and so does an account granted nothing. The
   * two are opposites and an empty BRAND_CODES cannot tell them apart - which
   * is the whole reason UNRESTRICTED is its own column.
   */
  const admin = accessRowFor({ id: 1, email: 'a@b.c', role: 'admin', status: 'active' }, [])
  const nobody = accessRowFor({ id: 2, email: 'n@b.c', role: 'viewer', status: 'active' }, [])
  assert.equal(admin.UNRESTRICTED, true)
  assert.equal(admin.BRAND_COUNT, 0)
  assert.equal(nobody.UNRESTRICTED, false)
  assert.equal(nobody.BRAND_COUNT, 0)
})

/* ------------------------------------------------------ how it is wired - */

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

test('nothing on the request path waits for Snowflake', () => {
  /*
   * The whole design. A round trip is tens of milliseconds and there are four
   * requests per page load; awaiting one to record that the page loaded would
   * put the warehouse in front of the reader.
   */
  const mw = strip(read('./middleware.js'))
  assert.ok(!/await/.test(mw), 'the middleware must not await anything')
  assert.ok(/res\.on\('finish'/.test(mw), 'it records after the response has gone')

  const log = strip(read('./log.js'))
  assert.ok(
    /export function record\(event\)/.test(log),
    'record() must be synchronous - an async one invites a caller to await it'
  )
})

test('a failed flush puts its rows back and stops, rather than losing them', () => {
  const log = strip(read('./log.js'))
  assert.ok(/buffer = \[\.\.\.batch, \.\.\.buffer\]/.test(log), 'the batch goes back at the front')
  assert.ok(/if \(buffer\.length > CAP\)/.test(log), 'and the buffer is capped')
  assert.ok(/buffer\.slice\(-CAP\)/.test(log), 'dropping the OLDEST, keeping recent history')
})

test('the usage log never decides what anybody may see', () => {
  /*
   * The mirror is a mirror. If an access check ever read it, Snowflake being
   * unreachable would widen or narrow somebody's permissions - so no route
   * may import it for anything but recording.
   */
  for (const f of ['../auth/middleware.js', '../auth/sessions.js', '../routes/api.js']) {
    assert.ok(!/usage\/access\.js/.test(read(f)), `${f} must not consult the access mirror`)
  }
})

test('every audited admin action is mirrored, by construction', () => {
  // Done inside `audit()` rather than at its twenty call sites, so a new
  // route cannot be added to one trail and forgotten in the other.
  const admin = strip(read('../routes/admin.js'))
  assert.ok(/function audit\([\s\S]{0,400}mirrorAudit\(/.test(admin))
  assert.ok(/CHANGES_ACCESS\.test\(action\)[\s\S]{0,200}recordAccessChange\(/.test(admin))
})
