# Porting Power BI's forecasting methodology — what I can retrieve, what you must provide

29 November 2026. Investigation of the `.SemanticModel` sources. No code,
model, data or mapping changed. Nothing staged or committed.

## Summary

I asked you for "the sales plan and per-branch order counts". Having traced the
model, that ask was wrong in both halves:

- **Order counts I can retrieve myself.** Verified: my derivation matches the
  model's source to **0.00%** (145,993 vs 145,994 BBT orders, October 2026).
- **The sales plan is not needed to backtest a past month.** `Totalsale` falls
  back to *actual branch revenue* whenever the date is in the past. The
  SharePoint workbooks are consumed only for **future** dates.

**One genuine blocker remains:** the application's Snowflake read role cannot
see `ORDERSVIEW`, which is where branch revenue and order totals come from.
That is a `GRANT`, not data you must assemble.

---

## 1. The methodology, traced end to end

Every expression below is quoted from the `.SemanticModel` TMDL, not inferred.

### 1.1 The quantity

`Forecast_Product_Table`:

```dax
Forecast_Qty_7(last 28+2) = ROUND([Incidence Rate Final] * [Forecast_Orders], 0)
Forecast_Orders           = DIVIDE([Total_Sales], [AOV], 0)
Total_Sales               = MAX('FORECAST (2)'[Totalsale])
```

So a forecast quantity is **an incidence rate per order × a number of orders**.
The rate carries the *mix*; the orders carry the *level*.

### 1.2 The incidence rate — `Incidence_Table[Incidence Rate % Final]`

1. **Recency-weighted 28-day rate**
   `_rollingRate = Σ(DailyQty · EXP(−0.08 · Age)) ÷ Σ(Orders · EXP(−0.08 · Age))`
   over `VOUCHERDATE > _currentDate − 28 && < _currentDate`, matched on
   `CleanNewItemID`, `CleanLocationID`, `CHAINID`.
2. **Weekday memory**
   `_week1Rate` at `_currentDate − 7`, `_week2Rate` at `−14`;
   `_weekdayRate = 0.7 · _week1Rate + 0.3 · _week2Rate` (or whichever exists).
3. **Sell-frequency confidence**
   `_sellFreq = COUNTROWS(history where Numerator > 0) ÷ 28`.
4. **Adaptive blend**
   `_weekdayWeight = IF(_sellFreq >= 0.50, 0.50, 0.25)`;
   `_blendedRate = _rollingRate · (1 − w) + _weekdayRate · w`.
5. **Drastic-change override**
   `_last7Rate = Σ DailyQty ÷ Σ DailyOrders` over the last 7 days;
   if `ABS(_last7Rate − _blendedRate) ÷ _blendedRate > 0.20` → **return
   `_last7Rate`**, else `_blendedRate`.

Numerator and denominator:

```dax
Incidence_Table   "Numerator (Total Qty)" = SUM('BBT'[QTY])
                  grouped by CleanNewItemID, CHAINID, CleanLocationID,
                             ProductName_Fixed_Option, VOUCHERDATE
                  filtered NOT ISBLANK(CleanNewItemID) && VOUCHERDATE < TODAY()

Incidence_Denominator =
  SUMMARIZECOLUMNS('BBT'[CHAINID], 'BBT'[CleanLocationID], 'BBT'[VOUCHERDATE],
    "Denominator (Total Orders)", DISTINCTCOUNT('BBT'[KEY]))
```

`'BBT'[KEY]` is `ORDER_ID`, renamed in the M. **So the denominator is
`COUNT(DISTINCT ORDER_ID)` per brand/branch/day from
`V_ORDER_PRODUCTS_COMBINED` — which I can read today.**

### 1.3 AOV

```dax
AOV_Table   "Daily_AOV"   = SUM(HEADER[NetSales]) / SUM(HEADER[TotalOrders])
                            per Brand, LOCATIONID, VOUCHERDATE

Forecast_Product_Table[AOV] =
    mean of Daily_AOV over the 3 most recent dates
    with the SAME WEEKDAY, strictly before this date,
    same Brand and LOCATIONID
```

