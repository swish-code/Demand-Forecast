import { useMemo, useState } from 'react'
import { api, fmtQty } from '../api.js'
import { useData } from '../useData.js'
import { Panel, ErrorBanner, ChartSkeleton, Empty } from '../components/ui.jsx'
import { DataTable } from '../components/DataTable.jsx'
import { IconDownload } from '../components/Icons.jsx'
import AccPct from '../components/AccPct.jsx'
import { closeness, direction, weightedCloseness } from '../accuracy.js'
import { downloadXlsx, S } from '../xlsx.js'

/*
 * STORE SUPPLY & FORECAST - 3 Dec 2026, on request.
 *
 * One store-level workspace on the page's own Brand, Location and Date filters
 * (the location list is already the account's granted stores):
 *
 *   1. Products   per store per PLU: Forecast qty, Actual qty, ACC%
 *   2. Articles   per store per article, two tabs:
 *        Recipe      PA and RAW articles from the recipe forecast
 *        Non-recipe  articles no recipe names, forecast from consumption
 *
 * Actual qty, Consumption and ACC% only exist once a window has finished, so a
 * window reaching into the future shows the forecast columns alone.
 * Server: server/insights/storeWorkspace.js.
 */

/** ACC% for a row: 1 − |Forecast − Reference| ÷ Reference, with its direction. */
const accOf = (f, ref) => ({ acc: closeness(f, ref), dir: direction(f, ref) })

/**
 * The WEIGHTED total (3 Dec 2026, on request): 1 − Σ|Forecast − Reference| ÷
 * Σ Reference over the scored rows - each row counts by its own volume. The
 * arrow is Σ Forecast against Σ Reference.
 */
const weightedAcc = (list) => weightedCloseness(list.filter((r) => r.acc !== null && r.acc !== undefined).map((r) => ({ f: r.forecast, r: r.ref })))

const accTotal = (t) => (t ? <AccPct value={t.value} dir={t.direction} title={`Weighted by volume over ${t.count} rows`} /> : '–')
const accTone = (v) => (v >= 0.95 ? 'good' : v >= 0.85 ? 'fair' : 'poor')
const accCell = (v, r) =>
  v === null || v === undefined ? (
    <span className="muted">–</span>
  ) : (
    <span className={`sws-pill sws-pill--${accTone(v)}`}>
      <AccPct value={v} dir={r.dir} />
    </span>
  )
const qtyOrDash = (v) => (v === null || v === undefined ? <span className="muted">–</span> : fmtQty(v))
const sumKey = (key) => (list) => {
  let s = 0
  let any = false
  for (const r of list) {
    if (r[key] === null || r[key] === undefined) continue
    s += Number(r[key]) || 0
    any = true
  }
  return any ? s : null
}

const TABS = [
  { id: 'recipe', label: 'Recipe', sub: 'PA and RAW articles from the recipe forecast for the store' },
  { id: 'nonrecipe', label: 'Non-recipe', sub: 'Articles no recipe names, forecast from the store’s own consumption against its sales' },
]

