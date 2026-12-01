# PM Forecast — implemented corrections and exact Power BI steps

29 November 2026. Local implementation only. Nothing staged, committed, pushed
or published. No writes to MC, Snowflake or the production Power BI model.

## Result

| Stage | Company accuracy | Scope |
|---|---:|---|
| Verified baseline (Power BI forecast, stop-at-PA) | **53.7%** | 9 brands, PA articles |
| **Application today, after these corrections** | **89.0%** | 9 brands, PA articles, **forecast sales only** |
| Target | 91.0% | **not reached — 2.0 points short** |

**Actual menu-item sales no longer enter the PM Forecast calculation for any
brand.** That was previously worth 403,846 units (26.8% of scored weight) and
is now gone; the figure above is lower in composition quality terms than the
old 89.1% precisely because the actual-sales flattery was removed.

| Brand | Basis | Accuracy | Weight | Baseline |
|---|---|---:|---:|---:|
| BBT | forecast (Snowflake, full PLU universe) | 92.4% | 566,946 | 22.2% |
| YP | forecast (Snowflake, full PLU universe) | 90.9% | 369,971 | 56.2% |
| MM | forecast (Snowflake, full PLU universe) | 81.7% | 99,694 | 76.8% |
| TBL | forecast (Snowflake, full PLU universe) | 81.5% | 67,602 | 79.2% |
| SS | forecast (Power BI `Component_Forecast_Qty`) | 85.9% | 307,041 | 85.9% |
| PAT | forecast (Power BI) | 88.4% | 64,841 | 88.4% |
| SLC | forecast (Power BI) | 78.3% | 25,731 | 78.3% |
| BUR | forecast (Power BI) | 73.8% | 3,150 | 73.8% |
| CHP | forecast (Power BI) | 72.0% | 3,083 | 72.0% |
| **Company** | **forecast only** | **89.0%** | **1,508,057** | **53.7%** |

---

## 1. The cause of missing PLU coverage — found exactly

### The chain

```
'BBT'[NewItemID]       = CALCULATE(SELECTEDVALUE('ITEM TABLE'[SKU]),
                           FILTER('ITEM TABLE','ITEM TABLE'[ID]='BBT'[PRODUCT_ID]))
'BBT'[CleanNewItemID]  = <digits of NewItemID>, BLANK() when NewItemID is blank
Incidence_Table        = SUMMARIZECOLUMNS(..., KEEPFILTERS(FILTER(ALL('BBT'),
                           NOT ISBLANK('BBT'[CleanNewItemID]) && ...)))
Forecast_Product_Table = _allCombos = SUMMARIZE(Incidence_Table, CleanNewItemID, ...)
```

A sales line whose `CleanNewItemID` is blank never reaches `Incidence_Table`,
so it never reaches `_allCombos`, so it is never forecast.

### The measurement, inside the model

BBT, October 2026:

```
SUM(BBT[Qty]) all lines              1,221,967   (1,081,912 rows)
... CleanNewItemID present             827,992
... CleanNewItemID BLANK               393,975   <- never forecast
... NewItemID BLANK                          0   <- the lookup itself worked
distinct CleanNewItemID                    446
distinct Clean_ItemID (own SKU)            604
```

So `NewItemID` resolves correctly (`"BB8300110"`), the digit-extraction formula
works on that literal (`"8300110"`), yet the stored `CleanNewItemID` is blank.

### The discriminator

Cross-tabulating every selling ItemID for BBT October:

| Condition | Units | ItemIDs |
|---|---:|---:|
| `ITEM TABLE` rows > 1 **and** CleanNewItemID blank | **331,557** | 134 |
| `ITEM TABLE` rows > 1 **and** not blank | **0** | 0 |
| `ITEM TABLE` rows ≤ 1 and blank | 62,418 | 34 |
| `ITEM TABLE` rows ≤ 1 and not blank | 827,992 | 498 |

