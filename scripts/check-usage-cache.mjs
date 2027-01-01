#!/usr/bin/env node
/**
 * Offline check for the persistent usage-summary fold cache.
 *
 * Imports a fresh copy of `index.js` for each simulated process, drives the
 * real `usage-summary` route with a fake Host `sessionQuery`, and verifies:
 *
 *   1. a first run folds every listed session and persists completed ones;
 *   2. a later process reuses completed folds without calling
 *      `observeSession()` again, including empty sessions;
 *   3. a live session is always folded fresh, is never served from cache, and
 *      invalidates a stale fold when it is resumed;
 *   4. a malformed cache file is ignored and rebuilt;
 *   5. folds of sessions no longer listed are pruned from the cache.
 *
 * Usage:
 *   node scripts/check-usage-cache.mjs
 *
 * Exit code 0 means every case passed; 1 means at least one failure.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const tempDir = mkdtempSync(join(tmpdir(), 'dsh-usage-cache-check-'))
const cachePath = join(tempDir, 'usage-fold-cache.json')
// Redirect the loader before anything reads the user's real cache file.
process.env.DSH_THEME_USAGE_FOLD_CACHE_FILE = cachePath

const SUMMARY_PATH = '/api/dsh-claude-code-desktop-theme/usage-summary'
const results = []
let crashed = false
let moduleCounter = 0

function check(name, run) {
  try {
    const detail = run()
    results.push({ ok: true, name, detail: detail ?? '' })
  } catch (error) {
    results.push({ ok: false, name, detail: String(error?.message ?? error) })
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message)
}

function expectEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const T0 = Date.UTC(2026, 0, 5, 10, 0, 0)

function header(id, createdAt, extra = {}) {
  return { version: 1, id, createdAt, cwd: '/tmp', isSeeded: false, ...extra }
}

function eventsFor(id) {
  return [
    { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: `model-${id}` } } } },
    { type: 'user/message', time: T0 },
    { type: 'assistant/message', time: T0 + 1000, data: { usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 10 } } },
  ]
}

/**
 * Simulate one DSH Web process: fresh module instance, fresh route cache and
 * fresh in-memory folds, all backed by the same cache file on disk.
 */
async function runProcess(records, eventsById) {
  moduleCounter += 1
  const url = new URL(`../index.js?process=${moduleCounter}`, import.meta.url).href
  const { apply } = await import(url)
  const routes = new Map()
  const observeCounts = new Map()
  const connection = {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => {}
      },
    },
  }
  const sessionQuery = {
    listSessions: async () => records,
    observeSession: async (id) => {
      observeCounts.set(id, (observeCounts.get(id) ?? 0) + 1)
      return { events: eventsById[id] ?? [], [Symbol.dispose]() {} }
    },
  }
  const scope = {
    get: (name) => (name === 'connection' ? connection : name === 'sessionQuery' ? sessionQuery : undefined),
    effect: (run) => run(),
  }
  apply({ inject: (_names, callback) => callback(scope), logger: { warn() {} } })
  const route = routes.get(SUMMARY_PATH)
  expect(route !== undefined, 'usage-summary route was not registered')
  const response = await route.fetch({ json: async () => ({}) })
  const body = await response.json()
  expect(body.ok === true, `summary failed: ${JSON.stringify(body)}`)
  return { body, observeCounts }
}

const readCache = () => JSON.parse(readFileSync(cachePath, 'utf8'))
const cachedIds = () => Object.keys(readCache().sessions).sort()
const observed = (counts) => Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)))
const pass = (name, detail = '') => results.push({ ok: true, name, detail })

try {
  // ── 1–2. cold run persists completed folds; next process reuses them ────
  const rootA = { header: header('a', T0), live: false, persisted: true }
  const emptyB = { header: header('b', T0 + 1), live: false, persisted: true }
  const liveC = { header: header('c', T0 + 2), live: true, persisted: true }
  const events = { a: eventsFor('a'), b: [], c: eventsFor('c') }

  const first = await runProcess([rootA, emptyB, liveC], events)
  expectEqual(first.body.value.ranges.all.messages, 4, 'first run messages (a=2, c=2)')
  expectEqual(first.body.value.ranges.all.tokens, 260, 'first run tokens (2 × 130)')
  expectEqual(JSON.stringify(observed(first.observeCounts)), JSON.stringify({ a: 1, b: 1, c: 1 }), 'first run observes every session')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a', 'b']), 'only non-live sessions are persisted')
  expect(existsSync(cachePath), 'cache file was not written')
  pass('cold run folds every session and persists completed ones', 'a,b cached; live c kept fresh')

  const second = await runProcess([rootA, emptyB, liveC], events)
  expectEqual(second.body.value.ranges.all.messages, 4, 'second run messages')
  expectEqual(JSON.stringify(observed(second.observeCounts)), JSON.stringify({ c: 1 }), 'second run only observes the live session')
  pass('next process reuses completed folds and empty sessions', 'only live c observed')

  // ── 3. ending, resuming and ending a session again ──────────────────────
  const endedC = { ...liveC, live: false }
  const third = await runProcess([rootA, emptyB, endedC], events)
  expectEqual(JSON.stringify(observed(third.observeCounts)), JSON.stringify({ c: 1 }), 'newly completed session is folded once')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a', 'b', 'c']), 'completed live session is persisted')

  const fourth = await runProcess([rootA, emptyB, endedC], events)
  expectEqual(JSON.stringify(observed(fourth.observeCounts)), '{}', 'all completed sessions are served from cache')

  const resumedC = { ...liveC, live: true }
  const fifth = await runProcess([rootA, emptyB, resumedC], events)
  expectEqual(JSON.stringify(observed(fifth.observeCounts)), JSON.stringify({ c: 1 }), 'resumed session is folded fresh')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a', 'b']), 'resumed session evicts its stale fold')

  const sixth = await runProcess([rootA, emptyB, endedC], events)
  expectEqual(JSON.stringify(observed(sixth.observeCounts)), JSON.stringify({ c: 1 }), 're-completed session is folded again, not served stale')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a', 'b', 'c']), 're-completed session is persisted again')
  pass('live session always refolds and resumed sessions evict stale folds')

  // ── 4. malformed cache is ignored and rebuilt ───────────────────────────
  writeFileSync(cachePath, '{not json')
  const corrupt = await runProcess([rootA, emptyB, endedC], events)
  expectEqual(JSON.stringify(observed(corrupt.observeCounts)), JSON.stringify({ a: 1, b: 1, c: 1 }), 'corrupt cache forces a full rebuild')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a', 'b', 'c']), 'corrupt cache is replaced')
  pass('malformed cache file is ignored and rebuilt')

  // ── 5. sessions no longer listed are pruned ─────────────────────────────
  const pruned = await runProcess([rootA], events)
  expectEqual(JSON.stringify(observed(pruned.observeCounts)), '{}', 'remaining session still comes from cache')
  expectEqual(JSON.stringify(cachedIds()), JSON.stringify(['a']), 'removed sessions are pruned from the cache')
  pass('folds for sessions no longer listed are pruned')
} catch (error) {
  crashed = true
  results.push({ ok: false, name: 'unexpected error', detail: String(error?.stack ?? error) })
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail === '' ? '' : ` — ${result.detail}`}`)
}
const failed = results.filter((result) => !result.ok).length
console.log(`\n${results.length - failed}/${results.length} usage-cache cases passed`)
process.exitCode = crashed || failed > 0 ? 1 : 0