### 1.4 `HEADER` — where revenue and order totals come from

```m
HEADER = AIRBYTE_FOODICS.AIRBYTE_BBT.ORDERSVIEW
  filtered  STATUS <> 7
  grouped by Brand, BUSINESS_DATE, LOCATIONID:
      TotalSales     = List.Sum([SUBTOTAL_PRICE])
      TotalDiscounts = List.Sum([DISCOUNT_AMOUNT])
      TotalOrders    = Table.RowCount(_)
```
```dax
NetSales = HEADER[TotalSales] − (HEADER[TotalDiscounts] + HEADER[ProductDelivery])
ProductDelivery = LOOKUPVALUE('Delivery Charges'[DeliveryCharges], VoucherDate, CHAINID)
                  — for past dates only, else BLANK
```

`Delivery Charges` = `AIRBYTE_MICROSYSCLOUDERP.AIRBYTE_ETCSALES.LINE` (Snowflake).

### 1.5 `Totalsale` — the level, and why the plan is often not involved

```dax
Totalsale = IF( NOT ISBLANK([Actual Sales]), [Actual Sales],
              IF( NOT ISBLANK([CurrentMonthRunrate]), [CurrentMonthRunrate],
                  [NextMonthRunrate] ))

Actual Sales      = IF([DATE] < TODAY(),
                       COALESCE(LOOKUPVALUE('HEADER'[NetSales], VoucherDate, Brand, LOCATIONID), 0),
                       BLANK())
NextMonthRunrate  = [SeasonalEffectSales] * [D. Forecast %]
SeasonalEffectSales = LOOKUPVALUE('Seasonal Effect Branch'[SeasonalMonth],
                                   Brand, Branch, Year, Month)
MonthlyRunRate_MTD = Σ Actual Sales ÷ Σ D. Forecast %   (month to date, per brand+branch)
```

**For any date in the past, `Totalsale` is simply that branch's actual
`NetSales`.** The seasonality and daily-weight workbooks only matter for future
dates. A backtest of October 2026 therefore needs no workbook at all.

### 1.6 The two external workbooks

| Table | Source | Columns kept | Needed for |
|---|---|---|---|
| `'FORECAST (2)'` | SharePoint: `.../mirsha_swishhh_net/Documents/Desktop/FINAL BRANCH WISE DAILYWEIGHT/ALL BRANDS BRANCH WISE DAILYWEIGHT FINAL CONNECTED.xlsx`, `Sheet1` | `DATE`, `DOW`, `DW → "D. Forecast %"`, `BRANCH`, `BRAND` | future dates only |
| `'Seasonal Effect Branch'` | SharePoint: `.../m_elsayed_swishhh_net/Documents/Yelo Run Rate.xlsx`, sheet `SEASONALITY BRANCH` | `Date`, `Brand`, `Branch`, `Seasonal Effect` | future dates only |

Neither file exists in this repository or anywhere on this machine — I searched
`c:\Projects` for `*DAILYWEIGHT*`, `*ALL BRANDS BRANCH*` and every `.xlsx`
under the project. The only workbooks present are three unrelated exports in
`webapp/data/exports/`. Both URLs are SharePoint and need your credentials; I
have not attempted to authenticate.

---

## 2. What I can retrieve myself — verified, not assumed

| Input | Source I can read | Verified |
|---|---|---|
| **Order counts per brand/branch/day** | `COUNT(DISTINCT ORDER_ID)` from `V_ORDER_PRODUCTS_COMBINED` | **yes — 145,993 vs the model's 145,994, −0.00%** |
| Item quantities per item/branch/day | `SUM(QUANTITY)`, same view | yes (already in use) |
| Branch mapping | `BRANCHES.NAME` split on `-`, plus `BRANCH_ALIASES` | yes (already in use) |
| Transaction filter | `ORDER_STATUS IN (4,5)` | yes (already in use) |
| Recipe `QTY BU`, node type, path | `'RECIPE TABLE'` via `level1LinesFor` | yes (already in use) |
| Store Consumption | MC Oracle | yes (already in use) |
| **Branch revenue (`NetSales`)** | `ORDERSVIEW` — **blocked, see §3** | no |
| **Order totals (`TotalOrders`)** | `ORDERSVIEW` — **blocked** | no |
| **Delivery charges** | `AIRBYTE_ETCSALES.LINE` — access untested/blocked | no |

