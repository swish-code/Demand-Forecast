import { useMemo, useState } from 'react'
import { api, fmtQty, downloadCsv } from '../api.js'
import { exportFileName } from '../exportName.js'
import { useData } from '../useData.js'
import { Panel, ErrorBanner, ChartSkeleton, Empty } from './ui.jsx'
import { DataTable } from './DataTable.jsx'
import { IconDownload } from './Icons.jsx'
import { planFor } from '../replenishment.js'
import { downloadXlsx, S } from '../xlsx.js'

/*
 * PREPARE PURCHASE REQUEST - 3 Dec 2026, on request. Stock Article, below
 * Replenishment Planning.
 *
 * What to request for ONE warehouse cost center for ONE delivery date: every
 * article that warehouse holds with a delivery planned on that date, at that
 * delivery's quantity - the same deliveries Replenishment Planning schedules
 * (`planFor`, replenishment.js), not a second calculation.
 *
 * INDEPENDENT OF THE PAGE'S FILTERS, as asked: it makes its own request - every
 * brand the account may see, the page's DEFAULT window (the forecast window the
 * plan's per-day rate is sized on), no slicer - and answers only to its own two
 * controls, the warehouse cost center and the delivery date.
 */

const tomorrowIso = () => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const todayIsoLocal = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const addDaysIso = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** One row per article, as Replenishment Planning folds them. */
function foldArticles(rows) {
  const isRecipe = (r) =>
    r.Source === 'Recipe' || (r['Recipe Kind'] ? r['Recipe Kind'] === 'Recipe' : !String(r['Recipe Group'] ?? '').startsWith('No recipe'))
  const recipeArticles = new Set()
  const mcTheoByArticle = new Map()
  for (const r of rows ?? []) {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) continue
    if (isRecipe(r)) recipeArticles.add(article)
    const v = Number(r.Sys_Potential_COS ?? r.MC_Theoretical)
    if (v > 0) mcTheoByArticle.set(article, (mcTheoByArticle.get(article) ?? 0) + v)
  }
  const useProductMix = new Set(
    [...recipeArticles].filter(a => (mcTheoByArticle.get(a) ?? 0) > 0)
  )

  const held = new Map()
  const add = (a, b) => (a == null && b == null ? null : (Number(a) || 0) + (Number(b) || 0))
  const ONCE = ['Item', 'BU', 'Warehouse_ID', 'Base_Unit', 'Purchase_Unit', 'Safety_Stock_Days', 'Lead_Time_Days', 'Delivery_Freq', 'WH_SOH_Now', 'Open_PO_Qty']
  for (const r of rows ?? []) {
    const article = String(r['Item No.'] ?? '').trim()
    if (!article) continue

    const usePM = useProductMix.has(article)
    const rowForecast = usePM
      ? (r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty ?? null)
      : (r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty ?? null)

    const seen = held.get(article)
    if (!seen) {
      held.set(article, {
        'Item No.': article,
        ...Object.fromEntries(ONCE.map((k) => [k, r[k] ?? null])),
        Component_Forecast_Qty: r.Component_Forecast_Qty ?? null,
        WH_Constant_Forecast_Qty: r.WH_Constant_Forecast_Qty ?? null,
        WH_Forecast_Unrounded: r.WH_Forecast_Unrounded ?? null,
        MC_Theoretical: r.MC_Theoretical ?? null,
        Consumed_Qty: r.Consumed_Qty ?? null,
        NR_Brand_Forecast_Qty: r.NR_Brand_Forecast_Qty ?? null,
        Final_Forecast_Qty: rowForecast,
      })
      continue
    }
    seen.Component_Forecast_Qty = add(seen.Component_Forecast_Qty, r.Component_Forecast_Qty)
    seen.WH_Constant_Forecast_Qty = add(seen.WH_Constant_Forecast_Qty, r.WH_Constant_Forecast_Qty)
    seen.WH_Forecast_Unrounded = add(seen.WH_Forecast_Unrounded, r.WH_Forecast_Unrounded)
    seen.MC_Theoretical = add(seen.MC_Theoretical, r.MC_Theoretical)
    seen.Consumed_Qty = add(seen.Consumed_Qty, r.Consumed_Qty)
    seen.NR_Brand_Forecast_Qty = add(seen.NR_Brand_Forecast_Qty, r.NR_Brand_Forecast_Qty)
    seen.Final_Forecast_Qty = add(seen.Final_Forecast_Qty, rowForecast)
    for (const k of ONCE) if (seen[k] == null && r[k] != null) seen[k] = r[k]
  }
  return [...held.values()]
}

