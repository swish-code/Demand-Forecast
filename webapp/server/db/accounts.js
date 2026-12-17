import path from 'node:path'
import { db as pg, connect, databaseUrl, describeConnection, DATA_DIR } from './driver.js'

/**
 * The application's database. PostgreSQL, and only PostgreSQL.
 *
 * It began on SQLite, which was right while this was one person's laptop and
 * wrong the moment it was deployed: every platform hands the container a fresh
 * filesystem, so a file beside the code is discarded on the next push — and an
 * application that forgets its users, their brand grants and its recipient list
 * every time it deploys is not deployed at all.
 *
 * DATABASE_URL names the server. Unset, the driver runs PostgreSQL in-process
 * against a local directory, so `npm run dev` still needs nothing installed and
 * it is the same engine and the same SQL either way. No credentials appear
 * anywhere in this repository.
 *
 * The schema is created on boot if it is not there — every statement is
 * IF NOT EXISTS, so it is safe to run on every start — and anything still in an
 * old SQLite file is carried across once, into an empty database only.
 */

/* ---------------------------------------------------------------- schema --- */

const NOW = "to_char(now(), 'YYYY-MM-DD HH24:MI:SS')"

/*
 * Two translations from the SQLite original worth knowing about.
 *
 * Timestamps stay TEXT in 'YYYY-MM-DD HH:MM:SS'. They could be timestamptz, but
 * the application compares and slices them as strings in a dozen places, and
 * changing the storage type would mean changing all of it for no behavioural
 * gain.
 *
 * Email uniqueness was COLLATE NOCASE, which PostgreSQL has no equivalent for.
 * A unique index on lower(email) does the same job, and every lookup already
 * goes through the same helper.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id              SERIAL PRIMARY KEY,
  email           TEXT    NOT NULL,
  name            TEXT    NOT NULL DEFAULT '',
  password_hash   TEXT    NOT NULL,
  role            TEXT    NOT NULL CHECK (role IN ('admin','stakeholder','store','viewer')),
  status          TEXT    NOT NULL DEFAULT 'active'
                          CHECK (status IN ('pending','active','suspended','disabled')),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until    TEXT,
  created_at      TEXT    NOT NULL DEFAULT ${NOW},
  last_login_at   TEXT,
  department      TEXT,
  auth_provider   TEXT    NOT NULL DEFAULT 'local'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (lower(email));
-- Which pages this account may open, as a JSON array. NULL means "use the
-- department's default", which is what every account had before this column
-- existed, so an upgrade changes nobody's access.
ALTER TABLE users ADD COLUMN IF NOT EXISTS pages TEXT;

CREATE TABLE IF NOT EXISTS user_scopes (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  brand_code  TEXT,
  location_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_scopes_user ON user_scopes(user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT    PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT    NOT NULL DEFAULT ${NOW},
  expires_at   TEXT    NOT NULL,
  last_seen_at TEXT    NOT NULL DEFAULT ${NOW},
  revoked_at   TEXT,
  ip           TEXT,
  user_agent   TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS login_events (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  email_attempted TEXT    NOT NULL,
  success         INTEGER NOT NULL,
  reason          TEXT,
  ip              TEXT,
  user_agent      TEXT,
  created_at      TEXT    NOT NULL DEFAULT ${NOW}
);
CREATE INDEX IF NOT EXISTS idx_login_events_user ON login_events(user_id);
CREATE INDEX IF NOT EXISTS idx_login_events_created ON login_events(created_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id            SERIAL PRIMARY KEY,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT    NOT NULL,
  target        TEXT,
  detail_json   TEXT,
  created_at    TEXT    NOT NULL DEFAULT ${NOW}
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS digests (
  day          TEXT PRIMARY KEY,
  generated_at TEXT NOT NULL,
  reason       TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  acked_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  acked_at     TEXT
);

CREATE TABLE IF NOT EXISTS alerts (
  id            SERIAL PRIMARY KEY,
  source        TEXT    NOT NULL,
  key           TEXT    NOT NULL,
  severity      TEXT    NOT NULL DEFAULT 'warning',
  title         TEXT    NOT NULL,
  detail        TEXT,
  count         INTEGER NOT NULL DEFAULT 1,
  first_seen_at TEXT    NOT NULL DEFAULT ${NOW},
  last_seen_at  TEXT    NOT NULL DEFAULT ${NOW},
  resolved_at   TEXT,
  resolved_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
);
-- One open alert per key; resolved ones may repeat.
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_open_key ON alerts(key) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_alerts_last_seen ON alerts(last_seen_at);

CREATE TABLE IF NOT EXISTS email_log (
  id         SERIAL PRIMARY KEY,
  day        TEXT    NOT NULL,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  email      TEXT    NOT NULL,
  role       TEXT    NOT NULL,
  subject    TEXT,
  status     TEXT    NOT NULL CHECK (status IN ('sent','failed','skipped')),
  error      TEXT,
  meta_json  TEXT,
  created_at TEXT    NOT NULL DEFAULT ${NOW}
);
CREATE INDEX IF NOT EXISTS idx_email_log_day ON email_log(day);
CREATE INDEX IF NOT EXISTS idx_email_log_created ON email_log(created_at);

CREATE TABLE IF NOT EXISTS email_recipients (
  id         SERIAL PRIMARY KEY,
  email      TEXT    NOT NULL,
  name       TEXT,
  report     TEXT    NOT NULL
             CHECK (report IN ('store_plan','branch_forecast','brand_summary','daily_digest')),
  brands     TEXT,
  locations  TEXT,
  active     INTEGER NOT NULL DEFAULT 1,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL DEFAULT ${NOW},
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  department TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recipient_email_report ON email_recipients(email, report);

-- The one mailbox the app may send as. One row, ever. The refresh token is
-- stored encrypted; see mail/delegated.js.
CREATE TABLE IF NOT EXISTS mail_identity (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  email         TEXT NOT NULL,
  refresh_token TEXT NOT NULL,
  connected_at  TEXT NOT NULL DEFAULT ${NOW},
  connected_by  INTEGER
);

-- The local copy of the forecast, at the grain the Overview reads it. Article
-- grain lives in its own table without the branch column; with it that is four
-- hundred thousand rows per brand per sixty days, past what the Power BI query
-- API returns in one go.
-- A consent in flight: the PKCE verifier, waiting for Microsoft to send the
-- browser back. Rows live for ten minutes and are deleted as they are redeemed.
CREATE TABLE IF NOT EXISTS mail_consents (
  state      TEXT PRIMARY KEY,
  verifier   TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cube_daily (
  brand    TEXT NOT NULL,
  date     TEXT NOT NULL,
  location TEXT NOT NULL,
  product  TEXT NOT NULL,
  actual   DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, location, product)
);
CREATE INDEX IF NOT EXISTS idx_cube_brand_date ON cube_daily(brand, date);
CREATE INDEX IF NOT EXISTS idx_cube_loc_cover ON cube_daily(brand, location, date, actual, forecast);

CREATE TABLE IF NOT EXISTS cube_product_daily (
  brand    TEXT NOT NULL,
  date     TEXT NOT NULL,
  product  TEXT NOT NULL,
  actual   DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, product)
);

CREATE TABLE IF NOT EXISTS cube_article_daily (
  brand    TEXT NOT NULL,
  date     TEXT NOT NULL,
  article  TEXT NOT NULL,
  product  TEXT NOT NULL,
  actual   DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, article, product)
);
CREATE INDEX IF NOT EXISTS idx_cube_articledaily_cover
  ON cube_article_daily(brand, date) INCLUDE (article, product, actual, forecast);

/*
 * Branch totals by day, without the product.
 *
 * The expensive dimension is product crossed with branch: a year of that for
 * one brand is two thirds of a million rows. Split apart, the two questions
 * that actually get asked are cheap — a year of branch totals is about six
 * thousand rows a brand, and a year of product totals about a hundred and
 * thirty thousand. So these carry the whole calendar while cube_daily, which
 * holds the cross product, carries only the recent window.
 */
