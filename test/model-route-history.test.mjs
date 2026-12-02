import { fixtureCleanup } from './fixtures/platform.mjs'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Coordinator } from '../src/coordinator.mjs'
import { readLedger, RunCatalog } from '../src/dashboard.mjs'
import { RunStore, normalizeManifest } from '../src/store.mjs'

const primary = { provider: 'primary', model: 'model-a', reasoningEffort: 'high' }
const backup = { provider: 'backup', model: 'model-b', reasoningEffort: 'low' }
const agents = { implementer: { ...primary, fallbackModels: [backup] } }
const manifest = { spec_id: 'routes', tickets: [{ id: 'A', title: 'A', agent: 'implementer' }] }
const identity = (row) => ({ runId: 'routes', attempt: row.attempt, childId: row.childId, lease: row.lease })
const assignment = (childId) => ({ baseSha: 'base', childId, path: '/work/ticket', branch: 'ticket/A' })
function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'dag-routes-'))
  return { root, cleanup: fixtureCleanup(t, root) }
}

test('route history is durable, attempt-fenced, and identical in live and read-only data without changing approval', (t) => {
  const { root, cleanup } = directory(t), file = join(root, 'state.sqlite')
  let db = new RunStore(file)
  cleanup(() => db.close())
  db.init({
    runId: 'routes', parentId: 'captain', repo: { root, commonDir: join(root, '.git') },
    ref: 'refs/heads/integration/routes', baseSha: 'base', policyHash: 'policy',
    manifest: normalizeManifest(manifest, {}, agents),
  })
  const first = db.claim('A', assignment('first'))
  const revision = db.revision(), frozen = db.get('A').agentSpec, pending = db.pendingNotifications().length
  const initial = { phase: 'initial', route: primary }
  const switched = { phase: 'fallback', from: primary, route: backup, reason: 'TIMEOUT: provider unavailable' }
  assert.equal(db.recordModelRoute('A', identity(first), initial), true)
  assert.equal(db.recordModelRoute('A', identity(first), switched), true)
  const current = db.modelRoutes().get('A')
  assert.deepEqual(current.effectiveRoute, backup)
  assert.deepEqual(current.routeHistory.map((r) => r.phase), ['initial', 'fallback'])
  assert.equal(current.routeHistory[1].reason, switched.reason)
  assert.equal(current.routeHistory[0].attempt, first.attempt)
  assert.equal('lease' in current.routeHistory[0], false)
  assert.equal(db.revision(), revision)
  assert.deepEqual(db.get('A').agentSpec, frozen)
  assert.equal(db.pendingNotifications().length, pending)
  const cold = readLedger(file, { runId: 'routes', parentId: 'captain' }, true, 16).tickets[0]
  assert.deepEqual(cold.approvedRoute, frozen)
  assert.deepEqual(cold.route, cold.approvedRoute)
  assert.deepEqual(cold.effectiveRoute, current.effectiveRoute)
  assert.deepEqual(cold.routeHistory, current.routeHistory)
  db.close()
  db = new RunStore(file)
  assert.deepEqual(db.modelRoutes().get('A'), current, 'a host restart preserves the actual route and reason')
  for (const patch of [{ runId: 'other' }, { attempt: 2 }, { childId: 'other' }, { lease: 'other' }])
    assert.equal(db.recordModelRoute('A', { ...identity(first), ...patch }, switched), false)
  assert.equal(db.move('A', first.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'stopped' }), true)
  assert.equal(db.recordModelRoute('A', identity(first), switched), false)
  assert.equal(db.retry('A'), true)
  const second = db.claim('A', assignment('second'))
  assert.equal(second.attempt, 2)
  assert.equal(db.modelRoutes().has('A'), false, 'a new attempt must not display the previous worker route')
  assert.equal(db.recordModelRoute('A', identity(first), switched), false)
  assert.equal(db.recordModelRoute('A', identity(second), {
    phase: 'initial', route: backup, reason: 'Skipped unavailable routes at startup',
    skipped: [{ ...primary, reason: 'offline' }],
  }), true)
  assert.equal(db.modelRoutes().get('A').routeHistory.length, 1)
  assert.equal(db.modelRoutes().get('A').routeHistory[0].skipped[0].reason, 'offline')
  assert.equal(db.events().filter((e) => e.type === 'model_route_selected').length, 3, 'previous attempts remain auditable')
  db.setMode('cancelled')
  assert.equal(db.recordModelRoute('A', identity(second), switched), false)
})

