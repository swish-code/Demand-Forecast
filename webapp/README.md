# Demand Forecast — web app

A Node/React front end for the Swishhh **PRODUCT FORECAST** Power BI reports, one semantic model per brand (BBT, Chilli Pepper, Pattie Pattie, Shawarma Shakir; ERMG and SLC-BUR are verified and one line away in `.env`). It reads
the published semantic model over the Power BI REST API (`executeQueries`) and
reuses the model's own DAX measures, so the numbers match the dashboard rather
than re-deriving them.

## Pages

| Tab | Mirrors report page | Slicers | Visuals |
|---|---|---|---|
| Forecast Summary | FORECAST SUMMARY | Brand, Location, Product, Article/PLU, Date | Actual Qty · Forecast Qty · Variance % · Forecast Accuracy % cards, Demand Forecast Tracking line chart, Top Products by Qty bars, Qty by Location columns + table |
| Product Level | PRODUCT LEVEL | Brand, Location, Product, Article/PLU, Date | Same 4 cards + Products count, sortable Runrate table with totals |
| Component Level | COMPONENT LEVEL | Brand, Location, Article/PLU, Component, Recipe Group, Production Type, Date | Components / Recipe Groups / Top Component cards, top-components charts faceted by base unit, Runrate by component table |
| Production Plan | PRODUCTION PLAN | Brand, Location, Product, Article/PLU, Prep Status | Tomorrow Forecast Qty, Products To Prepare, Extra Prep Needed, Reduced Prep Needed cards, prep-vs-recent-actual bars, production plan table with prep-status badges |

Every table has CSV export. Slicers cross-filter each other, an empty selection
means "no filter" (as in Power BI), and light/dark/system themes are supported.

## Model fields used

Verified against `../BBT PRODUCT FORECAST.SemanticModel`:

- `Forecast_Product_Table[Date | CHAINID | LocationID | Clean_ItemID | ProductName_Fixed_Option]`
- `'RECIPE TABLE'[Recipe Group | Item | Node Type | BU | Product PLU]`
- `Prep_Filter_Options[Prep Status]`, `DateTable[Date]`
- Measures: `[Total_Actual_Qty]`, `[Total_Forecast_Qty]`, `[Variance%]`,
  `[Variance_Qty]`, `[Forecast Accuracy %]`, `[Component_Forecast_Qty]`,
  `[Tomorrow Forecast Qty]`, `[Products To Prepare]`, `[High Demand Products]`,
  `[Low Demand Products]`, `[Last 2 Weekdays Avg Actual]`, `[Demand Change %]`,
  `[Product Prep Status]`

## Running it (local testing)

One-time:

```bash
npm run install:all     # server + client dependencies
```

Every time:

```powershell
npm.cmd run dev
```

Then open **http://localhost:7006** — that is the page you use.

Use `npm.cmd`, not plain `npm`, in PowerShell on this machine: the execution
policy blocks `npm.ps1` (`running scripts is disabled on this system`). The
`.cmd` entry point is not affected. To use plain `npm` instead, run once:
`Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned`.

`npm run dev` starts two processes together:

- the **API** on port 7005 (talks to Power BI)
- the **web page** on port 7006 (what you look at), which forwards its `/api`
  calls to 7005

Both reload automatically when a file changes. Stop them with `Ctrl+C`.

### Troubleshooting

`EADDRINUSE: address already in use :::7005` — an older copy is still running.
Close the other terminal, or:

```powershell
Get-Process node | Stop-Process -Force
```

`ERR_CONNECTION_REFUSED` on 7006 even though Vite printed "ready" — the dev
server was binding to the IPv6 loopback (`::1`) only while the browser resolved
`localhost` to `127.0.0.1`. `vite.config.js` now pins `host: '127.0.0.1'`, which
fixes it. Check what is actually bound with:

```powershell
Get-NetTCPConnection -LocalPort 7005,7006 -State Listen | Select LocalAddress, LocalPort
```

### For IT, later

Hosting is not set up and is not needed for testing. When it is time to deploy,
`npm run build` produces `client/dist` and `npm start` serves the whole app from
port 7005 as a single process.

## Configuration (`.env`)

| Key | Meaning |
|---|---|
| `MS_TENANT_ID` / `MS_CLIENT_ID` / `MS_CLIENT_SECRET` | Entra ID app registration used as the service principal |
| `MS_REDIRECT_URI` | Reserved for the interactive Microsoft sign-in flow (not wired up yet) |
| `PBI_WORKSPACE_ID` | The Swishhh Production workspace |
| `PBI_DATASETS` | Brands this deployment serves: `code|Label|datasetId`, comma separated. Each brand is its OWN semantic model, so the brand picker in the nav chooses which model every query runs against — it is not a column filter. |
| `PORT` | HTTP port, default `7005` |
| `DEMO_MODE` | `1` runs the UI on generated sample data with no Power BI calls |
| `CACHE_TTL` | Seconds each DAX result is cached in memory, default `120` |
| `PBI_MAX_PER_MINUTE` | Power BI queries this server may send per minute, default `100`. Power BI allows 120 a minute per service principal, so if a second server (e.g. a dev machine) uses the same principal, keep the two settings' sum under 120 |