CREATE TABLE IF NOT EXISTS cube_location_daily (
  brand    TEXT NOT NULL,
  date     TEXT NOT NULL,
  location TEXT NOT NULL,
  actual   DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, location)
);
CREATE INDEX IF NOT EXISTS idx_cube_locdaily
  ON cube_location_daily(brand, date) INCLUDE (location, actual, forecast);

/*
 * The Ingredients page, which until now went to Power BI on every single
 * request because recipes were never copied at all.
 *
 * Component grain is far smaller than it looks: a year for one brand is about
 * fifty-six thousand rows, because a recipe has a few hundred components rather
 * than a few thousand products.
 */
CREATE TABLE IF NOT EXISTS cube_component_daily (
  brand     TEXT NOT NULL,
  date      TEXT NOT NULL,
  recipe    TEXT NOT NULL,
  item      TEXT NOT NULL,
  bu        TEXT NOT NULL,
  node_type TEXT NOT NULL,
  actual    DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast  DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, recipe, item, bu, node_type)
);
CREATE INDEX IF NOT EXISTS idx_cube_compdaily ON cube_component_daily(brand, date);
/*
 * Covering indexes, for the widest window rather than the common one.
 *
 * A month reads a few thousand rows and any plan is fast enough. The whole
 * calendar reads every row this brand has, and then the measures have to be
 * fetched from the heap one row at a time. Carrying the two numbers in the
 * index itself makes that an index-only scan, which is the difference between
 * "All dates" feeling instant and feeling broken.
 */
CREATE INDEX IF NOT EXISTS idx_cube_compdaily_cover
  ON cube_component_daily(brand, date) INCLUDE (recipe, item, bu, node_type, actual, forecast);

/*
 * Two windows, not one.
 *
 * from_date/to_date is the wide window — the whole model calendar — covered by
 * the tables that do not carry a branch. detail_from/detail_to is the narrower
 * window covered by cube_daily, which does. A question that filters by branch
 * has to be checked against the second; everything else against the first.
 *
 * The detail columns are nullable so a database written by the previous version
 * reads as "no detail coverage" rather than as coverage it does not have.
 */
/*
 * The same two tables again, by month.
 *
 * A year of articles is a hundred and ninety thousand rows a brand and a year
 * of components fifty-six thousand, and summing either of those took seconds —
 * enough that "All dates" felt broken while every other preset felt instant.
 * By month they are a thirtieth of the size, and a window is answered as
 * whichever whole months it contains plus the odd days at each end.
 *
 * Derived from the daily tables in the same transaction that writes them, by a
 * single GROUP BY, so they cannot drift: there is no second fetch to go wrong
 * and nothing to reconcile.
 */
