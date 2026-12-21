/**
 * Putting the per-brand Final Forecast onto the component-level rows -
 * 16 Dec 2026. The rule is brandFinalForecast.js; this is where its answer is
 * placed, and the shape every page and Procurement v2 reads:
 *
 *   Final_Forecast_Qty       on ONE anchor row per article x brand (x branch),
 *                            so any total counts it once; summed by the merge
 *   Final_Forecast_Source    'Product Mix' | 'WH Forecast' | 'NR Brand' | 'Mixed'
 *   Final_Forecast_Status    the flag (see FINAL_FLAG), 'mixed' when brands differ
 *   MC_Decision_Value / _Month / _Status   what picked the source
 *   Final_Forecast_Brands    [{ brand, qty, source, mcValue, mcMonth, mcStatus, ... }]
 *                            joined (not first-wins) by the merge
 *
 * Quantities are UNROUNDED: this runs inside the fan-out, before
 * `withRoundedForecast`, and reads the engine's own figures. Pack rounding
 * belongs to the ordering step.
 */
import { canonArticle } from '../powerbi/consumption.js'
import {
  FINAL_SOURCE,
  FINAL_FLAG,
  NON_BRAND,
  BRAND_LEVEL_LOCATION,
  decideMc,
  selectBrandSource,
  recipeKindFor,
  allocateExact,
  combineMonths,
  topFieldsOf,
} from './brandFinalForecast.js'

export const FINAL_FIELDS = [
  'Final_Forecast_Qty',
  'Final_Forecast_Source',
  'Final_Forecast_Status',
  'MC_Decision_Value',
  'MC_Decision_Month',
  'MC_Decision_Status',
  'Final_Forecast_Brands',
  'Final_Forecast_Unallocated',
]

const isNull = (v) => v === null || v === undefined
const has = (v) => !isNull(v) && Number.isFinite(Number(v))
const sumOrNull = (rows, field) => {
  let any = false
  let s = 0
  for (const r of rows) {
    const v = r[field]
    if (isNull(v) || !Number.isFinite(Number(v))) continue
    any = true
    s += Number(v)
  }
  return any ? s : null
}
const articleOf = (r) => canonArticle(String(r?.['Item No.'] ?? '').trim())
const isPmRow = (r) => !isNull(r.Component_Forecast_Qty)

function byArticle(rows) {
  const out = new Map()
  for (const r of rows) {
    if (r.__unattributed) continue
    const a = articleOf(r)
    if (!a) continue
    const list = out.get(a)
    if (list) list.push(r)
    else out.set(a, [r])
  }
  return out
}

const biggestPm = (list) =>
  list.filter(isPmRow).sort((x, y) => Number(y.Component_Forecast_Qty) - Number(x.Component_Forecast_Qty))[0] ?? null

/**
 * One brand's pass: brand-level Recipe Kind on every row, and (when `withFinal`)
 * the brand's Final Forecast for `month` on one anchor row per article.
 *
 *   owners(article)  Set(brand) | null - null = ownership could not be read
 *   mc               { closed, byMonth } for decideMc
 *   pmBuildOk        the brand's recipe build returned rows
 *   kitchen          Set(article) used at the Central Kitchen / Bakery, or null
 *
 * Returns new row objects; the input is not mutated.
 */
