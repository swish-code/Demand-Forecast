# Power BI methodology port — implemented

30 November 2026. Local implementation only. Nothing staged, committed, pushed
or published. No writes to MC, Snowflake or the production Power BI model.

## What changed, in one line

The application no longer uses my own forecasting formula. It now runs a
transcription of `Incidence_Table[Incidence Rate % Final]`, `AOV_Table` and
`Forecast_Product_Table` over the **full selling PLU universe**.

`server/insights/snowflakeForecast.js` — the moving average — **has been
deleted**, along with its tests. It was a different method and should not have
produced a figure labelled PM Forecast.

---

## 1. `All Orders Final V2` — you were right, and it removes both grants I asked for

### Exact lineage

```
AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2   (table, 37 columns)
  └── SLC-BUR PRODUCT FORECAST → 'SALES DATA'  (M: filter CHAINID IN ("BUR","SLC"))
        └── AOV_Table → Daily_Sales, Daily_Orders, Daily_AOV
              └── Forecast_Product_Table[AOV] → [Forecast_Orders] → [Forecast_Qty_7...]
```

| Property | Value |
|---|---:|
| Rows | 15,231,025 |
| Distinct `KEY` / `UNIQUEKEY` | 15,231,025 / 15,231,025 — **one row per order, no fan-out** |
| Brands (`CHAINID`) | 10 — all nine, plus `LVB` |
| Outlets | 52 |
| Coverage | to **30 Nov 2026** (today) for SS, MM, BBT, YP; 29 Nov for the rest |

### It supersedes `ORDERSVIEW` and `ETCSALES.LINE`

| Requirement | `ALL_ORDERS_FINAL_V2` | `ORDERSVIEW` | Recommended |
|---|---|---|---|
| Branch order count | `COUNT(*)` = 145,994 (BBT Oct) | 145,994 | **AOFV2** — identical |
| Branch revenue | `SUBTOTAL_PRICE` = 659,772.34 | 659,772.34 | **AOFV2** — identical |
| Net Sales | **`NET`**, discounts already off | must be computed | **AOFV2** |
| Order ID | `KEY` / `UNIQUEKEY`, both unique | `ID` | **AOFV2** |
| Branch mapping | `LOCATIONID`, `CHAINID` already clean | needs a `BRANCHES` join and a `-` split | **AOFV2** |
| Date coverage | to 30 Nov 2026 | to 30 Nov 2026 | either |
| Delivery charge | `COTDELIVERYCHARGE` **on the order row** | not present | **AOFV2** |
| All brands in one table | yes | no — one view per schema | **AOFV2** |

**`ORDERSVIEW` is not needed.** Every figure the methodology takes from
`HEADER` is in `ALL_ORDERS_FINAL_V2`, at the same values.

**`ETCSALES.LINE` is not needed either**, for two independent reasons:
1. `COTDELIVERYCHARGE` is carried on the order row — no separate lookup.
2. `ETCSALES.LINE` **is stale: its last `VOUCHERDATE` is 2026-02-09**, nine
   months ago. The old `ProductDelivery` column is
   `COALESCE(LOOKUPVALUE(...), 0)`, so it has been contributing **zero** to
   `NetSales` for every recent date anyway.

Measured: `SUM(COTDELIVERYCHARGE)` is **0 for every brand** in October 2026.

### `NET`, never `NETAMOUNT` — the double-discount trap

You warned that Net Sales already has discounts deducted. The table contains a
column that deducts them a second time. Row-level test, BBT October 2026,
145,994 orders:

| Identity | Rows matching |
|---|---:|
| `NET = SUBTOTAL_PRICE − COTDISCOUNTAMOUNT` | **145,994 of 145,994** |
| `NETAMOUNT = SUBTOTAL_PRICE − COTDISCOUNTAMOUNT` | 135,744 |
| **`NETAMOUNT = NET − COTDISCOUNTAMOUNT`** | **145,985** |

Totals: `SUBTOT` 659,772.34 · `DISC` 22,779.42 · **`NET` 636,992.92** ·
`NETAMOUNT` 614,222.50.

The migrated `AOV_Table` sums `'SALES DATA'[NET]`. The port sums `NET`.
**Anyone using `NETAMOUNT` is deducting the discount twice.**

