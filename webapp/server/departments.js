/**
 * The parts of the business, used in two places.
 *
 * A person has one (it appears on their account and in the usage figures) and
 * so does an email recipient (it says who a report is going to). They share
 * this list deliberately: two lists would drift, and then "Warehouse" on the
 * users page and "Warehouse " on the recipients page would count as two
 * different things in every report that groups on them.
 *
 * A fixed list rather than free text for the same reason — one typo becomes a
 * permanent extra row in the analytics.
 */
export const DEPARTMENTS = [
  'Production',
  'Bakery',
  // Added 29 Sep 2026 with the per-site pages. The spelling matches the page
  // label and the cost centre, so the three never have to be reconciled.
  'YELO Factory',
  'Branches',
  // An area manager covers several branches rather than one. Which branches is
  // set per account under the locations they are granted — this only says what
  // part of the business they belong to.
  'Area Managers',
  'Warehouse',
  'Operations',
  'Analytics',
  'Supply Chain',
  'Procurement',
  // Added 14 Oct 2026. Holds Warehouse Insights and nothing else: the forecast
  // against what actually left the warehouse, which is the page that answers
  // what the stock movement cost against what was planned.
  'Cost Controller',
  // Added 23 Nov 2026. Holds Monthly MC Analysis and nothing else.
  'Costing Team',
  'Finance',
  'Marketing',
  'IT',
  'Management',
]

export const isDepartment = (value) => DEPARTMENTS.includes(value)

/*
 * Departments are matched on their normalised name.
 *
 * The list is fixed and the account form only offers these values, but a
 * department can also arrive from a directory sync or an older row, and
 * "warehouse " or "Warehouse" then matched nothing — which fails open: no
 * restriction found means no restriction applied, and the account sees
 * everything. A lookup that decides who can see what should not turn on a
 * trailing space.
 */
const norm = (v) => String(v ?? '').trim().toLowerCase()

const byNormalisedName = (map) =>
  new Map(Object.entries(map).map(([name, value]) => [norm(name), value]))



/**
 * Departments that belong on the Ingredients page and nowhere else.
 *
 * Separate from the production-type restriction above, and it has to be: these
 * two buy and move the stock, so they need every production type — raw
 * materials, prep steps and the items the kitchens produce — but they have no
 * use for product-level sales figures. "All three types, one page" could not be
 * expressed while the page list was derived from the type list, because having
 * no type restriction meant having no page restriction either.
 *
 * A department named here is confined to these pages whatever its production
 * types are. Anything not named falls through to the rule below it.
 */
/**
 * Which pages a department may open, where its access is narrower than the app.
 *
 * This is now the whole department rule. There used to be a second one beside
 * it that restricted these accounts to particular production types as well —
 * Warehouse to RAW, Production to PA and PREP — and it was removed on 6 Sep
 * 2026 because it answered a question nobody was asking: these departments need
 * the Ingredients page, and they need all of it. Splitting the page by
 * production type hid rows from the people who order them.
 *
 * A department not named here is unrestricted, which is why this is a list of
 * exceptions rather than a permission table. An account needing something
 * different from its department gets an explicit grant instead — see
 * `allowedPages`.
 */
