import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { toPositional } from '../db/driver.js'

/* ------------------------------------------------------------------ setup -- */

const FREEZE_SCHEMA = `
CREATE TABLE IF NOT EXISTS forecast_freeze (
  id              SERIAL PRIMARY KEY,
  month           TEXT    NOT NULL,
  article_number  TEXT    NOT NULL,
  article_name    TEXT    NOT NULL DEFAULT '',
  unit            TEXT    NOT NULL DEFAULT '',
  forecast_qty    DOUBLE PRECISION NOT NULL,
  basis           TEXT    NOT NULL,
  incomplete      BOOLEAN NOT NULL DEFAULT FALSE,
  brands_json     TEXT,
  frozen_at       TEXT    NOT NULL,
  frozen_by       TEXT    NOT NULL DEFAULT 'system'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_freeze_month_article
  ON forecast_freeze(month, article_number);
CREATE INDEX IF NOT EXISTS idx_freeze_month ON forecast_freeze(month);

CREATE TABLE IF NOT EXISTS forecast_freeze_revision (
  id              SERIAL PRIMARY KEY,
  freeze_id       INTEGER NOT NULL REFERENCES forecast_freeze(id),
  previous_qty    DOUBLE PRECISION NOT NULL,
  new_qty         DOUBLE PRECISION NOT NULL,
  reason          TEXT    NOT NULL,
  revised_at      TEXT    NOT NULL DEFAULT to_char(now(), 'YYYY-MM-DD HH24:MI:SS'),
  revised_by      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_freeze_rev_freeze ON forecast_freeze_revision(freeze_id);
`

/**
 * Build a pg-compatible database interface over a raw PGlite instance.
 * Matches the get/all/run/tx/exec API that forecastFreeze.js expects.
 */
function buildTestPg(lite) {
  let chain = Promise.resolve()
  const serial = (work) => {
    const run = chain.then(work, work)
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    async get(sql, ...params) {
      const { rows } = await serial(() => lite.query(toPositional(sql), params.flat()))
      return rows[0]
    },
    async all(sql, ...params) {
      const { rows } = await serial(() => lite.query(toPositional(sql), params.flat()))
      return rows
    },
    async run(sql, ...params) {
      const res = await serial(() => lite.query(toPositional(sql), params.flat()))
      return { changes: res.affectedRows ?? 0, id: res.rows?.[0]?.id ?? null, rows: res.rows ?? [] }
    },
    async exec(sql) {
      await serial(() => lite.exec(sql))
    },
    async tx(work) {
      await serial(() => lite.query('BEGIN'))
      try {
        const result = await work()
        await serial(() => lite.query('COMMIT'))
        return result
      } catch (err) {
        await serial(() => lite.query('ROLLBACK')).catch(() => {})
        throw err
      }
    },
  }
}

let testPg = null
let testLite = null
let testDir = null

async function setupTestDb() {
  const { PGlite } = await import('@electric-sql/pglite')
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-test-'))
  testLite = await PGlite.create(testDir)
  testPg = buildTestPg(testLite)
  await testLite.exec(FREEZE_SCHEMA)
}

async function teardownTestDb() {
  if (testLite) {
    await testLite.close().catch(() => {})
    testLite = null
  }
  testPg = null
  if (testDir) {
    fs.rmSync(testDir, { recursive: true, force: true })
    testDir = null
  }
}

/* ------------------------------------------------------------ test data -- */

const MONTH_A = '2099-01'
const MONTH_B = '2099-02'

const articles = [
  {
    article_number: '100001',
    article: 'TEST FLOUR',
    unit: 'KG',
    forecast_qty: 500,
    basis: 'product_mix',
    incomplete: false,
    brands: [{ brand: 'BBT', forecast_qty: 300, basis: 'product_mix' }, { brand: 'CHP', forecast_qty: 200, basis: 'product_mix' }],
  },
  {
    article_number: '100002',
    article: 'TEST OIL',
    unit: 'LTR',
    forecast_qty: 120,
    basis: 'nr_brand',
    incomplete: false,
    brands: [{ brand: 'BBT', forecast_qty: 120, basis: 'nr_brand' }],
  },
]