CREATE TABLE IF NOT EXISTS cube_article_monthly (
  brand    TEXT NOT NULL,
  month    TEXT NOT NULL,
  article  TEXT NOT NULL,
  product  TEXT NOT NULL,
  actual   DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, month, article, product)
);

CREATE TABLE IF NOT EXISTS cube_component_monthly (
  brand     TEXT NOT NULL,
  month     TEXT NOT NULL,
  recipe    TEXT NOT NULL,
  item      TEXT NOT NULL,
  bu        TEXT NOT NULL,
  node_type TEXT NOT NULL,
  actual    DOUBLE PRECISION NOT NULL DEFAULT 0,
  forecast  DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, month, recipe, item, bu, node_type)
);

/*
 * What actually left the warehouse, copied.
 *
 * The Ingredients page asked Warehouse Analytics directly, one query per brand.
 * With nine selected that is nine at once, which is exactly the burst the
 * capacity answers with 429 and a sixty-second Retry-After: measured at 62
 * seconds for a page that should take half of one.
 *
 * By article and day, without a destination, so it is small — a year is roughly
 * a hundred and twenty thousand rows a brand. The branch is dropped because
 * nothing can use it yet: outbound names its destinations and the forecast uses
 * codes, and that mapping is still unsettled.
 */
CREATE TABLE IF NOT EXISTS cube_outbound_daily (
  brand    TEXT NOT NULL,
  date     TEXT NOT NULL,
  article  TEXT NOT NULL,
  qty      DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date, article)
);
CREATE INDEX IF NOT EXISTS idx_cube_outbound
  ON cube_outbound_daily(brand, date) INCLUDE (article, qty);

CREATE TABLE IF NOT EXISTS cube_outbound_monthly (
  brand   TEXT NOT NULL,
  month   TEXT NOT NULL,
  article TEXT NOT NULL,
  qty     DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, month, article)
);

/*
 * The same shape again, for what the PRODUCTION SITES issued.
 *
 * The table above is warehouse-sourced, and a prepared article never leaves the
 * warehouse - it is made at the Central Kitchen, the Bakery or the Yelo Factory
 * and issued from there. So the table that trains the warehouse forecast holds
 * nothing for a PA article, and the only method those articles had was the
 * recipe explosion.
 *
 * Added 29 Sep 2026 after backtesting the warehouse's own rate method against
 * this source over four months. On PA articles it beat the recipe explosion
 * every month on every measure - 85.3% against 64.8% per article, 89.8% against
 * 70.7% by volume - and removed a standing 24% UNDER-forecast.
 *
 * Deliberately a separate table rather than a column on the one above: the two
 * answer different questions about different sources, every existing reader of
 * that table means "warehouse", and adding a discriminator column would have
 * made all of them wrong by default.
 */
CREATE TABLE IF NOT EXISTS cube_site_outbound_monthly (
  brand   TEXT NOT NULL,
  month   TEXT NOT NULL,
  article TEXT NOT NULL,
  qty     DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, month, article)
);

/*
 * The article master, and the constants that go with it.
 *
 * Both are per month and cost a round trip each to work out, which the first
 * request after a restart was paying — nearly seven seconds. Held here instead,
 * refreshed by the extract.
 */
CREATE TABLE IF NOT EXISTS cube_article (
  article TEXT PRIMARY KEY,
  name    TEXT NOT NULL DEFAULT '',
  unit    TEXT NOT NULL DEFAULT ''
);

/*
 * Where an article goes when it does not go to a shop.
 *
 * Outbound is attributed to a brand by its destination, so an article that only
 * ever moves into the central kitchen or the central warehouse is correctly
 * excluded from every brand's figure — and correctly reads as a blank, which
 * looks exactly like a fault to anybody holding the Warehouse Dashboard beside
 * it. Clear Sauce Container is the case: 6,504,632 units of real movement, all
 * of it to CKU/CPU and Central Warehouse, none of it to a brand.
 *
 * So the destinations that are not brands are recorded too. Nothing is added to
 * any brand's total from here; it exists so the blank can say what it means.
 */
CREATE TABLE IF NOT EXISTS cube_article_elsewhere (
  article     TEXT NOT NULL,
  destination TEXT NOT NULL,
  qty         DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (article, destination)
);
CREATE INDEX IF NOT EXISTS idx_cube_elsewhere ON cube_article_elsewhere(article);

CREATE TABLE IF NOT EXISTS cube_constant (
  brand    TEXT NOT NULL,
  article  TEXT NOT NULL,
  month    TEXT NOT NULL,
  constant DOUBLE PRECISION NOT NULL,
  outbound DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, article)
);