`.env` holds a live client secret and is gitignored — keep it that way, and
rotate the secret if it ever gets committed or shared.

### Monthly MC Analysis (Costing Department) — Snowflake

The page reads its figures from Power BI like every other page. Its
classifications, their audit history and the variance-alert records are kept in
Snowflake, in three tables the server creates on first use:
`COSTING_ARTICLE_CLASSIFICATION`, `COSTING_CLASSIFICATION_AUDIT` (append-only)
and `COSTING_VARIANCE_ALERT`. Without these settings, the page still shows its
figures but is read-only, and no alerts are sent.

| Key | Meaning |
|---|---|
| `SNOWFLAKE_ACCOUNT` | Account identifier, e.g. `UMWIJEO-IF31569` |
| `SNOWFLAKE_USERNAME` | Service user. Needs `CREATE TABLE` on the schema, then `SELECT`/`INSERT`/`UPDATE` on the classification and alert tables, and only `SELECT`/`INSERT` on the audit table |
| `SNOWFLAKE_PASSWORD` | Its password — or use key-pair auth instead: |
| `SNOWFLAKE_PRIVATE_KEY_PATH` / `SNOWFLAKE_PRIVATE_KEY_PASS` | Path to the user's private key (`.p8`) and its passphrase |
| `SNOWFLAKE_WAREHOUSE` | Compute warehouse to run on |
| `SNOWFLAKE_DATABASE` / `SNOWFLAKE_SCHEMA` | Where the app's own tables live (plain identifiers) — the three costing tables and the three `YEAR_FORECAST_*` tables below |
| `SNOWFLAKE_ROLE` | Optional role |
| `COSTING_ALERTS_ENABLED` | `false` stops the daily variance email; default on when Snowflake is configured |
| `COSTING_ALERT_HOUR` | Local hour the daily run starts, default `9` |
| `COSTING_ALERT_TO` | Extra recipients, comma separated, on top of every active Cost Controller account |
| `COSTING_ALERT_MAX_ATTEMPTS` | Delivery attempts before a failed alert stops retrying, default `5` |

## The next-year product forecast lives in Snowflake

`YEAR_FORECAST_RATE`, `YEAR_FORECAST_ORDERS` and `YEAR_FORECAST_META`, in
`SNOWFLAKE_DATABASE.SNOWFLAKE_SCHEMA`, created on first use by the same service
user as the costing tables.

They hold the forecast for the year after the current one — the one the Power BI
models do not reach, because `Forecast_Product_Table` stops on 31 December. The
Products page and Stock Article's **Product Mix** column read them for any
window wholly inside that year, and read nothing else: Power BI has no rows
there, so a window these cannot answer raises an error rather than falling back
to a source that would return an empty table with no error attached.

**This used to be each server's own Postgres, and that was the fault behind
"2027 shows 0" on a deployment where the code was up to date.** The forecast was
a build job every machine had to run for itself, against seven Power BI datasets
a brand; a machine where that had not finished answered 2027 with a blank page
and no explanation. It is one shared store now, so one build fills every server.

It is built on boot when more than 20 hours stale and again in the nightly pass,
and a claim in `YEAR_FORECAST_META` keeps two servers from building the same
brand at once. `GET /api/year-forecast` (admin) shows, per brand, the window
covered and when it was last built — which is how to tell a real forecast of
nothing from a build that never ran.

The first alert run records whatever is already beyond ±20% as *baseline* and
emails nothing; from then on, each article + brand + month is emailed once, in
one daily digest. `MAIL_TEST_TO` redirects these emails like every other report.

## Service principal access — done

The app signs in as the app registration whose **display name is
`BPA Web Platform`** (`MS_CLIENT_ID` = `b16c4d77-…`). It was granted
**Contributor** on the **SWISH PRODUCTION** workspace on 18 Aug 2026, and live
queries are confirmed working.

Two things to know if access ever breaks:

1. Power BI's *Add people* box resolves by **display name**, not by client ID —
   type `BPA Web Platform`, not the GUID.
2. `Viewer` is not sufficient. `executeQueries` needs Build permission on the
   semantic model, which Contributor grants and Viewer does not.

A revoked principal reports `Workspace … cannot be found` (Power BI returns 404
rather than 403 for workspaces a principal cannot see), and the UI shows a
banner with these steps. Verify with:

```bash
node -e "import('./server/powerbi/auth.js').then(async a=>{const t=await a.getAccessToken();const r=await fetch('https://api.powerbi.com/v1.0/myorg/groups',{headers:{Authorization:'Bearer '+t}});console.log(await r.text())})"
```

An empty `value: []` means the principal still has no workspace access.

## Interface