### Why I cannot substitute the products view for revenue

I tested it rather than assuming. BBT, October 2026:

| | Orders | Revenue |
|---|---:|---:|
| `ORDERSVIEW` (what `HEADER` uses) | 145,994 | 659,772 (`SUBTOTAL_PRICE`) |
| `V_ORDER_PRODUCTS_COMBINED` | 145,993 | 781,518 (`LINE_TOTAL`) |
| difference | **−0.00%** | **+18.45%** |

Order counts are interchangeable. **Revenue is not** — an 18.45% gap would
feed straight into `Forecast_Orders = Totalsale ÷ AOV`. Using the line totals
would be exactly the "independent formula" you told me not to introduce, so I
have not.

---

## 3. The one thing that requires you — a Snowflake GRANT

The application's read role cannot see `ORDERSVIEW`, though it can see
`V_ORDER_PRODUCTS_COMBINED` in the same schema. Probed directly on both
connections, 29 Nov 2026:

| Object | administrative connection | application read role |
|---|---|---|
| `AIRBYTE_FOODICS.AIRBYTE_BBT.ORDERSVIEW` | **YES** | **NO** |
| `AIRBYTE_MICROSYSCLOUDERP.AIRBYTE_ETCSALES.LINE` | **YES** | **NO** |
| `AIRBYTE_FOODICS.AIRBYTE_BBT.V_ORDER_PRODUCTS_COMBINED` *(control)* | YES | **YES** |

The control row matters: the read role works, its warehouse and database usage
are fine, and `AIRBYTE_BBT` is reachable. The gap is **object-level only** — two
specific objects are not granted. Both are populated and current; I read them
with the administrative connection.

One caveat on enumeration: the read role's own
`AIRBYTE_FOODICS.INFORMATION_SCHEMA.TABLES` returns only `INFORMATION_SCHEMA`
objects, so I cannot list its grants from here. The per-object probe above is
the reliable test, and the `GRANT` list below covers every schema the port
would touch rather than only the ones I could enumerate.

**This is not data you need to create.** The view exists and is populated — I
read it with the administrative connection. The app's restricted role simply
has no grant on it.

### What to ask your Snowflake administrator for

Run as a role that owns the schemas (`ACCOUNTADMIN` or the schema owner).
Replace `<APP_READ_ROLE>` with the role in the application's Snowflake
credentials — I have not read `.env`, so you will need to supply that name.

```sql
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_BBT.ORDERSVIEW    TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_YELO.ORDERSVIEW   TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_MSH.ORDERSVIEW    TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_TBL.ORDERSVIEW    TO ROLE <APP_READ_ROLE>;
-- and, if the other four brands are to be ported too:
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_CHP.ORDERSVIEW    TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_PAT.ORDERSVIEW    TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_SS.ORDERSVIEW     TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON VIEW AIRBYTE_FOODICS.AIRBYTE_SLICE.ORDERSVIEW  TO ROLE <APP_READ_ROLE>;

-- delivery charges, to complete NetSales exactly as HEADER computes it:
GRANT USAGE  ON DATABASE AIRBYTE_MICROSYSCLOUDERP                  TO ROLE <APP_READ_ROLE>;
GRANT USAGE  ON SCHEMA   AIRBYTE_MICROSYSCLOUDERP.AIRBYTE_ETCSALES TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON TABLE    AIRBYTE_MICROSYSCLOUDERP.AIRBYTE_ETCSALES.LINE TO ROLE <APP_READ_ROLE>;
```

To confirm afterwards, this must return a row rather than an error:

