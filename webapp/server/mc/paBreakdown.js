/**
 * THE COMPLETE ARTICLE BREAKDOWN BENEATH A PA, FROM MC - 2 Dec 2026, on request:
 * "MC Theoretical and Store Consumption should include the complete
 * article-level breakdown, exactly as represented in Product Mix Forecast Qty."
 *
 * A store books a prepared article (PA) as itself - MC's store explosion
 * (REC_EXPLOSION.REX_MIS = 1) stops there, and its ingredients are the
 * kitchen's. Product mix carries every level. This module gives, per PA, what
 * one base unit of it is made of, at every level, from MC's own tables:
 *
 *   REZTOART      the PA article -> the recipe that produces it (1,633 links)
 *   REC_EXPLOSION that recipe exploded through every level, base units
 *   REZEPTUR      REZ_PORTION, how many base units of the PA the recipe makes
 *
 *   per unit(PA, component) = SUM(REX_POT_QTY_BU) / REZ_PORTION
 *
 * VERIFIED 2 Dec 2026 against MC's own product explosions: in the 2,527 product
 * recipes holding exactly one PA, the kitchen lines MC exploded beneath it
 * (REX_MIS = 0) equal this per-unit breakdown x the PA quantity in 2,276 (90%).
 * The other 251 are product explosions that disagree with the PA's current
 * recipe - stale or in another unit (Beef 100 Gram (PA): 1.0 kg of beef per
 * patty in one product recipe, 0.106 kg in the PA's own) - so the PA's own
 * recipe is the one definition used.
 *
 * EVERY LEVEL, NO RECURSION. The explosion already runs to the bottom - a PA
 * inside a PA appears as a line AND its ingredients appear beneath it, as in
 * Product mix, which also carries intermediate PA nodes. Exploding again would
 * count the nested PA's ingredients twice.
 *
 * The recipe is MC's CURRENT one: REC_EXPLOSION holds no history.
 */
import { cached } from '../cache.js'
import { mcSelect } from './oracle.js'
import { canonArticle } from '../powerbi/consumption.js'

const TTL = 6 * 3600

export const BREAKDOWN_SQL = `SELECT pa.art_nummer                                  AS pa_article,
       c.art_nummer                                   AS article,
       MAX(c.art_name)                                AS article_name,
       SUM(x.rex_pot_qty_bu) / MAX(r.rez_portion)     AS per_unit
  FROM reztoart t
  JOIN artikel       pa ON pa.art_id = t.art_id
  JOIN rezeptur      r  ON r.rez_id  = t.rez_id
  JOIN rec_explosion x  ON x.rez_id  = t.rez_id
  JOIN artikel       c  ON c.art_id  = x.art_id
 WHERE r.rez_portion > 0
   AND c.art_id <> pa.art_id
 GROUP BY pa.art_nummer, c.art_nummer`

/**
 * Pure: rows -> { perUnit: Map(pa -> Map(article -> qty)), names: Map(article -> name) }.
 */
export function foldBreakdown(rows) {
  const perUnit = new Map()
  const names = new Map()
  for (const r of rows ?? []) {
    const pa = canonArticle(r.PA_ARTICLE)
    const a = canonArticle(r.ARTICLE)
    const q = Number(r.PER_UNIT)
    if (!pa || !a || pa === a || !Number.isFinite(q) || q === 0) continue
    const m = perUnit.get(pa) ?? new Map()
    m.set(a, (m.get(a) ?? 0) + q)
    perUnit.set(pa, m)
    if (r.ARTICLE_NAME && !names.has(a)) names.set(a, String(r.ARTICLE_NAME).trim())
  }
  return { perUnit, names }
}

/** MC's per-unit breakdown of every PA with a production recipe. Cached six hours. */
export function paBreakdown() {
  return cached(
    'mc-pa-breakdown',
    async () => {
      const started = Date.now()
      const out = foldBreakdown(await mcSelect(BREAKDOWN_SQL))
      console.log(`  [pa-breakdown] ${out.perUnit.size} PAs broken down from MC in ${((Date.now() - started) / 1000).toFixed(1)}s`)
      return out
    },
    { seconds: TTL }
  )
}

/**
 * Pure: add the derived quantities to a map of MC figures keyed `article|...`.
 *
 *   map   Map(key -> { consumption|null, potential })   the DIRECT figures, as MC books them
 *
 * Each entry gains `directConsumption`, `directPotential`, `derivedConsumption`,
 * `derivedPotential`; `consumption` and `potential` become direct + derived.
 * A component the store never books gets an entry of its own (direct 0, or
 * null consumption when the window is uncounted). Derived quantities come only
 * from a PA's own direct figures, never from another derived figure, so
 * nothing is counted twice. A null PA consumption (uncounted) makes the
 * derived consumption null, never zero.
 */
export function explodeMap(map, perUnit, { uncounted = false } = {}) {
  const direct = new Map()
  for (const [k, h] of map) direct.set(k, { c: h.consumption, p: h.potential })
  const derived = new Map() // key -> { c, p }
  for (const [k, d] of direct) {
    const cut = k.indexOf('|')
    const article = cut < 0 ? k : k.slice(0, cut)
    const rest = cut < 0 ? '' : k.slice(cut)
    const parts = perUnit.get(article)
    if (!parts) continue
    for (const [a, q] of parts) {
      const tk = `${a}${rest}`
      const h = derived.get(tk) ?? { c: 0, p: 0 }
      h.c = h.c === null || d.c === null || d.c === undefined ? null : h.c + d.c * q
      h.p += (Number(d.p) || 0) * q
      derived.set(tk, h)
    }
  }
  for (const [k, d] of direct) {
    const h = map.get(k)
    const x = derived.get(k)
    h.directConsumption = d.c
    h.directPotential = d.p
    h.derivedConsumption = x ? x.c : 0
    h.derivedPotential = x ? x.p : 0
    h.consumption = d.c === null || h.derivedConsumption === null ? null : d.c + h.derivedConsumption
    // Potential stays DIRECT: MC does not calculate a theoretical for ingredients
    // it does not track at the store level (RAW articles show Potential COS QTY = 0
    // in MC). Adding derived potential would fabricate a theoretical MC never produced.
    h.potential = d.p
  }
  for (const [k, x] of derived) {
    if (direct.has(k)) continue
    const dc = uncounted ? null : 0
    map.set(k, {
      consumption: dc === null || x.c === null ? null : x.c,
      potential: 0,
      directConsumption: dc,
      directPotential: 0,
      derivedConsumption: x.c,
      derivedPotential: x.p,
    })
  }
  return map
}