export function stampBrandFinal(rows, { brand, month, owners, mc, pmBuildOk, withFinal = true, relabel = true, kitchen = null }) {
  const out = rows.map((r) => ({ ...r }))
  for (const [article, list] of byArticle(out)) {
    const own = owners ? owners(article) : null
    const pmRows = list.filter(isPmRow)
    const pm = pmRows.length ? sumOrNull(pmRows, 'Component_Forecast_Qty') : null
    const recipeBrand = own ? own.has(brand) : pmRows.length > 0
    const kind = recipeKindFor({ recipeBrand, pmDemand: (pm ?? 0) > 0 })
    if (relabel && own) for (const r of list) {
      r['Recipe Kind'] = kind
      r.Recipe_Kind_Basis = 'brand'
      r.Recipe_Kinds = [kind]
    }
    if (!withFinal) continue

    const nrRow = list.find((r) => r.NR_Brand_Forecast_Status !== undefined || r.NR_Brand_Latest_Neg !== undefined)
    const decision = recipeBrand ? decideMc({ article, brand, month, closed: mc?.closed, byMonth: mc?.byMonth }) : null
    const sel = selectBrandSource({
      recipeBrand,
      mc: decision,
      pm,
      pmBuildOk,
      nr: sumOrNull(list, 'NR_Brand_Forecast_Qty'),
      wh: sumOrNull(list, 'WH_Constant_Forecast_Qty'),
      latestNeg: list.some((r) => r.NR_Brand_Latest_Neg === true),
      allNeg: list.some((r) => r.NR_Brand_All_Neg === true),
      kitchenUse: Boolean(kitchen?.has(article)),
    })
    const anchor = (sel.source === FINAL_SOURCE.PRODUCT_MIX && biggestPm(list)) || nrRow || list[0]
    const entry = {
      brand,
      article,
      month,
      qty: sel.qty,
      source: sel.source,
      flag: own ? sel.flag : sel.flag === FINAL_FLAG.OK ? FINAL_FLAG.OWNERSHIP_UNAVAILABLE : sel.flag,
      recipeBrand,
      recipeKind: kind,
      negException: sel.negException,
      mcValue: decision?.value ?? null,
      mcMonth: decision?.month ?? null,
      mcStatus: decision?.status ?? null,
      mcLookback: decision?.lookback ?? null,
      pm,
      nr: sumOrNull(list, 'NR_Brand_Forecast_Qty'),
      wh: sumOrNull(list, 'WH_Constant_Forecast_Qty'),
      group: anchor['Recipe Group'] ?? null,
      item: anchor.Item ?? null,
      bu: anchor.BU ?? null,
      node: anchor['Node Type'] ?? null,
    }
    Object.assign(anchor, topFieldsOf([entry]), { Final_Forecast_Brands: [entry] })
  }
  return out
}

/** Every per-brand entry on these rows: Map('article|brand' -> [entry]). */
export function collectEntries(rows) {
  const out = new Map()
  for (const r of rows ?? []) {
    for (const e of r.Final_Forecast_Brands ?? []) {
      const k = `${e.article}|${e.brand}`
      const list = out.get(k)
      if (list) list.push(e)
      else out.set(k, [e])
    }
  }
  return out
}

/**
 * Month-by-month entries, one combined entry per article x brand:
 * Map(article -> Map(brand -> entry)).
 */
export function combineMonthlyEntries(monthlyRows) {
  const per = new Map()
  for (const rows of monthlyRows) {
    for (const [k, list] of collectEntries(rows)) {
      const held = per.get(k)
      if (held) held.push(...list)
      else per.set(k, [...list])
    }
  }
  const out = new Map()
  for (const list of per.values()) {
    list.sort((a, b) => String(a.month).localeCompare(String(b.month)))
    const e = combineMonths(list)
    if (!e) continue
    let m = out.get(e.article)
    if (!m) out.set(e.article, (m = new Map()))
    m.set(e.brand, e)
  }
  return out
}

const stripFinal = (r) => {
  if (!FINAL_FIELDS.some((f) => r[f] !== undefined)) return r
  const c = { ...r }
  for (const f of FINAL_FIELDS) delete c[f]
  return c
}

/**
 * A window of several months: the figure is the sum of each month's own,
 * independently decided Final Forecast (`entries` from combineMonthlyEntries).
 * Replaces whatever the window-level pass stamped. Only articles still on the
 * page get a figure - the page's filters have already decided which those are.
 */
export function stampMonthlyFinal(rows, entries, { brandSplit }) {
  const out = rows.map(r => {
    const a = articleOf(r)
    if (!a || !entries.has(a)) return r
    if (brandSplit) {
      const b = String(r.CHAINID ?? '').trim() || NON_BRAND
      if (!entries.get(a).has(b)) return r
    }
    return stripFinal(r)
  })
  const groups = new Map()
  for (const r of out) {
    if (r.__unattributed) continue
    const a = articleOf(r)
    if (!a || !entries.has(a)) continue
    const k = brandSplit ? `${a}|${String(r.CHAINID ?? '').trim()}` : a
    const list = groups.get(k)
    if (list) list.push(r)
    else groups.set(k, [r])
  }
  for (const [k, list] of groups) {
    const a = articleOf(list[0])
    const mine = entries.get(a)
    // A row with no brand carries the non-brand entry (see stampNonBrandFinal).
    const chosen = brandSplit ? [mine.get(k.slice(k.indexOf('|') + 1) || NON_BRAND)].filter(Boolean) : [...mine.values()]
    if (!chosen.length) continue
    const anchor = biggestPm(list) ?? list[0]
    const i = out.indexOf(anchor)
    out[i] = { ...anchor, ...topFieldsOf(chosen), Final_Forecast_Brands: chosen }
  }
  if (brandSplit) {
    for (const [a, mine] of entries) {
      const e = mine.get(NON_BRAND)
      if (!e || groups.has(`${a}|`) || !out.some((r) => articleOf(r) === a)) continue
      out.push(nonBrandRow(e, { Final_Forecast_Brands: [e], ...topFieldsOf([e]) }))
    }
  }
  return out
}