### The one grant still required

`ALL_ORDERS_FINAL_V2` lives in the `AIRBYTE_FOODICS.AIRBYTE_FOODICS` schema,
which the application's read role cannot reach — it can reach
`AIRBYTE_FOODICS.AIRBYTE_BBT` in the same database, so this is schema-level.

```sql
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_FOODICS                      TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON TABLE  AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2  TO ROLE <APP_READ_ROLE>;
```

That is **one schema and one table**, replacing the nine views and separate
database I asked for previously. I do not know the role name — I have not read
`.env`; it is the role in `SNOWFLAKE_READ_*`.

Verify with:

```sql
SELECT CHAINID, COUNT(*) AS ORDERS, SUM(NET) AS NET
  FROM AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2
 WHERE CHAINID='BBT' AND VOUCHERDATE >= '2026-10-01' AND VOUCHERDATE < '2026-11-01'
 GROUP BY 1;
```

Expected: `ORDERS` 145,994 · `NET` 636,992.92.

---

## 2. The seven models disagree about their sales source

This is a finding you should know about, and it affects acceptance criterion 11
(app and Power BI agreeing).

| Model | Forecast chain reads | Source object |
|---|---|---|
| **SLC-BUR** | `'SALES DATA'` | **`ALL_ORDERS_FINAL_V2`** |
| BBT | `HEADER` | `AIRBYTE_BBT.ORDERSVIEW` |
| CHILLI PEPPER | `HEADER` | `AIRBYTE_CHP.ORDERSVIEW` |
| ERMG (MM/TBL) | `HEADER` | `AIRBYTE_MSH.ORDERSVIEW` |
| PATTIE PATTIE | `HEADER` | `AIRBYTE_PAT.ORDERSVIEW` |
| SHAWARMA SHAKIR | `HEADER` | `AIRBYTE_SS.ORDERSVIEW` |
| YELO | `HEADER` | `AIRBYTE_YELO.ORDERSVIEW` |

Only **SLC-BUR** has been migrated. Its `AOV_Table` references
`'SALES DATA'[NET]`, `[UNIQUEKEY]`, `[CHAINID]`, `[LOCATIONID]`,
`[VOUCHERDATE]` and never touches `HEADER`.

**The port reproduces SLC-BUR**, since you confirmed `All Orders Final V2` is
the current source. The other six models will not agree with the application
until they are migrated the same way — see §7 for the exact M.

One consequence worth stating: the migrated `SALES DATA` query filters on
`CHAINID` only. It applies **no `STATUS <> 7` filter**, which the old
ORDERSVIEW-based `HEADER` did. The port reproduces that faithfully. BBT October
has STATUS 4 (145,909 orders), 5 (84, net −301.70) and 3 (1 row, net 2.00); the
difference is immaterial, but it is a real divergence between the two patterns.

---

## 3. Complete table inventory

30 tables in each of the seven forecast models (excluding auto-generated
`LocalDateTable_*` and `DateTableTemplate_*`), **210 in total**. Full listing
produced from the TMDL; the forecast-relevant ones:

