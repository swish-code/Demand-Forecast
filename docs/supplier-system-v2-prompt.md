# Supplier System — v2 Integration with Forecast Freeze

*Paste this into the Supplier System Claude session. It describes the changes
required on the Supplier System side to consume the Demand Forecast v2
integration, including the monthly forecast freeze.*

---

## Context

The Demand Forecast application has updated its procurement forecast
integration. The forecast quantities the Supplier System consumes are now
calculated using a new server-side, per-brand methodology instead of the
previous article-level browser-side rule. A monthly freeze mechanism now
produces an official `order_qty` that remains stable after the freeze date.

**The endpoint contract is preserved.** The same authentication and request
parameters are available. The URL path changes from v1 to v2. New fields are
additive — existing fields are unchanged.

---

## 1. Endpoint

```
OLD: GET /api/integration/v1/procurement-forecast?from=YYYY-MM&to=YYYY-MM
NEW: GET /api/integration/v2/procurement-forecast?from=YYYY-MM&to=YYYY-MM
```

Same host. Same Bearer token authentication. Same query parameters:

| Parameter | Required | Description |
|---|---|---|
| `from` | Yes | Start month, `YYYY-MM` |
| `to` | Yes | End month, `YYYY-MM`, `from <= to` |
| `articles` | No | Comma-separated article numbers or names to filter |
| `breakdown` | No | Set to `brand` for per-brand detail |

At most 12 months per request. Two concurrent months processed at a time.
30-minute cache.

---

## 2. Response structure

### Per-row fields

| Field | Type | Description |
|---|---|---|
| `month` | `YYYY-MM` | Procurement month |
| `brand` | `'ALL'` | Always `ALL` at article level |
| `article_number` | string | Article number |
| `article` | string | Article description |
| `forecast_qty` | number | **Live** Final Forecast quantity. Recomputed on every cache refresh. Unrounded. |
| `unit` | string | Purchasing unit |
| `basis` | string | Forecast source: `product_mix`, `nr_brand`, `warehouse`, or `mixed` |
| `incomplete` | boolean | `true` if some brands could not produce a figure |
| `period_type` | string | `historical`, `current`, or `future` |
| `order_qty` | number or null | **Official frozen quantity.** `null` before the month is frozen. |
| `order_status` | string | `not_frozen`, `frozen`, or `revised` |
| `frozen_at` | string or null | Freeze timestamp (`YYYY-MM-DD HH:MM:SS`), or `null` |
| `brands` | array or absent | Per-brand breakdown (only when `breakdown=brand`) |

### The two quantities

```
forecast_qty  — the live number. Changes with upstream data. Always present.
order_qty     — the frozen number. Immutable after freeze. Null before freeze.
```

**The Supplier System must use `order_qty` as the official Procurement
quantity when it is not null.** When `order_qty` is null (`order_status` is
`not_frozen`), the month has not been frozen yet and `forecast_qty` is a
preliminary estimate — the Supplier System may display it for planning but
must clearly label it as "Preliminary" or "Not yet approved" and must NOT
submit purchase orders against it. Only a non-null `order_qty` (status
`frozen` or `revised`) is an approved Procurement quantity.

### order_status values

| Value | Meaning |
|---|---|
| `not_frozen` | No freeze has occurred for this month. `order_qty` is null. |
| `frozen` | The month was frozen. `order_qty` equals the forecast at freeze time. |
| `revised` | The frozen quantity was revised by an administrator. `order_qty` is the latest revised value. |

### Brand breakdown (optional)

When `breakdown=brand` is requested, each row includes a `brands` array:

```json
{
  "article_number": "123456789",
  "forecast_qty": 3250.0,
  "order_qty": 3250.0,
  "order_status": "frozen",
  "frozen_at": "2026-12-31 04:00:00",
  "basis": "mixed",
  "incomplete": false,
  "brands": [
    {
      "brand": "BBT",
      "forecast_qty": 1250.0,
      "basis": "product_mix",
      "recipe_brand": true,
      "status": "ok",
      "negative_exception": false,
      "mc_decision_month": "2026-11",
      "mc_decision_value": 1180.5,
      "mc_decision_status": "record"
    },
    {
      "brand": "SS",
      "forecast_qty": 2000.0,
      "basis": "nr_brand",
      "recipe_brand": false,
      "status": "ok",
      "negative_exception": false,
      "mc_decision_month": null,
      "mc_decision_value": null,
      "mc_decision_status": null
    }
  ]
}
```

The brand breakdown is informational. The authoritative ordering quantity is
always the article-level `order_qty` (or `forecast_qty` if not frozen).

### Meta block

```json
{
  "meta": {
    "version": 2,
    "basis": "final_forecast_qty",
    "figure": "The server's Final Forecast, decided per brand and month...",
    "decision_month": "A closed month decides on its own MC Theoretical...",
    "brands": ["BBT", "CHP", "SS", "..."],
    "breakdown": null,
    "generated_at": "2026-12-16T09:12:44Z",
    "months_requested": ["2027-01"],
    "months_returned": ["2027-01"],
    "months_unavailable": [],
    "row_count": 285
  }
}
```

---

## 3. Freeze schedule

Using January as the reference example (Asia/Kuwait time):

| Date | Time | Action |
|---|---|---|
| 25–30 December | 04:00 | Candidate January forecast generated for review |
| 31 December | 04:00 | January forecast frozen — `order_qty` becomes official |
| 1 January | — | Supplier orders against frozen `order_qty` |

The same schedule repeats for each Procurement month.

