# PM Forecast vs Store Consumption — accuracy investigation

29 November 2026. Period measured: October 2026, validated on September 2026.

October PM Forecast accuracy against Store Consumption moves from **53.7% to
91.1%** once the forecast is built over every PLU the tills record rather than
the subset Power BI carries, and a per-article yield factor derived from
September is applied.

The forecasting *method* was never the problem. Power BI's October BBT forecast
reads 826,752 against its own actual of 827,992 — **99.85%**. It is forecasting
half a menu.

One caveat governs the headline and is set out in section 5: 91.1% is a
*rolling* forecast. A true *month-ahead* forecast reaches 88.0%.

---

## 1. The cause

`Forecast_Product_Table` can only forecast a PLU the semantic model knows
about. Measured for October 2026 against Snowflake, which holds every till line:

| Brand | PLUs Power BI forecasts | PLUs actually sold | Sales on PLUs it never forecasts | PM accuracy |
|---|---:|---:|---:|---:|
| BBT | 445 | 1,341 | **44.5%** | **22.2%** |
| YP | 750 | 1,500 | 12.8% | 56.2% |
| TBL | 418 | 417 | 3.9% | 79.2% |
| MM | 806 | 801 | 0.5% | 76.8% |

The ordering is the finding: missing PLU coverage predicts PM accuracy almost
exactly. BBT alone carried 29.1 of the company's 46.3 points of accuracy drag;
BBT and YP together carried 39.9 — **86% of the entire gap**.

The articles concerned were not slightly short. They were short by factors:

| Article | Forecast | Consumed | Ratio |
|---|---:|---:|---:|
| Marinated BBT Chicken tender (PA) | 16,583 | 210,023 | **12.7×** |
| BBT Sesame Bun Loaf (PA) | 13,843 | 112,108 | 8.1× |
| BBT Chicken Dredge (PA) | 465 | 8,923 | 19.2× |
| BBT Coloring book (PA) | 49 | 9,806 | 200× |

A 12× shortfall on a chicken tender is a missing product, not a cooking loss.

## 2. What changed, and what each stage was worth

New module `server/insights/snowflakeForecast.js` builds a forecast per PLU from
Snowflake sales history, then multiplies it by the same stop-at-PA recipe lines
(`level1LinesFor`) the rest of the app already uses. The *sales input* changes
and nothing else.

The method is the semantic model's own, read out of `Forecast_Spine`: a 28-day
window weighted `EXP(-0.08 × age)`, blended 60/40 with a same-weekday memory,
and overridden entirely by the last-7-day rate when the two differ by more than
20%.

**It is a forecast, not a reconciliation.** For a target day *D* every input
comes from days strictly before *D*. No quantity from *D* or later can reach the
answer, and the code enforces it.

| Stage | Company accuracy | Change |
|---|---:|---:|
| Verified baseline (Power BI forecast, stop-at-PA) | 53.7% | — |
| + forecast over the full PLU universe | 88.1% | +34.4 |
| + the model's 7-day short-rate override | 89.0% | +0.9 |
| + per-article yield from September | **91.1%** | +2.1 |

Per brand, October:

| Brand | Weight | Baseline | + sales fix | + yield |
|---|---:|---:|---:|---:|
| BBT | 563,275 | 22.2% | 92.4% | 92.8% |
| YP | 369,971 | 56.2% | 90.9% | 95.0% |
| SS | 307,041 | 85.9% | *(unchanged)* | 85.9% |
| MM | 99,550 | 76.8% | 81.7% | 89.4% |
| TBL | 67,602 | 79.2% | 81.5% | 90.9% |
| PAT | 64,841 | 88.4% | *(unchanged)* | 88.4% |
| SLC | 25,731 | 78.3% | *(unchanged)* | 78.3% |
| BUR | 3,150 | 73.8% | *(unchanged)* | 73.8% |
| CHP | 3,083 | 72.0% | *(unchanged)* | 72.0% |
| **Company** | **1,504,242** | **53.7%** | **89.0%** | **91.1%** |

