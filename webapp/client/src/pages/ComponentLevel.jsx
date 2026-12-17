import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, fmtInt, fmtQty, fmtPct, fmtDate, downloadCsv } from '../api.js'
import { isFutureWindow } from '../window.js'
import { useData } from '../useData.js'
import { W } from '../columns.js'
import { averageScore, weightedScore } from '../scores.js'
import { FmNotice, Panel, ErrorBanner, ChartSkeleton, Empty, Pill, MetricCard } from '../components/ui.jsx'
import { BrandTag } from '../components/BrandTag.jsx'
import { DataTable } from '../components/DataTable.jsx'
import { WH_ONCE_KEYS, rememberOnce, sumOncePerArticle, totalOnce } from '../whOnce.js'
import { whAccuracy, coveredByStock, whRatioAccuracy } from '../whAccuracy.js'
import { mixAccuracy } from '../mixAccuracy.js'
import AccPct from '../components/AccPct.jsx'
import { direction, weightedCloseness } from '../accuracy.js'

import { exportFileName } from '../exportName.js'
import { ArticleUsage } from '../components/ArticleUsage.jsx'
import { ArticleFinder } from '../components/ArticleFinder.jsx'
import ReplenishmentPlanning from '../components/ReplenishmentPlanning.jsx'
import PurchaseRequest from '../components/PurchaseRequest.jsx'
import { PrepareProductionPlan } from './PrepareProductionPlan.jsx'
import { IconDownload } from '../components/Icons.jsx'

/**
 * Production type, coloured by how far through production the item is:
 * bought in, prepped, then assembled into a product article.
 *
 * Three categories is few enough for colour to carry, unlike the nine brands.
 * The label is still spelled out in every pill, so the colour is reinforcement
 * rather than the only way to tell them apart.
 */
const TYPE_TONE = { RAW: 'type-raw', PREP: 'type-prep', PA: 'type-pa' }

/*
 * The two directions, spelled exactly as `DIRECTION` on the server stamps them
 * (insights/responsibility.js). Named here rather than inlined so a rename on
 * one side shows up as a failing test on the other instead of as a pill that
 * silently loses its colour.
 */
const DIRECTION_IN = 'Inbound'
const DIRECTION_OUT = 'Outbound'

/** Ladder order, and how each rung reads. Mirrors whClassify.js on the server. */
const STATUS_TONE = {
  Active: 'green',
  'Slow-Moving': 'amber',
  'Super Slow-Moving': 'amber',
  'Non-Moving': 'red',
  'To Be Deactivated': 'slate',
  'Never shipped': 'slate',
}

/**
 * The cover target the replenishment column aims at, in months.
 *
 * Kept in step with `TARGET_COVER_MONTHS` in `server/insights/storeStock.js`,
 * which is where it was chosen and where the sweep that chose it is written up.
 * It appears here only to be said out loud in a tooltip.
 */
const TARGET_COVER = 1.25

/**
 * The tooltip for a stock balance, naming the day it was actually read on.
 *
 * `Stock_As_At` is the window’s last day whenever the inventory feed has one,
 * and the newest day it does hold when that day has not happened yet. The two
 * cases read differently and the reader needs to be able to tell them apart,
 * so the sentence changes rather than the number being quietly relabelled.
 */
function asAtTitle(row, what = "The shops’ closing stock") {
  const day = row?.Stock_As_At
  if (!day) return `${what} on the last day of the selected range.`
  return (
    `${what} as at ${day} — the most recent day the inventory feed has reported. ` +
    'Where the selected range ends later than that, this is the latest known ' +
    'balance rather than a reading for the day you picked, because stock is a ' +
    'balance and a day that has not happened has none.'
  )
}

/*
 * Severity, not identity. Every pill carries its own words, so nothing here
 * depends on being able to tell the colours apart.
 */
/*
 * A variance, which is only readable if the sign is unmissable.
 *
 * These two columns are the only place on the page where a negative number is
 * ordinary, and "2,579" against "-2,579" is a difference a reader scanning a
 * column will miss. An explicit + on the positives makes the direction the
 * first thing seen rather than something to work out.
 *
 * A dash, not a zero, when either side is missing: the difference between two
 * quantities one of which does not exist is not nought.
 */
const fmtVariance = (v) => {
  if (v === null || v === undefined) return '–'
  const n = Number(v)
  if (!Number.isFinite(n)) return '–'
  return `${n > 0 ? '+' : ''}${fmtQty(n)}`
}

const SOH_TONE = {
  'No store stock': 'red',
  'Low stock': 'amber',
  Normal: 'green',
  'Store already stocked': 'slate',
}

const SHIPMENT_TONE = {
  'Low stock — urgent': 'red',
  'Shipment required': 'amber',
  'No shipment needed': 'green',
  'Supply constraint': 'slate',
}