export default function PurchaseRequest({ filters, ready = true }) {
  const [warehouse, setWarehouse] = useState('')
  const [deliveryDate, setDeliveryDate] = useState(tomorrowIso)

  // The section's own request: the page's CURRENT window (so the Req Dates
  // match the visible Replenishment Planning table), every brand, no slicer.
  const window = useMemo(() => {
    const from = filters?.dateFrom ?? filters?.defaultFrom ?? todayIsoLocal()
    const to = filters?.dateTo ?? filters?.defaultTo ?? addDaysIso(from, 29)
    return { dateFrom: from, dateTo: to }
  }, [filters?.dateFrom, filters?.dateTo, filters?.defaultFrom, filters?.defaultTo])
  const request = useMemo(() => ({ ...window, grain: [] }), [window])
  const { data, error, loading, reload } = useData(api.componentLevel, request, { enabled: ready })

  const planned = useMemo(() => {
    const today = todayIsoLocal()
    return foldArticles(data?.rows).map((r) => {
      if (r.Final_Forecast_Qty == null && r.NR_Brand_Forecast_Qty != null) {
        r.Final_Forecast_Qty = r.NR_Brand_Forecast_Qty
      }
      return { ...r, ...planFor(r, { dateFrom: window.dateFrom, dateTo: window.dateTo, today }) }
    })
  }, [data, window])

  const warehouses = useMemo(
    () => [...new Set(planned.map((r) => r.Warehouse_ID).filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b))),
    [planned]
  )
  const chosen = warehouse && warehouses.includes(warehouse) ? warehouse : warehouses[0] ?? ''

  // Default to the most common first delivery date so the table is not empty
  // on load. Only set once when planned first arrives with data.
  // Default to today: shows everything that should have been ordered
  // by now (including overdue), which is the most actionable view.
  const autoDate = useMemo(() => todayIsoLocal(), [])
  const effectiveDate = deliveryDate || autoDate || tomorrowIso()

  const rows = useMemo(() => {
    if (!chosen || !effectiveDate) return []
    const target = Date.parse(`${effectiveDate}T00:00:00Z`)
    const dayOf = (ms) => ms === null ? null : Math.floor(ms / 86_400_000) * 86_400_000
    const out = []
    for (const r of planned) {
      if (r.Warehouse_ID !== chosen) continue
      const qty = Number(r.Req_Qty) || 0
      if (!(qty > 0)) continue
      // Req_Date = latest date the order should be placed. Show all
      // articles whose Req_Date is on or before the selected date —
      // everything that needs ordering by then, including overdue.
      const rd = dayOf(r.Req_Date)
      if (rd === null || rd > target) continue
      out.push({ article: r['Item No.'], name: r.Item ?? '', qty, unit: r.Base_Unit || r.BU || '' })
    }
    return out
  }, [planned, chosen, effectiveDate])

  const columns = useMemo(
    () => [
      { key: 'article', label: 'Item Number', width: 130 },
      { key: 'name', label: 'Item Name', autoWidth: true },
      {
        key: 'qty',
        label: 'Requested Qty',
        num: true,
        strong: true,
        width: 150,
        total: 'sum',
        render: fmtQty,
        renderTotal: fmtQty,
        hint: 'The required quantity from Replenishment Planning for this article — how much needs to be ordered.',
      },
      { key: 'unit', label: 'Unit', width: 110 },
    ],
    []
  )

  const exportExcel = () =>
    downloadXlsx(exportFileName(`Purchase Request ${chosen}`, { dateFrom: effectiveDate, dateTo: effectiveDate, ext: 'xlsx' }), [
      {
        name: 'Purchase Request',
        rows: [
          [{ v: 'Warehouse Cost Center', s: S.HEAD }, { v: chosen, s: S.PLAIN }],
          [{ v: 'Requested Date', s: S.HEAD }, { v: effectiveDate, s: S.PLAIN }],
          [],
          columns.map((c) => ({ v: c.label, s: S.HEAD })),
          ...rows.map((r) => [{ v: r.article, s: S.PLAIN }, { v: r.name, s: S.PLAIN }, { v: Number(r.qty), s: S.RATE }, { v: r.unit, s: S.PLAIN }]),
        ],
        freeze: 4,
        widths: [16, 46, 16, 12],
      },
    ])

  const exportCsv = () =>
    downloadCsv(
      exportFileName(`Purchase Request ${chosen}`, { dateFrom: effectiveDate, dateTo: effectiveDate }),
      rows.map((r) => ({ ...r, costCenter: chosen, deliveryDate: effectiveDate })),
      [
        { key: 'costCenter', label: 'Warehouse Cost Center' },
        { key: 'deliveryDate', label: 'Requested Date' },
        { key: 'article', label: 'Item Number' },
        { key: 'name', label: 'Item Name' },
        { key: 'qty', label: 'Requested Qty' },
        { key: 'unit', label: 'Unit' },
      ]
    )

  /*
   * Laid out as the page's other tables (5 Dec 2026, on request): the two
   * controls sit in the panel header as Article detail's header selects do,
   * the exports are Replenishment Planning's Excel / CSV pair.
   */
  return (
    <Panel
      busy={loading}
      title="Prepare Purchase Request"
      count={loading ? undefined : `${rows.length.toLocaleString()} articles`}
      sub="What to request from one warehouse for one requested date, from Replenishment Planning"
      flush
      tools={
        <>
          <label className="tgroup">
            <span title="The warehouse the articles are held in (Replenishment Planning's Warehouse ID).">Warehouse cost center</span>
            <select value={chosen} onChange={(e) => setWarehouse(e.target.value)} disabled={!warehouses.length}>
              {warehouses.length ? null : <option value="">{loading ? 'Loading…' : 'No warehouse listed'}</option>}
              {warehouses.map((w) => (
                <option key={w} value={w}>
                  {w}
                </option>
              ))}
            </select>
          </label>
          <label className="tgroup">
            <span title="The requested date: articles with a planned delivery on this day are listed.">Requested date</span>
            <input type="date" value={effectiveDate} onChange={(e) => setDeliveryDate(e.target.value)} />
          </label>
          <button type="button" className="btn" disabled={!rows.length} onClick={exportExcel}>
            <IconDownload size={12} />
            Excel
          </button>
          <button type="button" className="btn" disabled={!rows.length} onClick={exportCsv}>
            <IconDownload size={12} />
            CSV
          </button>
        </>
      }
    >
      {error ? (
        <ErrorBanner error={error} onRetry={reload} />
      ) : loading && !planned.length ? (
        <div style={{ padding: 16 }}>
          <ChartSkeleton height={240} />
        </div>
      ) : !rows.length ? (
        <Empty title="Nothing to request">No article needs ordering by {effectiveDate || 'this date'} for {chosen || 'this warehouse'}.</Empty>
      ) : (
        <DataTable
          tableId="purchase-request"
          columns={columns}
          rows={rows}
          totals
          initialSort={{ key: 'qty', dir: 'desc' }}
          searchPlaceholder="Search article…"
          suggest={{ label: 'name', code: 'article' }}
        />
      )}
    </Panel>
  )
}