test('fallback with an unknown inherited source still records the known target route', (t) => {
  const { root, cleanup } = directory(t), db = new RunStore(join(root, 'state.sqlite'))
  cleanup(() => db.close())
  db.init({
    runId: 'routes', parentId: 'captain', repo: { root, commonDir: join(root, '.git') },
    ref: 'refs/heads/integration/routes', baseSha: 'base', policyHash: 'policy',
    manifest: normalizeManifest({ spec_id: 'routes', tickets: [{ id: 'A', title: 'A' }] }),
  })
  const row = db.claim('A', assignment('inherited-child'))
  assert.equal(db.recordModelRoute('A', identity(row), {
    phase: 'fallback', from: { provider: '', model: '', reasoningEffort: '', inherited: true },
    route: backup, reason: 'Host default could not be observed before fallback',
  }), true)
  const saved = db.modelRoutes().get('A')
  assert.deepEqual(saved.effectiveRoute, backup)
  assert.equal(saved.routeHistory[0].from, null)
  assert.equal(saved.routeHistory[0].phase, 'fallback')
  assert.throws(() => db.recordModelRoute('A', identity(row), {
    phase: 'fallback', route: { model: '' },
  }), /non-empty/)
  assert.equal(db.modelRoutes().get('A').routeHistory.length, 1)
})

test('Coordinator wires a fenced route callback and preserves live/read-only parity after cancellation and reopening', async (t) => {
  const { root: cwd, cleanup } = directory(t)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  } }).trim()
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'seed')
  let started, finish
  const launched = new Promise((resolve) => { started = resolve })
  const result = new Promise((resolve) => { finish = resolve })
  const co = new Coordinator({ agents, autoCleanup: false, launch: async (job) => {
    assert.equal(job.onRoute({ phase: 'initial', route: primary }), true)
    assert.equal(job.onRoute({ phase: 'fallback', from: primary, route: backup, reason: 'RATE_LIMIT' }), true)
    started(job)
    return { childId: job.childId, result, dispose: async () => finish({ ok: false, detail: 'cancelled' }) }
  } })
  cleanup(() => co.close())
  const query = { cwd, parentId: 'captain', runId: 'routes' }
  await co.start({ ...query, manifest })
  const job = await launched
  const live = (await co.status(query)).tickets[0]
  const file = [...co.runs.keys()][0]
  const cold = readLedger(file, query, true, 16).tickets[0]
  for (const field of ['approvedRoute', 'effectiveRoute', 'routeHistory']) assert.deepEqual(live[field], cold[field])
  assert.deepEqual(live.approvedRoute, agents.implementer)
  assert.deepEqual(live.effectiveRoute, backup)
  const catalog = new RunCatalog()
  catalog.remember(file, co.runs.get(file).db.meta(), Date.now())
  const board = catalog.read(co, null).selected.tickets[0]
  for (const field of ['approvedRoute', 'effectiveRoute', 'routeHistory']) assert.deepEqual(board[field], live[field])
  await co.cancel(query)
  assert.equal(job.onRoute({ phase: 'fallback', route: primary, reason: 'late callback' }), false)
  await co.close()
  assert.equal(job.onRoute({ phase: 'fallback', route: primary }), false, 'a closed coordinator never touches a closed ledger')
  const reopened = readLedger(file, query, true, 16).tickets[0]
  assert.deepEqual(reopened.effectiveRoute, backup)
  assert.equal(reopened.routeHistory.length, 2)
  const historyBoard = catalog.read({ maxWorkers: 16, runs: new Map(), peek: () => assert.fail('unexpected attach') }, null).selected.tickets[0]
  for (const field of ['approvedRoute', 'effectiveRoute', 'routeHistory']) assert.deepEqual(historyBoard[field], live[field])
})