/*
 * DEMAND NO BRAND CARRIES - 16 Dec 2026, on request.
 *
 * An article no brand gives a figure for (none of its entries has a quantity)
 * but which the warehouse forecasts - it ships only to the Central Kitchen,
 * Bakery, FM sites, Head Office and the like - takes the WH Forecast as its
 * Final, as a 'Non-brand' entry: source 'WH Forecast', flag 'non_brand_wh', kept
 * at brand level and never split by branch. Runs after the brands are merged and
 * the warehouse-wide figures are added (`addWarehouseWide`), so the WH here is
 * the article's whole warehouse forecast - which, when no brand had a figure, is
 * the non-brand part. Not where a brand's Product Mix build failed: that stays
 * blank and flagged rather than being papered over.
 */
const whOf = (r) => {
  const v = r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty
  return has(v) ? Number(v) : null
}

const nonBrandRow = (e, fields) => ({
  CHAINID: null,
  'Recipe Group': e.group ?? '',
  Item: e.item ?? e.article,
  'Item No.': e.article,
  BU: e.bu ?? '',
  'Node Type': e.node ?? 'RAW',
  Component_Forecast_Qty: null,
  Component_Actual_Qty: null,
  Final_Forecast_Allocated: true,
  ...fields,
})

export function stampNonBrandFinal(rows, { month, brandSplit = false }) {
  const out = [...rows]
  const added = []
  for (const [article, list] of byArticle(out)) {
    const entries = list.flatMap((r) => r.Final_Forecast_Brands ?? [])
    if (entries.some((e) => has(e.qty) || e.brand === NON_BRAND || e.flag === FINAL_FLAG.PM_COVERAGE_UNAVAILABLE)) continue
    let wh = null
    let whRow = null
    for (const r of list) {
      const v = whOf(r)
      if (v === null) continue
      wh = (wh ?? 0) + v
      if (!whRow || v > whOf(whRow)) whRow = r
    }
    if (!(wh > 0)) continue
    const entry = {
      brand: NON_BRAND,
      article,
      month,
      qty: wh,
      source: FINAL_SOURCE.WAREHOUSE,
      flag: FINAL_FLAG.NON_BRAND_WH,
      recipeBrand: false,
      recipeKind: null,
      negException: false,
      mcValue: null,
      mcMonth: null,
      mcStatus: null,
      mcLookback: null,
      pm: null,
      nr: null,
      wh,
      group: whRow['Recipe Group'] ?? null,
      item: whRow.Item ?? null,
      bu: whRow.BU ?? null,
      node: whRow['Node Type'] ?? null,
    }
    // Split by brand: on the article's row with no brand, or a row of its own.
    const anchor = brandSplit ? list.find((r) => !String(r.CHAINID ?? '').trim()) : whRow
    if (!anchor) {
      added.push(nonBrandRow(entry, { ...topFieldsOf([entry]), Final_Forecast_Brands: [entry] }))
      continue
    }
    const all = [...(anchor.Final_Forecast_Brands ?? []), entry]
    out[out.indexOf(anchor)] = { ...anchor, ...topFieldsOf(all), Final_Forecast_Brands: all }
  }
  return [...out, ...added]
}

/**
 * The branch view's non-brand demand: never split, so one row per article on
 * the 'Brand level – not allocated' location when the table shows branches;
 * with only a branch filter it belongs to none of the picked branches and is
 * reported as unallocated on the article's row.
 */
export function nonBrandBranchFinal(rows, entries, { splitByBranch }) {
  const out = [...rows]
  const listOf = byArticle(out)
  for (const [article, m] of entries ?? []) {
    const e = m.get(NON_BRAND)
    if (!e || !has(e.qty)) continue
    if (splitByBranch) {
      const placed = { ...e, location: BRAND_LEVEL_LOCATION, allocation: 'brand_level_non_brand', brandQty: e.qty }
      out.push(nonBrandRow(e, { LocationID: BRAND_LEVEL_LOCATION, ...topFieldsOf([placed]), Final_Forecast_Brands: [placed] }))
      continue
    }
    const anchor = (listOf.get(article) ?? [])[0]
    if (!anchor) continue
    const i = out.indexOf(anchor)
    out[i] = { ...anchor, Final_Forecast_Unallocated: (Number(anchor.Final_Forecast_Unallocated) || 0) + Number(e.qty) }
  }
  return out
}

