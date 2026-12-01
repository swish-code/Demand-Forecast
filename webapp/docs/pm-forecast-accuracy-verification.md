# Verification of the 91.1% PM Forecast result

29 November 2026. Read-only verification of the changes reported in
`pm-forecast-accuracy-investigation.md`. No code, data, model or mapping was
changed. Nothing staged or committed.

## Verdict

**91.1% does not survive verification.** Three defects, in order of severity:

1. **The evaluation period's own actual sales were used to forecast it.**
   68.8% of the weighting behind October's forecast comes from October days.
   The stated requirement — only information available at the forecast cut-off —
   is not met.
2. **The yield factors are falsified.** Derived from a different month they make
   accuracy *worse* by 4.3 points. They are historical consumption ratios, not
   operational yield.
3. **The application produces 89.1%, not 91.1%**, and 26.8% of that weight is
   not a forecast at all.

The figure that survives every test is **79.7% company-wide**, month-ahead, no
yield. The sales-coverage finding underneath it is real and robust.

| Claim | Status |
|---|---|
| Power BI forecasts 445 of BBT's 1,341 selling PLUs | **verified** |
| Missing PLU coverage drives the accuracy gap | **verified** |
| Recipe step is `forecast × QTY BU`, stop-at-PA | **verified** |
| Uses Power BI's incidence methodology | **false** — a different method |
| No evaluation-period data used | **false** — 68.8% of the weight |
| Yield factors are operational yield | **false** — historical ratios, falsified |
| September is an independent holdout | **partly false** |
| Application produces 91.1% | **false** — 89.1%, and partly not a forecast |
| 53.7% baseline, same formula and scope throughout | **verified** |

---

## 1. How the missing PLUs were forecast

### The method, as implemented

`server/insights/snowflakeForecast.js`, lines 176–232. For each PLU and each
target day *D*, a recency-weighted mean of that PLU's **daily unit sales**:

```
flat        = Σ(qₖ · e^(−0.08k)) / Σ(e^(−0.08k))        for k = 1..28
sameWeekday = the same sum restricted to days where weekday(d) = weekday(D)
level       = 0.6 · sameWeekday + 0.4 · flat
shortRate   = the same sum restricted to k = 1..7
if |shortRate − flat| / flat > 0.20:  level = shortRate · (0.6 · sameWeekday/flat + 0.4)
forecast(month) = Σ level over every day of the month
```

A day with no sale is a zero, not a gap. Days before the history held are
skipped.

### It is **not** Power BI's methodology

| Power BI input | Used here |
|---|---|
| `Incidence_Table` | **no** |
| `Forecast_Spine[Forecasted_Incidence_Rate]` | **no** |
| Incidence rate × `Forecast_Orders` | **no** |
| AOV | **no** |
| `'FORECAST (2)'[Totalsale]` sales plan | **no** |
| Seasonality inputs | **no** |
| 28-day window | yes |
| `EXP(−0.08 × age)` | yes |
| 7-day override at 20% deviation | yes |

Only three constants come from the model. The **0.6 / 0.4 weekday blend is
mine** — the model's weekday memory is 0.7 × last week + 0.3 × the week before,
which is a different construction. The module header claiming the constants
were "read out of the model rather than chosen here" overstates this and should
be corrected.

Empirically, on PLUs that *both* forecast:

| Brand | PLUs both forecast | Agree within 5% |
|---|---:|---:|
| BBT | 421 | 120 (28.5%) |
| YP | 668 | 66 (9.9%) |
| MM | 676 | 92 (13.6%) |
| TBL | 376 | 150 (39.9%) |

A re-implementation of the same method would agree far more closely. This is a
different forecast.

### Nothing was estimated, allocated or filled

Every PLU's forecast comes from that PLU's own daily history. There is no
fallback, no allocation from a parent, no proportional fill, no default rate. A
PLU with no history produces no forecast rather than a guessed one.

### Worked example — BBT PLU 8300110, previously missing

`Toasts For Duo Combo`. Power BI actual: **0**. Snowflake October actual:
**27,937**.

History held: 2 September – 31 October. September 3–30 total: 63,944 units.

