import { useMemo, useState } from 'react'
import { api, fmtQty, fmtPct, downloadCsv } from '../api.js'
import { useData } from '../useData.js'
import { exportFileName } from '../exportName.js'
import { monthLabel, monthEndOf } from '../consumptionWindow.js'
import { Panel, ErrorBanner, Empty, Pill } from './ui.jsx'
import { DataTable } from './DataTable.jsx'
import { IconDownload } from './Icons.jsx'

/**
 * WHY PM AND MC THEORETICAL DIFFER - read live from MC. 24 Nov 2026, on request.
 *
 * The PM Historical Reconciliation tab says how far PM is from MC. This panel
 * says why, by rebuilding MC's theoretical from MC's own till sales and its
 * CURRENT recipes (server: insights/theoreticalDrivers.js):
 *
 *   PM accuracy                 PM against what MC booked
 *   MC current recipes          MC's own sales through MC's own recipes as they
 *                               stand today, against what MC booked
 *   recipe timing (pts)         what even MC's own current recipes cannot
 *                               reproduce: the recipe changed after the sale.
 *                               PM applies today's recipe to past months.
 *   Recipe File / sales (pts)   the rest of PM's gap: our Recipe File, the
 *                               Stop-at-PA rule, or Power BI's sales
 *
 * It reads MC's database directly, so it is fetched only when somebody asks:
 * the first read of a month takes a minute or two, then it is held for an
 * hour (fifteen minutes for the month in progress).
 */

/** The last four calendar months, ending with this one. */
function recentMonths(n = 4) {
  const now = new Date()
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    out.push(d.toISOString().slice(0, 10))
  }
  return out
}

const CAUSES = {
  changed: { label: 'Recipe changed', tone: 'amber', hint: 'MC’s current recipe disagrees with what MC booked, and the article’s recipe lines were created or changed on or after the month began. MC booked the old recipe; PM applies today’s.' },
  removed: { label: 'Removed from recipes', tone: 'amber', hint: 'MC booked it that month, but no current MC recipe sold by the brand contains it. Removed after the month.' },
  booking: { label: 'MC booking', tone: 'slate', hint: 'MC’s current recipes disagree with what MC booked, with no recipe-line change to show for it. A deleted line leaves no date, so this is unexplained from MC’s data alone.' },
  notposted: { label: 'MC never posts', tone: 'blue', hint: 'A water article. MC books none, every month, while recipes and PM carry it.' },
  file: { label: 'Recipe File / sales', tone: 'red', hint: 'PM differs from MC’s current recipes on MC’s sales more than those differ from MC’s booking: our Recipe File, the Stop-at-PA rule, or Power BI’s sales.' },
}

const pts = (a, b) => (a === null || a === undefined || b === null || b === undefined ? null : (a - b) * 100)
const fmtPts = (v) => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : ''}${v.toFixed(1)} pts`)
const signed = (v) => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : ''}${fmtQty(v)}`)

