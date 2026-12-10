import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const read = (rel) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), rel), 'utf8')

/*
 * resolveSession regression — 10 Dec 2026.
 *
 * The SQL selected u.pages but the returned object omitted it, so per-account
 * page grants were silently ignored. allowedPages fell through to the department
 * default, which could deny a page the account had been explicitly granted.
 * The user saw a perpetual loading spinner on Stock Article while other pages
 * worked, and the client's 403→refresh loop kept it spinning.
 */

test('resolveSession returns the pages field from the database row', () => {
  const src = read('./sessions.js')
  const fn = src.match(/export async function resolveSession[\s\S]*?\n}/)[0]
  assert.match(fn, /u\.pages/, 'SQL must select u.pages')
  assert.match(fn, /pages:\s*row\.pages/, 'returned object must include pages from row')
})

test('resolveSession returns department alongside pages', () => {
  const src = read('./sessions.js')
  const fn = src.match(/export async function resolveSession[\s\S]*?\n}/)[0]
  assert.match(fn, /department:\s*row\.department/, 'returned object must include department')
})