const COLUMNS = [
  // Which day the requirement falls on. Hidden by default: with a thirty-day
  // window every component repeats once per day, and most readers open this
  // page for a total rather than a diary. The Columns button turns it on.
  { key: 'Date', label: 'Date', width: 116, hiddenByDefault: true, costly: true, render: fmtDate },
  { key: 'LocationID', label: 'Location', width: 110, hiddenByDefault: true, costly: true },
  /*
   * Which brand a line belongs to.
   *
   * Costly like the other two, and for the same reason: the rows are merged
   * across brands by default, because a component used by two brands is one
   * thing to order. Switching this on stops that merge, so the same article
   * appears once per brand and the row count multiplies.
   */
  {
    key: 'CHAINID',
    label: 'Brand',
    width: W.brand,
    hiddenByDefault: true,
    costly: true,
    render: (v) => (v ? <BrandTag code={v} /> : <span className="muted" title="Issued to the central kitchen or another internal destination, so it belongs to no single brand">–</span>),
  },
  /*
   * Where the row’s requirement comes from.
   *
   * Two quite different things sit in this table: components a recipe asks for,
   * and articles the warehouse ships that no recipe mentions at all. They are
   * forecast by different methods and trusted to different degrees, and until
   * now the only clue was the recipe group reading "No recipe — from outbound".
   */
  {
    /*
     * How long since the article was last issued — by WHOM depends on the page.
     *
     * Stock Article dates it from the CENTRAL WAREHOUSE. A page pinned to a
     * production site dates it from THAT SITE instead, so Production reads
     * "days since CK/CPU last issued this". Same ladder, same thresholds, same
     * labels; only the source of the date differs, and the server decides it —
     * see `withStatus` in routes/api.js.
     *
     * The same ladder the forecast routes on, so a reader who wonders why a row
     * has no warehouse forecast can see the reason in the row rather than
     * having to know the rule. Off by default — the table is already wide, and
     * this matters when it is being asked about rather than always.
     */
    key: 'Status',
    label: 'Status',
    width: 150,
    hiddenByDefault: true,
    render: (v, row) =>
      v ? (
        <span
          title={
            row?.Days_Idle === null || row?.Days_Idle === undefined
              ? undefined
              : `Last shipped ${row.Days_Idle} days before the end of this window`
          }
        >
          <Pill tone={STATUS_TONE[v] ?? 'slate'}>{v}</Pill>
        </span>
      ) : (
        <span className="muted">–</span>
      ),
  },
  {
    key: 'Source',
    label: 'Recipe',
    width: 116,
    hiddenByDefault: true,
    /*
     * Rendered from the row’s own `Source` value, not derived here.
     *
     * It used to test the recipe group inside the renderer and ignore the
     * value entirely — which looked identical on screen and exported an empty
     * column, because the CSV writes values and never calls a renderer. The
     * value is now set once, in `priced`, and both the pill and the download
     * read the same field.
     */
    render: (v) =>
      v ? (
        <Pill tone={v === 'Recipe' ? 'green' : v === 'Recipe — No Demand' ? 'amber' : 'slate'}>{v}</Pill>
      ) : (
        <span className="muted">–</span>
      ),
  },
  /*
   * Transfer type, Inbound from and Outbound to were REMOVED on 30 Nov 2026,
   * on request, with the Transfer type slicer on Stock Article, Production
   * and Swish Bakery. The server still stamps the fields on each row.
   */
  /*
   * The Responsible column was REMOVED on 22 Nov 2026, on request.
   *
   * It named the department a row was on the page for, and on a page already
   * pinned to one department every row repeated that department’s own name -
   * which is why it read as noise rather than information. The `+` cases it
   * existed to surface, an article that is two departments’ business, were a
   * minority paying for a column on every row.
   *
   * The server-side stamp went with it. A value written onto every row and
   * rendered nowhere is exactly the defect found in review on 20 Nov, and
   * leaving the stamp behind would recreate it.
   *
   * To bring it back: restore this column and the `Responsibility` line in
   * `withResponsibility`. The classification itself is untouched - it still
   * decides which rows appear, it is simply no longer printed.
   */
  // Off by default — asked for on 1 Sep 2026. The table opens on the five
  // columns somebody reads: what it is, what kind, in what unit, what moved and
  // what is needed. Recipe group and the article number are a click away in
  // Build view for anyone who wants them.
  { key: 'Recipe Group', label: 'Recipe group', width: W.group, hiddenByDefault: true },
  // Always shown: the component name is what the row is.
  // "Article", not "Component" — asked for on 2 Sep 2026. It is the thing the
  // warehouse stocks and the thing you order, and the page already carries its
  // number in Article No.
  /*
   * Sized to the names actually in the table.
   *
   * It had no width at all, which made it the column that absorbs whatever is
   * left over — generous when four columns are shown and punishing when
   * fourteen are, which is exactly when the long names matter. Measured
   * instead, with a ceiling so one outlier cannot take the row.
   */
  {
    key: 'Item',
    label: 'Article',
    strong: true,
    required: true,
    // No practical ceiling: the whole point of this column is that the name is
    // never cut off. A very long name makes a wide column and the table
    // scrolls, which is the trade asked for.
    /*
     * Wide enough for 95% of names exactly, and the rest wrap.
     *
     * Nothing is ever truncated, and the column is not held open by the one
     * 60-character name in three and a half thousand rows.
     */
    autoWidth: { min: 140, max: null, percentile: 0.95 },
    wrap: true,
    // The column that absorbs whatever width is left over, so the table always
    // ends flush with its panel instead of trailing off into white.
    flex: true,
  },
  {
    key: 'Node Type',
    label: 'Type',
    width: 96,
    render: (v) => (v ? <Pill tone={TYPE_TONE[v] ?? 'slate'}>{v}</Pill> : '–'),
  },
  /*
   * What kind of thing the article is, from the Inventory Control article
   * master — the same list the category slicers elsewhere are fed from.
   *
   * "Prepared" is this app’s word, not the master’s: a PURCHASING master has no
   * category for something the kitchen makes rather than buys, and 359 of the
   * 389 PA items on this page are in that position. A dash would read as
   * missing data where "we make this" is the actual answer.
   *
   * A genuine dash is left for the two bought-in articles the master has never
   * heard of, because calling those Prepared would be a guess dressed as a fact.
   */
  {
    key: 'Category',
    label: 'Category',
    autoWidth: true,
    hint:
      'What kind of article this is, from the Inventory Control article master. ' +
      '"Prepared" means the kitchen makes it rather than buying it, so the ' +
      'purchasing master has no category for it. A dash means the master does ' +
      'not hold the article at all.',
    render: (v) =>
      v ? (
        <Pill tone={v === 'Prepared' ? 'slate' : 'blue'}>{v}</Pill>
      ) : (
        <span className="muted" title="The purchasing article master does not hold this article.">
          –
        </span>
      ),
  },
  { key: 'BU', label: 'Unit', autoWidth: true },
  // The ERP article number: the key the warehouse knows this component by, and
  // the reason a consumption figure can be put beside a recipe figure at all.
  { key: 'Item No.', label: 'Article No.', width: 104, hiddenByDefault: true },
  /*
   * HOW the article arrived, in the window on screen.
   *
   * Beside Article No. because it is a fact about the article rather than a
   * measurement, and deliberately NOT beside the Supply column: the two read
   * alike and answer different questions. Supply is a standing property - has
   * the Central Warehouse ever issued this - with no date range at all. This
   * is what actually happened between the selected dates, read from inbound
   * receipts and internal transfers.
   *
   * The LATEST movement only - 25 Oct 2026. An article with four weeks of
   * ordinary activity behind it read "Purchase + Internal TRF IN +
   * Internal TRF OUT", which is every true thing at once and no answer to
   * "how is this moving now". Two movements on the SAME day still show both,
   * joined with " + ", because nothing in the data orders them.
   *
   * Blank means not known - the warehouse model did not answer - which is a
   * different thing from "no channel" and is left to read as a gap.
   */
  {
    key: 'Transaction Type',
    label: 'Transaction Type',
    autoWidth: true,
    hint:
      'The article’s most recent movement inside the chosen date range, named from the end that RECEIVED it — not everything that happened in the range. ' +
      'Purchase = an external supplier delivered into a cost centre other than the Main Warehouse. ' +
      'Internal TRF IN = one Swish cost centre received from another, such as warehouse to production. ' +
      'Internal TRF OUT = the same movement named from the sending end, so it always appears together with Internal TRF IN — the Path column shows the direction. ' +
      'Issue to Store = a Swish cost centre sent stock out to a brand or store. ' +
      'Brand Transfer = one brand sent stock to another brand. ' +
      'Return IN = a cost centre sent goods back to an external supplier. ' +
      'Two movements on the same day show both, separated by "+". ' +
      'Needs Review means the receiving location could not be matched to a cost centre. ' +
      'Blank means the movement deliberately has no type: a supplier delivery into the Main Warehouse, a brand returning stock to a Swish cost centre, or anything touching HO, Marketing, Merchandise, LVB or SM. ' +
      'The Path column beside it shows where the goods came from. ' +
      'This is separate from the Supply column, which asks whether the warehouse has ever issued the article and ignores the date range.',
  },
  /*
   * Where the latest movement ran, source to destination.
   *
   * Added 31 Oct 2026 alongside the destination-only change. The Transaction
   * Type column can only name one end of a movement without putting both
   * halves on the same row, so the other end lives here, where naming the cost
   * centre outright is more useful than a second coded value would be.
   */
  {
    key: 'Path',
    label: 'Path',
    autoWidth: true,
    hint:
      'The two cost centres the latest movement ran between, in the direction the goods travelled. ' +
      '"Supplier" appears where the goods came from outside — a GRN carries no originating cost centre. ' +
      'Two movements on the same day show both paths, separated by ";". ' +
      'Narrowed to this row’s own brand: a leg belonging to another brand is never shown here, and ' +
      '"Not transferred to X" means the article moved in this window but none of it reached X. ' +
      'On a page pinned to one department — Stock Article, Production, Swish Bakery — it is narrowed again ' +
      'to the legs that department was at one end of, in either direction, so a warehouse page does not print ' +
      'the kitchen’s movements. "No <department> movement in this window" means the article did move, but ' +
      'never through this page’s own site: the row is still here because the department is responsible for ' +
      'the article, which is a question about purchasing and production and not about this date range.',
  },
  /*
   * WHICH WAY THE PATH BESIDE IT RAN - 5 Dec 2026, on request.
   *
   * Read from the SAME leg the Path cell shows, so the two can never disagree,
   * and relative to the page’s own department rather than to any fixed brand:
   * `Central Warehouse → BBT` is Outbound on Stock Article and would be
   * Inbound on a BBT page, from one movement record.
   *
   * The server has stamped `Transfer Type` since 21 Nov and the slicer has
   * filtered on it since 28 Nov; only the column was missing, so a reader
   * could narrow to Inbound and not see which rows that had kept.
   *
   * Blank is a real answer and is left visible under "All": a facility that
   * only BUYS or only MAKES an article never sent or received it, and a
   * re-bin inside one cost centre is neither direction. Neither is hidden,
   * because the row is on the page for a responsibility reason that has
   * nothing to do with this window’s movements.
   */
  {
    key: 'Transfer Type',
    label: 'Movement Direction',
    width: 132,
    hint:
      'Which way this article moved, relative to THIS page’s department — not to any brand. ' +
      'Outbound = the movement started at this department and ended elsewhere. ' +
      'Inbound = it ended at this department and started elsewhere. ' +
      '"Inbound + Outbound" is one article that did both in the window, not a third kind of movement, ' +
      'so it answers to either filter. ' +
      'Taken from the same movement the Path beside it names, so the two always agree. ' +
      'Blank means this department neither sent nor received it in this window — normal for an article ' +
      'it only buys or only makes, and for a correction moved within one cost centre.',
    render: (v) =>
      v ? (
        <Pill tone={v === DIRECTION_IN ? 'blue' : v === DIRECTION_OUT ? 'slate' : 'amber'}>{v}</Pill>
      ) : (
        <span className="muted" title="No movement through this department in the chosen window.">
          –
        </span>
      ),
  },
  /*
   * Did the article reach ANY brand straight from a Swish site?
   *
   * The whole window, not the latest movement - which is what separates it
   * from the two columns above. Article-level from 5 Nov 2026: every brand row
   * for an article agrees, and the Path column beside it says where the article
   * actually went. See `transferStatus` on the server for the rule, and for why
   * "No Movement" and "Not traceable" are answers rather than softer Nos.
   */
  {
    key: 'Transfer Status',
    label: 'Transfer Status',
    width: 150,
    hiddenByDefault: true,
    hint:
      'Whether this article was transferred DIRECTLY from a Swish cost centre (CPU, Central Kitchen, Swish Bakery, Yelo Factory, the Central Warehouse) to ANY brand, at any point in the chosen date range. ' +
      'It is a fact about the ARTICLE, so every brand row for it shows the same answer — Path says which brands it actually reached. ' +
      'Direct Transfer = at least one Swish-to-brand movement. ' +
      'No Direct Transfer = the article moved, but only between Swish cost centres — typically CKU/CPU to Swish Bakery. ' +
      'No Movement = the window holds no movement record for it at all, which is an absence of evidence rather than a No. ' +
      'Not traceable = a prep step, which carries no article number in any model, so there is nothing in the movement data to look it up by.',
    render: (v) =>
      v ? (
        <Pill
          tone={
            v === 'Direct Transfer' ? 'green' : v === 'No Direct Transfer' ? 'amber' : 'slate'
          }
        >
          {v}
        </Pill>
      ) : (
        <span className="muted" title="The warehouse model could not be reached, so this is unknown rather than a No">
          –
        </span>
      ),
  },
  /*
   * Consumed, not "actual".
   *
   * The old actual came from the same place as the forecast — recipe quantities
   * multiplied by sales that happened — so it was a second theoretical figure
   * wearing the word actual. It could not show waste, over-portioning or
   * spillage, because none of those are in a recipe.
   *
   * This one is measured: what the warehouse and the kitchens actually issued to
   * this brand’s shops, in the article’s own base unit.
   *
   * It is not totalled, and that is deliberate. Consumption belongs to an
   * article, while these rows are split by recipe group, so the figure sits on
   * one row per article and the others are blank. A column total would either
   * count it once per recipe or need an allocation nobody has agreed.
   */
  {
    /*
     * What the kitchens and the bakery issued, for the pages that make things.
     *
     * The column beside this one measures the CENTRAL WAREHOUSE, which is the
     * right question for a bought article and the wrong one for a prepared
     * one: a prepared article is made at the Central Kitchen, the Bakery or
     * the Yelo Factory and issued from there, so the warehouse has no line for
     * it. Put on the Production pages on 29 Sep 2026, the warehouse column
     * read blank on nearly every row - Marinated BBT Chicken tender, BBT
     * Sesame Bun Loaf, Egyptain Bread - all of which move in quantity, from
     * the kitchens.
     *
     * Shown only where the warehouse half is hidden. On Stock Article the
     * warehouse column is the meaningful one and this would be noise.
     */
    key: 'Site_Outbound_Qty',
    label: 'Site outbound',
    hint: 'How much of this article the production sites issued to this brand’s shops over the selected dates — the Central Kitchen, the Bakery or the Yelo Factory. Measured, not forecast. Blank means no site has a record of it, which is different from zero.',
    autoWidth: true,
    num: true,
    strong: true,
    total: 'sum',
    renderTotal: fmtQty,
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="No production site has issued this article to this brand. That is a gap in what can be measured, not a forecast that missed.">
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  {
    /*
     * Forecast against site outbound, as a bounded score:
     *
     *   1 - |Forecast - Outbound| / MAX(Forecast, Outbound)
     *
     * Changed to this on 29 Sep 2026, from the plain ratio outbound / forecast
     * it carried for a day. The ratio was unbounded above and the page showed
     * 387.7% beside 107.6%, so a column headed ACC% could not be read as a
     * score, sorted usefully or averaged. See `siteAcc` for the full reasoning
     * and for every case that comes out blank.
     *
     * Same expression as WH ACC%, so the two are directly comparable. The cost
     * of that is deliberate: `MAX` treats issuing double and issuing half as the
     * same size of miss, so this column no longer says WHICH WAY the gap went.
     * Site outbound beside it, against Forecast qty, still shows the direction.
     */
    key: 'Site_Acc',
    /*
     * "Actual ACC%" - renamed on request, 29 Sep 2026.
     *
     * There is another column with this label, `Actual_Accuracy` in the
     * variance group. The two never appear together: that one is in
     * NO_WAREHOUSE_COLUMNS and so is absent from exactly the pages this one is
     * shown on. Worth knowing before either is moved.
     */
    label: 'Actual ACC%',
    hint: 'How close the forecast was to what the production sites actually issued: 1 − |Forecast qty − Site outbound| ÷ the larger of the two. Bounded 0–100%, so higher is better, and it reads the same way as WH ACC%. Because it divides by the larger side, issuing double and issuing half score alike — read Site outbound against Forecast qty for the direction. Blank where no site has a record of the article, or where the view has split an article across recipe lines. The total is a mean across articles weighted by what moved, and it leaves out articles scoring 0% — under this formula a 0 means one side was zero, so there is no comparison in that row to average.',
    width: 116,
    num: true,
    render: (v, r) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Nothing to score: either no site has a record of this article, both sides are zero, or this view has split the article across rows and outbound is only known per article."
        >
          –
        </span>
      ) : (
        <AccPct value={v} dir={r?.Site_Acc_Dir} words={{ over: 'Forecast above site outbound', under: 'Forecast below site outbound' }} />
      ),
    /*
     * Volume-weighted across ARTICLES, built from the quantities rather than
     * from the scores in the column above.
     *
     * It would have been shorter to call `weightedScore(list, 'Site_Acc', ...)`
     * the way WH ACC% does, and it would have been wrong here: those row scores
     * are blank by design on any view that splits an article, so the total would
     * vanish exactly when a reader switched Recipe group on. Scoring the
     * quantities instead keeps the total right in every view.
     *
     * Two rules do the work, and they differ per side:
     *
     *   forecast  SUMMED across an article’s rows - the requirement really is
     *             split across recipe lines.
     *   outbound  taken ONCE per article, because the same per-article figure is
     *             stamped on every one of those rows. This is what stops the
     *             double-counting across recipe lines.
     *
     * Then a mean of per-article scores weighted by what moved - not a ratio of
     * the two column totals, which would let one article’s over-issue cancel
     * another’s under-issue and report a healthier figure than any single
     * article achieved. Each score is floored at 0, as `weightedScore` floors
     * them, so one pathological article cannot drag the mean below zero.
     *
     * Articles with no site record are skipped on both sides together: counting
     * their forecast while they can contribute no outbound would depress the
     * total with rows the column itself declines to score.
     */
    total: (list) => siteAccTotalDir(list, 'Component_Forecast_Qty'),
    renderTotal: renderAccTotal,
  },
  {
    /*
     * The same score against the OTHER forecast, so the comparison is on
     * accuracy and not just on two quantities.
     *
     * Actual ACC% to the left scores the recipe explosion; this scores the site
     * forecast. Identical formula, identical actual, identical population - the
     * only thing that changes is which forecast is being judged, which is the
     * whole point of showing both.
     *
     * Read them together: where this column is higher, the rate model was
     * closer for that article.
     */
    key: 'Site_Fc_Acc',
    label: 'Site fc ACC%',
    hint: 'How close the SITE FORECAST was to what the production sites issued: 1 − |Site forecast − Site outbound| ÷ the larger of the two. The same formula and the same actual as Actual ACC% beside it, which scores the recipe forecast instead — so the two columns compare the two methods directly. Higher is better. Its total follows the same rule as that column: weighted by what moved, with articles scoring 0% left out.',
    width: 116,
    num: true,
    render: (v, r) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Nothing to score: no site forecast for this article, no site outbound to compare against, or both sides are zero."
        >
          –
        </span>
      ) : (
        <AccPct value={v} dir={r?.Site_Fc_Dir} words={{ over: 'Site forecast above outbound', under: 'Site forecast below outbound' }} />
      ),
    total: (list) => siteAccTotalDir(list, 'Site_Forecast_Qty'),
    renderTotal: renderAccTotal,
  },
  /*
   * WHAT THE SHOPS ACTUALLY USED - 29 Nov 2026, on request.
   *
   * The column above this run says "What the shops then actually used is a
   * different quantity nothing measures." That was true of the warehouse feed
   * and it is no longer true of the company: Oracle reconciles consumption
   * from the monthly stock count, and the Variance Analysis page has been
   * reading it since 9 Nov 2026. These two columns bring it to the pages that
   * MAKE the articles, where it closes the chain the page already shows half
   * of:
   *
   *   PM Forecast   what the recipes say the kitchens need
   *   Outbound      what the kitchens actually shipped
   *   Consumption   what the shops actually used
   *
   * WHY IT IS WORTH A COLUMN WHEN OUTBOUND IS ALREADY HERE. Outbound is a
   * DECISION, not a demand: it moves with stock builds, order cycles and
   * whatever the kitchen had room for that week. That is why
   * `Outbound/PM Forecast` reads 42-96% across articles while ACC% beside it
   * sits at 92-99%. Scoring the forecast against consumption takes the
   * kitchen’s shipping behaviour out of the comparison, so what is left is the
   * forecast’s own error.
   *
   * IT IS MEASURED, AND IT IS THE ONLY MEASURED THING HERE. Oracle’s figure is
   * Opening + Transfers + Purchase - Closing + Usage, derived from a physical
   * count, so it carries waste, over-portioning and shrinkage. Neither PM
   * Actual nor Outbound can.
   */
  {
    /*
     * PM FORECAST, STOP-AT-PA BASIS - 29 Nov 2026.
     *
     * The same recipe explosion as PM Forecast, stopped at prepared articles:
     * a shop receives and books `Marinated BBT Chicken tender (PA)`, not that
     * article’s own raw ingredients, which are consumed at the kitchen. The
     * full explosion asks for both, so the prepared article’s own requirement
     * reads far too small beside its real usage.
     *
     * Measured over October 2026, PA articles, this page’s own formula:
     * 52.8% on the full explosion against 89.3% on this basis, all nine
     * brands. BBT alone moves 22.2% -> 93.6%.
     *
     * PM Forecast beside it is unchanged and still drives everything else.
     */
    key: 'PM_Forecast_PA',
    label: 'PM Forecast (PA)',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'PM Theoretical’s own rule (Variance Analysis, PM Historical Reconciliation) with FORECAST sales in place of actual sales. Units: Power BI’s forecast method (incidence rate × forecast orders) over every PLU the tills sold, each day sized from Power BI’s forecast sales (FORECAST (2)) — past and future alike, never actual sales. Recipe: on days whose MC recipe is captured, the recipe MC posted that day with; on every other day the recipe file stopped at prepared (PA) articles. Catering left out. No fallback to Power BI’s own figures. Blank means no counting line reaches this article, or the forecast could not be built. Whole months only.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="No counting line reaches this article on the stop-at-PA rule, or the window is not whole calendar months.">
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  {
    /*
     * PM THEORETICAL beside consumption - 2 Dec 2026, on request, Stock Article
     * and the production pages. The server’s `withPmTheoretical`: the figure
     * Variance Analysis shows (`level1ByArticle`), stamped once per article
     * per brand.
     */
    key: 'PM_Theoretical',
    label: 'PM Theoretical',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'The same figure as PM Theoretical on Variance Analysis (PM Historical Reconciliation): ACTUAL till sales (Snowflake) × the recipe — on Stock Article through EVERY level, prepared (PA) articles and what they are made of, as Product mix Actual Qty (on the production pages it stops at PA). On days whose MC recipe is captured, the recipe MC posted that day with, each PA carried down through MC’s production recipe. Catering counted on Stock Article, as its Consumption is; left out on the production pages. What the shops should have used given what they really sold: PM Forecast against it is the forecast’s own error; it against Consumption is the shops’ variance (waste, yield, counts). Brand level only — blank on a branch or day split.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="No counting recipe line reaches this article, the read failed, or the view is split by branch or day.">
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  /*
   * THE COMPLETE BREAKDOWN - 2 Dec 2026, Stock Article only. Consumption and
   * MC Theoretical carry every PA down to its ingredients through MC’s own PA
   * recipe (server/mc/paBreakdown.js). The direct / from-PA split was shown as
   * three columns and removed the same day, on request; the split still rides
   * on the rows (`Shop_Consumption_Direct` scores PM Forecast (store)).
   */
  {
    key: 'Shop_Consumption',
    label: 'Consumption',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    strong: true,
    /*
     * It totals, and the total is right: the server stamps the figure on one
     * row per article per brand and leaves every other row of that article
     * blank, so adding the column counts each article once. The same anchor
     * rule `Consumed_Qty` and `Site_Forecast_Qty` already follow.
     */
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'What this brand’s shops actually used of this article over the selected months — Oracle’s own figure, reconciled from the stock count: Opening + Transfers + Purchase − Closing + Usage. MEASURED, so unlike PM Actual and Outbound it carries waste, over-portioning and shrinkage. Known per calendar MONTH and per brand only: a part-month window is answered with the whole months it touches, a branch split blanks it, and the month in progress is blank until the count closes rather than being shown as zero.',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No consumption on record. Either the month has not been counted yet, the view is split finer than consumption is known, or no outlet Oracle maps to this brand used this article."
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  {
    /*
     * STOCK ARTICLE ONLY - 1 Dec 2026. The Product mix forecast of RAW articles
     * at Level 1 (what goes directly to stores), from the server’s
     * `rawL1ForecastByArticle`: Power BI’s forecast method over every till PLU
     * x MC’s store recipe. Stamped once per article per brand.
     */
    key: 'PM_Forecast_L1',
    label: 'PM Forecast (store)',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'PM Theoretical’s own rule (Variance Analysis, PM Historical Reconciliation) with FORECAST sales in place of actual sales. Units: Power BI’s forecast method (incidence rate × forecast orders) over every PLU the tills sold, each day sized from Power BI’s forecast sales (FORECAST (2)) — past, today and future, never actual sales. Recipe: EVERY level, prepared (PA) articles and what they are made of, as Product mix Forecast Qty — on days whose MC recipe is captured, the recipe MC posted that day with, each PA carried down through MC’s production recipe; on every other day every line of the recipe file. Scored against the complete Consumption. Catering counted, as Consumption is - where Power BI holds catering’s forecast sales (PAT and BUR); the other brands have none, and actual sales never stand in. No usage adjustment. No rounding. Split by Location to see it per branch (each branch from its own forecast sales; the branches add up to the brand).',
    render: (v, row) =>
      v === null || v === undefined ? (
        row?.PM_Forecast_L1_Pending ? (
          <span className="muted" title="This brand’s forecast is still being built (it reads Snowflake and MC). The page refreshes itself until it is in.">
            building…
          </span>
        ) : (
          <span className="muted" title="Not a RAW Level 1 article, or the forecast could not be built for this window.">
            –
          </span>
        )
      ) : (
        fmtQty(v)
      ),
  },
  {
    /*
     * STOCK ARTICLE ONLY - 2 Dec 2026, on request: the usage adjustment, shown
     * apart from PM Forecast (store) so it can never hide how good the
     * forecast itself was. Consumption Acc% scores the unadjusted column.
     */
    key: 'PM_Forecast_L1_Adj',
    label: 'PM Forecast adj. (usage)',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'PM Forecast (store) × the article’s usage factor: what the counted months say stores really use against their forecast - yield, waste and off-recipe use. Learned from up to the last three counted months before the window; a month only counts when its consumption is positive and between a third and three times its forecast, at least two such months are needed, small articles are pulled towards 1.0, and the factor is kept within 0.5–2. By branch: the branch’s own factor where it has two such months (small volumes pulled towards the brand’s factor), otherwise the brand’s. Blank where that cannot be measured. An operational adjustment, not the forecast: Consumption Acc% scores the unadjusted column.',
    render: (v, row) =>
      v === null || v === undefined ? (
        <span className="muted" title="No usage factor: fewer than two reliable counted months for this article.">
          –
        </span>
      ) : (
        <span title={row?.PM_Usage_Factor ? `Usage factor ${Number(row.PM_Usage_Factor).toFixed(3)}` : undefined}>{fmtQty(v)}</span>
      ),
  },
  {
    /*
     * STOCK ARTICLE ONLY - 1 Dec 2026, on request: an accuracy between Product
     * mix Forecast qty and Consumption, in the Shop consumption band. The
     * production pages drop it (they have Cons_Acc on the stop-at-PA basis).
     *
     *   1 - |Forecast qty - Consumption| / MAX(the two)
     *
     * Scored per article in `stampSiteAcc` - forecast summed over the
     * article’s recipe rows against its one consumption figure - and shown on
     * each of the article’s rows.
     */
    key: 'SA_Cons_Acc',
    label: 'Consumption Acc%',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      'How close PM Forecast (store) came to what the shops actually used: 1 − |Forecast − Consumption| ÷ Consumption, per article. The total is 1 − Σ|Forecast − Consumption| ÷ Σ Consumption over every article on the page - total quantities and absolute variance, not an average of percentages. An article with a forecast and no consumption counts as consumption 0. Blank for articles outside RAW Level 1, when no consumption has been counted for the window yet, or when the view is split by day or branch.',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Nothing to score: no consumption on record, both sides are zero, or the view is split by day or by branch, which is finer than consumption is known."
        >
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => saConsAccTotal(list),
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    /*
     * The same bounded score the page already uses, against consumption
     * instead of outbound:
     *
     *   1 - |PM Forecast - Consumption| / MAX(the two)
     *
     * Deliberately the SAME formula as `Site_Acc`, not a better one. The two
     * columns are meant to be read side by side - where this is higher, the
     * gap in `Outbound/PM Forecast` was the kitchen’s shipping and not the
     * forecast - and that comparison only holds while both are scored the same
     * way. WAPE was offered on 27 Nov 2026 and the current formula was kept.
     *
     * Worked out PER ARTICLE in `stampSiteAcc`, never per row: PM Forecast is
     * split across an article’s recipe lines while consumption is anchored
     * once, so a row-by-row score would read one recipe line’s requirement
     * against the whole article’s usage. That is the mistake that once made
     * Actual ACC% print 387.7%.
     */
    key: 'Cons_Acc',
    label: 'Consumption/PM Forecast (PA)',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      'How close the recipe forecast came to what the shops actually used, on the STOP-AT-PA basis: 1 − |PM Forecast (PA) − Consumption| ÷ the larger of the two. Read the slash as "versus". Same formula as Outbound/PM Forecast, so the two are directly comparable — where this one is higher, the gap there was the kitchen’s shipping rather than the forecast. Because it divides by the larger side, forecasting double and forecasting half score alike; read Consumption against PM Forecast for the direction. The total is a mean across articles weighted by what was used, leaving out articles scoring 0% — under this formula a 0 means one side was zero, so there is no comparison in that row to average. Scored against PM Forecast (PA) only: an article with no PA figure is left blank rather than scored against the full recipe explosion, which charges a prepared article’s raw ingredients to a shop that only books the finished article.',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Nothing to score: no PM Forecast (PA) for this article, no consumption on record, both sides are zero, or the view is split by day or by branch, which is finer than consumption is known."
        >
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => consAccTotal(list),
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    /*
     * PRODUCT MIX FORECAST vs CONSUMPTION - 2 Dec 2026, on request. Two keys,
     * one per page, because each scores the way its page’s consumption column
     * beside it already does: the production pages the bounded score
     * (`Cons_Acc`'s), Stock Article 1 - SUM|F - A| / SUM A (`SA_Cons_Acc`'s).
     * Product mix forecast = `Component_Forecast_Qty`, every recipe level -
     * the warehouse-demand figure, scored here against what shops used.
     */
    key: 'Mix_Cons_Acc',
    label: 'Consumption/PM Forecast',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      'How close the Product mix forecast (PM Forecast, every recipe level) came to what the shops actually used: 1 − |PM Forecast − Consumption| ÷ the larger of the two, per article — the same formula as Consumption/PM Forecast (PA) beside it, so the two bases can be compared. PM Forecast includes the raw ingredients of prepared articles, which the kitchen uses, not the shops, so it reads lower for those. The total is a mean weighted by what was used, leaving out 0% rows. Blank with no consumption on record or on a branch or day split.',
    render: (v, r) =>
      // The negative-consumption filter’s verdict first (2 Dec 2026).
      negBadge(r) ??
      (v === null || v === undefined ? (
        <span className="muted" title="Nothing to score: no consumption on record, both sides are zero, or the view is split by day or by branch.">
          –
        </span>
      ) : (
        fmtPct(v, 1)
      )),
    total: (list) => consAccTotal(list, 'mix'),
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'SA_Mix_Cons_Acc',
    // Renamed 2 Dec 2026, on request (was "Product mix Cons. Acc%", then "Consumption Acc%").
    label: 'Forecast / Cons acc%',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      '1 − |Forecast − Consumption| ÷ Consumption, per article: 100% is a perfect forecast, and missing by 10% either way reads 90%. + / ↑ means the forecast was above consumption (over-forecast), − / ↓ below (under-forecast). The total is the simple average of the articles’ scores (each article counts once, each score floored at 0%); its arrow is total forecast against total consumption. Blank with no consumption counted, or consumption zero or negative.',
    render: (v, r) =>
      negBadge(r) ??
      (v === null || v === undefined ? (
        <span className="muted" title="Nothing to score: no consumption on record, or the view is split by day or by branch.">
          –
        </span>
      ) : (
        <>
          <AccPct value={v} dir={r?.SA_Mix_Dir} />
          {r?.Neg_Excluded === 'partial' ? (
            <span className="muted" title={negWhy(r.Neg_Info, 'partial')}>
              {' '}*
            </span>
          ) : null}
        </>
      )),
    // The simple average (3 Dec 2026, on request - it was weighted earlier the same day).
    total: (list) => simpleOfShown(list, 'SA_Mix_Cons_Acc', 'Mix_F_Basis', 'Mix_C_Basis'),
    renderTotal: renderAccTotal,
  },
  {
    key: 'NR_Brand_Forecast_Qty',
    label: 'NR Brand Forecast Qty',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      "Per-brand consumption forecast for RAW articles this brand consumes but no recipe names for it. Same 6-month weighted method as Non-Recipe Forecast Qty, but using only this brand’s own shop consumption and sales. For mixed recipe/non-recipe articles (e.g. cups that have a recipe for some brands but not others), this is the forecast for the brands with no recipe.",
    render: (v, r) => {
      const st = r?.NR_Brand_Forecast_Status
      const info = r?.NR_Brand_Forecast_Info
      if (!st) return <span className="muted" title="Not a per-brand non-recipe RAW article.">–</span>
      const lines = info
        ? [
            info.constant != null ? `Weighted constant: ${Number(info.constant).toPrecision(4)}` : null,
            info.forecastSales != null ? `Forecast sales (KWD): ${fmtQty(info.forecastSales)}` : null,
            `Usable months: ${info.validMonths ?? 0} of 6`,
            ...(info.months ?? []).map((m) =>
              m.constant === null || m.constant === undefined
                ? `${m.month}: not used (${m.why ?? 'n/a'})`
                : `${m.month}: ${fmtQty(m.consumption)} ÷ KWD ${fmtQty(m.sales)} = ${Number(m.constant).toPrecision(4)} (weight ${Math.round(m.weight * 100)}%)`
            ),
            ...(info.flags ?? []).map((f) => `⚠ ${f}`),
          ].filter(Boolean)
        : []
      const title = lines.join('\n')
      if (st !== 'ok') return <span className="muted" title={title}>{st}</span>
      return (
        <span title={title}>
          {fmtQty(v)}
          {info?.flags?.length ? <span className="muted"> ⚠</span> : null}
        </span>
      )
    },
  },
  {
    key: 'NR_Brand_Forecast_Cons_Acc',
    label: 'NR Brand Acc%',
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      "1 − |NR Brand Forecast Qty − Consumption| ÷ Consumption. 100% is a perfect forecast. Blank where either value is missing or consumption is zero/negative.",
    render: (v) => {
      if (v == null) return <span className="muted">–</span>
      return fmtPct(v, 1)
    },
    total: (list) => {
      let wSum = 0, cSum = 0
      for (const r of list) {
        if (r?.NR_Brand_Forecast_Cons_Acc == null) continue
        const c = r.Shop_Consumption ?? 0
        if (!(c > 0)) continue
        wSum += r.NR_Brand_Forecast_Cons_Acc * c
        cSum += c
      }
      if (!(cSum > 0)) return null
      return wSum / cSum
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'Final_Forecast_Qty',
    label: 'Final Forecast Qty',
    group: 'ffcast',
    autoWidth: true,
    num: true,
    strong: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'Decided on the server for each brand and month, then added up. A brand that owns a recipe for the article takes the Product Mix forecast when MC Theoretical in the decision month is above zero (or MC has no record, or cannot be read); at zero it takes NR Brand, or WH when its latest or all six consumption months are negative or NR Brand is missing. A brand with no recipe for the article takes NR Brand, otherwise WH. A closed month decides on its own MC; an open or future month on the latest closed MC month. Unrounded. In a branch view WH stays on a "Brand level – not allocated" row.',
    render: (v, r) => {
      const src = r?.Final_Forecast_Source
      const list = r?.Final_Forecast_Brands ?? []
      const lines = list.map((e) => {
        const mc = e.mcMonth ? `MC ${e.mcMonth}: ${e.mcValue ?? '–'}` : e.mcStatus ? `MC ${String(e.mcStatus).replace('_', ' ')}` : ''
        const where = e.location ? ` @${e.location}` : ''
        return `${e.brand}${where}: ${e.qty == null ? '–' : fmtQty(e.qty)} ${e.source ?? ''}${mc ? ` (${mc})` : ''}${e.flag && e.flag !== 'ok' ? ` [${String(e.flag).replace(/_/g, ' ')}]` : ''}`
      })
      const title = [src ? `Source: ${src}` : '', ...lines].filter(Boolean).join('\n')
      if (v == null) return <span className="muted" title={title || 'No applicable forecast available.'}>–</span>
      return <span title={title}>{fmtQty(v)}</span>
    },
  },
  {
    key: 'Final_Forecast_Acc',
    label: 'Final Forecast Acc%',
    group: 'ffcast',
    autoWidth: true,
    num: true,
    strong: true,
    hint:
      '1 − |Final Forecast Qty − Actual| ÷ max(Final Forecast Qty, Actual). Measures how close the selected forecast came to actual usage. 100% is a perfect forecast, 0% is the worst. Blank where either value is missing or zero/negative.',
    render: (v) => {
      if (v == null) return <span className="muted">–</span>
      return fmtPct(v, 1)
    },
    total: (list) => {
      let wSum = 0, cSum = 0
      for (const r of list) {
        if (r?.Final_Forecast_Acc == null) continue
        const ob = r.Site_Outbound_Qty ?? 0
        const sc = r.Shop_Consumption ?? 0
        const fc = r.Final_Forecast_Qty ?? 0
        const w = r.Neg_Info ? Math.max(ob, fc) : Math.max(sc, fc)
        if (!(w > 0)) continue
        wSum += r.Final_Forecast_Acc * w
        cSum += w
      }
      if (!(cSum > 0)) return null
      return wSum / cSum
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'Final_Forecast_Adj_Acc',
    label: 'Final Forecast Adj Acc%',
    group: 'ffcast',
    autoWidth: true,
    num: true,
    strong: true,
    hint:
      'Adjusted accuracy: for recipe rows, measures Final Forecast against MC Theoretical (1 - |Forecast - MC Theo| / MC Theo). Isolates our calculation accuracy from MC recipe errors. For non-recipe rows (no MC Theoretical), falls back to accuracy against consumption.',
    render: (v) => {
      if (v == null) return <span className="muted">–</span>
      return fmtPct(v, 1)
    },
    total: (list) => {
      let wSum = 0, cSum = 0
      for (const r of list) {
        if (r?.Final_Forecast_Adj_Acc == null) continue
        const c = r.Shop_Consumption ?? 0
        if (!(c > 0)) continue
        wSum += r.Final_Forecast_Adj_Acc * c
        cSum += c
      }
      if (!(cSum > 0)) return null
      return wSum / cSum
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'Ingredient_Demand_Qty',
    label: 'Ingredient Demand',
    group: 'inbound',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint: "Forecast demand for this ingredient from PA production: each PA article's forecast quantity multiplied by the MC production recipe, summed across all PAs that use this ingredient.",
    render: (v) => v == null ? <span className="muted">{'–'}</span> : fmtQty(v),
  },
  {
    key: 'Supply_Source',
    label: 'Supply Source',
    group: 'inbound',
    autoWidth: true,
    hint: 'How this article reaches this site: the transaction type and path of its most recent inbound movement.',
    render: (v) => v == null ? <span className="muted">{'–'}</span> : v,
  },
  {
    key: 'Ingredient_Actual_Qty',
    label: 'Actual',
    group: 'inbound',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint: 'Actual ingredient consumption derived from PM Theoretical: actual PA sales multiplied by the MC production recipe, summed across all PAs that use this ingredient.',
    render: (v) => v == null ? <span className="muted">{'–'}</span> : fmtQty(v),
  },
  {
    key: 'Ingredient_Acc',
    label: 'Acc%',
    group: 'inbound',
    autoWidth: true,
    num: true,
    total: (rows) => {
      let wSum = 0, cSum = 0
      for (const r of rows) {
        if (r?.Ingredient_Acc == null) continue
        const mx = Math.max(r.Ingredient_Demand_Qty ?? 0, r.Ingredient_Actual_Qty ?? 0)
        if (!(mx > 0)) continue
        wSum += r.Ingredient_Acc * mx
        cSum += mx
      }
      return cSum > 0 ? wSum / cSum : null
    },
    renderTotal: fmtPct,
    hint: 'Accuracy of ingredient demand forecast vs actual: 1 - |forecast - actual| / max(forecast, actual).',
    render: (v) => v == null ? <span className="muted">{'–'}</span> : fmtPct(v),
  },
  /*
   * MC THEORETICAL - its own band, 2 Dec 2026, on request: MC’s own
   * theoretical (Potential COS, INP_SALES, the recipe MC posted each sale with)
   * and how close it came to Consumption. The server already stamps it on the
   * article’s consumption row (`Sys_Potential_COS`, the same MC read), so it
   * is a column, not a new read. Two score keys, one per page, as for the
   * Product mix score above.
   */
  {
    key: 'MC_Theoretical',
    label: 'MC Theoretical',
    group: 'mctheo',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    hint:
      'MC’s own theoretical usage (Potential COS): what MC posted against the shops for the sales they made, through the recipe MC held for each sale at the time. Read from MC, with Consumption, per brand and calendar month. Catering is kept, as it is in Consumption, so the two cover the same outlets. Blank where MC holds no theoretical for the article, or on a branch or day split.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="MC holds no theoretical for this article, or the view is split by branch or day.">
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  {
    key: 'MC_Cons_Acc',
    label: 'Consumption/MC Theoretical',
    group: 'mctheo',
    autoWidth: true,
    num: true,
    hint:
      'How close MC’s theoretical came to what the shops actually used: 1 − |MC Theoretical − Consumption| ÷ the larger of the two, per article — the same formula as the other consumption scores on this page. The gap is the shops’ own variance: waste, yield, over-portioning and count differences, which no forecast can predict. Scored only where MC holds a theoretical above 0 — an article MC has none for (stickers, gloves, sachets: no recipe uses them) is left unscored, as an article with no forecast is in the forecast scores. The total is a mean weighted by what was used, leaving out 0% rows.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing to score: no MC theoretical or no consumption on record, or the view is split by day or by branch.">
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => consAccTotal(list, 'mc'),
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'SA_MC_Cons_Acc',
    // Renamed 2 Dec 2026, on request (was "MC Theoretical Acc%").
    label: 'MC Acc%',
    group: 'mctheo',
    autoWidth: true,
    num: true,
    hint:
      '1 − |MC Theoretical − Consumption| ÷ Consumption, per article: 100% means the shops used exactly what MC’s recipes say, and a 10% gap either way reads 90%. + / ↑ means MC’s theoretical was above consumption (shops used less than the recipes), − / ↓ below (shops used more). The total is weighted by volume: 1 − Σ|MC Theoretical − Consumption| ÷ Σ Consumption over the articles scored; its arrow is total theoretical against total consumption. The gap is the shops’ own variance: waste, yield, over-portioning and count differences. Scored only where MC holds a theoretical above 0 — an article MC has none for (stickers, gloves, sachets: no recipe uses them) is left unscored, as an article with no forecast is in Consumption Acc%. Blank with no MC theoretical or no consumption on record, or on a branch or day split.',
    render: (v, r) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing to score: no MC theoretical or no consumption on record, or the view is split by day or by branch.">
          –
        </span>
      ) : (
        <AccPct value={v} dir={r?.SA_MC_Dir} words={{ over: 'Theoretical above consumption', under: 'Theoretical below consumption' }} />
      ),
    // Weighted by volume (3 Dec 2026, on request; was the simple average).
    total: (list) => weightedOfShown(list, 'SA_MC_Cons_Acc', 'MC_Theoretical', 'Shop_Consumption'),
    renderTotal: renderAccTotal,
  },
  {
    /*
     * PRODUCT MIX ACC. ADJ. - 2 Dec 2026, on request: the Product mix score
     * plus the gap MC’s own theoretical leaves to 100%. MC at 95% adds 5
     * points: 85% + (100% - 95%) = 90%. An additional column; the Product mix
     * score itself is unchanged. Blank wherever either score is blank.
     */
    key: 'Mix_Adj',
    label: 'PRODUCT MIX ACC. ADJ.',
    // The last column of Shop consumption - 2 Dec 2026, on request.
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      'Consumption/PM Forecast plus the gap MC’s own theoretical leaves to 100%: Consumption/PM Forecast + (100% − Consumption/MC Theoretical), capped at 100%. Example: MC at 95% adds 5 points, so 85% becomes 90%. Blank where either score is blank (no consumption on record, no MC theoretical above 0, or a branch or day split). The total applies the same sum to the two column totals. Follows the Negative consumption filter through Consumption/PM Forecast.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing to adjust: Consumption/PM Forecast or Consumption/MC Theoretical is blank for this article.">
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => {
      const mix = consAccTotal(list, 'mix')
      const mc = consAccTotal(list, 'mc')
      // Capped at 100% - 2 Dec 2026, on request.
      return mix === null || mix === undefined || mc === null || mc === undefined ? null : Math.min(1, mix + (1 - mc))
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    /*
     * PRODUCT MIX ACC. ADJ. - 2 Dec 2026, on request: the Product mix score
     * plus the gap MC’s own theoretical leaves to 100%. MC at 95% adds 5
     * points: 85% + (100% - 95%) = 90%. An additional column; the Product mix
     * score itself is unchanged. Blank wherever either score is blank.
     */
    key: 'SA_Mix_Adj',
    // Renamed 2 Dec 2026, on request (was "Product mix Acc. Adj.", then "Consumption accuracy adjusted").
    label: 'Adjusted acc%',
    // The last column of Shop consumption - 2 Dec 2026, on request.
    group: 'shopuse',
    autoWidth: true,
    num: true,
    hint:
      'Forecast / Cons acc% plus the gap MC’s own theoretical leaves to 100%: Forecast / Cons acc% + (100% − MC Acc%), capped at 100%. Example: MC at 95% adds 5 points, so 85% becomes 90%. A combined score, so it carries no single direction. Blank where either score is blank (no consumption on record, no MC theoretical above 0, or a branch or day split). The total applies the same sum to the two columns’ weighted totals. Follows the Negative consumption filter through Forecast / Cons acc%.',
    render: (v) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing to adjust: Product mix Cons. Acc% or MC Theoretical Acc% is blank for this article.">
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => {
      // The two columns’ own totals (3 Dec 2026), so the three agree.
      const mix = simpleOfShown(list, 'SA_Mix_Cons_Acc', 'Mix_F_Basis', 'Mix_C_Basis')?.value
      const mc = weightedOfShown(list, 'SA_MC_Cons_Acc', 'MC_Theoretical', 'Shop_Consumption')?.value
      // Capped at 100% - 2 Dec 2026, on request.
      return mix === null || mix === undefined || mc === null || mc === undefined ? null : Math.min(1, mix + (1 - mc))
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },
  {
    key: 'Consumed_Qty',
    // Outbound, not "consumed" — asked for on 1 Sep 2026, and it is the more
    // exact word. This is what left the warehouse for this brand’s shops. What
    // the shops then actually used is a different quantity nothing measures.
    label: 'Outbound',
    autoWidth: true,
    num: true,
    strong: true,
    group: 'wh',
    /*
     * It does total, and correctly: the figure sits on exactly one row per
     * article and every other row is blank, so adding the column counts each
     * article once. The blanks are the reason — they are not zeros, they mean
     * "counted on another line".
     *
     * Filtering is the case to know about: an article whose carrying row falls
     * outside a search or a recipe-group filter takes its consumption with it
     * while its other rows stay. The total is then of what is on screen, which
     * is what a total under a filtered table means everywhere else.
     */
    total: 'sum',
    renderTotal: fmtQty,
    // A dash is not zero, and the difference matters here. Rather than leave
    // somebody guessing which it is, the blank says why it is blank.
    // Two different blanks, and they mean opposite things, so the tooltip says
    // which. One is "counted on another line of this article"; the other is
    // "the warehouse has no record of this article at all", which is a gap in
    // what can be measured rather than anything about the forecast.
    /*
     * A blank that says which blank it is.
     *
     * Three different things produced the same dash, and one of them looked
     * exactly like a bug: an article the warehouse moves in quantity, but only
     * ever into the central kitchen or the central warehouse. Clear Sauce
     * Container is 6,504,632 units of real movement with nothing going to a
     * shop, so nothing is attributable to a brand — and holding the Warehouse
     * Dashboard beside this page, that reads as missing data rather than as
     * data that belongs to nobody here.
     */
    render: (v, row) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title={
            row?.No_Article
              ? 'This is a kitchen step, not a stocked article, so it has no ERP article number — and the warehouse can only report movement against an article number. What the kitchen makes here reaches the shops under a different code. Nothing can be matched to it, in any date range.'
              : row?.Consumed_Elsewhere
                ? `Nothing was issued to this brand. The warehouse does ship this article — ${fmtInt(row.Consumed_Elsewhere.qty)} units, mostly to ${row.Consumed_Elsewhere.destination} — but that is an internal transfer, not a shop, so it cannot be attributed to any brand. It reaches the shops later inside a prepared item.`
                : row?.Consumed_Unknown
                  ? 'The warehouse has never issued this article, to this brand or anywhere else. The article code may not match, or it may be bought locally.'
                  : "Counted on this article’s largest line. Outbound belongs to an article, so it is shown once rather than repeated on every recipe that uses it — and it is not available at all when the table is split by branch."
          }
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  /*
   * The forecast dashboard’s own three figures, banded together.
   *
   * Forecast qty and Actual qty come out of the same recipe at the same
   * quantities, so the recipe cancels and the only difference between them is
   * which sales figure was multiplied by it — predicted or actual. Their
   * accuracy is therefore the sales forecast’s accuracy, and nothing to do with
   * the warehouse. Shading them as one block says so without a legend.
   */
  /*
   * A blank here means no recipe, and it is now the only thing a reader sees.
   *
   * Investigated on 13 Sep 2026 because these columns showed "0" for some
   * articles and "-" for others. They were the same articles: ones no recipe
   * names, which carry null on both columns deliberately. The zero was made in
   * `merged()` in routes/api.js, which summed these two fields without listing
   * them in `keepNull`, so null + null came to 0 the moment two brands were
   * selected - and stayed null when one was, because mergeRows returns a single
   * list untouched. Fixed there; both are in `keepNull` now.
   *
   * So a blank means no recipe names this article and there is nothing to
   * explode a sales forecast through. A zero would mean the explosion ran and
   * came to nought, which happens nowhere in the extracted span: every one of
   * the 3,129 rows the copy holds carries a positive figure on both columns.
   * The tooltip says which, rather than leaving it to be guessed.
   */
  {
    key: 'Component_Forecast_Qty',
    label: 'Forecast qty',
    autoWidth: true,
    num: true,
    group: 'fcst',
    total: 'sum',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No recipe names this article, so there is no sales forecast to explode through one. WH forecast is the figure for these - it comes from what the warehouse actually shipped."
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
    renderTotal: fmtQty,
  },
  {
    /*
     * The SECOND PA forecast, beside the recipe explosion rather than replacing
     * it - asked for on 29 Sep 2026 so the two can be compared row by row.
     *
     * Forecast qty to the left multiplies forecast sales by what the recipes
     * say each sale needs. This asks the warehouse forecast’s question of the
     * kitchens instead: for every dinar this brand sold, how much of this
     * article did the production sites have to issue? No recipe is consulted.
     *
     * Backtested on PA articles over four months, both methods on identical
     * rows: 85.3% per article against the explosion’s 64.8%, 89.8% against
     * 70.7% by volume, and it removed a standing 24% UNDER-forecast. See
     * server/insights/siteForecast.js for the full measurements and for what
     * this method is NOT - it learns behaviour, not requirement.
     *
     * Blank on every row of an article but one, like the warehouse quantities
     * and unlike Site outbound: a per-article figure repeated down recipe lines
     * is a trap for every total that meets it, which Site outbound proved twice
     * over the same week. A dash here means "counted on another line".
     */
    key: 'Site_Forecast_Qty',
    label: 'Site forecast',
    hint: 'A second forecast for comparison, built from what the production sites actually issued rather than from recipes: this article’s issued-per-sales rate over the last six whole months, applied to the forecast sales for the selected dates. Backtested at 85.3% per article against the recipe explosion’s 64.8%. Blank where no site history exists to forecast from, and shown once per article.',
    autoWidth: true,
    num: true,
    group: 'fcst',
    total: 'sum',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No production-site history for this article over the training months, so there is no rate to forecast from — or the figure is carried on another line of the same article."
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
    renderTotal: fmtQty,
  },
  {
    key: 'Component_Actual_Qty',
    label: 'Actual qty',
    autoWidth: true,
    num: true,
    group: 'fcst',
    total: 'sum',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No recipe names this article, so the sales that happened imply no requirement for it. Outbound is what to read instead."
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
    renderTotal: fmtQty,
  },
  /*
   * The same article, forecast without touching a recipe.
   *
   * The constant is a rate: how much of this article the warehouse shipped per
   * unit the brand sold, measured over each of the last six whole months and
   * averaged. Multiplied by the sales forecast for the window on screen, it is
   * a requirement derived from what actually happened rather than from what the
   * recipe tree says should happen.
   *
   * It sits beside Forecast qty on purpose. Where the two agree, the recipe is
   * corroborated by six months of warehouse behaviour. Where they disagree, one
   * of them is wrong — and given the recipe explosion double counts across
   * levels and misses 39% of volume entirely, it is worth knowing which rows
   * those are.
   */
  {
    key: 'WH_Constant_Forecast_Qty',
    // Named for what it is rather than how it is built. "Forecast constant WH"
    // described the method; beside a column simply called "Forecast qty" what a
    // reader needs is the difference between them, which is where each figure
    // came from — the recipes, or the warehouse’s own history.
    label: 'WH forecast',
    autoWidth: true,
    num: true,
    group: 'wh',
    total: (list) => {
      let s = 0, any = false
      for (const r of list) {
        const v = r?.WH_Forecast_Unrounded ?? r?.WH_Constant_Forecast_Qty
        if (v !== null && v !== undefined) { s += Number(v) || 0; any = true }
      }
      return any ? { value: s } : null
    },
    renderTotal: fmtQty,
    render: (v, r) => {
      const display = r?.WH_Forecast_Unrounded ?? v
      return display === null || display === undefined ? (
        <span className="muted" title="No warehouse history for this article in the last six months, so there is no ratio to forecast from.">
          –
        </span>
      ) : (
        fmtQty(display)
      )
    },
  },
  /*
   * This month, so far — and only ever this month.
   *
   * A fixed window that ignores the date slicer entirely: the first of the
   * current month to today. Outbound beside it answers "what moved in the
   * period I am looking at"; this answers "how much of what I am about to
   * order has already gone out this month", and that second question does not
   * change when you go and look at July.
   *
   * Asked of the warehouse directly rather than of the hourly copy — a figure
   * called live has to be — but held for five minutes, because nine brands
   * asking afresh on every request is the burst that gets the whole page
   * refused for a minute.
   */
  {
    key: 'Live_Outbound_MTD',
    label: 'Outbound MTD',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtQty,
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Not available — outbound cannot be split by branch, so this is blank while a branch filter is applied. Otherwise it is the 1st of the current month up to today, whatever date range is selected."
        >
          –
        </span>
      ) : (
        fmtQty(v)
      ),
  },
  /*
   * The same measurement, against the warehouse’s own forecast.
   *
   * Accuracy beside it scores the recipe explosion: forecast sales multiplied
   * by what the recipes say each sale needs. This one scores the requirement
   * derived from six months of what the warehouse actually shipped. Both are
   * compared against the same Outbound, so the pair says which of the two
   * methods is closer to reality for this article — and where they disagree,
   * which one to believe.
   *
   * Blank when there is no warehouse history to forecast from, which is the
   * same reason WH forecast beside it is blank.
   */
  /*
   * Sales accuracy: the forecast against what the sales actually implied.
   *
   * The other two columns measure the app against the warehouse. This one
   * measures the sales forecast against itself, so a row that scores badly here
   * and well on ACC has a demand problem rather than a recipe problem.
   */
  /*
   * How the day’s sales went, not how this article’s did.
   *
   * One number per trading day — total actual sales against total forecast
   * sales — repeated on every row of that day, because that is what it is: a
   * property of the day. Asked for on 5 Sep 2026, and the repetition is the
   * point rather than a fault.
   *
   * It answers a different question from every other accuracy here. ACC% beside
   * it is this article’s own demand error; this is the trading day’s. A day that
   * went badly explains a whole column of poor article scores at once, and no
   * per-article figure can show you that.
   *
   * Split the table by Date in Build view and it varies by day. Left whole, it
   * is the window’s total, which is the same calculation over a longer period.
   */
  {
    key: 'Sales_Day_Accuracy',
    label: 'Sales ACC%',
    autoWidth: true,
    num: true,
    render: (v, r) =>
      v === null || v === undefined ? (
        <span className="muted" title="No sales recorded for this period, so there is nothing to compare the sales forecast against.">
          –
        </span>
      ) : (
        <AccPct value={v} dir={r?.Sales_Day_Dir} />
      ),
    /*
     * Weighted over the days on screen (3 Dec 2026, on request): 1 − Σ|A − F| ÷
     * Σ A, one record per day - every row of a day carries that day’s figure.
     * Unsplit, it is the window’s own figure, as before. It took the first
     * row’s figure, which on a day split was whichever day sorted first.
     */
    total: (list) => {
      const seen = new Set()
      const pairs = []
      for (const r of list) {
        if (r.Sales_Day_Accuracy === null || r.Sales_Day_Accuracy === undefined) continue
        const k = r.Date ? String(r.Date).slice(0, 10) : '*'
        if (seen.has(k)) continue
        seen.add(k)
        pairs.push({ f: r.Sales_Day_F, r: r.Sales_Day_A })
      }
      return weightedCloseness(pairs)
    },
    renderTotal: renderAccTotal,
  },
  {
    key: 'Sales_Accuracy',
    label: 'ACC%',
    autoWidth: true,
    num: true,
    group: 'fcst',
    /*
     * CLOSENESS WITH A DIRECTION - 3 Dec 2026, on request: back to the previous
     * score, 1 - |Actual - Forecast| / Actual (110 reads 90%), with the
     * direction beside it (+ ↑ over, − ↓ under). It was Forecast ÷ Actual from 2
     * Dec 2026. See accuracy.js for the app-wide convention.
     */
    hint: '1 − |Actual − Forecast| ÷ Actual: 100% is a perfect forecast, and missing by 10% either way reads 90%. + / ↑ means the forecast was above actual (over-forecast), − / ↓ below (under-forecast). The total is the simple average of the articles’ scores (each article counts once, each score floored at 0%); its arrow is total forecast against total actual.',
    render: (v, r) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing has sold in this window yet, so there is nothing to compare the forecast against.">
          –
        </span>
      ) : (
        <AccPct value={v} dir={r?.Sales_Acc_Dir} />
      ),
    /*
     * The totals compared, not the average of the rows’ scores.
     *
     * Averaging gave a figure nothing else on screen could produce: two rows at
     * 99.0% and 92.6% averaged to 95.8%, while the column totals directly above
     * it said 39,740 against 40,178, which is 98.9%. Both were defensible and
     * neither could be checked against the other.
     *
     * Computed from the same two totals the row shows, so it is arithmetic
     * anybody can repeat, and identical to the card above by construction.
     */
    // The simple average (3 Dec 2026, on request - it was weighted earlier the same day).
    total: (list) => simpleOfShown(list, 'Sales_Accuracy', 'Sales_Acc_F', 'Sales_Acc_A'),
    renderTotal: renderAccTotal,
  },
  {
    key: 'WH_Accuracy',
    label: 'WH ACC%',
    autoWidth: true,
    num: true,
    group: 'wh',
    hint:
      'How close the warehouse forecast was to what actually shipped: 1 - |forecast - outbound| / the larger of the two. From 26 Sep 2026 a row also scores 100% when the shops already held at least twice the forecast, because not shipping was then the correct outcome — those rows are marked, since a stock-driven 100% is not the same claim as an accurate forecast.',
    render: (v, r) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No warehouse forecast for this article, or nothing measured to compare it against."
        >
          –
        </span>
      ) : r?.WH_Acc_Covered ? (
        /*
         * Marked, not hidden.
         *
         * Four rows in five meet the stock condition, so without a mark the
         * column would read as a near-perfect forecast everywhere and nobody
         * could tell which figures were earned. The dot says "this 100% came
         * from the shops being stocked, not from the forecast being right".
         */
        <span
          className="wh-acc--stock"
          title="Scored 100% because the shops already held at least twice this forecast, so the warehouse was right not to ship. This is not a measure of how accurate the forecast was."
        >
          {fmtPct(v, 1)}
          <span aria-hidden="true"> •</span>
        </span>
      ) : (
        <AccPct value={v} dir={direction(whForecastOf(r), r?.Consumed_Qty)} words={{ over: 'Forecast above outbound', under: 'Forecast below outbound' }} />
      ),
    /*
     * Volume weighted, so the footer and the card are the same figure.
     *
     * This was the unweighted average article, which is a different and equally
     * valid question — but the card above the table dropped its "average
     * article" line on 21 Sep 2026, so the two were left reading 74.4% here and
     * 85.9% there with nothing on the page to explain the gap. Two answers to
     * one question in one view is worse than either answer.
     *
     * Weighted by what the warehouse actually issued, never by the forecast:
     * weighting by the forecast would let the thing being judged decide how
     * much it counts.
     */
    total: (list) => weightedWithDir(list, 'WH_Accuracy', whForecastOf, (r) => r.Consumed_Qty),
    renderTotal: renderAccTotal,
  },
  {
    /*
     * The directional score, beside the symmetric one.
     *
     * WH ACC% asks "how close was it", and treats shipping double and shipping
     * half as the same size of miss. This asks "how much went out against what
     * we said", so it has a direction: over 100% means more shipped than
     * forecast, under means less. It is unbounded above - 49 articles are over
     * 300% on a three-week window - which is why its footer is a plain mean
     * and not dressed up as an accuracy.
     *
     * The stock rule applies here first, exactly as it does to WH ACC%.
     */
    key: 'WH_Ratio_Acc',
    label: 'New WH ACC%',
    hint:
      'What actually shipped as a share of what was forecast: Outbound / WH Forecast. Over 100% means more went out than predicted, so higher is not better. A row scores 100% outright when the shops already held at least twice the forecast. This is the figure the Outbound vs forecast card averages.',
    autoWidth: true,
    num: true,
    group: 'wh',
    render: (v, r) =>
      v === null || v === undefined ? (
        <span className="muted" title="No warehouse forecast for this article to divide by.">
          –
        </span>
      ) : r?.WH_Acc_Covered ? (
        <span
          className="wh-acc--stock"
          title="Scored 100% because the shops already held at least twice this forecast, so the warehouse was right not to ship. Not a measure of how accurate the forecast was."
        >
          {fmtPct(v, 1)}
          <span aria-hidden="true"> •</span>
        </span>
      ) : (
        <span title={v > 1 ? 'More shipped than forecast' : 'Less shipped than forecast'}>
          {fmtPct(v, 1)}
        </span>
      ),
    /*
     * A plain mean of the rows, which is what the card shows.
     *
     * Deliberately NOT volume weighted like WH ACC% beside it: the card was
     * asked to average the row percentages, and a footer computing it a second
     * way would put two answers to one question in one view.
     */
    /*
     * Weighted by the forecast it divides by (3 Dec 2026, on request; it was
     * the plain mean of the rows’ ratios): Σ(ratio × F) ÷ Σ F, one per article,
     * which is Σ Outbound ÷ Σ Forecast where the stock rule did not fire.
     */
    total: (list) => {
      const seen = new Set()
      let num = 0
      let den = 0
      for (const x of list) {
        if (x.WH_Ratio_Acc === null || x.WH_Ratio_Acc === undefined) continue
        const a = String(x['Item No.'] ?? '').trim() || String(x.Item ?? '').trim()
        if (!a || seen.has(a)) continue
        seen.add(a)
        const f = Math.max(0, Number(whForecastOf(x)) || 0)
        num += Number(x.WH_Ratio_Acc) * f
        den += f
      }
      return den > 0 ? num / den : null
    },
    renderTotal: (v) => (v === null ? '–' : fmtPct(v, 1)),
  },

  /*
   * Outbound divided by WH forecast, asked for on 21 Sep 2026.
   *
   * A different question from WH ACC% beside it, and worth having both.
   *
   * WH ACC% divides the gap by the LARGER of the two sides, so it is capped at
   * 100% and loses the direction of the error: forecast 100 against outbound
   * 120 scores 83.3%, and against 80 scores 80.0% — near enough alike that the
   * column cannot tell you which way a forecast missed.
   *
   * This keeps the direction, and is not capped. Over 100% the warehouse issued
   * more than was predicted; under 100% it issued less. Forecast 100 against
   * outbound 120 reads 120%, against 80 reads 80%.
   *
   * Computed from the two columns either side of it, on the figures as
   * DISPLAYED — so a reader can check it with the numbers in front of them.
   * That means it uses the rounded WH forecast where rounding applied; the
   * difference is a rounding step, and a ratio nobody can reproduce by eye is
   * worse than one that moves by 0.001%.
   *
   * The total is the ratio of the two totals, not an average of the ratios.
   * Averaging ratios would weight an article that shipped forty units the same
   * as one that shipped six hundred thousand.
   */
  {
    key: 'WH_New_Pct',
    label: 'New',
    autoWidth: true,
    num: true,
    group: 'wh',
    hint:
      'Outbound divided by WH forecast, on the figures shown. Above 100% the ' +
      'warehouse issued MORE than the forecast predicted; below 100% it issued ' +
      'less. WH ACC% beside it is capped at 100% and cannot show which way a ' +
      'forecast missed; this can. The total is total outbound over total forecast.',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Needs both a warehouse forecast above zero and an outbound figure on the same row."
        >
          –
        </span>
      ) : (
        fmtPct(v, 1)
      ),
    total: (list) => {
      let f = 0
      let c = 0
      for (const r of list) {
        const fv = Number(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty)
        const cv = Number(r.Consumed_Qty)
        if (!Number.isFinite(fv) || !Number.isFinite(cv) || fv <= 0) continue
        f += fv
        c += cv
      }
      return f > 0 ? c / f : null
    },
    renderTotal: (v) => (v === null || v === undefined ? '–' : fmtPct(v, 1)),
  },

  /*
   * Which rows on this page are showing a package figure rather than a forecast.
   *
   * The marker beside WH forecast says it in place; this column exists so the
   * set can be sorted, filtered and exported — "show me everything that was
   * rounded" is a question somebody will ask, and scanning for a dot is not an
   * answer.
   *
   * Blank rather than "No" where nothing was rounded: a column of "No" down 98%
   * of the page is noise, and the absence of a pack size is already what the
   * dash in the neighbouring columns means.
   */
  {
    key: 'WH_Rounded',
    label: 'Rounded',
    autoWidth: true,
    group: 'wh',
    hint:
      'Marks the rows whose WH forecast has been rounded UP to a whole standard ' +
      'package, so the figure shown is an order quantity rather than the ' +
      'engine’s forecast. The pack size is given in the cell. Blank means no ' +
      'standard package size applies, and the forecast is shown as calculated. ' +
      'WH ACC% is always scored on the unrounded forecast.',
    render: (v, r) =>
      v ? (
        <span
          className="pill pill--blue"
          title={`Rounded up from ${fmtQty(r?.WH_Forecast_Unrounded)} to whole packs of ${r?.Pack_Size} ${r?.Pack_Unit ?? ''}`.trim()}
        >
          {r?.Pack_Size} {r?.Pack_Unit ?? ''}
        </span>
      ) : (
        <span className="muted">–</span>
      ),
    total: (list) => {
      const n = list.filter((x) => x.WH_Rounded).length
      return n || null
    },
    renderTotal: (v) =>
      v === null || v === undefined ? (
        <span className="muted">–</span>
      ) : (
        <span className="muted">{v} rounded</span>
      ),
  },


  /*
   * The two methods, subtracted.
   *
   * Asked for on 13 Sep 2026. Forecast qty against WH forecast compares the two
   * predictions; Actual qty against Outbound compares the two measurements. A
   * row where both variances are small is an article the recipe tree and the
   * warehouse agree about. A row where they are large in the same direction is
   * one where the recipe is out by a factor rather than a margin: Kids Fries
   * Sleeves reads +228,168 against 15,000 shipped, which is how that defect
   * was found in the first place.
   *
   * Worked out per article and stamped only on the row carrying the warehouse
   * figures, exactly as WH ACC% is. Product Mix is split across one row per
   * recipe group, while Outbound and WH forecast sit on a single row per
   * article and are blank on the rest - subtracting one line share from the
   * article whole would have produced a variance on every line and a correct
   * one on none.
   *
   * Outside both group headings on purpose: a column that subtracts the
   * warehouse from the recipe belongs to neither of them.
   */
  {
    key: 'Forecast_Variance',
    label: 'Forecast variance',
    group: 'variance',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtVariance,
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Both forecasts are needed to compare them. Either no recipe names this article, or the warehouse has no history to forecast from."
        >
          –
        </span>
      ) : (
        <span title="Forecast qty minus WH forecast. Positive means the recipe explosion asks for more than the warehouse’s own history does.">
          {fmtVariance(v)}
        </span>
      ),
  },
  {
    key: 'Actual_Variance',
    label: 'Actual variance',
    group: 'variance',
    autoWidth: true,
    num: true,
    total: 'sum',
    renderTotal: fmtVariance,
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Both measurements are needed to compare them. Either no recipe names this article, or the warehouse has no outbound record for it in this window."
        >
          –
        </span>
      ) : (
        <span title="Actual qty minus Outbound. Positive means the sales that happened imply more than the warehouse actually issued.">
          {fmtVariance(v)}
        </span>
      ),
  },

  /*
   * The two MEASUREMENTS, scored rather than subtracted.
   *
   * Actual variance above says how far apart they are in units, which is the
   * right answer for one article and a poor one for comparing two: 800 units
   * apart is a rounding error on a six-figure article and a disaster on a
   * four-figure one. This is the same comparison as a ratio, so the rows can be
   * ranked against each other.
   *
   * Scored the same way as the two accuracy columns beside it - the gap over
   * the LARGER of the two sides - so it is capped at 100%, never negative, and
   * reads on the same scale a reader has already learned here.
   *
   * It is a different question from both of them. Sales ACC% asks whether the
   * SALES forecast was right; WH ACC% asks whether the WAREHOUSE forecast was.
   * This one involves no forecast at all: it asks whether the two ways of
   * MEASURING what happened agree with each other. They come from different
   * places - one from sales exploded through recipes, one from what the
   * warehouse actually shipped - so a low score means the recipe and the
   * warehouse disagree about reality, which is a data question rather than a
   * forecasting one.
   */
  /*
   * (Actual qty + Store SOH) − Outbound. Asked for on 1 Oct 2026.
   *
   * Actual variance beside it asks whether the warehouse issued what the sales
   * imply. This asks the same question with what the shops were already
   * holding counted on the demand side: stock already in the shops is demand
   * that has been met without the warehouse shipping again for it, so an
   * article can look under-shipped on Actual variance and be perfectly
   * supplied once its shelf stock is counted.
   *
   * Scored per article, like Store SOH and Outbound either side of it, so it
   * appears once per article rather than on each of its recipe lines.
   */
  {
    key: 'New_Variance',
    label: 'New variance',
    group: 'variance',
    autoWidth: true,
    num: true,
    hint:
      'Actual qty plus Store SOH, minus Outbound. Counts the stock already ' +
      'sitting in the shops as demand that has been met, so it says whether ' +
      'the warehouse shipped enough once existing shelf stock is taken into ' +
      'account. Positive means more was needed than the warehouse issued.',
    total: 'sum',
    renderTotal: fmtVariance,
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Needs an outbound record for this article in this window. Shown once per article, on the row that carries its warehouse figures."
        >
          –
        </span>
      ) : (
        <span title="(Actual qty + Store SOH) − Outbound. Positive means the sales that happened, plus what the shops already held, come to more than the warehouse issued.">
          {fmtVariance(v)}
        </span>
      ),
  },
  {
    key: 'Actual_Accuracy',
    label: 'Actual ACC%',
    group: 'variance',
    autoWidth: true,
    num: true,
    hint:
      'How closely the two MEASUREMENTS agree: Actual qty (sales exploded ' +
      'through the recipes) against Outbound (what the warehouse really ' +
      'issued). No forecast is involved. 100% means the two agree exactly; a ' +
      'low score means the recipe and the warehouse disagree about what ' +
      'actually happened.',
    render: (v, r) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Both measurements are needed to compare them. Either no recipe names this article, or the warehouse has no outbound record for it in this window."
        >
          –
        </span>
      ) : (
        <AccPct value={v} dir={direction(r?.Component_Actual_Qty, r?.Consumed_Qty)} words={{ over: 'Actual qty above outbound', under: 'Actual qty below outbound' }} />
      ),
    // Volume weighted on what the warehouse issued, matching WH ACC% beside it,
    // so a forty-unit article cannot outvote a six-hundred-thousand-unit one.
    total: (list) => weightedWithDir(list, 'Actual_Accuracy', (r) => r.Component_Actual_Qty, (r) => r.Consumed_Qty),
    renderTotal: renderAccTotal,
  },

  /*
   * What the warehouse itself was holding, at each end of the window.
   *
   * Asked for on 14 Sep 2026. The store columns below say whether the shops
   * were already full; these say whether the warehouse had anything to send.
   * Read together with Outbound they close the loop: opening minus closing
   * should be roughly what went out, and where it is not, something moved that
   * the outbound feed did not record.
   *
   * Opening is the day BEFORE the selected range starts, closing is its last
   * day - so the pair brackets exactly the window on screen and responds to the
   * date slicer.
   *
   * These are not behind the store switch. The posting gap that makes store
   * stock unreliable does not reach the warehouse locations: measured over the
   * sixty days to 14 Sep 2026, warehouse stock rose on 29 days and fell on 31,
   * with no negative balances. See `server/insights/storeStock.js`.
   */
  {
    key: 'WH_Opening_SOH',
    label: 'WH opening',
    hint:
      'Warehouse stock on hand the day before the selected date range began — or, ' +
      'for an article that had run out by then, its balance on the last day the ' +
      'feed reported it, since the feed stops reporting an article at nil.',
    autoWidth: true,
    num: true,
    group: 'whstock',
    // Once per article, not per row - see whOnce.js (1 Dec 2026).
    total: (rows) => sumOncePerArticle(rows, 'WH_Opening_SOH'),
    renderTotal: fmtQty,
    render: (v, row) => {
      if (v === null || v === undefined)
        return (
          <span
            className="muted"
            title="No warehouse stock reading for this article on or before the day the selected range began. The inventory model has never held it, which is a different fact from holding none of it."
          >
            –
          </span>
        )
      const read = row?.WH_Opening_Read_On
      return (
        <span
          title={
            read
              ? `Warehouse balance as at ${read}, the last day the feed recorded this article before the range began. It reported no movement between then and the start of the range, so this is the balance the window opened on.`
              : 'Warehouse balance the day before the selected range began.'
          }
        >
          {fmtQty(v)}
          {read ? <span className="muted"> — as at {read}</span> : null}
        </span>
      )
    },
  },
  {
    key: 'WH_Closing_SOH',
    label: 'WH closing',
    hint:
      'Warehouse stock on hand on the last day of the selected date range — or, ' +
      'where that day has not happened yet, on the most recent day the inventory ' +
      'feed has reported, and for an article that has run out, on the day it ' +
      'emptied, since the feed stops reporting an article at nil. The cell names ' +
      'the day where it is earlier. Opening minus closing should be roughly what went out.',
    autoWidth: true,
    num: true,
    group: 'whstock',
    // Once per article, not per row - see whOnce.js (1 Dec 2026).
    total: (rows) => sumOncePerArticle(rows, 'WH_Closing_SOH'),
    renderTotal: fmtQty,
    render: (v, row) => {
      if (v === null || v === undefined)
        return (
          <span
            className="muted"
            title="No warehouse stock reading for this article on or before the last day of the selected range. The inventory model has never held it."
          >
            –
          </span>
        )
      const read = row?.WH_Closing_Read_On
      const moved =
        row?.WH_Opening_SOH === null || row?.WH_Opening_SOH === undefined
          ? ''
          : ` It moved ${fmtVariance(Number(v) - Number(row.WH_Opening_SOH))} across the window.`
      return (
        <span
          title={
            read
              ? `Warehouse balance as at ${read}, the last day the feed recorded this article at the warehouse. It has reported no movement since, so this is the balance that still stands.${moved}`
              : `Warehouse balance on the last day of the selected range.${moved}`
          }
        >
          {fmtQty(v)}
          {read ? <span className="muted"> — as at {read}</span> : null}
        </span>
      )
    },
  },

  /*
   * What is still outstanding with suppliers.
   *
   * Asked for on 14 Sep 2026. Sits with the warehouse stock columns because it
   * completes them: WH closing is what is on the shelf, this is what has been
   * bought and not yet arrived.
   *
   * A VALUE, not a quantity - the only money column on the page, which is why
   * the label says so. Every other number in these groups is units.
   *
   * Two things it does not do, both deliberate and both in the tooltip. It does
   * not move with the date slicer, because an open PO has no "as at" date - it
   * is the book as it stands, the same way Outbound MTD is a fixed window. And
   * it does not tie to the Inventory Control dashboard’s own pending-PO figure;
   * `server/insights/openPo.js` records why, and why that measure could not be
   * read per article at all.
   */
  {
    key: 'Open_PO_Qty',
    label: 'Pending PO',
    hint: 'Units already ordered from suppliers but not yet received, after taking off anything part-delivered. Warehouse only, as at the end of the selected date range.',
    autoWidth: true,
    num: true,
    group: 'whstock',
    // Once per article, not per row - see whOnce.js (1 Dec 2026).
    total: (rows) => sumOncePerArticle(rows, 'Open_PO_Qty'),
    renderTotal: fmtQty,
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="Nothing outstanding: the warehouse has no open purchase order for this article."
        >
          –
        </span>
      ) : (
        <span title="Units ordered from suppliers and not yet received, in the article’s base unit. From the Inventory Control model’s own [CC Open PO Qty] measure, which nets deliveries off through the PO lifecycle. Warehouse locations only, counting POs raised on or before the end of the selected range.">
          {fmtQty(v)}
        </span>
      ),
  },
  /*
   * Pending PO VALUE and NEW REQUIRED QTY were both removed on 16 Sep 2026.
   *
   * The value column was the only money figure among a run of unit columns, and
   * the quantity beside it already answers the question the group is for. New
   * required qty was explicitly a test of MAX(0, forecast - closing - pending):
   * it worked arithmetically and was withdrawn because its inputs sit on
   * different time bases - the order book runs about 5.7 months ahead of a
   * one-month forecast, which drove 68.8% of articles to zero. The server still
   * computes both; only the columns are gone, so either can come back by
   * restoring a definition here.
   */

  /*
   * SS DAYS, SS QTY, LEAD TIME and DELIVERY FREQ were removed from this table
   * on 16 Sep 2026, the day after they were added.
   *
   * Not because they were wrong, but because they were in the wrong table.
   * Every one of them is a planning setting - how much buffer to hold, how long
   * an order takes, how often it is delivered - and none of them says anything
   * about what this article needed or what the warehouse issued, which is what
   * Article Detail is for. They are inputs to a decision rather than a record
   * of one.
   *
   * All four are still shown, and still used, in the Replenishment Planning
   * table below, which is the decision they belong to. The server continues to
   * stamp them on every row, so nothing was lost on the way here - see
   * `withSafetyStock` in `server/routes/api.js`.
   */

  /*
   * What the shops are holding on the last day of the selected range.
   *
   * Closing stock, from 15 Sep 2026. It read the day before the window until
   * then, which answered a 1-31 Aug selection with the 31 July balance -
   * defensible for judging a zero-outbound row, and not what the column is read
   * as. See the date note in `server/insights/storeStock.js`.
   *
   *
   * These sit beside the warehouse columns rather than inside them because they
   * answer the question the warehouse columns provoke: a forecast of 14,934
   * against an outbound of 0 reads as a total failure until you can see whether
   * the shops were already full. They change nothing about the forecast — see
   * `server/insights/storeStock.js` for the backtest that settled that.
   */
  {
    key: 'Store_SOH',
    label: 'Store SOH',
    hint:
      "Closing stock in the shops, read on the last day of the selected date range " +
      "— or, where that day has not happened yet, on the most recent day the " +
      "inventory feed has reported. Stock is a balance, so a future day has none " +
      "of its own and the latest known one is the only figure that can be acted " +
      "on; the cell says which day it came from. This is the shops’ own stock, " +
      "not the warehouse’s, and it is never used in any warehouse calculation.",
    autoWidth: true,
    num: true,
    /*
     * Inside the Stock group, from 16 Sep 2026.
     *
     * It was deliberately ungrouped the day before: its own "Store inventory"
     * heading spanned one column and was clipped to "STORE INVENT", and a
     * heading over a single column only costs width. Joining the warehouse
     * columns under one heading called "Stock" solves that the other way - the
     * heading now spans eight columns and earns its place, and the two stock
     * readings a reader compares sit under the same title instead of one of them
     * floating outside it.
     *
     * The group is a heading, not a claim that these figures are
     * interchangeable. Store SOH is the shops’ stock and cannot be issued by the
     * warehouse; every tooltip in the group says which side it describes.
     */
    group: 'whstock',
    total: 'sum',
    renderTotal: fmtQty,
    render: (v, r) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No closing-stock reading for this article in these brands’ shops. That is not the same as zero stock — it means nothing is known, so nothing is claimed."
        >
          –
        </span>
      ) : v < 0 ? (
        // A book balance below zero is shown as it stands rather than tidied to
        // zero — it is a real condition somebody needs to go and fix — but it is
        // marked, because it is not a quantity of stock sitting anywhere.
        <span
          title="The books show less than nothing here: consumption has been recorded against stock the system had already run out of, usually a delivery booked late or a transfer never posted. It is treated as empty when working out what to send, not as a debt to be made up."
        >
          {fmtQty(v)}
        </span>
      ) : (
        /*
         * The day the balance was read on, where it is not the one selected.
         *
         * Stock is a balance, and the inventory feed only reaches yesterday -
         * so a range ending today or later is answered with the newest reading
         * there is. Saying so is the whole point: a figure shown against a
         * future month is today’s shelf, not a prediction of that month’s, and
         * nothing else on the row would tell the reader which.
         */
        <span title={asAtTitle(r)}>{fmtQty(v)}</span>
      ),
  },
  {
    /*
     * How many days of intake the shops’ shelf is currently worth.
     *
     *   Combined Purchase = Purchase Qty + Transfer In Qty, over the selected
     *                       range, summed across the shops in scope
     *   Average Purchase  = Combined Purchase / calendar days in the range
     *   Store DTL         = Store SOH / Average Purchase
     *
     * It divides the Store SOH beside it — the same figure, not a second
     * reading of it. Sits next to it deliberately: the numerator is the column
     * immediately to its left, so the ratio can be checked without looking away.
     *
     * Not summable. A total of a ratio is arithmetic on a quantity that does
     * not add up, so there is no `total` here where Store SOH has one.
     */
    key: 'Store_DTL',
    label: 'Store DTL',
    hint: "Days of cover at the rate the shops are currently taking stock in: Store SOH divided by the average daily Purchase Qty + Transfer In Qty over the selected date range. Zero-delivery days are counted in the average, so this reads as days. It measures intake, not consumption.",
    autoWidth: true,
    num: true,
    group: 'whstock',
    render: (v, row) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title={
            row?.Store_SOH === null || row?.Store_SOH === undefined
              ? 'No closing-stock reading for this article in these shops, so there is nothing to divide.'
              : Number(row?.Store_SOH) < 0
                ? 'The book balance is below zero, which is an accounting artefact rather than stock on a shelf. A negative number of days is not a length of time, so nothing is claimed.'
                : 'No stock was purchased or transferred in for this article over the selected range, so there is no rate to divide by. That is not infinite cover — it is no answer at all.'
          }
        >
          –
        </span>
      ) : (
        <span
          title={`${fmtQty(row?.Store_SOH)} in the shops, at the average daily intake over the selected range. Counts days with no delivery, so it reads as calendar days of cover.`}
        >
          {Number(v).toLocaleString('en-US', { maximumFractionDigits: 1 })}
        </span>
      ),
  },
  {
    /*
     * Stock in months of demand, because raw stock says nothing on its own.
     *
     * Ten thousand units is a fortnight of one article and two years of
     * another. Dividing by the article’s own monthly requirement is what makes
     * the column comparable down its length.
     */
    key: 'Stock_Cover',
    label: 'Stock cover',
    autoWidth: true,
    num: true,
    group: 'stock',
    render: (v) =>
      v === null || v === undefined ? (
        <span
          className="muted"
          title="No cover can be worked out: either there is no stock reading, or there is no warehouse forecast to divide by. A cover figure with nothing underneath it would be infinity dressed up as a number."
        >
          –
        </span>
      ) : (
        <span title={`${v.toFixed(2)} months of the forecast requirement`}>
          {v >= 100 ? '99+' : v.toFixed(2)}m
        </span>
      ),
  },
  {
    key: 'SOH_Status',
    label: 'SOH status',
    width: 168,
    group: 'stock',
    render: (v) =>
      v ? (
        <Pill tone={SOH_TONE[v] ?? 'slate'}>{v}</Pill>
      ) : (
        <span className="muted">–</span>
      ),
  },

  /*
   * What the shops would need sent to reach the cover target.
   *
   * Deliberately a separate column from WH forecast rather than a replacement
   * for it. WH forecast is demand — what the shops will get through. This is
   * replenishment — what to send given what they already have. Backtesting
   * showed the second is a worse predictor of what the warehouse actually ships
   * than the first, by nine points, so both are published and neither pretends
   * to be the other.
   */
  {
    key: 'Required_Shipment',
    label: 'Required',
    autoWidth: true,
    num: true,
    group: 'repl',
    total: 'sum',
    renderTotal: fmtQty,
    render: (v, row) =>
      v === null || v === undefined ? (
        <span className="muted" title="Nothing to work out: no stock reading, or no warehouse forecast.">
          –
        </span>
      ) : (
        <span
          title={`Enough to bring the shops to ${TARGET_COVER} months of cover, from the ${
            row?.Store_SOH === null || row?.Store_SOH === undefined ? '0' : fmtInt(row.Store_SOH)
          } they hold now. A monthly figure, whatever window is on screen — a stock target does not shrink because you are looking at a week.`}
        >
          {fmtQty(v)}
        </span>
      ),
  },
  {
    key: 'Shipment_Status',
    label: 'Shipment',
    width: 176,
    group: 'repl',
    render: (v) =>
      v ? (
        <Pill tone={SHIPMENT_TONE[v] ?? 'slate'}>{v}</Pill>
      ) : (
        <span className="muted">–</span>
      ),
  },
]