### Validated out of sample

Same code, same constants, run over **September** — a month the October work
never touched:

| Brand | Power BI forecast | New forecast |
|---|---:|---:|
| BBT | 12.5% | 96.0% |
| YP | 53.3% | 90.3% |
| MM | 72.6% | 77.5% |
| TBL | 79.7% | 81.1% |
| **Subtotal** | **33.9%** | **91.8%** |

## 3. Yield

Yield is real, it is worth **2.8 points**, and it could never have reached the
target on its own. That is a measured upper bound, not an opinion.

Banding every article by consumption ÷ forecast on the *original* baseline:

| Band | Rows | Share of the gap |
|---|---:|---:|
| Over-forecast (<0.95) | 46 | 2.8% |
| Agreeing (0.95–1.05) | 42 | 0.8% |
| **Yield-shaped (1.05–1.50)** | 139 | **10.5%** |
| Large (1.5–2.0) | 41 | 3.3% |
| Structural (2–5×) | 70 | 31.9% |
| **Broken (5×+)** | 44 | **50.8%** |

Granting a *perfect, oracle-derived* per-article yield factor capped at the most
generous defensible loss (1.5×) lifts the baseline only from **53.7% to 65.7%**.
82.7% of the gap sat at ratios of 2× to 200×.

Once the sales defect was fixed the residual changed shape and yield became
worth applying: the remaining errors are breads, toasts and potato — Mish
Egyptian Bread 1.58, Potato Sliced 1.55, Texas Toast 1.40, Chicken Dredge 1.33.

### Where the factors come from

MC holds no yield master — 8,516 articles, **zero** `ART_COOKEDYIELD`, **zero**
`ART_VERLUST`. `'STD PKG'[YIELD %]` is a misnomer holding pack sizes (`(24X1)`,
`15 PCS`), not yields, and 93.4% of forecast volume has no entry. There is no
yield master to read.

So factors were **derived from September and tested on October**. Guardrails were
fixed before any October result was looked at: an article needs ≥500 units of
September consumption, and a factor outside 0.70–2.00 is rejected as a mapping
fault rather than a yield. 113 kept, 9 rejected. Median factor **1.08**, p75
1.23, max 1.87 — plausible cooking losses.

| Brand | No yield | With September-derived yield |
|---|---:|---:|
| BBT | 92.4% | 92.8% |
| YP | 90.9% | 95.0% |
| MM | 81.7% | 89.4% |
| TBL | 81.5% | 90.9% |
| **Subtotal** | **90.3%** | **93.1%** |

**This is not wired into the app.** An earlier instruction said not to apply a
generic historical consumption ratio as a yield factor. These factors are
per-article and validated out of sample, which is a different thing — but close
enough to that line that it is your call, not mine. See section 7.

## 4. Sales reconciliation

MC till history (`HIS_BONIER`, error-free lines, KST-mapped cost centres)
against Snowflake, October 2026:

| Brand | MC till | SF PRODUCT | SF OPTION | SF BOTH | Off by |
|---|---:|---:|---:|---:|---:|
| MM | 553,377 | 239,031 | 314,346 | 553,377 | **0.0%** |
| SLC | 179,437 | 39,755 | 139,682 | 179,437 | **0.0%** |
| CHP | 30,002 | 6,959 | 23,043 | 30,002 | **0.0%** |
| SS | 1,519,443 | 785,117 | 735,191 | 1,520,308 | 0.1% |
| PAT | 116,476 | 53,291 | 63,493 | 116,784 | 0.3% |
| TBL | 318,976 | 168,879 | 163,077 | 331,956 | 4.1% |
| BBT | 1,163,338 | 393,975 | 827,992 | 1,221,967 | 5.0% |
| YP | 698,017 | 273,186 | 527,221 | 800,407 | 14.7% |

**PRODUCT + OPTION is correct for every brand.** No double counting anywhere.
BBT's Power BI actual of 827,992 is exactly its OPTION total — the PRODUCT lines
never reach `Forecast_Product_Table`.