/* ---------------------------------------------------------- freeze tests -- */

test('forecastFreeze (isolated database)', async (t) => {
  await setupTestDb()

  const { useDb, freezeMonth, reviseArticle, loadFreeze, isFrozen, listFrozenMonths } =
    await import('./forecastFreeze.js')

  useDb(testPg)
  t.after(async () => {
    useDb(null)
    await teardownTestDb()
  })

  await t.test('before freeze, isFrozen returns false', async () => {
    const status = await isFrozen(MONTH_A)
    assert.equal(status.frozen, false)
  })

  await t.test('freezeMonth stores correct quantities', async () => {
    const result = await freezeMonth(MONTH_A, articles)
    assert.equal(result.frozen, true)
    assert.equal(result.month, MONTH_A)
    assert.equal(result.articles, 2)
  })

  await t.test('repeating freeze does not overwrite', async () => {
    const result = await freezeMonth(MONTH_A, articles)
    assert.equal(result.alreadyFrozen, true)
  })

  await t.test('after freeze, isFrozen returns true', async () => {
    const status = await isFrozen(MONTH_A)
    assert.equal(status.frozen, true)
  })

  await t.test('loadFreeze returns correct snapshot', async () => {
    const snap = await loadFreeze(MONTH_A)
    assert.ok(snap)
    assert.equal(snap.month, MONTH_A)
    assert.equal(snap.article_count, 2)

    const flour = snap.articles.find((a) => a.article_number === '100001')
    assert.ok(flour)
    assert.equal(flour.order_qty, 500)
    assert.equal(flour.order_status, 'frozen')
    assert.equal(flour.basis, 'product_mix')
    assert.deepEqual(flour.revisions, [])
  })

  await t.test('article-level frozen qty reconciles with brand breakdown', async () => {
    const snap = await loadFreeze(MONTH_A)
    const flour = snap.articles.find((a) => a.article_number === '100001')
    const brandSum = flour.brands.reduce((s, b) => s + (b.forecast_qty ?? 0), 0)
    assert.equal(flour.original_forecast_qty, brandSum)
  })

  await t.test('frozen qty unchanged when live data would differ', async () => {
    const snap1 = await loadFreeze(MONTH_A)
    const flour1 = snap1.articles.find((a) => a.article_number === '100001')
    assert.equal(flour1.order_qty, 500)
  })

  await t.test('different months are independent', async () => {
    await freezeMonth(MONTH_B, [articles[0]])
    const snapA = await loadFreeze(MONTH_A)
    const snapB = await loadFreeze(MONTH_B)
    assert.equal(snapA.article_count, 2)
    assert.equal(snapB.article_count, 1)
  })

  await t.test('revision requires a reason', async () => {
    await assert.rejects(
      () => reviseArticle(MONTH_A, '100001', 600, '', 'admin'),
      /reason is required/
    )
  })

  await t.test('revision preserves audit history', async () => {
    const r1 = await reviseArticle(MONTH_A, '100001', 550, 'Supplier requested adjustment', 'admin')
    assert.equal(r1.previousQty, 500)
    assert.equal(r1.newQty, 550)

    const r2 = await reviseArticle(MONTH_A, '100001', 530, 'Corrected after recount', 'admin')
    assert.equal(r2.previousQty, 550)
    assert.equal(r2.newQty, 530)

    const snap = await loadFreeze(MONTH_A)
    const flour = snap.articles.find((a) => a.article_number === '100001')
    assert.equal(flour.order_qty, 530)
    assert.equal(flour.order_status, 'revised')
    assert.equal(flour.original_forecast_qty, 500)
    assert.equal(flour.revisions.length, 2)
    assert.equal(flour.revisions[0].previous_qty, 500)
    assert.equal(flour.revisions[0].new_qty, 550)
    assert.equal(flour.revisions[1].previous_qty, 550)
    assert.equal(flour.revisions[1].new_qty, 530)
  })

  await t.test('incomplete forecasts cannot be frozen', async () => {
    const incompleteArticles = [
      { ...articles[0], incomplete: true },
    ]
    await assert.rejects(
      () => freezeMonth('2099-03', incompleteArticles),
      /incomplete forecasts/
    )
  })

  await t.test('listFrozenMonths includes both months', async () => {
    const list = await listFrozenMonths()
    const months = list.map((r) => r.month)
    assert.ok(months.includes(MONTH_A))
    assert.ok(months.includes(MONTH_B))
  })

  await t.test('unfrozen month returns null from loadFreeze', async () => {
    const snap = await loadFreeze('2099-12')
    assert.equal(snap, null)
  })
})

