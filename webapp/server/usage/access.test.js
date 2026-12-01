/**
 * The access mirror's SQL, pinned against the dialect it actually runs on.
 *
 * This file exists because `syncAccess` failed on EVERY call for days and
 * nothing noticed. It was written with `WHEN NOT MATCHED BY SOURCE THEN
 * DELETE`, which is SQL Server and Databricks syntax; Snowflake rejected the
 * whole statement with
 *
 *   SQL compilation error: syntax error line 10 at position 24 unexpected 'BY'
 *
 * The call is wrapped in a try/catch that logs and returns 0 - correctly, since
 * a mirror failure must never break a request - so the only symptom was a line
 * in the error log. The mirror silently held nothing.
 *
 * These are STRUCTURAL tests over the module's own source. The alternative is a
 * live Snowflake round trip, which cannot run in the suite, and a mocked driver
 * would have accepted the bad syntax just as happily as the good.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'access.js'), 'utf8')

/** Source with comments removed: this file's own prose mentions the bad SQL. */
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

test('no MERGE clause Snowflake cannot parse', () => {
  /*
   * Snowflake's MERGE matches only against the source. These three are valid
   * elsewhere and are a compile error here, which takes the whole statement
   * down rather than just that branch.
   */
  for (const clause of [
    /WHEN\s+NOT\s+MATCHED\s+BY\s+SOURCE/i,
    /WHEN\s+NOT\s+MATCHED\s+BY\s+TARGET/i,
    /MERGE\s+INTO[\s\S]{0,400}?\bOUTPUT\b/i,
  ]) {
    assert.ok(!clause.test(code), `Snowflake cannot parse ${clause} - it fails the whole MERGE`)
  }
})

test('deleted accounts are cleared by their own DELETE', () => {
  /*
   * Removing the clause above without replacing it would leave a stale row
   * saying somebody may still open a page, which is the one wrong answer this
   * table must not give.
   */
  assert.ok(/DELETE\s+FROM\s+\$\{T\.access\(\)\}/.test(code), 'expected a DELETE against the mirror')
})