export const DEPARTMENT_PAGES = {
  // These four work from the stock list and nothing else.
  /*
   * The guide goes with the page, not with seniority.
   *
   * These three hold Stock Article and nothing else, and the guide is now that
   * page's own walkthrough — so withholding it kept the instructions from the
   * only people who need them. The "How to use this page" button in the filter
   * bar would have navigated to a page they were not granted.
   */
  /*
   * The three making departments, each confined to its own site - 29 Sep 2026.
   *
   * They held Stock Article and Production, which between them show every
   * site's articles: a bakery manager could read the kitchen's list and the
   * other way round. Each now sees the page for the place it actually works,
   * and nothing else.
   *
   * Two things make that a real restriction rather than a hidden tab. The four
   * per-site pages stopped being `adminOnly`, or the rail would show these
   * accounts nothing at all; and the server derives the production sources an
   * account may see from this same grant, so the shared endpoint behind all six
   * pages cannot be asked for another site's rows - see `allowedProdSources`.
   *
   * No `guide` beside them on purpose: that page is Stock Article's walkthrough,
   * which these accounts no longer hold. Their own pages carry a "How to use
   * this page" panel instead, which needs no grant because it is part of the
   * page.
   */
  Production: ['src-ck'],
  Bakery: ['src-bakery'],
  'YELO Factory': ['src-factory'],
  /*
   * The complete Stock Article page, and nothing else - 30 Sep 2026.
   *
   * It held `madeinhouse` as well, from when Stock Article was split in two.
   * That page is the made-in-house half and belongs to the kitchens; the
   * warehouse buys and moves the BOUGHT half, which is what Stock Article is.
   * `guide` is added automatically by `withGuide`, because it is that page's
   * own walkthrough and the button in its filter bar navigates to it.
   */
  Warehouse: ['component'],
  // Warehouse Insights is the same data as Stock Article, read from the
  // warehouse's side, so anybody trusted with one is trusted with the other.
  /*
   * Stock Article and Warehouse Insights, and nothing else - 1 Oct 2026.
   *
   * `madeinhouse` was dropped: it is the made-in-house half, which belongs to
   * the kitchens that make it, where procurement buys the bought half. `guide`
   * is no longer listed because `withGuide` adds it wherever `component` is
   * granted - listing it here as well only invited the two to drift apart.
   */
  /*
   * The three stock departments hold the same page - 1 Oct 2026.
   *
   * Warehouse, Procurement and Supply Chain buy, move and account for the same
   * bought half, and were reading it through three different grants: Warehouse
   * the complete page, Procurement that plus Warehouse Insights, Supply Chain
   * those plus the made-in-house half. Three people with the same job saw three
   * different lists, and only one of them saw what an administrator saw.
   *
   * `guide` is added by `withGuide`, so it is not listed.
   */
  /*
   * Procurement also holds its own view of that page, from 8 Oct 2026.
   *
   * `procurement` is the same data and the same calculations as `component`,
   * laid out for ordering rather than for reviewing a forecast: three cards
   * (product mix, warehouse, outbound) and a month-by-month grid. Granted
   * beside Stock Article rather than instead of it - the detail table is still
   * where a single article is examined, and this is where a period is planned.
   */
  Procurement: ['component', 'procurement'],
  'Supply Chain': ['component'],
  /*
   * Stock Article, and nothing else - 14 Oct 2026.
   *
   * `guide` is not listed because `withGuide` adds it wherever `component` is
   * granted: that page is Stock Article's own walkthrough, and the "How to use
   * this page" button in its filter bar navigates to it. Without it the button
   * would resolve to a page the account may not open and look broken.
   *
   * It is page-only, like the three stock departments above, and therefore sees
   * every brand and every branch. That is not a choice made here: Stock Article
   * is in `PAGE_ONLY_PAGES`, so `restrictedByPageOnly` reaches the same answer
   * from the grant alone whether or not the department is listed. It IS listed
   * below anyway, so the rule is stated rather than emergent.
   *
   * The reasoning is the page's: WH forecast and Outbound are brand-level facts
   * that refuse a branch filter, so narrowing this account by brand or branch
   * would empty the columns it was given the page for.
   */
  // + Monthly MC Analysis, their own page, 19 Nov 2026.
  /*
   * + Production (`src-ck`) and Swish Bakery (`src-bakery`) - 23 Nov 2026, on
   * request. Costing reads what the kitchen and the bakery make as well as what
   * the warehouse buys. The server's own restriction follows the grant:
   * `allowedResponsibilities` (routes/api.js) narrows these accounts to the
   * Warehouse, Production and Bakery departments' rows - the three pages they
   * hold - and no other.
   */
  'Cost Controller': ['component', 'costing', 'src-ck', 'src-bakery'],
  /*
   * Monthly MC Analysis, and nothing else - 23 Nov 2026, on request.
   *
   * Reads the page only: changing a classification stays with Cost Controller
   * and administrators (`canEditCosting` in routes/costing.js), and the daily
   * variance alert still goes to Cost Controller accounts.
   */
  'Costing Team': ['costing'],
  /*
   * Finance sees the Sales Plan and nothing else, asked for on 24 Sep 2026.
   *
   * The narrowest default in this list, and the only one that grants a page
   * living on the admin router. That router's guard names the three read paths
   * and the one write path individually, so this grant reaches the plan itself
   * and no other administrative route — not the Admin page, not the seasonal
   * shapes, not anything added to that router later.
   *
   * No `guide` beside it: the guide is Stock Article's walkthrough, and the
   * Sales Plan carries its own explanation on the page.
   */
  Finance: ['sales-plan'],
  /*
   * Store Supply & Forecast and Tomorrow's Prep, and nothing else - 21 Dec 2026.
   *
   * Branch staff see the forecast and prep plan for the location they are
   * granted. Brand and location grants already narrow the data; this restricts
   * the pages to the two that are about a single store's daily work.
   */
  Branches: ['stores', 'production'],
}