**Before freeze:** `order_qty` is null, `order_status` is `not_frozen`.
The Supplier System may display or plan against `forecast_qty` as a preview,
but must not treat it as a committed order quantity.

**After freeze:** `order_qty` is set, `order_status` is `frozen` or `revised`.
The number does not change with live data updates or cache refreshes.

---

## 4. Revisions

An administrator may revise a frozen quantity. When this happens:

- `order_qty` changes to the revised value.
- `order_status` changes to `revised`.
- `frozen_at` remains the original freeze timestamp.
- The original quantity and every intermediate revision are preserved on the
  server for audit.

The Supplier System should re-read the month's data to pick up any revision.
There is no push notification — the Supplier System must poll or be triggered
to refresh.

---

## 5. What the Supplier System must change

### Required changes

1. **Update the endpoint URL** from `/v1/` to `/v2/`.

2. **Consume `order_qty`** as the official ordering quantity. Use
   `forecast_qty` only as a fallback when `order_qty` is null.

3. **Handle `order_status`** — display or store the freeze state. At minimum,
   distinguish `not_frozen` (live preview) from `frozen`/`revised` (official).

4. **Handle `basis: 'mixed'`** — add `mixed` as an accepted value wherever
   `basis` is validated or displayed.

5. **Accept new fields gracefully** — `incomplete`, `order_qty`,
   `order_status`, `frozen_at`, and (if `breakdown=brand` is used) `brands`
   are new. If the Supplier System's JSON parsing is strict (rejects unknown
   fields), update it to ignore unknown fields.

6. **Display the freeze timestamp** where the ordering quantity is shown, so
   users know when the official figure was locked.

### Not required

- No changes to authentication.
- No changes to request parameters (`from`, `to`, `articles` work the same).
- No changes to sync cadence.
- No changes to how `forecast_qty` is consumed for DISPLAY purposes — it is
  still the live forecast figure. Only the ORDERING quantity changes source.

---

## 6. Quantities will change from v1

The same article may now have a **different `forecast_qty`** than v1 returned.
This is intentional — the new methodology is more accurate.

Specific differences:

- **Hybrid articles** (recipe for some brands, non-recipe for others): v1
  applied one rule to the whole article. v2 applies the correct rule per brand
  and sums.

- **Kitchen-use articles** (MC = 0 in stores but consumed at CK/Bakery): v1
  fell to NR Brand or WH. v2 keeps Product Mix.

- **Non-brand articles** (shipped only to CK/Bakery/FM): v1 excluded these.
  v2 includes them with WH Forecast as the source. New articles may appear.

- **MC decision month**: v1 used the forecast month's own MC Theoretical. v2
  uses a look-back of up to 3 closed months.

**These are correct and approved changes.**

---

## 7. Handling incomplete forecasts

When `incomplete` is `true`, not all brands could produce a figure for that
article. The `forecast_qty` (and `order_qty` after freeze) is the sum of the
brands that did produce a figure.

**Incomplete articles cannot be frozen.** The freeze process rejects a month
where any article is incomplete. If the Supplier System receives a frozen
month, every article's data was complete at freeze time.

If the Supplier System encounters `incomplete: true` on a not-yet-frozen month,
it should flag the article for review rather than treating the partial figure
as authoritative.

---

## 8. Validation tests

After switching to v2, verify:

1. **Before freeze, `order_qty` is null** — call v2 for a future month that
   has not been frozen. Every row's `order_qty` must be null, `order_status`
   must be `not_frozen`.

2. **After freeze, `order_qty` matches** — freeze a month, then call v2.
   `order_qty` must equal the `forecast_qty` that was live at freeze time.

3. **Frozen quantities are stable** — wait for the 30-minute cache to expire
   (or call with a different month and back). The `order_qty` must not change.
   `forecast_qty` may change.

4. **Article coverage** — v2 may return articles that v1 did not. Verify the
   Supplier System handles new articles correctly.

5. **Basis values** — confirm `mixed` is accepted alongside `product_mix`,
   `warehouse`, `nr_brand`.

6. **Revision handling** — if a revision is made, the next v2 call must
   return the revised `order_qty` and `order_status: 'revised'`.

7. **Idempotency** — calling v2 twice for the same month returns the same
   `order_qty` (always, regardless of cache). `forecast_qty` is the same
   within the cache window.

8. **Missing months** — `months_unavailable` in the meta block still works
   the same way.

---

## 9. Implementation instructions

Before making any changes:

1. **Inspect the Supplier System repository.** Find where the v1 endpoint URL
   is configured. Find where the response is parsed and stored. Find where
   `basis` is validated or displayed.

2. **Add `order_qty`** to the data model. This is the quantity the purchasing
   workflow should use. It is nullable (null before freeze).

3. **Add `order_status`** to the data model or display logic. Values:
   `not_frozen`, `frozen`, `revised`.

4. **Add `frozen_at`** to display where the order quantity is shown.

5. **Update the ordering logic**: use `order_qty` as the Procurement quantity
   when it is not null. When `order_qty` is null, display `forecast_qty` as a
   preliminary planning figure only — do not submit purchase orders against it.
   Display both quantities when `order_qty` is not null so users can see the
   difference between the live forecast and the official frozen quantity.

6. **Handle `basis: 'mixed'`** — update constraints and display.

7. **Update the endpoint URL** from v1 to v2.

8. **Do not change** purchase-order approval, submission, or any workflow
   that uses the quantity as an input — only change WHERE the quantity
   comes from (prefer `order_qty`).

9. **Preserve all existing uncommitted work.** Do not commit without
   instruction.
