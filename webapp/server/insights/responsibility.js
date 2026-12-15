import { config } from '../config.js'
import { cached } from '../cache.js'
import { executeQuery } from '../powerbi/client.js'
import { warehouseToCostCentre } from '../powerbi/orderingChannel.js'
import { CHANNEL, classifyInbound, costCentreKind, isWarehouse, pathLabel } from './orderingChannel.js'
import { SOURCE } from './productionSource.js'

/**
 * Which department is RESPONSIBLE for an article, rather than where it last was.
 *
 * ESTABLISHED BY AUDIT, 18 NOV 2026, and measured before it was written.
 *
 * The site pages used to be pinned with `Prod_Source` alone, and that worked
 * only because they also carried `lockNodeTypes: ['PA','PREP']`. `Prod_Source`
 * means "the last PRODUCTION SITE to issue this" - which for a PA article is
 * where it was made, and for a RAW one is merely where it passed through. The
 * node-type lock hid the difference by keeping RAW off those pages entirely.
 *
 * Removing that lock exposed it. Measured over 2026-05-01..2026-10-31, pinning
 * on `Prod_Source` alone put `SPONGE PAD`, `SUGAR DARK BROWN`, `YIEST DRY
 * SAF-INSTANT` and `HP 106A CARTRIDGE` on the Bakery and Production pages - the
 * bakery handing on a sack of sugar is not the bakery making anything. So the
 * production test now asks for a PA row as well as the site, and those four
 * articles land on Stock Article alone, where the warehouse supplies them.
 *
 * THE THREE TESTS, and the evidence each one rests on:
 *
 *   Central Warehouse   the warehouse has EVER issued this article
 *                       (`warehouseSourcedArticles`, no time window - an
 *                       article it supplied last year is still its
 *                       responsibility), or a supplier delivers it straight to
 *                       a brand or store, which procurement still owns.
 *
 *   Central Kitchen     a PA row whose `Prod_Source` is the kitchen - it is
 *                       MADE there - or an article a supplier delivers into
 *                       CKU/CPU, which the kitchen buys for itself.
 *
 *   Swish Bakery        the same two tests, for the bakery.
 *
 * Nothing here reads a brand-to-brand transfer, so one brand lending stock to
 * another creates no departmental responsibility anywhere - which is what the
 * old "transferred from" reading got wrong, and why it is not used.
 *
 * AN ARTICLE CAN BELONG TO SEVERAL DEPARTMENTS, deliberately. `BBT WET BATTER`
 * is made at the bakery AND supplied by the warehouse, and both departments
 * genuinely have work to do about it. Measured: 24 articles carry more than one
 * responsibility. Their rows are therefore shown on more than one page and
 * MUST NOT be added across pages.
 */

export const DEPARTMENT = {
  WAREHOUSE: 'Central Warehouse',
  CK: 'Central Kitchen / CPU',
  BAKERY: 'Swish Bakery',
  OTHERS: 'Others',
}

/** Display order, and the set a request may legitimately name. */
export const DEPARTMENTS = [
  DEPARTMENT.WAREHOUSE,
  DEPARTMENT.CK,
  DEPARTMENT.BAKERY,
  DEPARTMENT.OTHERS,
]

/**
 * The cost centres each buying department receives its own deliveries at.
 *
 * Spelled as `fact_po_period_lifecycle[Cost Center]` holds them, which is the
 * rolled-up value `warehouseToCostCentre` resolves a receiving location to.
 */
const BUYS_AT = new Map([
  [DEPARTMENT.CK, 'CKU/CPU'],
  [DEPARTMENT.BAKERY, 'SWISH BAKERY'],
])

/** The production site each department's own output is classified under. */
const MAKES_AT = new Map([
  [DEPARTMENT.CK, SOURCE.CK],
  [DEPARTMENT.BAKERY, SOURCE.BAKERY],
])

