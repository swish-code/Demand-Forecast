/**
 * Who used this app, what they did, and what they were allowed to do.
 *
 * ADDED 28 NOV 2026, on request: user access and usage recorded in Snowflake.
 *
 * WHY SNOWFLAKE AND NOT THE APP'S OWN DATABASE. The app already records three
 * things in PGlite - `login_events`, `sessions.last_seen_at` and `audit_log` -
 * and all three fall short of what was asked for:
 *
 *   login_events  only sign-in ATTEMPTS. Nothing about what happened after.
 *   last_seen_at  an UPDATE, not an append: one timestamp per session, no
 *                 history, overwritten on every request.
 *   audit_log     `audit()` is called from routes/admin.js alone, so it covers
 *                 administration and no data-page activity whatsoever.
 *
 * None of them is ever purged either, and PGlite is a single-writer embedded
 * database on one machine - the same one whose write contention produced an
 * eight-second timeout on `/api/auth/me` during boot. Usage events are
 * append-only, high-volume, never joined to the app's transactional tables and
 * wanted for long-term reporting, which is a warehouse's job rather than an
 * embedded database's. The Costing Department's tables already live in
 * Snowflake for the same reason; this follows them.
 *
 * TWO TABLES, BECAUSE THEY ARE TWO SHAPES.
 *
 *   APP_USAGE_EVENT    append-only. One row per thing that happened.
 *   APP_USER_ACCESS    one row per user, MERGEd. What they may do TODAY.
 *
 * A single table could not answer both: "who looked at Stock Article last
 * Tuesday" wants every row ever written, and "who may open the Costing page"
 * wants exactly one row per person. Keeping the second as current state means
 * that question is a plain SELECT rather than a window function over history -
 * and the history is not lost, because every change to an account is also
 * written to APP_USAGE_EVENT as an `access_change`.
 */
import { query, table, snowflakeConfigured } from '../costing/snowflake.js'

export const T = {
  event: () => table('APP_USAGE_EVENT'),
  access: () => table('APP_USER_ACCESS'),
}

/**
 * The event columns, in the order every INSERT writes them.
 *
 * Exported and used to BUILD the statement rather than written out twice: a
 * column list and a placeholder list maintained separately drift, and the
 * failure is silent - values land in the wrong columns and the table still
 * accepts them.
 *
 * `kind` drives the placeholder, so a timestamp and a date are cast in the SQL
 * rather than leaving the driver to guess from a string, and `max` is the
 * column width the value is trimmed to before it is sent.
 */
export const EVENT_COLUMNS = [
  { name: 'OCCURRED_AT', kind: 'ts' },
  { name: 'EVENT_TYPE', kind: 'text', max: 40 },
  { name: 'USER_ID', kind: 'num' },
  { name: 'USER_EMAIL', kind: 'text', max: 320 },
  { name: 'USER_NAME', kind: 'text', max: 320 },
  { name: 'USER_ROLE', kind: 'text', max: 40 },
  { name: 'DEPARTMENT', kind: 'text', max: 100 },
  { name: 'PAGE', kind: 'text', max: 120 },
  { name: 'ACTION', kind: 'text', max: 200 },
  { name: 'TARGET', kind: 'text', max: 500 },
  { name: 'METHOD', kind: 'text', max: 10 },
  { name: 'ROUTE', kind: 'text', max: 200 },
  { name: 'STATUS_CODE', kind: 'num' },
  { name: 'DURATION_MS', kind: 'num' },
  { name: 'ROW_COUNT', kind: 'num' },
  { name: 'SUCCESS', kind: 'bool' },
  { name: 'REASON', kind: 'text', max: 500 },
  { name: 'BRANDS', kind: 'text', max: 500 },
  { name: 'DATE_FROM', kind: 'date' },
  { name: 'DATE_TO', kind: 'date' },
  { name: 'DETAIL_JSON', kind: 'text', max: 4000 },
  { name: 'SESSION_ID', kind: 'text', max: 64 },
  { name: 'IP', kind: 'text', max: 64 },
  { name: 'USER_AGENT', kind: 'text', max: 500 },
]