CREATE TABLE IF NOT EXISTS cube_coverage (
  brand        TEXT PRIMARY KEY,
  from_date    TEXT NOT NULL,
  to_date      TEXT NOT NULL,
  rows         INTEGER NOT NULL DEFAULT 0,
  refreshed_at TEXT NOT NULL DEFAULT ${NOW}
);
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS detail_from TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS detail_to TEXT;
-- Whether the recipe copy actually has anything for this brand. One of the
-- three wide fetches can fail on its own, and the page that reads it has to
-- know that rather than answering with an empty table.
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS components INTEGER NOT NULL DEFAULT 0;
-- What the model's own calendar spans. A request reaching outside it is asking
-- for days that do not exist anywhere, so the copy can still answer it.
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS model_from TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS model_to TEXT;
-- How far forward the SALES copy was last filled.
--
-- Deliberately separate from model_to. The product tables stop where the Power
-- BI calendar stops; 'FORECAST (2)' carries further - all of 2027 for all nine
-- brands as of 21 Oct 2026 - and cube_sales_daily is filled to there. The
-- hourly top-up compares its far end against this, so a copy that is short at
-- the FORWARD end is noticed; every other depth check looks only backwards.
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS sales_to TEXT;
-- The recipe copy keeps its own dates: one of the three wide fetches can fail
-- on its own, and the Ingredients page must not inherit a range from a table it
-- does not read.
/*
 * The ERP article number on the component rows.
 *
 * Added rather than built into the table so an existing copy gains it without
 * being thrown away; it fills on the next extract. It is not part of the key —
 * an article is a property of the item, not a separate line — so a copy written
 * before this existed keeps working with the column empty, and the Ingredients
 * page simply shows no consumption until the copy is rebuilt.
 */
/*
 * What each brand sold, in money, per day.
 *
 * The warehouse constant is outbound divided by what the brand sold, and until
 * 9 Sep 2026 "sold" meant items. Asked to make it a value instead: Forevermore
 * has a sales value and no item count, and a company total that adds a dinar to
 * an item is not a total of anything.
 *
 * Its own table rather than two more columns on cube_location_daily, for two
 * reasons. That table is keyed on brand + date + branch and is read by the
 * Overview trend and the branch panel, so a brand with no branch split would
 * have to invent one and it would show up there as a phantom branch. And the
 * constant is a brand-level figure that is never filtered by branch — the
 * forecast returns nothing at all under a branch filter — so the branch column
 * would carry no information.
 *
 * The value is FORECAST (2)[Totalsale]: actual for dates that have happened and
 * forecast for dates that have not, which is exactly what the constant needs on
 * each side of today. Measured 9 Sep 2026 — for October it equals the model's
 * forecast to the unit, and for August it equals its own Actual Sales.
 */
CREATE TABLE IF NOT EXISTS cube_sales_daily (
  brand TEXT NOT NULL,
  date  TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, date)
);

-- What actually sold, as opposed to what the day is expected to sell.
--
-- The value column above is 'FORECAST (2)'[Totalsale], actual for a day that
-- has happened and FORECAST for one that has not. That is the right series for
-- planning and the wrong one to put on screen under the word "sales": measured
-- on 20 Sep 2026, between a fifth and a third of each brand's "2026 sales" had
-- not happened yet - BBT 5,971,402 was 4,276,285 traded and 1,695,117 still
-- forecast.
--
-- So the model's own [Actual Sales] is carried beside it. Null, not 0, for a
-- day with no reading: a future day has no actual, and writing nought would
-- make it indistinguishable from a day that traded nothing.
--
-- Only the display uses this. Everything that scales by base-year sales still
-- reads the value column, because a window's product quantities belong to that
-- series and mixing the two would size a mix against a total it did not make.
ALTER TABLE cube_sales_daily ADD COLUMN IF NOT EXISTS actual DOUBLE PRECISION;

-- The same figure again, read from the one model that holds every brand.
--
-- The actual column above comes from each brand's OWN model, where the
-- 'FORECAST (2)'[Actual Sales] calculated column is maintained per dataset and
-- has drifted: CHP, PAT, SS and SLC-BUR were all found holding zeros against a
-- LOOKUPVALUE that returns the right number when evaluated live. Auditing one
-- article to the riyal (100400094, FRIES BOX SMALL BBT) put 29,673.19 of a
-- 46,630.80 variance on the sales denominator being wrong, not the outbound.
--
-- 'FORECAST'[Actual Sales] in the Swish Runrate model covers every brand from
-- one expression, so there is a single column to keep right rather than seven
-- per-brand copies of it that drift apart. Held in its
-- own column rather than overwriting actual, because only three consumers were
-- asked to move: the warehouse constant (Warehouse Forecast and Stock Article)
-- and the Sales Plan. Everything else still reads actual and is unaffected.
--
-- NULL where the master model has no figure, so a reader COALESCEs back to the
-- per-brand column and nothing goes blank while the source is being repaired.
ALTER TABLE cube_sales_daily ADD COLUMN IF NOT EXISTS actual_fc DOUBLE PRECISION;

-- A sales figure somebody typed in, for a year the models do not cover.
--
-- The forecast models end on 31 Dec 2026: 'FORECAST (2)' has no 2027 row, and
-- neither does Forecast_Product_Table. So a 2027 plan cannot be read from
-- anywhere, and this is where the typed figure lives.
--
-- Only the figure is stored. The product and article quantities it implies are
-- worked out on read, in cube/query.js, by scaling the base year's own shape.
-- They are deliberately NOT written into cube_article_monthly or
-- cube_component_monthly: the extract clears those with
-- DELETE ... WHERE brand = ?, unscoped by date, so anything written there for
-- 2027 would survive until the next hourly refresh and no longer.
--
-- One row per brand per year. Delete the row and every derived figure goes with
-- it, which is what keeps "no input, nothing changes" true by construction.
CREATE TABLE IF NOT EXISTS cube_sales_plan (
  brand      TEXT NOT NULL,
  year       INTEGER NOT NULL,
  value      DOUBLE PRECISION NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY (brand, year)
);