- **Navigation rail** — one entry per report page; collapses to icons (state is remembered).
- **Filter toolbar** — each slicer is a popover with search and select-all/clear. Applied
  filters also appear as removable chips, so what is narrowing the numbers is visible
  without opening every dropdown.
- **Tables** — sortable, searchable and paginated (50/100/250/All). Totals are computed
  over everything matching the search, not just the visible page. Pagination matters:
  the production plan returns ~3,700 rows.
- **Themes** — light / dark / follow-system, toggled top right and remembered.
- **Refresh** — clears the server cache and refetches, and the rail shows how long ago
  the data loaded.

## Layout

```
server/
  config.js            env parsing, required-settings check
  cache.js             TTL memory cache, de-duplicates in-flight queries
  routes/api.js        /api/slicers, /summary, /product-level, /component-level, /production-plan
  powerbi/auth.js      client-credentials token, cached until 60s before expiry
  powerbi/client.js    executeQueries call + row normalisation + error messages
  powerbi/dax.js       all DAX generation (filters, slicers, page queries)
  data/powerbi.js      Power BI provider
  data/demo.js         sample-data provider (DEMO_MODE=1)
  data/sources.js      provider selection + caching
client/src/
  App.jsx              tabs, shared filter state, theme toggle
  useData.js           debounced fetch hook, drops stale responses
  components/          slicers, KPI cards, sortable table, charts
  pages/               one file per report page
```

## Chart colour

Series colours are the validated categorical palette (blue `#2a78d6` /
orange `#eb6834`, stepped for dark mode), which clears colour-vision-deficiency,
normal-vision and contrast thresholds in both themes. Swishhh green `#297836`
is chrome only and never encodes a series. Prep status always ships an icon and
a label so state is never carried by colour alone.

## Notes on fidelity to the report

- The **Production Plan** page ignores the date slicer, because
  `[Tomorrow Forecast Qty]` and `[Last 2 Weekdays Avg Actual]` resolve their own
  dates from `TODAY()`. The report behaves the same way.
- The **Component Level** charts are faceted by base unit (KG / LTR / PCS)
  rather than sharing one axis, since mixed-unit quantities are not comparable.
- The report's hidden page filter excluding `Brand[ChainCode]` = blank / `YP COOP`
  is not replicated, because the app slices on
  `Forecast_Product_Table[CHAINID]` and defaults to `BBT`.

## SWiSH World single sign-on

SWiSH World (`world.swishhh.net`) opens this app without a login form. When
somebody presses the Demand Forecast tile there, SWiSH World mints a
**60-second HS256 token** (issuer `swish-task-hub`, audience `DEMAND`) carrying
their e-mail and sends the browser to

```
GET /api/sso/handoff?token=<jwt>
```

`server/routes/sso.js` verifies the token with the shared secret (hand-rolled
with `node:crypto` in `server/auth/hubHandoff.js` — no JWT package), looks for an
**active** `users` row with that e-mail (case-insensitive — the only match that
applies: the Identity-mapping fallback in the code never fires for Demand,
because SWiSH World sends no mapping claims for an SSO-only tile and every
Demand account has an e-mail; see `byMapping`), and then does exactly what the
Microsoft callback does on success: `createSession`, the `login_events` row,
the usage-log event and the `df_session` cookie, followed by a 302 to the
requested page (`/?page=costing`) when it is on this app's own host, otherwise
`/`. Accounts are never created and the role always comes from the row — the
token's `role` is ignored. Somebody who is "not registered" is added, or has
their stored e-mail corrected, in Demand → Admin; nothing in SWiSH World fixes it.

Refusals: 401 `text/plain` for a bad or expired token, 429 after 60 failed
attempts from one address in five minutes (keyed on `req.ip` — the hop IIS
appends, never a client-sent `X-Forwarded-For`), 500 when the secret is
missing, and a redirect to `/login?sso=no-user|disabled|mapping-refused|ambiguous`
when the token is fine but the account is not — the sign-in page explains each
in one line (a session the browser still held for another account is signed
out first, so that page is actually shown). The token is never written to any
log by the app (every logger here drops the query string first); IIS's own W3C
log records query strings unless `cs-uri-query` is unticked for the site.

| Key | Meaning |
|---|---|
| `TASK_HUB_SSO_SECRET` | The shared secret: the **same** value as `SSO_SECRET_DEMAND` in SWiSH World's `.env` (64 hex characters; fewer than 32 = "not configured") |
| `TASK_HUB_SOURCE_CODE` | The audience SWiSH World signs for — its app code for this tile. Default `DEMAND` |
| `APP_ORIGIN` | Already set (`https://demand.swishhh.net`); the handoff's redirects and host check are built on it, never on the proxied `Host` header |

Deployment: `README-SSO.txt` (steps, exact `.env` lines) and `redeploy-sso.bat`
(check and complete both `.env` files, install only if `node_modules` is
missing, build the client while the service still runs, then stop, start and
check the handoff answers a `text/plain` 401 — the old server answers 401 too,
but as JSON). Tests: `node --test server/auth/hubHandoff.test.js` runs with
nothing installed.