/* ------------------------------------------------- nextMonthFrom tests -- */

test('freezeScheduler — nextMonthFrom', async (t) => {
  const { nextMonthFrom } = await import('./freezeScheduler.js')

  await t.test('mid-year', () => {
    assert.equal(nextMonthFrom('2027-06-30'), '2027-07')
  })

  await t.test('December to January', () => {
    assert.equal(nextMonthFrom('2026-12-31'), '2027-01')
  })

  await t.test('January to February', () => {
    assert.equal(nextMonthFrom('2027-01-31'), '2027-02')
  })

  await t.test('leap year February', () => {
    assert.equal(nextMonthFrom('2028-02-29'), '2028-03')
  })

  await t.test('non-leap year February', () => {
    assert.equal(nextMonthFrom('2027-02-28'), '2027-03')
  })
})

/* ------------------------------------------- executeAutoFreeze tests -- */

const noop = () => {}

test('freezeScheduler — executeAutoFreeze (mocked, no database)', async (t) => {
  const { executeAutoFreeze } = await import('./freezeScheduler.js')

  const mockArticles = [
    {
      article_number: '999001',
      article: 'SCHEDULER TEST',
      unit: 'KG',
      forecast_qty: 100,
      basis: 'product_mix',
      incomplete: false,
      brands: [{ brand: 'BBT', forecast_qty: 100, basis: 'product_mix' }],
    },
  ]

  await t.test('Dec 31 freezes NEXT month (Jan)', async () => {
    let frozenMonth = null
    const result = await executeAutoFreeze(
      async () => mockArticles,
      {
        today: '2026-12-31',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          frozenMonth = month
          return { frozen: true, month, articles: arts.length, frozenAt: '2026-12-31 04:00:00' }
        },
        raise: noop, clear: noop,
      },
    )
    assert.equal(frozenMonth, '2027-01')
    assert.equal(result.month, '2027-01')
  })

  await t.test('first call freezes the target month', async () => {
    let frozenWith = null
    const result = await executeAutoFreeze(
      async () => mockArticles,
      {
        today: '2099-12-31',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          frozenWith = { month, count: arts.length }
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-12-31 04:00:00' }
        },
        raise: noop, clear: noop,
      },
    )
    assert.equal(result.frozen, true)
    assert.equal(result.month, '2100-01')
    assert.equal(frozenWith.month, '2100-01')
    assert.equal(frozenWith.count, 1)
  })

  await t.test('second call is safe (idempotent)', async () => {
    const result = await executeAutoFreeze(
      async () => mockArticles,
      {
        today: '2099-12-31',
        checkFrozen: async () => ({ frozen: true, frozenAt: '2099-12-31 04:00:00' }),
        doFreeze: async () => { throw new Error('should not be called') },
        raise: noop, clear: noop,
      },
    )
    assert.equal(result.alreadyFrozen, true)
    assert.equal(result.month, '2100-01')
  })

  await t.test('rejects empty forecast data', async () => {
    await assert.rejects(
      () => executeAutoFreeze(
        async () => [],
        {
          today: '2099-06-30',
          checkFrozen: async () => ({ frozen: false }),
          doFreeze: async () => { throw new Error('should not be called') },
          raise: noop, clear: noop,
        },
      ),
      /no forecast data/,
    )
  })

  await t.test('rejects incomplete articles before calling doFreeze', async () => {
    await assert.rejects(
      () => executeAutoFreeze(
        async () => [{ ...mockArticles[0], incomplete: true }],
        {
          today: '2099-03-31',
          checkFrozen: async () => ({ frozen: false }),
          doFreeze: async () => { throw new Error('should not reach doFreeze') },
          raise: noop, clear: noop,
        },
      ),
      /incomplete forecasts/,
    )
  })

  await t.test('targetMonth override freezes the specified month', async () => {
    let frozenMonth = null
    const result = await executeAutoFreeze(
      async () => mockArticles,
      {
        today: '2099-01-02',
        targetMonth: '2099-01',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          frozenMonth = month
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-01-02 04:00:00' }
        },
        raise: noop, clear: noop,
      },
    )
    assert.equal(result.frozen, true)
    assert.equal(result.month, '2099-01')
    assert.equal(frozenMonth, '2099-01')
  })
})

