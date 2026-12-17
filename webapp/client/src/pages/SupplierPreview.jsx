import { useCallback, useMemo, useState } from 'react'
import { api, fmtQty } from '../api.js'
import { useData } from '../useData.js'
import { Panel, ErrorBanner, ChartSkeleton, Empty } from '../components/ui.jsx'
import { DataTable } from '../components/DataTable.jsx'

/**
 * SUPPLIER PREVIEW — 16 Dec 2026.
 *
 * Shows exactly what the Supplier System receives from the v2 integration
 * endpoint: article-level forecast, freeze status, and optional brand
 * breakdown. Session-authenticated. Freeze action is admin-only.
 */

const thisMonth = () => {
  const d = new Date()
  d.setMonth(d.getMonth() + 1)
  return d.toISOString().slice(0, 7)
}

export function SupplierPreview({ onLoaded, isAdmin }) {
  const [month, setMonth] = useState(thisMonth)
  const [search, setSearch] = useState('')
  const [showBrands, setShowBrands] = useState(false)
  const [expanded, setExpanded] = useState(null)
  const [freezing, setFreezing] = useState(false)
  const [freezeResult, setFreezeResult] = useState(null)

  const fetcher = useCallback(
    () => api.supplierPreview(month, { breakdown: showBrands ? 'brand' : '' }),
    [month, showBrands]
  )
  const cacheKey = useMemo(() => ({ month, showBrands }), [month, showBrands])
  const { data, error, loading, reload } = useData(fetcher, cacheKey, {
    enabled: !!month,
    onLoaded,
  })

  const meta = data?.meta
  const rawRows = data?.rows ?? []

  const rows = useMemo(() => {
    if (!search.trim()) return rawRows
    const q = search.trim().toLowerCase()
    return rawRows.filter(
      (r) =>
        String(r.article_number).toLowerCase().includes(q) ||
        String(r.article).toLowerCase().includes(q)
    )
  }, [rawRows, search])

  const columns = useMemo(
    () => [
      { key: 'article_number', label: 'Article', width: 120, mono: true },
      { key: 'article', label: 'Description', autoWidth: true },
      {
        key: 'forecast_qty',
        label: 'Forecast Qty',
        num: true,
        width: 130,
        total: 'sum',
        render: fmtQty,
        renderTotal: fmtQty,
        hint: 'Live Final Forecast quantity from the v2 endpoint.',
      },
      {
        key: 'order_qty',
        label: 'Order Qty',
        num: true,
        strong: true,
        width: 130,
        total: 'sum',
        render: (v) => (v === null ? '–' : fmtQty(v)),
        renderTotal: (v) => (v === null ? '–' : fmtQty(v)),
        hint: 'Official frozen quantity. Null until the month is frozen.',
      },
      {
        key: 'order_status',
        label: 'Status',
        width: 100,
        render: (v) => {
          const cls =
            v === 'frozen'
              ? 'badge badge--blue'
              : v === 'revised'
                ? 'badge badge--amber'
                : 'badge badge--dim'
          return <span className={cls}>{v === 'not_frozen' ? 'Live' : v}</span>
        },
      },
      { key: 'unit', label: 'Unit', width: 70 },
      {
        key: 'basis',
        label: 'Basis',
        width: 100,
        render: (v) => (v === 'product_mix' ? 'PM' : v === 'nr_brand' ? 'NR' : v === 'warehouse' ? 'WH' : v),
      },
      {
        key: 'incomplete',
        label: 'Inc.',
        width: 50,
        render: (v) => (v ? '⚠' : ''),
        hint: 'Data completeness: ⚠ means not all brands have a figure.',
      },
      {
        key: 'frozen_at',
        label: 'Frozen',
        width: 140,
        render: (v) => v ?? '–',
      },
    ],
    []
  )

  const toggleExpand = (articleNumber) => {
    setExpanded((prev) => (prev === articleNumber ? null : articleNumber))
  }

  const handleFreeze = async () => {
    if (!month || freezing) return
    const confirmed = window.confirm(
      `Freeze the forecast for ${month}?\n\n` +
        `This will capture the current live forecast as the official Procurement quantity. ` +
        `The frozen order_qty cannot be changed except by an explicit revision.\n\n` +
        `Articles: ${rawRows.length}\n` +
        `Incomplete: ${rawRows.filter((r) => r.incomplete).length}`
    )
    if (!confirmed) return
    setFreezing(true)
    setFreezeResult(null)
    try {
      const result = await api.admin.freezeExecute(month)
      setFreezeResult(result)
      reload()
    } catch (err) {
      setFreezeResult({ error: err.message })
    } finally {
      setFreezing(false)
    }
  }

  if (error) return <ErrorBanner error={error} onRetry={reload} />

  return (
    <>
      <div className="planfx__bar">
        <label className="planfx__field" htmlFor="sp-month">
          <span>Procurement month</span>
          <input
            id="sp-month"
            type="month"
            className="field__input"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
          />
        </label>

        <label className="planfx__field" htmlFor="sp-search">
          <span>Search</span>
          <input
            id="sp-search"
            type="text"
            className="field__input"
            placeholder="Article number or name…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ minWidth: 200 }}
          />
        </label>

        <label className="planfx__field" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <input
            type="checkbox"
            checked={showBrands}
            onChange={(e) => setShowBrands(e.target.checked)}
          />
          <span>Brand breakdown</span>
        </label>

        <div className="planfx__spacer" />

        {meta && (
          <div style={{ alignSelf: 'flex-end', fontSize: 12, opacity: 0.7 }}>
            {meta.article_count} articles
            {meta.frozen ? ` · Frozen ${meta.frozen_at?.slice(0, 16)}` : ' · Not frozen'}
          </div>
        )}
      </div>

      {isAdmin && !loading && rawRows.length > 0 && !meta?.frozen && (
        <div style={{ padding: '8px 0', display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            type="button"
            className="btn btn--primary"
            disabled={freezing || rawRows.some((r) => r.incomplete)}
            onClick={handleFreeze}
          >
            {freezing ? 'Freezing…' : `Freeze ${month}`}
          </button>
          {rawRows.some((r) => r.incomplete) && (
            <span style={{ fontSize: 12, color: 'var(--danger)' }}>
              Cannot freeze: {rawRows.filter((r) => r.incomplete).length} article(s) have incomplete forecasts
            </span>
          )}
          {freezeResult?.error && (
            <span style={{ fontSize: 12, color: 'var(--danger)' }}>{freezeResult.error}</span>
          )}
          {freezeResult?.alreadyFrozen && (
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>Already frozen</span>
          )}
        </div>
      )}

      {freezeResult?.frozen && (
        <div style={{ padding: '8px 12px', background: 'var(--success-bg, #e6f4ea)', borderRadius: 6, marginBottom: 8, fontSize: 13 }}>
          Frozen {freezeResult.month}: {freezeResult.articles} articles captured at {freezeResult.frozenAt}
        </div>
      )}

      {loading && !rawRows.length ? (
        <ChartSkeleton />
      ) : !rawRows.length ? (
        <Empty>No forecast data for {month}</Empty>
      ) : (
        <Panel>
          <DataTable
            columns={columns}
            rows={rows}
            initialSort={{ key: 'forecast_qty', dir: 'desc' }}
            totals
            onRowClick={showBrands ? (row) => toggleExpand(row.article_number) : undefined}
          />
          {showBrands && expanded && (
            <BrandBreakdown
              brands={rows.find((r) => r.article_number === expanded)?.brands}
              article={expanded}
              onClose={() => setExpanded(null)}
            />
          )}
        </Panel>
      )}
    </>
  )
}

function BrandBreakdown({ brands, article, onClose }) {
  if (!brands?.length) return null
  return (
    <div style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <strong>Brand breakdown — {article}</strong>
        <button type="button" className="btn btn--sm" onClick={onClose}>Close</button>
      </div>
    <table className="sub-table" style={{ marginLeft: 0, marginBottom: 8 }}>
      <thead>
        <tr>
          <th>Brand</th>
          <th style={{ textAlign: 'right' }}>Qty</th>
          <th>Basis</th>
          <th>Recipe</th>
          <th>MC Month</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {brands.map((b) => (
          <tr key={b.brand}>
            <td>{b.brand}</td>
            <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
              {b.forecast_qty === null ? '–' : fmtQty(b.forecast_qty)}
            </td>
            <td>{b.basis === 'product_mix' ? 'PM' : b.basis === 'nr_brand' ? 'NR' : b.basis === 'warehouse' ? 'WH' : b.basis ?? '–'}</td>
            <td>{b.recipe_brand ? 'Yes' : 'No'}</td>
            <td>{b.mc_decision_month ?? '–'}</td>
            <td>{b.status ?? '–'}</td>
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  )
}