-- WHEN a planned year's sales happen: one weight per brand per month.
--
-- The typed figure in cube_sales_plan says how big the year is. This says what
-- shape it has, and the two are deliberately separate - a manual target must
-- change the SIZE of a plan year, never its SEASONAL SHAPE.
--
-- The weight column is that month's share of its brand-year, and the twelve
-- sum to 1, so any target distributes across them with no remainder and no
-- drift.
--
-- The source column records which of two upstream patterns the weights came
-- from:
--
--   'seasonal'  'Seasonal Effect Branch'[Seasonal Effect], the brand's twelve
--               monthly factors, normalised. The PREFERRED source from 22 Sep
--               2026, and what every brand uses today.
--   'forecast'  the plan year's own FORECAST (2)[Totalsale], month by month.
--               Kept only as a rescue for a brand with no usable factor set,
--               so such a brand can still be planned rather than refused.
--
-- Neither is 2026 sales. Scaling the base year's own monthly sales was the old
-- method and it is what this table exists to replace: it inherited January
-- figures of -1 (BBT) and 0 (CHP, which launched in March 2026), and no manual
-- target could recover from either.
CREATE TABLE IF NOT EXISTS cube_plan_shape (
  brand  TEXT NOT NULL,
  year   INTEGER NOT NULL,
  month  INTEGER NOT NULL,
  weight DOUBLE PRECISION NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (brand, year, month)
);

-- HOW BIG a planned year is, read from the model instead of typed.
--
-- cube_sales_plan above holds a figure somebody typed. That existed because
-- an audit on 15 Sep 2026 found Forecast_Product_Table empty for 2027 and
-- concluded "a typed figure is the only 2027 number there is". That conclusion
-- was drawn from the PRODUCT table and never checked the BRAND one: audited
-- again on 20 Oct 2026, 'FORECAST (2)'[Totalsale] carries all twelve months of
-- 2027 for all nine brands, every month positive.
--
-- The two disagree materially, and the typed figure is the high one every time
-- - BBT 10,262,328 typed against 6,218,954 in the model, YP 10,076,033 against
-- 5,653,919. So every 2027 quantity on the page was inflated by 16-78%.
--
-- This table holds the model's own twelve monthly figures. The ANNUAL SUM is
-- what replaces the typed size; the twelve are kept rather than just the total
-- so the reconciliation can be shown month by month without re-querying.
--
-- WHAT THIS DOES NOT TOUCH
--
-- The SHAPE still comes from cube_plan_shape, which prefers the seasonal
-- factors. That separation is deliberate and is argued in planShape.js: the
-- factors put March at 1.26-1.46 while Totalsale has it at 8.9-9.3% of the
-- year, barely above a flat 8.33%. Totalsale is a forecast of SIZE, and it is
-- now used for size only - taking its months as the shape as well would
-- discard the better seasonality and apply the source twice.
CREATE TABLE IF NOT EXISTS cube_plan_source (
  brand      TEXT NOT NULL,
  year       INTEGER NOT NULL,
  month      INTEGER NOT NULL,
  value      DOUBLE PRECISION NOT NULL,
  source     TEXT NOT NULL,
  updated_at TEXT,
  PRIMARY KEY (brand, year, month)
);

-- The sales forecast as it stood on a given day, kept because the live one
-- destroys itself.
--
-- cube_sales_daily above holds one value per day: the actual once the day has
-- happened, the forecast until then. That is the right series for planning, and
-- it makes a historical forecast impossible to reconstruct - the moment a month
-- closes, the forecast that was made for it is overwritten by what happened and
-- there is nowhere left to read what had been expected. Verified against the
-- model on 12 Sep 2026: Totalsale equals Actual Sales on every past date, and
-- the semantic model keeps no vintage of its own.
--
-- So each extract writes the part of the series that is still in the future -
-- the part that is genuinely a forecast - stamped with the day it was read.
-- Then "what did we expect August to sell, before August began" is answerable:
-- take the newest as_of before 1 August.
--
-- This cannot be backfilled. The first useful vintage is the first one written,
-- so the earliest month that can ever be honestly backtested is the one that
-- starts after this ships. Months already closed stay out of reach, which is
-- the reason for writing it now rather than when it is next wanted.
--
-- Growth is bounded by the prune in cube/extract.js: every vintage from the
-- last two months, and the final vintage of each month before that - which is
-- the only one a month-boundary question ever asks for.
CREATE TABLE IF NOT EXISTS cube_sales_vintage (
  brand TEXT NOT NULL,
  as_of TEXT NOT NULL,
  date  TEXT NOT NULL,
  value DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, as_of, date)
);

CREATE INDEX IF NOT EXISTS cube_sales_vintage_asof ON cube_sales_vintage (brand, as_of);

-- Superseded by cube_sales_daily above, and dropped so nothing reads a column
-- that is no longer filled.
ALTER TABLE cube_location_daily DROP COLUMN IF EXISTS actual_value;
ALTER TABLE cube_location_daily DROP COLUMN IF EXISTS forecast_value;

ALTER TABLE cube_component_daily ADD COLUMN IF NOT EXISTS article TEXT NOT NULL DEFAULT '';
ALTER TABLE cube_component_monthly ADD COLUMN IF NOT EXISTS article TEXT NOT NULL DEFAULT '';

-- What the outbound copy spans, so a window it does not hold goes live.
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS out_from TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS out_to TEXT;

