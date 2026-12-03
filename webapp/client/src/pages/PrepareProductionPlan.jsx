import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, fmtQty, fmtLongDate, downloadCsv } from '../api.js'
import { Panel, ErrorBanner, Empty, InfoBanner, Pill } from '../components/ui.jsx'
import { DataTable } from '../components/DataTable.jsx'
import { IconDownload, IconCalendar } from '../components/Icons.jsx'

/*
 * PREPARE PRODUCTION PLAN - 1 Dec 2026, on request.
 *
 * A production site's work list for one day. Two controls and one table, on
 * purpose: the people who read this are standing in a kitchen deciding what to
 * make, not analysing a variance. Everything the rest of the app offers
 * alongside a table - brand split, slicers, comparison windows - would be
 * noise here, so this page takes NOTHING from the global filter bar and asks
 * the server with its own two parameters.
 *
 * The quantity is the application's own PM Forecast (PA), by the same two-step
 * the component pages use. `basis` says which of the two answered, because for
 * a future day it is nearly always the model's forecast table - the till
 * method needs that branch-day's takings and a day that has not happened has
 * none. The banner says so rather than leaving a reader to wonder why
 * tomorrow's plan and last week's came from different places.
 */

/** Tomorrow, which is what a production plan is nearly always for. */
const tomorrow = () => {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  return d.toISOString().slice(0, 10)
}

const BASIS_TEXT = {
  method: 'Forecast built from the tills, by Power BI’s own method.',
  powerbi: 'Forecast from the model’s product forecast, under the same stop-at-PA rule.',
  'method+powerbi':
    'Mixed: some brands forecast from the tills, the rest from the model’s product forecast. Both are the same stop-at-PA quantity.',
  none: 'No forecast could be built for this day.',
}

export function PrepareProductionPlan() {
  const [sources, setSources] = useState([])
  const [source, setSource] = useState('')
  const [date, setDate] = useState(tomorrow)
  const [plan, setPlan] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    let live = true
    api
      .prepareProductionSources()
      .then((r) => {
        if (!live) return
        const list = r?.sources ?? []
        setSources(list)
        // The first real site, never "Unclassified" - nobody works from that.
        setSource((s) => s || list.find((x) => x !== 'Unclassified') || list[0] || '')
      })
      .catch((e) => live && setError(e))
    return () => {
      live = false
    }
  }, [])

  const load = useCallback(() => {
    if (!source || !date) return
    setLoading(true)
    setError(null)
    api
      .prepareProductionPlan({ source, date })
      .then((r) => setPlan(r))
      .catch((e) => {
        setPlan(null)
        setError(e)
      })
      .finally(() => setLoading(false))
  }, [source, date])

  // Runs on arrival and whenever either control moves - the plan is two
  // parameters, so making somebody press a button to see it adds a step and
  // nothing else.
  useEffect(() => {
    load()
  }, [load])

  const rows = plan?.rows ?? []
  const total = useMemo(() => rows.reduce((s, r) => s + (Number(r.qty) || 0), 0), [rows])

  const columns = useMemo(
    () => [
      {
        key: 'item',
        label: 'Item name',
        autoWidth: true,
        render: (v, row) => (
          <span>
            {v}
            {/* The article number is how a store-keeper checks they have the
                right thing; the name alone is ambiguous across brands. */}
            <span className="muted" style={{ marginLeft: 8, fontSize: '0.85em' }}>
              {row.article}
            </span>
          </span>
        ),
      },
      {
        key: 'qty',
        label: 'Quantity',
        num: true,
        strong: true,
        width: 140,
        total: 'sum',
        render: fmtQty,
        renderTotal: fmtQty,
      },
    ],
    []
  )

  return (
    <>
      <Panel
        title="Prepare Production Plan"
        sub="What this site should make on the production date, at the forecast quantity"
      >
        <div
          style={{
            display: 'flex',
            gap: 24,
            flexWrap: 'wrap',
            alignItems: 'flex-end',
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="muted">Cost centre</span>
            <select
              id="pp-source"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              style={{ minWidth: 260 }}
            >
              {sources.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span className="muted">Production date</span>
            <input
              id="pp-date"
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              style={{ minWidth: 200 }}
            />
          </label>

          {plan?.rows?.length ? (
            <button
              type="button"
              className="ghost"
              onClick={() =>
                downloadCsv(
                  `production-plan-${plan.source.replace(/\W+/g, '-')}-${plan.date}.csv`,
                  rows,
                  [
                    { key: 'article', label: 'Item Code' },
                    { key: 'item', label: 'Item Name' },
                    { key: 'qty', label: 'Quantity' },
                  ]
                )
              }
            >
              <IconDownload /> CSV
            </button>
          ) : null}
        </div>
      </Panel>

      {error ? <ErrorBanner error={error} onRetry={load} /> : null}

      {plan && !error ? (
        <InfoBanner icon={<IconCalendar />}>
          <strong>{plan.source}</strong> · {fmtLongDate(plan.date)} ·{' '}
          <Pill>{rows.length} article{rows.length === 1 ? '' : 's'}</Pill>{' '}
          <Pill>{fmtQty(total)} units</Pill>
          <div className="muted" style={{ marginTop: 6 }}>
            {BASIS_TEXT[plan.basis] ?? BASIS_TEXT.none}{' '}
            Quantities are the PM Forecast (PA) figure: forecast sales exploded
            through the recipes, stopping at prepared articles. Summed across
            every brand you can see, because a site makes one batch rather than
            one per chain.
          </div>
        </InfoBanner>
      ) : null}

      <Panel title="Items to produce" count={rows.length}>
        {loading && !plan ? (
          <Empty title="Working out the plan…" />
        ) : rows.length ? (
          <DataTable
            rows={rows}
            columns={columns}
            initialSort={{ key: 'qty', dir: 'desc' }}
            totals
            tableId="prepare-production-plan"
          />
        ) : (
          <Empty
            title={
              plan?.basis === 'none'
                ? 'No forecast could be built for this day'
                : 'Nothing for this site to make on this date'
            }
          />
        )}
      </Panel>
    </>
  )
}

export default PrepareProductionPlan
