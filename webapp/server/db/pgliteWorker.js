/**
 * The local database engine, on its own thread - 2 Dec 2026.
 *
 * PGlite is PostgreSQL compiled to WebAssembly, and it reads its files with
 * SYNCHRONOUS calls. In the main thread every page read of the 6 GB local copy
 * stopped the whole server: a CPU profile on 2 Dec showed 7 seconds of
 * `readSync` under PGlite in a minute and a half, inside freezes in which
 * nobody - not even a sign-in - got an answer. Here those reads block this
 * thread only; the server keeps answering while a query runs.
 *
 * The protocol is one message per statement, answered in order. The main
 * thread (driver.js) still sends them one at a time, exactly as before.
 */
import { parentPort } from 'node:worker_threads'
import { PGlite } from '@electric-sql/pglite'

let lite = null

/** An error's useful fields, since an Error does not cross threads whole. */
const plainError = (err) => {
  const out = { message: String(err?.message ?? err) }
  for (const k of ['code', 'detail', 'hint', 'constraint', 'table', 'column', 'schema', 'severity', 'position', 'where']) {
    if (err?.[k] !== undefined) out[k] = err[k]
  }
  return out
}

parentPort.on('message', async ({ id, op, dir, sql, params }) => {
  try {
    let result = null
    if (op === 'open') {
      lite = await PGlite.create(dir)
    } else if (op === 'query') {
      const res = await lite.query(sql, params)
      result = { rows: res.rows ?? [], affectedRows: res.affectedRows }
    } else if (op === 'exec') {
      await lite.exec(sql)
    } else if (op === 'close') {
      if (lite) await lite.close()
      lite = null
    }
    parentPort.postMessage({ id, ok: true, result })
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: plainError(err) })
  }
})