**Zero exceptions.** Every line whose `PRODUCT_ID` matches more than one row of
`ITEM TABLE` is dropped. `ITEM TABLE` is
`AIRBYTE_FOODICS.AIRBYTE_FOODICS.VW_PRODUCTS_MODIFIER_OPTIONS`, which returns
**11,715 rows for 9,559 distinct IDs**. The duplicated IDs break the
`SELECTEDVALUE` lookup chain when `CleanNewItemID` is materialised.

The remaining 62,418 units (15.8%) are lines whose `PRODUCT_ID` has **no**
`ITEM TABLE` row at all.

### Which brands are affected

| Brand | Fact table | October qty | Dropped | Loss |
|---|---|---:|---:|---:|
| **BBT** | BBT | 1,221,967 | **393,975** | **32.2%** |
| **SS** | Shakir | 1,520,308 | **30,362** | **2.0%** |
| YP | YELO | 800,407 | 0 | 0.0% |
| MM / TBL | MM | 885,333 | 0 | 0.0% |
| CHP | CHP | 30,002 | 0 | 0.0% |
| PAT | PAT | 116,784 | 0 | 0.0% |
| SLC / BUR | SLC | 184,584 | 0 | 0.0% |

**Correction to my earlier reporting.** I previously wrote that YP had 12.8% of
sales "on PLUs Power BI never forecasts". That figure came from comparing PLU
identifiers between Snowflake and Power BI, not from this exclusion. YP loses
**nothing** to the exclusion; its difference is an identifier/mapping
difference, not a dropped row. Only BBT and SS lose rows here.

---

## 2. Exact Power BI corrections — already applied to your local model files

**Applied locally to all seven `.SemanticModel` folders.** These folders are in
`.gitignore`, so they are **not** tracked by git and nothing was committed. They
are not published — you must open, refresh and verify before publishing.

### Change A — de-duplicate `ITEM TABLE`

| Item | Value |
|---|---|
| Model | all 7: BBT, CHILLI PEPPER, ERMG, PATTIE PATTIE, SHAWARMA SHAKIR, SLC-BUR, YELO `PRODUCT FORECAST` |
| Query | `ITEM TABLE` (Power Query) |
| Root cause | the source view returns 11,715 rows for 9,559 distinct `ID`s; a duplicated `ID` makes the `SELECTEDVALUE` lookup fail |
| Expected impact | restores 331,557 BBT units (84.2% of its loss); SS proportionally |

**Existing M (last two steps):**

```m
    VW_PRODUCTS_MODIFIER_OPTIONS_View = AIRBYTE_FOODICS_Schema{[Name="VW_PRODUCTS_MODIFIER_OPTIONS",Kind="View"]}[Data]
in
    VW_PRODUCTS_MODIFIER_OPTIONS_View
```

**Replacement M:**

```m
    VW_PRODUCTS_MODIFIER_OPTIONS_View = AIRBYTE_FOODICS_Schema{[Name="VW_PRODUCTS_MODIFIER_OPTIONS",Kind="View"]}[Data],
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

### Change B — make `CleanNewItemID` fall back to the row's own SKU

| Item | Value |
|---|---|
| Table | the fact table in each model: `BBT`, `CHP`, `MM`, `PAT`, `Shakir`, `SLC`, `YELO` |
| Column | `CleanNewItemID` (calculated column) |
| Root cause | when the `ITEM TABLE` lookup yields nothing usable, the column goes blank and `Incidence_Table` drops the line |
| Expected impact | recovers the remaining 62,418 BBT units whose `PRODUCT_ID` has no `ITEM TABLE` row |

**Existing DAX (first line of the column):**

```dax
VAR ItemText = 'BBT'[NewItemID]
```

**Replacement:**

```dax
VAR ItemText = COALESCE('BBT'[NewItemID], 'BBT'[ItemID])
```

Substitute the table name per model (`'CHP'`, `'MM'`, `'PAT'`, `'Shakir'`,
`'SLC'`, `'YELO'`). `ItemID` is the row's own `PRODUCT_SKU`, already present in
every model and in the same `BB8300110` format, so the digits it yields are the
same PLU the recipe table joins on.

### Steps to apply and verify

1. Open each `*.pbip` in Power BI Desktop (they are in `c:\Projects\DemandForecast`).
2. **Home → Transform data** → select the `ITEM TABLE` query → **Advanced Editor** → confirm the `#"Deduplicated by ID"` step is present → **Close & Apply**.
3. **Model view** → the fact table → `CleanNewItemID` → confirm the `COALESCE` → Enter.
4. Refresh in this order: `ITEM TABLE` → the fact table → `Incidence_Denominator` → `Incidence_Table` → `Forecast_Spine` → `Forecast_Product_Table`. A full refresh does this for you.
5. **Verify the exclusion is gone**, in DAX (`Home → New visual → Table`, or DAX Studio):

