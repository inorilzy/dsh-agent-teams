import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyTicketWait, diagnoseRun } from '../src/run-diagnostics.mjs'

const now = 1_000_000

test('classifyTicketWait covers all wait reasons, precedence, and cold-read degradation', () => {
  const rows = [
    { id: 'A', status: 'INTEGRATED', dependsOn: [] },
    { id: 'B', status: 'RUNNING', dependsOn: [] },
    { id: 'C', status: 'PENDING', dependsOn: ['A', 'B'] },
    { id: 'D', status: 'PENDING', dependsOn: ['A'], agent: 'verifier' },
    { id: 'E', status: 'PENDING', dependsOn: ['A'], agent: 'implementer' },
    { id: 'F', status: 'SUBMITTED', dependsOn: [], livePhase: { stage: 'verify', queuedForCheck: true } },
    { id: 'G', status: 'SUBMITTED', dependsOn: [] },
    { id: 'H', status: 'NEEDS_ATTENTION', dependsOn: [] },
    { id: 'I', status: 'CANCELLED', dependsOn: [] },
  ]

  // Non-waiting statuses return null.
  assert.equal(classifyTicketWait(rows[0], { mode: 'active', rows, now }), null)
  assert.equal(classifyTicketWait(rows[1], { mode: 'active', rows, now }), null)
  assert.equal(classifyTicketWait(rows[7], { mode: 'active', rows, now }), null)
  assert.equal(classifyTicketWait(rows[8], { mode: 'active', rows, now }), null)
  assert.equal(classifyTicketWait(rows[6], { mode: 'active', rows, now }), null)

  // Queued SUBMITTED ticket -> check-queue; train/check cooldown -> retry-cooldown.
  assert.deepEqual(classifyTicketWait(rows[5], { mode: 'active', rows, now }), { kind: 'check-queue' })
  assert.deepEqual(
    classifyTicketWait(rows[6], { mode: 'active', rows, now, checkCooldownAt: now + 5000 }),
    { kind: 'retry-cooldown', until: now + 5000 },
  )

  // Staged and paused run modes.
  assert.deepEqual(classifyTicketWait(rows[2], { mode: 'staged', rows, now }), { kind: 'plan-approval' })
  assert.deepEqual(classifyTicketWait(rows[3], { mode: 'paused', rows, now }), { kind: 'paused' })
  assert.equal(classifyTicketWait(rows[3], { mode: 'cancelled', rows, now }), null)

  // Dependencies with exact done/total counts.
  assert.deepEqual(classifyTicketWait(rows[2], { mode: 'active', rows, now }), {
    kind: 'dependencies',
    done: 1,
    total: 2,
  })

  // Budget blocked.
  assert.deepEqual(classifyTicketWait(rows[3], { mode: 'active', rows, now, budgetBlocked: true }), {
    kind: 'budget',
  })

  // Host capacity vs per-ticket retry cooldown.
  assert.deepEqual(
    classifyTicketWait(
      { ...rows[3], retryAt: now + 2000 },
      { mode: 'active', rows, now, concurrency: { hostCapacityUntil: now + 8000 } },
    ),
    { kind: 'host-capacity', until: now + 8000 },
  )
  assert.deepEqual(
    classifyTicketWait(
      { ...rows[3], retryAt: now + 9000 },
      { mode: 'active', rows, now, concurrency: { hostCapacityUntil: now + 2000 } },
    ),
    { kind: 'retry-cooldown', until: now + 9000 },
  )

  // Role capacity beats session capacity when both are saturated.
  const saturated = {
    sessionActive: 4,
    sessionLimit: 4,
    runActive: 2,
    runLimit: null,
    roleActive: { verifier: 1, implementer: 3 },
    roleLimits: { verifier: 1 },
    hostCapacityUntil: 0,
  }
  assert.deepEqual(classifyTicketWait(rows[3], { mode: 'active', rows, now, concurrency: saturated }), {
    kind: 'role-capacity',
    agent: 'verifier',
    active: 1,
    limit: 1,
  })
  assert.deepEqual(classifyTicketWait(rows[4], { mode: 'active', rows, now, concurrency: saturated }), {
    kind: 'session-capacity',
    active: 4,
    limit: 4,
  })

  // Explicit narrower per-run limit -> run-capacity even while session has spare slots.
  const runCapped = {
    sessionActive: 2,
    sessionLimit: 16,
    runActive: 2,
    runLimit: 2,
    roleActive: {},
    roleLimits: {},
    hostCapacityUntil: 0,
  }
  assert.deepEqual(classifyTicketWait(rows[4], { mode: 'active', rows, now, concurrency: runCapped }), {
    kind: 'run-capacity',
    active: 2,
    limit: 2,
  })

  // Cold/unattached read (no concurrency passed) never fabricates live occupancy counts.
  assert.equal(classifyTicketWait(rows[3], { mode: 'active', rows, now }), null)
})

