/**
 * ONE ACCURACY CONVENTION FOR THE WHOLE APP - 3 Dec 2026, on request.
 *
 *   1. Every accuracy % is a CLOSENESS score: 100% is exact, and missing by
 *      10% either way reads about 90%. Each metric keeps its own formula
 *      (1 − |F − R| ÷ R, or ÷ the larger of the two); only the display and the
 *      totals are standardised here.
 *   2. The direction is shown beside it, never folded into the number:
 *        + ↑  the forecast (or the forecast-like side) was ABOVE the reference
 *        − ↓  it was BELOW
 *      `direction()` decides it; `<AccPct>` (components/AccPct.jsx) draws it.
 *   3. Totals are WEIGHTED by business volume, recomputed from the quantities
 *      rather than averaged from percentages:
 *        total = 1 − Σ|F − R| ÷ Σ D     D = each row's own denominator
 *      which is exactly the volume-weighted mean of the row scores, weighted
 *      by D. A low-volume article moves it by its own volume and no more. The
 *      total's direction is the sign of Σ(F − R).
 *
 * Rows a metric does not score (reference zero, negative or missing) are left
 * out of the totals as they are left out of the rows - never read as zero.
 */

/** Below this, two quantities are the same for direction purposes. */
const EPS = 1e-9

const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null)

/** 'over' | 'under' | 'exact' | null - which side of the reference the forecast fell. */
export function direction(forecast, reference) {
  const f = num(forecast)
  const r = num(reference)
  if (f === null || r === null) return null
  const d = f - r
  const scale = Math.max(1, Math.abs(r))
  if (Math.abs(d) <= EPS * scale) return 'exact'
  return d > 0 ? 'over' : 'under'
}

/** The row score, 1 − |F − R| ÷ R. Null where R is not above zero. */
export function closeness(forecast, reference) {
  const f = num(forecast)
  const r = num(reference)
  if (f === null || r === null || !(r > 0)) return null
  return 1 - Math.abs(f - r) / r
}

/** The row score, 1 − |F − R| ÷ max(F, R). Null where the larger is not above zero. */
export function closenessMax(forecast, reference) {
  const f = num(forecast)
  const r = num(reference)
  if (f === null || r === null) return null
  const m = Math.max(f, r)
  if (!(m > 0)) return null
  return 1 - Math.abs(f - r) / m
}

/**
 * The weighted total over [{ f, r }] pairs:
 *   1 − Σ|F − R| ÷ Σ D,   D = R  (basis 'reference')  or  max(F, R)  (basis 'max')
 * Pairs the row score would not score are skipped, so the total and the rows
 * always cover the same records.
 *
 * -> { value, direction, count, forecast, reference } | null
 */
export function weightedCloseness(pairs, { basis = 'reference' } = {}) {
  let gap = 0
  let den = 0
  let fSum = 0
  let rSum = 0
  let count = 0
  for (const p of pairs ?? []) {
    const f = num(p?.f)
    const r = num(p?.r)
    if (f === null || r === null) continue
    const d = basis === 'max' ? Math.max(f, r) : r
    if (!(d > 0)) continue
    gap += Math.abs(f - r)
    den += d
    fSum += f
    rSum += r
    count += 1
  }
  if (!count || !(den > 0)) return null
  return { value: 1 - gap / den, direction: direction(fSum, rSum), count, forecast: fSum, reference: rSum }
}

/**
 * A volume-weighted mean of row scores, for metrics whose row score is not a
 * pure function of two quantities (the warehouse stock rule sets a covered row
 * to 100%). One record per `keyOf(row)`; weight floored at zero.
 *
 * -> { value, count, weight } | null
 */
export function weightedMean(rows, scoreOf, weightOf, keyOf = null) {
  const seen = keyOf ? new Set() : null
  let sum = 0
  let total = 0
  let count = 0
  for (const row of rows ?? []) {
    const s = num(scoreOf(row))
    if (s === null) continue
    if (seen) {
      const k = keyOf(row)
      if (!k || seen.has(k)) continue
      seen.add(k)
    }
    const w = Math.max(0, num(weightOf(row)) ?? 0)
    sum += s * w
    total += w
    count += 1
  }
  if (!(total > 0)) return null
  return { value: sum / total, count, weight: total }
}

/** The words for a direction, for tooltips. */
export const directionWords = (dir, { over = 'Over-forecast', under = 'Under-forecast' } = {}) =>
  dir === 'over' ? `${over} (+)` : dir === 'under' ? `${under} (−)` : dir === 'exact' ? 'Exact' : ''