export function TheoreticalDrivers({ filters, ready, refreshNonce }) {
  const [asked, setAsked] = useState(false)
  const months = useMemo(() => recentMonths(4), [])
  const request = useMemo(() => {
    const { oracleRecipes: _dropped, ...rest } = filters ?? {}
    return { ...rest, months }
  }, [filters, months])
  const { data, error, loading, reload } = useData(api.theoreticalDrivers, request, {
    enabled: Boolean(ready) && asked,
    nonce: refreshNonce,
  })

  const brands = data?.brands ?? []
  const [brandPick, setBrandPick] = useState(null)
  const brand = brands.find((b) => b.brand === brandPick) ?? brands[0] ?? null
  const [monthPick, setMonthPick] = useState(null)
  const month =
    brand?.months.find((m) => m.month === monthPick) ??
    // The latest CLOSED month by default: the open one is still moving.
    [...(brand?.months ?? [])].reverse().find((m) => !m.open) ??
    brand?.months[brand.months.length - 1] ??
    null

  const monthRows = useMemo(
    () =>
      (brand?.months ?? []).map((m) => ({
        ...m,
        pmAcc: m.acc.pm,
        rbAcc: m.acc.rebuild,
        timing: m.acc.rebuildNoWater === null ? null : (1 - m.acc.rebuildNoWater) * 100,
        water: pts(m.acc.rebuildNoWater, m.acc.rebuild),
        fileEffect: pts(m.acc.rebuild, m.acc.pm),
      })),
    [brand]
  )

  const monthColumns = [
    {
      key: 'month',
      label: 'Month',
      required: true,
      autoWidth: true,
      render: (v, r) => (
        <strong>
          {monthLabel(v)}
          {r.open ? ' (to date)' : ''}
        </strong>
      ),
    },
    { key: 'mcTotal', label: 'MC booked', num: true, autoWidth: true, render: fmtQty, hint: 'MC’s theoretical as booked: −SUM(DAILYTOTALS.DAY_QTYSOLD), catering excluded.' },
    { key: 'pmAcc', label: 'PM accuracy', num: true, autoWidth: true, strong: true, render: (v) => fmtPct(v), hint: '1 − Σ|PM − MC| ÷ ΣMC over the brand’s articles. PM is this page’s own Stop-at-PA figure.' },
    { key: 'rbAcc', label: 'MC current recipes', num: true, autoWidth: true, render: (v) => fmtPct(v), hint: 'MC’s own till sales through MC’s CURRENT recipes, against what MC booked. Below 100% means MC’s recipes have changed since.' },
    { key: 'timing', label: 'Recipe timing', num: true, autoWidth: true, strong: true, render: (v) => (v === null ? '–' : `${v.toFixed(1)} pts`), hint: 'Points of accuracy lost because recipes changed after the sale - what even MC’s own current recipes cannot reproduce (water left out). Only dated recipes can remove this.' },
    { key: 'fileEffect', label: 'Recipe File / sales', num: true, autoWidth: true, render: fmtPts, hint: 'PM accuracy minus the current-recipes accuracy: what our Recipe File, Stop-at-PA and Power BI’s sales add or remove. Negative is a loss.' },
    { key: 'water', label: 'Water', num: true, autoWidth: true, render: fmtPts, hint: 'Points the current-recipe figure gains when the water articles MC never posts are left out.' },
    {
      key: 'postingRatio',
      label: 'MC posting check',
      num: true,
      autoWidth: true,
      hint: 'MC’s booking over what its own sales and current recipes explain. Near ×1.0 is normal; far from it is MC’s posting, not a recipe (September 2026 read about ×2).',
      render: (v) =>
        v === null || v === undefined ? (
          '–'
        ) : v > 1.4 || v < 0.7 ? (
          <Pill tone="red">×{v.toFixed(2)} check MC</Pill>
        ) : (
          `×${v.toFixed(2)}`
        ),
    },
  ]

  const articleColumns = [
    { key: 'article', label: 'Article', required: true, autoWidth: true },
    { key: 'name', label: 'Name' },
    { key: 'mc', label: 'MC booked', num: true, autoWidth: true, total: 'sum', renderTotal: fmtQty, render: fmtQty },
    { key: 'pm', label: 'PM', num: true, autoWidth: true, total: 'sum', renderTotal: fmtQty, render: fmtQty },
    { key: 'rebuild', label: 'MC current recipes', num: true, autoWidth: true, total: 'sum', renderTotal: fmtQty, render: fmtQty, hint: 'MC’s till sales through MC’s current recipes.' },
    { key: 'diff', label: 'PM − MC', num: true, autoWidth: true, strong: true, total: 'sum', renderTotal: signed, render: signed },
    { key: 'timing', label: 'Recipe timing', num: true, autoWidth: true, total: 'sum', renderTotal: signed, render: signed, hint: 'MC current recipes − MC booked: the part of the gap that comes from recipes changing after the sale.' },
    { key: 'file', label: 'Recipe File / sales', num: true, autoWidth: true, total: 'sum', renderTotal: signed, render: signed, hint: 'PM − MC current recipes: the part from our Recipe File, Stop-at-PA or Power BI’s sales.' },
    {
      key: 'kind',
      label: 'Cause',
      autoWidth: true,
      render: (v, r) => {
        const c = CAUSES[v]
        if (!c) return '–'
        return (
          <span title={c.hint}>
            <Pill tone={c.tone}>{c.label}</Pill>
            {v === 'changed' && r.since ? <span className="muted"> {r.since}</span> : null}
          </span>
        )
      },
    },
    { key: 'lastChange', label: 'Recipe lines last changed', autoWidth: true, render: (v, r) => (v ? `${v} (${r.lines} lines)` : r.lines ? `${r.lines} lines` : 'In no active recipe') },
    { key: 'plusText', label: 'Main PLUs (MC current recipes)', hint: 'The PLUs carrying the most of this article in MC’s current recipes that month.' },
  ]

  const articleRows = useMemo(
    () =>
      (month?.articles ?? []).map((a) => ({
        ...a,
        diff: a.pm === null ? null : a.pm - a.mc,
        plusText: a.plus.map((p) => `${p.plu} ${p.name} (${fmtQty(p.qty)})`).join(' · '),
      })),
    [month]
  )

  const causeShare = useMemo(() => {
    if (!month?.gapTotal) return []
    return Object.entries(month.gapByCause)
      .filter(([, v]) => v > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => ({ k, v, share: v / month.gapTotal }))
  }, [month])

  const sub = `Rebuilds MC’s theoretical from MC’s own till sales and its CURRENT recipes, read live from MC’s database, to split PM’s gap into what changed in MC’s recipes after the sale (recipe timing — PM applies today’s recipe to past months) and what comes from our Recipe File, the Stop-at-PA rule or Power BI’s sales. ${months.length} calendar months, ${monthLabel(months[0])} to ${monthLabel(months[months.length - 1])}; catering excluded as on the rest of the page.`

  const exportRows = () => {
    if (!brand || !month) return
    downloadCsv(
      exportFileName(`PM vs MC why they differ ${brand.brand}`, { dateFrom: month.month, dateTo: monthEndOf(month.month) }),
      articleRows.map((r) => ({
        ...r,
        cause: CAUSES[r.kind]?.label ?? r.kind,
        plus: r.plusText,
      })),
      [
        { key: 'article', label: 'Article' },
        { key: 'name', label: 'Name' },
        { key: 'mc', label: 'MC booked' },
        { key: 'pm', label: 'PM theoretical' },
        { key: 'rebuild', label: 'MC current recipes' },
        { key: 'diff', label: 'PM - MC' },
        { key: 'timing', label: 'Recipe timing (MC current recipes - MC booked)' },
        { key: 'file', label: 'Recipe File / sales (PM - MC current recipes)' },
        { key: 'cause', label: 'Cause' },
        { key: 'since', label: 'Recipe change date' },
        { key: 'lastChange', label: 'Recipe lines last changed' },
        { key: 'lines', label: 'Active recipe lines' },
        { key: 'plus', label: 'Main PLUs' },
      ],
      [
        ['Brand', brand.brand],
        ['Month', monthLabel(month.month)],
        ['Read', data?.generatedAt ?? ''],
        ['MC booked', 'MC theoretical as posted: -SUM(DAILYTOTALS.DAY_QTYSOLD), catering excluded.'],
        ['MC current recipes', 'MC till sales (HIS_BONIER) x product links (PRODUKT) x MC recipe explosion as it stands today (REC_EXPLOSION, posted lines REX_MIS = 1).'],
        ['Rows', `The ${articleRows.length} articles furthest apart, by |PM - MC|.`],
      ]
    )
  }

  return (
    <Panel
      title="Why PM and MC theoretical differ — live from MC"
      count={brand && month ? articleRows.length : undefined}
      sub={sub}
      busy={asked && loading}
      tools={
        <>
          {brands.length > 1 && (
            <div className="alvr__views" role="tablist" aria-label="Brand">
              {brands.map((b) => (
                <button
                  key={b.brand}
                  type="button"
                  role="tab"
                  aria-selected={brand?.brand === b.brand}
                  className={`alvr__view${brand?.brand === b.brand ? ' alvr__view--on' : ''}`}
                  onClick={() => setBrandPick(b.brand)}
                >
                  {b.brand}
                </button>
              ))}
            </div>
          )}
          {asked ? (
            <button type="button" className="btn" disabled={!articleRows.length} onClick={exportRows}>
              <IconDownload size={12} />
              CSV
            </button>
          ) : null}
        </>
      }
    >
      {!asked ? (
        <Empty title="Read from MC to see why the two theoreticals differ">
          This reads MC’s database directly — till sales, product links and MC’s current recipes —
          so it runs only when asked. The first read takes a minute or two; it is then held for an
          hour.{' '}
          <button type="button" className="btn btn--on" onClick={() => setAsked(true)}>
            Read from MC
          </button>
        </Empty>
      ) : error ? (
        <ErrorBanner error={error} onRetry={reload} />
      ) : !data ? (
        <Empty title="Reading from MC…">
          Till sales, product links and recipes for each brand and month. The first read takes a
          minute or two.
        </Empty>
      ) : data.configured === false ? (
        <Empty title="MC’s database is not connected yet">
          Add {data.missing.join(', ')} to the server’s .env (and MC_ORACLE_SCHEMA if the tables are
          not in MCDATA), then restart the server.
        </Empty>
      ) : !brand ? (
        <Empty title="No brand on screen could be read from MC">
          {data.unplaced?.length ? `No KST MAP outlet for: ${data.unplaced.join(', ')}. ` : ''}
          {data.failed?.length ? `Could not be read: ${data.failed.map((f) => `${f.brand} (${f.error})`).join('; ')}.` : ''}
        </Empty>
      ) : (
        <div style={{ display: 'grid', gap: 'var(--s4)', padding: 'var(--s4)' }}>
          {!brand.pmAvailable && (
            <p className="muted">PM’s figure could not be read for {brand.brand}; only MC’s own split is shown.</p>
          )}
          {data.failed?.length ? (
            <p className="muted">Could not be read: {data.failed.map((f) => f.brand).join(', ')}.</p>
          ) : null}
          <DataTable
            tableId="mc-drivers-months"
            columns={monthColumns}
            rows={monthRows}
            searchable={false}
            paginate={false}
            onRowClick={(r) => setMonthPick(r.month)}
          />

          <div className="alvr__views" role="tablist" aria-label="Month">
            {brand.months.map((m) => (
              <button
                key={m.month}
                type="button"
                role="tab"
                aria-selected={month?.month === m.month}
                className={`alvr__view${month?.month === m.month ? ' alvr__view--on' : ''}`}
                onClick={() => setMonthPick(m.month)}
              >
                {monthLabel(m.month)}
                {m.open ? ' (to date)' : ''}
              </button>
            ))}
          </div>

          {month && causeShare.length > 0 && (
            <p>
              <strong>
                {brand.brand}, {monthLabel(month.month)}: where the {fmtQty(month.gapTotal)} units of
                gap come from —{' '}
              </strong>
              {causeShare.map((c, i) => (
                <span key={c.k} title={CAUSES[c.k]?.hint}>
                  {i ? ' · ' : ''}
                  {CAUSES[c.k]?.label ?? c.k} {fmtPct(c.share, 0)}
                </span>
              ))}
            </p>
          )}

          <DataTable
            tableId="mc-drivers-articles"
            columns={articleColumns}
            rows={articleRows}
            totals
            searchPlaceholder="Search article, name or PLU…"
          />
          <p className="muted">
            Read {data.generatedAt ? new Date(data.generatedAt).toLocaleString() : ''}. “Recipe
            changed” is inferred from MC’s recipe-line dates; a deleted recipe line leaves no date
            in MC, so a removal shows as “Removed from recipes” or “MC booking”.
          </p>
        </div>
      )}
    </Panel>
  )
}