test('diagnoseRun distinguishes host-capacity from retry-cooldown and enriches worker-capacity', () => {
  const readyTicket = { id: 'T1', status: 'PENDING', attempt: 0, dependsOn: [], agent: 'verifier' }
  const base = { mode: 'active', rows: [readyTicket], now, lastProgressAt: now - 1000 }

  // Host capacity cooldown is distinct from per-ticket retry backoff.
  const hostWait = diagnoseRun({ ...base, capacityUntil: now + 15_000 })
  assert.deepEqual(hostWait, { kind: 'host-capacity', wakeAt: now + 15_000, until: now + 15_000 })

  const retryWait = diagnoseRun({
    ...base,
    rows: [{ ...readyTicket, retryAt: now + 7000 }],
    capacityUntil: 0,
  })
  assert.deepEqual(retryWait, { kind: 'retry-cooldown', wakeAt: now + 7000, until: now + 7000 })

  // Enriched worker-capacity for session, run, and role scopes.
  assert.deepEqual(
    diagnoseRun({
      ...base,
      concurrency: {
        sessionActive: 4,
        sessionLimit: 4,
        runActive: 0,
        runLimit: null,
        roleActive: {},
        roleLimits: {},
        hostCapacityUntil: 0,
      },
    }),
    { kind: 'worker-capacity', scope: 'session', reason: 'session-capacity', active: 4, limit: 4 },
  )

  assert.deepEqual(
    diagnoseRun({
      ...base,
      concurrency: {
        sessionActive: 2,
        sessionLimit: 16,
        runActive: 2,
        runLimit: 2,
        roleActive: {},
        roleLimits: {},
        hostCapacityUntil: 0,
      },
    }),
    { kind: 'worker-capacity', scope: 'run', reason: 'run-capacity', active: 2, limit: 2 },
  )

  assert.deepEqual(
    diagnoseRun({
      ...base,
      concurrency: {
        sessionActive: 1,
        sessionLimit: 16,
        runActive: 0,
        runLimit: null,
        roleActive: { verifier: 1 },
        roleLimits: { verifier: 1 },
        hostCapacityUntil: 0,
      },
    }),
    { kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent: 'verifier', active: 1, limit: 1 },
  )

  // Legacy callers without concurrency still get backward-compatible kind: 'worker-capacity'.
  assert.deepEqual(diagnoseRun({ ...base, workerCapacity: false }), { kind: 'worker-capacity' })
  assert.deepEqual(diagnoseRun({ ...base, presetFull: (a) => a === 'verifier' }), {
    kind: 'worker-capacity',
    scope: 'role',
    reason: 'role-capacity',
    agent: 'verifier',
  })
})