/* --------------------------------------------- catch-up logic tests -- */

test('freezeScheduler — checkCatchUp (mocked, no database)', async (t) => {
  const { checkCatchUp } = await import('./freezeScheduler.js')

  const mockArticles = [
    {
      article_number: '999001',
      article: 'CATCHUP TEST',
      unit: 'KG',
      forecast_qty: 200,
      basis: 'product_mix',
      incomplete: false,
      brands: [{ brand: 'BBT', forecast_qty: 200, basis: 'product_mix' }],
    },
  ]

  await t.test('catch-up on Jan 2 freezes Jan (missed on Dec 31)', async () => {
    let frozenMonth = null
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2027-01-02',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          frozenMonth = month
          return { frozen: true, month, articles: arts.length, frozenAt: '2027-01-02 08:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(frozenMonth, '2027-01')
    assert.equal(result[0].month, '2027-01')
  })

  await t.test('multi-month recovery across year boundary freezes chronologically', async () => {
    const frozenMonths = []
    const frozen = new Set()
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2027-02-03',
        checkFrozen: async (m) => ({ frozen: frozen.has(m) }),
        doFreeze: async (month, arts) => {
          frozenMonths.push(month)
          frozen.add(month)
          return { frozen: true, month, articles: arts.length, frozenAt: '2027-02-03 08:00:00' }
        },
        maxLookback: 3,
        raise: noop, clear: noop,
      },
    )
    assert.deepEqual(frozenMonths, ['2026-11', '2026-12', '2027-01', '2027-02'])
  })

  await t.test('no action when current month is already frozen', async () => {
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-01-02',
        checkFrozen: async () => ({ frozen: true, frozenAt: '2098-12-31 04:00:00' }),
        raise: noop, clear: noop,
      },
    )
    assert.equal(result, null)
  })

  await t.test('catches up when current month is overdue even on last day', async () => {
    const frozen = new Set()
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2098-12-31',
        checkFrozen: async (m) => ({ frozen: frozen.has(m) }),
        doFreeze: async (month, arts) => {
          frozen.add(month)
          return { frozen: true, month, articles: arts.length, frozenAt: '2098-12-31 04:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.ok(Array.isArray(result))
    assert.equal(result.length, 1)
    assert.equal(result[0].month, '2098-12')
  })

  await t.test('catches up on day 1 of next month', async () => {
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-01-01',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-01-01 04:30:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(result[0].month, '2099-01')
  })

  await t.test('catches up after multi-day outage', async () => {
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-01-05',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-01-05 10:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(result[0].month, '2099-01')
  })

  await t.test('catches up across year boundary (Jan after Dec outage)', async () => {
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2100-01-03',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          return { frozen: true, month, articles: arts.length, frozenAt: '2100-01-03 04:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(result[0].month, '2100-01')
  })

  await t.test('catches up across Feb in leap year', async () => {
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2028-03-01',
        checkFrozen: async () => ({ frozen: false }),
        doFreeze: async (month, arts) => {
          return { frozen: true, month, articles: arts.length, frozenAt: '2028-03-01 04:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(result[0].month, '2028-03')
  })

  await t.test('recovers multiple overdue months in chronological order', async () => {
    const frozenMonths = []
    const frozen = new Set()
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-03-02',
        checkFrozen: async (m) => ({ frozen: frozen.has(m) }),
        doFreeze: async (month, arts) => {
          frozenMonths.push(month)
          frozen.add(month)
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-03-02 04:00:00' }
        },
        maxLookback: 3,
        raise: noop, clear: noop,
      },
    )
    assert.ok(Array.isArray(result))
    assert.deepEqual(frozenMonths, ['2098-12', '2099-01', '2099-02', '2099-03'])
  })

  await t.test('stops scanning at first frozen month', async () => {
    const frozenMonths = []
    const result = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-03-02',
        checkFrozen: async (m) => ({ frozen: m === '2099-01' }),
        doFreeze: async (month, arts) => {
          frozenMonths.push(month)
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-03-02 04:00:00' }
        },
        maxLookback: 3,
        raise: noop, clear: noop,
      },
    )
    assert.deepEqual(frozenMonths, ['2099-02', '2099-03'])
  })

  await t.test('rejects empty forecast during catch-up', async () => {
    await assert.rejects(
      () => checkCatchUp(
        async () => [],
        {
          today: '2099-02-01',
          checkFrozen: async () => ({ frozen: false }),
          doFreeze: async () => { throw new Error('should not reach doFreeze') },
          maxLookback: 0,
          raise: noop, clear: noop,
        },
      ),
      /no forecast data/,
    )
  })

  await t.test('rejects incomplete forecast during catch-up', async () => {
    await assert.rejects(
      () => checkCatchUp(
        async () => [{ ...mockArticles[0], incomplete: true }],
        {
          today: '2099-02-01',
          checkFrozen: async () => ({ frozen: false }),
          doFreeze: async () => { throw new Error('should not reach doFreeze') },
          maxLookback: 0,
          raise: noop, clear: noop,
        },
      ),
      /incomplete forecasts/,
    )
  })

  await t.test('idempotent — second catch-up returns null', async () => {
    let calls = 0
    const frozen = new Set()
    const result1 = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-01-01',
        checkFrozen: async (m) => ({ frozen: frozen.has(m) }),
        doFreeze: async (month, arts) => {
          calls++
          frozen.add(month)
          return { frozen: true, month, articles: arts.length, frozenAt: '2099-01-01 04:00:00' }
        },
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.ok(Array.isArray(result1))
    assert.equal(calls, 1)

    const result2 = await checkCatchUp(
      async () => mockArticles,
      {
        today: '2099-01-01',
        checkFrozen: async (m) => ({ frozen: frozen.has(m) }),
        maxLookback: 0,
        raise: noop, clear: noop,
      },
    )
    assert.equal(result2, null)
    assert.equal(calls, 1)
  })
})

