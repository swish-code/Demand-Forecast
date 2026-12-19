/**
 * What each account is allowed to do, mirrored into Snowflake.
 *
 * ADDED 28 NOV 2026, on request, beside the usage log.
 *
 * The grant itself stays in PGlite - this is a MIRROR, never the source. The
 * app reads `users`, `user_scopes` and `loadScope` to decide what anybody may
 * see, exactly as before; nothing here is consulted at request time, so a
 * Snowflake outage can never widen or narrow somebody's access. That
 * separation is the point: an access record that the access check depends on
 * is a second place for permissions to live, and two places drift.
 *
 * CURRENT STATE, NOT HISTORY. One row per user, MERGEd, so "who may open the
 * Costing page" is a plain SELECT. The history is in APP_USAGE_EVENT, which
 * gets an `access_change` row naming the actor every time an account is
 * created, changed or deleted - so the two together answer both "who can"
 * and "who granted it, and when".
 *
 * Synced on three occasions, all of them cheap:
 *   at boot          so a restart repairs anything missed while it was down
 *   after any change made through the admin routes
 *   on a sign-in     so an account whose change was missed self-heals
 */
import { pg } from '../db/accounts.js'
import { query, transaction, snowflakeConfigured } from '../costing/snowflake.js'
import { EVENT, record } from './log.js'
import { T, ensureSchema } from './schema.js'

const list = (vals) => {
  const seen = [...new Set((vals ?? []).map((v) => String(v ?? '').trim()).filter(Boolean))].sort()
  return { text: seen.length ? seen.join(',') : null, count: seen.length }
}

/**
 * `users.pages` as stored: a JSON array, or NULL meaning "the department's
 * default". The two are different facts and must not both become an empty
 * list - NULL is "whatever the department gets", not "nothing".
 */
export function parsePages(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  try {
    const got = JSON.parse(raw)
    return Array.isArray(got) ? got.map(String) : null
  } catch {
    return null
  }
}

/**
 * One account as its access row.
 *
 * Pure, so the mapping can be tested without a database at either end - which
 * matters most for the NULL-vs-empty distinction above and for UNRESTRICTED,
 * where getting it backwards would publish the opposite of the truth.
 */
export function accessRowFor(user, scopes) {
  const pages = parsePages(user.pages)
  const brands = list((scopes ?? []).map((s) => s.brand_code))
  const locations = list((scopes ?? []).map((s) => s.location_id))
  return {
    USER_ID: Number(user.id),
    EMAIL: String(user.email ?? ''),
    NAME: user.name ?? null,
    ROLE: String(user.role ?? ''),
    STATUS: String(user.status ?? ''),
    DEPARTMENT: user.department ?? null,
    AUTH_PROVIDER: user.auth_provider ?? null,
    PAGES: pages ? pages.join(',') : null,
    PAGE_COUNT: pages ? pages.length : null,
    BRAND_CODES: brands.text,
    BRAND_COUNT: brands.count,
    LOCATION_IDS: locations.text,
    LOCATION_COUNT: locations.count,
    /*
     * An administrator holds no scope rows and is restricted by none, which
     * reads in the table as "no brands" unless it is stated. Said as its own
     * column rather than inferred from an empty list, because the empty list
     * ALSO means "granted nothing" for everybody else - the exact opposite.
     */
    UNRESTRICTED: String(user.role ?? '') === 'admin',
    CREATED_AT: user.created_at ?? null,
    LAST_LOGIN_AT: user.last_login_at ?? null,
  }
}

const COLUMNS = [
  'USER_ID', 'EMAIL', 'NAME', 'ROLE', 'STATUS', 'DEPARTMENT', 'AUTH_PROVIDER',
  'PAGES', 'PAGE_COUNT', 'BRAND_CODES', 'BRAND_COUNT', 'LOCATION_IDS',
  'LOCATION_COUNT', 'UNRESTRICTED', 'CREATED_AT', 'LAST_LOGIN_AT',
]

const TS = new Set(['CREATED_AT', 'LAST_LOGIN_AT'])

/** The placeholder for one source row, with the timestamps cast. */
const SOURCE_ROW = `(${COLUMNS.map((c) => (TS.has(c) ? 'TO_TIMESTAMP_TZ(?)' : '?')).join(',')})`

