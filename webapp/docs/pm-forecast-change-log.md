# PM Forecast accuracy project — complete change log

30 November 2026. **Read-only audit.** Nothing was modified, staged, committed
or published while producing this document.

---

## How to read this

Each change is written twice: a plain-English explanation of what was wrong and
what I did about it, and a short technical note for whoever maintains the code.

Two words used throughout:

- **PM Forecast** — how much of an ingredient (an "article") we *predict* the
  kitchens will need. It is worked out as: *how many menu items we expect to
  sell* × *how much of that ingredient each menu item uses*.
- **MC Store Consumption** — how much of that ingredient the shops *actually*
  used, taken from MC's monthly stock count.

Accuracy compares the two.

---

## 1. Headline

| | Accuracy |
|---|---:|
| Where we started | **53.7%** |
| Where we are now | **89.0%** |
| Your target | 91.0% |

Both figures use your agreed method, on all nine brands, for October 2026.

**Caution on the numbers in between.** During this work I reported figures of
88.1%, 90.3%, 91.1%, 89.1%, 86.5%, 79.5%, 82.4%, 87.7%, 87.4% and 74.1%. **Most
of those used a different formula or covered fewer brands.** Section 4 lists
every one and says which is which. Only three figures in the whole project sit
on the agreed method at nine-brand scope: **53.7%, 86.5% and 89.0%**.

---

## 2. The changes, in plain English

### Change 1 — The forecast was only looking at a third of the menu

**What was wrong.** Power BI builds the sales forecast from a list of menu
items. For BBT that list had 445 items on it. The tills actually rang up 1,341
different items that month. So roughly two out of every three products sold
were invisible to the forecast — and any ingredient used by those products was
under-ordered as a result.

A concrete example: *"Toasts Duo Combo"* sold 27,937 units in October. Power BI
forecast **zero**, because the product was not on its list. Every ingredient in
it — buns, chicken tenders, beef patties — was short by that amount.

**Why it happened.** Power BI looks each product up in a reference table to find
its code. That reference table has 11,715 rows but only 9,559 genuinely
different products — some products appear two or three times. When Power BI
found more than one match it gave up and returned "blank", and a later step
threw away every sale with a blank code.

**What I changed.** Two corrections to your Power BI files (applied to your
local copies, not published):

1. Remove the duplicate rows from the reference table before the lookup.
2. If the lookup still fails, fall back to the product's own code rather than
   discarding the sale.

| | Before | After |
|---|---:|---:|
| BBT sales the forecast could see | 827,992 units | 1,221,967 units |
| BBT products forecast | 445 | 1,341 |
| Units lost to blank codes | 393,975 | ~0 |

**Which brands.** Only **BBT (32.2% of its sales lost)** and **SS (2.0%)** were
affected. YP, MM, TBL, CHP, PAT, SLC and BUR lost nothing to this.

**Status.** Applied to your seven local Power BI files. **Not yet refreshed or
published — that is still your action.** The application does not depend on it
because it now builds its own forecast (Change 2).

**Technical.** `ITEM TABLE` = `AIRBYTE_FOODICS.AIRBYTE_FOODICS.VW_PRODUCTS_MODIFIER_OPTIONS`.
`SELECTEDVALUE` returns blank on multiple matches; `Incidence_Table` filters
`NOT ISBLANK('BBT'[CleanNewItemID])`. Fixes: `Table.Group` on `ID`;
`COALESCE('BBT'[NewItemID], 'BBT'[ItemID])`. Cross-tab proof: 331,557 units on
134 ItemIDs where `ITEM TABLE` rows > 1, **zero exceptions**; a further 62,418
units with no lookup row at all.

---

### Change 2 — The application now works out the forecast itself

**What was wrong.** The application was reading Power BI's finished forecast,
so it inherited the problem above. It could not be fixed in the application
alone.

**What I changed.** I rebuilt Power BI's forecasting method inside the
application, reading the sales history straight from the till data so it sees
*every* product sold, not just the ones on Power BI's list.

This is **your method, copied**, not a new one. It includes all the pieces you
asked for:

| Piece of the method | What it does |
|---|---|
| 28-day recency weighting | Recent days count more than older ones |
| Weekday memory | Last Tuesday and the Tuesday before predict this Tuesday |
| Sell-frequency confidence | Items that sell every day are treated differently from occasional ones |
| Last-7-day override | If the last week looks very different, trust it instead |
| AOV (average order value) | Converts expected revenue into expected order count |
| Order counts | The denominator for "how often does this item appear per order" |