/**
 * Prep steps belong to the two departments that do prep work.
 *
 * A prep step carries no article number in any of the nine models - 45,312 of
 * 45,312 rows blank, measured 3 Nov 2026 - so no movement can ever be joined to
 * it and no test below can place it. It is therefore placed by what it IS.
 *
 * THIS IS AN EXEMPTION, NOT AN ATTRIBUTION: nothing in the data says which of
 * the two sites made a given prep step, which is why the same step appears on
 * both pages and why their PREP totals must never be added together. The same
 * rule `PREP_SOURCES` has always applied, carried over unchanged.
 */
const PREP_DEPARTMENTS = [DEPARTMENT.CK, DEPARTMENT.BAKERY]

const norm = (v) => String(v ?? '').trim()
const eq = (a, b) => norm(a).toUpperCase() === norm(b).toUpperCase()
const val = (r, k) => r[k] ?? r[`[${k}]`]

/** The latest six WHOLE months - the window `productionSource.js` uses. */
function window6(now = new Date()) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 5, 1))
  const iso = (d) => d.toISOString().slice(0, 10)
  return { from: iso(start), to: iso(end) }
}

const daxDate = (iso) => {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number)
  return `DATE(${y},${m},${d})`
}

/**
 * article -> [{ cc, qty, channel }] - every supplier receipt in the window.
 *
 * One read of `fact_grn_line`, aggregated in the model to article x receiving
 * location - about 3,000 rows over six months, measured 18 Nov 2026. It is the
 * inbound half of what `channelsForWindow` already fetches, but it cannot share
 * that call: `channelsForWindow` reads the READER'S window, and page membership
 * has to stand on a fixed one or a short date selection would empty the pages.
 *
 * Cached on the window, so it is fetched once per process per month rather than
 * per request - the same treatment `productionSourceByArticle` gets.
 *
 * SPLIT OUT OF `purchasesByArticle` ON 28 NOV 2026, unchanged in what it reads.
 *
 * Two callers now want this one read and they want different slices of it:
 * `purchasesByArticle` keeps the deliveries that bypass the warehouse, which is
 * what decides page membership, and `receiptsByArticle` keeps the warehouse's
 * own deliveries as well, which is what the direction column needs. Asking
 * Power BI twice for the same six months to answer both would be the easy
 * mistake - so the read is cached once and each caller filters it.
 */
export async function grnByArticle({ now = new Date() } = {}) {
  const w = config.warehouse
  if (!w?.datasetId || !w?.workspaceId) return new Map()
  const { from, to } = window6(now)

  return cached(`responsibility:grn:${from}:${to}`, async () => {
    const mapping = await warehouseToCostCentre().catch(() => null)
    const rows = await executeQuery(
      `EVALUATE
SUMMARIZECOLUMNS(
  fact_grn_line[Article No.],
  fact_grn_line[Warehouse],
  FILTER(
    ALL(fact_grn_line[GRN Delivery Date]),
    fact_grn_line[GRN Delivery Date] >= ${daxDate(from)}
      && fact_grn_line[GRN Delivery Date] <= ${daxDate(to)}
  ),
  "LastQty",
    VAR d = CALCULATE(MAX(fact_grn_line[GRN Delivery Date]),
      FILTER(fact_grn_line, fact_grn_line[GRN Base Qty] <> 0))
    RETURN CALCULATE(SUM(fact_grn_line[GRN Base Qty]),
      fact_grn_line[GRN Delivery Date] = d)
)`,
      w.datasetId,
      { bulk: true, workspace: w.workspaceId }
    )

    const out = new Map()
    for (const r of rows ?? []) {
      const article = norm(val(r, 'Article No.'))
      if (!article) continue
      const where = norm(val(r, 'Warehouse')).toLowerCase()
      const cc = mapping?.get(where) ?? null
      // An unmapped receiving location is not evidence of a purchase; the
      // Transaction Type column surfaces it as Needs Review instead.
      if (!cc) continue
      /*
       * Classified HERE, by the SAME test the Transaction Type column applies,
       * so no caller can disagree with that column about what a receipt is.
       * The two slices below are taken off this one verdict.
       */
      const qty = Number(val(r, 'LastQty')) || 0
      if (!out.has(article)) out.set(article, [])
      out.get(article).push({ cc, qty, channel: classifyInbound({ costCentre: cc, qty }) })
    }

    console.log(`  [responsibility] GRN ${from}..${to}: ${out.size} articles`)
    return out
  })
}