/**
 * Write every account's access, and remove rows for accounts that are gone.
 *
 * One MERGE for the whole set rather than one statement per user: there are
 * tens of accounts, not thousands.
 *
 * SNOWFLAKE HAS NO `WHEN NOT MATCHED BY SOURCE` - 1 Dec 2026. This was written
 * with that clause, which is SQL Server and Databricks syntax, and Snowflake
 * refused the whole statement every time it ran:
 *
 *   SQL compilation error: syntax error line 10 at position 24 unexpected 'BY'
 *
 * The failure is caught and logged, so nothing broke loudly - the mirror
 * simply never wrote anything, while the log filled with that line on every
 * sync. Snowflake's MERGE matches only against the source, so clearing a
 * deleted account needs its own DELETE.
 *
 * BOTH IN ONE TRANSACTION, because the reason for one statement was that the
 * table is never half-updated: a DELETE that landed without its MERGE would
 * empty the mirror, and a MERGE without its DELETE would leave a stale row
 * saying somebody may still open a page - the one wrong answer this table
 * must not give.
 */
export async function syncAccess({ reason = null } = {}) {
  if (!snowflakeConfigured()) return 0
  try {
    await ensureSchema()
    const _readFromFiles = String(process.env.FORECAST_READ_SOURCE ?? '').trim() === 'files'
    let users, scopes
    if (_readFromFiles) {
      const { fileGetAllUsers, fileGetAllScopes } = await import('../auth/userStore.js')
      users = fileGetAllUsers()
      scopes = fileGetAllScopes()
    } else {
      users = await pg.all(
        `SELECT id, email, name, role, status, department, auth_provider, pages,
                created_at, last_login_at
           FROM users ORDER BY id`
      )
      scopes = await pg.all('SELECT user_id, brand_code, location_id FROM user_scopes')
    }
    const byUser = new Map()
    for (const s of scopes ?? []) {
      if (!byUser.has(s.user_id)) byUser.set(s.user_id, [])
      byUser.get(s.user_id).push(s)
    }

    const rows = users.map((u) => accessRowFor(u, byUser.get(u.id) ?? []))
    const binds = rows.flatMap((r) => COLUMNS.map((c) => r[c] ?? null))

    const ids = rows.map((r) => r.USER_ID)
    await transaction(async (run) => {
      await run(
        `MERGE INTO ${T.access()} AS t
           USING (SELECT * FROM VALUES ${rows.map(() => SOURCE_ROW).join(',')}
                  AS v(${COLUMNS.join(',')})) AS s
              ON t.USER_ID = s.USER_ID
         WHEN MATCHED THEN UPDATE SET
           ${COLUMNS.filter((c) => c !== 'USER_ID').map((c) => `t.${c} = s.${c}`).join(', ')},
           t.SYNCED_AT = CURRENT_TIMESTAMP()
         WHEN NOT MATCHED THEN INSERT (${COLUMNS.join(',')}, SYNCED_AT)
           VALUES (${COLUMNS.map((c) => `s.${c}`).join(',')}, CURRENT_TIMESTAMP())`,
        binds
      )
      /*
       * The accounts that are gone. Never an unconditional DELETE: `users` was
       * checked non-empty above, so this always carries at least one id and
       * can never empty the mirror.
       */
      await run(
        `DELETE FROM ${T.access()}
          WHERE USER_ID NOT IN (${ids.map(() => '?').join(',')})`,
        ids
      )
    })
    if (reason) console.log(`  [usage] access mirrored for ${rows.length} account(s) (${reason})`)
    return rows.length
  } catch (err) {
    // Never fatal: the grant itself is unaffected, and the app enforces it
    // from PGlite whatever this table says.
    console.warn(`  [usage] could not mirror access (${String(err.message).slice(0, 120)})`)
    return 0
  }
}

/**
 * Record a change to somebody's access, and re-mirror the table.
 *
 * The event carries WHO changed it and WHAT the change was; the mirror then
 * catches up. Called from the admin routes beside the existing `audit()`, so
 * the PGlite audit trail keeps working exactly as it does today and this is
 * additive rather than a replacement.
 */
export function recordAccessChange({ actor, action, target, detail }) {
  record({
    type: EVENT.ACCESS_CHANGE,
    user: actor,
    action,
    target,
    detail,
    success: true,
  })
  // Deliberately not awaited: an admin save must not wait on a warehouse.
  void syncAccess({ reason: action })
}