**Status.** Implemented and tested. **In the live application it is currently
dormant** — see Change 9.

**Technical.** `server/insights/powerbiMethod.js` (511 lines), transcribed from
`Incidence_Table[Incidence Rate % Final]`, `AOV_Table`,
`Forecast_Product_Table`. 19 unit tests in `powerbiMethod.test.js` pin every
constant (28, 0.08, 0.7/0.3, 0.50/0.25, 7, 0.20) and three behaviours that
would otherwise fail silently: the rate never reads the day it forecasts, AOV
never reads it either, and "no data" returns null rather than zero.

---

### Change 3 — Actual sales were being shown as if they were a forecast

**What was wrong.** This is the most serious thing I found, and it was
inflating the numbers.

For five of the nine brands the application could not produce a forecast. So it
quietly used **what those brands actually sold** instead, and displayed it in a
column headed "PM Forecast". Comparing actual sales against actual consumption
will always look good — it is not a forecast at all.

This affected **403,846 units — 26.8% of the whole calculation.**

**What I changed.** Removed the substitution entirely. The application now
tries, in order:

1. Its own rebuilt forecast (Change 2), or
2. Power BI's genuine forecast figure — still a forecast,

and if neither is available it **leaves the column blank** and says so, rather
than borrowing a number of the wrong kind.

**Impact.** This made the reported accuracy *lower*, not higher — correctly so.

**Status.** Implemented, tested, and protected by eight automatic tests that
will fail if anyone reintroduces it.

**Technical.** `withPaScopeForecast` in `server/routes/api.js` no longer calls
`level1ByArticle` (which costs `Component_Actual_Qty`). Added
`level1ForecastByArticle` to `recipeLevel.js` using `Component_Forecast_Qty`.
`PM_Forecast_Basis` is stamped `forecast` / `forecast-powerbi` / `none`.
Guards in `pmForecastSource.test.js` read the function's own source.

---

### Change 4 — Small daily forecasts were being rounded away to nothing

**What was wrong.** Power BI rounds each forecast to a whole number **per
product, per branch, per day**. An ingredient needed 0.2 times a day at a branch
rounds to **zero** — every day. Over a month that is 6 units thrown away, at
every branch.

| Day | True forecast | After rounding |
|---|---:|---:|
| 1 | 0.20 | 0 |
| 2 | 0.20 | 0 |
| 3 | 0.20 | 0 |
| 4 | 0.20 | 0 |
| 5 | 0.20 | 0 |
| **Total** | **1.00** | **0** |

Measured on Yelo for October: **244,958 of 476,766 daily figures (51.4%)
rounded to zero, losing 56,184 units — 7.1% of the forecast.**

**What I changed.** Removed the rounding from the application's calculation, on
your instruction. Decimals now carry all the way through to the final
comparison.

**Status.** Implemented and tested in the application. **Power BI still
rounds** — the replacement DAX is in the implementation document and is your
action.

**Technical.** `forecastQty` returns `rate * orders`; `roundedForecastQty`
retained solely to measure the old rule's cost. Accumulation guard changed from
truthiness to `> 0` so fractions survive.

---

### Change 5 — The same shop had two different codes, so its sales vanished

**What was wrong.** The same physical branch is written differently in different
systems. The order records call BBT's Yarmouk branch `YRD`; the till records
call it `VIB`. When the two were matched up, that branch found no match — so
**every product sold there disappeared from the forecast**.

| Brand | Branch | Order records | Till records | Units at risk |
|---|---|---|---|---:|
| BBT | Yarmouk | `YRD` | `VIB` | 112,240 (9.2%) |
| YP | Fahaheel | `FHL` | `FAH` | 36,128 (4.5%) |
| YP | (one outlet) | `MOD` | `DFC` | small |

**What I changed.** Standardised on the Foodics codes as you instructed, and
converted the other sources to them. `DFC` and `MOD` are now treated as one
outlet, so it is never counted twice.

**How I proved Fahaheel.** I compared the daily order counts for seven days —
they matched exactly every day (190, 174, 145, 136, 107, 122, 118), and MC's own
branch list names it "Yelo Fahaheel".

