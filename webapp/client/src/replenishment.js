/**
 * Replenishment planning arithmetic.
 *
 * Asked for on 16 Sep 2026, and specified against a working spreadsheet. Every
 * formula below was checked against that sheet's own printed figures before a
 * line of the table was written: an article on a 15-day policy with a 17,513
 * forecast over 51 days, 4,000 on hand and a 90-day lead time reproduced all
 * twelve of its columns exactly - per-day 343.4, DTL 12, target cover 53,
 * requested 18,320, requested date 14 Jun 26, out-of-stock 27 Sep 26, D2 offset
 * 50.00. That check is the reason these are written as the sheet writes them
 * rather than as a tidier model of the same idea.
 *
 * WHAT IS DELIBERATELY NOT REUSED
 *
 * None of this feeds the warehouse forecast. `WH Forecast` arrives already
 * calculated and is only ever divided by the length of the window; nothing here
 * can change it, and nothing here is subtracted from it. The same goes for
 * Store SOH, which does not appear in this file at all - DTL is a question
 * about the WAREHOUSE running out, and the shops' stock is not available to the
 * warehouse to ship. Mixing the two would overstate cover by whatever is
 * already sitting in the shops.
 *
 * THE STOCK READING
 *
 * `WH_SOH_Now` is the warehouse balance as the inventory feed last knew it, not
 * the selected window's closing balance. DTL asks when stock runs out from
 * where it stands today, so a window that has not finished has no closing
 * balance to use, and a window in the past has one that has since been
 * overtaken. The as-of day is shown in the panel heading rather than implied.
 */

const DAY = 86_400_000

/**
 * The quantity of every delivery after the first - NOT in the business's sheet,
 * which defines only the 1st and 2nd. The extension agreed on 30 Nov 2026, kept
 * here so it can be changed in one place:
 *
 *   q_k  = share                         for 2 <= k < Delivery Freq
 *   last = Req Qty - every earlier delivery, so the deliveries add up to Req Qty
 *
 * `share` is Req Qty / Freq in Cases 2 and 3, and (Req Qty - ss) / Freq in
 * Case 1. For a frequency of 2 the "last" rule is the sheet's own
 * "Req Qty - 1st qty" in every case.
 */
export function laterDeliveryQty({ k, freq, share, reqQty, earlierSum }) {
  return k < freq ? share : snapZero(reqQty - earlierSum)
}

/**
 * The sheet's row 26: "if Delivery dates are older than Today, make all next day
 * delivery". A delivery whose calendar day is before today is shown as TOMORROW;
 * one due today is left alone. Each later delivery is then counted from the
 * date the one before it is SHOWN on (30 Nov 2026, on request), so a moved 1st
 * delivery moves the 2nd with it. Kept here so the rule can be changed in one
 * place. Both arguments are UTC-midnight-based milliseconds.
 */
export function clampToNextDay(rawMs, todayMs) {
  if (rawMs === null || rawMs === undefined || todayMs === null || todayMs === undefined) return rawMs ?? null
  const rawDay = Math.floor(rawMs / DAY) * DAY
  return rawDay < todayMs ? todayMs + DAY : rawMs
}

/**
 * Case 1's buffer quantity, guarded: the sheet's (D - C - 1) * B, floored at 0
 * (it goes negative once DTL is within a day of SS) and capped at Req Qty
 * (above it the shares would go negative). No delivery may be negative.
 */
export function case1Buffer({ ss, dtl, perDay, reqQty }) {
  return Math.min(reqQty, Math.max(0, (ss - dtl - 1) * perDay))
}

// A remainder that is zero up to floating-point noise IS zero - otherwise a
// 1e-13 "delivery" would get a date.
const snapZero = (q) => (Math.abs(q) < 1e-9 ? 0 : q)

/**
 * The delivery schedule, from the business's NEW DELIVERY LOGIC sheet - 30 Nov
 * 2026 (second version, replacing the first of the same day).
 *
 * Terms, as the sheet names them:
 *   B  Per Day        perDay  - the same daily rate DTL is divided by
 *   C  DTL            dtl     - days the current stock lasts
 *   D  SS             ss      - safety stock in days (the SS days column)
 *   E  Delivery Freq  freq    - number of deliveries
 *   F  Req Qty        reqQty
 *   S                 startMs - the first day of the selected range
 *   T                 todayMs - today, UTC midnight of the local calendar day
 *
 *   1st by (raw) = (S + C) - D                         every case
 *   Freq 1:        1st qty = F
 *   Case 1 (C < D):  ss = (D - C - 1) * B  (guarded, see case1Buffer)
 *                    share = (F - ss) / E;  1st qty = ss + share
 *                    2nd by = ((1st qty / B) + 1st by) - D
 *   Case 2 (C = D), Case 3 (C > D):
 *                    share = F / E;  1st qty = share
 *                    2nd by = (1st qty / B) + 1st by
 *   k >= 3:          k-th by = (k-1)th qty / B + (k-1)th by   (no - D)
 *   quantities after the first: laterDeliveryQty
 *   every date shown: clampToNextDay(date, T), and every "by" on the right of
 *   these formulas is the date the delivery before was SHOWN on - so when the
 *   1st is moved to tomorrow, the 2nd is counted from tomorrow (30 Nov 2026).
 *
 * Dates are fractional days and nothing is rounded here; the table rounds for
 * display only. A delivery of quantity 0 has no date. Returns null when DTL or
 * SS is missing (the columns show a dash), otherwise
 * `{ count, deliveries: [{ n, ms, rawMs, qty }] }` - `ms` is the date shown,
 * `rawMs` the date before its own move to tomorrow.
 */