/**
 * article -> the cost centres a SUPPLIER delivered it to, in the window.
 *
 * The warehouse's own deliveries are EXCLUDED, which is what makes this the
 * membership test: `classifyInbound` calls a delivery into the warehouse
 * ordinary purchasing rather than a direct supply, and only the deliveries that
 * bypass the warehouse say a department buys for itself.
 *
 * Unchanged in meaning since 18 Nov 2026; it now takes its rows from
 * `grnByArticle` instead of reading Power BI itself. It still throws rather
 * than answering empty - see the note that follows, which is the whole reason
 * the read is not allowed to swallow its own error.
 *
 * IT THROWS ON FAILURE RATHER THAN ANSWERING EMPTY - fixed 21 Nov 2026.
 *
 * The read used to catch its own error and return null, which this function
 * then turned into an empty Map. That is a successfully resolved answer as far
 * as `cached` is concerned, so the emptiness was STORED for the whole window:
 * one throttled minute and every article a site buys direct - TOMATO FRESH,
 * DILL LEAVES FRESH and the rest - silently stopped being that site's business
 * and moved to Others, for a month, with nothing on screen to say so.
 *
 * Throwing keeps the cache empty and lets the caller tell "nobody buys direct"
 * from "we could not ask", which is the distinction the whole guard rests on.
 */
export async function purchasesByArticle({ now = new Date() } = {}) {
  const { from, to } = window6(now)
  const grn = await grnByArticle({ now })

  return cached(`responsibility:purchases:${from}:${to}`, async () => {
    const out = new Map()
    for (const [article, receipts] of grn) {
      for (const { cc, channel } of receipts) {
        if (channel !== CHANNEL.DIRECT) continue
        if (!out.has(article)) out.set(article, new Set())
        out.get(article).add(pathLabel(cc))
      }
    }
    console.log(`  [responsibility] purchases ${from}..${to}: ${out.size} articles`)
    return out
  })
}

/**
 * article -> the cost centres a supplier delivered it INTO, warehouse included.
 *
 * Added 28 Nov 2026, for the Inbound side of the direction column.
 *
 * WHY THIS IS NOT `purchasesByArticle`. That function answers "does this
 * department buy for itself", and it deliberately drops the warehouse's own
 * deliveries because buying into the warehouse is what the warehouse does and
 * says nothing about who is responsible. The direction column asks a different
 * question - "did stock arrive at this page's site" - and for Stock Article a
 * supplier delivery is the commonest way it ever does.
 *
 * WHY IT IS NOT `transfersByArticle` EITHER. That reads `fact_outbound_line`,
 * where both ends are cost centres. A supplier is not a cost centre and has no
 * row there; the goods enter the business through `fact_grn_line`. The
 * direction column read only the transfer table, which is exactly why
 * `Supplier → Warehouse` never counted as Inbound.
 *
 * KEPT OUT OF `departmentsForRow` ON PURPOSE. This changes what a direction
 * cell says; it must not change which rows are on a page. A supplier delivery
 * into the warehouse is not new evidence of responsibility - `whSupplied`
 * already decides that - and routing it through membership would quietly move
 * articles between pages under cover of a column change.
 *
 * Returns, zero lines and unresolvable cost centres are all excluded, by the
 * verdict `grnByArticle` already recorded. The sign is re-tested rather than
 * inferred from the verdict.
 */