/**
 * The order the columns are read in, declared rather than left to the order
 * they happen to be defined in.
 *
 * The two groups are the point. Each is a question and its answer, side by
 * side: what the forecast said, what actually sold, how close it came — then
 * what the warehouse rate predicted, what it actually issued, how close that
 * came. Reading either one means reading three adjacent numbers, and the
 * shading only works if they are adjacent to begin with.
 *
 * The two that follow belong to neither. Outbound MTD is a different window
 * entirely, and ACC compares across the groups — the recipe’s forecast against
 * the warehouse’s issue — so putting it inside either would claim it belongs
 * to one of them.
 *
 * Editing this list is how the table is rearranged; the definitions below can
 * then stay grouped by what they do rather than by where they appear.
 */
const COLUMN_ORDER = [
  // What the row is.
  'Date',
  'LocationID',
  'CHAINID',
  'Source',
  'Recipe Group',
  'Item',
  'Node Type',
  'BU',
  'Item No.',
  // Forecast dashboard: predicted, actual, and the gap between them.
  'Component_Forecast_Qty',
  'Component_Actual_Qty',
  'Sales_Accuracy',
  // Warehouse: predicted, issued, and the gap between them.
  'WH_Constant_Forecast_Qty',
  'WH_Forecast_Unrounded',
  'Consumed_Qty',
  'WH_Accuracy',
  // Across the two groups: the recipe answer minus the warehouse answer, on
  // both the predicted and the measured side.
  'Forecast_Variance',
  'Actual_Variance',
  'New_Variance',
  'Actual_Accuracy',
  // What the warehouse had at each end of the window, and how long it lasts.
  'WH_Opening_SOH',
  'WH_Closing_SOH',
  // What has been bought and not yet arrived. After the balances, because it
  // looks forward rather than reporting a balance.
  'Open_PO_Qty',
  // What the shops hold, immediately after the warehouse’s own readings so the
  // two stock figures can be compared without looking away. Last of the Stock
  // group: the four planning settings that used to follow it now live in the
  // Replenishment Planning table, where they are acted on.
  'Store_SOH',
  // The same figure divided by the rate the shops take stock in — kept beside
  // its own numerator so the ratio can be checked without looking away.
  'Store_DTL',
  // What the shops’ stock implies should be sent. Read left to right the four
  // blocks are: what was needed, what moved, what is in stock and on order,
  // what to do about it.
  'Stock_Cover',
  'SOH_Status',
  'Required_Shipment',
  'Shipment_Status',
  // Belongs to the day rather than to either group, so it sits outside both.
  'Sales_Day_Accuracy',
  // Neither group.
  'Live_Outbound_MTD',
]

/*
 * Store inventory is off, asked for on 14 Sep 2026.
 *
 * Back on for one day on 13 Sep, off again the next. The data is the honest
 * reason to leave it off: measured 13 Sep, store closing stock rose on 58 of
 * the previous 60 days and did not fall once in September, ending 28.8% above
 * where the month started — a 13.3m August mean against 26.0m in September.
 * The inventory model stopped posting sales depletion on 1 September, so Store
 * SOH and Stock cover read roughly double throughout, and an "SOH status" of
 * Normal could sit on a shop that was actually low.
 *
 * Nothing is deleted. Set this to true, and WH_STORE_COLUMNS=1 on the server,
 * and the three columns come back exactly as they were — admin only. The real
 * fix is upstream: somebody has to get depletion posting again.
 *
 * Warehouse stock is unaffected. Its data is sound and it has its own switch.
 */
export const STORE_COLUMNS_ON = false

/*
 * The Stock group, kept apart from the store-replenishment block on purpose.
 *
 * Gated on the reader being an administrator, but NOT on STORE_COLUMNS_ON -
 * these come from the warehouse locations, whose data is sound, and they should
 * not disappear the next time the store figures have to be switched off.
 *
 * Store_SOH is NOT in this set even though it now sits in the same group: it
 * keeps its own STORE_SOH_ON switch, because it is the one column here that the
 * posting gap can affect. Sharing a heading is not sharing a gate.
 */
export const WH_STOCK_COLUMNS = new Set(['WH_Opening_SOH', 'WH_Closing_SOH', 'Open_PO_Qty'])

/*
 * Replenishment is off, asked for on 14 Sep 2026.
 *
 * These were the only two columns on the page that issued an instruction rather
 * than reporting a measurement, and they are not wanted. The server withholds
 * the fields as well, so this is what keeps an empty group heading off the
 * table. Set both switches back on and they return as they were.
 */
const REPL_COLUMNS_ON = false
const REPL_COLUMNS = new Set(['Required_Shipment', 'Shipment_Status'])

/** The two blocks that only maintainers see, kept in one place. */
/*
 * Store SOH is back, on its own switch, asked for on 15 Sep 2026.
 *
 * Only the stock level. Stock cover and SOH status divide it by a monthly
 * forecast, and the level itself is the figure with the posting problem, so a
 * number somebody can see and judge is worth showing where a ratio built on it
 * is not. Set STORE_COLUMNS_ON back to true for those two.
 */
export const STORE_SOH_ON = true
export const STORE_SOH_COLUMNS = new Set(['Store_SOH', 'Store_DTL'])

/*
 * What the Production page has no use for.
 *
 * Every one of these is measured by, or derived from, the central warehouse -
 * and on a page of prep steps and prepared articles it is either blank or
 * describes something the warehouse never handled. Status and Category go too:
 * both describe how an article is SUPPLIED, which is a question about the
 * bought half.
 */
const NO_WAREHOUSE_COLUMNS = new Set([
  /*
   * The warehouse Outbound column belongs here after all.
   *
   * It was taken out of this set on 29 Sep 2026 to put Outbound on the
   * Production pages, and that was the wrong column: it measures what the
   * CENTRAL WAREHOUSE issued, and a prepared article never leaves the
   * warehouse. It read blank on nearly every row. `Site_Outbound_Qty` is the
   * figure those pages want, and it is shown in its place.
   */
  'Consumed_Qty',
  'WH_Constant_Forecast_Qty',
  'WH_Accuracy',
  'WH_Ratio_Acc',
  'WH_New_Pct',
  'WH_Rounded',
  'Live_Outbound_MTD',
  'WH_Opening_SOH',
  'WH_Closing_SOH',
  'Open_PO_Qty',
  'Open_PO_Value',
  'Forecast_Variance',
  'Actual_Variance',
  'New_Variance',
  'Actual_Accuracy',
  'Category',
])

/**
 * Columns that judge the forecast method rather than report a quantity.
 *
 * Admin only from 1 Oct 2026. Kept as a set beside the other column groups so
 * there is one place to add to, rather than a condition per column.
 */
export const ADMIN_ONLY_COLUMNS = new Set(['WH_Ratio_Acc', 'WH_New_Pct', 'WH_Rounded'])

/** The derived store figures, still off. */
export const STOCK_COLUMNS = new Set([
  'Stock_Cover',
  'SOH_Status',
  'Required_Shipment',
  'Shipment_Status',
])

/*
 * Exported from 8 Oct 2026, for the Procurement view.
 *
 * That page shows a subset of these columns in a different layout, and it reads
 * THESE definitions rather than declaring its own - so a renderer, a width, a
 * tooltip or a format fixed here is fixed on both pages, and the two can never
 * disagree about what a column means. Nothing about this page changes: the
 * array, its order and every gate below are exactly as they were.
 */
export const ORDERED_COLUMNS = (() => {
  const rank = new Map(COLUMN_ORDER.map((key, i) => [key, i]))
  // Anything not named keeps its relative position at the end rather than
  // silently jumping to the front, so a column added below still appears.
  return [...COLUMNS].sort(
    (a, b) => (rank.get(a.key) ?? COLUMN_ORDER.length) - (rank.get(b.key) ?? COLUMN_ORDER.length)
  )
})()

/**
 * The accuracy bands, drawn rather than listed.
 *
 * They were a row of chips, which said which bands exist but not how many
 * articles sat in each: "0–20% 504" beside "20–40% 115" reads as two similar
 * things until you notice one number is four times the other. Bars put the
 * counts on a common scale, so the shape of the problem is the first thing
 * seen rather than something arithmetic has to be done to.
 *
 * Bars are measured against the largest band, not against the total. Against
 * the total the interesting bands — the small, bad ones — would be slivers,
 * and the point of the control is to find them.
 *
 * Colour carries severity, not identity: under 40% is a real problem, 40–60%
 * is worth a look, above that is fine, and "Not scored" is off the scale
 * entirely rather than at the bottom of it. Identity is carried by the label
 * and the count beside every bar, so nothing here depends on seeing colour.
 *
 * Written once and used twice, because there are two of these and they must
 * behave identically.
 */