/** The placeholder for one row, with the casts the typed columns need. */
export const EVENT_PLACEHOLDER = `(${EVENT_COLUMNS.map((c) =>
  c.kind === 'ts' ? 'TO_TIMESTAMP_TZ(?)' : c.kind === 'date' ? 'TO_DATE(?)' : '?'
).join(',')})`

export const eventInsertHead = () =>
  `INSERT INTO ${T.event()} (${EVENT_COLUMNS.map((c) => c.name).join(',')}) VALUES `

let ensured = null

/**
 * Create both tables if they are not there. Safe to call repeatedly.
 *
 * The promise is held so concurrent callers share one round trip, and dropped
 * on failure so the next call tries again rather than inheriting the error -
 * the same shape `costing/store.js` and `newArticles.js` use.
 *
 * Answers false rather than throwing where Snowflake is not configured, so a
 * developer machine without credentials runs the whole app unchanged.
 */
export function ensureSchema() {
  if (!snowflakeConfigured()) return Promise.resolve(false)
  if (!ensured) {
    ensured = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS ${T.event()} (
        EVENT_ID     NUMBER(38,0) AUTOINCREMENT START 1 INCREMENT 1,
        OCCURRED_AT  TIMESTAMP_TZ NOT NULL,
        EVENT_TYPE   VARCHAR(40)  NOT NULL,
        USER_ID      NUMBER(38,0),
        USER_EMAIL   VARCHAR(320),
        USER_NAME    VARCHAR(320),
        USER_ROLE    VARCHAR(40),
        DEPARTMENT   VARCHAR(100),
        PAGE         VARCHAR(120),
        ACTION       VARCHAR(200),
        TARGET       VARCHAR(500),
        METHOD       VARCHAR(10),
        ROUTE        VARCHAR(200),
        STATUS_CODE  NUMBER(38,0),
        DURATION_MS  NUMBER(38,0),
        ROW_COUNT    NUMBER(38,0),
        SUCCESS      BOOLEAN,
        REASON       VARCHAR(500),
        BRANDS       VARCHAR(500),
        DATE_FROM    DATE,
        DATE_TO      DATE,
        DETAIL_JSON  VARCHAR(4000),
        SESSION_ID   VARCHAR(64),
        IP           VARCHAR(64),
        USER_AGENT   VARCHAR(500),
        RECORDED_AT  TIMESTAMP_TZ DEFAULT CURRENT_TIMESTAMP() NOT NULL,
        CONSTRAINT PK_APP_USAGE_EVENT PRIMARY KEY (EVENT_ID)
      )`)

      /*
       * PAGES, BRAND_CODES and LOCATION_IDS are stored as text rather than as
       * ARRAY or VARIANT. Snowflake would hold either, and a plain string is
       * what every reader of this table will want: these are read by people
       * writing SELECTs and by Power BI, both of which handle a comma list
       * without a FLATTEN. The counts beside them exist so "who holds more
       * than one brand" needs no parsing at all.
       */
      await query(`CREATE TABLE IF NOT EXISTS ${T.access()} (
        USER_ID         NUMBER(38,0) NOT NULL,
        EMAIL           VARCHAR(320) NOT NULL,
        NAME            VARCHAR(320),
        ROLE            VARCHAR(40)  NOT NULL,
        STATUS          VARCHAR(20)  NOT NULL,
        DEPARTMENT      VARCHAR(100),
        AUTH_PROVIDER   VARCHAR(40),
        PAGES           VARCHAR(4000),
        PAGE_COUNT      NUMBER(38,0),
        BRAND_CODES     VARCHAR(2000),
        BRAND_COUNT     NUMBER(38,0),
        LOCATION_IDS    VARCHAR(4000),
        LOCATION_COUNT  NUMBER(38,0),
        UNRESTRICTED    BOOLEAN,
        CREATED_AT      TIMESTAMP_TZ,
        LAST_LOGIN_AT   TIMESTAMP_TZ,
        SYNCED_AT       TIMESTAMP_TZ NOT NULL,
        CONSTRAINT PK_APP_USER_ACCESS PRIMARY KEY (USER_ID)
      )`)
      return true
    })().catch((err) => {
      ensured = null
      throw err
    })
  }
  return ensured
}

/** Tests only: forget that the tables were ensured. */
export function forgetSchemaForTests() {
  ensured = null
}