/**
 * A department restricted to part of the recipe is not shown the pages that are
 * about products rather than components.
 *
 * Node Type is a recipe-side attribute: it has no meaning against a product
 * total, so the Overview, the Products table and the prep plan cannot honour
 * the restriction — they would answer with everything and look like a leak,
 * because they would be one. Ingredients is the page these accounts are for.
 */
/**
 * Departments whose work is the whole brand, not one shop in it.
 *
 * A warehouse ships to every branch, so restricting a warehouse account to a
 * few of them is not a narrower view of their job — it is a narrower view of
 * somebody else's. And it broke the page they are given: both warehouse figures
 * refuse a branch filter, because outbound names a brand and not a branch, so
 * an account carrying branch grants saw the WH forecast blank, Outbound blank,
 * and the four hundred non-recipe rows that only exist because the forecast
 * puts them there missing entirely. "Location: All" in the picker still sent
 * the granted list as a filter, so it did not look like a restriction.
 *
 * Naming the department here removes the *branch* narrowing and nothing else.
 * Brand grants still apply, page grants still apply, and a branch the reader
 * chooses in the slicer is still honoured — it is their question rather than a
 * restriction imposed on them.
 *
 * Five departments are named, confirmed one at a time rather than inferred.
 * Warehouse came first, in September 2026, when a warehouse account was found
 * to be missing half the article list. The other four were confirmed by the
 * business afterwards, for the same reason: each of them orders, buys or
 * produces for the whole brand, so a branch grant narrows somebody else's job
 * rather than their own.
 *
 *   Warehouse      ships to every branch
 *   Supply Chain   plans across every branch
 *   Procurement    buys for every branch
 *   Production     produces for every branch
 *   Bakery         produces for every branch
 *
 * Everything else keeps its branch narrowing. A department belongs here only
 * when somebody has confirmed that its work spans every shop - the failure it
 * causes is silent, so guessing is worse than leaving a department out.
 */
/**
 * Departments whose access is limited by PAGE, and not by data.
 *
 * Asked for on 30 Sep 2026, after a Production account opened its own page and
 * saw 13 articles where an administrator saw 484 on the same filters. Page
 * access was working; the brand grant underneath it was not, and the two
 * restrictions compounded into a page that looked broken rather than narrowed.
 *
 * These three hold exactly one page each - Production `src-ck`, Bakery
 * `src-bakery`, YELO Factory `src-factory` - and that page is already confined
 * to the site they work at, on the server, by `allowedProdSources`. A brand
 * grant on top of it answers a different question ("which brands may they
 * see?") that nobody asked of a kitchen: the kitchen produces for every brand
 * it supplies, so narrowing by brand hides its own work from it.
 *
 * So the page IS the restriction, and within it they see what an administrator
 * sees. Warehouse joined them on 30 Sep 2026 for the same reason: it holds the
 * complete Stock Article page, and a brand or branch grant on top of it hid
 * part of the one list it orders from.
 *
 * This is a deliberate widening of DATA access, and it is safe only because
 * each of these departments is confined to ONE page. Do not add a department
 * here that holds several - the page is doing all the restricting, so a
 * department with a broad page list would end up with broad access.
 */
/*
 * Procurement and Supply Chain joined on 1 Oct 2026, when both were narrowed to
 * the single page Warehouse already held. The warning above is the reason they
 * could not be added before and the reason they can now: the rule is safe only
 * while a department here holds ONE page, and all three now hold Stock Article
 * and nothing else.
 *
 * The Admin page reads this same list to decide which departments hide the
 * per-user Pages, Brands and Locations pickers, so those three are consistent
 * there too - and those grants were being ignored for a page-only account
 * anyway, so offering them was offering a control that did nothing.
 */
