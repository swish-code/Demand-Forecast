/**
 * Warehouse figures that belong to the ARTICLE, not to the row - counted once.
 *
 * WH opening, WH closing and Pending PO describe the one Central Warehouse pool
 * an article is held in. Every brand draws on the same pool, so Article Detail
 * puts the whole figure on each brand's row of that article - correctly: it is
 * the pool that brand is served from. Adding those rows together counts the
 * same stock once per brand. Found 1 Dec 2026 on 2 OZ CLEAR SOUFFLE CUP
 * (101600001): 116,000 in the warehouse, shown as 232,000 on the merged row
 * (Brand hidden) and 812,000 in the Total row (Brand shown, seven rows).
 *
 * The rule is the one Replenishment Planning already follows - "taken once,
 * never added" - and the one `Site_Outbound_Qty` uses in the Article Detail
 * fold: one value per article, then summed ACROSS articles, so a group of
 * several articles still reports their combined stock.
 *
 * Brand-specific quantities (WH forecast, outbound, ...) are not in this list
 * and keep being added across brands.
 */
export const WH_ONCE_KEYS = ['WH_Opening_SOH', 'WH_Closing_SOH', 'Open_PO_Qty']

const present = (v) => v !== null && v !== undefined && v !== ''

/** The article a row describes; '' for a row with no article number. */
export const articleOf = (row) => String(row?.['Item No.'] ?? '').trim()

/**
 * Note one row's warehouse figures into `memo` (Map article -> {key: value}).
 *
 * The first value seen for each article and key is kept; later rows of the
 * same article do not add to it. A row with no article number cannot be
 * matched to another, so it is kept on its own under `fallbackId`.
 */
export function rememberOnce(memo, row, fallbackId, keys = WH_ONCE_KEYS) {
  const id = articleOf(row) || `#${fallbackId}`
  let held = memo.get(id)
  if (!held) {
    held = {}
    memo.set(id, held)
  }
  for (const k of keys) if (!present(held[k]) && present(row?.[k])) held[k] = row[k]
  return memo
}

/** The sum over articles of the remembered value, or null when none had one. */
export function totalOnce(memo, key) {
  let seen = false
  let sum = 0
  for (const held of memo.values()) {
    if (!present(held[key])) continue
    seen = true
    sum += Number(held[key]) || 0
  }
  return seen ? sum : null
}

/**
 * A table total for one of these columns: each article's figure once.
 *
 * 0 rather than null when no row has a value - the same as the plain 'sum'
 * total it replaces, so an empty column's total reads as it always did.
 */
export function sumOncePerArticle(rows, key) {
  const memo = new Map()
  ;(rows ?? []).forEach((r, i) => rememberOnce(memo, r, i, [key]))
  return totalOnce(memo, key) ?? 0
}