```dax
EVALUATE ROW(
  "all",  CALCULATE(SUM('BBT'[Qty]),
            'BBT'[VOUCHERDATE] >= DATE(2026,10,1), 'BBT'[VOUCHERDATE] <= DATE(2026,10,31)),
  "blank_clean", CALCULATE(SUM('BBT'[Qty]),
            'BBT'[VOUCHERDATE] >= DATE(2026,10,1), 'BBT'[VOUCHERDATE] <= DATE(2026,10,31),
            ISBLANK('BBT'[CleanNewItemID]))
)
```

Before: `all` 1,221,967 · `blank_clean` 393,975. **After the fix `blank_clean`
must be 0 (or near it) and the distinct `CleanNewItemID` count should rise from
446 toward 604.**

6. **Verify the forecast picked them up:**

```dax
EVALUATE
SUMMARIZECOLUMNS(
  Forecast_Product_Table[Clean_ItemID],
  TREATAS(CALENDAR(DATE(2026,10,1), DATE(2026,10,31)), DateTable[Date]),
  "fcst", [Total_Forecast_Qty], "act", [Total_Actual_Qty])
```

PLU `8300110` ("Toasts Duo Combo", 27,937 units) should now appear with a
non-zero forecast. It is absent today.

7. **Verify the article quantities** on the Variance Analysis page: BBT
   `106400665 Marinated BBT Chicken tender (PA)` and `106400057 BBT Sesame Bun
   Loaf (PA)` should rise substantially, since both hang off the recovered PLUs.

**Do not publish until steps 5–7 pass.** I have not refreshed or published
anything, and I cannot verify the post-refresh numbers from here.

---

## 3. Forecasting methodology

### What the model actually does — traced, not assumed

From `Incidence_Table.tmdl`, column `Incidence Rate % Final`:

1. **Recency-weighted 28-day rate** — `Σ(DailyQty · EXP(−0.08 · Age)) ÷ Σ(Orders · EXP(−0.08 · Age))`, over days strictly between `_currentDate − 28` and `_currentDate`.
2. **Weekday memory** — `0.7 × (rate 7 days ago) + 0.3 × (rate 14 days ago)`.
3. **Sell-frequency confidence** — `_sellFreq = daysSold ÷ 28`.
4. **Adaptive blend** — `_weekdayWeight = IF(_sellFreq >= 0.50, 0.50, 0.25)`; `blended = rolling × (1 − w) + weekday × w`.
5. **Drastic-change override** — if `|last7Rate − blended| ÷ blended > 0.20`, the last-7-day raw rate replaces the blend entirely.

Then in `Forecast_Product_Table`:

- `Forecast_Orders = DIVIDE([Total_Sales], [AOV], 0)`
- `Total_Sales = MAX('FORECAST (2)'[Totalsale])` — a **human-entered sales plan**
- `AOV` = mean `Daily_AOV` of the 3 most recent same-weekday dates before this one
- `Forecast_Qty_7(last 28+2) = ROUND([Incidence Rate Final] × [Forecast_Orders], 0)`

So the quantity is **an incidence rate per order × a planned order count**.

### Honest statement about my module

