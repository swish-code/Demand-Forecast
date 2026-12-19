import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, fmtDate, setRequestPage } from './api.js'
import { useData } from './useData.js'
import { SideNav } from './components/SideNav.jsx'
import { FilterBar, SLICERS } from './components/FilterBar.jsx'
/*
 * The small-screen chrome. Rendered at every width and hidden by CSS above
 * 640px, so a rotation cannot unmount it and lose the filter selection - see
 * the header of MobileChrome.jsx.
 */
import { MobileFilters, MobileNav } from './components/MobileChrome.jsx'
import { ErrorBanner, InfoBanner } from './components/ui.jsx'
import { CalcInspector } from './components/CalcInspector.jsx'
import { GuideProduction } from './components/GuideProduction.jsx'
import {
  IconSummary,
  IconProduct,
  IconComponent,
  IconPlan,
  IconUsers,
  IconWarehouse,
  IconInsight,
  IconInfo,
  IconKitchen,
  IconBakery,
  IconFactory,
  IconUnknown,
  IconGuide,
  IconShield,
  IconCalendar,
  IconBox,
} from './components/Icons.jsx'
import { PageLoader } from './components/PageLoader.jsx'
import { ThemeToggle } from './components/ThemeToggle.jsx'
/*
 * The pages are fetched when they are opened, not when the app starts.
 *
 * Everything was in one file: 743 kB of JavaScript, most of it the charting
 * library, which every visitor downloaded and parsed before the Overview could
 * paint — including the charts on four pages they had not opened and the admin
 * screens most of them cannot see at all.
 *
 * Named exports, so each import is mapped to the default shape lazy() expects.
 */
const lazyPage = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })))

const ForecastSummary = lazyPage(() => import('./pages/ForecastSummary.jsx'), 'ForecastSummary')
const ProductLevel = lazyPage(() => import('./pages/ProductLevel.jsx'), 'ProductLevel')
const ComponentLevel = lazyPage(() => import('./pages/ComponentLevel.jsx'), 'ComponentLevel')
const Procurement = lazyPage(() => import('./pages/Procurement.jsx'), 'Procurement')
const NewStore = lazyPage(() => import('./pages/NewStore.jsx'), 'NewStore')
const ConsumptionVariance = lazyPage(
  () => import('./pages/ConsumptionVariance.jsx'),
  'ConsumptionVariance'
)
const MonthlyMcAnalysis = lazyPage(() => import('./pages/MonthlyMcAnalysis.jsx'), 'MonthlyMcAnalysis')
const WarehouseInsights = lazyPage(
  () => import('./pages/WarehouseInsights.jsx'),
  'WarehouseInsights'
)
const WarehouseAnalysis = lazyPage(
  () => import('./pages/WarehouseAnalysis.jsx'),
  'WarehouseAnalysis'
)
const ProductionPlan = lazyPage(() => import('./pages/ProductionPlan.jsx'), 'ProductionPlan')
// Store Supply & Forecast - 3 Dec 2026.
const StoreSupply = lazyPage(() => import('./pages/StoreSupply.jsx'), 'StoreSupply')
// Prepare Production Plan - 6 Dec 2026.
const PrepareProductionPlan = lazyPage(() => import('./pages/PrepareProductionPlan.jsx'), 'PrepareProductionPlan')
const SupplierPreview = lazyPage(() => import('./pages/SupplierPreview.jsx'), 'SupplierPreview')
const YearOutput = lazyPage(() => import('./pages/YearOutput.jsx'), 'YearOutput')
const Admin = lazyPage(() => import('./pages/Admin.jsx'), 'Admin')
const SalesPlan = lazyPage(() => import('./pages/SalesPlan.jsx'), 'SalesPlan')
const Guide = lazyPage(() => import('./pages/Guide.jsx'), 'Guide')

/** One entry per report page: rail label, rail kicker, blurb and slicers. */
/*
 * The production-source pages.
 *
 * Kept behind a flag rather than added and removed: they were switched off once
 * already while the classification was being validated, and two questions
 * behind them are still open - the CK/CPU split is unconfirmed by the business,
 * and the Unclassified articles have no agreed route yet. One line turns them
 * off again without touching anything they depend on.
 */
const PRODUCTION_SOURCE_PAGES_ON = true

/*
 * May the per-site pages show RAW articles? - 30 Sep 2026.
 *
 * A FLAG because this was switched on, off and on again within a few minutes,
 * and each round trip meant editing four page configs and three blurbs by hand.
 * One word changes it now.
 *
 * WHAT IT ACTUALLY CONTROLS
 *
 * Only whether the recipe explosion may return RAW rows for these pages. It is
 * not what defines them: `lockProdSource` is, and `withProductionSource`
 * filters every row to the site on the server, so the population stays correct
 * either way.
 *
 * ON  - a raw article the site handles carries its Product mix forecast.
 *       `TOMATO FRESH` 103000122 is the case that prompted it: measured over
 *       1-30 Sep 2026, nothing with the lock in place and 11,326.9 units
 *       without it, because the explosion never returned a RAW row and the
 *       article arrived only through the site-outbound path with nothing to put
 *       in PM Forecast.
 * OFF - PREP and PA only. The made-in-house half, and raw articles the site
 *       issues do not appear at all. Set this to false and also reword the
 *       three blurbs below, which say "Articles ... produces and issues".
 *
 * The Prod. type slicer is untouched either way, so a reader can always narrow
 * to the made-in-house half themselves.
 *
 * Scope, from 30 Sep 2026: the Yelo Factory and Unclassified only. Production
 * and Swish Bakery were asked to show PA and PREP alone, so they carry their
 * own `lockNodeTypes` and this flag no longer reaches them.
 */
const RAW_ON_SITE_PAGES = true

/*
 * The Yelo Factory page - kept ON.
 *
 * Switched off and straight back on on 30 Sep 2026. The flag is left in place
 * because it is now the cheap way to do it: the id `src-factory` is what page
 * grants, saved column choices and the department rules are keyed on, so the
 * entry has to survive either way, and flipping one word beats editing the
 * entry twice.
 *
 * WORTH KNOWING BEFORE IT IS EVER TURNED OFF
 *
 * The `YELO Factory` DEPARTMENT is granted exactly this page and nothing else
 * (see DEPARTMENT_PAGES). With the page off, an account in that department
 * signs in to an EMPTY RAIL - the same failure `adminOnly` caused before these
 * pages were opened up. Grant those accounts another page first, or leave this
 * on.
 *
 * The page's all-destination Outbound rule lives in the API - see
 * `withSiteOutbound` - and is what makes this page's figures correct: every
 * Yelo Factory article sends 100% of its output to non-brand destinations, so a
 * brand-scoped total shows nothing at all.
 */
const YELO_FACTORY_PAGE_ON = true

/*
 * The Unclassified page - OFF, temporarily, from 1 Oct 2026.
 *
 * Switched off on request rather than deleted, the same way the combined
 * Production page is: the page, its rules and its department wiring all stay
 * intact, so turning it back on is this one word. It was already admin-only
 * while the classification was being validated, so no account loses a tab it
 * was using.
 */
const UNCLASSIFIED_PAGE_ON = false



/*
 * The Production page, off temporarily - 30 Sep 2026, on request.
 *
 * It is the combined view: every production source in one table. The four
 * per-site pages carved out of it stay on, and they cover the same articles
 * between them, so nothing is unreachable while this is off.
 *
 * Off by FLAG rather than by deleting the entry, exactly as the source pages
 * were when they were switched off during validation. The id `madeinhouse` is
 * what page grants, saved column choices and the department rules are keyed on,
 * so the entry has to survive: set this back to true and the page returns with
 * every grant and every saved Build view intact.
 *
 * Nothing on the server was touched. `madeinhouse` stays in COMPONENT_PAGES and
 * in PAGE_IDS, so an account that still carries an explicit grant for it is not
 * quietly broken - it simply has no tab until this comes back.
 */
const PRODUCTION_PAGE_ON = false

/*
 * The pages that carry the production guide panel.
 *
 * Listed by id rather than tested on `noWarehouse`, because that flag is a
 * property of the page component and this is a property of the rail.
 */
const PRODUCTION_PAGES = new Set(['madeinhouse', 'src-ck', 'src-bakery', 'src-factory', 'src-none'])

/*
 * Pages whose slicers sit on the page name's own line.
 *
 * Asked for on 1 Oct 2026, and scoped to these two by request. It is also the
 * only place it works: both offer four slicers, where Stock Article offers
 * eight and the production pages six. A page added here that carries more will
 * push its own name off the edge.
 */
const INLINE_SLICER_PAGES = new Set(['summary', 'product'])

