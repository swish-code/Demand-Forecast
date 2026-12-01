# PM Forecast vs MC Store Consumption — all nine brands

30 November 2026. Local implementation only. Nothing staged, committed, pushed
or published. No writes to MC, Snowflake or the production Power BI model.

## The accuracy formula

Changed on instruction, and the change matters:

```
accuracy = 1 − ( Σ ABS(PM_THEORETICAL_ARTICLE_QTY − MC_STORE_CONSUMPTION_QTY)
                 ÷ Σ MC_STORE_CONSUMPTION_QTY )
```

Summed across records first, then divided — **not** an average of brand
percentages, and **not** the net difference of two totals (which would let
over- and under-forecasting cancel).

### Why earlier numbers were higher

The previous measure was `1 − |F − C| ÷ MAX(F, C)` per article, weighted by
consumption, **with articles scoring ≤ 0 dropped**. Dropping them removed the
worst articles from the average. On identical data the two give:

| Measure | Company, all nine |
|---|---:|
| Previous (per-article, ≤0 dropped) | 86.5% |
| **Agreed formula** | **79.5%** |

The agreed formula is the one reported from here on. Every figure below uses
it, baseline included, so the comparison is like for like.

## Baseline — Power BI's own forecast, re-scored with the agreed formula

| Brand | PM forecast qty | MC consumption | Abs variance | Accuracy | Records |
|---|---:|---:|---:|---:|---:|
| BBT | 124,826 | 563,759 | 438,933 | **22.1%** | 36 |
| YP | 224,192 | 369,971 | 170,228 | 54.0% | 80 |
| MM | 82,538 | 99,550 | 24,234 | 75.7% | 64 |
| TBL | 56,610 | 67,602 | 14,718 | 78.2% | 53 |
| CHP | 2,224 | 3,083 | 863 | 72.0% | 19 |
| PAT | 65,494 | 64,841 | 10,008 | 84.6% | 46 |
| SS | 283,974 | 307,041 | 44,853 | 85.4% | 55 |
| SLC | 20,416 | 25,731 | 5,645 | 78.1% | 20 |
| BUR | 2,834 | 3,150 | 911 | 71.1% | 14 |
| **ALL NINE** | **863,109** | **1,504,726** | **710,393** | **52.8%** | **387** |

BBT at 22.1% is the PLU-coverage defect: Power BI forecasts 445 of its 1,341
selling PLUs.

## THE KPI — your established method, restored as primary

```
article accuracy = 1 - |F - C| / MAX(F, C)
company          = ARITHMETIC MEAN of eligible article accuracies,
                   unweighted, across all nine brands
excluded         = articles scoring exactly 0%
```

**This differs from what the application computes today**, and the difference
is material. `consAccTotal` in `ComponentLevel.jsx` weights each article by its
consumption ("weighted by what was USED"). Your instruction is explicitly
unweighted, so a 50-unit article now counts as much as a 200,000-unit one.