export async function receiptsByArticle({ now = new Date() } = {}) {
  const { from, to } = window6(now)
  const grn = await grnByArticle({ now })

  return cached(`responsibility:receipts:${from}:${to}`, async () => {
    const out = new Map()
    for (const [article, receipts] of grn) {
      for (const { cc, qty, channel } of receipts) {
        if (!(qty > 0)) continue
        // A Purchase, or the warehouse receipt that is left deliberately
        // unnamed in the Transaction Type column. Nothing else: `REVIEW` means
        // the cost centre could not be resolved, and a null that is not the
        // warehouse means the cost centre is excluded.
        if (channel !== CHANNEL.DIRECT && !(channel === null && isWarehouse(cc))) continue
        if (!out.has(article)) out.set(article, new Set())
        out.get(article).add(cc)
      }
    }
    console.log(`  [responsibility] receipts ${from}..${to}: ${out.size} articles`)
    return out
  })
}

/** The two directions, and the value shown when an article did both. */
export const DIRECTION = { IN: 'Inbound', OUT: 'Outbound' }
export const DIRECTIONS = [DIRECTION.IN, DIRECTION.OUT]

/**
 * article -> { from: Set(costCentre), to: Set(costCentre) } over the window.
 *
 * Added 21 Nov 2026, for the inbound half of the three department pages.
 *
 * WHY THIS IS ITS OWN READ rather than `channelsForWindow`'s data, which
 * already holds both ends of every transfer: that function reads the READER'S
 * window and keeps only the LATEST movement. Page membership cannot depend on
 * either - a one-week date selection would empty the pages, and an article's
 * owner is not decided by whichever movement happened to be last. So this asks
 * the same fixed six whole months the rest of the rule uses, and keeps every
 * movement in it rather than the last.
 *
 * One aggregated read, article x source x destination: 3,989 rows for October
 * alone, measured 21 Nov 2026, so roughly 20,000 over six months. Cached on
 * the window like its neighbours, so it is fetched once per process per month.
 *
 * Throws rather than resolving empty, for the reason `purchasesByArticle`
 * does: an empty map cached for a month would quietly unclaim every article a
 * facility only receives.
 */
export async function transfersByArticle({ now = new Date() } = {}) {
  const w = config.warehouse
  if (!w?.datasetId || !w?.workspaceId) return new Map()
  const { from, to } = window6(now)

  return cached(`responsibility:transfers:${from}:${to}`, async () => {
    const rows = await executeQuery(
      `EVALUATE
SUMMARIZECOLUMNS(
  fact_outbound_line[Article No.],
  fact_outbound_line[Mapped Cost Center/Store],
  fact_outbound_line[Mapped Transfer To],
  DATESBETWEEN(dim_date[Date], ${daxDate(from)}, ${daxDate(to)}),
  FILTER(
    ALL(fact_outbound_line[Status Group]),
    fact_outbound_line[Status Group] IN {${(w.statuses ?? []).map((s) => `"${s}"`).join(', ')}}
  ),
  "Qty", SUM(fact_outbound_line[Action Base Qty])
)`,
      w.datasetId,
      { bulk: true, workspace: w.workspaceId }
    )

    const out = new Map()
    for (const r of rows ?? []) {
      const article = norm(val(r, 'Article No.'))
      if (!article) continue
      // A zero or negative line is a correction, not a movement.
      if (!((Number(val(r, 'Qty')) || 0) > 0)) continue
      const src = norm(val(r, 'Mapped Cost Center/Store'))
      const dst = norm(val(r, 'Mapped Transfer To'))
      /*
       * PAIRS, not two sets - 21 Nov 2026.
       *
       * This held `{ from: Set, to: Set }`, which answers "did it ever leave
       * here" and "did it ever arrive here" and nothing else. The moment the
       * two ends are filed separately, the fact that `CKU/CPU -> Central
       * Warehouse` was ONE movement is gone, so a row reading "Inbound +
       * Outbound" could not say where the inbound came from. Keeping the pair
       * costs one object per movement and answers both questions.
       */
      if (!src && !dst) continue
      if (!out.has(article)) out.set(article, [])
      out.get(article).push({ from: src, to: dst })
    }

    console.log(`  [responsibility] transfers ${from}..${to}: ${out.size} articles`)
    return out
  })
}