const PAGES = [
  {
    id: 'summary',
    label: 'Overview',
    kicker: 'How we are tracking',
    blurb: 'Actual against forecast across the selected period',
    Icon: IconSummary,
    Component: ForecastSummary,
    slicers: ['location', 'product', 'date'],
  },
  {
    id: 'product',
    label: 'Products',
    kicker: 'Performance by product',
    blurb: 'What sold against what was forecast, product by product',
    Icon: IconProduct,
    Component: ProductLevel,
    // The Product PLU slicer is out at the moment, alongside its column —
    // asked for on 25 Aug 2026. Put 'articleName' back after 'product' to
    // restore it; the options are still built and returned by the server.
    slicers: ['location', 'product', 'date'],
  },
  {
    id: 'component',
    label: 'Stock Article',
    kicker: 'Prep and raw materials',
    blurb: 'Product articles, prep items and raw materials the forecast implies you need',
    Icon: IconComponent,
    Component: ComponentLevel,
    // 'article' is out with the rest of the PLU slicers — see Products above.
    // Recipe group came out on 1 Sep 2026 — asked for. The column is still in
    // the table; only the slicer is gone. Put 'recipeGroup' back in this list
    // and its row back in FilterBar's SLICERS to restore it.
    /*
     * RAW only, from 27 Sep 2026.
     *
     * The page held all three production types, so a reader asking "what do we
     * need to BUY" was reading prep steps and prepared articles alongside the
     * things a supplier delivers - three different questions in one table. The
     * made-in-house half moved to its own page; `lockNodeTypes` is what keeps
     * this one to the bought half, whatever the slicer is set to.
     *
     * The nodeType slicer goes with them: a slicer that can only pick the one
     * value already forced is a control that does nothing.
     */
    /*
     * THE NODE-TYPE LOCK CAME OFF ON 18 NOV 2026, and a department pin replaced
     * it.
     *
     * `lockNodeTypes: ['RAW']` was standing in for a question it could not
     * actually ask. The page is the CENTRAL WAREHOUSE's work list, and "RAW"
     * was a rough proxy for "the warehouse buys and supplies this" - rough
     * because the warehouse also supplies PA articles it does not make
     * (`BBT WET BATTER`, `CHICKEN BREADING`), and those were hidden from the
     * department responsible for buying them.
     *
     * `lockResponsibility` asks the real question - see `responsibility.js` for
     * the three tests and the audit behind them - so the node type is free to
     * be a slicer again, which is what `nodeType` is doing back in the list.
     */
    lockResponsibility: 'Central Warehouse',
    // Prod. type opens on RAW - 2 Dec 2026, on request. A default, not a
    // lock: the reader can pick another type or clear it. See `defaultNodeTypes`.
    defaultNodeTypes: ['RAW'],
    /*
     * `product` was removed on 1 Oct 2026, on request.
     *
     * The filter itself still works everywhere it is offered - this page just
     * stops offering it. Anything already set on it is dropped for this page by
     * the same narrowing that keeps every other page's filters to its own
     * slicers, so a product chosen on Products cannot silently filter this one.
     */
    /*
     * Transfer Status joined on 5 Nov 2026, on request.
     *
     * It reads differently here than on the production pages, and usefully so.
     * These are RAW articles the CENTRAL WAREHOUSE ships, and the warehouse is
     * a Swish cost centre, so `swish -> brand` is the ordinary flow rather than
     * the exception: Direct Transfer means "the warehouse issued this article
     * to this brand inside the window".
     */
    slicers: ['location', 'date', 'item', 'nodeType', 'category', 'supply', 'channel', 'transferType', 'transferStatus', 'recipeKind', 'newArticle', 'status'],
  },
{
    /*
     * Stock Article again, laid out for ordering - 8 Oct 2026.
     *
     * Its own id, not a mode of `component`: access is granted per page id, and
     * the two are granted separately. Same endpoint, same figures, same column
     * definitions - see the header of `Procurement.jsx` for why the layout is
     * different and what it deliberately does not recalculate.
     *
     * `lockNodeTypes: ['RAW']` for the same reason Stock Article has it. This is
     * the BOUGHT half; prep steps and prepared articles belong to the kitchens
     * and to the Production pages.
     */
    id: 'procurement',
    label: 'Procurement',
    kicker: 'Plan a period',
    blurb: 'Product mix, warehouse stock and outbound, month by month',
    Icon: IconPlan,
    Component: Procurement,
    lockNodeTypes: ['RAW'],
    /*
     * No `location` slicer, deliberately.
     *
     * Both warehouse figures refuse a branch filter - outbound names a brand
     * and not a branch, and the sales total behind the constant has no branch
     * column - so a branch selection would blank the WH forecast and Outbound
     * columns on a page whose whole purpose is those columns. The same reason
     * `BRAND_LEVEL_DEPARTMENTS` exists on the server.
     */
    // `newArticle` added 22 Nov 2026: the classification is judged against the
    // period this page's date slicer selects, so the slicer belongs with it.
    slicers: ['date', 'item', 'category', 'supply', 'channel', 'status', 'newArticle'],
  },
  {
    /*
     * Consumption variance - 8 Nov 2026, on request.
     *
     * Our theoretical consumption against Oracle's, from the monthly extracts
     * loaded into the FM Sales model. See the header of
     * `ConsumptionVariance.jsx` for why the comparison is against
     * `Potential COS QTY` and not against `CONSUMPTION`, and why the articles
     * with no recipe line get a tab rather than a score.
     *
     * Its own id, not a mode of `component`: access is granted per page id, and
     * this one is administrator-only while the two recipe engines are being
     * compared for the first time. Same endpoint, same figures - it adds only
     * the join to Oracle's own numbers.
     */
    /*
     * RENAMED 10 Nov 2026, on request.
     *
     * "Consumption / Theoretical vs Oracle" described the page as it was
     * built: our recipe engine against theirs. It stopped being that on 9 Nov
     * when the comparison changed to MC's own theoretical against MC's own
     * measured consumption - an operational question, not a reconciliation of
     * two engines - and the whole page now reads brand by brand and month by
     * month. The id is left alone: it is what page access is granted on.
     */
    id: 'consumption',
    /*
     * Renamed twice on 10 Nov 2026, ending here.
     *
     * "Usage vs Recipe" named the conclusion rather than the measurement.
     * "Theoretical vs Consumption" named one pair - which was right while the
     * page compared one pair, and stopped being right once it also carried PM
     * against MC, PM against outbound, and consumption against outbound. Four
     * comparisons do not fit in a label, and naming one of them would send a
     * reader looking for the others somewhere else. The kicker and blurb carry
     * the specifics.
     */
    label: 'Variance Analysis',
    kicker: 'Theoretical against consumption, by article, branch and month',
    blurb: 'What MC’s recipes say should have been used against what stock says actually was',
    Icon: IconInsight,
    Component: ConsumptionVariance,
    /*
     * Admin only to start with, on request.
     *
     * The comparison is new and its two biggest drivers are still open - 36.3%
     * of Oracle's quantity has no recipe at all, and the branch half of
     * `KST MAP` has nine outlets still unmatched. Keeping it to the people
     * maintaining those numbers until they settle, exactly as the Production
     * page was while its classification was being validated.
     */
    adminOnly: true,
    /*
     * No `location` slicer: the consumption side is joined on brand only.
     *
     * `Consumption Qty[Branch]` is populated and `KST MAP` resolves it, so
     * adding branch later is a slicer and a group-by rather than a redesign -
     * but it was deliberately left out of the first version, on request.
     */
    /*
     * No Recipe slicer, removed 8 Nov 2026 on request.
     *
     * It could only ever answer "Recipe" here. The page shows one row per
     * article that Oracle and our recipe tree BOTH know about, and our side of
     * that comparison is the recipe explosion - so a non-recipe article has no
     * theoretical figure, is never stamped, and never reaches this table. A
     * slicer whose other value returns nothing is a control that empties the
     * page, which is the same reason Stock Article dropped its Prod. type one.
     *
     * `oracleRecipe` is the OTHER question and it does belong here - 9 Nov
     * 2026. Prod. type asks whether OUR tree knows the article; this asks
     * whether ORACLE has a theoretical for it, and since the page started
     * appending every article in 'Consumption Qty' those two stopped being the
     * same set: 7,112 of 9,302 article-brands have consumption and no
     * theoretical, which is most of the table and all of its largest figures.
     *
     * The VARIANCE slicer was removed on 10 Nov 2026, on request. It narrowed
     * to Variance or Match, and the page had stopped being a pass/fail list:
     * the monthly table answers "how often and how far" per article, which is
     * the same question with the detail left in. Dropping it here also stops
     * it filtering - `filtersForPage` only sends what a page offers - so a
     * reader who had left it on Match is not quietly held to that selection
     * with no control left to clear it.
     */
    slicers: ['date', 'item', 'category', 'oracleRecipe'],
  },
  {
    /*
     * Monthly MC Analysis - 19 Nov 2026, for the Costing Department.
     *
     * The MC side of the Variance page, one calendar month against the one
     * before, with the Recipe / Non-Recipe classification they maintain.
     * Not `adminOnly`: Cost Controller holds it by department default
     * (departments.js), and only that department and administrators may
     * change a classification - the server decides, see routes/costing.js.
     *
     * No slicers: the month, classification and article controls are the
     * page's own, because they ask a calendar month rather than a date range.
     */
    id: 'costing',
    label: 'Monthly MC Analysis',
    kicker: 'This month against last, by article and brand',
    blurb: 'MC theoretical against actual, with each article’s Recipe classification',
    // Its own icon: in a collapsed rail it sat beside Variance Analysis with
    // the same one and could not be told apart.
    Icon: IconCalendar,
    Component: MonthlyMcAnalysis,
    slicers: [],
    // Its title row carries the date and the live badge, in the SWiSH
    // Analytics layout, so the shell's plain title is not drawn above it.
    ownTitle: true,
  },
  ...(PRODUCTION_PAGE_ON
    ? [
  {
    /*
     * The other half of what Stock Article used to hold.
     *
     * PREP is a kitchen step and PA is a prepared article the ERP stocks. They
     * belong together and apart from RAW: these are things the kitchens MAKE,
     * where RAW is what somebody BUYS. The same table and the same figures -
     * only the population differs - so it reuses the page rather than forking
     * it, and any fix to one lands on both.
     *
     * The nodeType slicer stays, narrowed to these two by `lockNodeTypes`, so
     * a reader can still look at PREP alone or PA alone.
     */
    /*
     * The id stays `madeinhouse` while the label reads "Production".
     *
     * Renamed on 27 Sep 2026. The id is what page grants, saved column choices
     * and the department rules are keyed on, so changing it would silently
     * revoke access and reset everyone's Build view. A label is what the
     * reader sees; an id is what the system remembers, and only one of them is
     * free to change.
     *
     * Worth knowing there is already a page with the ID `production` -
     * Tomorrow's Prep, whose kicker is "Production plan". Different page,
     * different id, no clash; just do not read the two as the same thing.
     */
    id: 'madeinhouse',
    label: 'Production',
    kicker: 'Prep steps and prepared articles',
    /*
     * Two words, on request.
     *
     * Two longer versions were tried on 27 Sep 2026 and both were wrong in the
     * same way: the first described the POPULATION ("what the kitchens make
     * rather than buy"), the second described the MEASURE ("how much of each
     * prep step the forecast calls for"), and the strip truncates at around
     * seventy characters anyway, so neither finished its own sentence. The page
     * is a production plan. The kicker underneath already names the rows.
     */
    blurb: 'Production plan',
    Icon: IconComponent,
    Component: ComponentLevel,
    lockNodeTypes: ['PREP', 'PA'],
    lockResponsibility: 'Central Kitchen / CPU',
    /*
     * The warehouse half of the page does not apply here.
     *
     * Outbound measures what the CENTRAL WAREHOUSE issued to the shops. A prep
     * step is not a stocked article at all and a prepared article reaches the
     * shops inside something else, so the warehouse columns are blank or
     * misleading on almost every row - and the cards built on them were being
     * read as a performance figure for a process the warehouse never touches.
     *
     * Stock Article keeps all of it: that page is the bought half, which is
     * exactly what the warehouse ships.
     */
    noWarehouse: true,
    /*
     * Admin only for now - asked for on 28 Sep 2026.
     *
     * The page is new and the figures behind it are still moving: the article
     * path was rebuilt to derive from the planned products this week, and the
     * component copy still has a stale-future-months defect open against it.
     * Keeping it to the people maintaining those numbers until they settle.
     *
     * Same mechanism as Forecast Insights and Sales plan, so a per-account
     * grant still opens it without changing this - see the page filter in App.
     */
    adminOnly: true,
    /*
     * Three slicers fewer than Stock Article, dropped on 27 Sep 2026.
     *
     * Status is worked out from how long ago the CENTRAL WAREHOUSE last issued
     * an article, and Category is the warehouse's own grouping - both describe
     * the shipping side this page has just stopped showing, so they filtered on
     * evidence the reader could no longer see. Product is the menu item the
     * forecast came from, which narrows by something the table does not have a
     * column for: it is a recipe-line table, and Item and Recipe Group are the
     * two handles on it that do.
     */
    /*
     * Transaction Type added 1 Nov 2026, on request.
     *
     * The COLUMN was already here - it is not in `NO_WAREHOUSE_COLUMNS`, so it
     * has always reached this page - but the slicer was not, so the column could
     * be read and not filtered on. Path came with it for the same reason.
     *
     * Worth knowing what it says on a page of PREP and PA rows: a prep step has
     * no article number, so it has no movements and the cell is blank. The
     * values that do appear belong to the PA rows, which the warehouse stocks.
     */
    slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'channel', 'recipeKind'],
  },
      ]
    : []),
  ...(PRODUCTION_SOURCE_PAGES_ON
    ? [
    {
      id: 'src-ck',
      /*
       * "Production", renamed 30 Sep 2026. Previously "CK/CPU", and "Central
       * Kitchen" before that.
       *
       * The page covers both cost centres - the classification groups them,
       * because the 28 Sep audit found them to be one centre renamed in early
       * 2026 - so neither "Central Kitchen" nor "CPU" alone described it. It is
       * now simply the production plan for the articles this site makes.
       *
       * The id stays `src-ck` through all three names: page grants, saved column
       * choices and the department rules are keyed on it, so changing it would
       * silently revoke access and reset everyone's Build view. The Production
       * DEPARTMENT is granted `src-ck`, so its name and this page's now agree,
       * which is what the rename was for.
       *
       * Worth knowing: the combined page with id `madeinhouse` also carries the
       * label "Production". It is switched off - see PRODUCTION_PAGE_ON - so
       * there is no clash today, but turning it back on would put two tabs
       * called Production in the rail. Rename one of them at that point.
       */
      label: 'Production',
      kicker: 'By production source',
      blurb: 'Prepared articles and prep steps the central kitchen produces',
      Icon: IconKitchen,
      Component: ComponentLevel,
      /*
       * The same page as Production, pinned to one production source.
       *
       * Classified from the movement facts - where an article has actually been
       * issued from - rather than from anything on the recipe, which does not
       * say where a thing is made. See `productionSource.js` for the audit
       * behind the rules and what is still unconfirmed.
       */
      /*
       * PINNED BY DEPARTMENT FROM 18 NOV 2026, replacing `lockProdSource`.
       *
       * `Prod_Source` names the last production site to ISSUE an article, which
       * for a PA row is where it was made and for a RAW row is only where it
       * passed through. That difference was invisible while this page also
       * carried `lockNodeTypes: ['PA','PREP']`; with the lock gone it put
       * `HP 106A CARTRIDGE` and `ATLAS DAY TAG MACHINE` on the kitchen's page.
       *
       * The department test asks for a PA row AND the site, or a delivery the
       * kitchen buys for itself - so the cartridges go back to the warehouse
       * that supplies them, and the kitchen keeps the fresh produce it orders
       * direct. See `responsibility.js`.
       */
      lockResponsibility: 'Central Kitchen / CPU',
      /*
       * Prep steps are shown here AND on Swish Bakery, deliberately.
       *
       * They carry no article number, so nothing can say which of the two made
       * them - see `PREP_SOURCES` on the server. The flag turns on the note
       * that says so, so nobody adds the two pages' prep totals together.
       */
      prepShared: true,
      /*
       * PA and PREP only, asked for on 30 Sep 2026.
       *
       * Not RAW_ON_SITE_PAGES any more: the rule is per page now. Production
       * and Swish Bakery show what they make; the Yelo Factory and Unclassified
       * still show RAW, so the flag below them is unchanged.
       *
       * The lock narrows the filters sent to the server, so this is a data
       * restriction and not a display one - and `shownOptions` drops RAW from
       * the nodeType slicer, so it cannot be asked for either.
       */
      /*
       * REMOVED 18 NOV 2026. The department pin above decides the population
       * now, and it admits RAW articles the kitchen buys for itself - fresh
       * produce like `TOMATO FRESH`, `DILL LEAVES FRESH` and `SPRING ONION`,
       * which this page could not show while the lock was on. PA and PREP are
       * unaffected; the node type is a slicer again rather than a lock.
       */
      noWarehouse: true,
      /*
       * Opened to its own department on 29 Sep 2026.
       *
       * It was admin-only while the classification was being validated. The
       * department that works at this site now holds this page and nothing
       * else, and `adminOnly` would have hidden the only tab those accounts
       * have - the flag is not overridden by a department default, only by the
       * Sales Plan's explicit scope. The narrowing still holds: the server
       * derives the production sources an account may see from the same grant.
       *
       * Unclassified keeps the flag. Nobody has been given it, and its
       * population is the articles no rule could place - which is a question
       * for whoever maintains the classification, not a site's work list.
       */
      // Transaction Type, added 2 Nov 2026 on request, so these pages can be
      // read the same way Stock Article is. The columns already arrive - the
      // server stamps them on every component-level response - so this is the
      // control for a value the rows were carrying anyway.
      //
      // Transfer Status joined it on 3 Nov 2026, and only on these two pages:
      // it asks whether an article reached its own brand from a Swish site,
      // which is a question about what these sites make.
      //
      // Status joined on 5 Nov 2026, on request, with the same rule Stock
      // Article uses - `withStatus` already stamps every component row, so this
      // offers a control for a value the rows were carrying anyway.
      //
      // It measures THIS SITE'S issuing, not the warehouse's: on this page the
      // ladder is "days since CK/CPU last issued the article", because the
      // warehouse never handles what the kitchen makes and dating it from the
      // warehouse marked every row Never shipped. The server picks the source
      // from the page's own `lockProdSource` - see `withStatus` in routes/api.js.
      //
      // A prep step still has no article number and so no status at all, which
      // means ANY Status selection hides every PREP row on this page.
      slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'channel', 'transferType', 'transferStatus', 'status', 'recipeKind', 'newArticle'],
    },
    {
      id: 'src-bakery',
      // "Swish Bakery", renamed 29 Sep 2026 - the cost centre's own name, which
      // is what the classification matches on. The id stays `src-bakery`, for
      // the reason given on CK/CPU above.
      label: 'Swish Bakery',
      kicker: 'By production source',
      blurb: 'Prepared articles and prep steps Swish Bakery produces',
      Icon: IconBakery,
      Component: ComponentLevel,
      /*
       * The same page as Production, pinned to one production source.
       *
       * Classified from the movement facts - where an article has actually been
       * issued from - rather than from anything on the recipe, which does not
       * say where a thing is made. See `productionSource.js` for the audit
       * behind the rules and what is still unconfirmed.
       */
      // Pinned by department from 18 Nov 2026 - see the note on Production.
      lockResponsibility: 'Swish Bakery',
      // Shared with the Production page - see the note there.
      prepShared: true,
      // `lockNodeTypes` removed 18 Nov 2026 - see the note on Production.
      noWarehouse: true,
      /*
       * Opened to its own department on 29 Sep 2026.
       *
       * It was admin-only while the classification was being validated. The
       * department that works at this site now holds this page and nothing
       * else, and `adminOnly` would have hidden the only tab those accounts
       * have - the flag is not overridden by a department default, only by the
       * Sales Plan's explicit scope. The narrowing still holds: the server
       * derives the production sources an account may see from the same grant.
       *
       * Unclassified keeps the flag. Nobody has been given it, and its
       * population is the articles no rule could place - which is a question
       * for whoever maintains the classification, not a site's work list.
       */
      // Transaction Type and Transfer Status - see the note on Production.
      // Transfer type slicer removed 30 Nov 2026, on request, here and on
      // Stock Article and Production, with its three columns.
      slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'channel', 'transferType', 'transferStatus', 'status', 'recipeKind', 'newArticle'],
    },
    {
      /*
       * Others - 18 Nov 2026, on request.
       *
       * The articles no department's responsibility covers: nothing the
       * warehouse supplies or procurement buys in, nothing either kitchen makes
       * or orders for itself. Measured over 2026-05-01..2026-10-31 there are
       * 871 of them, and only 32 are in the recipe explosion - the rest are
       * warehouse-master articles that reach a page only when they carry future
       * demand.
       *
       * What lands here and why it is worth a tab rather than a bin: dormant
       * recipes nobody has made in six months (`RAMADAN - DAQOOS (PA)`,
       * `MEXICAN SAUCE (PA)`), YELO Factory output, and articles whose only
       * movement was brand to brand - which by the rule creates no departmental
       * responsibility at all. Every one of those is a question for somebody,
       * which is exactly why they should be visible rather than dropped.
       *
       * PREP steps are NEVER here. They are placed on Production and Swish
       * Bakery by exemption because no movement can be joined to them - see
       * `PREP_DEPARTMENTS` in responsibility.js - so they are already somebody's
       * work and listing them again would read as nobody's.
       */
      id: 'src-others',
      label: 'Others',
      kicker: 'No departmental owner',
      blurb: 'Articles no department currently has supply or production responsibility for',
      Icon: IconUnknown,
      Component: ComponentLevel,
      lockResponsibility: 'Others',
      noWarehouse: true,
      slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'channel', 'transferStatus', 'recipeKind'],
    },
    ...(YELO_FACTORY_PAGE_ON
      ? [
    {
      id: 'src-factory',
      label: 'YELO Factory',
      kicker: 'By production source',
      blurb: 'Articles the Yelo Factory produces and issues',
      Icon: IconFactory,
      Component: ComponentLevel,
      /*
       * The same page as Production, pinned to one production source.
       *
       * Classified from the movement facts - where an article has actually been
       * issued from - rather than from anything on the recipe, which does not
       * say where a thing is made. See `productionSource.js` for the audit
       * behind the rules and what is still unconfirmed.
       */
      lockProdSource: 'YELO Factory',
      ...(RAW_ON_SITE_PAGES ? {} : { lockNodeTypes: ['PREP', 'PA'] }),
      noWarehouse: true,
      /*
       * Admin only again, from 1 Oct 2026, on request.
       *
       * It carried this flag until 29 Sep, when it was opened to the YELO
       * Factory department. The note below still describes that opening and the
       * reason it mattered: `adminOnly` is NOT overridden by a department
       * default, so an account whose only page is this one now has an empty
       * rail. The department grant is left in place rather than silently
       * removed - if somebody holds it, the fix is to give them another page or
       * drop the department, and that is a decision rather than a tidy-up.
       */
      adminOnly: true,
      /*
       * Opened to its own department on 29 Sep 2026.
       *
       * It was admin-only while the classification was being validated. The
       * department that works at this site now holds this page and nothing
       * else, and `adminOnly` would have hidden the only tab those accounts
       * have - the flag is not overridden by a department default, only by the
       * Sales Plan's explicit scope. The narrowing still holds: the server
       * derives the production sources an account may see from the same grant.
       *
       * Unclassified keeps the flag. Nobody has been given it, and its
       * population is the articles no rule could place - which is a question
       * for whoever maintains the classification, not a site's work list.
       */
      slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'recipeKind'],
    },
        ]
      : []),
    ...(UNCLASSIFIED_PAGE_ON
      ? [
    {
      id: 'src-none',
      label: 'Unclassified',
      kicker: 'By production source',
      blurb: 'Articles with no production-site movement to classify them by',
      Icon: IconUnknown,
      Component: ComponentLevel,
      /*
       * The same page as Production, pinned to one production source.
       *
       * Classified from the movement facts - where an article has actually been
       * issued from - rather than from anything on the recipe, which does not
       * say where a thing is made. See `productionSource.js` for the audit
       * behind the rules and what is still unconfirmed.
       */
      lockProdSource: 'Unclassified',
      ...(RAW_ON_SITE_PAGES ? {} : { lockNodeTypes: ['PREP', 'PA'] }),
      noWarehouse: true,
      // Admin only while the classification is still being validated, exactly
      // as the Production page it is carved out of.
      adminOnly: true,
      slicers: ['location', 'date', 'item', 'nodeType', 'supply', 'recipeKind'],
    },
        ]
      : []),
      ]
    : []),
  {
    id: 'warehouse',
    label: 'Warehouse Insights',
    kicker: 'Forecast against outbound',
    blurb: 'How well the warehouse forecast matched what actually left it, article by article',
    Icon: IconWarehouse,
    Component: WarehouseInsights,
    /*
     * The same slicers as Stock Article, and for the same reason: this page
     * reads the same endpoint. Product type is here as `nodeType`, and supply
     * is the two fixed values the outbound copy decides between — there is no
     * second supply field anywhere.
     */
    slicers: ['location', 'product', 'date', 'item', 'nodeType', 'supply'],
  },
  {
    id: 'wh-analysis',
    label: 'Forecast Insights',
    kicker: 'Findings and recommendations',
    blurb: 'Why the warehouse forecast misses, which articles are responsible, and what to change',
    Icon: IconInsight,
    Component: WarehouseAnalysis,
    // Not a report anybody orders from — it explains the method, so it is for
    // the people who maintain it.
    adminOnly: true,
    slicers: ['location', 'product', 'date', 'item', 'nodeType', 'supply'],
  },
  {
    id: 'production',
    label: "Tomorrow's Prep",
    kicker: 'Production plan',
    blurb: 'What each branch should prepare tomorrow',
    Icon: IconPlan,
    Component: ProductionPlan,
    // No article slicer: the plan table searches and sorts by article already,
    // and a branch reads this by product.
    slicers: ['location', 'product', 'date', 'prepStatus'],
  },
  {
    /*
     * Store Supply & Forecast - 3 Dec 2026, on request. Per store: the
     * product forecast, then the recipe and non-recipe article forecast.
     */
    id: 'stores',
    label: 'Store Supply & Forecast',
    kicker: 'By store',
    blurb: 'Product and article forecast per store',
    Icon: IconBox,
    Component: StoreSupply,
    // The global filter bar, like the other pages: its Location list is
    // already the account's granted stores.
    slicers: ['location', 'date'],
  },
  {
    /*
     * Prepare Production Plan - 6 Dec 2026, on request.
     *
     * Per warehouse cost center and production date: the product mix forecast
     * for each article on that day, ready to export. The page has its own
     * cost center and date controls; the page-level slicers are not needed.
     */
    id: 'prod-plan',
    label: 'Prepare Production Plan',
    kicker: 'What to produce, by day',
    blurb: 'Product mix forecast per article for a warehouse cost center on a production date',
    Icon: IconKitchen,
    Component: PrepareProductionPlan,
    slicers: [],
  },
  {
    id: 'guide',
    label: 'Guide',
    kicker: 'How to use this page',
    blurb: 'A step-by-step walkthrough of Stock Article',
    Icon: IconGuide,
    Component: Guide,
    // Off the rail on purpose: it is one click from the Overview button, and a
    // permanent entry would sit above the reports competing with them.
    hidden: true,
    slicers: [],
  },
  {
    /*
     * NEW STORE OPENING - 11 Nov 2026.
     *
     * No slicers and no brand picker, which is unlike every other page: the
     * brand, the dates and the sales are INPUTS to a forecast rather than
     * filters over one, so they live in the page's own form. Nothing is
     * fetched until Generate is pressed and nothing is stored afterwards.
     */
    id: 'new-store',
    label: 'New Store Opening',
    kicker: 'The first 90 days of a branch that does not exist yet',
    blurb: 'The brand’s own forecast curve, scaled to what the new branch expects to sell',
    Icon: IconUsers,
    Component: NewStore,
    slicers: [],
  },
  {
    id: 'sales-plan',
    label: 'Sales plan',
    kicker: 'Next year, by hand',
    blurb: 'Brand sales for a year the forecast models do not reach',
    Icon: IconUsers,
    Component: SalesPlan,
    // Not a report page: the figures are per brand for a whole year, so no
    // brand picker and no slicers. Admin only, like the other page that writes.
    slicers: [],
    adminOnly: true,
  },
  {
    id: 'supplier-preview',
    label: 'Supplier Preview',
    kicker: 'What the Supplier receives',
    blurb: 'The exact v2 integration response: article forecast, freeze status, brand breakdown',
    Icon: IconBox,
    Component: SupplierPreview,
    slicers: [],
    adminOnly: true,
  },
  {
    id: 'year-output',
    label: '2027 Forecast',
    kicker: 'Product & ingredient output',
    blurb: 'Inspect the persisted daily 2027 product and ingredient forecast quantities',
    Icon: IconCalendar,
    Component: YearOutput,
    slicers: [],
    adminOnly: true,
  },
  {
    id: 'admin',
    label: 'Admin',
    kicker: 'Users and access',
    blurb: 'Accounts, alerts, the morning digest and the daily reports',
    Icon: IconShield,
    Component: Admin,
    // Not a report page: no brand, no slicers, and only admins ever see the tab.
    slicers: [],
    adminOnly: true,
  },
]