**Target day 1 October** (weekday 4):

| k | date | units | weight |
|---:|---|---:|---:|
| 1 | 2026-09-30 | 955 | 0.9231 |
| 2 | 2026-09-29 | 1,223 | 0.8521 |
| 3 | 2026-09-28 | 1,968 | 0.7866 |
| 4 | 2026-09-27 | 1,987 | 0.7261 |
| 5 | 2026-09-26 | 2,409 | 0.6703 |
| 6 | 2026-09-25 | 2,851 | 0.6188 |

```
flat        = 23,222.6 / 10.728 = 2,164.579
sameWeekday = 2,765.859
shortRate   = 1,959.759   deviation 9.5% → no override
day forecast = 0.6 × 2,765.859 + 0.4 × 2,164.579 = 2,525.347 units
```
History drawn from inside the evaluation period: **0 of 28 days.**

**Target day 31 October** (weekday 6): history is 3–30 October.

```
flat        = 9,462.9 / 10.728 = 882.037
sameWeekday = 867.861
shortRate   = 887.597    deviation 0.6% → no override
day forecast = 873.531 units
```
History drawn from inside the evaluation period: **28 of 28 days — 100% of the
weight.**

**Month total: 34,388.3 forecast against 27,937 actual.**

### The leakage, quantified

Weight share of the October forecast drawn from October days: **68.8%**. This is
pure date arithmetic and is therefore identical for every PLU and every brand.

The forecast tracked this PLU's collapse (63,944 in September to 27,937 in
October) only because it was reading October as it went. A forecast made at the
end of September would have projected roughly 2,165 units/day ≈ 67,000 for the
month.

**This fails the stated requirement.** The figure that meets it is the
frozen-origin forecast — cut-off 30 September, no October data — reported in
section 5 of the original document as **79.7%**.

---

## 2. The PA article calculation

Confirmed: **forecast menu-item quantity × recipe `QTY BU`**, summed per
article, with stop-at-PA applied to decide which recipe lines count.
Implemented at `snowflakeForecast.js` lines 236–252, using `level1LinesFor`
(`insights/recipeLines.js`) — the same recipe lines the rest of the app uses.

### Worked example — PLU 8300110, forecast 34,388.3 units

95 recipe rows. Placement by `paScope.js` from `Node Type` + `Recipe Path`,
never from `Level`.

**Counted** (Level 1, and lines inside PREP sub-recipes with no PA above):

| Level | Node | Article | Item | QTY BU | Theoretical |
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

**Excluded** — everything below a PA boundary:

| Level | Node | Article | Item | Recipe Path |
|---:|---|---|---|---|
| 3 | PREP | — | BBT Beef prep | … > Beef Portion 55 Gram (PA) > … |
| 4 | RAW | 100300008 | Beef Ground Chuck Mr. Cleave | … > Beef Portion 55 Gram (PA) > … |
| 5 | RAW | 100300010 | Beef Ground Chuck Wolverine | … > Beef Portion 55 Gram (PA) > … |
| 4 | RAW | 103700132 | White Pepper Powder | … > BBT Chicken Dredge (PA) > … |
| 4 | RAW | 103000088 | Onion White Fresh | … > BBT Sauce Batch (PA) > … |

`level1LinesFor` independently returns exactly these 14 counting lines.

### Why it stops at the PA

A shop receives and counts the **prepared** article. Its raw ingredients were
consumed at the central kitchen, which is a different cost centre and a
different stock count. Counting both would put the same food on the forecast
side twice against consumption that holds it once.

### Node handling

- **Level 1** — always counts.
- **PREP** — a structural node with no article number; contributes nothing
  itself, but lines inside it count if no PA sits above them.
- **PA** — counts, and terminates the branch.
- **RAW** — counts if it is Level 1 or inside a PREP with no PA above;
  otherwise excluded.
- **Same article from several menu items** — summed per article per brand.
- **Branches and dates** — the figure is produced per brand per whole calendar
  month only. `withPaScopeForecast` returns null when the grain is finer
  (`api.js` line 3255), because consumption is not known at that grain.