test('classifyTicketWait lets finalVerifier with all superseded deps fall through past dependencies', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'B', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'R1', status: 'INTEGRATED', attempt: 1, landedSha: '1'.repeat(40), dependsOn: [] },
    { id: 'R2', status: 'INTEGRATED', attempt: 1, landedSha: '2'.repeat(40), dependsOn: [] },
    { id: 'V', status: 'PENDING', dependsOn: ['A', 'B'], agent: 'verifier', finalVerifier: true },
  ]
  const supersessions = {
    A: { replacementId: 'R1', replacementSha: '1'.repeat(40) },
    B: { replacementId: 'R2', replacementSha: '2'.repeat(40) },
  }

  assert.equal(classifyTicketWait(rows[4], { mode: 'active', rows, now, supersessions }), null)
  assert.deepEqual(
    classifyTicketWait(rows[4], {
      mode: 'active',
      rows,
      now,
      supersessions,
      concurrency: {
        sessionActive: 1,
        sessionLimit: 16,
        runActive: 1,
        runLimit: null,
        roleActive: { verifier: 1 },
        roleLimits: { verifier: 1 },
        hostCapacityUntil: 0,
      },
    }),
    { kind: 'role-capacity', agent: 'verifier', active: 1, limit: 1 },
  )
  assert.deepEqual(
    classifyTicketWait(rows[4], { mode: 'active', rows, now, supersessions, budgetBlocked: true }),
    { kind: 'budget' },
  )
})

test('classifyTicketWait counts integrated, superseded, and pending deps accurately on finalVerifier', () => {
  const rows = [
    { id: 'A', status: 'INTEGRATED', dependsOn: [] },
    { id: 'B', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'C', status: 'PENDING', dependsOn: [] },
    { id: 'R1', status: 'INTEGRATED', attempt: 1, landedSha: '1'.repeat(40), dependsOn: [] },
    { id: 'V2', status: 'PENDING', dependsOn: ['B', 'C'], agent: 'verifier', finalVerifier: true },
    { id: 'V3', status: 'PENDING', dependsOn: ['A', 'B', 'C'], agent: 'verifier', finalVerifier: true },
    { id: 'VDone', status: 'PENDING', dependsOn: ['A', 'B'], agent: 'verifier', finalVerifier: true },
  ]
  const supersessions = new Map([['B', { replacementId: 'R1', replacementSha: '1'.repeat(40) }]])

  assert.deepEqual(classifyTicketWait(rows[4], { mode: 'active', rows, now, supersessions }), {
    kind: 'dependencies',
    done: 1,
    total: 2,
  })
  assert.deepEqual(classifyTicketWait(rows[5], { mode: 'active', rows, now, supersessions }), {
    kind: 'dependencies',
    done: 2,
    total: 3,
  })
  assert.equal(classifyTicketWait(rows[6], { mode: 'active', rows, now, supersessions }), null)
})

test('classifyTicketWait accepts Map and plain-object supersessions and rejects bare Set', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'R1', status: 'INTEGRATED', attempt: 1, landedSha: '1'.repeat(40), dependsOn: [] },
    { id: 'V', status: 'PENDING', dependsOn: ['A'], agent: 'verifier', finalVerifier: true },
  ]

  assert.equal(classifyTicketWait(rows[2], { mode: 'active', rows, now, supersessions: new Map([['A', { replacementId: 'R1', replacementSha: '1'.repeat(40) }]]) }), null)
  assert.equal(classifyTicketWait(rows[2], { mode: 'active', rows, now, supersessions: { A: { replacementId: 'R1', replacementSha: '1'.repeat(40) } } }), null)
  assert.deepEqual(classifyTicketWait(rows[2], { mode: 'active', rows, now, supersessions: new Set(['A']) }), {
    kind: 'dependencies',
    done: 0,
    total: 1,
  })
  assert.deepEqual(classifyTicketWait(rows[2], { mode: 'active', rows, now, supersessions: null }), {
    kind: 'dependencies',
    done: 0,
    total: 1,
  })
  assert.deepEqual(classifyTicketWait(rows[2], { mode: 'active', rows, now }), {
    kind: 'dependencies',
    done: 0,
    total: 1,
  })
})

test('classifyTicketWait treats cancelled dep as unmet for non-finalVerifier even when superseded', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', dependsOn: [] },
    { id: 'W1', status: 'PENDING', dependsOn: ['A'], agent: 'implementer' },
    { id: 'W2', status: 'PENDING', dependsOn: ['A'], agent: 'verifier', finalVerifier: false },
  ]
  const supersessions = new Set(['A'])

  for (const ticket of [rows[1], rows[2]]) {
    assert.deepEqual(classifyTicketWait(ticket, { mode: 'active', rows, now, supersessions }), {
      kind: 'dependencies',
      done: 0,
      total: 1,
    })
  }
})