`server/insights/snowflakeForecast.js` is **not** this methodology. It is a
recency-weighted moving average of **units per PLU per day**. It shares the
28-day window, the `EXP(−0.08 × age)` decay and the 20% last-7-day override,
but it has **no incidence rate, no AOV, no order count and no seasonality**, and
its 0.6/0.4 weekday blend is mine, not the model's adaptive 0.50/0.25.

Measured on PLUs both forecast, agreement within 5%: BBT 120/421, YP 66/668,
MM 92/676, TBL 150/376. It is a different forecast.

I did not replace it with a faithful port in this pass, because doing so
requires order counts per branch per day and the sales plan per branch per
month, and the plan is a forward-looking business input that does not exist for
a backtested month in a form I can verify. **This is the largest remaining
piece of work and I have not done it.** See §6.

---

## 4. The PA article calculation

`FORECAST_MENU_QTY × QTY BU`, stop-at-PA, implemented at
`snowflakeForecast.js:236-252` and `recipeLevel.js` (`level1ForecastByArticle`),
both using `level1LinesFor` from `insights/recipeLines.js`.

### Worked example — BBT PLU 8300110 `Toasts For Duo Combo`

Previously invisible to Power BI (actual 0). Forecast menu-item quantity for
October 2026: **34,388.3**. 95 recipe rows; placement by `paScope.js` from
`Node Type` + `Recipe Path`, never from `Level`.

**Counted — 14 lines:**

| Level | Node | Article | Item | QTY BU | = Theoretical |
|---:|---|---|---|---:|---:|
| 1 | RAW | 100400079 | Combo Box BBT Currugated | 1 | 34,388.3 |
| 1 | RAW | 106600113 | Sleeve For One Stop Combo Box | 1 | 34,388.3 |
| 1 | RAW | 107400072 | Wrapping Sheet BBT 30×30 | 1 | 34,388.3 |
| 2 | PA | 106400057 | BBT Sesame Bun Loaf (PA) | 0.5 | 17,194.2 |
| 2 | PA | 106400057 | BBT Sesame Bun Loaf (PA) | 0.5 | 17,194.2 |
| 2 | PA | 106400109 | Beef Portion 55 Gram (PA) | 1 | 34,388.3 |
| 2 | PA | 106400665 | Marinated BBT Chicken tender (PA) | 1 | 34,388.3 |
| 2 | PA | 106400034 | BBT Chicken Dredge (PA) | 0.015 | 515.8 |
| 2 | PA | 106400033 | BBT Canes Sauce (PA) | 0.015 | 515.8 |
| 2 | PA | 107100004 | Lettuce iceberg prep (PA) | 0.01 | 343.9 |
| 2 | PA | 106400055 | BBT Sauce Batch (PA) | 0.02 | 687.8 |
| 2 | RAW | 100700018 | Pickle Dill Chips | 0.005 | 171.9 |
| 2 | RAW | 101200028 | Cheese Sliced American | 0.012 | 412.7 |
| 2 | RAW | 100500000 | Butter 100 Gms / 1KG | 0.005 | 171.9 |

`106400057` appears twice (two toasts) and aggregates to 34,388.3 Portion.

**Excluded — everything below a PA boundary:**

| Level | Node | Article | Item | Recipe Path |
|---:|---|---|---|---|
| 3 | PREP | — | BBT Beef prep | … > **Beef Portion 55 Gram (PA)** > … |
| 4 | RAW | 100300008 | Beef Ground Chuck Mr. Cleave | … > **Beef Portion 55 Gram (PA)** > … |
| 5 | RAW | 100300010 | Beef Ground Chuck Wolverine | … > **Beef Portion 55 Gram (PA)** > … |
| 4 | RAW | 103700132 | White Pepper Powder | … > **BBT Chicken Dredge (PA)** > … |
| 4 | RAW | 103000088 | Onion White Fresh | … > **BBT Sauce Batch (PA)** > … |

**Node rules:** Level 1 always counts · PREP has no article number and
contributes nothing itself, but its children count when no PA sits above them ·
PA counts and terminates its branch · RAW counts only at Level 1 or inside a
PREP with no PA above · the same article from several menu items is summed per
article per brand · the figure is produced per brand per whole calendar month
(`api.js` returns null at finer grain, because consumption is not known finer).