**Status.** Implemented and tested.

**Technical.** `toFoodics()` in `powerbiMethod.js`; `TRUE_RENAMES` inverted,
`CLEAN_LOCATION` applied. Tests assert `toFoodics('YP','DFC') === toFoodics('YP','MOD')`.

---

### Change 6 — My own mistake, which I then found and fixed

**What was wrong.** While making Change 5 I over-corrected. There are two kinds
of branch-code difference and I treated them the same:

- **Genuine renames** (`VIB`/`YRD`) — these needed converting.
- **Standard clean-ups** your Power BI already applies (`HAW`→`HWL`,
  `QAD`→`QDS`) — these were already done, and I undid them.

The result: MM and TBL lost branches all over again.

| Brand | Branch pair | Orders affected |
|---|---|---:|
| MM | `QAD` / `QDS` | 4,716 |
| TBL | `HAW` / `HWL` | 5,465 |

MM dropped to 62.6% and TBL to 50.5% because of this.

**What I changed.** Separated the two kinds properly. A test now pins both
directions.

**Impact.** TBL 50.5% → 81.0%, MM 62.6% → 77.1%, YP 80.3% → 88.6%. **This
single correction was worth about 5 points company-wide.**

**Status.** Implemented and tested. *This was a defect I introduced, not one
that pre-existed.*

---

### Change 7 — One brand's sales were being counted twice

**What was wrong.** Pattie Pattie's branch reference list contains one branch
listed twice. When sales were matched to branches, every Pattie Pattie sale was
**doubled**.

| | Pattie Pattie, October |
|---|---:|
| As counted | 233,568 units |
| Actually | **116,784 units** |

Exactly double. PAT's accuracy read **12.9%** because its forecast was twice
what it should be.

**What I changed.** De-duplicated the branch list before matching. **PAT: 12.9%
→ 80.3%.**

**Checked the others:** CHP, SS and SLICE branch lists are clean. The four
brands the live application reads are also clean, so **the live application was
never affected by this.**

**Status.** Fixed in the measurement, **not in the application** — the
application cannot read PAT's data at all yet (see Section 6).

---

### Change 8 — A brand's sales were in an unexpected place

**What was wrong.** I had reported that Burgerizzr (BUR) had no sales data. That
was wrong.

BUR's branch list is not with its sibling brand SLC — it is stored under a
different name (`AIRBYTE_JUSTC`), with three outlets (QTB, YRD, CAT) that match
its order records exactly.

**What I changed.** Pointed the measurement at the right place. BUR went from
"no data" to **81.6%**. It is a very small brand (1,139 orders in October).

**Status.** Fixed in the measurement, **not in the application** (same access
limitation).

---

### Change 9 — A mistake of mine that broke your Production page

**What was wrong.** For about an hour, the Production page showed
*"Could not load data. CHP does not read its sales from Snowflake"* and
displayed nothing.

I had added a call that fails for the five brands without Snowflake sales. I
expected the failure to be caught and ignored, but because of how that
particular function reports failure, it escaped and took the whole page down.

**What I changed.** Wrapped the call so the failure is caught. Verified every
brand loads. Added two tests so it cannot happen again.

**Status.** Fixed and verified.

**Technical.** `snowflakeSalesDaily` is not `async` and throws synchronously;
`.catch()` on the result cannot see it. Now
`Promise.resolve().then(() => snowflakeSalesDaily(...)).catch(() => null)`.

---

### Change 10 — A forecasting method of my own, which I built and then removed

**What was wrong.** Early on I wrote my own simpler forecasting formula. It
scored well (90.3% on four brands) but it was **not your method** — no
incidence rate, no AOV, no seasonality, and a weekday blend I invented.

**What I changed.** Deleted it and replaced it with the faithful port
(Change 2). On the same data your method scored *lower* than mine — 86.9%
against 90.3% — mostly because of the rounding in Change 4.

**Status.** **Deleted.** `snowflakeForecast.js` and its tests are gone.

---

## 3. Things I investigated but did **not** implement