/** Is this cost centre the department's own facility? */
function isFacility(cc, dept) {
  if (!cc) return false
  // The warehouse arrives under several spellings; `isWarehouse` knows them.
  if (dept === DEPARTMENT.WAREHOUSE) return isWarehouse(cc)
  return eq(cc, MOVES_AS.get(dept))
}

/** Did anything arrive at / leave this department's facility? */
const movedInto = (moves, dept) => (moves ?? []).some((m) => isFacility(m.to, dept))
const movedOutOf = (moves, dept) => (moves ?? []).some((m) => isFacility(m.from, dept))

/**
 * Did a SUPPLIER deliver straight into this department's facility?
 *
 * The second way stock arrives, and until 28 Nov 2026 the direction column
 * could not see it at all - see `receiptsByArticle` for why the transfer table
 * has no row for a supplier. There is no outbound counterpart: goods leaving
 * for a supplier are recorded as a negative GRN line, which `grnByArticle`
 * classifies as a return and this never sees.
 */
const deliveredInto = (receipts, article, dept) => {
  const got = receipts?.get(norm(article))
  if (!got?.size) return false
  for (const cc of got) if (isFacility(cc, dept)) return true
  return false
}

/**
 * Who this facility received from, or sent to.
 *
 * `direction` is 'in' or 'out'. Returns the OTHER end of each movement the
 * facility was part of - which is the question "Inbound + Outbound" raises and
 * could not answer while the two ends were filed in separate sets.
 *
 * Spelled with `pathLabel`, so the warehouse reads "Central Warehouse" here
 * exactly as it does in the Path column rather than "MAIN WAREHOUSE".
 */
export function counterpartiesFor(article, dept, transfers, direction, receipts = null) {
  if (!dept || dept === DEPARTMENT.OTHERS) return []
  const out = new Map()
  /*
   * The supplier is a counterparty like any other, and on Stock Article it is
   * usually the only inbound one. Named "Supplier" rather than by company,
   * because `fact_grn_line` is aggregated to article x receiving location here
   * and the vendor is not in the result - the Path column has said "Supplier"
   * in the same situation since 21 Oct, so the two agree.
   */
  if (direction === 'in' && deliveredInto(receipts, article, dept)) out.set('SUPPLIER', 'Supplier')
  const moves = transfers?.get(norm(article))
  for (const m of moves ?? []) {
    const mine = direction === 'in' ? m.to : m.from
    const theirs = direction === 'in' ? m.from : m.to
    if (!isFacility(mine, dept) || !theirs) continue
    // A facility moving stock to itself is a re-bin, not a counterparty.
    if (isFacility(theirs, dept)) continue
    const label = pathLabel(theirs)
    if (label) out.set(label.toUpperCase(), label)
  }
  return [...out.values()].sort()
}

/**
 * Which way an article moved, from one department's point of view.
 *
 * Returns 'Inbound', 'Outbound', 'Inbound + Outbound', or null where that
 * facility neither sent nor received it - which is normal for an article it
 * only buys or only makes, and is shown as a dash rather than as a direction.
 *
 * `Others` has no facility, so it has no direction either.
 */
export function transferTypeFor(article, dept, transfers, receipts = null) {
  if (!dept || dept === DEPARTMENT.OTHERS) return null
  const moves = transfers?.get(norm(article))
  /*
   * A SUPPLIER DELIVERY IS INBOUND - 28 Nov 2026, on request.
   *
   * The stated rule for Stock Article is "inbound when the warehouse is the
   * destination, example Supplier → Warehouse", and that example was the one
   * case the column could not see: it read the transfer table alone, where a
   * supplier has no row. An article the warehouse buys and issues read
   * Outbound, which is a true half of a sentence.
   */
  const bought = deliveredInto(receipts, article, dept)
  if (!moves?.length && !bought) return null
  const out = movedOutOf(moves, dept)
  const into = movedInto(moves, dept) || bought
  if (out && into) return `${DIRECTION.IN} + ${DIRECTION.OUT}`
  if (into) return DIRECTION.IN
  if (out) return DIRECTION.OUT
  return null
}