### Forecast or actual?

For **BBT, YP, MM and TBL**: forecast. For the other five brands the
application falls back to `level1ByArticle`, which costs **actual** menu-item
sales. See section 4.

---

## 3. Yield — the factors are not operational yield

### What they actually are

```
factor(brand, article) = September Store Consumption ÷ September PM forecast
```

Guardrails: ≥500 units September consumption; factor within 0.70–2.00. 113 kept,
9 rejected. Median 1.08.

**Sources used:** Oracle consumption (`oracleConsumptionByArticle`) and this
module's own forecast. **That is all.**

**No production evidence was used, because none exists.** Verified earlier this
session: MC's `ARTIKEL` holds 8,516 articles with **zero** `ART_COOKEDYIELD` and
**zero** `ART_VERLUST`. `DAILYTOTALS` carries `DAY_QTYPROD`, `DAY_QTYPRODUSE`,
`DAY_QTYYIELDIN`, `DAY_SUMPROD`, `DAY_SUMYIELD` but **no `DAY_QTYYIELDOUT`**, so
batch input cannot be reconciled to finished output. `'STD PKG'[YIELD %]` is a
misnomer holding pack sizes.

So: **these are historical actual-consumption-to-theoretical ratios** — exactly
the construction previously ruled out. They cannot be linked to production yield
because the production data does not exist. I should have stated this plainly in
the original report instead of arguing the distinction was fine.

### They are also falsified

If a factor were a physical cooking loss it would transfer between months.
Factors derived from **August** — a month used for nothing else in the design,
and whose own no-yield accuracy is a sound 87.9% — are statistically very close
to September's (112 kept, median 1.10; 108 articles in both months, mean
absolute difference 8.9%). Yet applied forward they make things worse:

| Period | No yield | + August-derived factors |
|---|---:|---:|
| September | 91.7% | **89.5%** (−2.3) |
| October | 90.3% | **86.0%** (−4.3) |

Compare September-derived factors on October: 90.3% → 93.1% (+2.8).

The factors capture month-specific variation in the ratio, not a stable physical
property. The apparent +2.8 came from September and October being adjacent
months sharing conditions. **The yield improvement should not be claimed.**

### The 2.1 vs 2.8 discrepancy

Both figures were correct; the labelling was not. Same improvement, different
denominators:

| Scope | Weight | No yield | + yield | Change |
|---|---:|---:|---:|---:|
| Four Snowflake brands | 1,104,212 | 90.3% | 93.1% | **+2.8** |
| Company, nine brands | 1,508,057 | 89.0% | 91.1% | **+2.1** |

Yield reaches only 73.2% of company weight; the five Power BI brands get no
factor. 2.8 × 0.732 = 2.08 ≈ 2.1. Arithmetic confirmed.

Given the falsification above, **both numbers should be withdrawn.**

---

## 4. Does the application produce 91.1%?

**No. It produces 89.1%**, and not all of it is a forecast.

Run through the exact functions `api.js` calls, October 2026, same scope:

| Brand | Basis the app uses | Accuracy | Weight |
|---|---|---:|---:|
| BBT | forecast | 92.4% | 563,275 |
| YP | forecast | 90.9% | 369,971 |
| MM | forecast | 81.7% | 99,694 |
| TBL | forecast | 81.5% | 67,602 |
| SS | **actual** | 85.8% | 307,041 |
| PAT | **actual** | 88.8% | 64,841 |
| SLC | **actual** | 81.5% | 25,731 |
| CHP | **actual** | 73.9% | 3,083 |
| BUR | **actual** | 81.8% | 3,150 |
| **Application total** | mixed | **89.1%** | 1,508,057 |

- **Yield is not implemented anywhere in the application.** The 91.1% existed
  only in an analytical script.
- **403,846 units — 26.8% of the weight — are scored on actual-sales
  theoretical** under a column headed "PM Forecast (PA)". `PM_Forecast_Basis`
  now distinguishes them, but the column label still overstates five brands.
- The 89.0% in the original stage table used Power BI *forecast* for those five
  brands; the app uses *actual*, hence 89.1% rather than 89.0%.