export function StoreSupply({ filters, ready, refreshNonce, onLoaded }) {
  const [tab, setTab] = useState('recipe')
  // Node type filter on the Articles level table (5 Dec 2026): All, PA, RAW or PREP.
  const [nodeType, setNodeType] = useState('all')

  const products = useData(api.storeProducts, filters, { enabled: ready, nonce: refreshNonce, onLoaded })
  const articleReq = useMemo(() => ({ ...filters, kind: tab }), [filters, tab])
  const articles = useData(api.storeArticles, articleReq, { enabled: ready, nonce: refreshNonce })

  const past = Boolean(products.data?.past)
  const pRows = useMemo(
    () =>
      (products.data?.rows ?? []).map((r) => ({
        ...r,
        ref: r.actual,
        ...(past ? accOf(r.forecast, r.actual) : { acc: null, dir: null }),
      })),
    [products.data, past]
  )
  const aPast = Boolean(articles.data?.past)
  const aRows = useMemo(
    () =>
      (articles.data?.rows ?? []).map((r) => {
        // Recipe: against Actual qty. Non-recipe has no actual qty: against Consumption.
        const ref = tab === 'recipe' ? r.actual : r.consumption
        return { ...r, ref, ...(aPast ? accOf(r.forecast, ref) : { acc: null, dir: null }) }
      })
        .filter((r) => nodeType === 'all' || String(r.itemType ?? '').toUpperCase() === nodeType),
    [articles.data, aPast, tab, nodeType]
  )

  const productColumns = useMemo(() => {
    const cols = [
      { key: 'costCenter', label: 'Cost Center', autoWidth: true, render: (v) => <span className="sws-cc">{v}</span> },
      { key: 'plu', label: 'PLU', width: 110, mono: true },
      { key: 'name', label: 'Product Name', autoWidth: true },
      { key: 'forecast', label: 'Forecast Qty', num: true, strong: true, autoWidth: true, total: 'sum', render: fmtQty, renderTotal: fmtQty },
    ]
    if (past) {
      cols.push(
        { key: 'actual', label: 'Actual Qty', num: true, autoWidth: true, total: 'sum', render: qtyOrDash, renderTotal: fmtQty },
        {
          key: 'acc',
          label: 'ACC%',
          num: true,
          autoWidth: true,
          hint: '1 − |Actual − Forecast| ÷ Actual. + ↑ forecast above actual (over), − ↓ below (under). The total is weighted by volume: 1 − Σ|Actual − Forecast| ÷ Σ Actual.',
          render: accCell,
          total: weightedAcc,
          renderTotal: accTotal,
        }
      )
    }
    return cols
  }, [past])

  const articleColumns = useMemo(() => {
    const cols = [
      { key: 'costCenter', label: 'Cost Center', autoWidth: true, render: (v) => <span className="sws-cc">{v}</span> },
      { key: 'itemType', label: 'Item Type', width: 100 },
      { key: 'item', label: 'Item Number', width: 120, mono: true },
      { key: 'name', label: 'Item Name', autoWidth: true },
      {
        key: 'forecast',
        label: tab === 'recipe' ? 'Forecast Qty' : 'Non-Recipe Forecast Qty',
        num: true,
        strong: true,
        autoWidth: true,
        total: sumKey('forecast'),
        renderTotal: qtyOrDash,
        hint:
          tab === 'recipe'
            ? 'The store’s product forecast through the recipe, stopped at prepared (PA) articles.'
            : 'For each of the six completed months before the window: the store’s consumption ÷ its actual sales (KWD), weighted 5/10/10/15/25/35% oldest to latest, × the store’s forecast sales for the window. “Insufficient History” with fewer than three usable months.',
        render: (v, r) =>
          v === null || v === undefined ? <span className="muted">{r.forecastStatus ?? '–'}</span> : fmtQty(v),
      },
    ]
    if (aPast) {
      if (tab === 'recipe') {
        cols.push({
          key: 'actual',
          label: 'Actual Qty',
          num: true,
          autoWidth: true,
          hint: 'The store’s actual till units through the same recipe file.',
          total: sumKey('actual'),
          render: qtyOrDash,
          renderTotal: qtyOrDash,
        })
      }
      cols.push(
        {
          key: 'consumption',
          label: 'Consumption',
          num: true,
          autoWidth: true,
          hint: 'What the store actually used: MC’s closed monthly stock count at this store. Whole months only; blank until MC has closed the month.',
          total: sumKey('consumption'),
          render: qtyOrDash,
          renderTotal: qtyOrDash,
        },
        {
          key: 'acc',
          label: 'ACC%',
          num: true,
          autoWidth: true,
          hint:
            tab === 'recipe'
              ? '1 − |Actual − Forecast| ÷ Actual. + ↑ over, − ↓ under. The total is weighted by volume: 1 − Σ|Actual − Forecast| ÷ Σ Actual.'
              : '1 − |Consumption − Forecast| ÷ Consumption (a non-recipe article has no actual qty). + ↑ over, − ↓ under. The total is weighted by volume: 1 − Σ|Consumption − Forecast| ÷ Σ Consumption.',
          render: accCell,
          total: weightedAcc,
          renderTotal: accTotal,
        }
      )
    }
    return cols
  }, [tab, aPast])

  const busy = !ready || products.loading
  /** Export to Excel: the columns on screen, quantities and % as numbers. */
  const excel = (name, sheetName, rows, cols) =>
    downloadXlsx(name, [
      {
        name: sheetName,
        rows: [
          cols.map((c) => ({ v: c.label, s: S.HEAD })),
          ...rows.map((r) =>
            cols.map((c) => {
              const v = r[c.key]
              if (v === null || v === undefined || v === '') return null
              if (c.key === 'acc') return { v: Number(v), s: S.PCT }
              return c.num && Number.isFinite(Number(v)) ? { v: Number(v), s: S.RATE } : { v: String(v), s: S.PLAIN }
            })
          ),
        ],
        freeze: 1,
        widths: cols.map((c) => (c.num ? 16 : 34)),
      },
    ])

  if (products.error) return <ErrorBanner error={products.error} onRetry={products.reload} />

  return (
    <div className="sws">
      <Panel
        busy={busy}
        title="Menu Item level"
        count={busy ? undefined : `${pRows.length.toLocaleString()} rows`}
        sub={past ? 'Forecast vs actual per store and product' : 'What the forecast asks for, per store and product'}
        flush
        tools={
          <button type="button" className="btn" disabled={!pRows.length} onClick={() => excel('Store menu item level.xlsx', 'Menu Item level', pRows, productColumns)}>
            <IconDownload size={12} />
            Export to Excel
          </button>
        }
      >
        {busy && !pRows.length ? (
          <div style={{ padding: 16 }}>
            <ChartSkeleton height={320} />
          </div>
        ) : !pRows.length ? (
          <Empty title="No product forecast">No store in this selection has a product forecast for these dates.</Empty>
        ) : (
          <DataTable tableId="store-products" columns={productColumns} rows={pRows} totals searchable initialSort={{ key: 'forecast', dir: 'desc' }} maxHeight="55vh" />
        )}
      </Panel>

      <Panel
        busy={articles.loading}
        title="Articles level"
        count={articles.loading ? undefined : `${aRows.length.toLocaleString()} rows`}
        sub={TABS.find((t) => t.id === tab)?.sub}
        flush
        tools={
          <button
            type="button"
            className="btn"
            disabled={!aRows.length}
            onClick={() => excel(`Store articles level - ${tab === 'recipe' ? 'recipe' : 'non-recipe'}.xlsx`, tab === 'recipe' ? 'Recipe' : 'Non-recipe', aRows, articleColumns)}
          >
            <IconDownload size={12} />
            Export to Excel
          </button>
        }
      >
        <div className="sws-tabs" role="tablist" aria-label="Article type">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={`sws-tab sws-tab--${t.id}${tab === t.id ? ' sws-tab--on' : ''}`}
              onClick={() => setTab(t.id)}
            >
              {t.label}
            </button>
          ))}
          <label className="tgroup" style={{ marginLeft: 12 }}>
            <span title="Show only prepared (PA), raw (RAW) or prep-step (PREP) articles.">Node type</span>
            <select value={nodeType} onChange={(e) => setNodeType(e.target.value)}>
              <option value="all">All</option>
              <option value="PA">PA</option>
              <option value="RAW">RAW</option>
              <option value="PREP">PREP</option>
            </select>
          </label>
        </div>
        {articles.error ? (
          <ErrorBanner error={articles.error} onRetry={articles.reload} />
        ) : articles.loading && !aRows.length ? (
          <div style={{ padding: 16 }}>
            <ChartSkeleton height={320} />
          </div>
        ) : !aRows.length ? (
          <Empty title="No articles">
            {nodeType === 'PREP'
              ? 'Prep steps have no article number, so the forecast carries their raw ingredients (RAW) instead of the PREP step itself.'
              : `No ${nodeType === 'all' ? '' : `${nodeType} `}${tab === 'recipe' ? 'recipe' : 'non-recipe'} articles for this selection and these dates.`}
          </Empty>
        ) : (
          <DataTable tableId={`store-articles-${tab}`} columns={articleColumns} rows={aRows} totals searchable initialSort={{ key: 'forecast', dir: 'desc' }} maxHeight="60vh" />
        )}
      </Panel>
    </div>
  )
}

export default StoreSupply