```sql
SELECT COUNT(*) FROM AIRBYTE_FOODICS.AIRBYTE_BBT.ORDERSVIEW
 WHERE BUSINESS_DATE >= '2026-10-01' AND BUSINESS_DATE < '2026-11-01';
```

Expected: 145,994 before the `STATUS <> 7` filter is applied.

---

## 4. Data template — only for what I genuinely cannot retrieve

Needed **only to forecast future dates**. Not needed for backtesting, and not
needed to reach a verified accuracy figure on October or any closed month.

### 4.1 Daily weight — `'FORECAST (2)'`

Granularity: **one row per brand × branch × date.**

```csv
DATE,DOW,DW,BRANCH,BRAND
2026-12-01,Tuesday,0.0298,SAL,BBT
2026-12-02,Wednesday,0.0305,SAL,BBT
2026-12-03,Thursday,0.0361,SAL,BBT
2026-12-01,Tuesday,0.0291,JHR,BBT
```

- `DW` is the share of the month's sales falling on that day for that branch; the model renames it `D. Forecast %`. Values across a branch-month should sum to ≈ 1.
- `BRANCH` must use the **KST MAP / CleanLocationID** codes (`SAL`, `JHR`, `MHB`, `HWL`, `QDS`, `SBS`, `VIB` …), the same codes `CleanLocationID` produces after its substitutions.
- `BRAND` is the `CHAINID` (`BBT`, `YP`, `MM`, `TBL`, `CHP`, `PAT`, `SS`, `SLC`, `BUR`).

### 4.2 Seasonality — `'Seasonal Effect Branch'`

Granularity: **one row per brand × branch × month.**

```csv
Date,Brand,Branch,Seasonal Effect
2026-12-01,BBT,SAL,74500
2026-12-01,BBT,JHR,61200
2027-01-01,BBT,SAL,69800
```