### The chain, in code

1. `api.js:5261` — `withPaScopeForecast(withOutbound, brand, f, grain)`.
2. `api.js:3276` — `pmForecastByArticle(brand.code, {from, to})`.
3. `snowflakeForecast.js:139` — `forecastSalesByPlu` pulls
   `snowflakeSalesDaily` (full PLU universe) and computes the weighted forecast.
4. `snowflakeForecast.js:243` — `level1LinesFor(brand, [...sales.keys()])`,
   then `forecast × QTY BU` per article.
5. `api.js:3295–3307` — stamped on one row per article as `PM_Forecast_PA`.
6. `ComponentLevel.jsx` computes `Cons_Acc` client-side from `PM_Forecast_PA`
   and `Shop_Consumption`.

**Stale comment:** `api.js` lines 3268–3269 still say "from 42.1% to 88.1%",
which was the pre-override figure. It should read 90.3%. Not changed, per your
instruction.

### Application vs Power BI

| Change | Where it lives |
|---|---|
| Full-PLU forecast, stop-at-PA PM | **application only** |
| `PM_Forecast_Basis` | **application only** |
| BBT's missing PRODUCT lines | **Power BI — not fixed** |
| Power BI's own forecast and reports | **unchanged, still wrong for BBT** |

**The live Power BI dashboard is not fixed and does not produce these numbers.**
Nothing was published or refreshed. Every figure here comes from the local
application or from analytical scripts reading Power BI, MC and Snowflake
read-only.

---

## 5. Development and validation sequence

| Component | Derived from | Tested on | Independent? |
|---|---|---|---|
| Full PLU coverage | A structural data fact (Snowflake has the lines, Power BI does not) | Sept + Oct | **yes** — not fitted to anything |
| Zero-days-are-zeros rule | **October** (first version over-forecast 23.8%) | Sept + Oct | **no** |
| 0.6/0.4 weekday blend | chosen by me, not measured | — | **no** |
| 7-day override | **October** (added after seeing 55.5% of residual was over-forecast) | Sept + Oct | **no** |
| Yield factors | September | October | yes for October, **falsified by August** |
| Combined | — | — | — |

Direct answers:

1. **Were September yield factors derived from September and evaluated against
   October?** Yes. That part was legitimate. August now falsifies them.
2. **Were PLU coverage and forecast corrections derived without looking at
   September?** PLU coverage yes — it is a structural fact. The zero-day rule
   and the 7-day override were both adopted after seeing **October** results.
3. **Was October used to tune corrections later reported as validated?** **Yes.**
   Two of them. The module header's "The constants were not fitted to October"
   is **false** and must be corrected.
4. **Was September's 91.8% generated using September-derived factors?** **No.**
   That figure carries no yield at all. It is a holdout for the PLU-coverage
   fix only. With the final method it reads 91.7%.
5. **Were thresholds adjusted after reviewing test-period results?** Yes — the
   zero-day rule and the 7-day override. The yield guardrails (≥500 units,
   0.70–2.00) were fixed before looking at any October result.
6. **Same formula, article, brand and branch scope throughout?** Yes, verified.
7. **Was evaluation-period actual data used to construct the forecast?** **Yes —
   68.8% of the weight.** For yield, September consumption built the September
   factors, so September-with-yield would be circular; it was never reported
   that way.

### What provides genuinely independent validation

**August 2026.** Consumption is closed (12.5M units, 2,569 article-brands across
the four brands) and nothing in the design used it. Result:

| Test on August | Result |
|---|---|
| Method, no yield | **87.9%** — holds up |
| August-derived yield applied forward | **fails** (section 3) |

November cannot be used: the month is still open and MC returns no closed
counts.

### Correction to the original wording

> "VALIDATED OUT OF SAMPLE — The constants were not fitted to October."

False. Replace with: *the full-PLU coverage fix is structural and not fitted;
the zero-day rule and the 7-day override were both adopted after inspecting
October residuals, and are therefore in-sample choices.*

---

## 6. What 91.1% actually measured

