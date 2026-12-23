import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { RunCatalog, mountApproval, readLedger } from '../src/dashboard.mjs'
import { RunStore, normalizeManifest } from '../src/store.mjs'

const now = 1_000_000
const start = 'a'.repeat(40)
const tip1 = 'b'.repeat(40)
const tip2 = 'd'.repeat(40)
const entry = { runId: 'b5-cold', parentId: 'owner' }

function createLedger(t, { budget, tickets } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-b5-dashboard-cold-'))
  const file = join(dir, 'state.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const meta = {
    ...entry,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/b5-cold',
    baseSha: start,
    policyHash: 'p',
    manifest: normalizeManifest({
      spec_id: 'b5-cold',
      final_verification: { mode: 'skip', reason: 'unit test' },
      ...(budget ? { budget } : {}),
      tickets: tickets ?? [
        { id: 'A', title: 'A' },
        { id: 'B', title: 'B' },
      ],
    }),
  }
  const db = new RunStore(file)
  db.init(meta)
  return { db, file, meta, dir }
}

function mountApproveRoute(coordinator, catalog) {
  let handler
  const ctx = {
    connection: {
      fetch: {
        register: (spec) => { handler = spec.fetch },
      },
    },
  }
  mountApproval(ctx, catalog, coordinator, () => undefined)
  return (body) => handler(new Request('http://127.0.0.1/api/agent-teams.approve', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-dsh-agent-teams': '1',
      origin: 'http://127.0.0.1',
      host: '127.0.0.1',
    },
    body: JSON.stringify(body),
  }))
}

test('G07/P03: cold readLedger and RunCatalog expose persisted budget, usage, and budgetBlocked waits', (t) => {
  const { db, file, meta } = createLedger(t, {
    budget: { capMicros: 1000, perAttemptMicros: 600 },
  })
  const a = db.claim('A', { baseSha: start, childId: 'child-A', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'stopped' }), true)
  const raw = new DatabaseSync(file)
  raw.prepare(
    'INSERT INTO worker_usage(childId,seq,ticketId,attempt,lease,observation,createdAt) VALUES (?,?,?,?,?,?,?)',
  ).run('child-A', 1, 'A', 1, a.lease, JSON.stringify({
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    cost: { micros: 250, priceVersion: 'v1' },
  }), now)
  raw.close()
  db.close()

  const cold = readLedger(file, entry, true, 16, {}, now)
  assert.equal(cold.budget.capMicros, 1000)
  assert.equal(cold.budget.perAttemptMicros, 600)
  assert.equal(cold.budget.spentMicros, 250)
  assert.equal(cold.budget.reservedMicros, 350)
  assert.equal(cold.budget.unsettled, 1)
  assert.equal(cold.budget.overcommitted, false)
  assert.equal(cold.budget.blocked, true)
  assert.equal(cold.budget.reservations.length, 1)
  assert.equal('lease' in cold.budget.reservations[0], false)
  assert.deepEqual(cold.usage, {
    state: 'reported',
    requests: 1,
    missingUsage: 0,
    unpriced: 0,
    pricedMicros: 250,
  })
  assert.deepEqual(cold.tickets.find((r) => r.id === 'B').waitReason, { kind: 'budget' })

  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)
  assert.equal(board.selected.budget.blocked, true)
  assert.deepEqual(board.selected.usage, cold.usage)
  const b = board.selected.tickets.find((r) => r.id === 'B')
  assert.equal(b.blocker, 'budget')
  assert.deepEqual(b.waitReason, { kind: 'budget' })
})