const EMPTY_OPTIONS = {
  brands: [],
  locations: [],
  products: [],
  articles: [],
  articleNames: [],
  items: [],
  recipeGroups: [],
  nodeTypes: [],
  categories: [],
  // Fixed, not fetched: the two answers are computed from the outbound copy.
  supply: ['Warehouse', 'Direct Supply'],
  /*
   * Transaction Type. Fixed too, and deliberately NOT the same list as
   * `supply` above - that column answers "has the warehouse ever issued this",
   * this one answers "how did it actually arrive, in this window".
   *
   * `Needs Review` is offered because an unresolvable receipt is worth being
   * able to ask for; it is a data-quality state rather than a fifth channel.
   */
  // 'Purchase' here is the TRANSACTION TYPE value. The `supply` list above
  // keeps its own 'Direct Supply', which answers a different question.
  //
  //
  // 'Internal TRF OUT' is here on request, and it is worth knowing what it
  // does: an internal transfer is Swish -> Swish and both of its ends land on
  // the same article row, so this entry selects exactly the same articles as
  // 'Internal TRF IN'. The Path column is what shows direction.
  channels: [
    'Purchase',
    'Internal TRF IN',
    'Internal TRF OUT',
    'Issue to Store',
    'Brand Transfer',
    'Return IN',
    'Needs Review',
  ],
  /*
   * Transfer Status. Fixed for the same reason - the server decides it per row
   * from the warehouse model, so there is no list to fetch.
   *
   * 'Not traceable' is offered rather than hidden. It is most of the
   * population on these pages - every prep step is one, because no model
   * carries an article number for them - and a reader who cannot select it has
   * no way to see how much of the table the other two answers actually cover.
   *
   * 'No Movement' split out of 'No Direct Transfer' on 5 Nov 2026. They are
   * different findings: one says the article moved and never reached a brand,
   * the other says the window holds no movement for it at all. 208 of 901
   * CK/CPU articles were the second wearing the first's label.
   */
  transferStatus: [
    'Direct Transfer',
    'No Direct Transfer',
    'No Movement',
    'Not traceable',
  ],
  /*
   * Fixed too: the two recipe engines either agree about an article or they do
   * not. Stamped by `varianceFlag` on the server, so there is nothing to fetch
   * and the tolerance that decides it lives in one place.
   */
  varianceFlag: ['Variance', 'Match'],
  /*
   * Fixed as well: an article either reached this page's facility, left it,
   * or did both. Stamped by `transferTypeFor` on the server from the same
   * six-month transfer read the classification uses, so the slicer and the
   * column can never disagree about which way something moved.
   *
   * "Inbound + Outbound" is deliberately NOT an option. It is one article
   * that did both, not a third kind of movement, and it answers to either
   * filter - offering it would invite someone to tick all three and wonder
   * why the count did not change.
   */
  transferType: ['Inbound', 'Outbound'],
  /*
   * Two values, both judged against the period on the date slicer: New is an
   * article with no history at all before the 12 months preceding it, and
   * Returning is one that existed, went silent for those 12 months and has
   * started moving again.
   *
   * There is deliberately no "Existing". An article without a flag is not
   * proven old - it may be one whose history could not be established, or one
   * in a period whose lookback the data does not cover. Offering the opposite
   * would promise a certainty the data does not have.
   */
  /*
   * A SLICER ONLY, FROM 25 NOV 2026 - the column was removed, on request.
   *
   * `ComponentLevel` printed a "New" pill beside every row and it read as a
   * dash on nearly all of them: in October, 24 of 1,831 articles that moved
   * earned a verdict. A column that is blank 98.7% of the time costs width on
   * every page and answers a question nobody asked per row.
   *
   * The server still STAMPS `New Article` on the row - `withArticleStatus` in
   * routes/api.js - because Procurement still shows it and because the CSV
   * export carries it. Only the Stock Article / Production / Swish Bakery
   * column is gone; the filtering below is untouched.
   */
  newArticle: ['New', 'Returning'],
  /*
   * Fixed as well: Oracle either has a theoretical for the article or it has
   * none. Read off `Sys_Potential_COS`, so there is nothing to fetch.
   */
  /*
   * RENAMED AGAIN 12 Nov 2026, on request, and this time away from the word
   * "recipe" altogether.
   *
   * It was "Has recipe"/"No recipe", then "Recipe"/"Non-recipe" on 10 Nov to
   * match the Prod. type slicer's vocabulary. Both overclaimed. The test is
   * `Sys_Potential_COS > 0` and nothing more, and a zero does NOT establish
   * that the article has no recipe - MC may hold no figure for it this month,
   * the recipe may be missing from MC, the article may be new. Genuine
   * non-recipe articles exist and some of them sit on the other side of this
   * line, which is exactly the confusion the old name created.
   *
   * So the values now name the measurement rather than a conclusion drawn
   * from it. Old saved selections are still understood - see `canonChoice` in
   * ConsumptionVariance.jsx.
   */
  oracleRecipe: ['Has theoretical', 'No theoretical'],
  // Fixed too: per brand, a recipe with demand, a recipe with no demand in
  // the window (16 Dec 2026), or no recipe at all.
  recipeKinds: ['Recipe', 'Recipe — No Demand', 'Non-recipe'],
  /*
   * The five statuses from Swish SPS V3 2026, in ladder order.
   *
   * Fixed rather than fetched: they are worked out from how long ago the
   * warehouse last issued each article, so there is nothing to look up and the
   * order is the ladder rather than the alphabet.
   */
  statuses: [
    'Active',
    'Slow-Moving',
    'Super Slow-Moving',
    'Non-Moving',
    'To Be Deactivated',
    'Never shipped',
  ],
  prepStatus: ['Extra Prep Needed', 'Normal', 'Reduced Prep Needed'],
  dateRange: {},
}