| Property | Value |
|---|---|
| Formula | `1 − |F − C| ÷ MAX(F, C)` per article-brand |
| Aggregation | Mean weighted by consumption — **not** a ratio of company totals |
| F | Forecast menu-item sales × recipe `QTY BU`, stop-at-PA |
| C | MC Store Consumption: `Opening + Transfers + Usage + Purchase − Closing`, closed counts only |
| Horizon | **Rolling.** No single cut-off: each day's cut-off is D−1 |
| Period | 1–31 October 2026 |
| Brands | All nine. Four by forecast, five by Power BI forecast (the app uses actual) |
| Branches | All, catering excluded; brand-level only |
| Articles | **PA-node only** — 391 article-brands, 1,508,057 units |
| Zero consumption | **excluded** (2,263 article-brands) — scores exactly 0 |
| Negative consumption | **excluded** (306 article-brands, −261,171 units) — scores below 0 |

### Scope sensitivity

The headline is specific to the PA-only scope, which is **18.5% of all-article
consumption weight**:

| Scope | Rows | Weight | Baseline | + sales | + yield |
|---|---:|---:|---:|---:|---:|
| PA-node only (reported) | 391 | 1,508,057 | 53.7% | 89.0% | 91.1% |
| All articles with consumption | 1,060 | 8,154,944 | **65.2%** | **82.7%** | **83.1%** |

Both comparisons are internally consistent — the baseline and the result use the
same scope — so the *improvement* is real in either. But the *level* is not:
83.1% on the broader population, not 91.1%.

### Rolling vs month-ahead

| | Four brands | Company |
|---|---:|---:|
| Rolling (each day from the 28 before it) | 93.1% | 91.1% |
| Month-ahead, cut-off 30 September | 79.8% | **79.7%** |

The gap is the 68.8% leakage. Month-ahead over-forecasts by 15–23% because
October ran below September and a 28-day window cannot anticipate that. **The
rolling score must not be presented as procurement accuracy.**

### Also qualified

"Power BI's forecast is 99.85% accurate against its own actuals" is a
**brand-total** figure. Per PLU it is weaker:

| Brand | Total-level | Per-PLU (WAPE) | PLUs within 5% |
|---|---:|---:|---:|
| BBT | 99.85% | 86.3% | 156/445 |
| YP | 92.96% | 91.9% | 120/750 |
| MM | 98.48% | 94.6% | 320/799 |
| TBL | 95.32% | 94.8% | 184/417 |

---

## 7. Corrected position

| Measure | Figure | Status |
|---|---:|---|
| Verified baseline | 53.7% | verified |
| Rolling, no yield, analytical | 89.0% | real but **uses 68.8% within-period data** |
| Rolling + yield | 91.1% | **withdrawn** — yield falsified |
| **Application today** | **89.1%** | real, but 26.8% of weight is not a forecast |
| **Month-ahead, no yield** | **79.7%** | **the defensible number** |
| Month-ahead, level corrected | ~86.1% | needs the sales plan |
| All-article scope, rolling | 83.1% | broader population |

**What is solid:** BBT and YP's Power BI forecasts miss 44.5% and 12.8% of
sales. That is a real, structural defect, it explains the original 53.7%, and
fixing it is worth roughly 10 points month-ahead (79.7% against a Power BI
baseline of 53.7%) and more on a rolling basis. August confirms the method at
87.9% rolling on a month used for nothing else.

**What is not:** the yield factors, the 91.1% headline, and any claim that the
constants were not tuned on October.

## 8. Remaining work

1. **Decide the horizon.** If this is for ordering, the target must be measured
   month-ahead. Everything above changes if so.
2. **Sales-plan anchoring** — the only route to a good month-ahead number.
   Worth ~6 points of level error. Not built.
3. **Drop or replace the yield factors.** If genuine yield is wanted, MC must
   start recording finished output against batch input; `DAY_QTYYIELDOUT` does
   not exist today.
4. **Fix the five-brand fallback** so a column headed "PM Forecast" never shows
   an actual-sales quantity.
5. **Correct the module header and the stale `api.js` comment.**
6. **Power BI's BBT PRODUCT lines** remain unfixed at source.