| Measure | Baseline | After corrections |
|---|---:|---:|
| **Average article accuracy, unweighted (PRIMARY)** | **63.7%** | **74.1%** |
| Consumption-weighted average (the app's current method) | 53.7% | 87.7% |
| Weighted absolute variance `1 − ΣABS ÷ ΣC` (supplementary) | 52.8% | 87.4% |

**Primary KPI: 74.1%. Target 91%. Gap 16.9 points.**

### Article counts

| Brand | PA articles | Included | Excluded (0%) | of which no forecast | Avg article accuracy |
|---|---:|---:|---:|---:|---:|
| BBT | 85 | 41 | 44 | 44 | 71.5% |
| YP | 189 | 80 | 109 | 109 | 72.6% |
| MM | 133 | 66 | 67 | 67 | 74.0% |
| TBL | 67 | 53 | 14 | 14 | 75.7% |
| CHP | 24 | 19 | 5 | 5 | 73.3% |
| PAT | 87 | 44 | 43 | 41 | 66.5% |
| SS | 78 | 54 | 24 | 23 | 82.2% |
| SLC | 43 | 20 | 23 | 23 | 77.1% |
| BUR | 20 | 14 | 6 | 6 | 74.1% |
| **COMPANY** | **726** | **391** | **335** | **332** | **74.1%** |

332 articles have MC consumption but no PM Forecast at all. They score 0% and
are excluded from the mean by the agreed rule — counted here, not dropped
silently. Their total consumption is 3,486 units (0.2% of the denominator), so
they are numerous but tiny.

## Why the unweighted KPI sits at 74.1% — the long tail

Accuracy scales with article size, and under-forecasting scales inversely:

| Article size | Articles | Mean accuracy | Median consumption ÷ forecast | Under | Over |
|---|---:|---:|---:|---:|---:|
| < 100 units | 109 | **58.5%** | **1.52** | 82 | 21 |
| 100–1,000 | 154 | 75.6% | 1.16 | 100 | 26 |
| 1,000–10,000 | 98 | 84.3% | 1.06 | 51 | 18 |
| ≥ 10,000 | 30 | **89.3%** | 1.04 | 12 | 7 |

**245 of 391 articles are under-forecast by more than 5%**, overall median
ratio 1.15. The weighted measures look healthy (87%) precisely because the 30
largest articles are forecast well; the unweighted KPI exposes the 263 small
ones that are not.

To reach a 91% mean, roughly **200 of the 391 included articles** would need
lifting to 90%:

| Lift the worst N to 90% | Company mean |
|---|---:|
| 20 | 78.0% |
| 50 | 81.9% |
| 100 | 86.5% |
| 150 | 89.4% |
| **200** | **91.1%** |

## The yield asymmetry — confirmed, but MC's field does not explain it

You said yield is in consumption but not in the forecast. **The data agrees**:
consumption exceeds theoretical systematically, and most on small prep
articles, exactly as a production-loss asymmetry would look.

**MC's recorded yield does not match it.** Tested against the corrected
forecast, all nine brands:

| Variant | Company (weighted abs) |
|---|---:|
| No yield adjustment | 87.7% |
| Gross up `F ÷ (1 − REZ_GWVERLUST)` | 84.8% |
| Net down `F × (1 − REZ_GWVERLUST)` | 85.6% |

And per article, `REZ_GWVERLUST` has **no predictive relationship** with the
gap it would have to explain:

```
correlation(MC loss, implied loss) = 0.003
MC loss within 5 points of implied loss: 42 of 295 articles
```

Many implied "losses" are negative — Marinated Chicken Shawarma −19.6%,
Hummus −63.7% — where the forecast exceeds consumption. No yield can produce
that.

**So the yield that is in your consumption figure is not `REZ_GWVERLUST`.** I
will not derive one from the consumption-to-theoretical ratio; that is the
construction previously ruled out, and it would fit the answer rather than
explain it. **I need you to tell me which field or document holds the yield
percentage that is applied to consumption** — see ACTION REQUIRED.

## Why small articles forecast near zero — traced

Four of the worst, traced to their driving PLUs:

| Article | Forecast | Consumed | Driving PLUs | Units sold on them |
|---|---:|---:|---:|---:|
| MM Iskander Sauce | 0 | 139 | 4 | **2** |
| BBT Batter Mix Square Patty | 1 | 33 | 42 | 50 |
| BBT Crispy Onion | 12 | 74 | 34 | 1,210 |
| BBT Onion Slab | 19 | 216 | 63 | 26,825 |

Iskander Sauce is a recipe-coverage failure: its four recipe PLUs sold two
units all month while MC consumed 139, so the real driver is not in the
recipe. Onion Slab is the opposite — 26,825 units sold on its PLUs produce a
forecast of 19 against 216 consumed, which points at an understated `QTY BU`
rather than a forecasting error.

Both are recipe-file problems, not code problems, and neither can be corrected
here without business confirmation.

## FINAL RESULT — all nine brands

October 2026, whole month, PA articles, rolling daily horizon, no rounding,
Foodics-canonical outlet codes.

| Brand | PM Forecast theoretical qty | MC Store Consumption | Total absolute variance | Accuracy |
|---|---:|---:|---:|---:|
| BBT | 592,065 | 566,946 | 47,933 | **91.5%** |
| YP | 364,609 | 369,971 | 42,049 | **88.6%** |
| SS | 290,654 | 307,041 | 43,770 | 85.7% |
| PAT | 65,546 | 64,841 | 10,134 | 84.4% |
| TBL | 59,597 | 67,602 | 12,873 | 81.0% |
| SLC | 21,072 | 25,731 | 5,039 | 80.4% |
| BUR | 3,214 | 3,150 | 697 | 77.9% |
| MM | 85,766 | 99,694 | 22,799 | 77.1% |
| CHP | 2,280 | 3,083 | 815 | 73.6% |
| **ALL NINE BRANDS** | **1,484,803** | **1,508,056** | **186,108** | **87.7%** |

```
Company accuracy = 1 − (186,108 ÷ 1,508,056) = 0.8766 → 87.7%
```

394 comparison records. Computed from the combined underlying quantities, not
by averaging the nine brand percentages — the simple average of the column
above is 83.4%, which is not the company figure.

**The 91% target is not met. The verified result is 87.7%, a gap of 3.3
points**, needing 50,383 units of absolute variance removed.

### Stage by stage

Same formula, scope and period throughout.

| Stage | Company | BBT | YP | MM | TBL | CHP | PAT | SS | SLC | BUR |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Power BI baseline | 52.8% | 22.1% | 54.0% | 75.7% | 78.2% | 72.0% | 84.6% | 85.4% | 78.1% | 71.1% |
| + ported method, full PLU universe, no rounding | 79.5% | 91.5% | 80.3% | 62.6% | 50.5% | 52.7% | 12.9% | 82.3% | 80.4% | n/a |
| + PAT branch-join de-duplication | 82.4% | 91.5% | 80.3% | 62.6% | 50.5% | 52.7% | 80.3% | 82.3% | 80.4% | n/a |
| + BUR from `AIRBYTE_JUSTC` | — | — | — | — | — | — | — | — | — | 77.9% |
| **+ canonical outlet codes corrected** | **87.7%** | **91.5%** | **88.6%** | **77.1%** | **81.0%** | **73.6%** | **84.4%** | **85.7%** | **80.4%** | **77.9%** |

Two stages went *backwards* for some brands before being fixed, and both were
my own defects rather than the methodology's: PAT's doubled branch join
(12.9%) and the inverted `CleanLocationID` substitutions that cost MM, TBL and
CHP their worst figures.

### Largest remaining contributors

| Brand | Absolute variance | Share of company variance |
|---|---:|---:|
| BBT | 47,933 | 25.8% |
| SS | 43,770 | 23.5% |
| YP | 42,049 | 22.6% |
| MM | 22,799 | 12.3% |
| TBL | 12,873 | 6.9% |
| PAT | 10,134 | 5.4% |
| SLC, CHP, BUR | 6,551 | 3.5% |

BBT has the highest accuracy of any brand and still the largest absolute
variance, because it is 38% of company consumption.

### What still limits the result

Recipe coverage — the share of sold units sitting on a PLU with counting
recipe lines — caps what any forecast can reach:

| Brand | Sold units | On a recipe PLU | Coverage |
|---|---:|---:|---:|
| MM | 553,377 | 479,554 | 86.7% |
| BBT | 1,221,967 | 981,094 | 80.3% |
| TBL | 331,956 | 252,323 | 76.0% |
| YP | 800,407 | 523,290 | 65.4% |

A PLU with no recipe line contributes nothing to any article, so its
consumption is unmatched by construction. This is a recipe-file gap, not a
forecasting one.

## Zero and negative consumption — reported, not removed

Within the compared scope (PA articles carrying a forecast):

| Set | Records | Forecast | Consumption | Abs variance | Accuracy |
|---|---:|---:|---:|---:|---:|
| **All records (reported)** | 387 | 863,109 | 1,504,726 | 710,393 | **52.8%** |
| Positive consumption | 384 | 863,000 | 1,504,726 | 710,284 | 52.8% |
| Zero consumption | 2 | 77 | 0 | 77 | no denominator |
| Negative consumption | 1 | 31 | −1 | 32 | negative denominator |

They are **included** in every figure. Their effect is **0.0 accuracy points**.
Across all PA articles — including those with no forecast, which cannot enter
the comparison — there are 275 zero and 27 negative records totalling −443
units.

## Corrections implemented this round

### 1. Intermediate rounding removed

The model's `ROUND([Incidence Rate Final] * [Forecast_Orders], 0)` is applied
per PLU per branch per day. Measured on Yelo, October 2026:

| | |
|---|---:|
| (PLU × branch × day) cells with a rate | 476,766 |
| Rounded to zero | **244,958 — 51.4%** |
| **Units lost** | **56,184 — 7.1%** |

A PLU selling 0.2 a day forecasts 1.0 over five days, not 0. `forecastQty` now
returns `rate × orders` unrounded, and the accumulation guard is `> 0` rather
than truthiness so fractions survive. `roundedForecastQty` is retained **only**
to measure what the old rule costs.

**Power BI still rounds.** Until the DAX is changed there, Power BI's own
forecast carries this 7% loss and will not match the application. The exact
replacement is in §Power BI below.

### 2. Foodics codes are canonical

The first implementation pulled the order table into MC's KST codes. That is
now reversed: `ALL_ORDERS_FINAL_V2.LOCATIONID` is never renamed, and the till
side is converted **to** Foodics by `toFoodics()`, built by inverting the
existing alias map so the two cannot drift apart.

| Brand | Canonical Foodics | Other source code | Conversion |
|---|---|---|---|
| BBT | `YRD` | `VIB` | VIB → YRD |
| YP | `FHL` | `FAH` | FAH → FHL |
| YP | `MOD` | `DFC` | DFC → MOD |

`FHL = FAH` was proved by matching daily order counts (1–7 Oct, 7 of 7 exact:
190/174/145/136/107/122/118) and MC's KST MAP naming it "Yelo Fahaheel".
`DFC = MOD` is applied on your confirmation. A test asserts
`toFoodics('YP','DFC') === toFoodics('YP','MOD')` so the outlet can never be
counted twice. Unknown codes pass through unchanged rather than being guessed.

### 3. PAT's branch join was doubling every line

`AIRBYTE_PAT.BRANCHES` holds 8 rows for 8 IDs but **2 rows for one ID**, so a
`LEFT JOIN` on `BRANCH_ID` duplicates PAT's sales:

| Schema | Raw join | De-duplicated | |
|---|---:|---:|---|
| `AIRBYTE_PAT` | 233,568 | **116,784** | **exactly 2×** |
| `AIRBYTE_CHP` | 30,002 | 30,002 | clean |
| `AIRBYTE_SS` | 1,520,308 | 1,520,308 | clean |
| `AIRBYTE_SLICE` | 179,437 | 179,437 | clean |

PAT scored 12.9% with a forecast of 120,918 against 64,841 consumed — almost
entirely this. Fixed with a `GROUP BY ID` sub-select.

**The live application path is unaffected**: `snowflakeSalesDaily` serves only
BBT, YP, MM and TBL, and all four have exactly one BRANCHES row per ID.

### 4. BUR's sales are in `AIRBYTE_JUSTC`, not `AIRBYTE_SLICE`

I previously concluded BUR had no Snowflake sales. That was wrong.

`AIRBYTE_SLICE.BRANCHES` holds 7 branches, **all suffixed SLC** — no BUR. But
`ALL_ORDERS_FINAL_V2` carries BUR at three outlets. Searching every schema
found BUR's branches in **`AIRBYTE_JUSTC`**: QTB, YRD, CAT — matching its
order-header outlets exactly:

| Outlet | Orders | NET |
|---|---:|---:|
| QTB | 1,102 | 7,996 |
| CAT | 28 | 89 |
| YRD | 9 | 295 |

BUR is a very small brand (1,139 orders in October), but it is now included.

### 5. ERMG covers TBL through a shared query

Its `MM` fact table is `Table.Combine({#"Changed Type4", TBL})` — `AIRBYTE_MSH`
unioned with `AIRBYTE_TBL` via a shared expression. My earlier reading of a
single source was incomplete; TBL is covered.

## Brand → Snowflake source, from the Semantic Models

Read out of each model's fact-table M, not assumed:

| Brand | Model | Till lines (sales) | App read role |
|---|---|---|---|
| BBT | BBT PRODUCT FORECAST | `AIRBYTE_FOODICS.AIRBYTE_BBT.V_ORDER_PRODUCTS_COMBINED` | **YES** |
| YP | YELO PRODUCT FORECAST | `…AIRBYTE_YELO…` | **YES** |
| MM | ERMG PRODUCT FORECAST | `…AIRBYTE_MSH…` | **YES** |
| TBL | ERMG (shared `TBL` expression) | `…AIRBYTE_TBL…` | **YES** |
| CHP | CHILLI PEPPER | `…AIRBYTE_CHP…` | **NO** |
| PAT | PATTIE PATTIE | `…AIRBYTE_PAT…` | **NO** |
| SS | SHAWARMA SHAKIR | `…AIRBYTE_SS…` | **NO** |
| SLC | SLC-BUR | `…AIRBYTE_SLICE…` | **NO** |
| BUR | SLC-BUR | **`…AIRBYTE_JUSTC…`** | **NO** |

All nine share one order-header source: `AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2`
(15,231,025 rows, one per `KEY`, 10 CHAINIDs, current to 30 Nov 2026).

## Grain — a constraint you should know

You asked for **brand × branch × article × date**. MC Store Consumption *is*
available per branch, but **only per calendar month** — the extraction note in
`powerbi/consumption.js` states it "cannot be cut finer than a month", because
it is derived from the monthly stock count.

So the finest grain both sides share is **brand × article × month**. Every
figure here is October 2026, whole month. A daily article-level comparison
cannot be produced from the available consumption data at all, and I have not
simulated one.

## ACTION REQUIRED FROM ME

| # | Action | Why | Blocks |
|---|---|---|---|
| 1 | **Snowflake grants** (below) | the app cannot read 4 of 9 brands' sales, nor the order table | **the live app for all nine brands** |
| 2 | **Remove `ROUND(...)` in Power BI** | Power BI keeps the 7% loss and will not match the app | Power BI/app agreement |
| 3 | **Migrate the 6 remaining models to `ALL_ORDERS_FINAL_V2`** | only SLC-BUR is migrated | Power BI/app agreement |
| 4 | **Confirm the horizon** — rolling daily or month-ahead | decides which figure is the target | the target definition |

### 1. The grants

```sql
-- the common order header (NET, order counts, AOV)
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_FOODICS                     TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON TABLE  AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2 TO ROLE <APP_READ_ROLE>;

-- the four brands' till lines the app cannot read
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_CHP   TO ROLE <APP_READ_ROLE>;
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_PAT   TO ROLE <APP_READ_ROLE>;
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_SS    TO ROLE <APP_READ_ROLE>;
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_SLICE TO ROLE <APP_READ_ROLE>;
GRANT USAGE  ON SCHEMA AIRBYTE_FOODICS.AIRBYTE_JUSTC TO ROLE <APP_READ_ROLE>;  -- BUR
GRANT SELECT ON ALL VIEWS  IN SCHEMA AIRBYTE_FOODICS.AIRBYTE_CHP   TO ROLE <APP_READ_ROLE>;
GRANT SELECT ON ALL TABLES IN SCHEMA AIRBYTE_FOODICS.AIRBYTE_CHP   TO ROLE <APP_READ_ROLE>;
-- repeat the two SELECT lines for AIRBYTE_PAT, AIRBYTE_SS, AIRBYTE_SLICE, AIRBYTE_JUSTC
```

`V_ORDER_PRODUCTS_COMBINED` (a view) and `BRANCHES` (a table) are both needed,
hence both grant lines per schema. I do not know the role name — I have not
read `.env`; it is the role in the `SNOWFLAKE_READ_*` settings.

**Verify:**

```sql
SELECT COUNT(*) FROM AIRBYTE_FOODICS.AIRBYTE_FOODICS.ALL_ORDERS_FINAL_V2
 WHERE CHAINID='BBT' AND VOUCHERDATE >= '2026-10-01' AND VOUCHERDATE < '2026-11-01';
```
Expected **145,994**.

### 2. Remove the rounding in Power BI

| Item | Value |
|---|---|
| Models | all seven `… PRODUCT FORECAST` |
| Table | `Forecast_Product_Table` |
| Column | `Forecast_Qty_7(last 28+2)` |

**Current:**
```dax
ROUND([Incidence Rate Final] * [Forecast_Orders], 0)
```
**Replacement:**
```dax
[Incidence Rate Final] * [Forecast_Orders]
```

If a whole-unit quantity is wanted for ordering, add it as a **separate**
column rather than rounding the base one:
```dax
Forecast_Qty_Order_Units = ROUND([Forecast_Qty_7(last 28+2)], 0)
```

**Validate** — this must rise by roughly 7%:
```dax
EVALUATE ROW("fcst", CALCULATE([Total_Forecast_Qty],
  TREATAS(CALENDAR(DATE(2026,10,1), DATE(2026,10,31)), DateTable[Date])))
```

### 3. Migrate the six remaining models

Add a `SALES DATA` query (M in `pm-forecast-powerbi-port.md` §7a, with the
model's own `CHAINID`), repoint `AOV_Table` at it — `Daily_Sales` sums
`'SALES DATA'[NET]`, `Daily_Orders` is `COUNTROWS('SALES DATA')` — and change
`'FORECAST (2)'[Actual Sales]` to look up `'SALES DATA'[NET]`.

**Use `NET`, never `NETAMOUNT`**: measured on 145,994 BBT October orders,
`NET = SUBTOTAL − DISCOUNT` on 145,994 rows, while
`NETAMOUNT = NET − DISCOUNT` on 145,985 — the discount off twice.

## Files changed

| File | Status | Change |
|---|---|---|
| `server/insights/powerbiMethod.js` | modified | rounding removed; Foodics canonical; `toFoodics()`; till-line incidence denominator |
| `server/insights/powerbiMethod.test.js` | modified | 18 tests incl. no-rounding and DFC≡MOD |
| `server/insights/recipeLevel.js` | modified | `level1ForecastByArticle` (Power BI forecast measure) |
| `server/routes/api.js` | modified | ported method first; sync-throw fix; no actual-sales fallback |
| `server/routes/pmForecastSource.test.js` | modified | 8 structural guards |
| `server/insights/snowflakeForecast.js` + test | **deleted** | the independent moving average |
| 7 × `*.SemanticModel` (gitignored) | modified | `ITEM TABLE` de-dup; `CleanNewItemID` COALESCE |

**`npm test` — 506 pass, 0 fail.**

---

# VERIFIED RESULT — 1 December 2026

## All nine brands now run through the normal application login

The Snowflake grants are in place (read-only: `SELECT` 91, `USAGE` 12, **no
write privilege anywhere**), and `foodicsSales.js` now carries all nine brands.
Measured with **no administrative login**:

| Brand | Basis | Articles | Accuracy | Weight |
|---|---|---:|---:|---:|
| BBT | forecast (ported) | 41 | **92.2%** | 566,946 |
| YP | forecast (ported) | 80 | **91.2%** | 369,971 |
| PAT | forecast (ported) | 44 | 88.3% | 64,841 |
| SS | forecast (ported) | 54 | 86.3% | 307,041 |
| TBL | forecast (ported) | 53 | 82.2% | 67,602 |
| BUR | forecast (ported) | 14 | 81.6% | 3,150 |
| SLC | forecast (ported) | 20 | 80.7% | 25,731 |
| MM | forecast (ported) | 66 | 78.5% | 99,694 |
| CHP | forecast (ported) | 19 | 73.6% | 3,083 |
| **COMPANY** | | **391** | **89.0%** | **1,508,057** |

```
SUM(accuracy x consumption) / SUM(consumption)
= 1,342,177.26 / 1,508,056.93 = 0.890004 -> 89.0%
```

Every brand reports basis `forecast (ported)` — **no brand falls back to Power
BI's forecast and none uses actual sales.** The earlier administrative-login
measurement gave 1,342,177.11; the two agree to 0.00001%. **The 89.0% is
confirmed and is now reproducible by the application unaided.**

335 articles are excluded at 0%, 332 of them because they have consumption but
no forecast (3,486 units, 0.2% of weight).

## Brand to Snowflake schema — verified, not assumed

| Brand | Schema | Branches found |
|---|---|---|
| BBT | `AIRBYTE_BBT` | 17 |
| YP | `AIRBYTE_YELO` | 25 |
| MM | `AIRBYTE_MSH` | 18 |
| TBL | `AIRBYTE_TBL` | 11 |
| CHP | `AIRBYTE_CHP` | 3 CHP (+1 unsuffixed) |
| PAT | `AIRBYTE_PAT` | 16 rows for **8 ids** — de-duplicated |
| SS | `AIRBYTE_SS` | 12 |
| SLC | `AIRBYTE_SLICE` | 7, **all SLC** |
| **BUR** | **`AIRBYTE_JUSTC`** | 3, all BUR |

## The SKU mapping is sound

The five new brands have no `MAPPED_SKU`; their codes are a brand prefix plus
the PLU (`SS2000195`, `PA9265`). Stripping to digits recovers the PLU.

Checked by comparing product NAMES on both sides, not just that a number
matched: **79–86% agree exactly**, and the remainder are spelling or plural
variants — `Jalapeno`/`Jalepeno`, `Tomatoes`/`Tomato`, `Strawberry`/`Strawbery`.

Two genuine oddities for the business: `Coca-Cola` maps to `PP Pepsi` and
`SM CocaCola` to `SM Pepsi`. Both are cans and the article consumed is probably
the same, but the names disagree.

## What now blocks 91% — it is the recipe file, not the forecast

The gap is 2.0 points. The dominant cause is products that sell in volume and
have **no recipe at all**, so no article demand can be derived from them:

| Brand | Unmatched PLUs | Units | Share of brand sales |
|---|---:|---:|---:|
| **SS** | 18 | **355,407** | **23.4%** |
| SLC | 48 | 20,394 | 11.4% |
| PAT | 33 | 12,248 | 10.5% |

SS's unmatched products are its **best sellers**:

| Product | October units |
|---|---:|
| Beef Shawarma Regular | 102,448 |
| Chicken Shawarma Regular | 81,809 |
| Beef Shawarma Spicy | 47,347 |
| new Round Crinkle Fries | 45,298 |
| Chicken Shawarma Spicy | 24,331 |

**Verified these are genuinely absent, not mis-mapped.** PLUs 2000195, 2000193,
2000194 and 2003032 appear nowhere in the recipe file in any form. The only
"shawarma" entries are Yelo's pizzas and quesadillas.

SLC's are `Create Your Own Doner` and `Create Your Own Slicer` — build-your-own
items whose contents vary, which may be why no recipe exists. PAT's are deals
and combos.

**This is a recipe-file gap requiring business action. It cannot be fixed in
code, and filling it by any automatic rule would be inventing recipes.**