test('that DELETE is always bounded - it can never empty the mirror', () => {
  const m = code.match(/DELETE\s+FROM\s+\$\{T\.access\(\)\}[\s\S]{0,200}/)
  assert.ok(m, 'expected the DELETE')
  assert.ok(
    /WHERE[\s\S]*USER_ID\s+NOT\s+IN/i.test(m[0]),
    'the DELETE must carry a WHERE naming the ids to keep'
  )
  assert.ok(
    !/DELETE\s+FROM\s+\$\{T\.access\(\)\}\s*`?\s*,/.test(code),
    'an unconditional DELETE would wipe every account from the mirror'
  )
})

test('the MERGE and the DELETE run in ONE transaction', () => {
  /*
   * Splitting one statement into two reintroduced the risk the single
   * statement avoided: a DELETE that landed without its MERGE empties the
   * mirror, a MERGE without its DELETE leaves deleted accounts behind.
   */
  assert.ok(/transaction\(/.test(code), 'expected the two statements inside transaction()')
  assert.ok(
    /import\s*\{[^}]*\btransaction\b[^}]*\}\s*from\s*'\.\.\/costing\/snowflake\.js'/.test(code),
    'transaction must be imported from the Snowflake helper'
  )
})

test('a mirror failure can never break the request that triggered it', () => {
  assert.ok(/catch\s*\(\s*err\s*\)/.test(code), 'syncAccess must catch its own failures')
  assert.ok(
    /could not mirror access/.test(source),
    'and say so, so a silent failure is at least visible in the log'
  )
})

test('the mirror is never consulted for an access decision', () => {
  /*
   * The grant lives in PGlite. If this table were ever read to decide what
   * somebody may see, a Snowflake outage could widen or narrow access.
   */
  assert.ok(!/SELECT[\s\S]{0,200}FROM\s+\$\{T\.access\(\)\}/i.test(code),
    'nothing should SELECT from the mirror in this module')
})

/*
 * The mapping itself. Pure by design, so it can be pinned without a database
 * at either end - and these are the three distinctions that would publish the
 * OPPOSITE of the truth if they were got backwards. Every expectation below
 * was read off a real end-to-end run against PGlite and Snowflake, not
 * reasoned about.
 */
const { parsePages, accessRowFor } = await import('./access.js')

test('NULL pages and an empty list are different facts', () => {
  /*
   * NULL means "whatever the department gets"; [] means "granted nothing".
   * Collapsing them would tell the reader an account has no pages when in
   * fact it has its department's.
   */
  assert.equal(parsePages(null), null)
  assert.equal(parsePages(''), null)
  assert.deepEqual(parsePages('[]'), [])
  assert.deepEqual(parsePages('["Costing"]'), ['Costing'])
  // Unparseable is NULL, never a crash and never an empty grant.
  assert.equal(parsePages('{not json'), null)

  const dept = accessRowFor({ id: 1, email: 'a@b', role: 'viewer', status: 'active', pages: null }, [])
  assert.equal(dept.PAGES, null)
  assert.equal(dept.PAGE_COUNT, null)

  const none = accessRowFor({ id: 2, email: 'c@d', role: 'viewer', status: 'active', pages: '[]' }, [])
  assert.equal(none.PAGES, '')
  assert.equal(none.PAGE_COUNT, 0)
})

test('UNRESTRICTED says what an empty scope list cannot', () => {
  /*
   * An admin holds no scope rows because nothing restricts them; everybody
   * else holding none has been granted nothing. Same empty list, opposite
   * meaning.
   */
  const admin = accessRowFor({ id: 1, email: 'a@b', role: 'admin', status: 'active', pages: null }, [])
  const viewer = accessRowFor({ id: 2, email: 'c@d', role: 'viewer', status: 'active', pages: null }, [])
  assert.equal(admin.UNRESTRICTED, true)
  assert.equal(viewer.UNRESTRICTED, false)
  assert.equal(admin.BRAND_COUNT, 0)
  assert.equal(viewer.BRAND_COUNT, 0)
})

test('scopes are de-duplicated, sorted, and counted as distinct values', () => {
  const row = accessRowFor(
    { id: 3, email: 'e@f', role: 'store', status: 'active', pages: '["Stock Article","Costing"]' },
    [
      { brand_code: 'YP', location_id: 'MOD' },
      { brand_code: 'BBT', location_id: 'JHR' },
      { brand_code: 'BBT', location_id: 'JHR' },
    ]
  )
  assert.equal(row.BRAND_CODES, 'BBT,YP')
  assert.equal(row.BRAND_COUNT, 2)
  assert.equal(row.LOCATION_IDS, 'JHR,MOD')
  assert.equal(row.LOCATION_COUNT, 2)
  // PAGES keeps the stored order; it is a list of names, not a set.
  assert.equal(row.PAGES, 'Stock Article,Costing')
  assert.equal(row.PAGE_COUNT, 2)
})

test('a row carries a value for every column the statement binds', () => {
  /*
   * The MERGE builds its placeholders from COLUMNS and the binds from the row.
   * A column the mapping never sets would shift every later value one place
   * left - accepted by the table, silently wrong.
   */
  const row = accessRowFor({ id: 9, email: 'g@h', role: 'admin', status: 'active', pages: null }, [])
  for (const c of [
    'USER_ID', 'EMAIL', 'NAME', 'ROLE', 'STATUS', 'DEPARTMENT', 'AUTH_PROVIDER',
    'PAGES', 'PAGE_COUNT', 'BRAND_CODES', 'BRAND_COUNT', 'LOCATION_IDS',
    'LOCATION_COUNT', 'UNRESTRICTED', 'CREATED_AT', 'LAST_LOGIN_AT',
  ]) {
    assert.ok(c in row, `the mapping never sets ${c}, so its bind would shift`)
  }
})
