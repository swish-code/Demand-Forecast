/**
 * Articles with NEGATIVE store consumption in at least one branch - 2 Dec 2026,
 * on request ("Audit Negative Consumption ... and Add an Analytical Filter").
 *
 * READ-ONLY. Nothing here writes anywhere: it reads MC's consumption (the same
 * read the page's Consumption column comes from) and returns which brand +
 * article + month combinations the exclusion rule catches, plus the amounts
 * the page has to set aside when the reader asks for the corrected score.
 *
 * THE RULE, as asked for:
 *
 *   If an article has negative consumption in even ONE branch of a brand in a
 *   month, the whole article is excluded for that brand and that month - its
 *   consumption in EVERY branch of the brand, and its Product mix forecast in
 *   every branch too. Other brands and other months are untouched unless they
 *   meet the condition themselves.
 *
 * Months are judged separately: a window of three months asks MC once per
 * month, so a negative in October excludes October only.
 */
import { mcConsumptionByArticle } from '../mc/consumptionLive.js'
import { canonArticle } from '../powerbi/consumption.js'

const pad = (n) => String(n).padStart(2, '0')

/** The calendar months a window touches, each clipped to the window. */
export function monthsOf(from, to) {
  const f = String(from ?? '').slice(0, 10)
  const t = String(to ?? '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || !/^\d{4}-\d{2}-\d{2}$/.test(t) || f > t) return []
  const out = []
  let [y, m] = f.split('-').map(Number)
  for (;;) {
    const start = `${y}-${pad(m)}-01`
    if (start > t) break
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const end = `${y}-${pad(m)}-${pad(last)}`
    out.push({ month: start, from: start < f ? f : start, to: end > t ? t : end })
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return out
}

/**
 * Which brand + article pairs are caught, month by month.
 *
 * Returns null when MC cannot answer (not configured, or down) - the page then
 * offers no corrected figure rather than a wrong one. A month MC has not
 * counted yet has no consumption at all, so nothing in it can be negative and
 * it is listed under `uncounted`.
 *
 *   months     ['2026-10-01', ...]
 *   uncounted  months in the window MC has not counted
 *   byKey      Map('<article>|<BRAND>' -> {
 *                months: Map('<month>' -> { consumption, branches: [{ code, name, qty }] })
 *              })
 */
export async function negativeConsumptionFlags({ from, to, brands = null } = {}) {
  const spans = monthsOf(from, to)
  if (!spans.length) return null
  const reads = await Promise.all(
    spans.map((s) =>
      // The same arguments the Stock Article / production route passes for its
      // own consumption read, narrowed to one month.
      mcConsumptionByArticle({ from: s.from, to: s.to, brands, includeUnmapped: false, noTheoreticalFrom: [] })
    )
  )
  if (reads.some((r) => !r)) return null

  const byKey = new Map()
  const uncounted = []
  spans.forEach((s, i) => {
    const held = reads[i]
    if (held.uncountedMonths?.length) {
      uncounted.push(s.month)
      return
    }
    // Negative per BRANCH, the grain the rule is stated at.
    const hit = new Map()
    for (const [bk, v] of held.byBranch) {
      const qty = v.consumption
      if (qty === null || qty === undefined || !(qty < 0)) continue
      const cut = bk.lastIndexOf('|')
      const owner = bk.slice(0, cut)
      const code = bk.slice(cut + 1)
      const brand = owner.slice(owner.lastIndexOf('|') + 1)
      const list = hit.get(owner) ?? []
      list.push({ code, name: held.branchNames?.get(`${brand}|${code}`) ?? code, qty })
      hit.set(owner, list)
    }
    for (const [owner, branches] of hit) {
      const entry = byKey.get(owner) ?? { months: new Map() }
      entry.months.set(s.month, {
        // The brand's whole consumption of the article that month, every branch.
        consumption: held.byKey.get(owner)?.consumption ?? 0,
        branches: branches.sort((a, b) => a.qty - b.qty),
      })
      byKey.set(owner, entry)
    }
  })
  return { months: spans.map((s) => s.month), spans, uncounted, byKey }
}

/** The pair key the flags use, for a page row and a brand. */
export const flagKey = (article, brand) => `${canonArticle(article)}|${String(brand ?? '').trim().toUpperCase()}`

/**
 * Per BRAND, before the brands are merged: how much of each row's Product mix
 * forecast falls in a flagged month, as `Neg_Excl_Fc` (on the unrounded basis
 * the score uses).
 *
 * When every month of the window is flagged for the pair - always the case for
 * a one-month window - that is the row's whole forecast. Otherwise the
 * flagged months' share is read by asking `monthRows(span)` for the same rows
 * over just that month, so a multi-month window excludes only the months the
 * rule caught.
 */
export async function stampNegativeForecast(rows, brandCode, flags, monthRows) {
  if (!flags?.byKey?.size) return rows
  const months = flags.months.filter((m) => !flags.uncounted.includes(m))
  const flaggedMonths = (article) => {
    const entry = flags.byKey.get(flagKey(article, brandCode))
    return entry ? [...entry.months.keys()] : []
  }
  const rowKey = (r) => `${r['Recipe Group']}|${r.Item}|${r.BU}|${r['Node Type'] ?? ''}`

  // Months needing a per-month read: flagged for some article, but not every month.
  const partialMonths = new Set()
  for (const r of rows) {
    const fm = flaggedMonths(r['Item No.'])
    if (fm.length && fm.length < flags.months.length) for (const m of fm) partialMonths.add(m)
  }
  const perMonth = new Map()
  for (const m of partialMonths) {
    const span = flags.spans.find((s) => s.month === m)
    const list = await monthRows(span)
    const sums = new Map()
    for (const r of list ?? []) {
      const v = Number(r.Component_Forecast_Qty) || 0
      sums.set(rowKey(r), (sums.get(rowKey(r)) ?? 0) + v)
    }
    perMonth.set(m, sums)
  }

  return rows.map((r) => {
    const fm = flaggedMonths(r['Item No.'])
    if (!fm.length) return r
    const own = Number(r.Component_Forecast_Qty) || 0
    let fc
    if (fm.length >= flags.months.length || fm.length >= months.length) fc = own
    else {
      fc = 0
      for (const m of fm) fc += perMonth.get(m)?.get(rowKey(r)) ?? 0
      fc = Math.min(fc, own)
    }
    return { ...r, Neg_Excl_Fc: fc }
  })
}

/**
 * After the merge and after consumption is stamped: the consumption to set
 * aside (`Neg_Excl_Cons`, on the row that carries `Sys_Consumption`) and, on
 * every row of a caught article, `Neg_Excl` - which brands, months and
 * branches caught it, so the page can say why.
 *
 * A row split by brand carries its own brand's figures; a row merged across
 * brands carries the sum over every brand on the request.
 */
export function stampNegativeConsumption(rows, flags, brands) {
  if (!flags?.byKey?.size) return rows
  const wanted = (brands ?? []).map((b) => String(b).trim().toUpperCase())
  const infoFor = (article, brand) => {
    const list = brand ? [brand] : wanted
    let consumption = 0
    const caught = []
    for (const b of list) {
      const entry = flags.byKey.get(flagKey(article, b))
      if (!entry) continue
      for (const [month, v] of entry.months) {
        consumption += Number(v.consumption) || 0
        for (const br of v.branches) caught.push({ brand: b, month, code: br.code, name: br.name, qty: br.qty })
      }
    }
    return caught.length ? { consumption, caught } : null
  }
  const memo = new Map()
  return rows.map((r) => {
    const article = canonArticle(r['Item No.'])
    if (!article) return r
    const brand = String(r.CHAINID ?? '').trim().toUpperCase()
    const k = `${article}|${brand}`
    if (!memo.has(k)) memo.set(k, infoFor(article, brand))
    const info = memo.get(k)
    if (!info) return r
    const anchor = r.Sys_Consumption !== null && r.Sys_Consumption !== undefined
    return {
      ...r,
      Neg_Excl: { months: flags.months.length, caught: info.caught },
      ...(anchor ? { Neg_Excl_Cons: info.consumption } : {}),
    }
  })
}