/**
 * The latest movement on ONE side of this department's facility.
 *
 * ADDED 28 NOV 2026, on request: "when inbound filtered, show all articles
 * transferred inbound... show only inbound path and inbound transaction type."
 *
 * Until today an Inbound selection kept the row and left every cell alone, so
 * an article the warehouse buys in and issues out read `Inbound + Outbound`,
 * `Central Warehouse → SS` and `Issue to Store` - three cells about the
 * OUTBOUND half, on a row the reader had asked to see the inbound half of.
 *
 * `legs` are `channelsForWindow`'s, so this answers over the READER'S date
 * range rather than the fixed six months the rest of this file uses. That is
 * deliberate and it is the point: a reader asking "what came in" is asking
 * about the dates on screen. Page MEMBERSHIP is untouched by it - that still
 * rests on the six months, so narrowing a direction never moves an article
 * between pages.
 *
 * Returns null where the facility had no movement on that side, which is how
 * the caller knows to drop the row.
 */
export function legFor(legs, dept, direction) {
  if (!dept || dept === DEPARTMENT.OTHERS) return null
  const end = direction === DIRECTION.IN ? 'to' : 'from'
  /*
   * A RE-BIN MATCHES BOTH ENDS, AND MUST NOT WIN EITHER - 5 Dec 2026.
   *
   * `Central Warehouse -> Central Warehouse` is this department at both ends,
   * so it satisfies the inbound test AND the outbound test. Being a month-end
   * correction it is also usually the latest thing in the window, which is how
   * BEEF TOPSIDE came to read `Moved within Central Warehouse` on Stock
   * Article for October while fourteen legs sat behind it - six of them
   * `Central Warehouse -> <brand>` issues.
   *
   * Same rule as `overridingNote` in powerbi/orderingChannel.js, and the same
   * reason `classifyTransfer` gives for returning null: moving stock to
   * yourself is a correction, not a transfer between two cost centres. It
   * still answers when it is the only thing this department did, so a genuine
   * within-location movement is never silently dropped.
   */
  const sameSite = (l) =>
    String(l?.from ?? '').trim().toLowerCase() === String(l?.to ?? '').trim().toLowerCase()
  /*
   * The preference is taken across BOTH directions of THIS department, not per
   * direction and not globally.
   *
   * Per direction is not enough: a re-bin is this department at both ends, so
   * on the side that has no real leg it would still win, and the caller - which
   * takes the newer of inbound and outbound - would hand it straight back.
   * That is how `Moved within Central Warehouse` survived the first attempt at
   * this fix.
   *
   * Globally is too much: an article whose ONLY warehouse activity is a re-bin
   * must still report it, even when it moved between two other cost centres in
   * the same window.
   */
  const touchesMe = (l) =>
    (isFacility(l?.from, dept) || isFacility(l?.to, dept)) && !(l.at && !isFacility(l.at, dept))
  const hasRealLeg = (legs ?? []).some((l) => touchesMe(l) && !sameSite(l))
  const pool = hasRealLeg ? (legs ?? []).filter((l) => !sameSite(l)) : legs ?? []
  let best = null
  for (const l of pool) {
    if (!isFacility(l?.[end], dept)) continue
    /*
     * A Swish -> Swish movement is recorded once per end, and only the end
     * that IS this facility carries the channel this side should show:
     * `Central Warehouse → CKU/CPU` is Internal TRF OUT at the warehouse and
     * Internal TRF IN at the kitchen, from the one movement.
     */
    if (l.at && !isFacility(l.at, dept)) continue
    const newer =
      !best || l.date > best.date || (l.date === best.date && (l.stamp ?? '') > (best.stamp ?? ''))
    if (newer) best = l
  }
  return best
}

/**
 * Which departments are responsible for ONE row.
 *
 * Per row rather than per article, because an article can be a PA line in one
 * recipe and a RAW line in another, and only the PA line is the kitchen's
 * output. Taking the article's node types in aggregate would put the raw
 * reading on a production page too.
 *
 * Returns a Set, possibly holding several departments - see the header.
 */