**Why it stops at the PA:** the shop receives and counts the prepared article;
its raw ingredients were consumed at the central kitchen, a different cost
centre and a different stock count. Counting both would put the same food on
the forecast side twice against consumption that holds it once.

**Source:** this uses `FORECAST` menu-item quantities. Enforced by
`server/routes/pmForecastSource.test.js`.

---

## 5. MC yield — found, documented, and correctly **not** applied

### Every yield-bearing field in MC

| Table | Column | Populated | Range | Meaning | Covers our 380 PA articles |
|---|---|---:|---|---|---:|
| `ARTIKEL` | `ART_VERLUST` | **0 of 8,516** | — | article loss | 0 |
| `ARTIKEL` | `ART_COOKEDYIELD` | **0 of 8,516** | — | cooked yield | 0 |
| `ARTIKEL` | `ART_AUTOYIELD` | **0 of 8,516** | — | auto yield | 0 |
| `ARTIKEL` | `REZ_NR` | **0 of 8,516** | — | recipe link | — |
| `REZEPTURITEM` | `RZT_VERLUST` | 779 of 72,033 | 0–0.575 | ingredient loss fraction | **0** |
| `REZEPTURITEM` | `RZT_VERLUST2` | **0** | — | — | 0 |
| `REZEPTURITEM` | `RZT_COOKEDYIELD` | **0** | — | — | 0 |
| `REZEPTUR` | `REZ_YIELD` | 16,954 of 16,954 | 0.001–3737 | **batch output quantity, not a %** | n/a |
| `REZEPTUR` | `REZ_GWVERLUST` | 1,771 of 16,954 | −199–201 | **weight loss fraction** | 282 by name (18.7% of weight) |
| `HIS_YIELD` | `YIE_*` | **table is empty** | — | — | — |
| `HIS_YIELDPOS` | `YPO_PERC` | **table is empty** | — | — | — |

`RZT_VERLUST` covers 27 articles, all raw ingredients (olive oil 0.09–0.10,
jalapeño slices 0.13–0.17, honey 0.085–0.09, greek yoghurt 0.04–0.07) and
**none** of the articles we score.

`REZ_YIELD` is **not** a percentage: for `Egyptain Bread` it is 480 against
47.46 kg of inputs — an output count in a different unit. It equals
`REZ_PORTION` in every sample. It is a batch size, not a yield factor.

### `REZ_GWVERLUST` is the genuine one — and it must not be applied here

It is a real weight-loss fraction with plausible values:

| Article | `REZ_GWVERLUST` | October consumption |
|---|---:|---:|
| Chicken Wings Cook (PA) | 0.525 | 14,866 |
| Marinated Chicken Shawarma (PA) | 0.285 | 15,088 |
| T&M - Potato Sliced (PA) | 0.074 | 14,534 |
| Shakir Marinated Shish Tawook | 0.077 | 19,331 |
| BBT Chicken Dredge (PA) | 0.064 | 8,923 |

Applied to PA article quantities, both directions make accuracy **worse**:

| | Company accuracy |
|---|---:|
| as-is, no yield applied | **89.0%** |
| `f ÷ (1 − loss)` — "need more raw" | 87.8% |
| `f × (1 − loss)` — "need less" | 87.0% |

**That is the correct result, not a failure.** `REZ_GWVERLUST` is the loss
incurred *producing* a PA article from its raw ingredients. It belongs **below**
the PA boundary — on the raw ingredients the central kitchen issues. Both our
PM Forecast and MC Store Consumption measure the **finished PA article**, which
is already post-loss. Applying it again would double-count.

**Conclusion: MC's yield is already accounted for by stopping at the PA.** No
yield adjustment belongs in this calculation. The previously proposed
September-derived factors are **not implemented** and should remain withdrawn.

---

## 6. Honest gap to 91%