| Table | Mode | Source | Role in the methodology |
|---|---|---|---|
| `<BRAND>` (BBT, CHP, MM, PAT, Shakir, SLC, YELO) | import(M) | `AIRBYTE_FOODICS.AIRBYTE_<x>.V_ORDER_PRODUCTS_COMBINED` | till lines — incidence **numerator** |
| `HEADER` | import(M) | `AIRBYTE_<x>.ORDERSVIEW` | **superseded** by `SALES DATA` |
| `SALES DATA` *(SLC-BUR only)* | import(M) | `AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2` | **orders + NET** |
| `ITEM TABLE` | import(M) | `AIRBYTE_FOODICS.VW_PRODUCTS_MODIFIER_OPTIONS` | PLU lookup — **the exclusion defect** |
| `Incidence_Denominator` | calculated | — | `DISTINCTCOUNT([KEY])` per branch-day |
| `Incidence_Table` | calculated | — | numerator + the six-step rate |
| `AOV_Table` | calculated | — | Daily_Sales / Daily_Orders / Daily_AOV |
| `Forecast_Spine` | calculated | — | rate spine |
| `Forecast_Product_Table` | calculated | — | AOV, Forecast_Orders, Forecast_Qty |
| `FORECAST (2)` | import(M) | SharePoint `ALL BRANDS BRANCH WISE DAILYWEIGHT…xlsx` | `D. Forecast %`, `Totalsale` |
| `Seasonal Effect Branch` | import(M) | SharePoint `Yelo Run Rate.xlsx`, `SEASONALITY BRANCH` | seasonality |
| `RECIPE TABLE` | import(M) | SharePoint `RECIPIE FILE SWISH.xlsx` | `QTY BU`, node type, path |
| `DELIVERY CHARGES` | import(M) | `AIRBYTE_ETCSALES.LINE` | **stale since 2026-02-09** |
| `FORECAST`, `EBITDA`, `STANDARDTARGET`, `Seasonal Effect test` | import(M) | SharePoint `Yelo Run Rate.xlsx` | reporting, not forecasting |
| `Append1`, `SURVEY`, `Talabat Ratings`, `PRODUCTS`, `PRODUCTS (2)`, `MISHMASH`, `Brand`, `Location_Table`, `Prep_Filter_Options`, `Diagnostic_Check`, `DateTable`, `DateTableToday`, `RunRateDateSlicer` | mixed | mixed | not in the forecast chain |

Note: the BBT model contains `MISHMASH` and `SALES DATA` tables pointing at
`AIRBYTE_MSH.MISHMASH.HEADER`, and `PRODUCTS`/`PRODUCTS (2)` pointing at
`AIRBYTE_FOODICS.AIRBYTE_TBL.*` — other brands' data inside the BBT model.
Nothing in BBT's forecast chain reads them, but they are worth cleaning up.

### Data lineage

| Required information | Power BI table/column | Original source | Already available? | Application use |
|---|---|---|---|---|
| Net Sales | `'SALES DATA'[NET]` | `ALL_ORDERS_FINAL_V2.NET` | **needs grant** | `salesDataByBranchDay` |
| Order counts | `COUNTROWS('SALES DATA')` | `ALL_ORDERS_FINAL_V2` rows | **needs grant** | same |
| Branch revenue | `SUBTOTAL_PRICE` | same | **needs grant** | same |
| Incidence numerator | `Incidence_Table[Numerator]` | `V_ORDER_PRODUCTS_COMBINED.QUANTITY` | **yes** | `snowflakeSalesDaily` |
| Incidence denominator | `Incidence_Denominator` | `DISTINCTCOUNT(ORDER_ID)` | **yes** | derived, verified 0.00% |
| AOV | `Forecast_Product_Table[AOV]` | NET ÷ orders | **needs grant** | `aovFor()` |
| Historical sales | `'<BRAND>'[Qty]` | `V_ORDER_PRODUCTS_COMBINED` | **yes** | in use |
| Sales Plan | `'FORECAST (2)'[D. Forecast %]` | SharePoint xlsx | **no** | future dates only |
| Seasonality | `'Seasonal Effect Branch'` | SharePoint xlsx | **no** | future dates only |
| Product PLU | `Clean_ItemID` / `CleanNewItemID` | `PRODUCT_SKU` digits | **yes** | `canonPlu` |
| Recipe QTY BU | `'RECIPE TABLE'[QTY BU]` | SharePoint recipe file | **yes** | `level1LinesFor` |
| Article mapping | `'RECIPE TABLE'[Item No.]` | same | **yes** | `canonArticle` |

**Neither SharePoint workbook is needed for a backtest.** `Totalsale` resolves
to `Actual Sales` for any past date, and `Actual Sales` is `NET`.

---

## 4. The port

`server/insights/powerbiMethod.js`. Every formula is transcribed and the file
names its DAX source.