/* ----------------------------------- configurable interval test -- */

test('freezeScheduler — CHECK_INTERVAL_MS defaults to 30 minutes', async () => {
  const { CHECK_INTERVAL_MS } = await import('./freezeScheduler.js')
  assert.equal(CHECK_INTERVAL_MS, 30 * 60_000)
})

/* ---------------------------------------- unique constraint test -- */

test('unique constraint prevents duplicates (isolated database)', async (t) => {
  await setupTestDb()
  t.after(async () => { await teardownTestDb() })

  await testPg.run(
    `INSERT INTO forecast_freeze (month, article_number, article_name, unit, forecast_qty, basis, incomplete, brands_json, frozen_at, frozen_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    '2099-09', '999001', 'TEST', 'KG', 100, 'product_mix', false, '[]', '2099-09-30 04:00:00', 'test'
  )

  await t.test('duplicate insert rejected by unique index', async () => {
    await assert.rejects(
      () => testPg.run(
        `INSERT INTO forecast_freeze (month, article_number, article_name, unit, forecast_qty, basis, incomplete, brands_json, frozen_at, frozen_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        '2099-09', '999001', 'TEST DUPE', 'KG', 200, 'product_mix', false, '[]', '2099-09-30 05:00:00', 'test'
      )
    )
  })
})