test('G07/P03: cold readLedger tolerates legacy ledgers missing budget_reservations and worker_usage tables', (t) => {
  const { db, file, meta } = createLedger(t, {
    budget: { capMicros: 1000, perAttemptMicros: 500 },
  })
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('DROP TABLE worker_usage; DROP TABLE budget_reservations;')
  raw.close()

  const cold = readLedger(file, entry, true, 16, {}, now)
  assert.deepEqual(cold.usage, {
    state: 'unknown',
    requests: 0,
    missingUsage: 0,
    unpriced: 0,
    pricedMicros: null,
  })
  assert.equal(cold.budget.capMicros, 1000)
  assert.equal(cold.budget.spentMicros, 0)
  assert.equal(cold.budget.reservedMicros, 0)
  assert.equal(cold.budget.blocked, false)
  assert.deepEqual(cold.budget.reservations, [])
  assert.equal(cold.tickets.find((r) => r.id === 'A').waitReason, null)

  // A legacy ledger without manifest.budget or either table also omits budget cleanly.
  const noBudget = createLedger(t)
  noBudget.db.close()
  const raw2 = new DatabaseSync(noBudget.file)
  raw2.exec('DROP TABLE worker_usage; DROP TABLE budget_reservations;')
  raw2.close()
  const coldNoBudget = readLedger(noBudget.file, entry, true, 16, {}, now)
  assert.equal('budget' in coldNoBudget, false)
  assert.equal(coldNoBudget.usage.requests, 0)
  assert.equal(coldNoBudget.tickets.find((r) => r.id === 'A').waitReason, null)

  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)
  assert.equal(board.selected.budget.blocked, false)
  assert.equal(board.selected.tickets.find((r) => r.id === 'A').blocker, null)
})

test('G07/P03: cold readLedger safely skips malformed worker_usage rows without TypeError or NaN', (t) => {
  const { db, file } = createLedger(t, {
    budget: { capMicros: 1000, perAttemptMicros: 600 },
  })
  const a = db.claim('A', { baseSha: start, childId: 'child-A', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'failed' }), true)
  db.close()

  const raw = new DatabaseSync(file)
  const insert = raw.prepare(
    'INSERT INTO worker_usage(childId,seq,ticketId,attempt,lease,observation,createdAt) VALUES (?,?,?,?,?,?,?)',
  )
  const rows = [
    JSON.stringify({ usage: { inputTokens: 1, outputTokens: 1 } }), // missing cost key
    JSON.stringify({ usage: { inputTokens: 1, outputTokens: 1 }, cost: {} }), // missing micros key
    JSON.stringify({ usage: { inputTokens: 1, outputTokens: 1 }, cost: { micros: 'bad' } }),
    JSON.stringify({ usage: { inputTokens: 1, outputTokens: 1 }, cost: { micros: -5 } }),
    JSON.stringify({ usage: null, cost: { micros: 1.5 } }),
    JSON.stringify(null),
    '{not-json',
    JSON.stringify({ usage: { inputTokens: 2, outputTokens: 3 }, cost: { micros: 400 } }),
  ]
  rows.forEach((obs, i) => insert.run('child-A', i + 1, 'A', 1, a.lease, obs, now))
  raw.close()

  const cold = readLedger(file, entry, true, 16, {}, now)
  assert.equal(Number.isNaN(cold.budget.spentMicros), false)
  assert.equal(Number.isNaN(cold.budget.reservedMicros), false)
  assert.equal(cold.budget.spentMicros, 400)
  assert.equal(cold.budget.reservedMicros, 200)
  assert.equal(cold.budget.blocked, true)
  assert.equal(cold.budget.reservations[0].observed, 400)
  assert.equal(cold.budget.reservations[0].unknown, 7)
  assert.deepEqual(cold.usage, {
    state: 'partial',
    requests: 8,
    missingUsage: 3,
    unpriced: 7,
    pricedMicros: 400,
  })
  assert.deepEqual(cold.tickets.find((r) => r.id === 'B').waitReason, { kind: 'budget' })
})