| # | Power BI | Application | Status |
|---|---|---|---|
| 1 | `_rollingRate` — 28-day `EXP(−0.08·Age)`, qty ÷ orders | `incidenceRate()` step 1 | **done** |
| 2 | `_week1Rate`, `_week2Rate` at −7 / −14 | step 2–3 | **done** |
| 3 | `_weekdayRate = 0.7·w1 + 0.3·w2` | step 4 | **done** |
| 4 | `_sellFreq = daysSold ÷ 28` | step 5 | **done** |
| 5 | `_weekdayWeight = IF(_sellFreq ≥ 0.5, 0.5, 0.25)` | step 6 | **done** |
| 6 | `_blendedRate` | step 6 | **done** |
| 7 | `_last7Rate`, override when `> 0.20` | step 7 | **done** |
| 8 | `Daily_Sales = SUM([NET])` | `salesDataByBranchDay()` | **done, needs grant** |
| 9 | `Daily_Orders = COUNTROWS()` | same | **done, needs grant** |
| 10 | `Daily_AOV` | same | **done, needs grant** |
| 11 | `AOV` = mean of 3 same-weekday | `aovFor()` | **done** |
| 12 | `Forecast_Orders = Totalsale ÷ AOV` | `forecastMenuQty()` | **done** |
| 13 | `ROUND(rate × orders, 0)` | `forecastQty()` | **done** |
| 14 | `forecast × QTY BU`, stop-at-PA | `pmByArticle()` | **done** |

13 unit tests pin the constants and behaviour, including three that would catch
the failure modes that matter: *the rate never reads the day it is forecasting*,
*AOV never reads the day it is forecasting*, and *no orders means null, never
zero*.

### Backtest — October 2026, after all three fixes

| Brand | Fcst PLUs | Fcst units | Actual | Calibration | PM articles | **Accuracy** |
|---|---:|---:|---:|---:|---:|---:|
| BBT | 1,155 | 1,253,878 | 1,221,967 | 102.6% | 158 | **92.3%** |
| YP | 1,091 | 770,932 | 800,407 | 96.3% | 141 | **82.2%** |
| MM | 687 | 555,599 | 553,377 | 100.4% | 185 | **77.0%** |
| TBL | 368 | 332,824 | 331,956 | 100.3% | 130 | **81.3%** |
| **Four brands** | | | | | | **86.9%** |

Power BI forecasts 445 PLUs for BBT; the port forecasts 1,155.

**The faithful port scores lower than the moving average it replaced** (86.9%
against 90.3%). That is the honest result, and the rounding section below is
why. The deleted module summed units per PLU directly and never rounded per
branch-day, so it kept the long tail that the real methodology discards.

### A defect the first backtest exposed — outlet codes

The first run scored BBT 92.2% but **YP 80.1%, MM 77.0%, TBL 81.3%**, and YP
produced only 1,089 forecast PLUs where the other method had found 1,552. That
was a bug in the port, not in the methodology:

`foodicsSales.js` renames till outlets to the codes MC's KST MAP uses
(BBT `YRD→VIB`, Yelo `MOD→DFC`, `SBH→SBS`, the ERMG renames for MM and TBL).
`ALL_ORDERS_FINAL_V2.LOCATIONID` carries the **raw Foodics code**. Joined as
they stood, those outlets found no order count, their incidence rate was null,
and every PLU sold there vanished from the forecast:

| Brand | Till outlets with no `ALL_ORDERS_FINAL_V2` match | Units lost |
|---|---|---:|
| BBT | `VIB` (raw `YRD`) | **112,240 — 9.2%** |
| YP | `FAH`, `DFC` (raw `FHL`, `MOD`) | **36,649 — 4.6%** |
| MM | — (`HOF/CAT` unmatched the other way) | 0 |
| TBL | — | 0 |

`salesDataByBranchDay` now applies the same `BRANCH_ALIASES` map, summing where
two raw codes alias onto one. Two tests pin it.

**One more rename, found and proved:** Yelo's Fahaheel is `FHL` in
`ALL_ORDERS_FINAL_V2` but `FAH` in the till feed and in MC's KST MAP
("Yelo Fahaheel"). Proved the way the existing aliases were — matching daily
order counts, 1–7 October 2026, every day exact:

```
FHL  190  174  145  136  107  122  118
FAH  190  174  145  136  107  122  118
```

Left unaliased it cost 36,128 October units their order denominator. Added as
`AOFV2_ALIASES`, kept separate from the shared till map because it is a
property of the order table's code space, not the till's.