-- The model's own calendar, so a cold page load does not have to ask nine
-- semantic models what day it is. Every page needs this to resolve its window,
-- so it was fetched live on every cold load: measured at six seconds for nine
-- brands, for four dates that change once a day.
/*
 * Tomorrow's plan, as Power BI computed it.
 *
 * The measures behind this page — Prep Status, Last 2 Weekdays Avg Actual,
 * Demand Change % — live in the model, and reimplementing them here would be
 * two definitions of the same figure waiting to disagree. So the answers are
 * copied rather than the logic: whatever Power BI returned, stored as it came.
 *
 * It is one query per brand per refresh and the plan changes once a day, but it
 * was being fetched live on every cold load — measured at 3.4 seconds for nine
 * brands, for the page branch staff open first thing every morning.
 */
CREATE TABLE IF NOT EXISTS cube_plan (
  brand          TEXT NOT NULL,
  plan_date      TEXT,
  article        TEXT NOT NULL,
  location       TEXT NOT NULL,
  product        TEXT NOT NULL DEFAULT '',
  tomorrow_qty   REAL NOT NULL DEFAULT 0,
  last_avg       REAL,
  demand_change  REAL,
  prep_status    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (brand, article, location, product)
);
CREATE INDEX IF NOT EXISTS idx_cube_plan ON cube_plan(brand, tomorrow_qty DESC);

/* The five cards above it, one row a brand. */
CREATE TABLE IF NOT EXISTS cube_plan_kpis (
  brand        TEXT PRIMARY KEY,
  plan_date    TEXT,
  today_date   TEXT,
  tomorrow_qty REAL NOT NULL DEFAULT 0,
  to_prepare   REAL NOT NULL DEFAULT 0,
  high_demand  REAL NOT NULL DEFAULT 0,
  low_demand   REAL NOT NULL DEFAULT 0,
  today_qty    REAL NOT NULL DEFAULT 0,
  refreshed_at TEXT
);

/*
 * THE LOCALLY BUILT PRODUCT FORECAST.
 *
 * Power BI's Forecast_Product_Table is a CALCULATED table: active item x
 * location combinations crossed with every forecast date, each row carrying
 * eighteen DAX columns. That cross join is what costs memory, and it is why
 * the models cannot simply be extended into 2027 - the brands are already at
 * their limit.
 *
 * They do not need to be. The forecast reduces to
 *
 *     qty = ROUND( rate(item, location, weekday) * sales(location, date) / aov(location, weekday) , 0 )
 *
 * and only sales varies by date. Forecasted_Incidence_Rate reads the spine
 * date ONLY through WEEKDAY(date, 2) - everything else anchors on the item's
 * last actual - so a combination has SEVEN rates, not one per day. Measured on
 * CHP: 1,909 item-location-weekday groups, every one holding a single rate.
 *
 * So the inputs are stored and the quantity is computed on read. A year of
 * forecast for one brand is ~9,654 x 7 rates plus ~6,200 branch-days, not 3.5
 * million rows - and extending the horizon costs nothing, because the rate
 * table does not grow with it.
 *
 * Verified against Power BI on BBT, 10 March 2027: 3,348 of 3,348 rows exact.
 */
CREATE TABLE IF NOT EXISTS local_forecast_rate (
  brand    TEXT NOT NULL,
  chain    TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL,
  plu      TEXT NOT NULL,
  product  TEXT NOT NULL DEFAULT '',
  dow      SMALLINT NOT NULL,     -- WEEKDAY(date, 2): 1 = Monday .. 7 = Sunday
  rate     DOUBLE PRECISION NOT NULL DEFAULT 0,
  PRIMARY KEY (brand, location, plu, dow)
);
CREATE INDEX IF NOT EXISTS idx_lfr_brand ON local_forecast_rate(brand, location);

/*
 * Orders per branch-day - the only part that varies with the date.
 *
 * The aov is carried beside the sales figure rather than recomputed on read
 * because it is itself weekday-derived history, and storing it is what makes a
 * generated row auditable: the three numbers that produced the quantity are
 * all here.
 */
CREATE TABLE IF NOT EXISTS local_forecast_orders (
  brand       TEXT NOT NULL,
  location    TEXT NOT NULL,
  date        TEXT NOT NULL,
  total_sales DOUBLE PRECISION NOT NULL DEFAULT 0,
  aov         DOUBLE PRECISION,
  orders      DOUBLE PRECISION,
  PRIMARY KEY (brand, location, date)
);
CREATE INDEX IF NOT EXISTS idx_lfo_brand_date ON local_forecast_orders(brand, date);

/* One row a brand: what was extracted, when, and how far it reaches. */
CREATE TABLE IF NOT EXISTS local_forecast_meta (
  brand        TEXT PRIMARY KEY,
  built_at     TEXT,
  rate_from    TEXT,
  rate_to      TEXT,
  sales_from   TEXT,
  sales_to     TEXT,
  combos       INTEGER NOT NULL DEFAULT 0,
  rate_rows    INTEGER NOT NULL DEFAULT 0,
  order_rows   INTEGER NOT NULL DEFAULT 0,
  note         TEXT NOT NULL DEFAULT ''
);

ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS cal_today TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS cal_last_actual TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS comp_from TEXT;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS comp_to TEXT;
/*
 * How many distinct days the recipe copy holds for this brand.
 *
 * comp_from and comp_to are a MIN and a MAX, which say nothing about what sits
 * between them - so a copy holding two rows six months apart claimed the same
 * coverage as a complete one. comp_span is that first-to-last distance, and
 * canAnswerComponents serves from the copy only where the two agree.
 *
 * Both are nullable: null means the question has not been asked of this brand
 * since these columns existed, and the honest answer to "can you cover this
 * window" is then no.
 *
 * No backticks in this comment, deliberately - the whole schema is one
 * template literal, and a backtick here ends it mid-statement.
 */
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS comp_days INTEGER;
ALTER TABLE cube_coverage ADD COLUMN IF NOT EXISTS comp_span INTEGER;
/*
 * Nullable, because "nothing" is an answer.
 *
 * These were NOT NULL when they held the window an extract had asked for.
 * They now hold the range the rows actually span, and a table with no rows in
 * it spans nothing — which has to be recordable, or a brand with an empty copy
 * goes on claiming the dates it once had.
 */