function BandChart({ label, bands, counts, active, total, onPick, split = null }) {
  const peak = Math.max(1, ...bands.map((b) => counts.get(b.key) ?? 0))

  const tone = (b) => {
    if (b.tone) return b.tone
    if (b.lo === null) return 'none'
    if (b.hi <= 0.4) return 'poor'
    if (b.hi <= 0.6) return 'fair'
    return 'good'
  }

  return (
    <div className="bandchart" role="group" aria-label={`Filter by ${label}`}>
      <div className="bandchart__head">
        <span className="bandchart__label">{label}</span>
        <button
          type="button"
          className={`bandchart__all${active === null ? ' bandchart__all--on' : ''}`}
          onClick={() => onPick(active)}
          aria-pressed={active === null}
        >
          All <span className="bandchart__allcount">{fmtInt(total)}</span>
        </button>
      </div>

      <div className="bandchart__rows">
        {bands.map((b) => {
          const n = counts.get(b.key) ?? 0
          const on = active === b.key
          const share = total ? Math.round((n / total) * 100) : 0
          return (
            <button
              key={b.key}
              type="button"
              disabled={!n}
              aria-pressed={on}
              className={`bandrow${on ? ' bandrow--on' : ''}`}
              onClick={() => onPick(b.key)}
              title={
                n
                  ? `${fmtInt(n)} of ${fmtInt(total)} articles (${share}%) — click to ${
                      on ? 'clear' : 'show only these'
                    }`
                  : 'No articles in this band'
              }
            >
              <span className="bandrow__key">{b.label}</span>
              <span className="bandrow__track">
                <span
                  className={`bandrow__fill bandrow__fill--${tone(b)}`}
                  style={{ width: `${(n / peak) * 100}%` }}
                />
              </span>
              <span className="bandrow__count">{fmtInt(n)}</span>
              {split && b.lo !== null ? (
                // Over / under inside the band (3 Dec 2026): the score is closeness, so
                // the direction is counted beside it rather than in separate bands.
                <span
                  className="bandrow__split"
                  title={`${fmtInt(split.get(b.key)?.over ?? 0)} over-forecast (+ ↑), ${fmtInt(split.get(b.key)?.under ?? 0)} under-forecast (− ↓)`}
                  style={{ whiteSpace: 'nowrap', fontSize: '0.85em', marginLeft: 6 }}
                >
                  <span className="acc-over">↑{fmtInt(split.get(b.key)?.over ?? 0)}</span>{' '}
                  <span className="acc-under">↓{fmtInt(split.get(b.key)?.under ?? 0)}</span>
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )
}

/** Mirrors the report’s COMPONENT LEVEL page. */
/*
 * Whether this row’s requirement came from a recipe at all.
 *
 * Declared above the component, not merely at column zero inside it. Sitting
 * unindented among the other helpers made it look like module scope while it
 * was still lexically inside the function — so `priced`, which runs earlier in
 * the same body, read it before its declaration and the page died on mount.
 *
 * The recipe group is what the server stamps, and two places deciding "is this
 * a recipe row?" by different means is how a card and a column start
 * disagreeing.
 */
/*
 * What each column means, for the person reading the number rather than the
 * one who wrote it.
 *
 * Deliberately in the words somebody would use out loud: "how many we expected
 * to sell" rather than "the recipe explosion of forecast sales". The exact
 * expressions live in the Calculations panel for anybody who needs them; this
 * is here so a reader can settle a question without leaving the table.
 */
const HELP = {
  variance: [
    {
      term: 'Forecast variance',
      text: 'How far apart the two FORECASTS are. Positive means the recipe explosion asks for more than the warehouse’s own history does.',
      formula: 'Forecast qty − WH forecast',
    },
    {
      term: 'Actual variance',
      text: 'How far apart the two MEASUREMENTS are: sales exploded through the recipes, against what the warehouse really issued.',
      formula: 'Actual qty − Outbound',
    },
    {
      term: 'Actual ACC%',
      text: 'How closely those two measurements agree. It judges the recipes and the outbound data against each other — not the forecast.',
      formula: '1 − |Actual qty − Outbound| / MAX(Actual qty, Outbound)',
    },
  ],
  whstock: [
    {
      term: 'WH opening',
      text: 'What the warehouse was holding the day before the selected date range began.',
      formula: 'Closing stock qty in the inventory model, warehouse locations only, on the day before the range starts.',
      example:
        'Range 1-13 Sep, so the reading is 31 Aug. Kids Fries Sleeves read 7,500 that day.',
    },
    {
      term: 'WH closing',
      text: 'The same reading on the last day of the range.',
      formula: 'Closing stock qty, warehouse locations only, on the last day of the range.',
      example:
        'Kids Fries Sleeves read 5,000 on 13 Sep - down 2,500, which is exactly what Outbound says went out.',
    },
    {
      term: 'Pending PO',
      text: 'Units ordered from suppliers and not yet received.',
      formula:
        "[CC Open PO Qty], grouped on 'CC Item Location'[Article No.], warehouse locations only, with 'CC Date'[Movement Date] filtered to the end of the selected range.",
      example:
        'The Inventory Control model’s own [CC Open PO Qty] measure, which nets deliveries off through the PO lifecycle - so this column and that dashboard agree by construction. Switched to it on 17 Sep 2026 from a hand-rolled join that agreed with it on 399 of 411 articles. It DOES move with the date range: POs raised on or before the end of the selected range count, clamped to the last day the inventory feed holds.',
    },
    {
      term: 'Store SOH',
      text: "What the shops of the brands on screen are holding, added together. The shops’ stock, not the warehouse’s.",
      formula:
        'Closing stock qty in the inventory model, shop locations only, on the LAST day of the selected range.',
      example:
        'Never used in any warehouse figure in this group - the warehouse cannot issue stock that is already sitting in a shop. A dash means the model has no reading, which is not the same as none in stock. It can read negative where consumption was posted against stock the system had already run out of.',
    },
    {
      term: 'Safety stock, lead time, delivery frequency',
      text: 'Moved out of this table on 16 Sep 2026 - they are planning settings rather than a record of what happened.',
      example:
        'All four are in the Replenishment Planning table below, where they are acted on: SS days and SS qty, Lead time and Delivery freq.',
    },
  ],
  fcst: [
    {
      term: 'Forecast qty',
      text: 'What the recipes say we need, if we sell what we expect to sell.',
      formula:
        'For every dish that uses this article:  forecast sales of the dish × amount the recipe uses.  Add those up.',
      example: '1,000 burgers forecast × 1 bun each = 1,000 buns.',
    },
    {
      term: 'Actual qty',
      text: 'The same sum, using the dishes we actually sold.',
      formula:
        'For every dish that uses this article:  actual sales of the dish × the same recipe amount.  Add those up.',
      example: '1,100 burgers sold × 1 bun each = 1,100 buns.',
    },
    {
      term: 'ACC%',
      text: 'How close the two are. Because both use the same recipe, this really scores the sales forecast rather than the recipe.',
      formula: '1 − ( difference between Actual and Forecast ÷ Actual )',
      example:
        'Forecast 1,000, actual 1,100 → 1 − (100 ÷ 1,100) = 90.9%. Blank when nothing sold, because there is nothing to divide by.',
    },
  ],
  /*
   * The same band on the production pages, where the columns are named for the
   * method rather than for the quantity - and where a fourth one joins them.
   *
   * Deliberately a separate list from `fcst` above rather than a rewrite of it:
   * Stock Article still shows "Forecast qty" and "Actual qty" and is under a
   * standing instruction not to change, so one text cannot serve both.
   */
  fcstProduction: [
    {
      term: 'PM Forecast',
      text: 'What the recipes say this site needs to make, if we sell what we expect to sell. "PM" is the product mix.',
      formula:
        'For every dish that uses this article:  forecast sales of the dish × the amount the recipe uses.  Add those up.',
      example:
        '1,000 burgers forecast × 1 bun each = 1,000 buns. Blank means no recipe reaches this article — either nothing on the menu uses it, or the products that do are not in the sales forecast. Click the article name to see which.',
    },
    {
      term: 'PM Actual',
      text: 'The same sum, using the dishes that actually sold.',
      formula:
        'For every dish that uses this article:  actual sales of the dish × the same recipe amount.  Add those up.',
      example: '1,100 burgers sold × 1 bun each = 1,100 buns.',
    },
    {
      term: 'ACC%',
      text: 'How close those two are. Because both use the same recipe, this really scores the SALES forecast rather than the recipe itself.',
      formula: '1 − ( difference between PM Actual and PM Forecast ÷ PM Actual )',
      example:
        'Forecast 1,000, actual 1,100 → 1 − (100 ÷ 1,100) = 90.9%. Blank when nothing sold, because there is nothing to divide by.',
    },
    {
      term: 'Outbound/PM Forecast',
      text: 'How close the recipe forecast came to what the sites actually issued. It judges the PRODUCT MIX method against real movement, which is why it sits in this band rather than the next one.',
      formula: '1 − ( difference between PM Forecast and Outbound ÷ the larger of the two )',
      example:
        'Read the slash as "versus". Bounded 0–100%, so higher is better, and it is directly comparable with Acc% under Outbound forecast — where that one is higher, the site method was closer for that article. 0.0% means one side was zero — the recipes forecast nothing against a real Outbound, or asked for something nothing moved. Those rows are shown but kept out of the total, because there is no comparison in them to average.',
    },
  ],
  /*
   * The production pages’ measured half. Written to be read straight after
   * `fcst` above, because the whole point of the two bands is the comparison.
   */
  siteout: [
    {
      term: 'Outbound',
      text: 'What the production sites actually issued to this brand’s shops over the selected dates. Measured, not forecast.',
      formula:
        'Every issue of this article from the Central Kitchen, the Central Production Unit, Swish Bakery or the Yelo Factory, where the destination is this brand.  Add them up.',
      example:
        'Blank means no site has a record of it, which is different from zero. Shown once per article, so it is not counted again on the article’s other recipe lines.',
    },
    {
      term: 'Forecast',
      text: 'A second forecast that never looks at a recipe. It asks what the kitchens have had to issue per dinar of sales, and applies that to the sales forecast.',
      formula:
        'For each of the last six whole months:  what the sites issued ÷ what the brand sold.  Weight the recent months more heavily, then × the forecast sales for these dates.',
      example:
        'Backtested on prepared articles over four months: 85.3% accurate per article against the recipe method’s 64.8%, and it removed a standing 24% under-forecast. It learns BEHAVIOUR, not requirement — if the kitchens habitually issue more than a recipe implies, this asks for that too.',
    },
    {
      term: 'Acc%',
      text: 'How close that forecast came to what was issued. The same formula as ACC% under Product mix, so the two bands can be compared directly.',
      formula: '1 − ( difference between Forecast and Outbound ÷ the larger of the two )',
      example:
        'Bounded 0–100%, so higher is better. Dividing by the larger side means issuing double and issuing half score alike — read Outbound against Forecast for the direction.',
    },
  ],
  /*
   * The third band - 29 Nov 2026. The last link in the chain, and the only
   * measurement on the page that can see waste.
   */
  shopuse: [
    {
      term: 'Consumption',
      text: 'What this brand’s shops actually used of this article, from MC’s stock counts — the only quantity on this page that includes waste, over-portioning and shrinkage. At every recipe level, like Forecast qty: what the shops counted of the article itself, plus its share of the prepared (PA) articles they used, carried down through MC’s own production recipe for each PA.',
      formula: 'Counted: opening stock + transfers in and out + purchases + usage − closing stock. Plus, for each PA the shops used: PA consumption × this article per unit of the PA.',
      example:
        'Known per calendar MONTH, never per day: a part-month window is answered with the whole months it touches and the month in progress stays blank until the count closes — "not counted yet", never zero. Split or filtered by branch, it is that branch’s own count. Catering is included.',
    },
    {
      term: 'Forecast / Cons acc%',
      text: 'Forecast qty against what the shops actually used, as a ratio: 100% is perfect, 90% is 10% under, 110% is 10% over.',
      formula: 'Forecast qty ÷ Consumption, per article. The total is the simple average of the articles’ figures — each article counts once, whatever its volume — so over- and under-forecasts offset in it. The band chart above the table and Adjusted acc% still score closeness: 1 − |Forecast qty − Consumption| ÷ Consumption.',
      example: 'Blank where nothing has been counted, and on a day split. The negative-consumption filter above the table can set aside months a count error made negative.',
    },
    {
      term: 'Adjusted acc%',
      text: 'How close the forecast came to consumption, with the shops’ own variance given back: the part of the miss that MC’s theoretical misses too is not the forecast’s fault.',
      formula: '(1 − |Forecast qty − Consumption| ÷ Consumption) + (100% − MC Acc%), capped at 100%. Closeness, not the Forecast / Cons acc% ratio, so an over-forecast is never counted as better than perfect.',
      example: 'Blank where either score is blank.',
    },
  ],
  /*
   * MC’s own theoretical - 2 Dec 2026, on request: a band of its own beside
   * Shop consumption.
   */
  mctheo: [
    {
      term: 'MC Theoretical',
      text: 'What MC itself says the shops should have used: each sale posted through the recipe MC held for it at the time (Potential COS). Read from MC together with Consumption, per brand and calendar month, catering included as it is in Consumption.',
      formula: 'Sum over the month of MC’s posted theoretical (INP_SALES) for the article at this brand’s outlets.',
      example:
        'If shops sold 1,000 burgers and MC’s recipe puts one bun in each, MC Theoretical is 1,000 buns. If the count says 1,080 were used, the 80 is waste, breakage or over-portioning.',
    },
    {
      term: 'MC Acc%',
      // Shown as MC Theoretical ÷ Consumption since 2 Dec 2026 - see the formula.
      text: 'MC’s own theoretical against what the shops actually used, as a ratio: 100% means the shops used exactly what MC’s recipes say; below 100% they used more than the recipes (waste, over-portioning), above 100% less.',
      formula: 'MC Theoretical ÷ Consumption, per article; the total is the simple average of the articles’ figures, over the articles MC has a theoretical for (over and under offset in it). Until 2 Dec 2026 it was 1 − |MC Theoretical − Consumption| ÷ Consumption, which Adjusted acc% still uses. MC Theoretical is at every recipe level, like Consumption: what MC posted at the shops plus each PA’s theoretical carried down through MC’s production recipe.',
      example: 'MC Theoretical 1,000 buns against 1,080 used reads 92.6%: the shops used 8% more than the recipes say. Blank where MC holds no theoretical or nothing has been counted, and on a day split.',
    },
  ],
  wh: [
    {
      term: 'WH forecast',
      text: 'What the warehouse would be expected to ship, based on how much it has shipped per unit sold.',
      formula: `Step 1 — for each of the last 6 whole months: units the warehouse shipped ÷ that brand’s sales that month. That is a rate.
Step 2 — average those 6 rates.
Step 3 — multiply by the forecast sales for the dates on screen.`,
      example:
        'Shipped 2,000 in a month the brand sold 100,000 → a rate of 0.02. If we forecast 150,000 sales, the warehouse forecast is 3,000.',
    },
    {
      term: 'Outbound',
      text: 'What actually left the Central Warehouse for the shops.',
      formula:
        'Add up the quantity on every transfer where the source is the Central Warehouse, the destination is anywhere except the warehouse itself, and the status is Booked, Delivered or Declined. Dated on the requested delivery date.',
      example:
        'A dash means the warehouse has never shipped this article to this brand. A zero means it normally does and did not this time.',
    },
    {
      term: 'WH ACC%',
      text: 'How close the warehouse forecast was to what actually shipped.',
      formula: '1 − ( difference between WH forecast and Outbound ÷ whichever of the two is larger )',
      example:
        'Forecast 8, shipped 10 → 1 − (2 ÷ 10) = 80%. Always between 0% and 100%: equal is 100%, one side twice the other is 50%, nothing shipped against a real forecast is 0%.',
    },
    {
      term: 'Why it can look wrong',
      text: 'The warehouse ships in full cases on an ordering cycle, so a short date range catches one delivery or none.',
      example: 'Judge this over a full month; under about three weeks it is mostly noise.',
    },
  ],
  stock: [
    {
      term: 'Store SOH',
      text: 'What the shops of the brands on screen are holding, added together, in the article’s own base unit.',
      formula: 'Closing stock in the inventory model, on the day before this window opens.',
      example:
        'The day before, not the last day: closing stock cannot explain a shipment that was decided before it existed. A dash means the model has no reading at all, which is not the same as none in stock.',
    },
    {
      term: 'Stock cover',
      text: 'How long that stock would last at the rate this article is forecast to be needed.',
      formula: 'Store SOH ÷ the warehouse forecast put on a monthly footing.',
      example:
        '100 in the shops against 100 a month = 1.00m. Blank when there is no forecast to divide by, because the honest answer there is not infinity.',
    },
    {
      term: 'SOH status',
      text: 'The same figure in words, with the lines drawn where the data actually changes behaviour.',
      formula:
        'Nothing held → No store stock.  Under 0.25 months → Low stock.  0.25 to 2 → Normal.  2 months or more → Store already stocked.',
      example:
        'Backtested over 6,815 article-months: above two months of cover, what ships falls from about three quarters of the forecast to about half. Below two months, cover tells you almost nothing — which is why there is one band there and not three.',
    },
  ],
  repl: [
    {
      term: 'Required',
      text: 'What would have to be sent to bring the shops up to the cover target — a suggestion to order from, not a forecast.',
      formula: 'MAX(0, 1.25 months of forecast demand − Store SOH)',
      example:
        'A monthly figure whatever window is on screen, because a stock target does not shrink because you are looking at a week. It sits beside WH forecast rather than replacing it: the forecast says what the shops will get through, this says what to send given what they already have.',
    },
    {
      term: 'Shipment',
      text: 'What to do about it.',
      formula:
        'Warehouse empty at any point this window → Supply constraint.  Nothing needed → No shipment needed.  Needed and cover under 0.25 months → Low stock, urgent.  Otherwise → Shipment required.',
      example:
        'Supply constraint wins over the rest on purpose: a shop that needs stock from a warehouse that has none is a purchase order, not a shipment somebody has forgotten to raise.',
    },
    {
      term: 'Why this is not the forecast',
      text: 'Because it was tested as one and it was worse.',
      example:
        'Over five months, subtracting store stock from the forecast scored 42.1% against 53.5% for leaving it alone, and drove one forecast in five to zero — 566 of which then shipped 2.15 million units. Store stock and shipments move together (r = +0.80), not against each other: bigger shops hold more and receive more.',
    },
  ],
}

/*
 * `Recipe Kind` wins where the server set it.
 *
 * The recipe-group test is a DEFAULT: it asks whether the row was stamped
 * "No recipe - from outbound" when appended, which every FM article is,
 * because no forecast brand’s explosion can produce one. The server looks
 * those up in the recipe master and sets `Recipe Kind` where a recipe really
 * does name the article - see `withFmArticles`. One test, in two places, so
 * the badge and the slicer cannot disagree.
 */
const fromRecipe = (r) =>
  r['Recipe Kind']
    ? r['Recipe Kind'] === 'Recipe'
    : !String(r['Recipe Group'] ?? '').startsWith('No recipe')

/**
 * Actual ACC% — forecast against what the production sites actually issued.
 *
 *   1 - |Forecast - Outbound| / MAX(Forecast, Outbound)
 *
 * Asked for on 29 Sep 2026, replacing the plain ratio `Outbound / Forecast`
 * this column carried for one day. The ratio answered "which way did it go" and
 * was unbounded above - the page was showing 387.7% beside 107.6% - so a column
 * headed ACC% could not be read as a score, sorted meaningfully, or averaged.
 * Dividing by the LARGER of the two bounds it 0-100% by construction: the gap
 * can never exceed the denominator. It is the same expression WH ACC% uses, so
 * the two are now directly comparable, and it is `MAX` that makes over- and
 * under-issuing count as the same size of miss.
 *
 * Defined in ONE place because it is computed twice - once per row, and again on
 * a folded row’s own totals - and two copies would eventually disagree.
 *
 * Every blank is a refusal to state something the data cannot support:
 *
 *   outbound null   no site has a record of this article. Unmeasured, NOT 0%
 *                   accurate - a zero would read as a forecast that missed
 *                   completely rather than one nothing can be said about.
 *   forecast null   nothing to score.
 *   MAX(f, o) == 0  both sides zero. Arithmetically 0/0, and editorially a row
 *                   nothing was forecast for and nothing was issued from was
 *                   never tested; scoring it 100% would flatter the page.
 *
 * The two asymmetric cases need no special handling and are deliberately NOT
 * blank: forecast 0 against real outbound scores 0% (issued, never forecast),
 * and a real forecast against outbound 0 scores 0% (forecast, nothing issued).
 * Neither can divide by zero, because MAX is positive in both.
 *
 * `bounded` is false only on Stock Article, where this column has no business
 * appearing at all - it is a leak: the page filters out `Site_Outbound_Qty` and
 * not this, so it shows a ratio whose numerator is hidden. That page is under a
 * standing instruction not to change, so its behaviour is pinned here rather
 * than quietly corrected. Removing the column there is the real fix.
 */
/**
 * A volume-weighted mean of per-article site scores, for a column footer.
 *
 * Built from the quantities rather than from the scores in the column, because
 * those are blank by design on a view that splits an article - see
 * `stampSiteAcc`. Scoring the quantities keeps the total right in every view.
 *
 * Two rules, and they differ per side:
 *
 *   forecast  SUMMED across the article’s rows. The recipe forecast really is
 *             split across recipe lines; the site forecast sits on one row and
 *             the others contribute nothing, so the same sum is correct for both.
 *   outbound  taken ONCE per article, because the same per-article figure is
 *             stamped on every one of those rows. This is what stops the
 *             double-counting across recipe lines.
 *
 * Then a mean weighted by what moved - not a ratio of the two column totals,
 * which would let one article’s over-issue cancel another’s under-issue and
 * report a figure no article achieved.
 *
 * Articles scoring exactly 0% are left out, on request - see the loop for why
 * a 0 under this formula means "no comparison" rather than "a total miss".
 *
 * `key` is which forecast to judge, so Actual ACC% and Site fc ACC% share this
 * and cannot be computed two different ways.
 */
const siteAccTotal = (list, key) => {
  const seen = new Map()
  for (const r of list) {
    const article = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
    if (!article) continue
    const o = r.Site_Outbound_Qty
    // Articles with no site record are skipped on both sides together:
    // counting a forecast that can never be measured would depress the total
    // with rows the column itself declines to score.
    if (o === null || o === undefined) continue
    const held = seen.get(article)
    if (held) {
      held.f += Number(r[key]) || 0
      continue
    }
    seen.set(article, { f: Number(r[key]) || 0, o: Math.max(0, Number(o) || 0) })
  }
  let sum = 0
  let weight = 0
  for (const { f, o } of seen.values()) {
    const score = siteAcc(f, o, true)
    if (score === null) continue
    /*
     * A ZERO IS NOT A SCORE HERE - 28 Nov 2026, on request.
     *
     * Under `1 - |f - o| / MAX(f, o)` a score of exactly 0 can arise in ONE
     * way: one side is zero while the other is not. Any two quantities that
     * are both above zero score above zero, however far apart they are -
     * forecast 1 against an outbound of 1,000 still scores 0.1%.
     *
     * So a 0% is not a graded miss, it is an article with nothing on one side
     * to compare: the recipes asked for nothing while the sites issued, or the
     * recipes asked and nothing moved. Those are real findings and the COLUMN
     * still shows them - a reader scanning for 0.0% finds them exactly as
     * before. They are left out of the TOTAL because a weighted mean of scores
     * cannot say anything useful about a row that has no comparison in it, and
     * because such a row carries its full outbound as weight while
     * contributing nothing, which drags the figure by volume rather than by
     * performance.
     *
     * This leaves the floor below unnecessary - the formula divides by the
     * larger side, so it never returns a negative - but the test is written
     * as `> 0` rather than `!== 0` so a future change of formula cannot
     * silently start counting negatives.
     */
    if (!(score > 0)) continue
    sum += score * o
    weight += o
  }
  // No volume at all is not a zero-accuracy answer, it is no answer.
  return weight > 0 ? sum / weight : null
}

/**
 * The Consumption/PM Forecast column’s footer - 29 Nov 2026.
 *
 * Deliberately NOT `weightedScore(list, 'Cons_Acc', ...)`. The row scores are
 * blank on every row of an article but its anchor, so a mean over the column
 * would be a mean over one row in every group - and would vanish entirely the
 * moment a reader folded the table. Scoring the quantities instead keeps the
 * total right in every view, which is the same argument `siteAccTotal` makes
 * and the same shape it uses.
 *
 * Two rules, differing per side:
 *
 *   forecast     SUMMED across the article’s rows. The requirement really is
 *                split across recipe lines.
 *   consumption  SUMMED as well, and that is correct rather than sloppy: the
 *                server anchors it on ONE row per article per brand, so the
 *                only thing a sum adds up is an article used by two brands -
 *                whose forecast is pooled on the other side of the same
 *                comparison.
 *
 * Articles with no consumption on record are skipped on BOTH sides together.
 * Counting a forecast that can never be measured would drag the total down
 * with rows the column itself declines to score - and in a window Oracle has
 * not counted yet that is every row, which would report a catastrophic
 * accuracy for an absence of evidence.
 */
// `basis`: 'pa' scores PM Forecast (PA); 'mix' (2 Dec 2026) the Product mix
// forecast; 'mc' (2 Dec 2026) MC’s own theoretical.
const consAccTotal = (list, basis = 'pa') => {
  const seen = new Map()
  for (const r of list) {
    const article = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
    if (!article) continue
    const held = seen.get(article) ?? { f: 0, c: null, pa: null, mt: null, gone: false }
    held.f += Number(r.Component_Forecast_Qty) || 0
    // The negative-consumption filter (2 Dec 2026): Product mix basis only.
    if (basis === 'mix') {
      held.f -= Number(r.Mix_Fx) || 0
      if (r.Neg_Excluded === 'full') held.gone = true
    }
    if (r.PM_Forecast_PA !== null && r.PM_Forecast_PA !== undefined) {
      held.pa = (held.pa ?? 0) + (Number(r.PM_Forecast_PA) || 0)
    }
    if (r.MC_Theoretical !== null && r.MC_Theoretical !== undefined) {
      held.mt = (held.mt ?? 0) + (Number(r.MC_Theoretical) || 0)
    }
    if (r.Shop_Consumption !== null && r.Shop_Consumption !== undefined) {
      held.c = (held.c ?? 0) + (Number(r.Shop_Consumption) || 0) - (basis === 'mix' ? Number(r.Mix_Cx) || 0 : 0)
    }
    seen.set(article, held)
  }
  let sum = 0
  let weight = 0
  for (const { f, c, pa, mt, gone } of seen.values()) {
    if (c === null || gone) continue
    /*
     * The stop-at-PA basis ONLY - the same rule the column now uses, so the
     * footer and the rows cannot disagree. An article with no PA basis is
     * skipped rather than scored on the full explosion; see the column.
     */
    const fc = basis === 'mix' ? f : basis === 'mc' ? mt : pa
    if (fc === null) continue
    if (basis === 'mc' && !(fc > 0)) continue
    const score = siteAcc(fc, c, true)
    if (score === null) continue
    /*
     * A zero is not a score, the same rule the two columns beside this one
     * follow - see `siteAccTotal` for the full argument. In short: under
     * `1 - |f - c| / MAX(f, c)` a score of exactly 0 can arise only when one
     * side is zero, so it is an article with nothing to compare rather than a
     * graded miss. The COLUMN still shows it.
     */
    if (!(score > 0)) continue
    // Weighted by what was USED, not by what was forecast: the measured side
    // is the one that says how much this article matters.
    sum += score * c
    weight += c
  }
  return weight > 0 ? sum / weight : null
}
/**
 * Stock Article’s Consumption Acc% footer: the same rule as `consAccTotal`,
 * scored on the full Product mix Forecast qty instead of the PA basis.
 */
// `basis`: 'l1' scores PM Forecast (store); 'mix' (2 Dec 2026) Product mix
// Forecast qty, which the page stamps per article as `SA_Mix_Forecast`.
/**
 * Forecast / Cons acc%'s total since 2 Dec 2026: Σ Forecast ÷ Σ Consumption over
 * the anchored rows - the basis the rows use, after the negative-consumption
 * filter - once some consumption has been counted for the window.
 */

/**
 * THE WEIGHTED TOTAL - 3 Dec 2026, on request (replaces `averageOfShown` on
 * ACC%, Forecast / Cons acc% and MC Acc%): 1 − Σ|F − R| ÷ Σ R over the records
 * the column scores, one per article (per brand, branch and day where the
 * table is split) - the volume-weighted mean of the row scores, recomputed
 * from the quantities rather than averaged from percentages. A low-volume
 * article moves it by its own volume. Its direction is Σ F against Σ R.
 * -> { value, direction, count } | null
 */
const weightedOfShown = (list, key, fKey, rKey) => {
  const seen = new Set()
  const pairs = []
  for (const r of list) {
    const v = r[key]
    if (v === null || v === undefined || !Number.isFinite(Number(v))) continue
    const k = [String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim(), r.CHAINID ?? '', r.LocationID ?? '', r.Date ?? ''].join('|')
    if (seen.has(k)) continue
    seen.add(k)
    pairs.push({ f: r[fKey], r: r[rKey] })
  }
  return weightedCloseness(pairs)
}
/** A weighted total cell: the % and its direction. */
/**
 * THE SIMPLE AVERAGE - 3 Dec 2026, on request, for ACC% and Forecast / Cons
 * acc% only (MC Acc% and the rest stay weighted): the plain mean of the scores
 * the column shows, one per article (per brand, branch and day where split),
 * each floored at 0% as the earlier simple average did, so one article at
 * −1,700% cannot sink the total on its own. The arrow is still Σ F against Σ R.
 * -> { value, direction, count, method: 'simple' } | null
 */
const simpleOfShown = (list, key, fKey, rKey) => {
  const seen = new Set()
  let sum = 0
  let n = 0
  let F = 0
  let R = 0
  for (const r of list) {
    const v = r[key]
    if (v === null || v === undefined || !Number.isFinite(Number(v))) continue
    const k = [String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim(), r.CHAINID ?? '', r.LocationID ?? '', r.Date ?? ''].join('|')
    if (seen.has(k)) continue
    seen.add(k)
    sum += Math.max(0, Number(v))
    n++
    F += Number(r[fKey]) || 0
    R += Number(r[rKey]) || 0
  }
  return n ? { value: sum / n, direction: direction(F, R), count: n, method: 'simple' } : null
}

// A function declaration, not a const: the column list near the top of this
// file reads it while the module loads, before a const here would exist.
function renderAccTotal(t) {
  if (!t) return '–'
  const v = typeof t === 'number' ? t : t.value
  if (v === null || v === undefined) return '–'
  return fmtPct(v, 1)
}

/**
 * The production pages’ Outbound/Forecast and site Acc% totals with their
 * direction (3 Dec 2026): the value is `siteAccTotal`'s, unchanged (weighted by
 * what moved, 0% rows left out); the arrow is Σ forecast against Σ outbound
 * over the same articles.
 */
const siteAccTotalDir = (list, key) => {
  const value = siteAccTotal(list, key)
  if (value === null || value === undefined) return null
  const seen = new Map()
  for (const r of list) {
    const article = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
    const o = r.Site_Outbound_Qty
    if (!article || o === null || o === undefined) continue
    const held = seen.get(article)
    if (held) held.f += Number(r[key]) || 0
    else seen.set(article, { f: Number(r[key]) || 0, o: Math.max(0, Number(o) || 0) })
  }
  let F = 0
  let O = 0
  let n = 0
  for (const { f, o } of seen.values()) {
    if (!(siteAcc(f, o, true) > 0)) continue
    F += f
    O += o
    n++
  }
  return { value, direction: n ? direction(F, O) : null, count: n }
}

/** The warehouse forecast a row’s WH ACC% was scored on. */
const whForecastOf = (r) => r?.WH_Forecast_Unrounded ?? r?.WH_Constant_Forecast_Qty ?? null
/**
 * A volume-weighted score total (weighted by outbound, one per article, as
 * before) with the direction of the summed sides beside it - 3 Dec 2026. For
 * scores a per-row rule can override (the stock rule), so the total stays a
 * weighted mean of the row scores rather than a recomputation.
 */
const weightedWithDir = (list, key, fOf, rOf) => {
  const w = weightedScore(list, key, 'Consumed_Qty')
  if (!w || w.value === null || w.value === undefined) return null
  const seen = new Set()
  let F = 0
  let R = 0
  for (const r of list) {
    if (r[key] === null || r[key] === undefined || r.WH_Acc_Covered) continue
    const a = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
    if (!a || seen.has(a)) continue
    seen.add(a)
    F += Number(fOf(r)) || 0
    R += Number(rOf(r)) || 0
  }
  return { value: w.value, direction: seen.size ? direction(F, R) : null, count: w.count ?? seen.size }
}

/** MC Acc%'s total since 2 Dec 2026: Σ MC Theoretical ÷ Σ Consumption where MC has a theoretical (> 0). */
const mcRatioTotal = (list) => {
  const counted = list.some((r) => r.Shop_Consumption !== null && r.Shop_Consumption !== undefined)
  if (!counted) return null
  let M = 0
  let C = 0
  for (const r of list) {
    if (!(Number(r.MC_Theoretical) > 0)) continue
    M += Number(r.MC_Theoretical)
    C += Number(r.Shop_Consumption) || 0
  }
  return C > 0 ? M / C : null
}
const saRatioTotal = (list) => {
  const counted = list.some((r) => r.Shop_Consumption !== null && r.Shop_Consumption !== undefined)
  if (!counted) return null
  let F = 0
  let C = 0
  for (const r of list) {
    if (r.Mix_F_Basis === null || r.Mix_F_Basis === undefined) continue
    F += Number(r.Mix_F_Basis) || 0
    C += Number(r.Mix_C_Basis) || 0
  }
  return C > 0 ? F / C : null
}
const saConsAccTotal = (list, basis = 'l1') => {
  // 'mix' scores `Mix_F_Basis` against `Mix_C_Basis`: Product mix Forecast
  // qty and Consumption, after the negative-consumption filter (2 Dec 2026) -
  // the same two figures as before when the filter includes every article.
  const field = basis === 'mix' ? 'Mix_F_Basis' : basis === 'mc' ? 'MC_Theoretical' : 'PM_Forecast_L1'
  // Every basis against the complete consumption: PM Forecast (store) runs
  // through every recipe level since 2 Dec 2026, as Product mix does. Mix: see above.
  const actual = basis === 'mix' ? 'Mix_C_Basis' : 'Shop_Consumption'
  /*
   * 1 - SUM|F - A| / SUM A over the RAW Level-1 articles on screen (1 Dec
   * 2026, on request: total quantities and absolute variance, not an average
   * of percentages). F and A sit on the same anchor row per article, so each
   * article counts once. A forecast with no consumption row counts as A = 0 -
   * but only once some consumption has been counted for the window, or a month
   * MC has not counted yet would score every article as a total miss.
   */
  const counted = list.some((r) => r.Shop_Consumption !== null && r.Shop_Consumption !== undefined)
  if (!counted) return null
  let A = 0
  let gap = 0
  for (const r of list) {
    if (r[field] === null || r[field] === undefined) continue
    // MC theoretical scores only where MC has one - see `SA_MC_Cons_Acc`.
    if (basis === 'mc' && !(Number(r[field]) > 0)) continue
    const f = Number(r[field]) || 0
    const a = Number(r[actual]) || 0
    A += a
    gap += Math.abs(f - a)
  }
  return A > 0 ? 1 - gap / A : null
}
/**
 * The negative-consumption filter’s helpers - 2 Dec 2026.
 *
 * `Neg_Excl` is stamped by the server on every row of an article that had
 * negative consumption in at least one branch of a brand in a month of the
 * window: { months, caught: [{ brand, month, code, name, qty }] }. Two rows of
 * the same article (two brands, or a fold) are merged without repeating a
 * branch.
 */
/** Why an article is set aside, as a tooltip. */
function negWhy(info, kind) {
  if (!info?.caught?.length) return ''
  const head =
    kind === 'partial'
      ? 'Partly excluded: negative consumption in a branch for some brand-months only, so just those are set aside.'
      : 'Excluded: negative consumption in at least one branch, so the whole article is set aside for that brand and month (every branch, forecast and consumption).'
  const lines = info.caught
    .slice(0, 12)
    .map((c) => `${c.brand} ${String(c.month).slice(0, 7)} - ${c.name} (${c.code}): ${fmtQty(c.qty)}`)
  if (info.caught.length > 12) lines.push(`... and ${info.caught.length - 12} more`)
  return [head, ...lines].join('\n')
}
/** The cell a fully excluded article shows in place of its score. */
function negBadge(r) {
  if (r?.Neg_Excluded !== 'full') return null
  return (
    <span className="muted" title={negWhy(r.Neg_Info, 'full')}>
      Excluded
    </span>
  )
}
function mergeNegExcl(a, b) {
  if (!a) return b ?? null
  if (!b || a === b) return a
  const seen = new Set(a.caught.map((c) => `${c.brand}|${c.month}|${c.code}`))
  const caught = [...a.caught]
  for (const c of b.caught) {
    const k = `${c.brand}|${c.month}|${c.code}`
    if (!seen.has(k)) {
      seen.add(k)
      caught.push(c)
    }
  }
  return { months: Math.max(a.months ?? 0, b.months ?? 0), caught }
}
/**
 * The share of a row’s forecast the rule sets aside. The server measures it on
 * the unrounded forecast; the production pages score the rounded one, so the
 * same SHARE is taken off that.
 */
function negForecastShare(r) {
  const x = Number(r.Neg_Excl_Fc) || 0
  if (!(x > 0)) return 0
  const base = Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0
  return base > 0 ? Math.min(1, x / base) : 1
}
const siteAcc = (forecast, outbound, bounded = true) => {
  if (forecast === null || forecast === undefined) return null
  if (outbound === null || outbound === undefined) return null
  const f = Number(forecast)
  const o = Number(outbound)
  if (!Number.isFinite(f) || !Number.isFinite(o)) return null
  if (!bounded) return f > 0 ? o / f : null
  const bigger = Math.max(f, o)
  return bigger > 0 ? 1 - Math.abs(f - o) / bigger : null
}

export function ComponentLevel({
  filters,
  options,
  ready,
  refreshNonce,
  onLoaded,
  onDrill,
  isAdmin,
  fullDetail,
  /*
   * Who may see the Stock group and the Replenishment Planning table.
   *
   * Administrators, Warehouse and Supply Chain - decided by the server and
   * sent with the session, so this never matches on a department name. It
   * replaced `isAdmin` on these gates on 16 Sep 2026: the two departments
   * that place the orders are already granted this page, and gating the
   * figures they order from on `admin` meant they could open it and not see
   * them. `isAdmin` still guards everything that is genuinely administrative.
   */
  stockDetail,
  /*
   * Drop everything the central warehouse measures.
   *
   * Set by the Production page, where the articles are made in-house rather
   * than shipped: outbound, the accuracy built on it, the warehouse stock
   * readings and the variance columns that compare the two forecasts are all
   * blank or misleading there. Stock Article leaves it off and keeps them.
   */
  noWarehouse = false,
  // Production and Swish Bakery only: both list the same unplaceable prep steps.
  prepShared = false,
}) {
  /*
   * Which extra dimensions the reader has switched on.
   *
   * Read from the same store the table writes to, and sent with the request:
   * splitting by branch or by day is a different query, not a different way of
   * displaying the same rows.
   */
  const [hiddenCols, setHiddenCols] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('df-cols-component-detail-v2') || 'null')
      return Array.isArray(saved) ? saved : ['Date', 'LocationID']
    } catch {
      return ['Date', 'LocationID']
    }
  })

  /*
   * NEGATIVE-CONSUMPTION FILTER - 2 Dec 2026, on request. 'include' (the
   * default) shows every figure as it is; 'exclude' sets aside, for the
   * Product mix score only, every brand + article + month with negative
   * consumption in at least one branch - its forecast and consumption in every
   * branch of that brand. Display only: the request, the rows and every other
   * column are the same either way, so switching back restores the original
   * figures exactly.
   */
  const [negMode, setNegMode] = useState('include')
  const excludeNeg = negMode === 'exclude'
  const negOnly = negMode === 'only'

  const grain = useMemo(
    () =>
      [
        !hiddenCols.includes('Date') && 'date',
        !hiddenCols.includes('LocationID') && 'location',
        !hiddenCols.includes('CHAINID') && 'brand',
      ].filter(Boolean),
    [hiddenCols]
  )

  // Stock Article asks for its RAW Level-1 PM forecast (1 Dec 2026); the
  // production pages do not, so they pay nothing for it.
  // `rawL1` already implies nonRecipe on the server; production pages send
  // `nonRecipe` explicitly so the NR Brand Forecast and Final Forecast columns
  // are stamped there too (13 Dec 2026).
  const request = useMemo(
    () => ({ ...filters, grain, ...(noWarehouse ? { nonRecipe: true } : { rawL1: true }) }),
    [filters, grain, noWarehouse]
  )

  const { data, error, loading, reload } = useData(api.componentLevel, request, {
    enabled: ready,
    nonce: refreshNonce,
    onLoaded,
  })

  // Already at the requested grain: asking for Branch or Date changes the
  // query, so there is nothing left to fold together here.
  const rows = data?.rows ?? []
  /*
   * Stock Article: while any brand’s PM Forecast (L1 RAW) is still being built
   * on the server, ask again every 30 seconds until it is in (1 Dec 2026) -
   * a cold build takes up to two minutes a brand, and the table is not held
   * for it.
   */
  const l1Pending = !noWarehouse && rows.some((r) => r.PM_Forecast_L1_Pending)
  const reloadRef = useRef(reload)
  reloadRef.current = reload
  useEffect(() => {
    if (!l1Pending || loading) return undefined
    const t = setTimeout(() => reloadRef.current(), 30_000)
    return () => clearTimeout(t)
  }, [l1Pending, loading, data])

  const busy = loading || !ready

  /**
   * Roll each article back up, and score it.
   *
   * Consumption arrives on one row per article and the requirement is split
   * across every recipe group that uses it, so neither can be read against the
   * other line by line. Adding the requirement back up per article puts both on
   * the same footing, and that is what accuracy is computed from.
   */
  /*
   * The day’s sales, forecast against actual, keyed by date.
   *
   * Comes down with the rows from the same request, so it is always the same
   * window and the same brands as the table it sits beside.
   */
  const sales = data?.sales ?? null

  const dayAccuracy = useMemo(() => {
    const score = (t) => {
      if (!t) return null
      const actual = Number(t.actual) || 0
      const forecast = Number(t.forecast) || 0
      // The report’s own shape: 1 − |variation|, divided by what actually sold.
      // No sales means no answer — a forecast against nothing is not a hit.
      if (actual <= 0) return null
      return 1 - Math.abs(actual - forecast) / actual
    }

    const byDate = new Map()
    for (const [d, t] of Object.entries(sales?.byDate ?? {})) byDate.set(d, score(t))
    const whole = score(sales?.total)
    const get = (r) => {
      const d = r.Date ? String(r.Date).slice(0, 10) : null
      return d && byDate.has(d) ? byDate.get(d) : whole
    }
    // The day’s two totals, for the direction and the weighted total (3 Dec 2026).
    get.figures = (r) => {
      const d = r.Date ? String(r.Date).slice(0, 10) : null
      const t = d && byDate.has(d) ? sales?.byDate?.[d] : sales?.total
      if (!t || !(Number(t.actual) > 0)) return { f: null, a: null }
      return { f: Number(t.forecast) || 0, a: Number(t.actual) }
    }
    return get
  }, [sales])

  const priced = useMemo(() => {
    /*
     * Keyed on the article number, or on the name when there isn’t one.
     *
     * All 941 PREP steps have a blank `Item No.` — a kitchen step is not
     * something the ERP stocks — and they were being skipped here entirely.
     * That cost them their roll-up, so `implied` stayed null and ACC% read as a
     * dash on every prep row, even where Forecast qty and Actual qty were both
     * sitting right there on the line.
     *
     * The name is a good enough key for them: two prep steps with the same name
     * are the same step, and the warehouse columns stay blank either way
     * because there is still no article for the warehouse to have shipped.
     */
    const keyOf = (r) => String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()

    const perArticle = new Map()
    for (const r of rows) {
      const a = keyOf(r)
      if (!a) continue
      const held = perArticle.get(a) ?? { forecast: null, consumed: 0, wh: null, measured: false }
      /*
       * Null until something contributes, not zero.
       *
       * Articles with no recipe carry no demand figure at all now — there is
       * nothing to explode, and the warehouse constant beside them already says
       * what they need. Starting this at zero turned "no forecast exists" into
       * "the forecast was zero", which scored every one of them at 0% accuracy
       * against real outbound and buried the articles that genuinely were
       * forecast badly.
       */
      if (r.Component_Forecast_Qty !== null && r.Component_Forecast_Qty !== undefined) {
        /*
         * The UNROUNDED figure, where one exists.
         *
         * Product-mix quantities are rounded up to whole packs from 27 Sep
         * 2026, and this total is what Sales ACC% divides. Scored against a
         * figure deliberately lifted to a pack boundary it would grade the
         * packaging rather than the forecast - the same reason WH ACC% reads
         * `WH_Forecast_Unrounded`.
         */
        held.forecast =
          (held.forecast ?? 0) +
          (Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0)
      }
      if (r.Component_Actual_Qty !== null && r.Component_Actual_Qty !== undefined) {
        held.implied = (held.implied ?? 0) + (Number(r.Component_Actual_Qty) || 0)
      }
      if (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) {
        held.consumed += Number(r.Consumed_Qty) || 0
        held.measured = true
      }
      /*
       * Added, not taken.
       *
       * It sits on one row per article per brand — never repeated within a
       * brand — so there is nothing to double. But when the same article is
       * used by different recipe groups in different brands the merge keeps
       * those as separate rows, each carrying its own share, and taking one of
       * them threw the rest away.
       *
       * The table folds those rows together and sums this column, so the figure
       * on screen was the total while the figure behind the accuracy was
       * whichever share happened to be read last. CPUSH Sunflower Oil showed
       * 4,070 outbound against 3,887 forecast and scored 2.2%, because the
       * score was being computed against about 89.
       */
      if (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined) {
        /*
         * The engine’s figure, not the package figure.
         *
         * WH ACC% compares the forecast with what the warehouse issued. Once
         * the displayed forecast is rounded up to a whole pack, scoring against
         * it grades the packaging rather than the forecast — so the accuracy
         * side reads `WH_Forecast_Unrounded` wherever rounding happened.
         */
        held.wh =
          (held.wh ?? 0) +
          (Number(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty) || 0)
      }
      perArticle.set(a, held)
    }

    return rows.map((r) => {
      const a = keyOf(r)
      const held = a ? perArticle.get(a) : null
      const forecast = held
        ? held.forecast
        : r.Component_Forecast_Qty === null || r.Component_Forecast_Qty === undefined
          ? null
          : Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0
      /*
       * Divided by the larger of the two, not by the forecast.
       *
       * With the forecast on the bottom the same discrepancy scored two very
       * different ways depending on its direction: an article forecast at 31,268
       * that the warehouse issued 169,500 of came out at −442%, clamped to zero,
       * while the same 5.4x gap the other way scored 18%. 204 of 1,135
       * components were being clamped to zero that way, so the card was largely
       * reporting how often it had run off the end of its own scale.
       *
       * Against the larger figure the answer is symmetric and already between
       * zero and one, so nothing has to be clamped: equal quantities score 100%,
       * one side twice the other scores 50%, and nothing issued scores 0%.
       */
      /*
       * Divided by what actually left the warehouse, matching the card.
       *
       * It used to divide by the larger of the two, which is symmetric and
       * never negative — but the card beside it divided by outbound, so the
       * column footer and the card disagreed by more than their aggregation
       * explained. Asked for on 6 Sep 2026: one formula, outbound underneath,
       * floored at zero.
       *
       * The floor is doing real work here. Over-forecast by more than twice
       * what moved and the raw answer goes negative; nothing issued at all and
       * it is negative infinity. Both mean "the forecast was wrong and the
       * warehouse shipped less", and 0% is where that bottoms out.
       *
       * Blank stays blank: no outbound figure at all, or nothing forecast and
       * nothing moved, cannot be scored and is not a zero.
       */
      /*
       *   Accuracy = 1 − |Forecast − Actual| / MAX(Forecast, Actual)
       *
       * Symmetric, and bounded between 0 and 1 by construction: dividing by the
       * larger of the two means the gap can never exceed the denominator, so
       * nothing needs flooring and nothing runs off the scale. Equal quantities
       * score 100%, one side twice the other scores 50%, and a real forecast
       * against nothing issued scores 0%.
       *
       * It replaces dividing by outbound, which read the same discrepancy two
       * quite different ways depending on its direction and sent articles with
       * a tiny denominator to minus a million.
       *
       * Blank only where there is genuinely nothing to compare: no outbound
       * figure at all, or nothing forecast and nothing moved.
       */
      const score = (target) => {
        if (!held || !held.measured || target === null) return null
        const outbound = held.consumed
        const bigger = Math.max(outbound, target)
        return bigger > 0 ? 1 - Math.abs(target - outbound) / bigger : null
      }

      /*
       * How good the sales forecast was, read through this article.
       *
       * Both sides come out of the same recipe at the same quantities, so the
       * recipe cancels: the only thing that differs is which sales figure was
       * multiplied by it. Forecast qty uses the sales we predicted, Implied by
       * sales uses the sales that happened. The gap between them is the sales
       * forecast’s error, expressed in this article’s own unit.
       *
       * That makes it the one accuracy on the row that is not about the
       * warehouse at all — and the only one a better sales forecast would move.
       */
      const implied = held?.implied ?? null
      /*
       * Divided by the actual, matching the report’s own measure.
       *
       *   Variation % MTD = DIVIDE(ActualSales - MonthRunrate, ActualSales)
       *
       * and accuracy is one minus the size of that variation. It was previously
       * divided by the larger of the two, which is symmetric and never leaves
       * the 0..1 range — but it is not the number the brand dashboards report,
       * and two places computing "sales accuracy" differently is worse than one
       * place computing it with a rough edge.
       *
       * The rough edge is inherited: with actual on the bottom, a forecast more
       * than twice the actual scores below zero, and an actual of zero has no
       * answer at all. The first is clamped to zero, the second left blank —
       * DIVIDE’s fallback would call it 0% variation, i.e. a perfect forecast
       * against sales that never happened, which is the one reading that is
       * certainly wrong.
       */
      // ACC% shown as Forecast ÷ Actual (2 Dec 2026); the closeness score kept
      // apart for the band chart and the accuracy cards.
      const salesClose =
        implied !== null && implied > 0 && forecast !== null
          ? 1 - Math.abs(implied - forecast) / implied
          : null
      // ACC% is the closeness score again (3 Dec 2026), with its direction.
      const salesAccuracy = salesClose

      /*
       * Does this row hold the article’s warehouse figures, or point at another?
       */
      const carriesWarehouse =
        (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) ||
        (r.WH_Constant_Forecast_Qty !== null && r.WH_Constant_Forecast_Qty !== undefined)

      /*
       * Outbound over forecast, on the figures this row shows.
       *
       * A real field rather than something the column computes: DataTable reads
       * `row[key]`, so a column that exists only in a render function sorts
       * wrongly and exports blank.
       */
      const newPct = (() => {
        const f = Number(r.WH_Constant_Forecast_Qty)
        const c = Number(r.Consumed_Qty)
        return Number.isFinite(f) && Number.isFinite(c) && f > 0 ? c / f : null
      })()

      return {
        ...r,
        WH_New_Pct: newPct,
        // A real value, so the CSV has something to write and the table has
        // something to sort and search on.
        // Brand-level since 16 Dec 2026: a recipe brand with no demand this
        // window says so instead of reading as Recipe or Non-recipe.
        // 'Mixed' when Brand is hidden and the brands differ (one row per article).
        Source:
          r['Recipe Kind'] === 'Recipe — No Demand' || r['Recipe Kind'] === 'Mixed'
            ? r['Recipe Kind']
            : fromRecipe(r) ? 'Recipe' : 'Non-recipe',
        Sales_Day_Accuracy: dayAccuracy(r),
        ...(() => {
          const { f, a } = dayAccuracy.figures(r)
          return { Sales_Day_F: f, Sales_Day_A: a, Sales_Day_Dir: direction(f, a) }
        })(),
        Site_Acc: siteAcc(r.Component_Forecast_Qty, r.Site_Outbound_Qty, noWarehouse),
        Article_Forecast_Qty: forecast,
        Sales_Accuracy: salesAccuracy,
        Sales_Closeness: salesClose,
        Sales_Acc_Dir: salesClose === null ? null : direction(forecast, implied),
        // The two quantities the weighted total is recomputed from.
        Sales_Acc_F: salesClose === null ? null : forecast,
        Sales_Acc_A: salesClose === null ? null : implied,
        Accuracy: score(forecast),
        /*
         * The same measurement against the other forecast, so the two methods
         * can be judged on the same evidence rather than on each other.
         *
         * Only on the row that carries the warehouse figures. Those sit on one
         * row per article and every other row of the same article is blank —
         * they mean "counted on another line" rather than zero. The score,
         * though, is worked out per article, so it used to be stamped on all of
         * them: a row reading "– – 83.3%", an accuracy apparently derived from
         * two blanks. Folding the rows recomputes the score from the summed
         * columns, so the grouped view is unaffected.
         */
        /*
         * The stock rule is applied on top of the ordinary score: where the
         * shops already hold twice what was forecast, not shipping was right
         * and the forecast is not marked down for it. See `whAccuracy.js` for
         * what this does to the figure and the argument against it.
         */
        /*
         * New Variance = (Actual qty + Store SOH) − Outbound. Asked for on
         * 1 Oct 2026.
         *
         * Worked out PER ARTICLE and stamped on the one row that carries the
         * warehouse figures, because its three inputs do not share a row.
         * Actual qty is per recipe line - an article used by eleven products
         * has eleven of them - while Store SOH and Outbound are anchored once
         * per article. Computed row by row it would have read one recipe line’s
         * actual against the whole article’s outbound, which is the mistake
         * that made Actual ACC% print 387.7% in September.
         *
         * `held.implied` is that per-article sum of Actual qty and
         * `held.consumed` the per-article outbound, which are the same figures
         * the Actual qty and Outbound columns total to.
         *
         * Blank rather than zero where the article has no outbound record at
         * all: "nothing shipped here" and "this came out at nought" are
         * different answers, and only the second is a variance.
         */
        New_Variance:
          carriesWarehouse && held?.measured
            ? (held.implied ?? 0) + (Number(r.Store_SOH) || 0) - held.consumed
            : null,
        WH_Accuracy: carriesWarehouse
          ? whAccuracy(score(held?.wh ?? null), held?.wh ?? null, r.Store_SOH, r.Stock_Covered)
          : null,
        // So the column can say WHY a row reads 100%.
        // The server’s answer where it sent one - see `ruleFired`. An account
        // that may not see the quantity still gets the dot that explains the
        // 100%, which is the whole point of sending the boolean.
        WH_Acc_Covered:
          carriesWarehouse &&
          (typeof r.Stock_Covered === 'boolean'
            ? r.Stock_Covered
            : coveredByStock(held?.wh ?? null, r.Store_SOH)),
        /*
         * The directional score, beside the symmetric one: what shipped as a
         * share of what was forecast, with the same stock rule applied first.
         */
        WH_Ratio_Acc: carriesWarehouse
          ? whRatioAccuracy(held?.consumed ?? null, held?.wh ?? null, r.Store_SOH, r.Stock_Covered)
          : null,
        /*
         * Both sides present, or nothing at all.
         *
         * `held.forecast` and `held.wh` stay null until something contributes
         * rather than starting at zero, so a missing side stays missing instead
         * of reading as a variance that happens to equal the other side.
         */
        Forecast_Variance:
          carriesWarehouse &&
          held?.forecast !== null &&
          held?.forecast !== undefined &&
          held?.wh !== null &&
          held?.wh !== undefined
            ? held.forecast - held.wh
            : null,
        // `measured` is the outbound equivalent of that: set only once a real
        // outbound figure has landed, which is what separates "shipped
        // nothing" from "there is no record of it".
        Actual_Variance:
          carriesWarehouse &&
          held?.implied !== null &&
          held?.implied !== undefined &&
          held?.measured
            ? held.implied - held.consumed
            : null,
        /*
         * The same pair, as a score. Null exactly where the variance is null -
         * one measurement alone cannot be compared with anything.
         */
        Actual_Accuracy:
          carriesWarehouse &&
          held?.implied !== null &&
          held?.implied !== undefined &&
          held?.measured
            ? (() => {
                const bigger = Math.max(held.implied, held.consumed)
                return bigger > 0 ? 1 - Math.abs(held.implied - held.consumed) / bigger : null
              })()
            : null,
      }
    })
  }, [rows, dayAccuracy])

  /**
   * One row per combination the reader can actually see.
   *
   * The rows arrive split by recipe group, by production type, by article
   * number — every dimension the query grouped on. Switch a dimension off in
   * Build view and its rows do not merge; they sit there looking identical.
   * "Chili Flakes" appeared nine times in one search, each line a different
   * article number or recipe group, none of them the figure anybody wanted:
   * the requirement for chili flakes is their sum.
   *
   * So the rows are folded together on exactly the columns that are on screen.
   * Turn Recipe group back on and they split again, because then the split is
   * something you can see and act on.
   *
   * Accuracy is not summed — it is a ratio, and adding ratios is meaningless.
   * A group covering one article keeps that article’s score, which is already
   * measured across every recipe group it appears in. A group that has merged
   * several articles is re-scored on its own totals, which is the only figure
   * that matches what the row now shows.
   */
  const DIMENSIONS = ['Date', 'LocationID', 'CHAINID', 'Source', 'Recipe Group', 'Item', 'Node Type', 'Category', 'BU', 'Item No.', 'WH_Rounded', 'Pack_Size', 'Pack_Unit']

  const visibleDims = useMemo(
    () =>
      DIMENSIONS.filter(
        (k) =>
          !hiddenCols.includes(k) &&
          /*
           * Stock Article does not split by recipe group - 1 Dec 2026, on
           * request. Consumption and the warehouse figures are per article,
           * so the rows fold to one per article whatever a saved view says.
           */
          !(k === 'Recipe Group' && !noWarehouse)
      ),
    [hiddenCols, noWarehouse]
  )

  /**
   * Actual ACC%, scored per ARTICLE and shown on every row of that article.
   *
   * Site outbound is an article-level fact - the server can only ever read it
   * per article, never per recipe line - and it is already repeated on each of
   * the article’s rows. The score beside it has to be built the same way, or the
   * two columns describe different things on the same line.
   *
   * WHY IT IS NOT SCORED FROM THE ROW'S OWN FORECAST
   *
   * A row is one article within one recipe group, so its forecast is a SHARE of
   * the requirement while the outbound beside it is the whole article’s. An
   * article with lines of 100, 50 and 30 against 300 issued would score three
   * different, all-wrong numbers. Summing the article’s forecast first is what
   * makes the comparison legitimate.
   *
   * This replaced a first attempt on 29 Sep 2026 that blanked the column
   * whenever the view split an article apart. That was built on a misreading:
   * `hiddenByDefault` on the Recipe group column controls only whether the TABLE
   * SHOWS it, while the fold groups on `hiddenCols`, which starts as just
   * ['Date', 'LocationID']. So recipe rows are NOT folded by default, the gate
   * fired on every row, and the whole column read blank.
   *
   * THE KEY
   *
   * Brand joins the article in the key when the table is split by brand, because
   * outbound is read per brand in the server’s fan-out - two brands’ rows for one
   * article carry two different figures and must not be pooled.
   *
   * Date is different: outbound is a single figure for the whole selected range
   * and cannot be apportioned across days, so a date-split view has nothing
   * honest to compare and the column blanks. Branch needs no rule - outbound
   * arrives null there and `siteAcc` blanks it anyway.
   *
   * Stock Article is passed through untouched: it shows this column only by
   * accident and is under a standing instruction not to change.
   */
  const stampSiteAcc = useCallback(
    (rows) => {
      /*
       * SHARED SINCE 2 DEC 2026: Stock Article’s consumption block now scores
       * the production pages too (Production, Swish Bakery and the other site
       * pages), on request - one Forecast / Cons acc%, Adjusted acc% and MC
       * Acc% for every page, on the complete (every level) consumption.
       */
      const storeBlock = (rows) => {
        /*
         * CONSUMPTION ON STOCK ARTICLE - 1 Dec 2026, on request.
         *
         * This column ONLY. The page’s standing instruction not to change is
         * lifted for `Shop_Consumption` and for nothing else: `Site_Acc` keeps
         * the pinned behaviour described above, and `PM_Forecast_PA` and
         * `Cons_Acc` stay filtered out below, so the score and its basis are
         * untouched here.
         *
         * The quantity already arrives - the server stamps `Sys_Consumption`
         * on every component-level row for both halves of the page set - so
         * this derives the column rather than fetching anything new.
         *
         * THE SAME TWO BLANKING RULES THE PRODUCTION PAGES USE, because they
         * are properties of the figure and not of the page. Oracle knows
         * consumption per article per brand per calendar MONTH and no finer:
         * split by day and there is nothing to apportion, split by branch and
         * one brand’s whole usage would land on whichever branch happens to
         * hold the anchor row and read as that branch’s own.
         */
        // The columns this branch places, all blank together.
        const blankSA = {
          Shop_Consumption: null,
          PM_Forecast_L1: null,
          PM_Forecast_L1_Adj: null,
          SA_Cons_Acc: null,
          PM_Theoretical: null,
          SA_Mix_Forecast: null,
          SA_Mix_Cons_Acc: null,
          SA_Mix_Close: null,
          SA_Mix_Dir: null,
          SA_MC_Dir: null,
          Mix_F_Basis: null,
          Mix_C_Basis: null,
          Neg_Excluded: null,
          Neg_Info: null,
          MC_Theoretical: null,
          SA_MC_Cons_Acc: null,
          SA_MC_Close: null,
          SA_Mix_Adj: null,
          Shop_Consumption_Direct: null,
          Shop_Consumption_Derived: null,
          MC_Theoretical_Derived: null,
          Final_Forecast_Qty: null,
          Final_Forecast_Source: null,
          Final_Forecast_Brands: null,
          Final_Forecast_Acc: null,
          Final_Forecast_Adj_Acc: null,
          Final_Forecast_Dir: null,
        }
        if (visibleDims.includes('Date')) return rows.map((r) => ({ ...r, ...blankSA }))
        /*
         * BY BRANCH - 2 Dec 2026, on request. The server now sends PM Forecast
         * (store) and MC’s consumption and theoretical per article per branch,
         * so a Location split is scored like the brand view with the branch in
         * the key. PM Theoretical is a brand figure and stays blank; the
         * negative-consumption filter works on brand-months, so it is not
         * applied to branch rows.
         */
        const byLoc = visibleDims.includes('LocationID')
        /*
         * Anchored on ONE row per article, exactly as the server anchors it,
         * so the column’s `total: 'sum'` counts each article once. Brand joins
         * the key only when the table is split by brand - two brands’ rows for
         * one article carry two different figures and must not be pooled.
         */
        const byBrand = visibleDims.includes('CHAINID')
        const keyOf = (r) => {
          const a = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
          if (!a) return ''
          return `${a}${byBrand ? `|${String(r.CHAINID ?? '')}` : ''}${byLoc ? `@${String(r.LocationID ?? '')}` : ''}`
        }
        const used = new Map()
        // The complete breakdown (2 Dec 2026): what MC books at the store
        // (direct) and what is carried down from a PA through its MC recipe.
        const usedDirect = new Map()
        const usedDerived = new Map()
        const mcDerived = new Map()
        // PM Forecast (L1 RAW), stamped once per article per brand by the
        // server; summed per key so a fold across brands adds them.
        const forecast = new Map()
        const adjusted = new Map() // the usage-adjusted figure, kept apart
        // 2 Dec 2026: PM theoretical (server-anchored) and the Product mix
        // forecast (on every row, summed per article) for their own scores.
        const theo = new Map()
        const mix = new Map()
        const mixRounded = new Map() // rounded Component_Forecast_Qty, for Final_Forecast_Qty
        const mcTheo = new Map() // MC’s own theoretical, anchored with consumption
        // Final Forecast is decided on the SERVER, per brand and month
        // (16 Dec 2026) and anchored once per article x brand (x branch);
        // here it is only summed per key, with its sources and entries.
        const finalQ = new Map()
        const finalSrcs = new Map()
        const finalEntries = new Map()
        // The negative-consumption rule’s set-asides and why (2 Dec 2026).
        const mixEx = new Map()
        const consEx = new Map()
        const negInfo = new Map()
        const obMap = new Map()
        for (const r of rows) {
          const key = keyOf(r)
          if (!key) continue
          if (!byLoc) {
            if (r.Neg_Excl) negInfo.set(key, mergeNegExcl(negInfo.get(key), r.Neg_Excl))
            if (r.Neg_Excl_Cons !== null && r.Neg_Excl_Cons !== undefined)
              consEx.set(key, (consEx.get(key) ?? 0) + Number(r.Neg_Excl_Cons))
            if (r.Neg_Excl_Fc !== null && r.Neg_Excl_Fc !== undefined)
              mixEx.set(key, (mixEx.get(key) ?? 0) + (Number(r.Neg_Excl_Fc) || 0))
          }
          const obVal = r.Site_Outbound_Qty ?? r.Consumed_Qty
          if (obVal != null && !obMap.has(key))
            obMap.set(key, Number(obVal) || 0)
          if (r.Sys_Potential_COS !== null && r.Sys_Potential_COS !== undefined)
            mcTheo.set(key, (mcTheo.get(key) ?? 0) + Number(r.Sys_Potential_COS))
          if (r.Sys_Potential_Derived !== null && r.Sys_Potential_Derived !== undefined)
            mcDerived.set(key, (mcDerived.get(key) ?? 0) + Number(r.Sys_Potential_Derived))
          if (!byLoc && r.PM_Theoretical !== null && r.PM_Theoretical !== undefined)
            theo.set(key, (theo.get(key) ?? 0) + Number(r.PM_Theoretical))
          if (r.Component_Forecast_Qty !== null && r.Component_Forecast_Qty !== undefined) {
            mix.set(key, (mix.get(key) ?? 0) + (Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0))
            mixRounded.set(key, (mixRounded.get(key) ?? 0) + (Number(r.Component_Forecast_Qty) || 0))
          }
          if (r.PM_Forecast_L1 !== null && r.PM_Forecast_L1 !== undefined)
            forecast.set(key, (forecast.get(key) ?? 0) + Number(r.PM_Forecast_L1))
          if (r.PM_Forecast_L1_Adj !== null && r.PM_Forecast_L1_Adj !== undefined)
            adjusted.set(key, (adjusted.get(key) ?? 0) + Number(r.PM_Forecast_L1_Adj))
          if (r.Final_Forecast_Qty != null)
            finalQ.set(key, (finalQ.get(key) ?? 0) + (Number(r.Final_Forecast_Qty) || 0))
          if (r.Final_Forecast_Brands?.length) {
            finalEntries.set(key, [...(finalEntries.get(key) ?? []), ...r.Final_Forecast_Brands])
            const s = finalSrcs.get(key) ?? new Set()
            for (const e of r.Final_Forecast_Brands) if (e.source && e.qty != null) s.add(e.source)
            finalSrcs.set(key, s)
          }
          if (r.Sys_Consumption === null || r.Sys_Consumption === undefined) continue
          used.set(key, (used.get(key) ?? 0) + Number(r.Sys_Consumption))
          usedDirect.set(key, (usedDirect.get(key) ?? 0) + Number(r.Sys_Consumption_Direct ?? r.Sys_Consumption))
          if (r.Sys_Consumption_Derived !== null && r.Sys_Consumption_Derived !== undefined)
            usedDerived.set(key, (usedDerived.get(key) ?? 0) + Number(r.Sys_Consumption_Derived))
        }
        // Client-side fallback: when the server had no MC negative-consumption
        // flags (MC down), detect negative articles from Sys_Consumption directly.
        // An article is flagged if ANY row has negative consumption (per-brand).
        if (!negInfo.size) {
          for (const r of rows) {
            const key = keyOf(r)
            if (!key) continue
            const c = r.Sys_Consumption
            if (c !== null && c !== undefined && c < 0)
              negInfo.set(key, { consumption: used.get(key) ?? c, caught: [{ brand: String(r.CHAINID ?? '').trim(), month: '?', code: '(row)', name: '(row)', qty: c }] })
          }
        }
        const placed = new Set()
        return rows.map((r) => {
          const key = keyOf(r)
          const total = key ? used.get(key) : undefined
          const f = key ? forecast.get(key) : undefined
          /*
           * Forecast, consumption and score on ONE row per article (reported 1
           * Dec 2026: a score on a row without its consumption reads as
           * nonsense). Score: 1 - |F - A| / A, the footer’s formula for one
           * article; blank outside RAW Level 1 or with nothing consumed.
           */
          const t = key ? theo.get(key) : undefined
          const m = key ? mix.get(key) : undefined
          const mt = key ? mcTheo.get(key) : undefined
          // A key with nothing but a Final Forecast (a future month: no
          // consumption, no MC yet) keeps it - 16 Dec 2026.
          if ((total === undefined && f === undefined && t === undefined && m === undefined && mt === undefined && !finalQ.has(key) && !finalEntries.has(key)) || placed.has(key))
            return { ...r, ...blankSA, Neg_Info: negInfo.get(key) ?? null }
          placed.add(key)
          /*
           * PM Forecast (store) runs through every recipe level since 2 Dec 2026
           * (it stopped at PA), so it is scored against the COMPLETE consumption,
           * as Product mix is. `direct` still rides on the row.
           */
          const direct = key ? usedDirect.get(key) : undefined
          const score = !(mt > 0) ? null : f === undefined || total === undefined || !(total > 0) ? null : 1 - Math.abs(f - total) / total
          /*
           * The negative-consumption filter (2 Dec 2026). Include: the figures
           * as they are. Exclude: the caught brand-months’ forecast and
           * consumption set aside - all of it for a one-month, one-brand view,
           * so the article leaves the score entirely. Display only.
           */
          const neg = negInfo.get(key) ?? null
          const excl = excludeNeg && neg
          const mBasis = m === undefined ? undefined : excl ? m - (mixEx.get(key) ?? 0) : m
          const cBasis = total === undefined ? undefined : excl ? total - (consEx.get(key) ?? 0) : total
          const gone = Boolean(excl) && Math.abs(mBasis ?? 0) < 1e-6 && Math.abs(cBasis ?? 0) < 1e-6
          // Where MC has no theoretical or the article has no recipe forecast,
          // fall back to WH forecast (warehouse outbound history) vs direct MC
          // consumption — both are physical measures (8 Dec 2026).
          const noMcTheo = !(mt > 0)
          const noMixFc = mBasis === undefined || mBasis === null
          const needsWhFallback = noMcTheo || noMixFc
          const whF = needsWhFallback ? Number(whForecastOf(r)) || undefined : undefined
          const mixFallback = needsWhFallback && whF !== undefined && total !== undefined && total > 0
          const mixScore = gone
            ? null
            : mixFallback
              ? 1 - Math.abs(whF - total) / total
              : needsWhFallback || cBasis === undefined || !(cBasis > 0) ? null : 1 - Math.abs(mBasis - cBasis) / cBasis
          const mixRatioV = gone
            ? null
            : mixFallback
              ? whF / total
              : needsWhFallback || cBasis === undefined || !(cBasis > 0) ? null : mBasis / cBasis
          const mcScore = noMcTheo || total === undefined || !(total > 0) ? null : 1 - Math.abs(mt - total) / total
          const mcRatioV = noMcTheo || total === undefined || !(total > 0) ? null : mt / total
          // Final Forecast: the SERVER's figure (16 Dec 2026) - decided per
          // brand and month there, summed here. No source is chosen in the
          // browser any more; the accuracy formulas below are unchanged.
          const finalQty = finalQ.has(key) ? finalQ.get(key) : null
          const srcs = finalSrcs.get(key)
          const finalSource = srcs?.size === 1 ? [...srcs][0] : srcs?.size ? 'Mixed' : null
          const useProductMix = finalSource === 'Product Mix'
          const ob = obMap.get(key)
          const finalRef = neg ? (ob != null && ob > 0 ? ob : null) : total
          const finalCovered = neg && finalSource === 'WH Forecast' && coveredByStock(finalQty, r.Store_SOH)
          const finalAcc = finalCovered ? 1
            : finalQty != null && finalRef != null && finalRef > 0
              ? 1 - Math.abs(finalQty - finalRef) / Math.max(finalQty, finalRef) : null
          return {
            ...r,
            Shop_Consumption: total ?? null,
            Shop_Consumption_Direct: direct ?? null,
            Shop_Consumption_Derived: usedDerived.get(key) ?? null,
            MC_Theoretical_Derived: mcDerived.get(key) ?? null,
            PM_Forecast_L1: f ?? null,
            PM_Forecast_L1_Adj: adjusted.get(key) ?? null,
            SA_Cons_Acc: score,
            PM_Theoretical: t ?? null,
            SA_Mix_Forecast: m ?? null,
            // Closeness with its direction again (3 Dec 2026; the ratio from 2 Dec).
            SA_Mix_Cons_Acc: mixScore,
            SA_Mix_Close: mixScore,
            SA_Mix_Dir: mixScore === null ? null : mixFallback ? direction(whF, total) : direction(mBasis, cBasis),
            // What the Product mix Cons. Acc% footer scores, after the filter.
            Mix_F_Basis: gone ? null : mixFallback ? whF : needsWhFallback ? null : mBasis ?? null,
            Mix_C_Basis: gone ? null : mixFallback ? total : needsWhFallback ? null : cBasis ?? null,
            Neg_Excluded: excl ? (gone ? 'full' : 'partial') : null,
            Neg_Info: neg,
            MC_Theoretical: mt ?? null,
            SA_MC_Cons_Acc: mcScore,
            SA_MC_Close: mcScore,
            SA_MC_Dir: mcScore === null ? null : direction(mt, total),
            // PRODUCT MIX ACC. ADJ. (2 Dec 2026): mix score + (100% - MC score).
            // Capped at 100% (2 Dec 2026, on request).
            SA_Mix_Adj: mixScore === null || mcScore === null ? null : Math.min(1, mixScore + (1 - mcScore)),
            NR_Brand_Forecast_Cons_Acc: r.NR_Brand_Forecast_Qty != null && total != null && total > 0
              ? 1 - Math.abs(r.NR_Brand_Forecast_Qty - total) / total : null,
            NR_Brand_Forecast_Cons_Dir: r.NR_Brand_Forecast_Qty != null && total != null && total > 0
              ? direction(r.NR_Brand_Forecast_Qty, total) : null,
            Final_Forecast_Qty: finalQty,
            Final_Forecast_Source: finalSource,
            Final_Forecast_Brands: finalEntries.get(key) ?? null,
            Final_Forecast_Acc: finalAcc,
            Final_Forecast_Dir: finalCovered ? null : finalAcc != null ? direction(finalQty, finalRef) : null,
            Final_Forecast_Adj_Acc: useProductMix && finalQty != null && mt > 0
              ? Math.max(0, 1 - Math.abs(finalQty - mt) / mt)
              : finalAcc != null ? Math.max(0, finalAcc) : null,
          }
        })
      }
      if (!noWarehouse) return storeBlock(rows)
      /*
       * Unchanged: a date-split view cannot score any of this.
       *
       * Oracle produces one figure per article per outlet per MONTH and nothing
       * in it says which day anything moved, so consumption joins the two
       * scores in blanking here for exactly the reason they already do.
       */
      if (visibleDims.includes('Date'))
        return storeBlock(rows.map((r) => ({
          ...r,
          Site_Acc: null,
          Site_Fc_Acc: null,
          Site_Acc_Dir: null,
          Site_Fc_Dir: null,
          Shop_Consumption: null,
          Cons_Acc: null,
          PM_Theoretical: null,
          Mix_Cons_Acc: null,
          MC_Theoretical: null,
          MC_Cons_Acc: null,
          Mix_Adj: null,
          NR_Brand_Forecast_Cons_Acc: null,
          NR_Brand_Forecast_Cons_Dir: null,
          Final_Forecast_Qty: null,
          Final_Forecast_Source: null,
          Final_Forecast_Acc: null,
          Final_Forecast_Adj_Acc: null,
          Final_Forecast_Dir: null,
        })))

      /*
       * A BRANCH split blanks consumption only - and this is the dangerous
       * case, which is why it is tested at all.
       *
       * Consumption arrives from the server anchored on one row per article
       * per brand. Split by branch and that whole brand’s usage lands on
       * whichever branch happens to hold the anchor row, reading as that
       * branch’s own. `withConsumption` refuses the same question for the same
       * reason: a plainly wrong number is worse than a missing one.
       *
       * The two columns above are untouched here, exactly as they were - they
       * fall through to the fold below and are recomputed, and this page is
       * not the place to change what they do.
       */
      const perBrandOnly = visibleDims.includes('LocationID')

      const byBrand = visibleDims.includes('CHAINID')
      const keyOf = (r) =>
        `${String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()}${
          byBrand ? `|${String(r.CHAINID ?? '')}` : ''
        }`

      /*
       * Forecast sums across the article’s rows; outbound is taken once, since
       * the same per-article figure sits on each of them.
       *
       * `sf` is the SITE forecast, summed the same way. It is stamped on one row
       * per article and null on the rest, so the sum is just that one figure -
       * but summing it costs nothing and means neither column depends on which
       * row the fold happened to keep.
       */
      const held = new Map()
      for (const r of rows) {
        const key = keyOf(r)
        if (!key) continue
        const o = r.Site_Outbound_Qty ?? r.Consumed_Qty
        const seen = held.get(key)
        // The negative-consumption set-asides (2 Dec 2026), on this page’s
        // forecast basis (the rounded figure) - see `negForecastShare`.
        const fxRow = (Number(r.Component_Forecast_Qty) || 0) * negForecastShare(r)
        const cxRow = Number(r.Neg_Excl_Cons) || 0
        if (seen) {
          seen.fx += fxRow
          seen.cx += cxRow
          if (r.Neg_Excl) seen.neg = mergeNegExcl(seen.neg, r.Neg_Excl)
          seen.f += Number(r.Component_Forecast_Qty) || 0
          if (r.Site_Forecast_Qty !== null && r.Site_Forecast_Qty !== undefined)
            seen.sf = (seen.sf ?? 0) + Number(r.Site_Forecast_Qty)
          if (seen.o === null && o !== null && o !== undefined) seen.o = Number(o)
          if (r.Sys_Consumption !== null && r.Sys_Consumption !== undefined)
            seen.c = (seen.c ?? 0) + Number(r.Sys_Consumption)
          if (r.PM_Forecast_PA !== null && r.PM_Forecast_PA !== undefined)
            seen.pa = (seen.pa ?? 0) + Number(r.PM_Forecast_PA)
          if (r.Sys_Potential_COS !== null && r.Sys_Potential_COS !== undefined)
            seen.mt = (seen.mt ?? 0) + Number(r.Sys_Potential_COS)
          if (r.WH_Constant_Forecast_Qty != null)
            seen.wh = (seen.wh ?? 0) + (Number(r.WH_Constant_Forecast_Qty) || 0)
          if (r.NR_Brand_Forecast_Qty != null)
            seen.nr = (seen.nr ?? 0) + (Number(r.NR_Brand_Forecast_Qty) || 0)
          continue
        }
        held.set(key, {
          fx: fxRow,
          cx: cxRow,
          neg: r.Neg_Excl ?? null,
          f: Number(r.Component_Forecast_Qty) || 0,
          sf:
            r.Site_Forecast_Qty === null || r.Site_Forecast_Qty === undefined
              ? null
              : Number(r.Site_Forecast_Qty),
          o: o === null || o === undefined ? null : Number(o),
          /*
           * Consumption, summed the same way `sf` is and for the same reason:
           * it is anchored on one row per article per brand, so within a key
           * the sum IS that one figure - and summing it means neither the
           * column nor its score depends on which row a fold happened to keep.
           *
           * Null, never 0, where no row carried one. The difference is the
           * whole point: zero would say the shops used none of it, and what is
           * true is that Oracle has not counted the month yet.
           */
          c:
            r.Sys_Consumption === null || r.Sys_Consumption === undefined
              ? null
              : Number(r.Sys_Consumption),
          /*
           * The stop-at-PA forecast, anchored on one row per article like the
           * site forecast above, so the sum within a key IS that one figure.
           */
          pa:
            r.PM_Forecast_PA === null || r.PM_Forecast_PA === undefined
              ? null
              : Number(r.PM_Forecast_PA),
          // MC’s own theoretical (2 Dec 2026), anchored with consumption.
          mt:
            r.Sys_Potential_COS === null || r.Sys_Potential_COS === undefined
              ? null
              : Number(r.Sys_Potential_COS),
          wh: r.WH_Constant_Forecast_Qty != null ? Number(r.WH_Constant_Forecast_Qty) || 0 : null,
          nr: r.NR_Brand_Forecast_Qty != null ? Number(r.NR_Brand_Forecast_Qty) || 0 : null,
        })
      }

      return storeBlock(rows.map((r) => {
        const pair = held.get(keyOf(r))
        /*
         * PER ARTICLE, then shown on every one of the article’s rows.
         *
         * The quantity stays on its anchor row - a measured figure repeated
         * down recipe lines is a trap for every total that meets it, which is
         * the rule `Consumed_Qty` and `Site_Forecast_Qty` already follow - but
         * the SCORE is a ratio and repeating it double-counts nothing. Showing
         * it on one row in five would leave a reader scanning the column for a
         * figure that is there, three rows up.
         */
        /*
         * SCORED ON THE STOP-AT-PA BASIS where there is one - 29 Nov 2026.
         *
         * `pair.f` is the full explosion, which double-counts a prepared
         * article’s food against a shop that only ever books the article
         * itself. Measured over October, all nine brands: 52.8% on `pair.f`
         * against 89.3% on `pair.pa`. Falls back to `pair.f` only where the
         * PA basis has nothing to say, so no row loses a score it had.
         */
        /*
         * THE STOP-AT-PA BASIS, AND ONLY THAT - 1 Dec 2026.
         *
         * This used to fall back to `pair.f`, the full recipe explosion, where
         * no PA figure existed. The two are not the same quantity: the
         * explosion charges a prepared article’s raw ingredients to a shop
         * that only ever books the finished article, so it double-counts.
         * Measured over October, all nine brands, the same rows score 52.8% on
         * `pair.f` against 89.3% on `pair.pa` - mixing them put two different
         * measurements in one column and one total.
         *
         * Measured cost of the fallback on the page’s own scope: 52 rows,
         * 60,121 units, 0.5 accuracy points. Small, but it was the wrong
         * number rather than a less precise one.
         *
         * A row with no PA basis is now left UNSCORED. The column says so with
         * a dash, which is true, instead of showing a figure built the other
         * way round.
         */
        const basis = pair?.pa ?? null
        const score =
          pair && pair.c !== null && basis !== null ? siteAcc(basis, pair.c, true) : null
        // The negative-consumption filter (2 Dec 2026), Product mix score only.
        const excl = Boolean(excludeNeg && pair?.neg)
        const fMix = pair ? (excl ? pair.f - pair.fx : pair.f) : null
        const cMix = pair && pair.c !== null ? (excl ? pair.c - pair.cx : pair.c) : null
        const gone = excl && Math.abs(fMix ?? 0) < 1e-6 && Math.abs(cMix ?? 0) < 1e-6
        return {
          ...r,
          Site_Acc: pair ? siteAcc(pair.f, pair.o, true) : null,
          Site_Fc_Acc: pair ? siteAcc(pair.sf, pair.o, true) : null,
          // Which side of outbound each forecast fell (3 Dec 2026).
          Site_Acc_Dir: pair ? direction(pair.f, pair.o) : null,
          Site_Fc_Dir: pair ? direction(pair.sf, pair.o) : null,
          Shop_Consumption: perBrandOnly
            ? null
            : r.Sys_Consumption === null || r.Sys_Consumption === undefined
              ? null
              : Number(r.Sys_Consumption),
          Cons_Acc: perBrandOnly ? null : score,
          // 2 Dec 2026: PM theoretical arrives anchored from the server; and
          // the Product mix forecast scored against consumption the same way.
          PM_Theoretical: perBrandOnly ? null : r.PM_Theoretical ?? null,
          Mix_Cons_Acc: perBrandOnly || !pair || pair.c === null || gone ? null : siteAcc(fMix, cMix, true),
          // What the footer subtracts per row / per anchor under the filter.
          Mix_Fx: excl ? (Number(r.Component_Forecast_Qty) || 0) * negForecastShare(r) : 0,
          Mix_Cx: excl ? Number(r.Neg_Excl_Cons) || 0 : 0,
          Neg_Excluded: perBrandOnly || !excl ? null : gone ? 'full' : 'partial',
          Neg_Info: pair?.neg ?? null,
          // MC theoretical on its anchor row (like consumption), its score on every row.
          MC_Theoretical: perBrandOnly
            ? null
            : r.Sys_Potential_COS === null || r.Sys_Potential_COS === undefined
              ? null
              : Number(r.Sys_Potential_COS),
          MC_Cons_Acc:
            // Only where MC has a theoretical (> 0), as on Stock Article.
            perBrandOnly || !pair || pair.c === null || !(pair.mt > 0) ? null : siteAcc(pair.mt, pair.c, true),
          ...(() => {
            const cons = perBrandOnly ? null : pair?.c ?? null
            const nrQty = r.NR_Brand_Forecast_Qty
            const nrAcc = nrQty != null && cons != null && cons > 0 ? 1 - Math.abs(nrQty - cons) / cons : null
            /*
             * Final Forecast is no longer chosen here (16 Dec 2026). This block
             * used to pick a source of its own - rounded, WH before NR Brand -
             * and `storeBlock` below overwrote it on every row, so it never
             * reached the screen. The server's figure is what storeBlock reads.
             */
            return {
              NR_Brand_Forecast_Cons_Acc: nrAcc,
              NR_Brand_Forecast_Cons_Dir: nrAcc != null ? direction(nrQty, cons) : null,
            }
          })(),
        }
      })
      .map((r) => ({
        ...r,
        // PRODUCT MIX ACC. ADJ. (2 Dec 2026): mix score + (100% - MC score).
        Mix_Adj:
          r.Mix_Cons_Acc === null || r.Mix_Cons_Acc === undefined || r.MC_Cons_Acc === null || r.MC_Cons_Acc === undefined
            ? null
            : Math.min(1, r.Mix_Cons_Acc + (1 - r.MC_Cons_Acc)), // capped at 100%
      })))
    },
    [noWarehouse, visibleDims, excludeNeg]
  )

  const grouped = useMemo(() => {
    /*
     * Actual ACC% is scored per ARTICLE, then shown on each of the article’s
     * rows - see `stampSiteAcc` below, which every return path runs through.
     */

    // Nothing to fold if every dimension is on screen.
    if (visibleDims.length === DIMENSIONS.length) return stampSiteAcc(priced)

    const add = (a, b) => {
      if ((a === null || a === undefined) && (b === null || b === undefined)) return null
      return (Number(a) || 0) + (Number(b) || 0)
    }

    const out = new Map()
    for (const r of priced) {
      const key = visibleDims.map((k) => String(r[k] ?? '')).join('')
      const held = out.get(key)
      if (!held) {
        // `__n` counts how many rows went into this one. Whether the fold
        // combined anything is what decides if the derived columns below have
        // to be worked out again — see the note there.
        out.set(key, {
          ...r,
          __n: 1,
          __articles: new Set([String(r['Item No.'] ?? '').trim()]),
          /*
           * Site outbound, kept per article rather than added row by row.
           *
           * It is the only quantity on the row that is stamped on EVERY recipe
           * line of an article instead of on one - see `withSiteOutbound` - so
           * adding it the way the figures above are added would count one
           * article’s outbound once per recipe. Keeping the first value instead
           * fixes that and breaks the other case: a fold that spans several
           * ARTICLES would then report only the first one’s outbound.
           *
           * A map keyed on the article answers both. One article over three
           * recipe lines contributes one entry; three articles contribute three,
           * and the sum below is the figure the folded row actually describes.
           */
          __siteOb: new Map([[String(r['Item No.'] ?? '').trim(), r.Site_Outbound_Qty]]),
          /*
           * WH opening, WH closing and Pending PO, kept once per article - the
           * same idea as `__siteOb`, see `whOnce.js`. They describe the one
           * warehouse pool and arrive on every brand’s row of the article, so
           * adding rows counted the same stock once per brand (1 Dec 2026).
           */
          __whOnce: rememberOnce(new Map(), r, out.size),
        })
        continue
      }
      held.__n += 1
      // Summed alongside it so a folded row can still be scored on what was
      // predicted rather than on what the packs rounded it up to. Taken BEFORE
      // the visible total below absorbs this row (3 Dec 2026): read after it,
      // the fallback already held this row’s forecast and added it twice.
      held.Component_Forecast_Unrounded = add(
        held.Component_Forecast_Unrounded ?? held.Component_Forecast_Qty,
        r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty
      )
      held.Component_Forecast_Qty = add(held.Component_Forecast_Qty, r.Component_Forecast_Qty)
      held.Component_Actual_Qty = add(held.Component_Actual_Qty, r.Component_Actual_Qty)
      held.Consumed_Qty = add(held.Consumed_Qty, r.Consumed_Qty)
      held.Live_Outbound_MTD = add(held.Live_Outbound_MTD, r.Live_Outbound_MTD)
      held.WH_Constant_Forecast_Qty = add(held.WH_Constant_Forecast_Qty, r.WH_Constant_Forecast_Qty)
      /*
       * Safety stock quantity sums, unlike the policy beside it.
       *
       * It is stamped once per article, on the row carrying that article’s
       * warehouse figures, so folding an article’s recipe rows together adds
       * nothing to it. Across several articles it adds up to the buffer the
       * group as a whole is meant to hold, which is the figure the row now
       * describes. It is not re-derived from the summed forecast below because
       * the merged articles need not share a policy.
       */
      held.Safety_Stock_Qty = add(held.Safety_Stock_Qty, r.Safety_Stock_Qty)
      /*
       * The stock columns, which the fold used to drop entirely.
       *
       * Fixed 17 Sep 2026. Every one of these is stamped by the server on ONE
       * row per article - the row carrying the warehouse figures - and the fold
       * copied the FIRST row of the group and merged only the quantities. When
       * the first row was a recipe line rather than the carrying one, all four
       * columns kept its nulls and the folded row showed a dash for stock it
       * demonstrably had. Beef Ground Chuck Mr.Cleaver was the case that found
       * it: WH opening, WH closing, Pending PO and Store SOH all blank on one
       * folded row, with a real pending PO of 2,250 sitting on the row the fold
       * had discarded.
       *
       * Added rather than taken once, for the same reason Safety_Stock_Qty is:
       * each article contributes its figure exactly once, on its own carrying
       * row, so summing gives that article’s value when the group is one
       * article and the group’s total when it is several. `add` keeps null as
       * null, so "no reading" survives and does not become a zero.
       */
      /*
       * WH opening, WH closing and Pending PO are NOT added any more - 1 Dec
       * 2026. The note above assumed one carrying row per article; at brand
       * level every brand’s row carries the warehouse figures, so adding them
       * doubled 2 OZ CLEAR SOUFFLE CUP’s 116,000 to 232,000. Each article’s
       * figure is remembered once here and summed across articles below.
       */
      rememberOnce(held.__whOnce, r, `${held.__n}:${out.size}`)
      /*
       * The reading dates are NOT added - they are dates, and a fold can hold
       * several articles read on different days. The oldest is kept, because it
       * is the one the reader needs to know about: a group’s balance is only as
       * current as its stalest member. A fold whose articles were all read on
       * the day asked for carries neither, and reads exactly as before.
       */
      for (const k of ['WH_Opening_Read_On', 'WH_Closing_Read_On']) {
        if (r[k] && (!held[k] || r[k] < held[k])) held[k] = r[k]
      }
      // Open_PO_Qty is counted once per article - see `__whOnce` above.
      held.Open_PO_Value = add(held.Open_PO_Value, r.Open_PO_Value)
      held.Store_SOH = add(held.Store_SOH, r.Store_SOH)
      /*
       * Shop consumption, Stock Article - 1 Dec 2026. Stamped once per article
       * per brand, so summing counts each brand once; keeping the first row’s
       * value lost every other brand’s consumption when Brand is not shown.
       */
      if (!noWarehouse) {
        held.Sys_Consumption = add(held.Sys_Consumption, r.Sys_Consumption)
        held.PM_Forecast_L1 = add(held.PM_Forecast_L1, r.PM_Forecast_L1)
        held.PM_Forecast_L1_Adj = add(held.PM_Forecast_L1_Adj, r.PM_Forecast_L1_Adj)
        if (r.PM_Forecast_L1_Pending) held.PM_Forecast_L1_Pending = true
        // Non-Recipe Forecast Qty (3 Dec 2026): on one row per article, so
        // summed; its status and detail carried from the row that has them.
        held.NR_Brand_Forecast_Qty = add(held.NR_Brand_Forecast_Qty, r.NR_Brand_Forecast_Qty)
        if (r.NR_Brand_Forecast_Status && !held.NR_Brand_Forecast_Status) {
          held.NR_Brand_Forecast_Status = r.NR_Brand_Forecast_Status
          held.NR_Brand_Forecast_Info = r.NR_Brand_Forecast_Info
        }
        held.Final_Forecast_Qty = add(held.Final_Forecast_Qty, r.Final_Forecast_Qty)
      } else {
        /*
         * The production pages - 2 Dec 2026. Consumption and PM Forecast (PA)
         * are anchored on one row per article per brand too, so keeping the
         * group’s FIRST row lost them whenever the anchor was a later row.
         */
        held.Sys_Consumption = add(held.Sys_Consumption, r.Sys_Consumption)
        held.PM_Forecast_PA = add(held.PM_Forecast_PA, r.PM_Forecast_PA)
        held.NR_Brand_Forecast_Qty = add(held.NR_Brand_Forecast_Qty, r.NR_Brand_Forecast_Qty)
        if (r.NR_Brand_Forecast_Status && !held.NR_Brand_Forecast_Status) {
          held.NR_Brand_Forecast_Status = r.NR_Brand_Forecast_Status
          held.NR_Brand_Forecast_Info = r.NR_Brand_Forecast_Info
        }
        held.Final_Forecast_Qty = add(held.Final_Forecast_Qty, r.Final_Forecast_Qty)
      }
      // PM theoretical, anchored the same way, on every page that shows it.
      held.PM_Theoretical = add(held.PM_Theoretical, r.PM_Theoretical)
      // MC’s theoretical, anchored on the consumption row (2 Dec 2026).
      held.Sys_Potential_COS = add(held.Sys_Potential_COS, r.Sys_Potential_COS)
      // The negative-consumption rule’s set-asides (2 Dec 2026): forecast per
      // row, consumption on the anchor, and why - carried through the fold.
      held.Neg_Excl_Fc = add(held.Neg_Excl_Fc, r.Neg_Excl_Fc)
      held.Neg_Excl_Cons = add(held.Neg_Excl_Cons, r.Neg_Excl_Cons)
      if (r.Neg_Excl) held.Neg_Excl = mergeNegExcl(held.Neg_Excl, r.Neg_Excl)
      if (r.Neg_Info && !held.Neg_Info) held.Neg_Info = r.Neg_Info
      /*
       * The stock rule’s answer, folded for readers who have no quantity.
       *
       * An account permitted the stock uses the SUMMED Store SOH below, exactly
       * as before - a group judged on the stock of the articles actually in it.
       * An account that is not has no quantity to sum, so the best available
       * answer is "every article in this group was covered on its own", which
       * is what this accumulates.
       *
       * The two can differ for a MIXED group: summed stock can clear twice the
       * summed forecast while one member did not clear its own. Noted rather
       * than hidden - it only applies to grouped rows for unpermitted readers,
       * and the alternative for them is no rule at all, which is what produced
       * two different accuracies for the same page.
       */
      if (typeof r.Stock_Covered === 'boolean') {
        held.Stock_Covered = held.Stock_Covered === undefined ? r.Stock_Covered : held.Stock_Covered && r.Stock_Covered
      }
      /*
       * Store DTL is CARRIED, not added — and it has to be carried, not left
       * to the spread above.
       *
       * The same fault the note above describes, which Store_DTL was added
       * after and so never got the fix. The server stamps it on ONE row per
       * article, the fold seeds from the FIRST row of the group, and for a raw
       * material that first row is a recipe line with no stock columns on it -
       * so the folded row showed a Store SOH (because that one is summed) and
       * a dash beside it for cover the article demonstrably had. Flour All
       * Purpose over 1-31 Aug was the case: Store SOH 10,275.34, intake
       * 57,930, a real answer of 5.5 days, and a blank cell.
       *
       * Taken rather than summed because it is DAYS, not units. Adding the
       * cover of two articles gives a number that describes neither. Where a
       * group has merged several articles it is blanked outright further down,
       * for the same reason.
       */
      held.Store_DTL = held.Store_DTL ?? r.Store_DTL
      /*
       * Carried, for the same reason Store_DTL above is.
       *
       * The day the balances were read on is stamped once per article, on its
       * carrying row. The fold seeds from the FIRST row of the group, which for
       * a raw material is a recipe line with no stock on it - so without this a
       * folded row would show a stock figure and a tooltip that could not say
       * which day it came from. It is the same date for every article in the
       * response, so taking the first non-null is exact rather than a pick.
       */
      held.Stock_As_At = held.Stock_As_At ?? r.Stock_As_At
      held.New_Required_Qty = add(held.New_Required_Qty, r.New_Required_Qty)
      held.__articles.add(String(r['Item No.'] ?? '').trim())
      // First non-null wins per article: the value repeats across an article’s
      // recipe lines, so any one of them is that article’s figure.
      {
        const art = String(r['Item No.'] ?? '').trim()
        const seen = held.__siteOb.get(art)
        if (seen === null || seen === undefined) held.__siteOb.set(art, r.Site_Outbound_Qty)
      }
      // Measured anywhere in the group means measured, so one unmatched article
      // does not blank a row that has a real figure in it.
      if (r.Consumed_Qty !== null && r.Consumed_Qty !== undefined) delete held.Consumed_Unknown
    }

    return stampSiteAcc([...out.values()].map((r) => {
      /*
       * A policy belongs to one article, so it is withheld once a row stops
       * being one article.
       *
       * Safety stock policy, lead time and delivery frequency are per-article
       * settings, not quantities: they cannot be added and there is no sense in
       * which a group of articles has "a" lead time. Showing whichever one the
       * fold happened to keep would read as the group’s own.
       */
      const oneArticle = r.__articles.size <= 1
      delete r.__articles
      const folded = r.__n > 1
      delete r.__n

      /*
       * Site outbound: one contribution per article, summed.
       *
       * Null only when NO article in the group had a figure - a group where one
       * article is measured and another is not reports what is known rather
       * than blanking the lot, which is the same rule `Consumed_Unknown` uses
       * just above.
       */
      {
        const vals = [...r.__siteOb.values()].filter((v) => v !== null && v !== undefined)
        delete r.__siteOb
        r.Site_Outbound_Qty = vals.length ? vals.reduce((s, v) => s + (Number(v) || 0), 0) : null
      }
      /*
       * WH opening, WH closing, Pending PO: one figure per article, summed
       * across the articles in the group - see `whOnce.js`. Null when no
       * article had one, as the old `add` kept it.
       */
      for (const k of WH_ONCE_KEYS) r[k] = totalOnce(r.__whOnce, k)
      delete r.__whOnce
      if (!oneArticle) {
        r.Safety_Stock_Days = null
        r.Lead_Time_Days = null
        r.Delivery_Freq = null
        // Non-Recipe Forecast Qty: the group’s sum stands; one article’s
        // breakdown and status would read as the group’s, so they go.
        r.NR_Brand_Forecast_Info = null
        r.NR_Brand_Forecast_Status = r.NR_Brand_Forecast_Qty === null || r.NR_Brand_Forecast_Qty === undefined ? null : 'ok'
      }
      {
        const c = r.Shop_Consumption
        const bf = r.NR_Brand_Forecast_Qty
        r.NR_Brand_Forecast_Cons_Acc = bf != null && c != null && c > 0 ? 1 - Math.abs(bf - c) / c : null
        r.NR_Brand_Forecast_Cons_Dir = bf != null && c != null && c > 0 ? direction(bf, c) : null
      }
      {
        const c = r.Shop_Consumption
        const ff = r.Final_Forecast_Qty
        const ob = r.Site_Outbound_Qty ?? r.Consumed_Qty
        const negRef = r.Neg_Info ? (ob != null && ob > 0 ? ob : null) : c
        const finalCovered = r.Neg_Info && r.Final_Forecast_Source === 'WH Forecast' && coveredByStock(ff, r.Store_SOH)
        r.Final_Forecast_Acc = finalCovered ? 1
          : ff != null && negRef != null && negRef > 0
            ? 1 - Math.abs(ff - negRef) / Math.max(ff, negRef) : null
        r.Final_Forecast_Dir = finalCovered ? null
          : ff != null && negRef != null && negRef > 0 ? direction(ff, negRef) : null
        const mt = r.MC_Theoretical
        // Adj. follows the server's source (16 Dec 2026); the formula is as it was.
        const usePM = r.Final_Forecast_Source === 'Product Mix'
        r.Final_Forecast_Adj_Acc = usePM && ff != null && mt > 0
          ? Math.max(0, 1 - Math.abs(ff - mt) / mt)
          : r.Final_Forecast_Acc != null ? Math.max(0, r.Final_Forecast_Acc) : null
        if (!oneArticle) r.Final_Forecast_Source = ff != null ? 'Mixed' : null
      }
      if (!oneArticle) {
        /*
         * A ratio does not survive a fold across articles.
         *
         * Store SOH above is summed, because units add. Store DTL is days, and
         * the days of cover of a group is not the days of cover of any article
         * in it — recomputing it would need the group’s combined intake, which
         * is not carried on the row. Keeping the first article’s figure would
         * silently label the group with one member’s number, which is the worse
         * of the two failures.
         */
        r.Store_DTL = null
      }


      /*
       * Re-derive whenever rows were actually combined.
       *
       * This used to test whether the fold spanned more than one ARTICLE, and
       * that missed the commonest case on this page. An article’s warehouse
       * figures arrive on their own row - "No recipe - from outbound" - beside
       * its recipe rows, all under the same article number. Folding those sums
       * the quantities onto one line but the article count stays at one, so the
       * early return fired and every derived column kept the first row’s value.
       *
       * Eggs was the case that showed it: article 102100003, whose warehouse
       * side sits almost entirely in the catch-all bucket. The folded row
       * showed WH forecast and Outbound correctly and then a dash for WH ACC%,
       * Forecast variance and Actual variance, because the row it copied them
       * from was the recipe row, where all three are null by design.
       */
      if (!folded) return r

      const c = r.Consumed_Qty
      const known = c !== null && c !== undefined
      // The same formula as `score` above, on a folded row’s own totals.
      // The same formula as `score` above, on a folded row’s own totals.
      const rescore = (target) => {
        if (!known || target === null || target === undefined) return null
        const outbound = Number(c)
        const bigger = Math.max(outbound, Number(target))
        return bigger > 0 ? 1 - Math.abs(Number(target) - outbound) / bigger : null
      }
      return {
        ...r,
        // Same rule as above: a folded row with no demand figure has no demand
        // accuracy, rather than an accuracy of zero.
        Accuracy:
          r.Component_Forecast_Qty === null || r.Component_Forecast_Qty === undefined
            ? null
            : rescore(Number(r.Component_Forecast_Unrounded ?? r.Component_Forecast_Qty) || 0),
        // Unrounded, for the same reason `held.wh` is: see `priced` above.
        // The stock rule uses the folded row’s own summed Store SOH, so a
        // group is judged on the stock of the articles actually in it.
        // The summed quantity decides where there is one; the folded flag is
        // the fallback for a reader who may not see it. `undefined` means
        // neither, and the helpers then treat the row as uncovered as before.
        WH_Accuracy: whAccuracy(
          rescore(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty),
          r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty,
          r.Store_SOH,
          r.Store_SOH === null || r.Store_SOH === undefined ? r.Stock_Covered : undefined
        ),
        WH_Acc_Covered:
          r.Store_SOH === null || r.Store_SOH === undefined
            ? Boolean(r.Stock_Covered)
            : coveredByStock(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty, r.Store_SOH),
        WH_Ratio_Acc: whRatioAccuracy(
          c,
          r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty,
          r.Store_SOH,
          r.Store_SOH === null || r.Store_SOH === undefined ? r.Stock_Covered : undefined
        ),
        /*
         * Re-divided on the folded row’s own totals, not carried over: a merged
         * row shows summed outbound against summed forecast, so its ratio has
         * to come from those sums.
         */
        WH_New_Pct: (() => {
          const f = Number(r.WH_Constant_Forecast_Qty)
          const c = Number(r.Consumed_Qty)
          return Number.isFinite(f) && Number.isFinite(c) && f > 0 ? c / f : null
        })(),
        /*
         * Actual ACC% is not re-derived here. `stampSiteAcc` runs over whatever
         * this fold produces and scores every row from its article’s totals,
         * which is the only grain the figure is meaningful at - so doing it on
         * one row’s numbers here would just be overwritten, or worse, disagree.
         */
        /*
         * Re-scored on the row’s own totals, like the other two.
         *
         * This one was being carried over from whichever article the fold
         * happened to keep, so a merged row could show quantities from several
         * articles beside an accuracy belonging to one of them.
         */
        /*
         * The formula moved to `mixAccuracy.js` on 8 Oct 2026, unchanged.
         *
         * The Procurement view scores the same thing per article per month, and
         * two copies of one rule is two things to fix. Same three null cases,
         * same arithmetic, same signed result.
         */
        // Closeness with its direction (3 Dec 2026; Forecast ÷ Actual from 2 Dec).
        Sales_Accuracy: mixAccuracy(r.Component_Forecast_Qty, r.Component_Actual_Qty),
        Sales_Closeness: mixAccuracy(r.Component_Forecast_Qty, r.Component_Actual_Qty),
        Sales_Acc_Dir: direction(r.Component_Forecast_Qty, r.Component_Actual_Qty),
        Sales_Acc_F: r.Component_Forecast_Qty ?? null,
        Sales_Acc_A: r.Component_Actual_Qty ?? null,
        /*
         * The two variances, on the folded row’s own totals.
         *
         * They were missing from this list entirely - added 16 Sep 2026 - so a
         * folded row carried whichever value the first row happened to hold.
         * Worked out here exactly as they are per article: both sides have to be
         * present, and a missing side leaves the cell blank rather than reading
         * as a variance equal to the side that is there.
         */
        Forecast_Variance:
          r.Component_Forecast_Qty === null ||
          r.Component_Forecast_Qty === undefined ||
          r.WH_Constant_Forecast_Qty === null ||
          r.WH_Constant_Forecast_Qty === undefined
            ? null
            : Number(r.Component_Forecast_Qty) - Number(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty),
        Actual_Variance:
          r.Component_Actual_Qty === null ||
          r.Component_Actual_Qty === undefined ||
          r.Consumed_Qty === null ||
          r.Consumed_Qty === undefined
            ? null
            : Number(r.Component_Actual_Qty) - Number(r.Consumed_Qty),
        // Re-scored on the folded row’s own totals, like every other ratio here.
        Actual_Accuracy: (() => {
          if (
            r.Component_Actual_Qty === null ||
            r.Component_Actual_Qty === undefined ||
            r.Consumed_Qty === null ||
            r.Consumed_Qty === undefined
          ) {
            return null
          }
          const a = Number(r.Component_Actual_Qty)
          const c = Number(r.Consumed_Qty)
          const bigger = Math.max(a, c)
          return bigger > 0 ? 1 - Math.abs(a - c) / bigger : null
        })(),
      }
    }))
  }, [priced, visibleDims, noWarehouse, stampSiteAcc])

  /*
   * Accuracy bands, for working through the bad ones.
   *
   * The table sorts by accuracy, but sorting only tells you the order — it does
   * not tell you how many are in trouble, and it does not let you take the
   * worst hundred and work through them. Each band carries its own count, so
   * the shape of the problem is visible before anything is clicked.
   *
   * Banded on WH Forecast ACC — asked for on 3 Sep 2026. That is the warehouse’s
   * own six-month rate measured against what it actually issued, so a low band
   * is an article whose usage does not behave the way its history says it
   * should: a supply change, a menu change, or a code that has drifted.
   *
   * Articles with no score of their own are a band too. There are hundreds of
   * them and they are not accurate or inaccurate — nothing was measured — so
   * hiding them in "all" would overstate how much of the page is scored.
   */
  const BANDS = [
    // Open-ended at the bottom: a score can now be negative, and an article
    // that fell off the scale is exactly the one this band is for.
    { key: '0-20', label: 'Under 20%', lo: -Infinity, hi: 0.2 },
    { key: '20-40', label: '20–40%', lo: 0.2, hi: 0.4 },
    { key: '40-60', label: '40–60%', lo: 0.4, hi: 0.6 },
    { key: '60-85', label: '60–85%', lo: 0.6, hi: 0.85 },
    { key: '85-100', label: '85–100%', lo: 0.85, hi: 1.0001 },
    { key: 'none', label: 'Not scored', lo: null, hi: null },
  ]
  /*
   * The ACC% and Forecast / Cons acc% charts are on the closeness bands again -
   * 3 Dec 2026, on request (they were Forecast ÷ Actual bands with over-100%
   * rows from 2 Dec). Over and under are counted inside each band instead.
   */
  const RATIO_BANDS = BANDS
  /** The direction field beside each banded score. */
  const DIR_OF = { Sales_Accuracy: 'Sales_Acc_Dir', SA_Mix_Cons_Acc: 'SA_Mix_Dir' }
  const splitBands = (rows, key) => {
    const out = new Map()
    const dk = DIR_OF[key]
    for (const b of BANDS) out.set(b.key, { over: 0, under: 0 })
    for (const r of rows) {
      for (const b of BANDS) {
        if (b.lo === null || !inBandOf(r, b, key)) continue
        const d = r[dk]
        if (d === 'over') out.get(b.key).over++
        else if (d === 'under') out.get(b.key).under++
        break
      }
    }
    return out
  }
  const inBandOf = (row, b, key) => {
    const v = row[key]
    return v !== null && v !== undefined && v >= b.lo && v < b.hi
  }

  /*
   * Two measures worth banding, so two rows of bands.
   *
   * They are not the same question and an article can sit in opposite ends of
   * the two: a good forecast against bad warehouse behaviour is a supply
   * change, the reverse is a recipe problem. Filtering on both at once narrows
   * to exactly that intersection, which is the useful thing to be able to ask.
   */
  const [band, setBand] = useState(null)
  const [fcstBand, setFcstBand] = useState(null)
  /*
   * Whether to show rows whose 100% came from the stock rule.
   *
   * null shows everything. 'stock' shows only the rows that scored 100%
   * because the shops already held twice the forecast; 'scored' shows only the
   * rows whose score was actually measured against outbound.
   *
   * Worth separating because the two are not the same claim and there are a
   * lot of the first kind - about four rows in five meet the stock condition -
   * so a reader checking forecast quality needs to be able to put them aside.
   */
  const [covered, setCovered] = useState(null)

  const inBand = (row, b, key = 'WH_Accuracy') => {
    const v = row[key]
    const scored = v !== null && v !== undefined
    if (b.lo === null) return !scored
    return scored && v >= b.lo && v < b.hi
  }

  const countBands = (rows, key, bands = BANDS) => {
    const counts = new Map()
    for (const b of bands) counts.set(b.key, 0)
    for (const r of rows) {
      for (const b of bands) {
        if (inBand(r, b, key)) {
          counts.set(b.key, counts.get(b.key) + 1)
          break
        }
      }
    }
    return counts
  }

  /*
   * A third row: CONSUMPTION accuracy - 2 Dec 2026, on request. Stock Article
   * scores its store forecast against MC consumption (`SA_Cons_Acc`); the
   * production pages score PM Forecast (PA) against it (`Cons_Acc`). Either
   * sits on one row per article, so the other rows of an article count as
   * Not scored, exactly as the column beside it shows them blank.
   */
  // Stock Article: Product mix Cons. Acc% since PM Forecast (store) was removed (2 Dec 2026).
  // Closeness on the score bands again, over / under counted inside them (3 Dec 2026).
  const consKey = 'SA_Mix_Cons_Acc'
  const [consBand, setConsBand] = useState(null)

  /** The rows every chosen band admits, leaving out the one being counted. */
  const narrowBy = (rows, skip) => {
    let out = rows
    for (const [picked, key, bands] of [
      [band, 'WH_Accuracy', BANDS],
      [fcstBand, 'Sales_Accuracy', RATIO_BANDS],
      [consBand, consKey, RATIO_BANDS],
    ]) {
      if (!picked || key === skip) continue
      const b = bands.find((x) => x.key === picked)
      if (b) out = out.filter((r) => inBand(r, b, key))
    }
    return out
  }

  // Counted against what the other bands are already showing, so the numbers
  // describe the rows you would actually get rather than the whole table.
  const bandCounts = useMemo(
    () => countBands(narrowBy(grouped, 'WH_Accuracy'), 'WH_Accuracy'),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
    [grouped, fcstBand, consBand, consKey]
  )

  const fcstBandCounts = useMemo(
    () => countBands(narrowBy(grouped, 'Sales_Accuracy'), 'Sales_Accuracy', RATIO_BANDS),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
    [grouped, band, consBand, consKey]
  )

  const consBandCounts = useMemo(
    () => countBands(narrowBy(grouped, consKey), consKey, RATIO_BANDS),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
    [grouped, band, fcstBand, consKey]
  )
  // Over / under inside each band (3 Dec 2026).
  const fcstBandSplit = useMemo(
    () => splitBands(narrowBy(grouped, 'Sales_Accuracy'), 'Sales_Accuracy'),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
    [grouped, band, consBand, consKey]
  )
  const consBandSplit = useMemo(
    () => splitBands(narrowBy(grouped, consKey), consKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
    [grouped, band, fcstBand, consKey]
  )

  /** What the table shows: the chosen bands, or everything. */
  const banded = useMemo(() => {
    let out = narrowBy(grouped, null)
    /*
     * Only rows that carry a warehouse score can be on either side of this.
     * A recipe line with no WH ACC% at all is neither stock-covered nor
     * measured, so it leaves with both choices rather than defaulting into one.
     */
    if (covered === 'stock') out = out.filter((r) => r.WH_Acc_Covered === true)
    if (covered === 'scored') {
      out = out.filter(
        (r) =>
          !r.WH_Acc_Covered && r.WH_Accuracy !== null && r.WH_Accuracy !== undefined
      )
    }
    if (excludeNeg) out = out.filter((r) => !r.Neg_Info)
    if (negOnly) out = out.filter((r) => r.Neg_Info)
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps -- BANDS is constant
  }, [grouped, band, fcstBand, consBand, consKey, covered, excludeNeg, negOnly])

  /*
   * What the table reports it is showing. Declared here rather than beside the
   * other view state below, because the memos under it read it — and a `const`
   * read before its declaration is a crash, not a `undefined`.
   */
  const [view, setView] = useState(null)

  /*
   * The article whose recipe breakdown is open, or null.
   *
   * Held here rather than inside the dialog so that closing it does not throw
   * away the fetch, and so the table below stays exactly where it was.
   */
  const [usage, setUsage] = useState(null)
  const [finding, setFinding] = useState(false)
  const [actionView, setActionView] = useState('order')
  const [supplyView, setSupplyView] = useState('brand')
  const [siteFilter, setSiteFilter] = useState('all')

  const tableRows = useMemo(() => {
    if (!noWarehouse) return banded
    if (actionView === 'supply') return banded.filter((r) => r['Node Type'] === 'PA' || r['Node Type'] === 'PREP')
    if (actionView === 'order') {
      return banded.filter((r) => r['Node Type'] === 'RAW').map((r) => {
        const d = r.Ingredient_Demand_Qty
        const a = r.Ingredient_Actual_Qty
        if (d == null || a == null) return r
        const mx = Math.max(d, a)
        return { ...r, Ingredient_Acc: mx > 0 ? 1 - Math.abs(d - a) / mx : null }
      })
    }
    return banded
  }, [banded, noWarehouse, actionView])

  /*
   * The file is named for what it is and when it covers.
   *
   * "bbt-component-level.csv" was wrong twice over: the page is Stock Articles
   * and has not been BBT-only since brands became a slicer. A download that
   * cannot be told apart from last week’s is a download somebody has to open to
   * identify, and browsers helpfully append "(7)" rather than complaining.
   */
  /*
   * Named for the page it was taken from, and the selection - 13 Oct 2026.
   *
   * The made-in-house pages export prep steps and prepared articles, so "Stock
   * Articles" named them after the page they were split OUT of. "PA Articles"
   * is what those rows are. Keyed on `noWarehouse` rather than on a page id
   * because that flag is exactly the made-in-house set - Production, the three
   * site pages and Unclassified - and Stock Article and Procurement, which show
   * the bought half, are exactly the ones without it.
   */
  const exportName = useMemo(
    () =>
      exportFileName(noWarehouse ? 'PA Articles' : 'Stock Articles', {
        dateFrom: filters?.dateFrom,
        dateTo: filters?.dateTo,
      }),
    [noWarehouse, filters?.dateFrom, filters?.dateTo]
  )

  /*
   * The cards read the table’s OWN rows, not a re-selection from the full set.
   *
   * They used to take the article NUMBERS the table was showing and re-filter
   * `priced` by them. That was close enough while the only filters were the
   * search box and the accuracy bands, neither of which can keep one brand’s
   * row of an article and drop another’s.
   *
   * The Scoring slicer can. Article 101200028 is stock-covered for PAT and BUR
   * but not for BBT: the table correctly showed the two covered rows, and the
   * cards dragged the BBT row back in - with 2,456 units of outbound, enough to
   * dominate the volume weighting. "Stock-covered 100% only" read 100.0% in the
   * column total and 95.2% on the card. Reported 27 Sep 2026; 41 rows across 32
   * articles were being pulled back that way.
   *
   * Taking `view.rows` directly makes the cards exactly the table’s dataset,
   * whatever narrowed it - filters, bands, the slicer, the search box, or
   * anything added later. Nothing has to know which filters exist.
   *
   * Pagination is deliberately not part of it: `onViewChange` reports the rows
   * left after the search, not the page being looked at, so paging through the
   * table does not move the cards.
   */
  const focused = view?.rows ?? priced

  /*
   * Distinct articles, not rows — corrected 16 Sep 2026.
   *
   * The card is labelled "Articles" and was counting `focused.length`, which is
   * rows: one per brand per recipe group per unit, so an article used by three
   * recipes counted three times. It read 1,834 while the CSV beside it held
   * 1,187, and both were right about different things — the card counted rows
   * before the table folds them, the download exports them after.
   *
   * Counting articles makes the label true and makes the figure stable: it no
   * longer moves when somebody hides Recipe Group in Build view and the rows
   * collapse underneath it.
   *
   * Keyed the same way the per-article roll-up is — article number, falling
   * back to the name for kitchen steps, which have no number and are still one
   * thing each.
   */
  const articleCount = useMemo(() => {
    const seen = new Set()
    for (const r of focused) {
      const k = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
      if (k) seen.add(k)
    }
    return seen.size
  }, [focused])

  const top = useMemo(
    () => [...focused].sort((a, b) => b.Component_Forecast_Qty - a.Component_Forecast_Qty)[0],
    [focused]
  )

  /**
   * The totals, and how close the requirement came to what actually moved.
   *
   * Two things need saying about the quantities. They add across units of
   * measure — kilograms and pieces in one number — because the page is a list
   * of everything a brand needs, and the cards on the right are where each unit
   * is totalled on its own. The card says so rather than pretending otherwise.
   *
   * Accuracy does not have that problem, and is deliberately computed a
   * different way: per component, then averaged. Each component’s accuracy is a
   * ratio of two figures in the same unit, so it is unit-free before anything
   * is added, and a kilogram of flour weighs the same as a box of gloves in the
   * average. Totalling first and dividing after would let the largest "Each"
   * lines decide the number for every unit.
   *
   * Only components with both a requirement and a movement count. One with no
   * transfer is not 0% accurate, it is unmeasured — and scoring it zero would
   * read as a terrible forecast rather than an absent one.
   */
  const summary = useMemo(() => {
    let forecast = 0
    let actual = 0
    let consumed = 0
    /*
     * Outbound twice, because two questions want it.
     *
     * `consumed` is every article’s outbound in view, which is what the card
     * above the table shows and what the Outbound column totals underneath it.
     * `consumedCovered` is only the part a recipe requirement covers, which is
     * what the card’s progress bar compares against that requirement - mixing
     * the two would measure outbound the recipes never asked for against a
     * requirement that never asked for it.
     */
    let consumedCovered = 0
    // Rows a recipe names, so the card beside this one can say whether it has
    // nothing to measure or nothing was sold.
    let recipeRows = 0
    let scored = 0
    // Distinct articles the warehouse has an outbound figure for. Not the same
    // as `scored`, which counts articles scorable on product-mix accuracy.
    const withOutbound = new Set()
    /*
     * The requirement for the articles the consumption total actually covers.
     *
     * Not the same as `forecast`, and the difference is the point. `forecast` is
     * every row on the page; `consumed` can only be the articles the warehouse
     * has records for. Comparing the two directly counts every unmatched
     * component as a total miss — the same mistake as scoring them zero, made
     * one level up. So the headline compares like with like.
     */
    /*
     * The same pair again, for the warehouse forecast.
     *
     * Kept separate rather than reusing the figures above, because the two are
     * scored over different sets: an article can have a recipe requirement and
     * no warehouse history, or warehouse history and no recipe. Comparing one
     * method’s total against the other’s set would flatter or punish it for
     * covering different articles.
     */
    // Components with a requirement the warehouse has no record of shipping.
    // Counted rather than scored: nothing about them says the forecast is wrong,
    // and scoring them zero is what made this card unreadable.
    const unmatched = new Set()

    /*
     * Scored per article, from the rolled-up figures, so the card and the
     * column agree. Doing it per row compared an article’s whole consumption
     * against one recipe group’s share of the requirement, which understated
     * accuracy for every component used by more than one recipe.
     */
    const seen = new Set()
    for (const r of focused) {
      /*
       * Non-recipe articles take no part in the Accuracy card — but they are
       * the whole point of the one beside it.
       *
       * Accuracy measures the recipe explosion against what the warehouse
       * issued. An article with no recipe has nothing on the forecast side to
       * measure, so it could only ever enter as outbound with no requirement
       * beside it — adding its whole quantity to the denominator and itself to
       * "unmatched". That is not a bad forecast; it is not a forecast.
       *
       * WH accuracy is the opposite: the constant method is exactly how these
       * articles are forecast, and excluding them would drop the measure’s best
       * evidence. So the test scopes the recipe side only, and the loop runs on
       * for both.
       */
      const recipeRow = fromRecipe(r)
      const c = r.Consumed_Qty
      const hasOutbound = c !== null && c !== undefined

      if (recipeRow) {
        recipeRows += 1
        forecast += Number(r.Component_Forecast_Qty) || 0
        actual += Number(r.Component_Actual_Qty) || 0
        if (hasOutbound) consumedCovered += Number(c) || 0
      }

      const a = String(r['Item No.'] ?? '').trim()
      if (!a) continue

      /*
       * Outside the recipe test, and that is the fix.
       *
       * The outbound total used to be accumulated inside it, so an article with
       * no recipe contributed nothing to the card however much of it left the
       * warehouse. Searching the table for one non-recipe article - a raw
       * material, which is most of what the warehouse ships - left the card
       * reading "No transfers matched this view" directly above an Outbound
       * column reading 15. The card was answering a question about recipes
       * while wearing the column’s name.
       *
       * Added rather than taken once per article: an article used by different
       * recipe groups in different brands stays as separate rows, each carrying
       * its own share, so taking one would throw the rest away. Same rule as
       * the per-article roll-up above.
       */
      if (hasOutbound) {
        consumed += Number(c) || 0
        withOutbound.add(a)
      }

      if (!recipeRow) continue
      if (r.Accuracy === null) {
        if (r.Consumed_Unknown) unmatched.add(a)
        continue
      }
      if (seen.has(a)) continue
      seen.add(a)
      scored += 1
    }

    /*
     * The totals, compared — which is the figure a reader can check by hand
     * against the two column totals in the table below.
     *
     * It flatters: totals can agree while every article inside them is wrong,
     * one over-forecast cancelling the next. The card used to carry the average
     * article beside it to say so, and that was removed on 3 Sep 2026; the two
     * band charts under the table now show that distribution properly, which is
     * more use than a single averaged number was.
     *
     * Divided by what actually moved, and floored at zero, so it reads as a
     * percentage of reality rather than of the forecast’s own opinion.
     */
    /*
     * Forecast qty against Actual qty — the two columns the card sits above.
     *
     * It used to compare the recipe requirement against Outbound, which is a
     * warehouse measure wearing a product-mix name: for packaging the two are
     * wildly different quantities, so the card read 0.0% while the ACC% column
     * beside it read 95.8% and both were "right" about different questions.
     *
     * Same formula as the column, same totals, so the card is now derivable by
     * hand from the totals row underneath it. Divided by actual, floored at
     * zero, matching the report’s Variation Percentage MTD.
     */
    /*
     * The average article, not the totals compared.
     *
     * Asked for on 6 Sep 2026, and it is the harder of the two numbers: totals
     * let a component over-forecast by 40,000 cancel one under-forecast by the
     * same, and report near-perfection over a set where nothing individually
     * matched. Averaging the article scores refuses that cancellation.
     *
     * Computed by the same helper the column footer calls, over the same rows,
     * so the card and the footer are one figure in two places.
     */
    // Closeness, not the ACC% ratio (2 Dec 2026): a 150% article must not lift a card.
    const mix = averageScore(focused.filter(fromRecipe), 'Sales_Closeness')
    const overall = mix?.value ?? null

    // The same treatment on the warehouse side, over every article rather than
    // only the ones a recipe names.
    const wh = averageScore(focused, 'WH_Accuracy')
    const whOverall = wh?.value ?? null

    /*
     * And both again, weighted by volume.
     *
     * Each side is weighted by its own actual: the recipe figure by the
     * quantity the recipes imply was used, the warehouse figure by what the
     * warehouse actually issued. Weighting either by a forecast would let the
     * thing being judged decide how much it counts.
     */
    const mixByVolume = weightedScore(
      focused.filter(fromRecipe),
      'Sales_Closeness',
      'Component_Actual_Qty'
    )
    const whByVolume = weightedScore(focused, 'WH_Accuracy', 'Consumed_Qty')
    // Its direction, as the WH ACC% footer shows it (3 Dec 2026).
    const whDir = weightedWithDir(focused, 'WH_Accuracy', whForecastOf, (r) => r.Consumed_Qty)?.direction ?? null

    /*
     * ACC% for the card - 2 Dec 2026, on request: Σ Forecast ÷ Σ Actual over the
     * scored recipe rows (the ACC% column’s total), and how many articles were
     * over and under. Closeness stays on the card as its second line.
     */
    let mixF = 0
    let mixA = 0
    const ratioOf = new Map()
    for (const r of focused) {
      if (!fromRecipe(r) || r.Sales_Accuracy === null || r.Sales_Accuracy === undefined) continue
      mixF += Number(r.Component_Forecast_Qty) || 0
      mixA += Number(r.Component_Actual_Qty) || 0
      const a = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
      if (a && !ratioOf.has(a)) ratioOf.set(a, Number(r.Sales_Accuracy))
    }
    /*
     * The card reads as the ACC% footer - 3 Dec 2026, on request: the
     * volume-weighted closeness 1 − Σ|F − A| ÷ Σ A over the recipe articles,
     * with its direction, and how many articles were over and under.
     */
    // The ACC% column’s own total - the simple average since later on 3 Dec 2026, on request.
    const mixWeighted = simpleOfShown(focused.filter(fromRecipe), 'Sales_Accuracy', 'Sales_Acc_F', 'Sales_Acc_A')
    const mixRatio = mixWeighted?.value ?? null
    const mixDir = mixWeighted?.direction ?? null
    let mixOver = 0
    let mixUnder = 0
    const dirSeen = new Set()
    for (const r of focused) {
      if (!fromRecipe(r) || r.Sales_Accuracy === null || r.Sales_Accuracy === undefined) continue
      const a = String(r['Item No.'] ?? '').trim() || String(r.Item ?? '').trim()
      if (!a || dirSeen.has(a)) continue
      dirSeen.add(a)
      if (r.Sales_Acc_Dir === 'over') mixOver++
      else if (r.Sales_Acc_Dir === 'under') mixUnder++
    }

    /*
     * The `New` column’s figure for the whole set: outbound over forecast.
     *
     * Summed then divided, never an average of the per-article ratios. An
     * article that shipped forty units would otherwise count as heavily as one
     * that shipped six hundred thousand, and one tiny denominator could put the
     * card into the hundreds of percent on its own.
     *
     * Deliberately the same rows as the two scores above it, and the same rule
     * about needing both sides: a row with outbound but no forecast beside it
     * would lift the ratio without belonging to it.
     *
     * The FORECAST side is the unrounded one. The card is judging the forecast,
     * and scoring it against a figure lifted to a pack boundary would grade the
     * packaging — the column in the table uses the displayed figure so a reader
     * can reproduce it by eye, and the two differ by about a thousandth of a
     * percent.
     */
    /*
     * Averaged across articles, not divided as one big total.
     *
     * Changed 26 Sep 2026 on request: the card now averages the New WH ACC%
     * column beneath it, so the headline and the column agree. It used to be
     * SUM(outbound) / SUM(forecast), which is a different question - that is
     * the warehouse’s overall fill rate, where this is how the typical article
     * did. On 1-23 Sep the two read 92.9% and 91.7%.
     *
     * The quantities are still summed for the footnote, because "7.3m out vs
     * 7.7m forecast" is worth saying and cannot be recovered from an average.
     */
    let newFc = 0
    let newOut = 0
    let newScored = 0
    let newAccSum = 0
    for (const r of focused) {
      const f = Number(r.WH_Forecast_Unrounded ?? r.WH_Constant_Forecast_Qty)
      const c = Number(r.Consumed_Qty)
      if (!Number.isFinite(f) || !Number.isFinite(c) || f <= 0) continue
      newFc += f
      newOut += c
      newScored += 1
      // The row’s own score, stock rule included — the same number the column
      // shows, so the card cannot disagree with the rows it summarises.
      const a = whRatioAccuracy(c, f, r.Store_SOH, r.Stock_Covered)
      newAccSum += a === null ? 0 : a
    }
    const newRatio = newScored > 0 ? newAccSum / newScored : null

    let ffWSum = 0, ffCSum = 0, ffScored = 0
    for (const r of focused) {
      if (r?.Final_Forecast_Acc == null) continue
      const ob = r.Site_Outbound_Qty ?? 0
      const sc = r.Shop_Consumption ?? 0
      const fc = r.Final_Forecast_Qty ?? 0
      const w = r.Neg_Info ? Math.max(ob, fc) : Math.max(sc, fc)
      if (!(w > 0)) continue
      ffWSum += r.Final_Forecast_Acc * w
      ffCSum += w
      ffScored++
    }
    const ffAcc = ffCSum > 0 ? ffWSum / ffCSum : null

    return {
      newRatio,
      newScored,
      newFc,
      newOut,
      forecast,
      actual,
      mixArticles: mixWeighted?.count ?? mix?.count ?? 0,
      consumed,
      consumedCovered,
      outboundArticles: withOutbound.size,
      recipeRows,
      // Scorable on product-mix accuracy. Named for that rather than
      // "measured", which is what the Outbound card mistook it for.
      mixScored: scored,
      unmatched: unmatched.size,
      overall,
      overallByVolume: mixByVolume?.value ?? null,
      mixRatio,
      mixDir,
      mixOver,
      mixUnder,
      whMeasured: wh?.count ?? 0,
      whOverall,
      whOverallByVolume: whByVolume?.value ?? null,
      whDir,
      ffAcc,
      ffScored,
    }
  }, [focused])

  const siteDemandRows = useMemo(() => {
    const byArticle = []
    const bySite = []
    const seen = new Map()
    for (const r of focused) {
      const article = String(r['Item No.'] ?? '').trim()
      if (!article) continue
      const ck = Number(r.Ingredient_Demand_CK) || 0
      const bk = Number(r.Ingredient_Demand_Bakery) || 0
      if (!ck && !bk) continue
      if (seen.has(article)) {
        const prev = seen.get(article)
        prev.ck += ck
        prev.bk += bk
        prev.ckActual += Number(r.Ingredient_Actual_CK) || 0
        prev.bkActual += Number(r.Ingredient_Actual_Bakery) || 0
        continue
      }
      const row = {
        article,
        name: r.Item ?? article,
        nodeType: r['Node Type'] ?? '',
        bu: r.BU ?? '',
        ck,
        bk,
        ckActual: Number(r.Ingredient_Actual_CK) || 0,
        bkActual: Number(r.Ingredient_Actual_Bakery) || 0,
      }
      seen.set(article, row)
      byArticle.push(row)
    }
    for (const row of byArticle) {
      const sites = [
        { site: 'Central Kitchen / CPU', forecast: row.ck, actual: row.ckActual },
        { site: 'Bakery', forecast: row.bk, actual: row.bkActual },
      ]
      for (const s of sites) {
        if (!s.forecast && !s.actual) continue
        const mx = Math.max(s.forecast, s.actual)
        bySite.push({
          article: row.article,
          name: row.name,
          nodeType: row.nodeType,
          bu: row.bu,
          site: s.site,
          forecast: s.forecast || null,
          actual: s.actual || null,
          acc: s.forecast && s.actual && mx > 0
            ? 1 - Math.abs(s.forecast - s.actual) / mx
            : null,
        })
      }
    }
    return { byArticle, bySite }
  }, [focused])

  /**
   * Top components for every unit of measure.
   *
   * Kilograms, litres and "each" cannot share an axis, and one chart per unit
   * would be a wall of charts once a selection spans eight of them. So each unit
   * gets a short ranked list with the bar drawn relative to its own leader —
   * comparable within a unit, never across, which is the only honest reading.
   */
  const facets = useMemo(() => {
    /*
     * One line per component, not one per recipe it appears in.
     *
     * The table splits a component by recipe group, which is right there — you
     * order against the recipe. Ranked, it read as a fault: "Saj Bread Mishmash"
     * four times over, "Chicken Breast Uncalibrated" three times, each one a
     * different recipe group but the names cut off at the same width, so the
     * card looked like it was repeating itself. Worse, none of the four was the
     * real figure for that bread — the requirement is their sum.
     *
     * Adding across recipe groups is the same reasoning the API already applies
     * across brands: a component in two recipes is one thing to order. Adding
     * across units would not be, so that stays split — a kilogram and an "each"
     * share no axis.
     */
    const byUnit = new Map()
    for (const r of focused) {
      const unit = r.BU || '—'
      if (!byUnit.has(unit)) byUnit.set(unit, new Map())
      const items = byUnit.get(unit)
      const key = r.Item
      const prev = items.get(key) ?? { Item: key, Component_Forecast_Qty: 0, Component_Actual_Qty: 0 }
      prev.Component_Forecast_Qty += Number(r.Component_Forecast_Qty) || 0
      prev.Component_Actual_Qty += Number(r.Component_Actual_Qty) || 0
      items.set(key, prev)
    }

    return [...byUnit.entries()]
      .map(([unit, items]) => {
        const ranked = [...items.values()].sort(
          (a, b) => b.Component_Forecast_Qty - a.Component_Forecast_Qty
        )
        return {
          unit,
          // The card scrolls, so the list is not cut to whatever happened to
          // fit. Twenty is where a ranking stops being a ranking.
          rows: ranked.slice(0, 20),
          leader: Number(ranked[0]?.Component_Forecast_Qty) || 0,
          count: ranked.length,
          total: ranked.reduce((a, r) => a + r.Component_Forecast_Qty, 0),
        }
      })
      .sort((a, b) => b.count - a.count)
  }, [focused])

  /*
   * Tomorrow has no actual and never will until it arrives.
   *
   * The same rule the Products table follows: a component requirement for a day
   * nobody has cooked is a plan, not a shortfall, and a column of zeroes beside
   * the forecast reads as one.
   */
  const future = isFutureWindow(filters, options?.dateRange)

  /*
   * What the negative-consumption filter sets aside in this window (2 Dec
   * 2026): the pairs, the branches that caught them and the quantities. Read
   * from the server’s stamps, so it is the same whichever way the filter is set.
   */
  const negSummary = useMemo(() => {
    const pairs = new Map()
    const branches = new Set()
    let fc = 0
    let cons = 0
    for (const r of priced) {
      if (!r.Neg_Excl) continue
      fc += Number(r.Neg_Excl_Fc) || 0
      cons += Number(r.Neg_Excl_Cons) || 0
      const article = String(r['Item No.'] ?? '').trim()
      for (const c of r.Neg_Excl.caught) {
        branches.add(`${c.brand}|${c.code}`)
        const k = `${c.brand}|${article}`
        const held = pairs.get(k) ?? { brand: c.brand, article, name: r.Item, caught: new Map() }
        held.caught.set(`${c.month}|${c.code}`, c)
        pairs.set(k, held)
      }
    }
    const list = [...pairs.values()]
      .map((x) => ({ ...x, caught: [...x.caught.values()] }))
      .sort((a, b) => a.brand.localeCompare(b.brand) || String(a.name).localeCompare(String(b.name)))
    return { list, branches: branches.size, fc, cons }
  }, [priced])
  const columns = useMemo(() => {
    let list = future
      ? ORDERED_COLUMNS.filter(
          (c) =>
            c.key !== 'Consumed_Qty' &&
            c.key !== 'Accuracy' &&
            c.key !== 'WH_Accuracy' &&
            c.key !== 'Sales_Accuracy' &&
            /*
             * Actual qty goes too, and this was the one real defect behind the
             * "why 0 here and a dash there" question.
             *
             * The copy stores actual as a literal 0 for a month that has not
             * happened: October, November and December 2026 are 2,666 rows
             * each with an actual total of exactly nought. Printed through
             * fmtQty that is a column of "0" beside a full forecast, which
             * reads as a total shortfall rather than as a period nobody has
             * traded yet. Consumed_Qty and the accuracies were already dropped
             * here for precisely this reason; this column was missed.
             */
            c.key !== 'Component_Actual_Qty' &&
            // Depends on both of the above, so it cannot be formed either.
            c.key !== 'Actual_Variance'
        )
      : ORDERED_COLUMNS
    /*
     * Store inventory and replenishment are for maintainers for now.
     *
     * The server withholds the fields as well, so this is tidiness rather than
     * the control itself — without it a reader would get five permanently empty
     * columns and two group headings over nothing.
     */
    /*
     * The model-comparison columns, admin only - asked for on 1 Oct 2026.
     *
     * New WH ACC%, New and Rounded are there to judge the forecast METHOD
     * against itself: the directional score beside the symmetric one, the
     * coverage ratio, and which rows were lifted to a pack boundary. They
     * answer "is the model behaving", not "what should I order", and the
     * departments that order from this page were reading them as if they were
     * the latter.
     *
     * `isAdmin`, not `stockDetail`: the note on these props reserves the
     * former for what is genuinely administrative, and this is.
     *
     * Hiding the column does NOT stop the rounding - the WH forecast is still
     * rounded up to whole packs by the server for anybody who sees this page.
     * This removes the explanation of it, which is worth knowing: a non-admin
     * now sees a rounded figure with nothing on screen saying it was rounded.
     */
    if (!isAdmin) list = list.filter((c) => !ADMIN_ONLY_COLUMNS.has(c.key))
    if (!STORE_COLUMNS_ON || !stockDetail) list = list.filter((c) => !STOCK_COLUMNS.has(c.key))
    if (!STORE_SOH_ON || !stockDetail) list = list.filter((c) => !STORE_SOH_COLUMNS.has(c.key))
    if (!stockDetail) list = list.filter((c) => !WH_STOCK_COLUMNS.has(c.key))
    if (!REPL_COLUMNS_ON) list = list.filter((c) => !REPL_COLUMNS.has(c.key))
    if (noWarehouse) {
      list = list.filter((c) => !NO_WAREHOUSE_COLUMNS.has(c.key))

      /*
       * The Production page’s own column order - asked for on 29 Sep 2026.
       *
       * Done here rather than by moving entries in COLUMNS, because that array
       * is shared with Stock Article and reordering it would move that page’s
       * columns too. The bands follow the order of the list, so placing the
       * outbound pair directly after the Product mix run puts them beside it,
       * and putting the Stock run last leaves it at the far right.
       *
       * Sales ACC% goes entirely: it scores the SALES forecast read through
       * the recipes, which is a question about the menu rather than about
       * production, and it repeated for every row of an article.
       */
      // `SA_Cons_Acc` is Stock Article’s own (1 Dec 2026); these pages score
      // consumption with Cons_Acc on the stop-at-PA basis.
      list = list.filter(
        (c) =>
          c.key !== 'Sales_Day_Accuracy' &&
          c.key !== 'SA_Cons_Acc' &&
          c.key !== 'PM_Forecast_L1' &&
          c.key !== 'PM_Forecast_L1_Adj' &&
          /*
           * SAME AS STOCK ARTICLE - 2 Dec 2026, on request. PM Forecast (PA)
           * and its score, PM Theoretical, and the bounded-formula scores go;
           * Forecast / Cons acc%, Adjusted acc% and MC Acc% (the SA_ keys)
           * take their place.
           */
          c.key !== 'PM_Forecast_PA' &&
          c.key !== 'Cons_Acc' &&
          c.key !== 'PM_Theoretical' &&
          c.key !== 'Mix_Cons_Acc' &&
          c.key !== 'MC_Cons_Acc' &&
          c.key !== 'Mix_Adj'
      )

      /*
       * The two sections, and their names on THIS page only - 29 Sep 2026.
       *
       * Asked for so the page reads as two comparable halves: what the recipes
       * imply, and what the kitchens actually did. Inside a band a column does
       * not need to repeat its source in its own name, so "Site outbound"
       * becomes "Outbound" and "Site forecast" becomes "Forecast" - the heading
       * above them already says which.
       *
       * Done as a map INSIDE this branch rather than by editing COLUMNS, for the
       * same reason the reorder above is: that array is shared with Stock
       * Article. Two of these three columns are filtered off that page anyway,
       * but `Site_Acc` is not - it reaches it through a leak documented in the
       * else branch below - so renaming or regrouping it in COLUMNS would have
       * moved a column on a page under a standing instruction not to change.
       * Here it cannot.
       *
       * `Site_Acc` is deliberately NOT in the Outbound forecast band. It scores
       * the PRODUCT MIX forecast against what was issued, so it belongs with the
       * thing it judges; putting it under "Outbound forecast" would read as that
       * forecast’s own accuracy, which it is not. It was not named in the
       * request either way - it is kept rather than dropped because removing a
       * column nobody asked to remove is the worse mistake.
       */
      const SECTIONS = {
        /*
         * Product mix, renamed 29 Sep 2026.
         *
         * "PM" for product mix, so the two bands can be told apart at a glance
         * when both carry a forecast and an actual. `Component_Forecast_Qty`
         * and `Component_Actual_Qty` are SHARED with Stock Article, which is why
         * these belong in this map and not in COLUMNS - that page keeps
         * "Forecast qty" and "Actual qty".
         */
        // "PM Forecast" / "PM Actual" until 2 Dec 2026; now named as on Stock
        // Article (the COLUMNS defaults), on request.
        /*
         * `Site_Acc` names what it compares rather than calling itself an
         * accuracy: outbound against the product-mix forecast. Worth knowing the
         * label reads as a division and the figure is not one - it is the
         * bounded score 1 - |PM Forecast - Outbound| / MAX(the two), unchanged
         * by this rename. Read the slash as "versus".
         */
        /*
         * `autoWidth` because the label is now far wider than the fixed 116px
         * this column carries for Stock Article, where it is still "Actual
         * ACC%". Headers are rendered uppercase, so "OUTBOUND/PM FORECAST"
         * measured well past the fixed width and was truncated to
         * "OUTBOUND/PM FOR...". `autoWidth` sizes from the header, and it wins
         * over `width` in `floorOf`, so the fixed value can stay for the page
         * that still uses the short name.
         */
        Site_Acc: { label: 'Outbound/Forecast', group: 'fcst', autoWidth: true },
        Site_Outbound_Qty: { label: 'Outbound', group: 'siteout' },
        Site_Forecast_Qty: { label: 'Forecast', group: 'siteout' },
        Site_Fc_Acc: { label: 'Acc%', group: 'siteout' },
      }
      list = list.map((c) => (SECTIONS[c.key] ? { ...c, ...SECTIONS[c.key] } : c))

      const take = (keys) => keys.map((k) => list.find((c) => c.key === k)).filter(Boolean)

      /*
       * Both bands are ordered EXPLICITLY, not left to COLUMN_ORDER.
       *
       * None of the four Site_* keys appears in COLUMN_ORDER, so they all rank
       * last and sort to the end of the table. That is harmless while they are
       * ungrouped, and wrong the moment they carry a group: `Site_Acc` would
       * have landed at the far right while the rest of Product mix sat on the
       * left, leaving the band in two pieces - and a group’s shading and its
       * collapse control both need its columns to be contiguous.
       *
       * Adding the keys to COLUMN_ORDER would have fixed the order and moved
       * `Site_Acc` on Stock Article, which is not allowed to change. Listing
       * both runs here keeps the fix on this page.
       */
      const mixRun = take([
        'Component_Forecast_Qty',
        'Component_Actual_Qty',
        'Sales_Accuracy',
        'Site_Acc',
      ])
      // In the order asked for: Outbound, Forecast, Acc%.
      const outbound = take(['Site_Outbound_Qty', 'Site_Forecast_Qty', 'Site_Fc_Acc'])
      /*
       * The third band - 29 Nov 2026. What the shops actually used, and the
       * forecast scored against it.
       *
       * Its own run rather than columns appended to Product mix, for the reason
       * the Outbound band is its own: the page reads as what the recipes imply,
       * then what the kitchens did, then what the shops did - each band one
       * link further down the chain, each collapsible on its own. Last, because
       * it is the furthest downstream.
       */
      // PM Theoretical next to Consumption, and the Product mix score after
      // the PA one - 2 Dec 2026, on request.
      // As on Stock Article (2 Dec 2026): Consumption, Forecast / Cons acc%, Adjusted acc%.
      const shopUse = take(['Shop_Consumption', 'SA_Mix_Cons_Acc', 'SA_Mix_Adj', 'NR_Brand_Forecast_Qty', 'NR_Brand_Forecast_Cons_Acc', 'Final_Forecast_Qty', 'Final_Forecast_Acc', 'Final_Forecast_Adj_Acc'])
      const inboundRun = take(['Ingredient_Demand_Qty', 'Ingredient_Actual_Qty', 'Ingredient_Acc', 'Supply_Source'])
      // MC, its own band straight after consumption.
      const mcRun = take(['MC_Theoretical', 'SA_MC_Cons_Acc'])
      const stockRun = list.filter((c) => c.group === 'whstock')
      const moved = new Set([...mixRun, ...outbound, ...shopUse, ...inboundRun, ...mcRun, ...stockRun].map((c) => c.key))

      /*
       * The two bands go where Product mix already started, so the dimension
       * columns keep their place on the left and the Stock run stays far right.
       */
      const startsAt = list.findIndex((c) => c.group === 'fcst' && moved.has(c.key))
      const head = (startsAt === -1 ? list : list.slice(0, startsAt)).filter(
        (c) => !moved.has(c.key)
      )
      const tail = (startsAt === -1 ? [] : list.slice(startsAt)).filter((c) => !moved.has(c.key))

      // Consumption right after Product mix, as on Stock Article - 2 Dec 2026, on request.
      list = [...head, ...mixRun, ...shopUse, ...mcRun, ...inboundRun, ...outbound, ...tail, ...stockRun]
    } else {
      /*
       * Site outbound only where the warehouse half is hidden.
       *
       * On Stock Article the warehouse column is the meaningful measure and
       * this one would sit beside it answering a question nobody asked there.
       */
      /*
       * Site outbound goes, and so do both of the PA forecast’s own columns.
       *
       * `Site_Forecast_Qty` and `Site_Fc_Acc` are new on 29 Sep 2026 and belong
       * to the production pages: this page is the BOUGHT half, where the
       * warehouse forecast is the second opinion and the kitchens have nothing
       * to say. They are filtered rather than never stamped so that the server
       * keeps one code path for both pages.
       */
      list = list.filter(
        (c) =>
          c.key !== 'Site_Outbound_Qty' &&
          c.key !== 'Site_Forecast_Qty' &&
          c.key !== 'Site_Fc_Acc' &&
          /*
           * `Site_Acc` goes too, from 1 Oct 2026 on request.
           *
           * The note below records why it was left: it reached this page only
           * because the filter dropped the outbound QUANTITY and not the ratio
           * built on it, so the page showed a figure whose numerator was
           * hidden - and every row of it read as a dash, because this is the
           * bought half and no site issues these articles. Removing it was
           * already the right fix; the standing instruction not to change this
           * page is what held it back, and that instruction has now been
           * lifted for this column.
           *
           * The production pages are unaffected: this whole branch runs only
           * when `noWarehouse` is false, and those pages place `Site_Acc` in
           * their own Product mix run above.
           */
          c.key !== 'Site_Acc' &&
          /*
           * The shop-consumption band is the production pages’ own - 29 Nov
           * 2026. These articles are bought and shipped from the warehouse,
           * and the Outbound column beside them already measures that journey;
           * Oracle’s consumption would be a second measured quantity answering
           * a question this page does not ask. Filtered rather than never
           * stamped, so the server keeps one code path for both pages - the
           * same arrangement the four Site_* columns above use.
           *
           * CONSUMPTION STAYS FROM 1 DEC 2026, on request - `Shop_Consumption`
           * is no longer dropped here. The reasoning above still holds for the
           * other two: the SCORE and the PA forecast it is built on remain the
           * production pages’ own, so this page gains the measured quantity
           * without gaining a second accuracy column beside the warehouse one.
           */
          c.key !== 'PM_Forecast_PA' &&
          c.key !== 'Cons_Acc' &&
          // The production pages’ own Product mix score; here it is SA_Mix_Cons_Acc.
          c.key !== 'Mix_Cons_Acc' &&
          // Likewise their MC theoretical score; here it is SA_MC_Cons_Acc.
          c.key !== 'MC_Cons_Acc' &&
          c.key !== 'Mix_Adj' &&
          // PM Forecast adj. (usage) removed - 2 Dec 2026, on request.
          c.key !== 'PM_Forecast_L1_Adj' &&
          // PM Forecast (store) and its Consumption Acc% removed - 2 Dec 2026, on
          // request: Forecast qty is the page’s one forecast, scored against
          // consumption by Product mix Cons. Acc%.
          c.key !== 'PM_Forecast_L1' &&
          c.key !== 'SA_Cons_Acc' &&
          // PM Theoretical removed from Stock Article - 2 Dec 2026, on request:
          // Actual qty carries the same figure here (it stays on the other pages).
          c.key !== 'PM_Theoretical' &&
          /*
           * No Recipe group on Stock Article - 1 Dec 2026, on request. Off the
           * table and out of Build view; the rows fold to one per article
           * (see `visibleDims`). The production pages keep it.
           */
          c.key !== 'Recipe Group'
      )

      /*
       * Store consumption sits right after the Warehouse band - 1 Dec 2026, on
       * request ("bring store consumption next to warehouse tab"). It is not in
       * COLUMN_ORDER, so it would otherwise sort to the far right. Placed here,
       * on this page only, so the production pages keep their own order.
       */
      // With its Consumption Acc% straight after it, the band’s two columns.
      // PM Theoretical next to Consumption; the Product mix score last - 2 Dec 2026.
      // ...then the MC theoretical band straight after it (2 Dec 2026).
      const consumption = [
        'Shop_Consumption',
        'SA_Mix_Cons_Acc',
        'SA_Mix_Adj',
        'NR_Brand_Forecast_Qty',
        'NR_Brand_Forecast_Cons_Acc',
        'Final_Forecast_Qty',
        'Final_Forecast_Acc',
        'Final_Forecast_Adj_Acc',
        'MC_Theoretical',
        'SA_MC_Cons_Acc',
      ]
        .map((k) => list.find((c) => c.key === k))
        .filter(Boolean)
      if (consumption.length) {
        const rest = list.filter((c) => !consumption.includes(c))
        // Right after the PRODUCT MIX band (2 Dec 2026, on request; it was after
        // Warehouse): the end of the first run of 'fcst' columns on screen.
        let at = rest.findIndex((c) => c.group === 'fcst')
        if (at !== -1) {
          while (rest[at + 1]?.group === 'fcst') at++
          list = [...rest.slice(0, at + 1), ...consumption, ...rest.slice(at + 1)]
        }
      }

      /*
       * Actual ACC% is left exactly as Stock Article already had it.
       *
       * That column reaches this page only because the filter above drops the
       * outbound quantity and not the ratio built on it - so the page shows a
       * figure whose numerator is hidden. It is a leak, and removing the column
       * is the right fix, but this page is under a standing instruction not to
       * change, so the 29 Sep 2026 work is held off it instead: `siteAcc` keeps
       * the old ratio here, the fold does not re-derive it, and the totals cell
       * stays empty rather than gaining the new weighted score.
       */
    }

    if (actionView === 'supply') {
      const supplyGroups = new Set(['fcst', 'shopuse', 'ffcast', 'mctheo'])
      if (noWarehouse) supplyGroups.add('siteout')
      list = list.filter((c) => !c.group || supplyGroups.has(c.group))
    }
    if (noWarehouse && actionView === 'order') {
      const orderGroups = new Set(['fcst', 'inbound', 'ffcast', 'shopuse'])
      list = list.filter((c) => !c.group || orderGroups.has(c.group))
    }

    return list
  }, [future, stockDetail, noWarehouse, isAdmin, actionView])

  /*
   * What the CSV holds.
   *
   * The table tells us the columns it is showing and the rows left after its
   * search box; the download is that, not the full set behind it. Someone who
   * ticks six columns out of twelve and downloads twelve has not exported the
   * view they built. Falls back to everything until the table has reported —
   * which is before the button can be clicked.
   */


  const groups = useMemo(() => new Set(focused.map((r) => r['Recipe Group'])).size, [focused])

  const units = useMemo(() => [...new Set(focused.map((r) => r.BU).filter(Boolean))], [focused])

  if (error) return <ErrorBanner error={error} onRetry={reload} />

  return (
    /*
     * The Stock Article restyle is scoped to this class, exactly as the
     * Overview’s is to `.ovr`. `.scroll` is a spaced flex column and this
     * div becomes its only child, so the class reproduces that column.
     */
    <div className="cmp">
      {/*
        * Said on the page rather than in a handover note, because this is the
        * page people order from and the gap is not visible in the figures.
        *
        * FM has no forecast model, so nothing here covers it — and it draws on
        * the same warehouse stock: 166 raw articles shared with these brands,
        * some of them almost entirely FM’s (eggs read 26,172 here against
        * 497,672 actually issued). A quantity that is 5% of the truth looks
        * exactly like one that is right.
        */}
      <FmNotice detail />

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div className="nso__tabs">
          <button className={`nso__tab${actionView === 'order' ? ' nso__tab--on' : ''}`} onClick={() => setActionView('order')}>To Order</button>
          <button className={`nso__tab${actionView === 'supply' ? ' nso__tab--on' : ''}`} onClick={() => setActionView('supply')}>To Supply</button>
        </div>
      </div>

      <div className="metrics">
        {/*
          * The Outbound card was removed on 30 Sep 2026, on request.
          *
          * The figure itself is untouched - `summary.consumed` still feeds the
          * Outbound column, the Outbound vs forecast card beside it and the
          * accuracy scoring. Only this summary tile is gone.
          */}
        {/*
          * No accuracy on a window that has not happened.
          *
          * Nothing has been issued against a future requirement, so the card
          * reads 0.0% — which looks like a catastrophic forecast rather than an
          * absence of evidence. The columns it summarises are already dropped
          * for a future window; the card was the piece left behind.
          */}
        {/*
          * Kept on the Production page, unlike the two warehouse cards it sits
          * between.
          *
          * It was gated with them on 27 Sep 2026 and should not have been: it
          * scores the RECIPE side, Component forecast against Component actual,
          * and never reads an outbound figure. That is exactly the question a
          * prep step or a prepared article can answer — the warehouse cards are
          * the ones with nothing to measure here.
          */}
        {!future && (
          <MetricCard
            label="Product mix accuracy"
            calc="card-product-mix,component-forecast,outbound"
            hint="ACC%: the simple average of the recipe articles’ 1 − |Forecast − Actual| ÷ Actual (each article counts once, scores floored at 0%) - the ACC% column’s total. Underneath, how many articles were over- and under-forecast."
            accent={summary.mixRatio === null ? 'slate' : summary.mixRatio >= 0.9 ? 'green' : 'amber'}
            progress={summary.mixRatio === null ? 0 : Math.max(0, Math.min(1, summary.mixRatio))}
            loading={busy}
            value={summary.mixRatio === null ? '–' : fmtPct(summary.mixRatio, 1)}
            foot={
              summary.overall === null ? (
                /*
                 * Which of the two reasons it actually is.
                 *
                 * It said "nothing has sold" whatever the cause, so a view of
                 * raw articles - none of which have a recipe to explode, and
                 * most of what the warehouse ships - was told the shops had
                 * sold nothing. Phrased like the warehouse card beside it,
                 * which has the same shape of answer.
                 */
                summary.recipeRows ? (
                  'Nothing has sold in this window yet'
                ) : (
                  'Needs a recipe article to compare against'
                )
              ) : (
                <>
                  Simple average · {fmtInt(summary.mixArticles)} scored
                  <br />
                  {fmtInt(summary.mixOver)} over · {fmtInt(summary.mixUnder)} under
                </>
              )
            }
          />
        )}
        {/*
          * The Fulfilment accuracy card was removed on 30 Sep 2026, on request.
          *
          * Its figure has not gone anywhere: it is the total of the Acc% column
          * under Outbound forecast, computed by the same `siteAccTotal`, so the
          * table still answers the question the card answered. What went is the
          * headline, which sat beside Product mix accuracy and invited the two
          * to be read as one score when they judge different forecasts.
          */}
        {/*
          * The other forecast, scored the same way.
          *
          * Beside the recipe accuracy rather than instead of it: the two are
          * measured over different sets of articles — one needs a recipe, the
          * other needs six months of warehouse history — so neither is a
          * substitute for the other, and where they disagree is the finding.
          */}
        {/*
          * Volume accuracy leads; the article average sits under it.
          *
          * The two describe the same forecast and disagree by around twenty
          * points — 79.1% against 55.6% on the same August window — because
          * the article average weights every line equally. Measured across
          * April-August: the top tenth of articles by volume carry 82% of
          * everything the warehouse ships and score 82.3%, while the bottom
          * half carry 0.3% of the volume and score 49.4%. Leading with the
          * equal-weighted figure therefore answered a question nobody was
          * asking — how did the typical *line* do — in the place people read
          * for how the *orders* did.
          *
          * Both stay on the card. Where they diverge is the finding: a wide
          * gap means the long tail is being missed while the volume is fine,
          * which is a different problem from the volume itself being wrong.
          */}
        {!future && !noWarehouse && (
          <MetricCard
            label="Warehouse accuracy"
            calc="card-warehouse,wh-forecast,outbound"
            hint="How close the WH forecast was to what shipped, weighted by volume: 1 − |Forecast − Outbound| ÷ the larger of the two."
            accent={
              summary.whOverallByVolume === null
                ? 'slate'
                : summary.whOverallByVolume >= 0.9
                  ? 'green'
                  : 'amber'
            }
            progress={summary.whOverallByVolume ?? 0}
            loading={busy}
            value={
              summary.whOverallByVolume === null ? '–' : fmtPct(summary.whOverallByVolume, 1)
            }
            foot={
              summary.whOverall === null ? (
                'Needs warehouse history to compare against'
              ) : (
                <>Volume weighted · {fmtInt(summary.whMeasured)} scored</>
              )
            }
          />
        )}

        {/*
          * The `New` column, for the whole of what the table is showing.
          *
          * Outbound over forecast, summed then divided. It answers a question
          * the card above it cannot: WH accuracy is capped at 100% and loses
          * the direction of the error, so a warehouse issuing half again what
          * was predicted and one issuing a third less can score alike. Here
          * over 100% means more went out than was forecast, under 100% means
          * less.
          *
          * Both directions are a miss, so the accent is green only near 100%
          * and amber either side — unlike accuracy, higher is NOT better.
          */}
        {!future && !noWarehouse && (
          <MetricCard
            label="Outbound vs forecast"
            calc="wh-forecast,outbound"
            hint="Outbound ÷ WH forecast. Over 100% shipped more than forecast — higher is not better."
            accent={
              summary.newRatio === null
                ? 'slate'
                : Math.abs(summary.newRatio - 1) <= 0.1
                  ? 'green'
                  : 'amber'
            }
            /* Clamped: a ratio of 1.5 would otherwise run the bar off its track. */
            progress={summary.newRatio === null ? 0 : Math.min(1, summary.newRatio)}
            loading={busy}
            value={summary.newRatio === null ? '–' : fmtPct(summary.newRatio, 1)}
            foot={
              summary.newRatio === null ? (
                'Needs a forecast and an outbound figure on the same article'
              ) : (
                <>
                  {fmtQty(summary.newOut)} out vs {fmtQty(summary.newFc)} forecast
                  <br />
                  {/* Says what the figure IS, because it is now an average of
                      articles rather than one big division. */}
                  average of {fmtInt(summary.newScored)} articles ·{' '}
                  {summary.newRatio >= 1 ? 'more shipped than forecast' : 'less shipped than forecast'}
                </>
              )
            }
          />
        )}

        {!future && (
          <MetricCard
            label="Final Forecast Acc%"
            calc="final-forecast"
            hint="Volume-weighted accuracy of the Final Forecast column: 1 - |Forecast - Actual| / max(Forecast, Actual), weighted by the larger of forecast and actual."
            accent={
              summary.ffAcc === null
                ? 'slate'
                : summary.ffAcc >= 0.9
                  ? 'green'
                  : 'amber'
            }
            progress={summary.ffAcc ?? 0}
            loading={busy}
            value={summary.ffAcc === null ? '–' : fmtPct(summary.ffAcc, 1)}
            foot={
              summary.ffAcc === null
                ? 'Needs a final forecast and actuals to compare'
                : <>Volume weighted &middot; {fmtInt(summary.ffScored)} rows scored</>
            }
          />
        )}

        {/*
          * Counted over what the table is showing, like every other card here.
          *
          * This one read `rows` while its own foot read the narrowed set, so a
          * search for one article produced "1,860" above "1 recipe groups" -
          * two answers to the same question in one card. The population is
          * still reported, in the place that belongs to it: the panel heading
          * below says how many rows there are and how many the search matched.
          */}
        <MetricCard
          label="Articles"
          calc="article-counts"
          hint="Distinct articles in this view, and the recipe groups they come from."
          accent="slate"
          progress={0.72}
          loading={busy}
          value={fmtInt(articleCount)}
          foot={`${fmtInt(groups)} recipe group${groups === 1 ? '' : 's'}`}
        />
        <MetricCard
          label="Largest requirement"
          calc="article-counts,component-forecast"
          hint="The article the forecast asks for most of, in its own base unit."
          accent="green"
          progress={1}
          loading={busy}
          textValue
          value={top?.Item ?? '–'}
          foot={top ? `${fmtInt(top.Component_Forecast_Qty)} ${top.BU}` : undefined}
        />

      </div>

      {stockDetail && !noWarehouse && actionView === 'order' && (
        <ReplenishmentPlanning rows={priced} filters={filters} busy={busy} />
      )}
      {stockDetail && !noWarehouse && actionView === 'order' && (
        <PurchaseRequest filters={filters} ready={ready} />
      )}

      {actionView === 'supply' && !noWarehouse && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 8 }}>
          <div className="nso__tabs">
            <button className={`nso__tab${supplyView === 'brand' ? ' nso__tab--on' : ''}`} onClick={() => setSupplyView('brand')}>By Brand</button>
            <button className={`nso__tab${supplyView === 'site' ? ' nso__tab--on' : ''}`} onClick={() => setSupplyView('site')}>By Production Site</button>
          </div>
        </div>
      )}

      {!(actionView === 'supply' && !noWarehouse && supplyView === 'site') ? <Panel
        calc="component-forecast,component-actual,acc-pct,wh-forecast,outbound,wh-acc,sales-acc,supply,site-outbound,site-acc,prod-source,prod-type,store-soh,store-negative,store-cover,store-dtl,wh-soh,variance,article-usage"
        /*
         * On the PANEL, not on the table inside it.
         *
         * The table’s own `busy` only fires once the table renders - and on a
         * first load it does not render at all, the skeleton stands in its
         * place. So the page showed a grey box with nothing saying it was
         * loading, which is the case this was meant to cover. The panel wraps
         * both branches, so one indicator serves the first load and every
         * reload after it.
         */
        busy={busy}
        title="Article detail"
        count={busy ? undefined : `${tableRows.length.toLocaleString()} rows`}
        sub="What the forecast implies you need, beside what actually left the warehouse"
        /*
         * Said on the page, not only in a code comment, because the number it
         * warns about is one a reader would otherwise compute wrongly: the same
         * prep step is listed here and on the other production page.
         */
        note={
          prepShared
            ? 'Prep steps appear on both Production and Swish Bakery — they carry no article number, so nothing says which site makes them. Do not add the two pages’ prep totals together.'
            : undefined
        }
        flush
        fill
        tools={
          <>
          {/*
            * Put the stock-rule rows aside, or look at only them.
            *
            * About four rows in five meet the `2 x forecast <= Store SOH`
            * condition and score 100% without the forecast being measured at
            * all, so a reader judging forecast quality is mostly reading rows
            * that say nothing about it. The dot on the cell marks them one at a
            * time; this takes them out of the table in one go.
            *
            * Hidden on a future window, where nothing is scored and every
            * choice would return the same rows.
            */}
          {/*
            * ...and not where the warehouse columns are gone.
            *
            * The slicer sorts rows by whether their WH ACC% was earned or
            * handed to them by the stock rule. With no WH ACC% column on the
            * page there is no score to sort, so every choice returns the same
            * rows - and the two it offers name a column the reader cannot see.
            */}
          {!future ? (
            <label className="tgroup">
              <span title="Product mix Cons. Acc% with or without the articles that had negative consumption in at least one branch. Only the Product mix score and its total change; every quantity on the page stays as it is.">
                Negative consumption
              </span>
              <select value={negMode} onChange={(e) => setNegMode(e.target.value)}>
                <option value="include">Include all articles</option>
                <option value="exclude">Exclude articles with negative consumption</option>
                <option value="only">Show only negative consumption articles</option>
              </select>
            </label>
          ) : null}
          {!future && stockDetail && !noWarehouse ? (
            <label className="tgroup">
              <span title="WH ACC% of 100% can mean the forecast was right, or that the shops were already stocked. This separates the two.">
                Scoring
              </span>
              <select value={covered ?? ''} onChange={(e) => setCovered(e.target.value || null)}>
                <option value="">All rows</option>
                <option value="scored">Measured only (exclude stock-covered)</option>
                <option value="stock">Stock-covered 100% only</option>
              </select>
            </label>
          ) : null}
          {/*
            * The answer to "this article is missing".
            *
            * The search box beside it filters the rows on screen, which cannot
            * tell a reader why something is not there. This looks the article up
            * whether or not the page shows it, and says which of the reasons
            * applies — so the question gets settled here instead of by email.
            */}
          <button
            type="button"
            className="btn"
            onClick={() => setFinding(true)}
            title="Check whether any article is in the forecast, and see its twelve-month history"
          >
            Find an article
          </button>
          <button
            type="button"
            className="btn"
            disabled={!rows.length}
            onClick={() =>
              downloadCsv(
                exportName,
                view?.rows ?? priced,
                view?.columns ?? columns.map(({ key, label }) => ({ key, label }))
              )
            }
          >
            <IconDownload size={12} />
            CSV
          </button>
          </>
        }
      >
        {/*
          * The skeleton only before there is anything to show.
          *
          * Swapping the whole table out on every refresh unmounted it, and with
          * it went the search box, the sort and the page you were on — type an
          * article name, change the date, and the table came back showing
          * everything. The search is a question about the data, not about one
          * particular load of it.
          */}
        {excludeNeg && !future ? (
          <details className="muted" style={{ padding: '6px 12px', fontSize: 12 }}>
            <summary>
              {negSummary.list.length
                ? `Product mix Cons. Acc% excludes ${negSummary.list.length} brand + article pairs with negative consumption in ${negSummary.branches} branch${negSummary.branches === 1 ? '' : 'es'} - forecast ${fmtQty(negSummary.fc)} and consumption ${fmtQty(negSummary.cons)} set aside (every branch of the brand, that month). Quantities in the table are unchanged. Show list`
                : 'No article on this page had negative consumption in any branch in this window, so nothing is excluded.'}
            </summary>
            {negSummary.list.length ? (
              <table style={{ marginTop: 6, borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={{ textAlign: 'left', paddingRight: 12 }}>Brand</th>
                    <th style={{ textAlign: 'left', paddingRight: 12 }}>Article</th>
                    <th style={{ textAlign: 'left', paddingRight: 12 }}>Description</th>
                    <th style={{ textAlign: 'left', paddingRight: 12 }}>Month</th>
                    <th style={{ textAlign: 'left', paddingRight: 12 }}>Branch (negative)</th>
                    <th style={{ textAlign: 'right' }}>Qty</th>
                  </tr>
                </thead>
                <tbody>
                  {negSummary.list.flatMap((x) =>
                    x.caught.map((c, i) => (
                      <tr key={`${x.brand}|${x.article}|${c.month}|${c.code}`}>
                        <td style={{ paddingRight: 12 }}>{i ? '' : x.brand}</td>
                        <td style={{ paddingRight: 12 }}>{i ? '' : x.article}</td>
                        <td style={{ paddingRight: 12 }}>{i ? '' : x.name}</td>
                        <td style={{ paddingRight: 12 }}>{String(c.month).slice(0, 7)}</td>
                        <td style={{ paddingRight: 12 }}>
                          {c.name} ({c.code})
                        </td>
                        <td style={{ textAlign: 'right' }}>{fmtQty(c.qty)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : null}
          </details>
        ) : null}
        {busy && !rows.length ? (
          <div style={{ padding: 16 }}>
            <ChartSkeleton height={420} />
          </div>
        ) : (
          <DataTable
            columns={columns}
            rows={tableRows}
            totals
            initialSort={{ key: 'Component_Forecast_Qty', dir: 'desc' }}
            searchPlaceholder="Search article or group…"
            // Type three letters and pick the article, rather than typing
            // enough of its name to be sure you have the right one.
            suggest={{ label: 'Item', code: 'Item No.' }}
            tableId="component-detail-v2"
            /*
             * Any shaded section can be put away, same as Replenishment
             * Planning. Safe without an opt-out here because the columns that
             * identify a row - Recipe, Article, Type, Unit, Article No. - carry
             * no group at all, so no collapse can reach them.
             */
            collapsibleGroups
            /*
             * Freeze is offered on every page, from 5 Nov 2026.
             *
             * It used to be `!noWarehouse`, on the reasoning that dropping the
             * warehouse and variance groups left about fifteen fewer columns
             * and a table narrow enough never to scroll sideways - so there was
             * nothing for a pinned column to hold still against.
             *
             * That stopped being true as columns were added back: Prod_Source,
             * then Transaction Type and Path, then Transfer Status. Production
             * and Swish Bakery scroll sideways again, and Recipe and Article
             * scroll away with everything else, which is exactly the case the
             * control exists for. Asked for on 5 Nov 2026.
             *
             * Harmless where it is not needed. The default is no frozen column,
             * so nothing turns sticky until a reader picks one.
             */
            freezable
            onColumnsChange={setHiddenCols}
            onViewChange={setView}
            onRowClick={(row) => setUsage(row)}
            /*
              * The table scrolls inside itself, from 16 Sep 2026.
              *
              * It used to grow to whatever its page of rows needed. At the
              * default fifty rows that is about 1,800px of table, and every one
              * of those pixels sat between this table and the Replenishment
              * Planning table below it - so reaching the second table meant
              * scrolling the whole of the first, past rows nobody was reading.
              *
              * Capped instead, with its own scrollbar. Nothing about the table
              * changes: same rows, same page size, same sort, search, grouping
              * and totals, and the header stays stuck to the top of its own
              * scroll area so the columns are still labelled wherever you are
              * in it. 620px is roughly seventeen rows, which is enough to read
              * a band of articles without the page itself moving.
              *
              * `fill` is what has to go rather than be tuned: it makes the
              * table a flex item that grows to its content, and `maxHeight`
              * is only honoured when it is off.
              */
            maxHeight={620}
            groups={{
              /*
                * The production pages get their own text - 30 Sep 2026.
                *
                * `HELP.fcst` describes Stock Article’s columns: "Forecast qty",
                * "Actual qty", and an ACC% with nothing else beside it. On these
                * pages the same columns are renamed PM Forecast and PM Actual
                * and a fourth one sits with them, so the panel was explaining
                * three columns that are not on screen under headings that are.
                * Reported with a screenshot of exactly that.
                */
              fcst: {
                label: 'Product mix',
                help: noWarehouse ? HELP.fcstProduction : HELP.fcst,
              },
              /*
                * The measured half, on the production pages only - 29 Sep 2026.
                *
                * Product mix above is what the RECIPES imply; this is what the
                * kitchens actually issued and the forecast built from that
                * history. Two bands rather than one long run, so the two methods
                * can be read against each other and either can be collapsed.
                *
                * Only where the warehouse half is hidden. Stock Article has its
                * own Warehouse band for the same purpose and none of these
                * columns.
                */
              ...(noWarehouse
                ? { siteout: { label: 'Outbound forecast', help: HELP.siteout } }
                : {}),
              /*
                * The third link in the chain - 29 Nov 2026.
                *
                * Product mix is what the recipes imply, Outbound forecast is
                * what the kitchens issued, and this is what the shops actually
                * used. Production pages only: on Stock Article the warehouse
                * band already measures the journey these articles take.
                */
              /*
               * On Stock Article too from 1 Dec 2026, on request - the band
               * carries only `Consumption` there, since the score and its PA
               * basis stay filtered out, so the heading gives that one column
               * a home and a collapse control rather than leaving it ungrouped
               * and therefore permanently on screen.
               */
              ffcast: { label: 'Forecast' },
              inbound: { label: 'Ingredient demand' },
              shopuse: { label: 'Shop consumption', help: HELP.shopuse },
              mctheo: { label: 'MC', help: HELP.mctheo },
              ...(noWarehouse ? {} : { wh: { label: 'Warehouse', help: HELP.wh } }),
              /*
                * The two comparisons and their score, given a heading of their
                * own on 26 Sep 2026 so the section can be collapsed.
                *
                * They were ungrouped, which meant permanently on screen: the
                * collapse control works per shaded group, and a column with no
                * group belongs to none. Grouping them is what makes them
                * optional, and they read as a set anyway - both variances and
                * the score derived from the second one.
                */
              ...(noWarehouse ? {} : { variance: { label: 'Variance', help: HELP.variance } }),
              /*
                * "Stock", renamed 16 Sep 2026.
                *
                * It was "Warehouse stock" while every column under it was the
                * warehouse’s. Store SOH now sits in the same run, so the
                * heading has to cover both sides - and each column’s own
                * tooltip says which side it describes, which is where that
                * distinction belongs rather than in a heading nobody can fit
                * it into.
                */
              ...(stockDetail ? { whstock: { label: 'Stock', help: HELP.whstock } } : {}),
              ...(STORE_COLUMNS_ON && stockDetail
                ? {
                    stock: { label: 'Store inventory', help: HELP.stock },
                    ...(REPL_COLUMNS_ON
                      ? { repl: { label: 'Replenishment', help: HELP.repl } }
                      : {}),
                  }
                : {}),
            }}
          />
        )}
      </Panel> : null}
      {actionView === 'supply' && !noWarehouse && supplyView === 'site' && (() => {
        const filtered = siteFilter === 'all' ? siteDemandRows.bySite : siteDemandRows.bySite.filter((r) => r.site === siteFilter)
        return (
        <Panel
          calc="site-demand"
          busy={busy}
          title={<>Supply by Production Site <select
            value={siteFilter}
            onChange={(e) => setSiteFilter(e.target.value)}
            style={{ marginLeft: 12, padding: '4px 8px', fontSize: 14, fontWeight: 500, borderRadius: 6, border: '2px solid var(--accent, #2563eb)', background: 'var(--bg-card, #fff)', color: 'var(--fg, #1a1a1a)', cursor: 'pointer' }}
          >
            <option value="all">All Sites</option>
            <option value="Central Kitchen / CPU">Central Kitchen / CPU</option>
            <option value="Bakery">Bakery</option>
          </select></>}
        >
          <DataTable
            rows={filtered}
            columns={[
              { key: 'article', label: 'Item No.', strong: true, pin: true },
              { key: 'name', label: 'Article', pin: true },
              { key: 'nodeType', label: 'Node Type' },
              { key: 'bu', label: 'Unit' },
              { key: 'site', label: 'Site' },
              { key: 'forecast', label: 'Forecast', num: true, group: 'fcst', total: 'sum', render: (v) => v == null ? '–' : fmtQty(v), renderTotal: fmtQty },
              { key: 'actual', label: 'PM Actual', num: true, group: 'shopuse', total: 'sum', render: (v) => v == null ? '–' : fmtQty(v), renderTotal: fmtQty },
              { key: 'acc', label: 'Acc%', num: true, group: 'variance', render: (v) => v == null ? '–' : fmtPct(v, 1), total: (list) => {
                let wSum = 0, cSum = 0
                for (const r of list) {
                  if (r?.acc == null) continue
                  const w = Math.max(r.forecast ?? 0, r.actual ?? 0)
                  if (!(w > 0)) continue
                  wSum += r.acc * w
                  cSum += w
                }
                return cSum > 0 ? wSum / cSum : null
              }, renderTotal: (v) => v == null ? '–' : fmtPct(v, 1) },
            ]}
            totals
            initialSort={{ key: 'forecast', dir: 'desc' }}
            searchPlaceholder="Search article or group…"
            suggest={{ label: 'name', code: 'article' }}
            tableId="site-demand-by-site"
            groups={{ fcst: '', shopuse: '', variance: '' }}
          />
        </Panel>
        )
      })()}
      {noWarehouse && (
        <PrepareProductionPlan filters={filters} ready={ready} />
      )}
      {/* ReplenishmentPlanning and PurchaseRequest moved above the main table, in To Order view */}
      {/*
        * One card per unit, three of them, none of them scrolling.
        *
        * These were a single panel holding every unit in a scrolling list, which
        * put the second unit below the fold and the rest out of sight entirely —
        * a ranking nobody scrolls is a ranking nobody reads. Three cards share
        * the column height evenly, so all three are visible at once and the last
        * one ends level with the table beside it.
        *
        * Kilograms and "each" share no axis, so each card draws its bars against
        * its own leader and never across units. Any unit past the third is still
        * in the table on the left, and the note under the stack says so rather
        * than letting it disappear.
        */}
      {/* Under the table it filters, because it is read after the table:
          you look at the figures, then decide which end to work on. */}
      {/*
        * Two rows of bands, under the table they filter.
        *
        * Each counts against what the other is already showing, so the numbers
        * describe the rows you would actually get rather than the whole table —
        * pick a poor warehouse band and the forecast counts beside it narrow to
        * match. Selecting one in each asks for the intersection, which is where
        * the interesting articles are.
        */}
      {!busy && !future && (
        <div className="bandstack">
          {/*
            * The warehouse band goes with the warehouse columns.
            *
            * On the Production page it read 889 of 896 articles "Not scored",
            * which is not a distribution - it is the page saying the warehouse
            * never ships these, once per article.
            */}
          {noWarehouse ? null : (
            <BandChart
              label="WH ACC%"
              bands={BANDS}
              counts={bandCounts}
              active={band}
              total={grouped.length}
              onPick={(k) => setBand(band === k ? null : k)}
            />
          )}
          <BandChart
            label="ACC%"
            bands={RATIO_BANDS}
            counts={fcstBandCounts}
            split={fcstBandSplit}
            active={fcstBand}
            total={grouped.length}
            onPick={(k) => setFcstBand(fcstBand === k ? null : k)}
          />
          <BandChart
            label="FORECAST / CONS ACC%"
            bands={RATIO_BANDS}
            counts={consBandCounts}
            split={consBandSplit}
            active={consBand}
            total={grouped.length}
            onPick={(k) => setConsBand(consBand === k ? null : k)}
          />
          {(band || fcstBand || consBand) && (
            <span className="bands__note">
              Showing {fmtInt(banded.length)} of {fmtInt(grouped.length)} — the CSV and the totals
              row follow this selection.
            </span>
          )}
        </div>
      )}

      <div className="unitrow" style={{ '--cards': busy ? 3 : Math.min(3, Math.max(1, facets.length)) }}>
        {busy ? (
          <>
            <ChartSkeleton height={150} />
            <ChartSkeleton height={150} />
            <ChartSkeleton height={150} />
          </>
        ) : facets.length === 0 ? (
          <Panel calc="top-by-unit,component-forecast" title="Top components by unit">
            <Empty />
          </Panel>
        ) : (
          <>
            {facets.slice(0, 3).map((facet) => (
              <Panel
                key={facet.unit}
                title={`Top by ${facet.unit.toLowerCase()}`}
                calc="top-by-unit,component-forecast"
                sub={`${fmtInt(facet.total)} across ${fmtInt(facet.count)} component${
                  facet.count === 1 ? '' : 's'
                } · bars compare within this unit`}
              >
                <ol className="units__list">
                  {facet.rows.map((r) => (
                    <li className="units__row" key={r.Item}>
                      <span className="units__item" title={r.Item}>
                        {r.Item}
                      </span>
                      <span className="units__track" aria-hidden="true">
                        <span
                          className="units__fill"
                          style={{
                            width: `${
                              facet.leader
                                ? Math.max(2, (r.Component_Forecast_Qty / facet.leader) * 100)
                                : 0
                            }%`,
                          }}
                        />
                      </span>
                      <span className="units__value">{fmtInt(r.Component_Forecast_Qty)}</span>
                    </li>
                  ))}
                </ol>
              </Panel>
            ))}
          </>
        )}
      </div>
      {!busy && facets.length > 3 && (
        <p className="unitcol__more">
          {facets.length - 3} further unit{facets.length - 3 === 1 ? '' : 's'} (
          {facets.slice(3).map((f) => f.unit).join(', ')}) — in the table above.
        </p>
      )}

      {finding && <ArticleFinder onClose={() => setFinding(false)} />}

      {usage && (
        <ArticleUsage
          article={usage}
          filters={filters}
          onClose={() => setUsage(null)}
        />
      )}
    </div>
  )
}