### The methodology loses 7% of volume to rounding — and that is faithful

`Forecast_Qty_7(last 28+2) = ROUND([Incidence Rate Final] * [Forecast_Orders], 0)`
is applied **per PLU, per branch, per day**. A PLU whose rate implies 0.4 units
at a branch on a day rounds to **zero**. Measured on Yelo, October 2026:

| | |
|---|---:|
| (PLU × branch × day) cells with a rate | 476,766 |
| ... rounded to a non-zero forecast | 231,808 |
| ... **rounded to zero** | **244,958 — 51.4%** |
| Units kept | 736,427 |
| **Units lost to rounding** | **56,184 — 7.1%** |

Yelo's brand-level calibration is 92.0%; the rounding accounts for nearly all
of that 8% shortfall. The loss falls entirely on low-volume PLUs, which is
exactly where article-level PM accuracy is weakest.

**This is not a porting error.** It is what the DAX does, so Power BI's own
forecast carries the same 7% loss. It is reproduced here deliberately.

If you want it addressed, the change is in Power BI, not the application:
round once at a coarser grain (per PLU per branch per month, or not at all
until the article total is formed) instead of per day. That is a methodology
change and needs your decision — I have not made it.

### Two outlets legitimately produce no forecast

- **`ASM`** has `NET = 0` for October (SUBTOTAL 322.40, DISCOUNT 322.40 — fully
  discounted). `Forecast_Orders = Totalsale ÷ AOV` has no level to work from,
  so the branch is skipped rather than forecast as zero.
- **`PC`** (280 orders) and **`DFC`** (97 orders) are genuinely tiny.

Together these are a small residual. After the `FHL → FAH` fix, every Yelo
outlet's order count agrees between the till lines and `ALL_ORDERS_FINAL_V2`
to within 2%, totals exact at 105,795.

### A correction to something I claimed

I reported that the incidence denominator and the AOV order count were "two
different order counts" and that conflating them was a bug distorting the
product mix. The first half is right — the DAX does use two different sources.
The second half was wrong, and measuring it showed so:

| Brand | Incidence denominator (till lines) | AOV order count (AOFV2) | Difference |
|---|---:|---:|---:|
| BBT | 145,993 | 145,994 | −0.00% |
| YP | 105,795 | 105,795 | 0.00% |
| MM | 89,055 | 89,055 | 0.00% |
| TBL | 66,218 | 66,218 | 0.00% |

The port now takes each from its proper source, which is right in principle,
but it changes nothing measurable and does **not** explain the mix error.

**This is worth flagging for Power BI too:** the migrated SLC-BUR model joins
`'SALES DATA'[LOCATIONID]` to the till side without any such rename. SLC and
BUR happen to need no aliases, so it is invisible there — but the same pattern
copied to BBT or Yelo (§7a) would reintroduce exactly this loss.

---

## 5. Still true from earlier work, not repeated here

- **PM Forecast uses forecast quantities only**, all nine brands; six structural
  tests enforce it and still pass (`routes/pmForecastSource.test.js`).
- **The PLU exclusion root cause** — duplicate `ITEM TABLE` IDs breaking
  `SELECTEDVALUE`, 331,557 BBT units on 134 ItemIDs, zero exceptions; plus
  62,418 units with no lookup row. Only **BBT (32.2%)** and **SS (2.0%)** are
  affected. Fixes applied to all seven local models.
- **MC yield**: `REZ_GWVERLUST` is genuine but applies *below* the PA boundary;
  applying it at store level made accuracy worse both ways (89.0% → 87.8% / 87.0%).
  No yield adjustment belongs in this calculation.
- **Stop-at-PA worked example** for PLU 8300110 with all 14 counted and 5
  excluded lines — `pm-forecast-implementation.md` §4.

---

## 6. ACTION REQUIRED FROM ME