export function deliverySchedule({ startMs, todayMs = null, perDay, dtl, ss, freq, reqQty }) {
  if (dtl === null || dtl === undefined || ss === null || ss === undefined) return null
  if (startMs === null || startMs === undefined || reqQty === null || reqQty === undefined) return null

  // Blank, 0 or anything that is not a positive number counts as one delivery.
  const f = Number(freq)
  const E = Number.isFinite(f) && f >= 1 ? Math.round(f) : 1
  const F = reqQty
  // No consumption: every date from the 2nd on is "–" and its quantity 0 - the
  // behaviour this function already had, kept unchanged.
  const B = Number.isFinite(perDay) && perDay > 0 ? perDay : 0

  // 1st delivery by = (S + C) - D, the same in every case.
  const d1 = startMs + (dtl - ss) * DAY

  // Nothing to order: every quantity is 0, and no date asserts a delivery.
  if (!(F > 0)) {
    return {
      count: E,
      deliveries: Array.from({ length: E }, (_, i) => ({ n: i + 1, ms: null, rawMs: null, qty: 0 })),
    }
  }

  const shown = (rawMs, qty) => (qty > 0 ? clampToNextDay(rawMs, todayMs) : null)
  // The date the next delivery is counted from: this one's, after any move to
  // tomorrow - even for a delivery of 0, which shows no date but still has one.
  const anchor = (rawMs) => (rawMs === null ? null : clampToNextDay(rawMs, todayMs))

  if (E === 1) {
    // Delivery Freq = 1: 1st delivery qty = F.
    return { count: 1, deliveries: [{ n: 1, ms: shown(d1, F), rawMs: d1, qty: F }] }
  }

  const a1 = anchor(d1)
  let share
  let q1
  let d2Raw
  if (dtl < ss) {
    // Case 1, DTL < SS: the shortfall below the buffer is carved OUT of Req Qty.
    const buffer = case1Buffer({ ss, dtl, perDay: B, reqQty: F })
    share = (F - buffer) / E
    q1 = buffer + share
    d2Raw = B > 0 ? a1 + (q1 / B - ss) * DAY : null
  } else if (dtl === ss) {
    // Case 2, DTL = SS.
    share = F / E
    q1 = share
    d2Raw = B > 0 ? a1 + (q1 / B) * DAY : null
  } else {
    // Case 3, DTL > SS: identical to Case 2 in the sheet, kept as its own branch.
    share = F / E
    q1 = share
    d2Raw = B > 0 ? a1 + (q1 / B) * DAY : null
  }

  const out = [{ n: 1, ms: shown(d1, q1), rawMs: d1, qty: q1 }]
  let prev = out[0]
  let sum = q1
  for (let k = 2; k <= E; k++) {
    const qty = laterDeliveryQty({ k, freq: E, share, reqQty: F, earlierSum: sum })
    // k = 2 uses the case's own rule; k >= 3 = (k-1)th qty / B + (k-1)th by as moved.
    const rawMs = k === 2 ? d2Raw : B > 0 && prev.rawMs !== null ? anchor(prev.rawMs) + (prev.qty / B) * DAY : null
    const q = B > 0 ? qty : 0
    const d = { n: k, ms: rawMs === null ? null : shown(rawMs, q), rawMs, qty: q }
    out.push(d)
    prev = d
    sum += qty
  }
  return { count: E, deliveries: out }
}

/** Inclusive calendar days in the selected range - 15 Sep to 5 Nov is 52. */
export function windowDays(dateFrom, dateTo) {
  if (!dateFrom || !dateTo) return null
  const from = Date.parse(`${dateFrom}T00:00:00Z`)
  const to = Date.parse(`${dateTo}T00:00:00Z`)
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null
  return Math.round((to - from) / DAY) + 1
}