test('G04: RunCatalog.read refreshes finalVerifier.waitReason, counts, and complete when filtering invalid supersessions', (t) => {
  const { file, meta, db } = createLedger(t)
  db.close()
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const key = catalog.entries()[0].key

  const board = catalog.read({
    maxWorkers: 16,
    agents: {},
    runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active',
      complete: true,
      budget: { capMicros: 1000, perAttemptMicros: 1000, blocked: true },
      counts: { SUPERSEDED: 1, CANCELLED: 0, INTEGRATED: 1, PENDING: 1 },
      supersessions: {
        A: { replacementId: 'R', replacementSha: tip2, reason: 'stale sha' },
      },
      tickets: [
        { id: 'A', status: 'CANCELLED', attempt: 1, landedSha: null, dependsOn: [] },
        { id: 'R', status: 'INTEGRATED', attempt: 1, landedSha: tip1, dependsOn: [] },
        {
          id: 'V',
          status: 'PENDING',
          finalVerifier: true,
          dependsOn: ['A', 'R'],
          waitReason: { kind: 'budget' },
        },
      ],
    }),
  }, key)

  assert.equal('supersessions' in board.selected, false)
  assert.equal(board.selected.complete, false)
  assert.deepEqual(board.selected.counts, { CANCELLED: 1, INTEGRATED: 1, PENDING: 1 })
  const v = board.selected.tickets.find((r) => r.id === 'V')
  assert.equal(v.blocker, 'dependencies')
  assert.deepEqual(v.waitReason, { kind: 'dependencies', done: 1, total: 2 })

  // A dropped supersession whose target is NEEDS_ATTENTION (not CANCELLED) also restores accurate counts.
  const board2 = catalog.read({
    maxWorkers: 16,
    agents: {},
    runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active',
      complete: false,
      counts: { SUPERSEDED: 1, CANCELLED: 0, INTEGRATED: 1, PENDING: 1 },
      supersessions: {
        A: { replacementId: 'R', replacementSha: tip1, reason: 'not cancelled' },
      },
      tickets: [
        { id: 'A', status: 'NEEDS_ATTENTION', attempt: 1, landedSha: null, dependsOn: [] },
        { id: 'R', status: 'INTEGRATED', attempt: 1, landedSha: tip1, dependsOn: [] },
        { id: 'V', status: 'PENDING', finalVerifier: true, dependsOn: ['A', 'R'], waitReason: null },
      ],
    }),
  }, key)
  assert.deepEqual(board2.selected.counts, { NEEDS_ATTENTION: 1, INTEGRATED: 1, PENDING: 1 })
  assert.deepEqual(board2.selected.tickets.find((r) => r.id === 'V').waitReason, { kind: 'dependencies', done: 1, total: 2 })
})

test('G11: checkChoices rejects reserved captain ID (case-insensitive) with 400 while supersede preserves legacy captain compatibility', async (t) => {
  const { file, meta, db } = createLedger(t)
  db.close()
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const key = catalog.entries()[0].key

  const forwarded = []
  const coordinator = {
    runs: new Map([[file, {}]]),
    approve: async (...args) => {
      forwarded.push(['approve', args])
      return { ok: true }
    },
    supersede: async (...args) => {
      forwarded.push(['supersede', args])
      return { ok: true }
    },
  }
  const post = mountApproveRoute(coordinator, catalog)

  // Both direct and cloned reserved ticket names return 400 before calling coordinator.approve.
  for (const choice of [
    { id: 'CaPtAiN' },
    { id: 'captain', cloneOf: 'A' },
  ]) {
    const res = await post({ key, action: 'approve', choices: [choice] })
    assert.equal(res.status, 400)
    assert.match(await res.text(), /reserved.*captain/i)
  }
  assert.equal(forwarded.length, 0)

  // supersede keeps validId compatibility for historical captain ticket IDs.
  const sup1 = await post({
    key,
    action: 'supersede',
    id: 'captain',
    attempt: 1,
    replacementId: 'R',
    replacementSha: tip1,
    tipSha: tip1,
    reason: 'replace legacy captain ticket',
  })
  assert.equal(sup1.status, 200)

  const sup2 = await post({
    key,
    action: 'supersede',
    id: 'A',
    attempt: 1,
    replacementId: 'captain',
    replacementSha: tip1,
    tipSha: tip1,
    reason: 'historical captain ticket as replacement',
  })
  assert.equal(sup2.status, 200)
  assert.equal(forwarded.length, 2)
  assert.equal(forwarded[0][0], 'supersede')
  assert.equal(forwarded[0][1][1].id, 'captain')
  assert.equal(forwarded[1][1][1].replacementId, 'captain')
})