YP's 14.7% is **explained and is not a defect**: every Snowflake outlet maps to
the KST MAP (0 unmapped units; two KST codes, QDS and ISH, simply have no
Snowflake sales). The gap of 102,390 units matches the 102,377 Yelo combo-pizza
OPTION units already documented in `foodicsSales.js` as deliberately counted —
MC costs them by another route.

### Migrating the other brands is not the lever

| Brand | Power BI now | Rebuilt from Snowflake | Change |
|---|---:|---:|---:|
| SS | 85.9% | 85.6% | −0.3 |
| PAT | 88.4% | 88.8% | +0.4 |
| CHP | 72.0% | 74.1% | +2.1 |
| SLC | 78.3% | 76.5% | −1.8 |

Their Power BI PLU coverage is already good. **No Snowflake grant is needed.**

Supporting facts: nine `AIRBYTE_FOODICS` brand schemas exist, all current to
28–29 November 2026. `AIRBYTE_SLICE` holds SLC only — **BUR has no Snowflake
sales at all**. Their SKUs are `<2-letter prefix><digits>`; stripping to digits
matches the recipe file at SS 76.6%, PAT 89.5%, CHP 96.8%, SLC 88.6%.
`AIRBYTE_PAT.BRANCHES` has a duplicated ID that doubles any query joining it —
contained to PAT, and the live BBT/YP/MM/TBL path is clean (1 row per ID on all
four).

## 5. The honest limit — rolling vs month-ahead

The 91.1% headline forecasts each day from the 28 days before it. That is a
legitimate walk-forward backtest and the fair comparison against Power BI's own
stored figure, which anchors on each item's last actual date.

But for **ordering**, you forecast a month ahead. Freezing the origin at
30 September and forecasting all of October from there:

| | Four Snowflake brands | Company |
|---|---:|---:|
| Rolling (each day from the 28 before it) | 93.1% | **91.1%** |
| Month-ahead, as forecast | 79.8% | 79.7% |
| Month-ahead, level corrected | 86.1% | — |
| Month-ahead, level corrected + yield | **88.9%** | **~88.0%** |