export const PAGE_ONLY_DEPARTMENTS = [
  'Warehouse',
  'Procurement',
  'Supply Chain',
  // Holds Stock Article alone - 14 Oct 2026. Listed so the rule is explicit;
  // `restrictedByPageOnly` would reach it from the grant regardless, because
  // `component` is in PAGE_ONLY_PAGES below.
  'Cost Controller',
  /*
   * One page, Monthly MC Analysis - 23 Nov 2026. Listed so the page is the
   * restriction, as it is for Cost Controller: MC Analysis compares brands,
   * and a per-account brand grant on top would show a partial company total
   * that looks like the whole one.
   */
  'Costing Team',
  'Production',
  'Bakery',
  'YELO Factory',
]

const PAGE_ONLY =new Set(PAGE_ONLY_DEPARTMENTS.map(norm))

/**
 * The pages that carry their own restriction, so nothing else has to.
 *
 * Each is confined to one site or to the bought half, and an account that holds
 * one of these and nothing else has already been narrowed by the page itself.
 * `guide` is ignored because it is Stock Article's walkthrough, added
 * automatically beside it and never a restriction of its own.
 */
/*
 * `warehouse` was briefly here on 1 Oct 2026, to let Procurement see the whole
 * page while it held Stock Article AND Warehouse Insights. It was taken out
 * again the same day when the three stock departments were narrowed to Stock
 * Article alone: no department holds Warehouse Insights now, so listing it here
 * would only widen an explicit grant nobody has.
 */
const PAGE_ONLY_PAGES = new Set([
  'component',
  // The same bought half as `component`, laid out for ordering. An account
  // holding it has been narrowed by the page exactly as one holding Stock
  // Article has, so it belongs in this set for the same reason.
  'procurement',
  'src-ck',
  'src-bakery',
  'src-factory',
])

/**
 * Is this account restricted by page alone, seeing all data within it?
 *
 * Answered from the DEPARTMENT and from the account's own page grant, because
 * both routes lead to the same place and only one of them was covered at first.
 * An account confined to `src-ck` by an explicit grant is in exactly the
 * position a Production account is in - one site's page and nothing else - and
 * it was still being narrowed by its brand grant on top, so it saw 150 articles
 * where an administrator saw 691 on identical filters. Reported 30 Sep 2026.
 *
 * Takes the whole user rather than the department name for that reason. A
 * string is still accepted, because `loadScope` knows the department before it
 * has a user object to pass.
 */
export function restrictedByPageOnly(userOrDepartment) {
  if (typeof userOrDepartment === 'string' || userOrDepartment == null) {
    return PAGE_ONLY.has(norm(userOrDepartment))
  }
  const user = userOrDepartment
  if (user.role === 'admin') return false
  if (PAGE_ONLY.has(norm(user.department))) return true

  const granted = allowedPages(user)
  // Null means unrestricted, which is the opposite of what this asks.
  if (!Array.isArray(granted) || !granted.length) return false
  const real = granted.filter((p) => p !== 'guide')
  return real.length > 0 && real.every((p) => PAGE_ONLY_PAGES.has(p))
}

export const BRAND_LEVEL_DEPARTMENTS = [
  'Warehouse',
  'Supply Chain',
  'Procurement',
  'Production',
  'Bakery',
  // Added 30 Sep 2026 with its own page. It was the one making department
  // missing from this list, so a branch grant still narrowed it - and both site
  // figures refuse a branch filter, so its page would have gone blank.
  'YELO Factory',
  /*
   * Added 14 Oct 2026 with the department itself.
   *
   * It holds Stock Article, where WH forecast and Outbound are brand-level
   * facts and refuse a branch filter outright - so an account carrying branch
   * grants would open its one page to a blank warehouse forecast, blank
   * outbound, and the non-recipe rows missing entirely. That is the same
   * failure recorded against the five departments above, and it is prevented
   * the same way: brands are still granted per account, branches no longer
   * narrow within them.
   */
  'Cost Controller',
]

const BRAND_LEVEL = new Set(BRAND_LEVEL_DEPARTMENTS.map(norm))

/** Does this department work across every branch of the brands it holds? */
export const worksAtBrandLevel = (department) => BRAND_LEVEL.has(norm(department))

