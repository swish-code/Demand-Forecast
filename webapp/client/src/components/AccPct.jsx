import { fmtPct } from '../api.js'
import { directionWords } from '../accuracy.js'

/**
 * An accuracy % with its direction beside it - the app-wide convention (see
 * accuracy.js). `+90.0% ↑` was an over-forecast, `−90.0% ↓` an under-forecast:
 * the sign before the number, the arrow after it (3 Dec 2026, on request). Red for over and blue for under (3 Dec 2026, on request; classes in theme.css). Was amber, the colour the variance
 * columns already use (`.pos` / `.neg`).
 *
 *   value      the closeness score (0.9 = 90%)
 *   dir        'over' | 'under' | 'exact' | null
 *   words      { over, under } labels for the tooltip, when the forecast-like
 *              side is not a forecast (e.g. MC theoretical)
 */
export default function AccPct({ value, dir, digits = 1, title, words, extra = null }) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return <span className="muted">–</span>
  const said = directionWords(dir, words)
  const tip = [title, said].filter(Boolean).join('\n') || undefined
  return (
    <span title={tip} style={{ whiteSpace: 'nowrap' }}>
      {/* The sign before the number, the arrow after it (3 Dec 2026, on request). */}
      {dir === 'over' ? <span className="acc-over" aria-label="over">+</span> : dir === 'under' ? <span className="acc-under" aria-label="under">−</span> : null}
      {fmtPct(value, digits)}
      {dir === 'over' ? <span className="acc-over"> ↑</span> : dir === 'under' ? <span className="acc-under"> ↓</span> : null}
      {extra}
    </span>
  )
}

/** For places that need a string (CSV, text): "+90.0% ↑". */
export const accText = (value, dir, digits = 1) =>
  value === null || value === undefined ? '–' : `${dir === 'over' ? '+' : dir === 'under' ? '−' : ''}${fmtPct(value, digits)}${dir === 'over' ? ' ↑' : dir === 'under' ? ' ↓' : ''}`