ALTER TABLE cube_coverage ALTER COLUMN from_date DROP NOT NULL;
ALTER TABLE cube_coverage ALTER COLUMN to_date DROP NOT NULL;

/*
 * Monthly Procurement Forecast Freeze.
 *
 * The live forecast changes with every cache expiry (30 minutes) and every MC
 * or Power BI update. The Supplier cannot build a purchase order on a figure
 * that moves, so once a month the forecast for the upcoming Procurement month
 * is frozen into an official order quantity.
 *
 * The freeze captures the v2 Final Forecast at article level and the brand
 * breakdown behind it. Once frozen, the official quantity is immutable — only
 * an explicit revision (forecast_freeze_revision) can change the figure the
 * Supplier receives, and every revision preserves the original and every
 * previous value.
 *
 * Schedule (Asia/Kuwait, using January as example):
 *   25-30 Dec 04:00  candidate generation (live forecast reviewed, not frozen)
 *   31 Dec 04:00     freeze finalised
 *   1 Jan            frozen quantity becomes official order_qty
 *
 * One row per article per frozen month. The month column is the Procurement
 * month being frozen (YYYY-MM), not the date the freeze happened.
 */
CREATE TABLE IF NOT EXISTS forecast_freeze (
  id              SERIAL PRIMARY KEY,
  month           TEXT    NOT NULL,
  article_number  TEXT    NOT NULL,
  article_name    TEXT    NOT NULL DEFAULT '',
  unit            TEXT    NOT NULL DEFAULT '',
  forecast_qty    DOUBLE PRECISION NOT NULL,
  basis           TEXT    NOT NULL,
  incomplete      BOOLEAN NOT NULL DEFAULT FALSE,
  brands_json     TEXT,
  frozen_at       TEXT    NOT NULL,
  frozen_by       TEXT    NOT NULL DEFAULT 'system'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_freeze_month_article
  ON forecast_freeze(month, article_number);
CREATE INDEX IF NOT EXISTS idx_freeze_month ON forecast_freeze(month);

/*
 * Revisions to a frozen quantity.
 *
 * Every revision preserves the previous quantity and the reason for the
 * change. The chain is append-only: a revision cannot be deleted, so the
 * audit trail from the original freeze through every change is permanent.
 *
 * The effective order quantity for an article is the latest revision's
 * new_qty, or the freeze's own forecast_qty if no revision exists.
 */
CREATE TABLE IF NOT EXISTS forecast_freeze_revision (
  id              SERIAL PRIMARY KEY,
  freeze_id       INTEGER NOT NULL REFERENCES forecast_freeze(id),
  previous_qty    DOUBLE PRECISION NOT NULL,
  new_qty         DOUBLE PRECISION NOT NULL,
  reason          TEXT    NOT NULL,
  revised_at      TEXT    NOT NULL DEFAULT ${NOW},
  revised_by      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_freeze_rev_freeze ON forecast_freeze_revision(freeze_id);
`

/* ---------------------------------------------------------------- moving --- */

/*
 * Carried over from SQLite. The cube tables are deliberately not on this list:
 * they are a million and a half derived rows the extract rebuilds from Power BI
 * on its own schedule, and copying them a row at a time would take far longer
 * than letting it.
 */
/*
 * AUDITED 7 Oct 2026, after a rebuild silently lost the 2027 sales plan.
 *
 * This list is what the OLD SQLITE FILE can supply, and nothing more - adding
 * a table it never held achieves nothing. `cube_sales_plan` is the case in
 * point: it has never existed in app.db, so listing it here would have looked
 * like a fix and changed nothing. The JSON backup in `backup.js` is what
 * actually protects it, and `ENTERED_TABLES` there is the list to keep current.
 *
 * Deliberately absent, and why:
 *   cube_*          derived; 1.5 million rows the extract rebuilds itself.
 *                   `cube_sales_plan` is the one exception and is covered by
 *                   the backup instead, for the reason above.
 *   mail_consents   a PKCE verifier alive for ten minutes. Restoring an expired
 *                   one is worse than restoring nothing.
 *   sessions        carried here because the file has them, but see the backup:
 *                   restoring a session hands out a live sign-in, so the backup
 *                   leaves them out on purpose.
 */
const TABLES = [
  'users',
  'user_scopes',
  'sessions',
  'login_events',
  'audit_log',
  'digests',
  'alerts',
  'email_log',
  'email_recipients',
  'mail_identity',
]

/**
 * Bring across whatever the SQLite file still holds, once.
 *
 * Only when the accounts table is empty, so this can never run twice and can
 * never overwrite something that has since changed. On a fresh deployment there
 * is nothing to bring and it does nothing; on a machine that has been running
 * the app for weeks it carries the accounts, their brand grants and their
 * history over without anybody re-typing them.
 *
 * Identity columns are reset afterwards. Copying rows with explicit ids leaves
 * the sequence at 1, and the next insert would collide with the first row.
 */
/*
 * FIXED 25 Oct 2026. The guard below used to be `users` alone, and that made
 * this function dead code the moment the JSON backup started running first.
 *
 * The backup restores `users` before this is called, so "are there users yet"
 * was always answered YES and the migration returned without doing anything.
 * The comment in `initDatabase` says the two run newest-wins, with this one
 * filling "the history tables it carries and the backup deliberately does not"
 * - and that had silently stopped being true. The 7 Oct and 25 Oct rebuilds
 * both lost `login_events`, `audit_log`, `digests`, `alerts` and `email_log`
 * although app.db still held them.
 *
 * So freshness is asked of the HISTORY tables, which only this function fills.
 * Every insert below is ON CONFLICT DO NOTHING, so a second run could not
 * overwrite anything anyway; this just stops it reading a 330MB file on a boot
 * that has nothing to gain from it.
 */
async function importFromSqlite() {
  const fresh = await pg.get(
    `SELECT (SELECT COUNT(*) FROM users) = 0 AS no_users,
            (SELECT COUNT(*) FROM login_events) = 0
              AND (SELECT COUNT(*) FROM audit_log) = 0 AS no_history`
  )
  if (!fresh?.no_users && !fresh?.no_history) {
    return { imported: false, reason: 'accounts and history already present' }
  }

  /*
   * The old SQLite file, if this machine still has one.
   *
   * Opened here rather than imported at the top, so a deployment that has never
   * seen SQLite does not carry the driver at all. A missing file, a missing
   * table or a missing module all mean the same thing — there is nothing to
   * bring across — and none of them is an error.
   */
  let rows
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const legacy = new DatabaseSync(path.join(DATA_DIR, 'app.db'), { readOnly: true })
    rows = Object.fromEntries(TABLES.map((t) => [t, legacy.prepare(`SELECT * FROM ${t}`).all()]))
    legacy.close()
  } catch (err) {
    return { imported: false, reason: `nothing to import (${err.message})` }
  }
  if (!rows.users?.length) return { imported: false, reason: 'nothing to import' }

  const counts = {}
  await pg.tx(async () => {
    for (const table of TABLES) {
      const list = rows[table]
      counts[table] = list.length
      for (const row of list) {
        const cols = Object.keys(row)
        const marks = cols.map(() => '?').join(', ')
        await pg.run(
          `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${marks})
           ON CONFLICT DO NOTHING`,
          cols.map((c) => row[c])
        )
      }
    }
    // Sequences must catch up with the ids that were just inserted.
    for (const table of ['users', 'user_scopes', 'login_events', 'audit_log',
                         'alerts', 'email_log', 'email_recipients']) {
      await pg.run(
        `SELECT setval(pg_get_serial_sequence('${table}', 'id'),
                       GREATEST((SELECT COALESCE(MAX(id), 0) FROM ${table}), 1))`
      )
    }
  })
  return { imported: true, counts }
}

/**
 * Create the schema if it is not there, then carry over any existing accounts.
 *
 * Safe to run on every boot: the DDL is all IF NOT EXISTS and the import only
 * fires against an empty accounts table.
 */
export async function initDatabase() {
  await connect()
  await pg.exec(SCHEMA)

  /*
   * The JSON backup first, the SQLite file second - 7 Oct 2026.
   *
   * ORDER MATTERS, and this is the whole reason the order is this way round.
   * The backup is written after every extract and on every clean shutdown, so
   * it is as current as the last time the app ran. The SQLite file stopped
   * being written on 25 Aug 2026 when the local engine took over, so it is a
   * floor rather than a source of truth.
   *
   * Both refuse to touch a table that already has rows, so running them in this
   * order gives newest-wins: the backup fills what it has, and the migration
   * then fills only what the backup could not - the history tables it carries
   * and the backup deliberately does not.
   *
   * On a database that is merely restarting, both do nothing: every table is
   * already populated.
   */
  let restored = null
  try {
    const { restoreEntered } = await import('./backup.js')
    restored = await restoreEntered()
  } catch (err) {
    console.warn(`  [backup] could not restore entered tables: ${String(err.message).slice(0, 90)}`)
  }
  if (restored?.restored) {
    const put = Object.entries(restored.restored)
      .filter(([, v]) => typeof v === 'number' && v > 0)
      .map(([k, v]) => `${k} ${v}`)
    if (put.length) {
      console.log(`  Restored from backup (${restored.takenAt}): ${put.join(', ')}`)
    }
  }

  const result = await importFromSqlite()
  const { n } = (await pg.get('SELECT COUNT(*)::int AS n FROM users')) ?? { n: 0 }

  console.log(`  Accounts: ${describeConnection()}`)
  if (result.imported) {
    console.log(
      `  Carried over from SQLite: ${Object.entries(result.counts)
        .map(([t, c]) => `${c} ${t}`)
        .join(', ')}`
    )
  }
  console.log(`  ${n} account${n === 1 ? '' : 's'}`)
  return { users: n, ...result }
}

export { pg, databaseUrl }