/**
 * Departments that see the Stock Article page in full, including the
 * Replenishment Planning table.
 *
 * Asked for on 16 Sep 2026. The warehouse stock columns and the planning table
 * were gated on `role === 'admin'`, which was the safe default for a new
 * feature and the wrong rule for this one: the two departments that place the
 * orders could open the page and not see the figures they place them from.
 * `DEPARTMENT_PAGES` above already grants both of them this page - it said they
 * belong here and then the columns said otherwise.
 *
 * NOT the same list as BRAND_LEVEL_DEPARTMENTS, deliberately. That list answers
 * "does this department's work span every branch", and Production and Bakery
 * belong to it because they produce for every branch. This list answers "should
 * this department see supplier names, pending purchase orders and order
 * deadlines", and only the two named were asked for. Widening it is a decision
 * for somebody who can say yes - the same rule the brand-level list states
 * about itself.
 */
/**
 * Departments that see the recipe breakdown behind an article, not just a count.
 *
 * Its own list from 16 Sep 2026. Until then this was read off
 * BRAND_LEVEL_DEPARTMENTS, which exists to answer an unrelated question - "does
 * this department's work span every branch" - and was never chosen for this
 * one. Five departments were in it for the branch rule, and all five silently
 * got the recipe popup as a consequence.
 *
 * Warehouse, Production and Supply Chain are deliberately NOT here, asked for
 * on 16 Sep 2026: they get the COUNT of menu items using an article, which is
 * what they need to know it is used and how widely, without the recipe tree
 * behind it. Each of them keeps everything else it holds - notably Warehouse
 * and Supply Chain keep the Stock group and Replenishment Planning, which are
 * on STOCK_DETAIL_DEPARTMENTS above and untouched by this list.
 *
 * What is left is the two departments whose work is the recipe itself.
 *
 * Splitting the list changes nothing about branch narrowing: all five remain on
 * BRAND_LEVEL_DEPARTMENTS, which is the list that governs it.
 */
/*
 * Management added 21 Sep 2026, asked for directly: Management sees every page
 * and everything on it, bar the administrator pages. It is the one department
 * defined by breadth rather than by a task, so the argument that kept Warehouse
 * and Supply Chain off this list - they need to know an article is used, not
 * what it is used in - does not apply to it.
 */
/*
 * `Cost Controller` added 15 Oct 2026, with the stock columns below.
 *
 * Stock Article is the only page it holds, so "everything on that page" has to
 * include the drill-in behind an article - which menu items use it and at what
 * rate. Without it the article opens a panel that refuses to answer, on the one
 * page the department exists for.
 */
export const RECIPE_DETAIL_DEPARTMENTS = ['Procurement', 'Bakery', 'Management', 'Cost Controller']

const RECIPE_DETAIL = new Set(RECIPE_DETAIL_DEPARTMENTS.map(norm))

/** May this account see which menu items use an article, and at what rate? */
export const seesRecipeDetail = (user) =>
  seesEverything(user) || RECIPE_DETAIL.has(norm(user?.department))

/*
 * Management added 21 Sep 2026, for the same reason and on the same ask.
 *
 * Worth recording what the symptom was, because the page rule and this one are
 * easy to confuse: a Management account could already OPEN Stock Article -
 * `Management` is absent from DEPARTMENT_PAGES, and that list is a list of
 * exceptions, so absence means unrestricted. What it could not see was the
 * warehouse half of the page: the Stock column group, Store SOH, Pending PO and
 * the whole Replenishment Planning table, all of which hang on this list. The
 * tab was there and most of the page was not, which reads as the page missing.
 */
/*
 * Procurement added 1 Oct 2026, with the three stock departments aligned.
 *
 * This list is what the page actually SHOWS, as distinct from who may open it:
 * the Stock column group, Store SOH, Pending PO and the whole Replenishment
 * Planning table hang on it. Procurement held the page without it, so it got
 * the same tab as Warehouse and a visibly smaller page - which is the symptom
 * recorded for Management above, and the reason the two lists are easy to
 * confuse.
 *
 * It is a widening, and it follows from the three being given the same access.
 * If Procurement should not see supplier names, pending orders and order
 * deadlines, this is the line to take it off again - not the page grant.
 */
/**
 * Departments that read every report exactly as an administrator does.
 *
 * Added 5 Oct 2026. The administrator's own department is Analytics, and the
 * analysts are expected to see what the administrator sees: the same rows, the
 * same columns, the same stock and recipe detail, and no brand or branch
 * narrowing.
 *
 * It is NOT the admin role. The role still decides the Admin page, the user
 * and recipient editors, and every write on the admin router. This answers a
 * narrower question - "may this account read everything the reports hold" - so
 * granting it cannot hand anybody the ability to change access, accounts or
 * the sales plan.
 *
 * One list, read by `seesEverything` below, which the stock-detail, recipe-
 * detail and data-scope rules all defer to. Adding a department here gives it
 * all three at once rather than three separate edits that can drift.
 */