/** After the merge: a row carrying several brands' entries reads 'Mixed' where they differ. */
export function reconcileFinalTop(rows) {
  return rows.map((r) => {
    const list = r.Final_Forecast_Brands
    if (!Array.isArray(list) || list.length < 2) return r
    return { ...r, ...topFieldsOf(list) }
  })
}

/**
 * The branch split of one brand's Final Forecast - 16 Dec 2026.
 *
 *   Product Mix  shares of the brand's NATIVE branch Product Mix (`nativePm`),
 *                normalised, so the branches add to the brand figure exactly
 *   NR Brand     branch forecast sales x branch consumption rate (`nrWeigher`),
 *                normalised the same way
 *   WH Forecast  NEVER split: kept whole on a 'Brand level – not allocated' row
 *
 * Anything that cannot be placed on a branch reliably (no native mix, no branch
 * weights) goes to the same brand-level row rather than being spread by guess.
 *
 *   entries    Map(article -> entry) for THIS brand (single month, or combined
 *              months - each month's portion is split by its own source)
 *   nativePm   Map('article|loc' -> Product Mix)
 *   splitByBranch  the table shows LocationID; otherwise only `keep` branches
 *              are summed onto the brand's article row
 *   keep       Set(loc) | null - a branch filter
 */
export function allocateBranchFinal(rows, { brand, entries, nativePm, nrWeigher, splitByBranch, keep = null }) {
  const out = rows.map((r) => ({ ...stripFinal(r) }))
  const added = []
  const listOf = byArticle(out)
  for (const [article, entry] of entries) {
    const parts = entry.months?.length ? entry.months : [entry]
    const perLoc = new Map() // loc -> { qty, sources:Set, basis:Set }
    const put = (loc, qty, source, basis) => {
      const h = perLoc.get(loc) ?? { qty: 0, sources: new Set(), basis: new Set() }
      h.qty += qty
      h.sources.add(source)
      h.basis.add(basis)
      perLoc.set(loc, h)
    }
    for (const p of parts) {
      if (isNull(p.qty) || !p.source) continue
      const q = Number(p.qty)
      if (q === 0) continue
      let split = null
      let basis = 'brand_level'
      if (p.source === FINAL_SOURCE.PRODUCT_MIX) {
        const w = new Map()
        for (const [k, v] of nativePm) {
          const cut = k.lastIndexOf('|')
          if (k.slice(0, cut) === article && Number(v) > 0) w.set(k.slice(cut + 1), Number(v))
        }
        split = allocateExact(q, w)
        basis = split ? 'native_pm_share' : 'no_branch_product_mix'
      } else if (p.source === FINAL_SOURCE.NR_BRAND) {
        const weights = nrWeigher ? nrWeigher(article) : null
        const w = new Map()
        for (const [loc, h] of weights ?? []) if (Number(h?.weight) > 0) w.set(loc, Number(h.weight))
        split = allocateExact(q, w)
        basis = split ? 'nr_branch_weight' : 'no_branch_weights'
      }
      if (split) for (const [loc, v] of split) put(loc, v, p.source, basis)
      else put(BRAND_LEVEL_LOCATION, q, p.source, p.source === FINAL_SOURCE.WAREHOUSE ? 'brand_level_wh' : basis)
    }
    if (!perLoc.size) continue
    const mine = listOf.get(article) ?? []
    const entryFor = (h, loc) => ({
      brand,
      article,
      qty: h.qty,
      source: h.sources.size === 1 ? [...h.sources][0] : 'Mixed',
      flag: entry.flag,
      mcValue: entry.mcValue ?? null,
      mcMonth: entry.mcMonth ?? null,
      mcStatus: entry.mcStatus ?? null,
      location: loc,
      allocation: [...h.basis].join('+'),
      brandQty: entry.qty,
    })
    if (!splitByBranch) {
      // A branch filter alone: the picked branches' share, on the brand's row.
      let qty = 0
      let unallocated = 0
      const sources = new Set()
      for (const [loc, h] of perLoc) {
        if (loc === BRAND_LEVEL_LOCATION) unallocated += h.qty
        else if (!keep || keep.has(loc)) {
          qty += h.qty
          for (const s of h.sources) sources.add(s)
        }
      }
      const anchor = biggestPm(mine) ?? mine[0]
      if (!anchor) continue
      const e = { ...entryFor({ qty, sources, basis: new Set(['picked_branches']) }, null), unallocated }
      Object.assign(anchor, topFieldsOf([e]), { Final_Forecast_Brands: [e], Final_Forecast_Unallocated: unallocated || null })
      continue
    }
    for (const [loc, h] of perLoc) {
      if (keep && loc !== BRAND_LEVEL_LOCATION && !keep.has(loc)) continue
      const e = entryFor(h, loc)
      const here = mine.filter((r) => String(r.LocationID ?? '') === loc)
      const anchor = biggestPm(here) ?? here[0]
      const fields = { ...topFieldsOf([e]), Final_Forecast_Brands: [e] }
      if (anchor) Object.assign(anchor, fields)
      else
        added.push({
          LocationID: loc,
          'Recipe Group': entry.group ?? '',
          Item: entry.item ?? article,
          'Item No.': article,
          BU: entry.bu ?? '',
          'Node Type': entry.node ?? 'RAW',
          ...(entry.recipeKind ? { 'Recipe Kind': entry.recipeKind, Recipe_Kind_Basis: 'brand' } : {}),
          Component_Forecast_Qty: null,
          Component_Actual_Qty: null,
          Final_Forecast_Allocated: true,
          ...fields,
        })
    }
  }
  return [...out, ...added]
}