/** A finite number, or null. Guards every divisor and every date offset. */
const num = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * Every planning figure for one article.
 *
 * Returns nulls rather than NaN, Infinity or a 1970 date wherever an input is
 * missing. That is not defensive dressing: a third of the sheet's own articles
 * are on `OnDemand` or `NoNeed` and have no day count at all, plenty have no
 * delivery frequency, and an article can legibly hold no stock. Each of those
 * is a real state with a real answer, and the answer is a dash.
 */
export function planFor(row, { dateFrom, dateTo, today }) {
  const days = windowDays(dateFrom, dateTo)
  const endMs = dateTo ? Date.parse(`${dateTo}T00:00:00Z`) : null

  /*
   * The day every date is counted from: TODAY, the system date.
   *
   * Moved to the first slicer date on 16 Sep 2026 and moved back the same day.
   * The reason for moving it was that the source spreadsheet's TODAY() was
   * reported to be the slicer start; checked cell by cell, it is not. Three of
   * that sheet's four date cells - Forecasted OOS Date, Target Cover and Req
   * Date - reference TODAY() and the system date. Only its first-delivery cell
   * counts from the slicer start, and that one cell is why its OOS and its
   * first delivery sit 16 days apart on a 15-day safety stock.
   *
   * That last exception was reproduced here from 16 Sep 2026 and removed on 23
   * Sep 2026: ALL FOUR dates now count from today. The spreadsheet's quirk made
   * a deadline depend on which range you happened to be looking through.
   *
   * It is also the only anchor the arithmetic supports. DTL divides a CURRENT
   * stock balance - `WH_SOH_Now`, read on the feed's last day - and a duration
   * can only be counted from the moment the quantity was measured. Anchoring it
   * to a chosen date adds today's stock to a different day's clock: a past
   * window then reports stock running out before it was counted, and a future
   * window assumes today's stock survives untouched until the window opens.
   *
   * What this gives up, stated because it is the one real argument the other
   * way: these dates move forward every morning, so the same date range does
   * not give the same answer tomorrow. The alternative that keeps both - stable
   * dates AND a clock that matches the stock - is the inventory feed's own
   * as-of date, which is already shown in the panel heading.
   */
  const anchor = today
  // Null rather than NaN on an unparseable date: NaN would propagate into every
  // date below and reach the screen as "Invalid Date".
  const anchored = anchor ? Date.parse(`${anchor}T00:00:00Z`) : NaN
  const nowMs = Number.isFinite(anchored) ? anchored : null

  const hasTheoretical = num(row.MC_Theoretical) != null && num(row.MC_Theoretical) > 0
  const forecast = (hasTheoretical ? num(row.Component_Forecast_Qty) : null)
    ?? num(row.WH_Forecast_Unrounded) ?? num(row.WH_Constant_Forecast_Qty)
  const soh = num(row.WH_SOH_Now)
  const pending = Math.max(0, num(row.Open_PO_Qty) ?? 0)
  const outbound = num(row.Consumed_Qty)
  const ssDays = num(row.Safety_Stock_Days)
  const lead = num(row.Lead_Time_Days)
  const freq = num(row.Delivery_Freq)

  /*
   * Per-day requirement. Zero or negative forecast gives null, not zero: it is
   * the divisor for everything below, and a zero divisor is what produces the
   * Infinity that would otherwise reach the screen.
   */
  const perDay = days && forecast !== null && forecast > 0 ? forecast / days : null

  // A policy of 0 days is 0 units, whatever the rate - answered without one.
  const ssQty = ssDays === null ? null : ssDays === 0 ? 0 : perDay === null ? null : ssDays * perDay

  /*
   * Days to last, on WAREHOUSE stock plus what is already bought.
   *
   * Negative stock is a data fault, not negative cover, so it is floored at
   * zero - the warehouse cannot last a negative number of days.
   */
  const dtl = perDay === null || soh === null ? null : Math.max(0, soh + pending) / perDay

  const oosMs = dtl === null || nowMs === null ? null : nowMs + dtl * DAY

  /*
   * Target cover: the gap between running out and the end of the plan, plus the
   * buffer that has to survive it. Legitimately negative when stock outlasts
   * the window, and shown that way - it is the reader's signal that nothing
   * needs ordering. Only the quantity below is floored.
   */
  const cover =
    oosMs === null || ssDays === null || endMs === null ? null : (endMs - oosMs) / DAY + ssDays

  const reqQty = cover === null || perDay === null ? null : Math.max(0, cover * perDay)

  /*
   * When to place the order: back off the lead time and the buffer from the day
   * stock runs out. Frequently in the past on a long lead time, which is a
   * finding rather than an error - the table marks those overdue.
   */
  const reqDateMs =
    oosMs === null || lead === null || ssDays === null ? null : oosMs - (lead + ssDays) * DAY

  /*
   * Delivery one and two, held as day offsets from today and converted to dates
   * for display. The source sheet shows the offsets, and they can be negative;
   * the offset is kept on the row so the column can show the date and say the
   * offset in its tooltip.
   */
  /*
   * The delivery schedule - REPLACED 30 Nov 2026 by the business's
   * DELIVERY_DATE_LOGIC (see `deliverySchedule` above).
   *
   * What changed: the 1st delivery is now counted from the FIRST DAY OF THE
   * SELECTED RANGE (the sheet's B2), not from today - (B2 + DTL) - SS days. The
   * quantities follow the sheet's three cases (DTL < SS, = SS, > SS) rather
   * than an equal split, and each later date is the one before it plus how
   * long the delivery before it lasts at the daily rate. Req Date and Forecasted
   * OOS Date still count from today and are untouched.
   *
   * The offset kept beside each date is still measured from TODAY. Since the
   * second version of the sheet (row 26) no delivery date shown is ever before
   * today - an overdue one is moved to tomorrow - so the red "overdue" mark on
   * the delivery columns no longer fires. `D{n}_Raw_Date` keeps the unclamped
   * date for anyone who wants to flag the moved ones.
   */
  const startMs = dateFrom ? Date.parse(`${dateFrom}T00:00:00Z`) : NaN
  const schedule = deliverySchedule({
    startMs: Number.isFinite(startMs) ? startMs : null,
    todayMs: nowMs,
    perDay,
    dtl,
    ss: ssDays,
    freq,
    reqQty,
  })
  const deliveries = schedule?.deliveries ?? []
  const offsetFromToday = (ms) => (ms === null || nowMs === null ? null : (ms - nowMs) / DAY)
  const at = (n) => deliveries.find((d) => d.n === n) ?? null

  /*
   * History: from 16 to 23 Sep 2026 the 1st delivery was anchored on the first
   * day of the selected range, then on today until 30 Nov 2026, when the
   * business's sheet put it back on the range start. Consequence, stated so it
   * is not mistaken for a bug: the gap between Forecasted OOS Date (from today)
   * and the 1st delivery is SS + (today - first selected day), not exactly SS,
   * and 1st delivery by no longer equals Req Date + Lead Time unless the range
   * starts today.
   */

  /*
   * The three figures from the third screenshot.
   *
   * Total SOH is everything the warehouse has had available across the window -
   * what it still holds, what is on order, and what it has already issued.
   * New WH Forecast adds the safety buffer to the requirement, and New ACC% is
   * the ratio of the two: how much of the buffered requirement is covered. It
   * is a coverage ratio, not an accuracy score, and it can exceed 100% - which
   * is why it is not compared against the ACC% columns in Article Detail.
   */
  const totalSoh = soh === null && outbound === null ? null : (soh ?? 0) + pending + (outbound ?? 0)
  const newForecast = forecast === null ? null : forecast + (ssQty ?? 0)
  const newAcc =
    totalSoh === null || newForecast === null || newForecast <= 0 ? null : totalSoh / newForecast

  return {
    Per_Day_Qty: perDay,
    SS_Qty: ssQty,
    Plan_WH_SOH: soh,
    DTL: dtl,
    Target_Cover: cover,
    Req_Qty: reqQty,
    Req_Date: reqDateMs,
    OOS_Date: oosMs,
    // From the first selected day - see `deliverySchedule`. Blank (null) where
    // there is no schedule or no date; a 2nd slot on a frequency of 1 is 0.
    D1_Date: at(1)?.ms ?? null,
    D1_Offset: offsetFromToday(at(1)?.ms ?? null),
    D1_Qty: schedule ? at(1)?.qty ?? 0 : null,
    D2_Date: at(2)?.ms ?? null,
    D2_Offset: offsetFromToday(at(2)?.ms ?? null),
    D2_Qty: schedule ? at(2)?.qty ?? 0 : null,
    // How many deliveries this row has: Delivery Freq, read as 1 when blank or
    // invalid. Zero when there is no schedule at all.
    Delivery_Count: schedule ? schedule.count : 0,
    /*
     * Every delivery as its own three fields: D3_Date, D3_Qty, D3_Offset and so
     * on, up to whatever the frequency asks for.
     *
     * Flattened rather than left as an array because the table, the CSV and the
     * spreadsheet all read `row[key]` - a column cannot point at the third
     * element of a list. D1 and D2 are written by this loop too and carry the
     * identical values the named fields above do, so the two can never drift.
     */
    ...Object.fromEntries(
      deliveries.flatMap((d) => [
        [`D${d.n}_Date`, d.ms],
        // The unclamped date - not a column; see clampToNextDay.
        [`D${d.n}_Raw_Date`, d.rawMs],
        [`D${d.n}_Qty`, d.qty],
        [`D${d.n}_Offset`, offsetFromToday(d.ms)],
      ])
    ),
    Total_SOH: totalSoh,
    New_WH_Forecast: newForecast,
    New_ACC: newAcc,
  }
}