export const FULL_ACCESS_DEPARTMENTS = ['Analytics']

const FULL_ACCESS = new Set(FULL_ACCESS_DEPARTMENTS.map(norm))

/** Does this account read every report as an administrator does? */
export const seesEverything = (user) =>
  user?.role === 'admin' || FULL_ACCESS.has(norm(user?.department))

/*
 * `Cost Controller` added 15 Oct 2026, on request: it needs Store SOH, the
 * warehouse opening and closing readings, pending POs and Store DTL - the whole
 * stock group - because costing the movement is the job the department exists
 * for and the page is the only one it holds.
 *
 * It carries the same caveats as for every other department here: store stock
 * is still settling, and the Replenishment Planning table this also unlocks
 * issues an instruction rather than reporting a measurement.
 */
export const STOCK_DETAIL_DEPARTMENTS = [
  'Warehouse',
  'Procurement',
  'Supply Chain',
  'Management',
  'Cost Controller',
]

const STOCK_DETAIL = new Set(STOCK_DETAIL_DEPARTMENTS.map(norm))

/**
 * May this account see the stock and planning columns?
 *
 * Takes the whole user rather than the department, because the answer is "admin
 * OR one of those departments" and both halves belong in one place. The server
 * enforces it on the data and the client asks the same function's answer
 * through the session, so the columns and the figures behind them can never
 * disagree about who is allowed them.
 */
export const seesStockDetail = (user) =>
  seesEverything(user) || STOCK_DETAIL.has(norm(user?.department))

const PAGES_BY_NAME = byNormalisedName(DEPARTMENT_PAGES)

/** The pages this department may see by default, or null for all of them. */
export const pagesFor = (department) => PAGES_BY_NAME.get(norm(department)) ?? null

/**
 * Every page id the app has, so a grant can be checked against something real.
 *
 * Kept here rather than imported from the client, because the server is what
 * enforces this and it cannot depend on the bundle to know what it is
 * enforcing. A page added there and not here simply cannot be granted, which is
 * the safe direction for the mistake to fail in.
 */
export const PAGE_IDS = [
  'summary',
  'product',
  'component',
  // Split out of `component` on 27 Sep 2026: Stock Article kept RAW, this took
  // PREP and PA. Anything that could open the old page is given both, or it
  // silently loses half the articles it used to see.
  'madeinhouse',
  /*
   * Production carved up by where an article is actually made - Central
   * Kitchen / CPU, Bakery, Yelo Factory, and the ones nothing classifies yet.
   * Listed here so access can be granted per site: a bakery manager has no
   * business reading the kitchen's list.
   *
   * All four read the same endpoint as `madeinhouse` and differ only in the
   * production source they pin, so a grant here controls the page, not the
   * data behind it.
   */
  'src-ck',
  'src-bakery',
  'src-factory',
  'src-none',
  /*
   * Others - 18 Nov 2026. The articles no department is responsible for.
   *
   * Grantable like the rest, and narrowed server-side the same way: holding it
   * alone restricts the account to rows `responsibility.js` places in `Others`
   * - see `RESPONSIBILITY_BY_PAGE` in routes/api.js.
   */
  'src-others',
  // Store Supply & Forecast - 3 Dec 2026: one store's product and article forecast.
  'stores',
  // Prepare Production Plan - 6 Dec 2026: PM forecast per article per warehouse for a production date.
  'prod-plan',
  /*
   * Procurement's own view of Stock Article - 8 Oct 2026.
   *
   * Its own id, not a mode of `component`, because access is granted per page
   * id and the two are granted separately: a department may hold the ordering
   * view without the detail table, or the other way round.
   */
  'procurement',
  /*
   * Consumption variance - 8 Nov 2026.
   *
   * Our theoretical consumption against the outlets' own, from the Oracle
   * extracts in the FM Sales model. Its own id for the same reason Procurement
   * has one: it reads the Stock Article endpoint but is granted separately, and
   * it is administrator-only while the two recipe engines are being compared.
   */
  'consumption',
  /*
   * Monthly MC Analysis - 19 Nov 2026. The Costing Department's page: MC
   * theoretical against actual per article per brand, with the Recipe /
   * Non-Recipe classification they maintain. Anyone it is granted to may read
   * it; only Cost Controller and administrators may change a classification
   * (routes/costing.js `canEditCosting`).
   */
  'costing',
  'warehouse',
  'production',
  'guide',
  'admin',
  'wh-analysis',
  'sales-plan',
]