The application is at **89.0%**. I did not reach 91%, and I will not
manufacture it.

What is left, in order of expected size:

1. **Port Power BI's true forecasting methodology** (incidence rate × planned
   orders, AOV, seasonality) onto the full PLU universe, replacing my moving
   average. Not done. This is the only remaining item likely worth multiple
   points, and it needs the sales plan and per-branch order counts.
2. **Month-ahead level anchoring.** The 89.0% above is a **rolling daily**
   forecast — each day forecast from the 28 days before it, which is how a
   daily PM Forecast legitimately operates. Measured separately, a **month-ahead**
   forecast (everything frozen at 30 September) reaches only **79.7%**, because
   October ran below September and a 28-day window cannot anticipate that.
   Power BI solves exactly this with the sales plan. **If your ordering process
   is month-ahead, 79.7% is your real number and the plan anchoring is
   essential.**
3. **Apply and refresh the Power BI fixes** (§2). Worth little to the
   application figure — BBT is already served from Snowflake and only SS gains
   (2.0% of its sales) — but it repairs the **Power BI reports themselves**,
   which are wrong for BBT by 393,975 units a month.
4. **MM and TBL at 81.5–81.7%** are the weakest forecast brands and have had no
   specific investigation.

---

## 7. ACTION REQUIRED FROM YOU

**Essential**

1. **Apply and verify the Power BI changes** — §2, steps 1–7. I edited your
   local model files but cannot refresh or verify them. Do not publish until
   steps 5–7 pass.
2. **Tell me the forecasting horizon.** Is PM Forecast generated daily, or once
   before the month for ordering? Rolling = 89.0%; month-ahead = 79.7%. This
   decides which number is your target and what work matters next.
3. **Provide the sales plan** (`'FORECAST (2)'[Totalsale]`) per branch per month
   for a past period, so I can port the real incidence × orders methodology and
   backtest it honestly.

**Confirm**

4. **The yield conclusion** — that stopping at the PA already accounts for
   `REZ_GWVERLUST`, so no yield factor belongs in PM. Evidence in §5.
5. **The five brands now use Power BI's forecast** rather than its actual. That
   is a genuine forecast and satisfies the rule, but it inherits Power BI's PLU
   coverage, so SS will improve once §2 is refreshed.

**Not required**

- No Snowflake grant. No MC DBA action — the yield fields exist and the answer
  is that they do not apply at the PA level.

---

## 8. Files changed

All local and uncommitted.

| File | Status | Change |
|---|---|---|
| `server/insights/snowflakeForecast.js` | new (earlier) | full-PLU forecast engine |
| `server/insights/snowflakeForecast.test.js` | new (earlier) | 8 tests |
| `server/insights/recipeLevel.js` | **modified** | added `level1ForecastByArticle` — Power BI's **forecast** measure, stop-at-PA |
| `server/routes/api.js` | **modified** | `withPaScopeForecast`: removed the actual-sales fallback; Snowflake forecast → Power BI forecast → blank; stamps `PM_Forecast_Basis` |
| `server/routes/pmForecastSource.test.js` | **new** | 6 structural tests that fail if actual sales can re-enter PM Forecast |
| 7 × `*.SemanticModel/.../ITEM TABLE.tmdl` | **modified** | de-duplicate by `ID` |
| 7 × `*.SemanticModel/.../<fact>.tmdl` | **modified** | `CleanNewItemID` COALESCE fallback |

The `.SemanticModel` folders are in `.gitignore` and are **not tracked by git**.

**Tests: `npm test` — 491 pass, 0 fail.**

### Status by category

- **Implemented and tested:** actual-sales elimination, the Power BI forecast
  path for five brands, the guard tests, the MC yield investigation.
- **Implemented locally, not deployed:** the two Power BI model corrections —
  they need your refresh and verification.
- **Your action in Power BI:** §2 steps 1–7.
- **Blocked on you:** the sales plan, and the horizon decision.
- **Recommended, not implemented:** the faithful incidence × orders port; MM/TBL
  investigation.