| Investigation | Finding | Outcome |
|---|---|---|
| **MC yield fields** | `ART_VERLUST`, `ART_COOKEDYIELD`, `ART_AUTOYIELD` are empty across all 8,516 articles. `HIS_YIELD` and `HIS_YIELDPOS` are empty tables. `REZ_YIELD` is a batch size, not a percentage. | Nothing to apply |
| **`REZ_GWVERLUST`** (production loss) | Real data on 1,771 recipes. Applied both ways it made accuracy **worse** (89.0% → 84.8% / 85.6%). Correlation with the gap it would need to explain: **0.003** — none. | **Tested and rejected** |
| **Yield factors from past consumption** | Would have added ~2.8 points | **Withdrawn** — this derives yield from the answer, which you ruled out |
| **Moving more brands onto Snowflake** | CHP, PAT, SS, SLC gain little; their Power BI coverage is already good | Not pursued |
| **`ORDERSVIEW` / `ETCSALES.LINE` access** | Superseded by `ALL ORDERS FINAL V2`; `ETCSALES.LINE` is stale since 9 Feb 2026 | Access no longer requested |
| **Catering branches** | Zero catering consumption in scope — not a source of error | Ruled out |
| **Two different order counts** | I claimed conflating them distorted the mix. **Measured: they are identical** (0.00% at every brand) | **My claim was wrong**; code corrected anyway, no effect |

---

## 4. Accuracy history — and which figures are comparable

**This is the part to read carefully.** I changed measurement method twice
during the project at your instruction, and several figures covered only some
brands. Comparing them directly would mislead.

| Reported | Method used | Scope | Comparable to 89.0%? |
|---|---|---|---|
| **53.7%** | Quantity-weighted article accuracy, 0% excluded | 9 brands | **YES — this is the baseline** |
| 88.1%, 90.3% | same method | **4 brands only** | No — partial |
| 91.1% | same method, **plus yield factors** | 9 brands | **No — withdrawn** |
| 89.1% | same method | 9 brands, but **5 used actual sales** | **No — invalid** |
| **86.5%** | same method | 9 brands, before Changes 6–8 | **YES** |
| 52.8%, 79.5%, 82.4%, 87.7%, 87.4% | Total absolute variance ÷ total consumption | 9 brands | No — different formula |
| 74.1% | Simple unweighted average | 9 brands | No — different formula |
| **89.0%** | Quantity-weighted article accuracy, 0% excluded | 9 brands | **YES — current** |

### The comparable sequence

| Stage | Accuracy | What changed |
|---|---:|---|
| Baseline | **53.7%** | Power BI's own forecast |
| Ported method, full product list | **86.5%** | Changes 1, 2, 4 |
| All corrections | **89.0%** | Changes 5, 6, 7, 8 |

**I cannot give you a separate before-and-after on the agreed method for every
individual change.** The intermediate stages were measured with the
total-variance formula, which was the agreed KPI at the time. Attributing a
precise share of the 53.7 → 89.0 movement to each change would mean inventing
figures. Where I *can* attribute, I have (Changes 6 and 7 above).

### Current result, all nine brands

| Brand | Articles included | Excluded (0%) | of which no forecast | Weight (consumption) | Accuracy |
|---|---:|---:|---:|---:|---:|
| BBT | 41 | 44 | 44 | 566,946 | **92.2%** |
| YP | 80 | 109 | 109 | 369,971 | **91.2%** |
| PAT | 44 | 43 | 41 | 64,841 | 88.3% |
| SS | 54 | 24 | 23 | 307,041 | 86.3% |
| TBL | 53 | 14 | 14 | 67,602 | 82.2% |
| BUR | 14 | 6 | 6 | 3,150 | 81.6% |
| SLC | 20 | 23 | 23 | 25,731 | 80.7% |
| MM | 66 | 67 | 67 | 99,694 | 78.5% |
| CHP | 19 | 5 | 5 | 3,083 | 73.6% |
| **COMPANY** | **391** | **335** | **332** | **1,508,057** | **89.0%** |

```
company = Σ(accuracy × consumption) / Σ(consumption)
        = 1,342,177.11 / 1,508,056.93
        = 0.890004  →  89.0%
```

332 articles have real consumption but no forecast at all. They score 0% and are
excluded from the headline by your rule — but they are counted here, not hidden.
Together they are 3,486 units, 0.2% of the total.

---

## 5. Status of every change

### Implemented and verified
- Change 2 — the ported forecasting method (19 tests)
- Change 3 — no actual sales in PM Forecast (8 tests)
- Change 4 — rounding removed (test pins your 0.2×5 example)
- Change 5 — Foodics branch codes canonical (4 tests)
- Change 6 — the two kinds of branch rename separated (test)
- Change 9 — Production page restored (2 tests)
- Change 10 — my own method deleted