| # | Action | Where | Why | Blocks? |
|---|---|---|---|---|
| 1 | **Run the two `GRANT` statements in §1** and tell me the read-role name | Snowflake, as `ACCOUNTADMIN` or schema owner | the port needs `NET` and order counts | **YES — blocks the port in the live app** |
| 2 | **Apply and verify the seven model fixes** | Power BI Desktop | BBT's forecast is wrong by 393,975 units/month | blocks the dashboards, not the app |
| 3 | **Migrate the six un-migrated models' `HEADER` to `ALL_ORDERS_FINAL_V2`** | Power BI Desktop | otherwise Power BI and the app will not agree | blocks acceptance criterion 11 |
| 4 | **Confirm the horizon** — rolling daily or month-ahead | — | decides which figure is your target | blocks the target definition |
| 5 | The two SharePoint workbooks as CSV | `webapp/data/exports/` | future-date forecasting only | does **not** block backtests |

**Not asked for:** order counts, past sales plan, `ORDERSVIEW`,
`ETCSALES.LINE`, any MC DBA action.

---

## 7. Exact Power BI corrections

### 7a. Migrate `HEADER` to `ALL_ORDERS_FINAL_V2` (six models)

| Item | Value |
|---|---|
| Models | BBT, CHILLI PEPPER, ERMG, PATTIE PATTIE, SHAWARMA SHAKIR, YELO `PRODUCT FORECAST` |
| Query | add a new query named `SALES DATA` |
| Root cause | these models still read `ORDERSVIEW` while SLC-BUR reads `ALL_ORDERS_FINAL_V2`; the two disagree and only one is current |

**New M** (change `"BBT"` to the model's own `CHAINID`; ERMG takes both `MM`
and `TBL`):

```m
let
    Source = Snowflake.Databases("UMWIJEO-IF31569.snowflakecomputing.com", "AIRBYTE_WAREHOUSE"),
    AIRBYTE_FOODICS_Database = Source{[Name="AIRBYTE_FOODICS",Kind="Database"]}[Data],
    AIRBYTE_FOODICS_Schema = AIRBYTE_FOODICS_Database{[Name="AIRBYTE_FOODICS",Kind="Schema"]}[Data],
    ALL_ORDERS_FINAL_V2_Table = AIRBYTE_FOODICS_Schema{[Name="ALL_ORDERS_FINAL_V2",Kind="Table"]}[Data],
    #"Filtered Rows" = Table.SelectRows(ALL_ORDERS_FINAL_V2_Table, each ([CHAINID] = "BBT"))
in
    #"Filtered Rows"
```

Then repoint `AOV_Table` at it, exactly as SLC-BUR does — `Daily_Sales` sums
`'SALES DATA'[NET]`, `Daily_Orders` is `COUNTROWS('SALES DATA')`, and
`'FORECAST (2)'[Actual Sales]` looks up `'SALES DATA'[NET]` instead of
`'HEADER'[NetSales]`.

**Do not use `NETAMOUNT`** — it has the discount deducted twice (§1).

### 7b and 7c — the `ITEM TABLE` de-duplication and the `CleanNewItemID`
fallback, with the full replacement code and the before/after verification
queries, are in `pm-forecast-implementation.md` §2 and
`pm-forecast-methodology-port.md` §7. Those are unchanged and already applied to
your local files.

---

## 8. Files changed this round

| File | Status | Change |
|---|---|---|
| `server/insights/powerbiMethod.js` | **new** | the ported methodology |
| `server/insights/powerbiMethod.test.js` | **new** | 13 tests pinning the formulas |
| `server/insights/snowflakeForecast.js` | **DELETED** | the independent moving average |
| `server/insights/snowflakeForecast.test.js` | **DELETED** | its tests |
| `server/routes/api.js` | modified | wires `pmByArticle`; adds `forecastHistoryFrom` |
| `server/routes/pmForecastSource.test.js` | modified | guards repointed at the new module |

**`npm test` — 496 pass, 0 fail.** `api.js` imports cleanly.

### Status

- **Implemented and tested locally:** the port, its tests, the actual-sales
  guards, removal of the independent method.
- **Implemented locally, blocked on the grant:** the live app path. Until the
  grant lands, the four Snowflake brands fall through to Power BI's own
  forecast — still a forecast, never actual sales.
- **Manual Power BI changes required from you:** §7a, plus the two already
  documented.
- **Not implemented:** future-date forecasting (needs the workbooks); migrating
  CHP/PAT/SS/SLC/BUR to the ported method (their till schemas are also
  ungranted to the read role).
