import { useMemo, useState } from 'react'
import { api, fmtQty, downloadCsv } from '../api.js'
import { exportFileName } from '../exportName.js'
import { useData } from '../useData.js'
import { Panel, ErrorBanner, ChartSkeleton, Empty } from '../components/ui.jsx'
import { DataTable } from '../components/DataTable.jsx'
import { IconDownload } from '../components/Icons.jsx'
import { downloadXlsx, S } from '../xlsx.js'

/*
 * PREPARE PRODUCTION PLAN - 6 Dec 2026, on request.
 *
 * A per-day article forecast for one cost center:
 *   - Cost center: Warehouse_ID for warehouse articles; Prod_Source (Central
 *     Kitchen, Swish Bakery, …) for all others — every cost center in one list.
 *   - Production date: a single day — the forecast for that day is shown.
 *   - Qty: the product mix forecast (Component_Forecast_Qty) for the chosen
 *     cost center on the production date.
 *
 * The request is INDEPENDENT of the page's filters: it makes its own call with
 * dateFrom = dateTo = the chosen production date and no grain slicer.
 */

const todayIso = () => new Date().toISOString().slice(0, 10)

export function PrepareProductionPlan({ filters, ready, refreshNonce, onLoaded }) {
  const [costCenter, setCostCenter] = useState('')
  const [productionDate, setProductionDate] = useState(todayIso)

  // Single-day window on the production date, no grain slicer.
  const request = useMemo(
    () => ({ dateFrom: productionDate, dateTo: productionDate, grain: [] }),
    [productionDate]
  )
  const { data, error, loading, reload } = useData(api.componentLevel, request, {
    enabled: ready && !!productionDate,
    nonce: refreshNonce,
    onLoaded,
  })

  const rawRows = data?.rows ?? []

  // Cost center for any article: specific warehouse name for warehouse articles,
  // production source (Central Kitchen, Swish Bakery, …) for all others.
  const ccOf = (r) => r.Warehouse_ID || r.Prod_Source || ''

  // All cost centers from the loaded data, across all production sources.
  const costCenters = useMemo(
    () =>
      [...new Set(rawRows.map(ccOf).filter(Boolean))].sort((a, b) =>
        String(a).localeCompare(String(b))
      ),
    [rawRows]
  )
  const chosen = costCenter && costCenters.includes(costCenter) ? costCenter : costCenters[0] ?? ''

  const rows = useMemo(
    () =>
      rawRows
        .filter((r) => {
          const nt = String(r['Node Type'] ?? '').trim()
          return ccOf(r) === chosen && (nt === 'PA' || nt === 'PREP') && Number(r.Component_Forecast_Qty) > 0
        })
        .map((r) => ({
          article: String(r['Item No.'] ?? '').trim(),
          name: String(r.Item ?? '').trim(),
          qty: Number(r.Component_Forecast_Qty) || 0,
        })),
    [rawRows, chosen]
  )

  const columns = useMemo(
    () => [
      { key: 'article', label: 'Item Number', width: 130, mono: true },
      { key: 'name', label: 'Item Name', autoWidth: true },
      {
        key: 'qty',
        label: 'Qty',
        num: true,
        strong: true,
        width: 160,
        total: 'sum',
        render: fmtQty,
        renderTotal: fmtQty,
        hint: 'Product mix forecast quantity for this article on the selected production date.',
      },
    ],
    []
  )

  const exportExcel = () =>
    downloadXlsx(
      exportFileName(`Production Plan ${chosen}`, { dateFrom: productionDate, dateTo: productionDate, ext: 'xlsx' }),
      [
        {
          name: 'Production Plan',
          rows: [
            [{ v: 'Cost Center', s: S.HEAD }, { v: chosen, s: S.PLAIN }],
            [{ v: 'Production Date', s: S.HEAD }, { v: productionDate, s: S.PLAIN }],
            [],
            columns.map((c) => ({ v: c.label, s: S.HEAD })),
            ...rows.map((r) => [{ v: r.article, s: S.PLAIN }, { v: r.name, s: S.PLAIN }, { v: Number(r.qty), s: S.RATE }]),
          ],
          freeze: 4,
          widths: [16, 46, 16],
        },
      ]
    )

  const exportCsv = () =>
    downloadCsv(
      exportFileName(`Production Plan ${chosen}`, { dateFrom: productionDate, dateTo: productionDate }),
      rows.map((r) => ({ ...r, costCenter: chosen, productionDate })),
      [
        { key: 'costCenter', label: 'Cost Center' },
        { key: 'productionDate', label: 'Production Date' },
        { key: 'article', label: 'Item Number' },
        { key: 'name', label: 'Item Name' },
        { key: 'qty', label: 'Qty' },
      ]
    )

  if (error) return <ErrorBanner error={error} onRetry={reload} />

  return (
    <>
      {/* Controls bar above the table — same layout as the Sales Plan filter bar. */}
      <div className="planfx__bar">
        <label className="planfx__field" htmlFor="ppp-cc">
          <span>Cost center</span>
          <select
            id="ppp-cc"
            className="field__input"
            value={chosen}
            onChange={(e) => setCostCenter(e.target.value)}
            disabled={!costCenters.length}
          >
            {costCenters.length ? null : (
              <option value="">{loading ? 'Loading…' : 'No cost center found'}</option>
            )}
            {costCenters.map((w) => (
              <option key={w} value={w}>
                {w}
              </option>
            ))}
          </select>
        </label>

        <label className="planfx__field" htmlFor="ppp-date">
          <span>Production date</span>
          <input
            id="ppp-date"
            type="date"
            className="field__input"
            value={productionDate}
            onChange={(e) => setProductionDate(e.target.value)}
          />
        </label>

        <div className="planfx__spacer" />

        <button
          type="button"
          className="btn"
          style={{ alignSelf: 'flex-end' }}
          disabled={!rows.length}
          onClick={exportExcel}
        >
          <IconDownload size={12} />
          Excel
        </button>
        <button
          type="button"
          className="btn"
          style={{ alignSelf: 'flex-end' }}
          disabled={!rows.length}
          onClick={exportCsv}
        >
          <IconDownload size={12} />
          CSV
        </button>
      </div>

      <Panel
        busy={loading}
        title="Production Plan"
        count={loading ? undefined : `${rows.length.toLocaleString()} articles`}
        sub={chosen ? `${chosen} · ${productionDate}` : productionDate}
        flush
      >
        {loading && !rows.length ? (
          <div style={{ padding: 16 }}>
            <ChartSkeleton height={320} />
          </div>
        ) : !rows.length ? (
          <Empty title="Nothing to plan">
            No articles with a product mix forecast for {chosen || 'this cost center'} on{' '}
            {productionDate || 'this date'}.
          </Empty>
        ) : (
          <DataTable
            tableId="production-plan"
            columns={columns}
            rows={rows}
            totals
            initialSort={{ key: 'qty', dir: 'desc' }}
            searchable
            searchPlaceholder="Search article…"
            suggest={{ label: 'name', code: 'article' }}
          />
        )}
      </Panel>
    </>
  )
}

export default PrepareProductionPlan