### Implemented but not yet active in the live application
- Change 2 cannot run live yet: it needs read access to one Snowflake table.
  Until then the application serves Power BI's forecast — a genuine forecast,
  never actual sales.

### Implemented in your local Power BI files, not refreshed or published
- Change 1 — both corrections, in all seven models

### Fixed in measurement only, not in the application
- Change 7 (PAT doubling) and Change 8 (BUR location). The application cannot
  read these brands' data at all, so there is nothing to fix there yet.

### Tested and rejected
- `REZ_GWVERLUST` yield adjustment, both directions

### Withdrawn
- Yield factors derived from past consumption
- The 91.1% figure that depended on them

### Still outstanding (your action)
- Snowflake read access
- Refresh and publish the Power BI corrections
- Remove the rounding in Power BI
- Move the six remaining models onto `ALL ORDERS FINAL V2`
- Identify the yield source that is in consumption but not in the forecast

---

## 6. Is 89.0% reproducible?

**Yes, with one qualification you should know about.**

The figure is produced by the application's own code
(`powerbiMethod.js` → `pmByArticle`), from live Snowflake and MC data, and can
be re-run at any time.

**The qualification:** for four of the nine brands (CHP, PAT, SS, SLC/BUR) the
application's restricted database login cannot read the sales data. To measure
those brands I used the administrative login instead — **the same query, the
same data, a different login**. So 89.0% is a true measurement of what the code
produces, but the live application cannot reproduce it unaided until the access
is granted.

This is the single most important outstanding item: **without it, four of nine
brands cannot run in production at all.**

---

## 7. Evidence

| Change | Files | Tests |
|---|---|---|
| 1 | 7 × `*.SemanticModel/.../ITEM TABLE.tmdl`, 7 × `<brand>.tmdl` | verification DAX in `pm-forecast-implementation.md` §2 |
| 2 | `server/insights/powerbiMethod.js` | `powerbiMethod.test.js` — 19 pass |
| 3 | `server/routes/api.js`, `server/insights/recipeLevel.js` | `pmForecastSource.test.js` — 8 pass |
| 4 | `powerbiMethod.js` `forecastQty` | "forecast quantities are NOT rounded" |
| 5, 6 | `powerbiMethod.js` `toFoodics` | 4 branch-code tests |
| 7, 8 | measurement scripts only | — |
| 9 | `server/routes/api.js` | 2 sync-throw tests |
| 10 | `snowflakeForecast.js` **deleted** | — |

**Full suite: `npm test` — 507 tests, 507 pass, 0 fail.**

Files changed by me, all local and uncommitted on branch `main`:

| File | State |
|---|---|
| `server/insights/powerbiMethod.js` | new, 511 lines |
| `server/insights/powerbiMethod.test.js` | new, 212 lines |
| `server/routes/pmForecastSource.test.js` | new, 198 lines |
| `server/insights/recipeLevel.js` | modified — added `level1ForecastByArticle` |
| `server/routes/api.js` | modified — `withPaScopeForecast` |
| `server/insights/snowflakeForecast.js` + test | **deleted** |
| 14 × `*.SemanticModel` files | modified (not tracked by git) |
| 7 × `docs/pm-forecast-*.md` | new |

**No commits were made. Nothing was pushed or published. Your pre-existing
uncommitted work in 14 other files is untouched.**

---

## 8. What stands between 89.0% and 91%

2.0 points, or 30,155 of the weighted total. It is concentrated:

| Article | Forecast | Consumed | Ratio |
|---|---:|---:|---:|
| SS Egyptain Bread | 64,354 | 84,472 | 1.31 |
| MM Mish-Egyptian Bread Small | 12,556 | 20,960 | 1.67 |
| TBL Potato Sliced | 9,531 | 14,534 | 1.52 |
| SLC Mini Pita Bread | 10,232 | 12,898 | 1.26 |
| MM Texas Toast | 6,682 | 9,973 | 1.49 |

Every one is bread, dough or potato, and every one is **under**-forecast by
1.26–1.67×. Fixing the top five SS articles alone would close the entire
company gap.

This is the yield question — consumption includes a loss that the forecast does
not. I have not started that investigation, as instructed.