export function departmentsForRow({
  article,
  nodeType,
  whSupplied,
  prodSource,
  purchases,
  transfers,
}) {
  const type = norm(nodeType).toUpperCase()
  // Placed by what it is, because nothing can look it up - see PREP_DEPARTMENTS.
  if (type === 'PREP') return new Set(PREP_DEPARTMENTS)

  const id = norm(article)
  if (!id) return new Set([DEPARTMENT.OTHERS])

  const boughtAt = purchases?.get(id) ?? null
  const moved = transfers?.get(id) ?? null
  const held = new Set()

  // The warehouse: it supplies the article, or procurement buys it straight in.
  if (whSupplied?.has(id)) held.add(DEPARTMENT.WAREHOUSE)
  else if (boughtAt && [...boughtAt].some((cc) => costCentreKind(cc) === 'brand'))
    held.add(DEPARTMENT.WAREHOUSE)

  // The two making departments: they make it, or they buy it for themselves.
  for (const dept of MAKES_AT.keys()) {
    const makes = type === 'PA' && prodSource?.get(id) === MAKES_AT.get(dept)
    const buys = boughtAt && [...boughtAt].some((cc) => eq(cc, BUYS_AT.get(dept)))
    if (makes || buys) held.add(dept)
  }

  /*
   * RECEIVING IT IS RESPONSIBILITY TOO - 21 Nov 2026, on request.
   *
   * Every test above asks what a facility SENDS OUT, MAKES or BUYS. An article
   * transferred INTO it - the warehouse restocking the kitchen, the kitchen
   * sending a prep to the bakery - belonged to nobody by those tests, so the
   * receiving facility never saw it.
   *
   * Measured over October 2026: 339 articles reached the kitchen and left it
   * again by no route it owned, and 148 reached the bakery. Both pages were
   * simply missing them. (The warehouse was missing one, because almost
   * everything it receives it also issues.)
   *
   * Deliberately NOT applied to brand-to-brand movements: `isFacility` only
   * matches the three Swish facilities, so one brand sending stock to another
   * still creates no responsibility anywhere. That rule is unchanged.
   */
  /*
   * ISSUING IT IS RESPONSIBILITY TOO - 5 Dec 2026, on request ("articles
   * handled there").
   *
   * `movedOutOf` has existed beside `movedInto` since 21 Nov and was never
   * consulted here, so RECEIVING created responsibility and SENDING did not.
   * The warehouse did not show the gap, because `whSupplied` gives it
   * source-side membership by a separate, unbounded test; the two making
   * departments had no equivalent and so could issue an article all month and
   * never see it.
   *
   * Measured on BBT Wet Batter (106400059): a `CKU/CPU -> BBT` leg in the
   * window, and the article absent from Production entirely.
   *
   * This widens membership and widens nothing else. It says a facility that
   * handled the goods is accountable for them; it does NOT say the facility
   * made them - that remains `type === 'PA' && prodSource`, which is what
   * keeps RAW off a production page on movement evidence alone.
   */
  if (moved) {
    for (const dept of [DEPARTMENT.WAREHOUSE, ...MAKES_AT.keys()]) {
      if (movedInto(moved, dept) || movedOutOf(moved, dept)) held.add(dept)
    }
  }

  if (!held.size) held.add(DEPARTMENT.OTHERS)
  return held
}

/**
 * Does this row belong on a page pinned to `wanted`?
 *
 * `wanted` is a Set of department names. An empty set means "nothing is
 * permitted", which is what an account with no qualifying grant resolves to -
 * and it must answer no rather than yes, or a restriction would open the page
 * it was meant to close.
 */
export function rowBelongs(departments, wanted) {
  if (!wanted) return true
  for (const d of departments) if (wanted.has(d)) return true
  return false
}

/**
 * The cost centre each department appears as in a Path cell.
 *
 * `Others` is absent deliberately: it is the absence of a department, so there
 * is no leg that belongs to it and nothing to narrow its paths to.
 */