- `Seasonal Effect` is the expected **monthly net sales value** for that branch (the model multiplies it by the daily weight to get a day's `NextMonthRunrate`), not a percentage.
- `Date` is the first of the month.

**Easiest route:** rather than retyping, export `Sheet1` of the daily-weight
workbook and the `SEASONALITY BRANCH` sheet of `Yelo Run Rate.xlsx` to CSV and
drop them in `webapp/data/exports/`. I will read them from there.

---

## 5. Power BI calculation → application calculation map

| # | Power BI | Where | Application target | Status |
|---|---|---|---|---|
| 1 | `Incidence_Denominator` `DISTINCTCOUNT('BBT'[KEY])` | calculated table | `ordersByBranchDay()` — `COUNT(DISTINCT ORDER_ID)` from `V_ORDER_PRODUCTS_COMBINED` | **can build now** |
| 2 | `Incidence_Table` numerator `SUM('BBT'[QTY])` | calculated table | `qtyByItemBranchDay()` — same view | **can build now** |
| 3 | `_rollingRate` 28-day `EXP(−0.08·age)` | `Incidence Rate % Final` | `rollingRate()` | **can build now** |
| 4 | `_weekdayRate` `0.7·d−7 + 0.3·d−14` | same | `weekdayRate()` | **can build now** |
| 5 | `_sellFreq`, `_weekdayWeight` 0.50/0.25 | same | `adaptiveBlend()` | **can build now** |
| 6 | `_last7Rate` + 20% override | same | `shortRateOverride()` | **can build now** |
| 7 | `HEADER` group → `TotalSales`, `TotalDiscounts`, `TotalOrders` | M over `ORDERSVIEW` | `headerByBranchDay()` | **blocked — grant** |
| 8 | `NetSales = TotalSales − (TotalDiscounts + ProductDelivery)` | calculated column | same | **blocked — grant** |
| 9 | `Daily_AOV = NetSales ÷ TotalOrders` | `AOV_Table` | `dailyAov()` | **blocked — grant** |
| 10 | `AOV` = mean of 3 recent same-weekday | `Forecast_Product_Table[AOV]` | `aovFrom()` — **already exists** in `insights/localForecast.js:86`, verified exact to 4 dp against Power BI | **done** |
| 11 | `Totalsale` COALESCE chain | `'FORECAST (2)'` | `totalSale()` | past: **blocked — grant**; future: **needs §4** |
| 12 | `Forecast_Orders = Totalsale ÷ AOV` | calculated column | `ordersFrom()` — **already exists** `localForecast.js:101` | **done** |
| 13 | `ROUND(rate × orders, 0)` | `Forecast_Qty_7` | `forecastQty()` — **already exists** `localForecast.js:109` | **done** |
| 14 | `forecast × QTY BU`, stop-at-PA | `Component_Forecast_Qty` | `level1LinesFor()` + aggregation — **already exists** | **done** |

Items 10, 12, 13 already exist in `server/insights/localForecast.js`, whose
header records that it reproduced Power BI's own figures **3,348 of 3,348 rows
exactly** for BBT on 10 March 2027. The port is therefore mostly assembly of
parts that exist, plus items 1–6 which are new but unblocked, plus 7–9 which
need the grant.

**`snowflakeForecast.js` — the moving average — will be removed once this
lands.** It is not your methodology and should not survive the port.

---

## 6. Exact date range, granularity and filters for the port

| Parameter | Value |
|---|---|
| Backtest periods | August, September, October 2026 (all closed in MC) |
| History run-up | 28 days before each target date, plus 14 for the weekday memory → **start reading 42 days before the first target date** |
| Granularity | item (`CleanNewItemID`) × branch (`CleanLocationID`) × brand (`CHAINID`) × day |
| Order filter | `ORDER_STATUS IN (4, 5)` (products view); `STATUS <> 7` (`ORDERSVIEW`) |
| Date field | `BUSINESS_DATE`, Kuwait business date; never read today |
| Branch mapping | `TRIM(SPLIT_PART(BRANCHES.NAME,'-',1))`, then `BRANCH_ALIASES` (`YRD→VIB`, `SBH→SBS`, `MOD→DFC`, ERMG renames) |
| PLU identity | digits of `PRODUCT_SKU` (`canonPlu`) — matches `'RECIPE TABLE'[Product PLU]` |
| Catering | excluded from the forecast side, as consumption already is |
| Comparison | whole calendar months only, per brand |

---

## 7. Step-by-step: applying the seven SemanticModel corrections

Restated from `pm-forecast-implementation.md` §2. **The edits are already in
your local files.** These steps verify and apply them. Nothing is published.

### Before you start

The seven `.pbip` files are in `c:\Projects\DemandForecast`:
`BBT`, `CHILLI PEPPER`, `ERMG`, `PATTIE PATTIE`, `SHAWARMA SHAKIR`, `SLC-BUR`,
`YELO` — each `… PRODUCT FORECAST.pbip`. The `.SemanticModel` folders are in
`.gitignore`, so these changes are **not** tracked by git.

### For each of the seven models

1. **Open** the `.pbip` in Power BI Desktop.

2. **Verify change A — `ITEM TABLE` de-duplication.**
   Home → **Transform data** → select the **`ITEM TABLE`** query → **Advanced Editor**.
   The last step must read:

   ```m
       #"Deduplicated by ID" = Table.Group(
           VW_PRODUCTS_MODIFIER_OPTIONS_View, {"ID"},
           {
               {"SKU",          each List.Max([SKU]),          type nullable text},
               {"NAME",         each List.Max([NAME]),         type nullable text},
               {"PRICE",        each List.Max([PRICE]),        type nullable number},
               {"SOURCE_TABLE", each List.Max([SOURCE_TABLE]), type nullable text},
               {"SCHEMA_NAME",  each List.Max([SCHEMA_NAME]),  type nullable text},
               {"CREATED_AT",   each List.Max([CREATED_AT]),   type nullable datetime}
           })
   in
       #"Deduplicated by ID"
   ```

   Then **Close & Apply**.

3. **Verify change B — `CleanNewItemID` fallback.**
   Model view → the fact table (`BBT`, `CHP`, `MM`, `PAT`, `Shakir`, `SLC`,
   `YELO`) → the **`CleanNewItemID`** column. Its first line must read:

   ```dax
   VAR ItemText = COALESCE('BBT'[NewItemID], 'BBT'[ItemID])
   ```

   with the table name matching that model.

4. **Refresh in this order** (or just do a full refresh, which handles it):
   `ITEM TABLE` → fact table → `Incidence_Denominator` → `Incidence_Table` →
   `Forecast_Spine` → `Forecast_Product_Table`.

5. **Verify the exclusion is gone.** Home → New visual → Table, or DAX Studio:

   ```dax
   EVALUATE ROW(
     "all",  CALCULATE(SUM('BBT'[Qty]),
               'BBT'[VOUCHERDATE] >= DATE(2026,10,1), 'BBT'[VOUCHERDATE] <= DATE(2026,10,31)),
     "blank_clean", CALCULATE(SUM('BBT'[Qty]),
               'BBT'[VOUCHERDATE] >= DATE(2026,10,1), 'BBT'[VOUCHERDATE] <= DATE(2026,10,31),
               ISBLANK('BBT'[CleanNewItemID])),
     "distinct_clean", CALCULATE(DISTINCTCOUNT('BBT'[CleanNewItemID]),
               'BBT'[VOUCHERDATE] >= DATE(2026,10,1), 'BBT'[VOUCHERDATE] <= DATE(2026,10,31))
   )
   ```

   | | before | after must be |
   |---|---:|---|
   | `all` | 1,221,967 | unchanged |
   | `blank_clean` | 393,975 | **0, or near it** |
   | `distinct_clean` | 446 | **rises toward 604** |

6. **Verify the forecast picked the PLUs up.**

   ```dax
   EVALUATE
   SUMMARIZECOLUMNS(
     Forecast_Product_Table[Clean_ItemID],
     TREATAS(CALENDAR(DATE(2026,10,1), DATE(2026,10,31)), DateTable[Date]),
     "fcst", [Total_Forecast_Qty], "act", [Total_Actual_Qty])
   ```

   PLU **`8300110`** ("Toasts Duo Combo", 27,937 units sold) must now appear
   with a non-zero forecast. It is absent today. `8300073`, `40003162`,
   `2202145`, `3005021`, `3002002` should likewise appear.

7. **Verify the article quantities.** On the Variance Analysis page, BBT
   `106400665 Marinated BBT Chicken tender (PA)` and
   `106400057 BBT Sesame Bun Loaf (PA)` should rise substantially — both hang
   off the recovered PLUs.

8. **Only if 5–7 pass**, publish. If any check fails, stop and send me the
   numbers; do not publish.

Affected brands, so you know where to expect movement: **BBT (32.2% of sales
recovered)** and **SS (2.0%)**. YP, MM, TBL, CHP, PAT, SLC and BUR lose nothing
to this defect and should not change.

---

## 8. What I need from you, in priority order

| # | Item | Why | Blocks |
|---|---|---|---|
| 1 | **The Snowflake `GRANT`s in §3**, plus the read role's name | `NetSales`, `TotalOrders`, `Daily_AOV` | the entire methodology port |
| 2 | **Apply and verify the Power BI changes** (§7) | repairs the dashboards; BBT is wrong by 393,975 units a month | Power BI reports |
| 3 | **The forecasting horizon** — daily rolling, or month-ahead for ordering? | decides whether your target is measured at 89.0% or 79.7% | which result counts |
| 4 | The two workbooks as CSV (§4) | future-date forecasting only | live forward forecast, not backtests |

Item 4 is **not** needed to deliver a verified accuracy number. With item 1
alone I can port the methodology faithfully and backtest it on August,
September and October.

## 9. Not asked for, deliberately

- Historical order counts — I can derive them, verified to 0.00%.
- Sales plan for past months — the model does not use it there.
- Any MC DBA action — the yield question is settled (`REZ_GWVERLUST` applies
  below the PA boundary; see `pm-forecast-implementation.md` §5).
- Any new Snowflake schema access beyond `ORDERSVIEW` and the delivery table.