/** Native branch Product Mix for allocation: Map('article|loc' -> qty). */
export function nativePmOf(rows) {
  const out = new Map()
  for (const r of rows ?? []) {
    if (!isPmRow(r)) continue
    const a = articleOf(r)
    const loc = String(r.LocationID ?? '')
    if (!a || !loc) continue
    const k = `${a}|${loc}`
    out.set(k, (out.get(k) ?? 0) + (Number(r.Component_Forecast_Qty) || 0))
  }
  return out
}

/**
 * The brand-level entries a finished build carries, as
 * Map(article -> Map(brand -> entry)) - kept as they are (a combined
 * multi-month entry keeps its `months`), joined only if a pair appears twice.
 */
export function entriesFromRows(rows) {
  const out = new Map()
  for (const list of collectEntries(rows).values()) {
    const e = list.length === 1 ? list[0] : combineMonths(list)
    if (!e) continue
    let m = out.get(e.article)
    if (!m) out.set(e.article, (m = new Map()))
    m.set(e.brand, e)
  }
  return out
}

/** Per article: this brand's entry, from entries keyed 'article|brand'. */
export function entriesForBrand(byArticleBrand, brand) {
  const out = new Map()
  for (const [article, m] of byArticleBrand) {
    const e = m.get(brand)
    if (e) out.set(article, e)
  }
  return out
}

/* ---- Procurement v2 (routes/integration.js) ---- */

const BASIS_V2 = {
  'Product Mix': 'product_mix',
  'WH Forecast': 'warehouse',
  'NR Brand': 'nr_brand',
}

/** Pure: the v2 article rows from component-level rows carrying per-brand entries. */
export function articlesFromRows(rows) {
  const meta = new Map()
  for (const r of rows) {
    const raw = String(r['Item No.'] ?? '').trim()
    if (!raw) continue
    const k = String(Number(raw)) === 'NaN' ? raw : String(Number(raw))
    if (!meta.has(k)) meta.set(k, { article_number: raw, article: String(r.Item ?? '').trim(), unit: String(r.BU ?? '').trim() })
  }
  const out = []
  for (const [article, brands] of entriesFromRows(rows)) {
    const list = [...brands.values()].sort((a, b) => a.brand.localeCompare(b.brand))
    const withQty = list.filter((e) => e.qty !== null && e.qty !== undefined)
    if (!withQty.length) continue
    const sources = [...new Set(withQty.map((e) => e.source))]
    const m = meta.get(article) ?? { article_number: article, article: '', unit: '' }
    out.push({
      ...m,
      forecast_qty: withQty.reduce((s, e) => s + Number(e.qty), 0),
      basis: sources.length === 1 ? BASIS_V2[sources[0]] ?? 'mixed' : 'mixed',
      incomplete: withQty.length !== list.length,
      brands: list.map((e) => ({
        brand: e.brand,
        forecast_qty: e.qty ?? null,
        basis: e.source === 'Mixed' ? 'mixed' : BASIS_V2[e.source] ?? null,
        recipe_brand: Boolean(e.recipeBrand),
        status: e.flag ?? null,
        negative_exception: Boolean(e.negException),
        mc_decision_month: e.mcMonth ?? null,
        mc_decision_value: e.mcValue ?? null,
        mc_decision_status: e.mcStatus ?? null,
      })),
    })
  }
  return out
}
