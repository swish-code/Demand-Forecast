import { useCallback, useState } from 'react'
import { api, fmtInt } from '../api.js'
import { Panel, ErrorBanner, Empty, Pill } from '../components/ui.jsx'
import { DataTable } from '../components/DataTable.jsx'
import { IconRefresh } from '../components/Icons.jsx'
import { useData } from '../useData.js'

const BRANDS = ['BBT', 'SS', 'SLC', 'BUR', 'CHP', 'MM', 'TBL', 'PAT', 'YP']

export function YearOutput() {
  const [tab, setTab] = useState('product')
  const [brand, setBrand] = useState('BBT')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [plu, setPlu] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [building, setBuilding] = useState(false)
  const [buildResult, setBuildResult] = useState(null)
  const LIMIT = 200

  const statusFetcher = useCallback(() => api.admin.yearOutputStatus(), [])
  const { data: status, error: statusError, loading: statusLoading } = useData(statusFetcher, {})

  const productFetcher = useCallback(
    () => api.admin.yearOutputProduct({ brand, dateFrom, dateTo, plu, product: search, limit: LIMIT, offset: page * LIMIT }),
    [brand, dateFrom, dateTo, plu, search, page]
  )
  const ingredientFetcher = useCallback(
    () => api.admin.yearOutputIngredient({ brand, dateFrom, dateTo, plu, article: search, item: search ? undefined : undefined, limit: LIMIT, offset: page * LIMIT }),
    [brand, dateFrom, dateTo, plu, search, page]
  )
  const { data: productData, error: productError, loading: productLoading } = useData(
    productFetcher, { brand, dateFrom, dateTo, plu, search, page }, { enabled: tab === 'product' }
  )
  const { data: ingredientData, error: ingredientError, loading: ingredientLoading } = useData(
    ingredientFetcher, { brand, dateFrom, dateTo, plu, search, page }, { enabled: tab === 'ingredient' }
  )

  const handleBuild = async () => {
    setBuilding(true)
    setBuildResult(null)
    try {
      const r = await api.admin.yearOutputBuild()
      setBuildResult(r)
    } catch (e) {
      setBuildResult({ error: e.message })
    } finally {
      setBuilding(false)
    }
  }

  const productCols = [
    { key: 'DT', label: 'Date', width: 100 },
    { key: 'PLU', label: 'PLU', width: 90 },
    { key: 'PRODUCT', label: 'Product', width: 220 },
    { key: 'LOCATION', label: 'Branch', width: 90 },
    { key: 'QTY', label: 'Qty', width: 100, align: 'right', fmt: (v) => fmtInt(Math.round(Number(v))) },
    { key: 'SOURCE_BUILD_ID', label: 'Source Build', width: 180 },
    { key: 'BUILD_ID', label: 'Output Build', width: 180 },
    { key: 'BUILT_AT', label: 'Built', width: 170 },
  ]

  const ingredientCols = [
    { key: 'DT', label: 'Date', width: 100 },
    { key: 'PLU', label: 'Product PLU', width: 90 },
    { key: 'ARTICLE', label: 'Article', width: 110 },
    { key: 'ITEM', label: 'Ingredient', width: 220 },
    { key: 'RECIPE_GROUP', label: 'Recipe Group', width: 140 },
    { key: 'LOCATION', label: 'Branch', width: 90 },
    { key: 'BU', label: 'BU', width: 60 },
    { key: 'NODE_TYPE', label: 'Node Type', width: 80 },
    { key: 'RECIPE_RATE', label: 'Rate', width: 80, align: 'right', fmt: (v) => Number(v).toFixed(4) },
    { key: 'QTY', label: 'Qty', width: 100, align: 'right', fmt: (v) => Number(v).toFixed(2) },
    { key: 'SOURCE_BUILD_ID', label: 'Source Build', width: 180 },
  ]

  const data = tab === 'product' ? productData : ingredientData
  const error = tab === 'product' ? productError : ingredientError
  const loading = tab === 'product' ? productLoading : ingredientLoading
  const cols = tab === 'product' ? productCols : ingredientCols
  const rows = data?.rows ?? []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <Panel heading="2027 Forecast Output">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
          <Pill active={tab === 'product'} onClick={() => { setTab('product'); setPage(0) }}>Product Forecast</Pill>
          <Pill active={tab === 'ingredient'} onClick={() => { setTab('ingredient'); setPage(0) }}>Ingredient Forecast</Pill>
          <div style={{ flex: 1 }} />
          <button onClick={handleBuild} disabled={building} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <IconRefresh /> {building ? 'Building...' : 'Rebuild Outputs'}
          </button>
        </div>

        {buildResult && (
          <div style={{ padding: '8px 12px', marginBottom: 12, background: buildResult.error ? '#fee' : '#efe', borderRadius: 6, fontSize: 13 }}>
            {buildResult.error
              ? `Build error: ${buildResult.error}`
              : Array.isArray(buildResult)
                ? buildResult.map((r, i) => <div key={i}>{r.brand}: {r.error ?? `${r.productRows} products, ${r.ingredientRows} ingredients`}</div>)
                : JSON.stringify(buildResult)
            }
          </div>
        )}

        {statusError && <ErrorBanner error={statusError} />}

        {status && !statusLoading && (
          <div style={{ fontSize: 13, marginBottom: 12, color: '#666' }}>
            Product builds: {Array.isArray(status.product) ? status.product.length : 0} |
            Ingredient builds: {Array.isArray(status.ingredient) ? status.ingredient.length : 0}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
          <select value={brand} onChange={(e) => { setBrand(e.target.value); setPage(0) }}>
            {BRANDS.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          <input type="date" value={dateFrom} onChange={(e) => { setDateFrom(e.target.value); setPage(0) }} placeholder="From" style={{ width: 140 }} />
          <input type="date" value={dateTo} onChange={(e) => { setDateTo(e.target.value); setPage(0) }} placeholder="To" style={{ width: 140 }} />
          <input value={plu} onChange={(e) => { setPlu(e.target.value); setPage(0) }} placeholder="PLU" style={{ width: 100 }} />
          <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(0) }} placeholder={tab === 'product' ? 'Product name' : 'Article no.'} style={{ width: 140 }} />
        </div>

        {error && <ErrorBanner error={error} />}

        {!loading && rows.length === 0 && <Empty>No data for this selection. The output tables may not have been built yet.</Empty>}

        {rows.length > 0 && (
          <>
            <DataTable columns={cols} rows={rows} />
            <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center', fontSize: 13 }}>
              <button disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
              <span>Page {page + 1} ({rows.length} rows)</span>
              <button disabled={rows.length < LIMIT} onClick={() => setPage(page + 1)}>Next</button>
            </div>
          </>
        )}

        {loading && <div style={{ padding: 24, textAlign: 'center', color: '#888' }}>Loading...</div>}
      </Panel>
    </div>
  )
}