/**
 * The guide travels with the page it documents.
 *
 * `DEPARTMENT_PAGES` already pairs the two, but an explicit per-account grant
 * wins over the department default — so an account granted `['component']` and
 * nothing else got the "How to use this page" button in its filter bar with no
 * page behind it. The click resolved to a page the account may not open, the
 * app fell back to the first one it may, and the button looked broken rather
 * than forbidden. Administrators were the only readers it worked for, because
 * they are unrestricted.
 *
 * Applied to both answers below rather than to the grant, so it holds however
 * the access was given: by grant, by department, or by default.
 */
const withGuide = (pages) =>
  pages.includes('component') && !pages.includes('guide') ? [...pages, 'guide'] : pages

/**
 * What one account may open — the whole rule, in one place.
 *
 * An explicit grant on the account wins. It is stored per user so somebody in
 * Production can be given the Overview without every other Production account
 * getting it too, which the department rule alone could never express.
 *
 * With no grant, the department's default applies; with neither, the account is
 * unrestricted. Administrators are never restricted — an admin who could lock
 * themselves out of the admin page would be a support call with no way back.
 */
/**
 * May this account use the Sales Plan, which lives on the admin router?
 *
 * DELIBERATELY not "does allowedPages include sales-plan". That answer is true
 * for every unrestricted account, because the fall-through there is the whole
 * report list — so reading the page grant would have handed Marketing,
 * Management and every account with no department set both read AND write
 * access to next year's sales targets, which nobody asked for. Caught on
 * 24 Sep 2026 while testing the Finance grant that prompted this.
 *
 * So access has to be EXPLICIT, by one of exactly two routes:
 *
 *   - the account carries a per-account page grant naming `sales-plan`
 *   - its department has a DEPARTMENT_PAGES default naming `sales-plan`
 *
 * Being merely unrestricted is not enough. This is the one page where "no rule
 * found" must fail closed rather than open, because the router behind it is the
 * administrative one and every other path on it is admin-only.
 */
export function maySeeSalesPlan(user) {
  if (!user) return false
  // Analytics reads it for the same reason an administrator does - see
  // FULL_ACCESS_DEPARTMENTS. Reading only; the writes on that router are still
  // the admin role's.
  if (seesEverything(user)) return true

  const granted = Array.isArray(user.pages)
    ? user.pages
    : typeof user.pages === 'string' && user.pages.trim()
      ? (() => {
          try {
            return JSON.parse(user.pages)
          } catch {
            return null
          }
        })()
      : null

  // An explicit grant decides it, in both directions: an account given
  // ['summary'] is not on the Sales Plan even if its department would be.
  if (Array.isArray(granted) && granted.length) return granted.includes('sales-plan')

  const dept = pagesFor(user.department)
  return Array.isArray(dept) && dept.includes('sales-plan')
}

export function allowedPages(user) {
  if (user?.role === 'admin') return null

  /*
   * Everyone else is measured against the report pages, never Admin.
   *
   * Admin was only ever kept out of the rail by a flag on the client and by
   * `requireRole` on its own routes — so it was never really part of this rule,
   * and a grant naming it would have been honoured. Subtracting it here means
   * one place decides, and the answer is the same whether it is asked by the
   * rail or by the route.
   */
  // Neither of the administrator-only pages is grantable to anybody else.
  const REPORTS = PAGE_IDS.filter((p) => p !== 'admin' && p !== 'wh-analysis')

  const granted = Array.isArray(user?.pages)
    ? user.pages
    : typeof user?.pages === 'string' && user.pages.trim()
      ? JSON.parse(user.pages)
      : null

  if (Array.isArray(granted) && granted.length) {
    const valid = granted.filter((p) => REPORTS.includes(p))
    // A grant of nothing valid is a mistake, not an instruction to lock the
    // account out of every page it has.
    if (valid.length) return withGuide(valid)
  }

  return withGuide(pagesFor(user?.department) ?? REPORTS)
}