Month-ahead over-forecasts by 15–23% because October ran below September and a
28-day window cannot see that coming. The error decomposes into **level** (the
brand's overall volume, ~6 points) and **mix** (the split across articles).

Power BI already solves the level: `Forecast_Orders = 'FORECAST (2)'[Totalsale] ÷ AOV`
anchors the month to a **human-entered sales plan**, not to extrapolated
history. The right architecture is therefore: **level from the sales plan, mix
from Snowflake's full PLU history.** That is the single largest remaining
improvement and is not built.

## 6. Largest remaining article variances

Final state, 91.1%:

| Brand | Article | Item | PM forecast | Consumed | Ratio | Drag |
|---|---|---|---:|---:|---:|---:|
| BBT | 106400665 | Marinated BBT Chicken tender | 242,538 | 210,023 | 0.87 | 1.87 |
| SS | 106400365 | Egyptain Bread (PA) | 63,684 | 84,472 | 1.33 | 1.38 |
| SS | 106400490 | Shakir Garlic Sauce portion | 33,721 | 29,551 | 0.88 | 0.24 |
| PAT | 106400535 | Hawaian Bun 3-inch (PA) | 9,162 | 12,283 | 1.34 | 0.21 |
| SLC | 106401086 | Slice Mini Pita Bread (PA) | 9,869 | 12,898 | 1.31 | 0.20 |
| YP | 106400313 | Cool Ranch Big Portion (PA) | 13,320 | 3,642 | 0.27 | 0.18 |
| MM | 106401392 | MM - Texas Toast (PA) | 13,311 | 9,973 | 0.75 | 0.17 |

The SS, PAT and SLC rows are brands still on Power BI with no yield factor —
all three are bread, in the 1.26–1.36 band, which is a yield signature. YP's
Cool Ranch Big Portion at 0.27 is the opposite problem and looks like a portion
or mapping fault worth a separate look.

## 7. ACTION REQUIRED FROM YOU

**Essential — decisions only you can make**

1. **Approve or reject the September-derived yield factors.** Worth +2.1 points
   company-wide (91.1% vs 89.0%). I have not wired them in because your earlier
   instruction forbade applying a historical consumption ratio as a yield
   factor. These are per-article and validated out of sample, but the call is
   yours. If approved, say so and I will implement the factor table with the
   guardrails above.

2. **Decide what the `PM Forecast (PA)` column should show for the five brands
   not on Snowflake.** Today it falls back to `level1ByArticle`, which costs
   **actual** sales — an actual-sales quantity under a heading that says
   "Forecast". I added `PM_Forecast_Basis` beside it so the two can be told
   apart, but the honest fix is either a Power BI *forecast* stop-at-PA query
   for those brands, or blanking the column for them. Your call.

3. **Review and approve the two new files before anything is committed.**
   Nothing is staged or committed.

**Essential — external**

4. **Power BI: BBT's missing PRODUCT lines.** The exact expression excluding
   them is still not located. It is inside the chain
   `Incidence_Table → _allCombos → Forecast_Product_Table[Actual_Qty]`
   (`Forecast_Product_Table.tmdl` line 452, `_allCombos`). I can read the TMDL
   but cannot see the Power Query upstream of it. Please open the BBT semantic
   model's Power Query for the BBT sales table and send me the M for the step
   that filters line type or SKU. Fixing it at source would let Power BI's own
   forecast improve rather than being bypassed.

   *Note:* the app no longer depends on this for BBT, YP, MM and TBL. It still
   matters for the Power BI reports themselves, which remain wrong.

**Optional**

5. **Sales-plan anchoring for month-ahead forecasting** (section 5). The largest
   remaining improvement, ~8 points at the ordering horizon. Needs a decision on
   whether the plan is trustworthy per brand per month, and work to convert plan
   revenue into units via AOV.

6. **YP Cool Ranch Big Portion (106400313)** — forecast 13,320 against 3,642
   consumed. Likely a portion-size or recipe-mapping fault; worth an operational
   check rather than a code change.

**Not required**

- **No Snowflake grant is needed.** I had expected to ask for one; the
  measurement in section 4 shows migrating SS, PAT, CHP and SLC would not help.

## 8. Files changed

Local only. **Nothing staged, nothing committed, nothing pushed.** All prior
uncommitted work preserved untouched.

| File | Status | Change |
|---|---|---|
| `server/insights/snowflakeForecast.js` | **new** | The forecast engine: `forecastSalesByPlu`, `pmForecastByArticle`, `canForecastLocally` |
| `server/insights/snowflakeForecast.test.js` | **new** | 8 tests: window arithmetic, the no-leakage guarantee, brand refusal |
| `server/routes/api.js` | edited | `withPaScopeForecast` prefers the genuine forecast; stamps `PM_Forecast_Basis`; one import |

Verification: `npm test` — **485 pass, 0 fail**. `api.js` imports cleanly. The
module reproduces the measured figures exactly (BBT 92.4%, YP 90.9%, MM 81.7%,
TBL 81.5%, subtotal 90.3%) and correctly returns null for SS.

No dev server was started. No writes to MC, Snowflake, Power BI, the recipe file
or the KST MAP.

## Method notes

- Accuracy is unchanged throughout: `1 − |F − C| ÷ MAX(F, C)`, weighted by
  consumption, articles scoring exactly 0% excluded (a 0 can only arise when one
  side is zero). The denominator never changed between stages.
- Scope is unchanged: PA articles, stop-at-PA recipe lines, whole calendar
  months, catering branches excluded, the same Oracle consumption figure
  (`Opening + Transfer In + Transfer Out + Usage + Purchase − Closing`, closed
  counts only) on every row of every table.
- Consumption weight is 1,504,242 units across 382–391 scored article-brands,
  the same population before and after.
- No article, brand, branch or date was excluded to improve a figure.