const DAY = 86_400_000
const iso = (d) => new Date(d).toISOString().slice(0, 10)

export default function App({ session, onSignedOut }) {
  /*
   * `?page=<id>` opens a page directly - the variance alert email links to
   * `?page=costing`. A page the account may not open falls back to the first
   * one it may, through the same correction every other tab change gets.
   */
  const [tab, setTab] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('page') || 'summary'
    } catch {
      return 'summary'
    }
  })

  /*
   * Tell the API layer which page is open, for the usage log - 28 Nov 2026.
   *
   * Set here rather than passed down, because every request made while a tab
   * is open belongs to that tab and nothing below needs to know. Runs before
   * paint, so the first request after a tab change already carries the new
   * name rather than the one being left.
   */
  useEffect(() => {
    setRequestPage(tab)
  }, [tab])

  /*
   * Whether the rail is collapsed, remembered per person.
   *
   * A table fourteen columns wide wants the width more than the reader wants
   * the page names, and which of those matters is not something to decide for
   * them. A reader granted a single page still starts collapsed, because a rail
   * of one is a label rather than a navigation.
   */
  /*
   * Whether the calculations inspector is open.
   *
   * Reset whenever the page changes: the panel describes what is on screen, and
   * a selection made on the Overview means nothing on Stock Article.
   */
  const [inspecting, setInspecting] = useState(false)

  const [navCollapsed, setNavCollapsed] = useState(() => {
    try {
      return localStorage.getItem('df-nav-collapsed') === '1'
    } catch {
      return false
    }
  })

  useEffect(() => {
    try {
      localStorage.setItem('df-nav-collapsed', navCollapsed ? '1' : '0')
    } catch {
      /* a browser refusing storage should not break the page */
    }
  }, [navCollapsed])
  const [mailboxResult, setMailboxResult] = useState(null)

  /*
   * What happened to the mailbox consent.
   *
   * Microsoft sends the browser back to the app with the outcome in the query
   * string. Nothing read it, so a consent that failed and one that worked both
   * looked identical — the Overview, as if the button had done nothing. It now
   * says which, and lands on the page where the mailbox lives.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const outcome = params.get('mailbox')
    if (!outcome) return
    setMailboxResult(
      outcome === 'connected'
        ? { tone: 'ok', text: `Connected. Reports will be sent as ${params.get('email') || 'that mailbox'}.` }
        : { tone: 'warn', text: `The mailbox was not connected. ${params.get('reason') || ''}`.trim() }
    )
    setTab('admin')
    window.history.replaceState({}, '', window.location.pathname)
  }, [])
  const [health, setHealth] = useState(null)
  const [brands, setBrands] = useState([])
  const [brandCodes, setBrandCodes] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('df-brands') || 'null')
      if (Array.isArray(saved) && saved.length) return saved
    } catch {
      /* a corrupt entry is not worth failing a page load over */
    }
    const legacy = localStorage.getItem('bbt-brand')
    return legacy ? [legacy] : []
  })
  const [updatedAt, setUpdatedAt] = useState(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [, forceTick] = useState(0)
  const pageRef = useRef(null)

  /*
   * The slicer selections, kept.
   *
   * They already lived above the pages, so switching tab never cleared them —
   * but a reload did, and every page rebuilt its own idea of the window. A
   * selection is a question somebody has asked, and it should still be the
   * question after they have gone to look at something else and come back.
   *
   * The defaults are deliberately not stored. They are what Reset goes back to
   * and what the date slicer names its preset from, and both are derived from
   * the model's calendar each time it loads — a stored copy would go stale the
   * day the calendar moved.
   */
  const FILTER_STORE = 'df-filters'
  const EMPTY_FILTERS = {
    brands: [],
    locations: [],
    products: [],
    articles: [],
    items: [],
    recipeGroups: [],
    nodeTypes: [],
    categories: [],
    supply: [],
    channels: [],
    transferStatus: [],
    transferTypes: [],
    newArticle: [],
    varianceFlag: [],
    oracleRecipe: [],
    recipeKinds: [],
    statuses: ['Active'],
    prepStatus: [],
    dateFrom: undefined,
    dateTo: undefined,
    defaultFrom: undefined,
    defaultTo: undefined,
  }

  const [filters, setFilters] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(FILTER_STORE) || 'null')
      if (saved && typeof saved === 'object') {
        // Only the keys this version knows about, so an older stored shape
        // cannot introduce a filter the server would refuse.
        const kept = {}
        for (const k of Object.keys(EMPTY_FILTERS)) {
          if (k === 'defaultFrom' || k === 'defaultTo') continue
          if (saved[k] !== undefined) kept[k] = saved[k]
        }
        return { ...EMPTY_FILTERS, ...kept }
      }
    } catch {
      /* a corrupt entry is not worth failing a page load over */
    }
    return EMPTY_FILTERS
  })

  useEffect(() => {
    try {
      const { defaultFrom, defaultTo, ...keep } = filters
      localStorage.setItem(FILTER_STORE, JSON.stringify(keep))
    } catch {
      /* a browser refusing storage should not break the page */
    }
  }, [filters])

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth(null))
  }, [])

  // Brands come from the session, already narrowed to what this user may see.
  useEffect(() => {
    const list = session?.brands ?? []
    setBrands(list)
    setBrandCodes((codes) => {
      const kept = codes.filter((c) => list.some((b) => b.code === c))
      // Everything this account may see, not just the first brand — asked for
      // on 2 Sep 2026. Somebody who wants one brand picks one; somebody who
      // wants the whole business should not have to tick nine boxes to get it.
      return kept.length ? kept : list.map((b) => b.code)
    })
  }, [session])

  useEffect(() => {
    if (brandCodes.length) localStorage.setItem('df-brands', JSON.stringify(brandCodes))
  }, [brandCodes])

  // The admin tab is not merely hidden — a non-admin has no route to it, and
  // the server would refuse its requests anyway.
  /*
   * A department restricted to part of the recipe gets the pages that can
   * honour the restriction, and no others.
   *
   * Production type is a recipe-side attribute with no meaning against a
   * product total, so the Overview, Products and the prep plan would answer
   * with everything — the server refuses them for these accounts, and the rail
   * should not offer a tab that answers 403.
   */
  const pages = useMemo(() => {
    const allowed = session?.scope?.pages ?? null
    const isAdmin = session?.user?.role === 'admin'
    /*
     * An admin-only page can still be reached by an explicit grant, from
     * 24 Sep 2026 — Finance holds the Sales Plan and nothing else.
     *
     * `adminOnly` used to mean two things at once: "this page writes" and "only
     * administrators may open it". Those came apart when a department was
     * granted a writing page, and the flag alone would have hidden the only tab
     * that account has, leaving it signed in with an empty rail.
     *
     * The grant is what opens it, not the flag, and the server's own guard on
     * that router names the same page — so the rail cannot offer a tab the API
     * would refuse, which is the failure this check exists to prevent.
     */
    /*
     * The Sales Plan is asked by its own flag, not read off `pages`.
     *
     * `pages` falls through to every report page for an unrestricted account,
     * so testing it here would show the tab to Marketing and to anyone with no
     * department — and the router behind it would refuse them. The server
     * decides with the same function its guard uses and sends the answer.
     */
    const granted = (p) => (p.id === 'sales-plan' ? Boolean(session?.scope?.salesPlan) : false)
    return PAGES.filter(
      (p) => (!p.adminOnly || isAdmin || granted(p)) && (!allowed || allowed.includes(p.id) || isAdmin)
    )
  }, [session])
  const page = useMemo(() => pages.find((p) => p.id === tab) ?? pages[0], [tab, pages])
  // Which page's guide panel is open, or null. Holds the LABEL, so the panel
  // can name the page it is describing.
  const [guideFor, setGuideFor] = useState(null)

  /*
   * A tab the account may not open does not stay selected.
   *
   * `page` already falls back to the first allowed one, so nothing forbidden
   * ever rendered — but `tab` kept the old id, so the rail highlighted nothing
   * and the next render resolved the fallback again. Correcting the state means
   * the rail agrees with the page, and a grant taken away while somebody is
   * looking at that page moves them somewhere they can actually be.
   */
  useEffect(() => {
    if (pages.length && !pages.some((p) => p.id === tab)) setTab(pages[0].id)
  }, [pages, tab])

  /*
   * A page's DEFAULT Prod. type - 2 Dec 2026, on request: Stock Article opens
   * on RAW, Production and Swish Bakery on PA.
   *
   * Applied each time the page is opened, then left to the reader. Filter
   * state is shared across pages, so leaving a page that set one clears it
   * again - otherwise Stock Article's RAW would follow the reader onto
   * Warehouse Insights, which has the same slicer and no default of its own.
   */
  const defaultedFrom = useRef(null)
  useEffect(() => {
    const want = page?.defaultNodeTypes
    const came = defaultedFrom.current
    defaultedFrom.current = want?.length ? page.id : null
    if (want?.length) setFilters((f) => ({ ...f, nodeTypes: want }))
    else if (came) setFilters((f) => ({ ...f, nodeTypes: [] }))
  }, [page?.id])

  useEffect(() => setInspecting(false), [tab])
  // The rail shows the reports; the guide is reachable from the Overview.
  const navPages = useMemo(() => pages.filter((p) => !p.hidden), [pages])

  /**
   * Brand selects the semantic model rather than filtering a column, so it
   * travels with every request; several brands means several models queried and
   * their results added together.
   */
  /*
   * A page may pin the production types it is about.
   *
   * Stock Article is the bought half, Made In-House the made half. The lock is
   * INTERSECTED with whatever the reader picked rather than replacing it, so a
   * slicer still narrows within the page and can never widen past it - picking
   * PA on Made In-House gives PA, and there is no selection that reaches RAW.
   *
   * Applied here, on the filters every page and every request reads, so the
   * table, the cards, the slicer lists and the CSV are all the same population
   * without any of them knowing a lock exists.
   */

  const scoped = useMemo(() => {
    /*
     * Only the filters this page actually offers a control for.
     *
     * Filter state is shared across every page and saved in the browser, so a
     * Category or Status chosen on Stock Article kept narrowing Production -
     * which shows neither slicer, so there was no way to see it or clear it.
     * The page simply looked short, and it differed between browsers because
     * the saved state did. Chased for several rounds as an access problem on
     * 30 Sep 2026: two accounts, same filters on screen, 691 articles against
     * 187, and the request logging only covered the five fields that matched.
     *
     * A page that does not show a control must not be filtered by it. The
     * `supply` special case below predates this and is the same bug, fixed one
     * page at a time; this is the general rule.
     *
     * Dates, brands and anything the PAGE pins are untouched - those are not
     * slicers the reader chose.
     */
    const offered = new Set(
      SLICERS.filter((sl) => page?.slicers?.includes(sl.id)).map((sl) => sl.key)
    )
    const droppable = new Set(SLICERS.map((sl) => sl.key))
    const chosen = {}
    for (const [k, v] of Object.entries(filters)) {
      if (droppable.has(k) && !offered.has(k)) continue
      chosen[k] = v
    }

    const base = { ...chosen, brands: brandCodes }
    /*
     * A Warehouse supply selection does not follow the reader onto Production.
     *
     * Filter state is shared across pages - that is why the node-type lock below
     * has to intersect rather than assume. Pick Warehouse on Stock Article, walk
     * to Production, and the page would apply a filter its own slicer no longer
     * offers and empty itself. Dropped here, on the same page that hides the
     * option, so the two cannot disagree.
     */
    if (base.supply?.length) {
      const barred = page?.noWarehouse ? 'Warehouse' : 'Made In-House'
      base.supply = base.supply.filter((s) => String(s) !== barred)
    }
    /*
     * The production-source pages pin their own category.
     *
     * Same idea as `lockNodeTypes`: the page decides the population and the
     * slicers narrow within it, so the table, the cards, the CSV and the
     * option lists all see one set without any of them knowing a lock exists.
     */
    /*
     * ...and it does NOT follow the reader off them again - fixed 1 Nov 2026.
     *
     * This set the pin and never cleared it, so the stale value survived onto
     * every page that has no pin of its own: Stock Article, Procurement and
     * Production. Walk from Swish Bakery to Production and the request still
     * carried `prodSources: ["Bakery"]`, which the server honours.
     *
     * The visible symptom was the Production page showing no PREP rows at all.
     * A prep step has no article number, so `withProductionSource` can never
     * resolve it to a site and always calls it Unclassified - which a pin on
     * "Bakery" then drops. Every one of 748 PREP rows was destroyed at that
     * step, on the one page locked to PREP and PA. PA rows survived because
     * they have article numbers, which is why only PREP looked broken.
     *
     * It was quietly wrong for PA too: those pages were showing one site's
     * articles while claiming to show every source.
     *
     * Same shape as the `supply` guard above, and for the same reason.
     */
    if (page?.lockProdSource) base.prodSources = [page.lockProdSource]
    else delete base.prodSources
    /*
     * The departmental pin, set and CLEARED the same way - 18 Nov 2026.
     *
     * Clearing it matters for exactly the reason the line above documents: a
     * pin that is set and never removed survives onto every page without one,
     * so walking from Swish Bakery to Procurement would have carried
     * `responsibility: ["Swish Bakery"]` into a page that spans every
     * department, and the server honours what it is sent.
     */
    if (page?.lockResponsibility) base.responsibility = [page.lockResponsibility]
    else delete base.responsibility
    if (!page?.slicers?.includes('status')) delete base.statuses
    const lock = page?.lockNodeTypes
    if (lock?.length) {
      const picked = base.nodeTypes ?? []
      const within = picked.filter((t) => lock.includes(String(t)))
      return { ...base, nodeTypes: within.length ? within : lock }
    }
    const fallback = page?.defaultNodeTypes
    if (fallback?.length && !base.nodeTypes?.length) {
      return { ...base, nodeTypes: fallback }
    }
    return base
  }, [filters, brandCodes, page])

  /**
   * Which option list belongs to which slicer, and to which filter key.
   *
   * A list is fetched when the reader opens that slicer, or when a filter is
   * already set on it — a pill reading "3 selected" has to be able to name them.
   */
  const SLICER_LISTS = {
    location: { list: 'locations', filter: 'locations' },
    product: { list: 'products', filter: 'products' },
    article: { list: 'articles', filter: 'articles' },
    articleName: { list: 'articleNames', filter: 'articles' },
    item: { list: 'items', filter: 'items' },
    recipeGroup: { list: 'recipeGroups', filter: 'recipeGroups' },
    nodeType: { list: 'nodeTypes', filter: 'nodeTypes' },
    category: { list: 'categories', filter: 'categories' },
    supply: { list: 'supply', filter: 'supply' },
    channel: { list: 'channels', filter: 'channels' },
    transferStatus: { list: 'transferStatus', filter: 'transferStatus' },
    recipeKind: { list: 'recipeKinds', filter: 'recipeKinds' },
    status: { list: 'statuses', filter: 'statuses' },
    prepStatus: { list: 'prepStatus', filter: 'prepStatus' },
  }

  /**
   * Option lists are fetched on demand rather than on page load.
   *
   * Each list is its own DAX query against every selected model. The Ingredients
   * page carries six of them and the component list alone is ~2,700 values per
   * brand, so fetching all six up front cost about 4.6 seconds while the page's
   * own data took 1.1 — almost all of it for dropdowns nobody had opened.
   *
   * The set only grows. A list that has been fetched stays in the request, so
   * opening a second slicer does not drop the first one's values.
   */
  const [openedLists, setOpenedLists] = useState(() => new Set())
  const noteListOpened = useCallback((list) => {
    if (!list) return
    setOpenedLists((prev) => (prev.has(list) ? prev : new Set(prev).add(list)))
  }, [])

  // A filter set from elsewhere — a drill-through, a restored selection —
  // pulls its list in too, so the pill can show names instead of raw codes.
  useEffect(() => {
    const active = Object.values(SLICER_LISTS)
      .filter(({ filter }) => (filters[filter] ?? []).length > 0)
      .map(({ list }) => list)
    if (!active.length) return
    setOpenedLists((prev) => {
      const missing = active.filter((l) => !prev.has(l))
      if (!missing.length) return prev
      const next = new Set(prev)
      missing.forEach((l) => next.add(l))
      return next
    })
  }, [filters])

  const slicerNeed = useMemo(
    () =>
      (page?.slicers ?? [])
        .map((id) => SLICER_LISTS[id]?.list)
        .filter((list) => list && openedLists.has(list)),
    [page, openedLists]
  )

  const slicerRequest = useMemo(() => ({ ...scoped, need: slicerNeed }), [scoped, slicerNeed])
  const slicers = useData(api.slicers, slicerRequest, { enabled: brandCodes.length > 0 })
  /*
   * The server's lists, over the defaults — not instead of them.
   *
   * `slicers.data ?? EMPTY_OPTIONS` looked equivalent and was not: the moment
   * the fetch resolved, the whole defaults object was replaced by a response
   * that has no `supply` key, because supply is not a column anything queries —
   * it is derived from whether the warehouse has shipped the article. So the
   * slicer read `undefined` and said "No values available", but only after the
   * data arrived, which is the window nobody looks at it in.
   *
   * Merging keeps the fixed lists present and still lets every fetched list
   * win. Supply is reasserted afterwards so a future response carrying an empty
   * one cannot blank it again.
   */
  const options = useMemo(
    () => ({
      ...EMPTY_OPTIONS,
      ...(slicers.data ?? {}),
      supply: EMPTY_OPTIONS.supply,
      // Fixed like supply, and for the same reason: no endpoint returns it.
      channels: EMPTY_OPTIONS.channels,
      transferStatus: EMPTY_OPTIONS.transferStatus,
      varianceFlag: EMPTY_OPTIONS.varianceFlag,
      oracleRecipe: EMPTY_OPTIONS.oracleRecipe,
      statuses: EMPTY_OPTIONS.statuses,
      recipeKinds: EMPTY_OPTIONS.recipeKinds,
    }),
    [slicers.data]
  )

  /*
   * The production-type slicer offers only what the page admits.
   *
   * Without this, Made In-House would still list RAW. Picking it is harmless -
   * `scoped` intersects the choice with the lock and falls back to the lock -
   * but an option that cannot change anything is a control that lies about
   * what it does.
   */
  /*
   * ...and the supply slicer drops Warehouse for the same reason.
   *
   * Warehouse supply means RAW. A warehouse issues the chicken, not the brined
   * chicken breast, so on a page locked to PREP and PA the option can only ever
   * return nothing - and the server enforces exactly that, narrowing a Warehouse
   * selection to RAW rows. Offering it there is a control that empties the
   * table, which is how it was first reported.
   *
   * Keyed on the page's own `noWarehouse` flag, which only Production carries,
   * so no other page's Supply slicer can change because of this.
   */
  const shownOptions = useMemo(() => {
    const lock = page?.lockNodeTypes
    const next = { ...options }
    if (lock?.length && options?.nodeTypes?.length) {
      next.nodeTypes = options.nodeTypes.filter((t) => lock.includes(String(t)))
    }
    /*
     * Warehouse out, Made In-House in - a swap, not a removal.
     *
     * Taking Warehouse away left the slicer with a single value, so there was
     * no way to ask for anything other than Direct Supply. Made In-House is
     * that other side: the server reads it as "not Direct Supply", which on
     * this page means the prep steps and prepared articles made on site,
     * including the ones carrying no supply label at all.
     */
    if (page?.noWarehouse && next.supply?.length) {
      next.supply = [...next.supply.filter((s) => String(s) !== 'Warehouse'), 'Made In-House']
    }
    return next
  }, [options, page])

  /**
   * Default the window to the last 30 days once the model's calendar is known.
   *
   * Ends yesterday, not today, and must stay in step with the "Last 30 days"
   * preset in the date slicer — today has only part of its sales recorded, and
   * a default that disagreed with the preset would show a raw date range
   * instead of the preset's name.
   */
  useEffect(() => {
    const range = slicers.data?.dateRange
    if (!range?.max || filters.defaultTo) return
    const today = range.today && range.today <= range.max ? range.today : range.max
    // A window restored from a previous visit is the reader's choice; the
    // default only fills in the defaults it is compared against.
    const restored = Boolean(filters.dateFrom && filters.dateTo)
    const end = iso(Math.max(new Date(today).getTime() - DAY, new Date(range.min).getTime()))
    /*
     * Month to date, not the last thirty days — asked for on 2 Sep 2026.
     *
     * Built exactly as the "Month to date" preset builds it, so the slicer opens
     * showing that name rather than a raw pair of dates. The month is the one
     * yesterday falls in, which on the first of a month is the month just gone —
     * the same day the rest of the page is measuring.
     */
    const from = iso(Math.max(new Date(`${end.slice(0, 7)}-01`).getTime(), new Date(range.min).getTime()))
    setFilters((f) => ({
      ...f,
      dateFrom: restored ? f.dateFrom : from,
      dateTo: restored ? f.dateTo : end,
      defaultFrom: from,
      defaultTo: end,
    }))
  }, [slicers.data, filters.defaultTo])

  /**
   * Keep the user's selections when the brand changes.
   *
   * Clearing them was easier but wrong: picking a date, switching brand and
   * finding the date gone is the kind of small betrayal that makes a tool feel
   * unreliable. Instead the window is clamped into the new model's calendar,
   * and any location or product that does not exist in the new brand is
   * dropped — keeping a value the new model has never heard of would silently
   * filter the page down to nothing.
   */
  useEffect(() => {
    const range = slicers.data?.dateRange
    if (!range?.min || !range?.max) return

    setFilters((f) => {
      const clamp = (v) => (!v ? v : v < range.min ? range.min : v > range.max ? range.max : v)
      const trim = (values, allowed) => {
        if (!values?.length || !allowed?.length) return values ?? []
        const ok = new Set(
          allowed.map((o) => String(o !== null && typeof o === 'object' ? o.value : o))
        )
        const kept = values.filter((v) => ok.has(String(v)))
        return kept.length === values.length ? values : kept
      }

      const next = {
        ...f,
        dateFrom: clamp(f.dateFrom),
        dateTo: clamp(f.dateTo),
        defaultFrom: clamp(f.defaultFrom),
        defaultTo: clamp(f.defaultTo),
        locations: trim(f.locations, slicers.data.locations),
        products: trim(f.products, slicers.data.products),
        articles: trim(f.articles, slicers.data.articleNames?.length ? slicers.data.articleNames : slicers.data.articles),
        items: trim(f.items, slicers.data.items),
        recipeGroups: trim(f.recipeGroups, slicers.data.recipeGroups),
        nodeTypes: trim(f.nodeTypes, slicers.data.nodeTypes),
        categories: trim(f.categories, slicers.data.categories),
      }

      // Only commit when something actually moved, or this fires on every load.
      const same = Object.keys(next).every((k) =>
        Array.isArray(next[k]) ? next[k].length === (f[k]?.length ?? 0) : next[k] === f[k]
      )
      return same ? f : next
    })
  }, [slicers.data])

  const ready = Boolean(filters.defaultTo) || page.id === 'production'

  const markUpdated = useCallback(() => setUpdatedAt(Date.now()), [])

  // Re-render once a minute so "updated N mins ago" stays honest.
  useEffect(() => {
    const t = setInterval(() => forceTick((n) => n + 1), 60_000)
    return () => clearInterval(t)
  }, [])

  /**
   * Drill-through: jump to another page with the clicked dimension applied, so
   * the user does not have to re-navigate and re-filter by hand.
   */
  const drill = useCallback((pageId, patch) => {
    setFilters((f) => ({ ...f, ...patch }))
    setTab(pageId)
  }, [])

  const refresh = async () => {
    await api.clearCache().catch(() => {})
    slicers.reload()
    setRefreshNonce((n) => n + 1)
  }

  useEffect(() => {
    pageRef.current?.scrollTo({ top: 0 })
  }, [tab])

  const today = options.dateRange?.today

  return (
    <div className="shell">
      {/*
        * One granted page is still a rail, not a strip.
        *
        * This used to force the collapsed state whenever the account had a
        * single tab, and withhold the toggle with it — the reasoning being that
        * one icon needs no label. What it produced was a 60px column of rail
        * colour holding one unlabelled icon, with nothing to click to widen it:
        * the page had no name, the status line and the sign-out label were both
        * hidden with the rest of the collapsed chrome, and the reader could not
        * undo any of it. An account with one page now gets the same rail as
        * everybody else and the same toggle, so narrow is a choice they make
        * rather than a state they are put in.
        *
        * The "Reports" heading is still held back for a single page — see
        * SideNav. A divider separating one item from nothing is a different
        * question from how wide the rail is.
        */}
      <SideNav
        collapsed={navCollapsed}
        onToggle={() => setNavCollapsed((v) => !v)}
        pages={navPages}
        active={tab}
        onSelect={setTab}
        health={health}
        lastUpdated={relativeTime(updatedAt)}
        onRefresh={refresh}
        user={session?.user}
        onSignOut={onSignedOut}
      />

      <div className="main">
        {/*
          * One header row, from 30 Sep 2026: the page name, then its slicers,
          * then the date and the tools - as the reference arranges it.
          *
          * They were two stacked rows until now. The slicers moved up beside
          * the name rather than under it, and the row wraps when a page carries
          * more of them than fit: Stock Article has six where the reference has
          * four, so wrapping is the behaviour that keeps every page working
          * rather than only the narrow ones.
          */}
        {/*
          * `--inline` puts the slicers on the page name's own line.
          *
          * Only where they fit. Overview and Products offer four slicers and
          * sit comfortably beside the title; Stock Article offers eight, and
          * on that page the same layout would squeeze the page name off the
          * edge - which is why this is a per-page modifier rather than the
          * default. Every other page keeps the tray on its own line.
          */}
        {/*
          * `--inline` lifts the slicers onto the brand's own row.
          *
          * Only Overview and Products, which offer four. Stock Article offers
          * eight and the production pages six, and on those the bar keeps its
          * second row - there is no width at which eight fields fit beside the
          * brand and the tools on an ordinary screen.
          */}
        <header
          className={`appbar${INLINE_SLICER_PAGES.has(page.id) ? ' appbar--inline' : ''}`}
        >
          {/*
            * The brand sits here rather than in the rail, from 1 Oct 2026.
            *
            * It was at the top of the green rail; the reference puts it at the
            * left of the bar and nothing else does, so showing it in both would
            * have printed the wordmark twice about 200px apart. The rail now
            * starts with its REPORTS heading.
            */}
          {/*
            * The drawer trigger, hidden above 640px.
            *
            * It sits before the wordmark so the reader's thumb finds it where
            * every other application puts it. The rail itself is not removed on
            * mobile - it is hidden by CSS and re-rendered inside the drawer, so
            * the same component, the same permissions and the same selected
            * state serve both.
            */}
          <MobileNav
            pages={navPages}
            active={tab}
            onSelect={setTab}
            health={health}
            lastUpdated={relativeTime(updatedAt)}
            onRefresh={refresh}
            user={session?.user}
            onSignOut={onSignedOut}
          />

          <div className="appbar__brand">
            <img className="appbar__logo" src="/swish-logo.png" alt="" />
            <span className="appbar__names">
              <span className="appbar__name">Demand Forecast</span>
              <span className="appbar__tag">Business Performance &amp; Analytics</span>
            </span>
          </div>

          {page.slicers.length > 0 && (
            <div className="topbar">
              <FilterBar
                show={page.slicers}
                options={shownOptions}
                filters={scoped}
                setFilters={setFilters}
                loading={slicers.loading}
                brands={brands}
                selectedBrands={brandCodes}
                onBrandChange={setBrandCodes}
                onNeedOptions={noteListOpened}
                defaults={{ nodeTypes: page.defaultNodeTypes }}
              />
            </div>
          )}
          <div className="topbar__actions">
            {/*
              * Light / dark, first in the actions so it is in the same place
              * on every page - the pages that show no slicers have a shorter
              * bar, and a control that moves is a control people hunt for.
              */}
            <ThemeToggle />
            {/*
              * The page's walkthrough, beside the other controls that act on
              * the page rather than filter it. It rendered inside the grey
              * slicer tray until 1 Oct 2026 and wrapped onto a second line of
              * it, which cost a whole tray row for one button. Same button,
              * same conditions - only its position changed.
              */}
            {page.id === 'component' ? (
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => drill('guide', {})}
                title="A step-by-step walkthrough of this page"
              >
                <IconInfo size={13} />
                How to use this page
              </button>
            ) : PRODUCTION_PAGES.has(page.id) ? (
              /*
                * The production pages open a PANEL rather than navigating.
                *
                * Stock Article's walkthrough is its own page, `guide`, and
                * these pages cannot use it: from 29 Sep 2026 the three
                * making departments hold one page each and nothing else, so
                * `drill('guide')` would send them to a page they may not
                * open - the app falls back to the first page it can and the
                * button looks broken rather than forbidden. A panel is part
                * of the page and needs no grant.
                */
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setGuideFor(page.label)}
                title="What every number on this page means"
              >
                <IconInfo size={13} />
                How to use this page
              </button>
            ) : null}
            {today && <span className="topbar__date">{longDate(today)}</span>}
            {/*
              * Administrators only, because it is a troubleshooting tool rather
              * than part of reading the page — and because the catalogue it
              * opens is served from an admin route, so offering it to anybody
              * else would be a button that answers 403.
              */}
            {Boolean(session?.user?.fullAccess) && page.slicers.length > 0 && (
              <button
                type="button"
                className={`btn btn--ghost${inspecting ? ' btn--on' : ''}`}
                onClick={() => setInspecting((v) => !v)}
                title="Show the measures behind each visual on this page"
                aria-pressed={inspecting}
              >
                {inspecting ? 'Done' : 'Calculations'}
              </button>
            )}
            {/*
              * The mobile Filters button, HERE rather than in the page body.
              *
              * It sat inside `.scroll` as a sticky bar of its own until 1 Nov
              * 2026, which spent a whole row of a 430px phone on one button and
              * left Filters visually detached from Calculations beside it. Asked
              * for in the header; this is the row the header's own controls are
              * already in.
              *
              * `.mbar` is `display: contents` in the phone media query, so the
              * button joins this row directly and the chip strip wraps onto a
              * full-width line underneath it. Above 640px the whole thing is
              * `display: none` exactly as before, and the grey slicer tray is
              * still the filter interface - nothing on a desktop moves.
              */}
            {page.slicers.length > 0 && (
              <MobileFilters
                show={page.slicers}
                options={shownOptions}
                filters={scoped}
                setFilters={setFilters}
                loading={slicers.loading}
                brands={brands}
                selectedBrands={brandCodes}
                onBrandChange={setBrandCodes}
                onNeedOptions={noteListOpened}
                defaults={{ nodeTypes: page.defaultNodeTypes }}
                dateLabel={null}
              />
            )}
          </div>
        </header>

        <div className="scroll" ref={pageRef}>
          {/*
            * The page name, below the bar and scrolling with the content - the
            * arrangement the reference uses. It was inside the bar until
            * 1 Oct 2026, which left the bar carrying both the app's identity
            * and the page's.
            *
            * No line under it: `page.blurb` stopped being printed on request,
            * and the date it would otherwise carry is already in the bar.
            */}
          {/*
            * The mobile filter bar, sticky at the top of the scrolling page.
            *
            * Hidden above 640px, where the grey slicer tray in the header is
            * the filter interface. Below it, that tray is hidden instead and
            * this bar replaces it - a Filters button, the date, and a chip per
            * active slicer, so what is applied can be read without opening
            * anything.
            *
            * It is INSIDE `.scroll` on purpose: sticky to the scrolling
            * container means it cannot cover the app bar above it, and the page
            * title scrolls under it rather than being pushed down the screen.
            */}
          {/* `ownTitle`: the page draws its own title row (Monthly MC Analysis). */}
          {!page.ownTitle && <h1 className="pagetitle">{page.label}</h1>}
          {mailboxResult && (
            <InfoBanner tone={mailboxResult.tone === 'ok' ? 'info' : 'warn'}>
              {mailboxResult.text}
            </InfoBanner>
          )}
          {/*
            * Named, not a grey rectangle - 20 Nov 2026, on request.
            *
            * `key` is the point as much as the fallback is: without it React
            * keeps one Suspense boundary across a page change, and moving from
            * a loaded page to an unloaded one can show the OLD page's content
            * while the new chunk downloads. Keyed on the page id, the boundary
            * is a new one per page, so the card appears for the page actually
            * being fetched and names it.
            */}
          <Suspense key={page.id} fallback={<PageLoader name={page.label} />}>
          {/*
            * The Admin page, by name — not "whichever page is admin-only".
            *
            * This branched on `adminOnly`, which was the same thing for as long
            * as Admin was the only such page. The moment a second one existed,
            * Forecast Insights rendered the user-management screen under its
            * own header: the rail, the title and the slicers were all correct
            * and the body belonged to something else entirely.
            */}
          {page.id === 'admin' ? (
            <Admin session={session} />
          ) : (
            <>
          {/* Named on screen, because "the calculated columns are blank" is what
              an unset warehouse variable looks like from the outside. */}
          {health && health.mode !== 'demo' && health.missingWarehouse?.length > 0 && (
            <InfoBanner tone="warn">
              <strong>Outbound, Outbound MTD, Accuracy and WH forecast will be blank.</strong>{' '}
              <code>{health.missingWarehouse.join(', ')}</code>{' '}
              {health.missingWarehouse.length === 1 ? 'is' : 'are'} not set on this deployment, so
              Warehouse Analytics cannot be read.
            </InfoBanner>
          )}

          {health && health.mode !== 'demo' && health.missingSettings?.length > 0 && (
            <InfoBanner tone="warn">
              Power BI mode is on but <code>{health.missingSettings.join(', ')}</code>{' '}
              {health.missingSettings.length === 1 ? 'is' : 'are'} not set in <code>.env</code>.
            </InfoBanner>
          )}

          {slicers.error ? (
            <ErrorBanner error={slicers.error} onRetry={slicers.reload} />
          ) : (
            <page.Component
              /*
               * Keyed on the page alone, not on the brand selection.
               *
               * With the brands in the key, every tick of a brand box threw the
               * whole page away and built it again: every memo discarded, every
               * chart's SVG destroyed and redrawn, every table re-sorted from
               * nothing — on a page that had only had two props change. It is
               * the single most expensive thing a brand click did, and it did
               * it before any data had even arrived. Filters flow in as props;
               * the data hook reacts to them; nothing needs remounting.
               */
              key={page.id}
              filters={scoped}
              options={options}
              ready={ready}
              refreshNonce={refreshNonce}
              onLoaded={markUpdated}
              onDrill={drill}
              // Some detail is for the people who maintain the numbers rather
              // than the people who read them.
              // The wider answer, not the role. This prop gates COLUMNS and page
              // features - the model-comparison columns here, the Method column on
              // the Sales Plan. Analytics reads those as an administrator does,
              // while the Admin PAGE stays on the role via the rail's `adminOnly`
              // filter. Two questions, two answers, which is what lets one be
              // granted without the other.
              isAdmin={Boolean(session?.user?.fullAccess)}
              // And the warehouse, whose job this page is: the server decides
              // which departments count, so the two sides cannot drift.
              fullDetail={Boolean(session?.user?.fullDetail)}
              /*
               * Who sees the stock columns and the Replenishment Planning
               * table: administrators, Warehouse and Supply Chain.
               *
               * Also the server's answer, from the same function that gates the
               * data itself - so a column can never appear without the figures
               * behind it, nor the reverse.
               */
              stockDetail={Boolean(session?.user?.stockDetail)}
              // Page-scoped: see `noWarehouse` on the Production page.
              noWarehouse={Boolean(page.noWarehouse)}
              // Only the two pages that show prep steps they cannot place.
              prepShared={Boolean(page.prepShared)}
              // The New Store page needs the brand list for its own dropdown:
              // it has no brand picker, because the brand is an input to the
              // forecast rather than a filter over one.
              brands={brands}
            />
          )}
            </>
          )}
          </Suspense>
        </div>
        {guideFor && <GuideProduction label={guideFor} onClose={() => setGuideFor(null)} />}
        <CalcInspector open={inspecting} onClose={() => setInspecting(false)} />
      </div>
    </div>
  )
}

function longDate(iso8601) {
  const d = new Date(`${String(iso8601).slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'UTC' })
}

function relativeTime(ts) {
  if (!ts) return null
  const mins = Math.floor((Date.now() - ts) / 60_000)
  if (mins < 1) return 'just now'
  if (mins === 1) return '1 min ago'
  if (mins < 60) return `${mins} mins ago`
  const hrs = Math.floor(mins / 60)
  return hrs === 1 ? '1 hour ago' : `${hrs} hours ago`
}