const MOVES_AS = new Map([
  [DEPARTMENT.WAREHOUSE, 'Central Warehouse'],
  [DEPARTMENT.CK, 'CKU/CPU'],
  [DEPARTMENT.BAKERY, 'SWISH BAKERY'],
])

/** Said where the article moved in the window, but never through this page's own site. */
const noLegLine = (department) => `No ${department} movement in this window`

/**
 * The Path cell, narrowed to the legs the PAGE'S OWN department took part in.
 *
 * WHY THIS EXISTS - 18 NOV 2026, on the user seeing it.
 *
 * The Path column is the article's LATEST movement in the reader's date range;
 * page membership is departmental responsibility, which has no date range at
 * all (see the header). The two therefore disagree constantly and legitimately:
 * an article the warehouse supplies, whose most recent movement happened to be
 * `SS → SS-PLC`, is correctly on Stock Article and printed a leg belonging to
 * nobody on that page. Read down the column it looks like a leaking filter.
 *
 * So the cell is narrowed to legs with this department at one end or the other.
 * BOTH ends count: `SWISH BAKERY → Central Warehouse` is stock arriving into
 * the warehouse, which is exactly the warehouse's business to see.
 *
 * NOTHING IS DROPPED FROM THE PAGE by this - it is a column, not a filter. An
 * article whose every leg belonged to another department keeps its row and is
 * told so in words, because a cell emptied by a rule reads as missing data.
 * That was measured on the Transaction Type column on 5 Nov and is the same
 * mistake `pathsForBrand` fixed with its own note line.
 *
 * The notes `pathsForBrand` already added - "Not transferred to BBT" - carry no
 * arrow and are about the row's BRAND, not about any department. They are kept
 * whatever happens here; narrowing by department must not answer a question
 * about a brand.
 */
export function pathsForDepartment(paths, department) {
  const site = MOVES_AS.get(department)
  const list = (paths ?? []).filter(Boolean).map(String)
  if (!site || !list.length) return list

  const want = norm(site).toUpperCase()
  const legs = list.filter((p) => p.includes('→'))
  const notes = list.filter((p) => !p.includes('→'))
  // No leg at all means nothing moved; there is nothing to narrow or to report.
  if (!legs.length) return list

  const kept = legs.filter((p) =>
    p.split('→').some((end) => norm(end).toUpperCase() === want)
  )
  return kept.length ? [...kept, ...notes] : [noLegLine(department), ...notes]
}

export const SUPPLY_SOURCE = {
  WAREHOUSE: 'Warehouse Supply',
  DIRECT: 'Direct Supply',
  BOTH: 'Both',
  UNCLASSIFIED: 'Unclassified',
}

/**
 * How an article reaches a production site: Warehouse Supply, Direct Supply,
 * Both, or Unclassified.
 *
 * Observed over the last six whole months — the same window `transfersByArticle`
 * and `grnByArticle` cover. This is a classification of historical supply
 * routing, not a forecast or purchasing instruction.
 *
 * Per article AND destination: the same article may be warehouse-supplied to
 * CK/CPU but direct-supplied to Bakery.
 */
export function supplySourceForSite(article, dept, transfers, grn) {
  if (!dept || dept === DEPARTMENT.OTHERS || dept === DEPARTMENT.WAREHOUSE) return null
  const id = norm(article)
  if (!id) return SUPPLY_SOURCE.UNCLASSIFIED

  const moves = transfers?.get(id)
  const warehouseSupplied = (moves ?? []).some(
    (m) => isFacility(m.from, DEPARTMENT.WAREHOUSE) && isFacility(m.to, dept)
  )

  const receipts = grn?.get(id)
  const directSupplied = (receipts ?? []).some(
    (r) => r.channel === CHANNEL.DIRECT && isFacility(r.cc, dept)
  )

  if (warehouseSupplied && directSupplied) return SUPPLY_SOURCE.BOTH
  if (warehouseSupplied) return SUPPLY_SOURCE.WAREHOUSE
  if (directSupplied) return SUPPLY_SOURCE.DIRECT
  return SUPPLY_SOURCE.UNCLASSIFIED
}
