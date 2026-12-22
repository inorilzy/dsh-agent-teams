import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { RunStore, normalizeAppend, normalizeManifest } from '../src/store.mjs'

const checks = {
  unit: [['node', '--test']],
  lint: [['node', '--version']],
}
const start = 'a'.repeat(40)
const tip1 = 'b'.repeat(40)
const tip2 = 'c'.repeat(40)
const src1 = 'd'.repeat(40)
const src2 = 'e'.repeat(40)

function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-supersede-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'run.sqlite')
}

function initRun(db, manifest, extra = {}) {
  return db.init({
    runId: 'run-supersede',
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/run-supersede',
    baseSha: start,
    parentId: 'captain',
    policyHash: 'policy-1',
    manifest,
    ...extra,
  })
}

function assign(id, baseSha = start) {
  return { baseSha, childId: 'child-' + id, path: '/wt/' + id, branch: 'ticket/' + id }
}

function failNeedsAttention(db, id, baseSha = start) {
  const row = db.claim(id, assign(id, baseSha))
  assert.ok(row, 'claimed ' + id)
  assert.equal(db.move(id, row.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: id + ' failed' }), true)
  return db.get(id)
}

function failOutcome(db, id, status, outcome, baseSha = start) {
  const row = db.claim(id, assign(id, baseSha))
  assert.ok(row, 'claimed ' + id)
  assert.equal(
    db.recordOutcome(id, row.lease, {
      attempt: row.attempt,
      childId: row.childId,
      status,
      outcome,
      message: id + ' ' + outcome,
      detail: 'DAG-Outcome: ' + outcome,
    }),
    true,
  )
  return db.get(id)
}

function integrateCode(db, id, { oldTip = start, sourceSha = src1, candidateSha = tip1, complete = true } = {}) {
  const row = db.claim(id, assign(id, oldTip))
  assert.ok(row, 'claimed ' + id)
  assert.equal(db.move(id, row.lease, 'RUNNING', 'SUBMITTED', { sourceSha }), true)
  assert.equal(db.intent(id, row.lease, { oldTip, sourceSha, candidateSha }), true)
  assert.equal(db.finish(id, row.lease, candidateSha, { complete }), true)
  return db.get(id)
}

test('normalizeManifest rejects supersedes fields while normalizeAppend validates, deduplicates, and preserves byte-identical defaults', () => {
  // normalizeManifest disallows supersedes / supersede_reason / supersedeReason
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: [{ id: 'A', title: 'A', supersedes: ['Z'] }] }, checks),
    /only allowed in dag_add/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: [{ id: 'A', title: 'A', supersede_reason: 'because' }] }, checks),
    /only allowed in dag_add/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: [{ id: 'A', title: 'A', supersedeReason: 'because' }] }, checks),
    /only allowed in dag_add/,
  )

  // Omitted fields produce byte-identical output with no extra keys
  const plainManifest = normalizeManifest({ spec_id: 's', tickets: [{ id: 'A', title: 'A', verify: ['unit'] }] }, checks)
  assert.equal(
    JSON.stringify(plainManifest.tickets[0]),
    '{"id":"A","title":"A","prompt":"A","dependsOn":[],"verify":["unit"],"acceptance":[]}',
  )
  assert.equal(Object.hasOwn(plainManifest.tickets[0], 'supersedes'), false)
  assert.equal(Object.hasOwn(plainManifest.tickets[0], 'supersedeReason'), false)

  const plainAppend = normalizeAppend([{ id: 'B', title: 'B', verify: ['unit'] }], checks)
  assert.equal(
    JSON.stringify(plainAppend[0]),
    '{"id":"B","title":"B","prompt":"B","dependsOn":[],"verify":["unit"],"acceptance":[]}',
  )
  assert.equal(Object.hasOwn(plainAppend[0], 'supersedes'), false)
  assert.equal(Object.hasOwn(plainAppend[0], 'supersedeReason'), false)

  // Valid normalizeAppend with deduplication, snake_case and camelCase reasons
  const withSnake = normalizeAppend(
    [{ id: 'R1', title: 'Fix', supersedes: ['A', 'B', 'A'], supersede_reason: '  Covers A and B  ' }],
    checks,
  )
  assert.deepEqual(withSnake[0].supersedes, ['A', 'B'])
  assert.equal(withSnake[0].supersedeReason, 'Covers A and B')
  assert.equal(Object.hasOwn(withSnake[0], 'supersede_reason'), false)
  // Round-trip normalization is idempotent
  assert.deepEqual(normalizeAppend(withSnake, checks), withSnake)

  const exact2000 = 'x'.repeat(2000)
  const withCamel = normalizeAppend(
    [{ id: 'R2', title: 'Fix 2', supersedes: ['A'], supersedeReason: '  ' + exact2000 + '  ' }],
    checks,
  )
  assert.deepEqual(withCamel[0].supersedes, ['A'])
  assert.equal(withCamel[0].supersedeReason, exact2000)

  const withoutReason = normalizeAppend([{ id: 'R3', title: 'Fix 3', supersedes: ['A'] }], checks)
  assert.deepEqual(withoutReason[0].supersedes, ['A'])
  assert.equal(Object.hasOwn(withoutReason[0], 'supersedeReason'), false)

  // Invalid supersedes shapes
  assert.throws(() => normalizeAppend([{ id: 'R', title: 'R', supersedes: [] }], checks), /non-empty array/)
  assert.throws(() => normalizeAppend([{ id: 'R', title: 'R', supersedes: 'A' }], checks), /must be an array/)
  assert.throws(() => normalizeAppend([{ id: 'R', title: 'R', supersedes: null }], checks), /must be an array/)
  assert.throws(() => normalizeAppend([{ id: 'R', title: 'R', supersedes: ['../bad'] }], checks), /safe ID/)
  assert.throws(() => normalizeAppend([{ id: 'R', title: 'R', supersedes: [123] }], checks), /safe ID/)

  // Invalid reason combinations
  assert.throws(
    () =>
      normalizeAppend(
        [{ id: 'R', title: 'R', supersedes: ['A'], supersede_reason: 'a', supersedeReason: 'b' }],
        checks,
      ),
    /cannot specify both/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersede_reason: 'orphan' }], checks),
    /requires non-empty supersedes/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersedeReason: 'orphan' }], checks),
    /requires non-empty supersedes/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersedes: ['A'], supersede_reason: '   ' }], checks),
    /1 to 2000 characters/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersedes: ['A'], supersede_reason: 'x'.repeat(2001) }], checks),
    /1 to 2000 characters/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersedes: ['A'], supersede_reason: 'bad\0text' }], checks),
    /1 to 2000 characters/,
  )
  assert.throws(
    () => normalizeAppend([{ id: 'R', title: 'R', supersedes: ['A'], supersedeReason: 42 }], checks),
    /1 to 2000 characters/,
  )

  // Disallowed with finalVerifier or models fan-out
  assert.throws(
    () =>
      normalizeAppend(
        [{ id: 'R', title: 'R', acceptance: ['ok'], final_verifier: true, supersedes: ['A'] }],
        checks,
      ),
    /final verifier cannot declare supersedes/,
  )
  assert.throws(
    () =>
      normalizeAppend(
        [{ id: 'R', title: 'R', models: [{ model: 'm1' }], supersedes: ['A'] }],
        checks,
      ),
    /cannot be combined with models fan-out/,
  )
})

test('RunStore.append enforces target existence, retryable status, attempt, landedSha, intent, leaf-only, and check-coverage invariants', (t) => {
  const file = tempDb(t)
  const db = new RunStore(file)
  try {
    const manifest = normalizeManifest(
      {
        spec_id: 'append-guards',
        final_verification: { mode: 'required' },
        tickets: [
          { id: 'pending-leaf', title: 'Pending', verify: ['unit'] },
          { id: 'running-leaf', title: 'Running', verify: ['unit'] },
          { id: 'submitted-leaf', title: 'Submitted', verify: ['unit'] },
          { id: 'publishing-leaf', title: 'Publishing', verify: ['unit'] },
          { id: 'integrated-leaf', title: 'Integrated', verify: ['unit'] },
          { id: 'cancelled-leaf', title: 'Cancelled', verify: ['unit'] },
          { id: 'zero-attempt', title: 'Zero attempt NA', verify: ['unit'] },
          { id: 'na-leaf', title: 'NA leaf', verify: ['unit', 'lint'] },
          { id: 'rej-leaf', title: 'Rejected leaf', verify: ['unit'] },
          { id: 'blk-leaf', title: 'Blocked leaf', verify: ['unit'] },
          { id: 'parent-failed', title: 'Parent failed', verify: ['unit'] },
          { id: 'child-of-parent', title: 'Child', depends_on: ['parent-failed'], verify: ['unit'] },
          { id: 'final-check', title: 'Final verifier', depends_on: ['na-leaf', 'rej-leaf', 'blk-leaf'], acceptance: ['all pass'], final_verifier: true },
        ],
      },
      checks,
    )
    initRun(db, manifest)

    // Set up each ticket state
    integrateCode(db, 'integrated-leaf', { oldTip: start, sourceSha: src1, candidateSha: tip1, complete: false })
    db.claim('running-leaf', assign('running-leaf', tip1))

    const sub = db.claim('submitted-leaf', assign('submitted-leaf', tip1))
    assert.equal(db.move('submitted-leaf', sub.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src2 }), true)

    const pub = db.claim('publishing-leaf', assign('publishing-leaf', tip1))
    assert.equal(db.move('publishing-leaf', pub.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src2 }), true)
    assert.equal(db.intent('publishing-leaf', pub.lease, { oldTip: tip1, sourceSha: src2, candidateSha: tip2 }), true)

    assert.equal(db.move('cancelled-leaf', null, 'PENDING', 'CANCELLED'), true)
    assert.equal(db.move('zero-attempt', null, 'PENDING', 'NEEDS_ATTENTION', { message: 'failed before claim' }), true)

    failNeedsAttention(db, 'na-leaf', tip1)
    failOutcome(db, 'rej-leaf', 'REJECTED', 'failed', tip1)
    failOutcome(db, 'blk-leaf', 'BLOCKED', 'blocked', tip1)
    failNeedsAttention(db, 'parent-failed', tip1)

    const add = (tickets) => db.append(normalizeAppend(tickets, checks), { policyHash: 'p' })

    // Unknown target & target in same batch
    assert.throws(() => add([{ id: 'r1', title: 'r1', supersedes: ['ghost'] }]), /does not exist in existing tickets/)
    assert.throws(
      () => add([{ id: 'peer', title: 'peer' }, { id: 'r1', title: 'r1', supersedes: ['peer'] }]),
      /does not exist in existing tickets/,
    )

    // Cannot supersede finalVerifier
    assert.throws(
      () => add([{ id: 'r1', title: 'r1', supersedes: ['final-check'] }]),
      /cannot supersede a final verifier/,
    )

    // Non-retryable statuses
    for (const id of ['pending-leaf', 'running-leaf', 'submitted-leaf', 'publishing-leaf', 'integrated-leaf', 'cancelled-leaf']) {
      assert.throws(
        () => add([{ id: 'r-' + id, title: 'r', verify: ['unit'], supersedes: [id] }]),
        /must be in NEEDS_ATTENTION, REJECTED, or BLOCKED/,
        id + ' must be rejected',
      )
    }

    // Attempt < 1 rejected
    assert.throws(
      () => add([{ id: 'r-zero', title: 'r', verify: ['unit'], supersedes: ['zero-attempt'] }]),
      /has not attempted execution yet/,
    )

    // Ambiguous publish intent (NEEDS_ATTENTION + row in intents) rejected
    assert.equal(db.move('publishing-leaf', pub.lease, 'PUBLISHING', 'NEEDS_ATTENTION', { message: 'ambiguous' }), true)
    assert.throws(
      () => add([{ id: 'r-intent', title: 'r', verify: ['unit'], supersedes: ['publishing-leaf'] }]),
      /active publish intent/,
    )

    // Leaf-only: existing non-final dependent
    assert.throws(
      () => add([{ id: 'r-nonleaf', title: 'r', verify: ['unit'], supersedes: ['parent-failed'] }]),
      /non-final ticket child-of-parent depends on it/,
    )
    // Leaf-only: batch ticket depends on oldId
    assert.throws(
      () =>
        add([
          { id: 'r-leaf', title: 'r', verify: ['unit'], supersedes: ['rej-leaf'] },
          { id: 'b-dep', title: 'b', depends_on: ['rej-leaf'] },
        ]),
      /non-final ticket b-dep depends on it/,
    )
    // Leaf-only: replacement itself depends on oldId
    assert.throws(
      () => add([{ id: 'r-selfdep', title: 'r', depends_on: ['rej-leaf'], verify: ['unit'], supersedes: ['rej-leaf'] }]),
      /cannot depend on superseded ticket/,
    )

    // Check coverage: missing 'lint'
    assert.throws(
      () => add([{ id: 'r-cov', title: 'r', verify: ['unit'], supersedes: ['na-leaf'] }]),
      /must cover verify checks.*lint/,
    )

    // Duplicate target within same batch
    assert.throws(
      () =>
        add([
          { id: 'r-dup-1', title: 'r1', verify: ['unit'], supersedes: ['rej-leaf'] },
          { id: 'r-dup-2', title: 'r2', verify: ['unit'], supersedes: ['rej-leaf'] },
        ]),
      /duplicate supersede target rej-leaf in batch/,
    )

    // Failed batches left nothing behind
    assert.deepEqual(db.appended(), [])

    // Valid append covering NEEDS_ATTENTION + REJECTED + BLOCKED (with finalVerifier depending on them!)
    const added = add([
      {
        id: 'rep-all',
        title: 'Replace failed leaves',
        verify: ['unit', 'lint'],
        supersedes: ['na-leaf', 'rej-leaf', 'blk-leaf'],
        supersede_reason: 'Unified replacement',
      },
    ])
    assert.equal(added.added, true)
    assert.deepEqual(db.get('rep-all').supersedes, ['na-leaf', 'rej-leaf', 'blk-leaf'])
    assert.equal(db.get('rep-all').supersedeReason, 'Unified replacement')
    // final-check automatically gained rep-all as a dependency
    assert.ok(db.get('final-check').dependsOn.includes('rep-all'))

    // Synthetic landedSha guard on a retryable row
    const rawSql = new DatabaseSync(file)
    try {
      rawSql.prepare("UPDATE tickets SET attempt=1, landedSha=? WHERE id='zero-attempt'").run('f'.repeat(40))
    } finally {
      rawSql.close()
    }
    assert.throws(
      () => add([{ id: 'r-landed', title: 'r', verify: ['unit'], supersedes: ['zero-attempt'] }]),
      /already landed/,
    )

    // Read-only and non-final verifier replacement tickets may also declare supersedes when checks match
    const roAgents = { reviewer: { instructions: 'Review.' }, verifier: { instructions: 'Verify.' } }
    const roBatch = normalizeAppend(
      [
        { id: 'ro-rep', title: 'Read-only rep', agent: 'reviewer', supersedes: ['old-ro'] },
        { id: 'ver-rep', title: 'Verifier rep', agent: 'verifier', supersedes: ['old-ver'], supersede_reason: 'Covered' },
      ],
      checks,
      roAgents,
    )
    assert.equal(roBatch[0].kind, 'review')
    assert.deepEqual(roBatch[0].supersedes, ['old-ro'])
    assert.equal(roBatch[1].agent, 'verifier')
    assert.deepEqual(roBatch[1].supersedes, ['old-ver'])
    assert.equal(roBatch[1].supersedeReason, 'Covered')
  } finally {
    db.close()
  }
})

test('RunStore.append enforces no-competing-active-replacement, allows retry-replacement after earlier failure, and preserves idempotent repeat after auto-supersede', (t) => {
  const db = new RunStore(tempDb(t))
  try {
    const manifest = normalizeManifest(
      {
        spec_id: 'competing',
        tickets: [{ id: 'old-1', title: 'Old 1', verify: ['unit'] }],
      },
      checks,
    )
    initRun(db, manifest)
    failNeedsAttention(db, 'old-1', start)

    const add = (tickets) => db.append(normalizeAppend(tickets, checks), { policyHash: 'p' })

    // Append rep-1 targeting old-1
    const b1 = add([{ id: 'rep-1', title: 'Rep 1', verify: ['unit'], supersedes: ['old-1'] }])
    assert.equal(b1.added, true)

    // Competing replacement refused while rep-1 is PENDING
    assert.throws(
      () => add([{ id: 'rep-comp', title: 'Comp', verify: ['unit'], supersedes: ['old-1'] }]),
      /already has an active or integrated replacement: rep-1/,
    )

    // Still refused while rep-1 is RUNNING, SUBMITTED, PUBLISHING
    const r1 = db.claim('rep-1', assign('rep-1', start))
    assert.throws(
      () => add([{ id: 'rep-comp', title: 'Comp', verify: ['unit'], supersedes: ['old-1'] }]),
      /already has an active or integrated replacement: rep-1/,
    )
    assert.equal(db.move('rep-1', r1.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src1 }), true)
    assert.throws(
      () => add([{ id: 'rep-comp', title: 'Comp', verify: ['unit'], supersedes: ['old-1'] }]),
      /already has an active or integrated replacement: rep-1/,
    )
    assert.equal(db.intent('rep-1', r1.lease, { oldTip: start, sourceSha: src1, candidateSha: tip1 }), true)
    assert.throws(
      () => add([{ id: 'rep-comp', title: 'Comp', verify: ['unit'], supersedes: ['old-1'] }]),
      /already has an active or integrated replacement: rep-1/,
    )
    // Roll back publishing -> submitted -> needs_attention (simulating rep-1 failure)
    assert.equal(db.move('rep-1', r1.lease, 'PUBLISHING', 'SUBMITTED'), true)
    assert.equal(db.move('rep-1', r1.lease, 'SUBMITTED', 'NEEDS_ATTENTION', { message: 'rep-1 failed' }), true)

    // Now that rep-1 is in RETRYABLE_STATUSES, rep-2 may target BOTH old-1 and rep-1
    const batch2Def = normalizeAppend(
      [
        {
          id: 'rep-2',
          title: 'Rep 2',
          verify: ['unit'],
          supersedes: ['old-1', 'rep-1'],
          supersede_reason: 'Covers old-1 and failed rep-1',
        },
      ],
      checks,
    )
    const b2 = db.append(batch2Def, { policyHash: 'p' })
    assert.equal(b2.added, true)

    // Integrate rep-2
    integrateCode(db, 'rep-2', { oldTip: start, sourceSha: src2, candidateSha: tip1, complete: false })

    // While rep-2 is INTEGRATED (before supersede even runs), another replacement for old-1 is blocked
    assert.throws(
      () => add([{ id: 'rep-3', title: 'Rep 3', verify: ['unit'], supersedes: ['old-1'] }]),
      /already has an active or integrated replacement: rep-2/,
    )

    // Auto-supersede old-1 and rep-1
    assert.equal(
      db.supersede('old-1', {
        attempt: 1,
        replacementId: 'rep-2',
        replacementSha: tip1,
        tipSha: tip1,
        reason: 'Covers old-1 and failed rep-1',
        mode: 'auto',
        actor: 'dag_add',
      }),
      true,
    )
    assert.equal(
      db.supersede('rep-1', {
        attempt: 1,
        replacementId: 'rep-2',
        replacementSha: tip1,
        tipSha: tip1,
        reason: 'Covers old-1 and failed rep-1',
        mode: 'auto',
        actor: 'dag_add',
      }),
      true,
    )

    // Re-submitting the IDENTICAL batch2Def after auto-supersede ran MUST still return { added: false }!
    const repeat = db.append(batch2Def, { policyHash: 'p' })
    assert.deepEqual(repeat, { ...b2, added: false })

    // A NEW ticket trying to supersede already-superseded old-1 is rejected
    assert.throws(
      () => add([{ id: 'rep-4', title: 'Rep 4', verify: ['unit'], supersedes: ['old-1'] }]),
      /already superseded/,
    )
  } finally {
    db.close()
  }
})

test('RunStore.supersede persists mode/actor with manual defaults and never skips finalVerifier or reviewGate', (t) => {
  const db = new RunStore(tempDb(t))
  try {
    const manifest = normalizeManifest(
      {
        spec_id: 'audit-meta',
        final_verification: { mode: 'required' },
        review_gate: true,
        tickets: [
          { id: 'old-manual', title: 'Old manual', verify: ['unit'] },
          { id: 'old-auto', title: 'Old auto', verify: ['unit'] },
          { id: 'rep', title: 'Rep', verify: ['unit'] },
          {
            id: 'fv',
            title: 'Final verifier',
            depends_on: ['old-manual', 'old-auto', 'rep'],
            acceptance: ['verified'],
            final_verifier: true,
          },
        ],
      },
      checks,
    )
    initRun(db, manifest)
    failNeedsAttention(db, 'old-manual', start)
    failOutcome(db, 'old-auto', 'REJECTED', 'failed', start)
    integrateCode(db, 'rep', { oldTip: start, sourceSha: src1, candidateSha: tip1, complete: false })

    // Invalid mode / actor rejected
    assert.throws(
      () =>
        db.supersede('old-manual', {
          attempt: 1,
          replacementId: 'rep',
          replacementSha: tip1,
          tipSha: tip1,
          reason: 'ok',
          mode: 'bot',
        }),
      /manual or auto/,
    )
    assert.throws(
      () =>
        db.supersede('old-manual', {
          attempt: 1,
          replacementId: 'rep',
          replacementSha: tip1,
          tipSha: tip1,
          reason: 'ok',
          actor: '   ',
        }),
      /supersede actor/,
    )

    // Default manual mode + authenticated-owner actor
    assert.equal(
      db.supersede('old-manual', {
        attempt: 1,
        replacementId: 'rep',
        replacementSha: tip1,
        tipSha: tip1,
        reason: '  Manual reason  ',
      }),
      true,
    )
    // Explicit auto mode + dag_add actor
    assert.equal(
      db.supersede('old-auto', {
        attempt: 1,
        replacementId: 'rep',
        replacementSha: tip1,
        tipSha: tip1,
        reason: 'Auto reason',
        mode: 'auto',
        actor: ' dag_add ',
      }),
      true,
    )

    const map = db.supersessions()
    assert.deepEqual(map.get('old-manual'), {
      replacementId: 'rep',
      replacementSha: tip1,
      tipSha: tip1,
      reason: 'Manual reason',
      mode: 'manual',
      actor: 'authenticated-owner',
    })
    assert.deepEqual(map.get('old-auto'), {
      replacementId: 'rep',
      replacementSha: tip1,
      tipSha: tip1,
      reason: 'Auto reason',
      mode: 'auto',
      actor: 'dag_add',
    })

    // Products are resolved, but finalVerifier and reviewGate are NOT skipped!
    assert.equal(db.productsResolved(), true)
    assert.equal(db.allResolved(), false)
    assert.equal(db.complete(), false)
    assert.equal(db.events().some((e) => e.type === 'run_completed'), false)
  } finally {
    db.close()
  }
})

test('RunStore.recordSupersedeSkipped emits notify:true audit event without holding run or altering ticket state', (t) => {
  const db = new RunStore(tempDb(t))
  try {
    const manifest = normalizeManifest(
      {
        spec_id: 'skip-audit',
        tickets: [
          { id: 'old-1', title: 'Old 1', verify: ['unit'] },
          { id: 'rep-1', title: 'Rep 1', verify: ['unit'] },
        ],
      },
      checks,
    )
    initRun(db, manifest)
    failNeedsAttention(db, 'old-1', start)
    integrateCode(db, 'rep-1', { oldTip: start, sourceSha: src1, candidateSha: tip1, complete: false })

    // Acknowledge prior needs_attention notification so outbox assertions are exact
    for (const n of db.pendingNotifications()) assert.equal(db.ackNotification(n.id), true)

    const revBefore = db.revision()
    const keyBefore = db.candidateKey()

    // Existing old ticket
    assert.equal(
      db.recordSupersedeSkipped('old-1', {
        attempt: 1,
        replacementId: 'rep-1',
        replacementSha: tip1,
        tipSha: tip1,
        reason: 'parent commit is not an ancestor of replacementSha',
        declaredReason: 'Intended replacement',
      }),
      true,
    )

    // Missing ticket ID records with ticketId=null, attempt=null
    assert.equal(
      db.recordSupersedeSkipped('missing-ticket', {
        replacementId: 'rep-1',
        replacementSha: tip1,
        tipSha: tip1,
        reason: 'target ticket not found',
      }),
      true,
    )
    // Omitting attempt for an existing ticket falls back to ticket.attempt
    assert.equal(
      db.recordSupersedeSkipped('old-1', {
        replacementId: 'rep-1',
        reason: 'fallback attempt check',
      }),
      true,
    )

    // Run is NOT held, statuses unchanged, revision and candidateKey unchanged
    assert.equal(db.meta().mode, 'active')
    assert.equal(db.meta().diagnostic, null)
    assert.equal(db.get('old-1').status, 'NEEDS_ATTENTION')
    assert.equal(db.get('rep-1').status, 'INTEGRATED')
    assert.equal(db.revision(), revBefore)
    assert.equal(db.candidateKey(), keyBefore)

    const notices = db.pendingNotifications()
    assert.equal(notices.length, 3)
    assert.equal(notices[0].type, 'ticket_supersede_skipped')
    assert.equal(notices[0].ticketId, 'old-1')
    assert.equal(notices[0].attempt, 1)
    assert.equal(notices[0].parentId, 'captain')
    assert.deepEqual(notices[0].details, {
      targetId: 'old-1',
      replacementId: 'rep-1',
      replacementSha: tip1,
      tipSha: tip1,
      reason: 'parent commit is not an ancestor of replacementSha',
      declaredReason: 'Intended replacement',
      mode: 'auto',
      actor: 'dag_add',
    })

    assert.equal(notices[1].type, 'ticket_supersede_skipped')
    assert.equal(notices[1].ticketId, null)
    assert.equal(notices[1].attempt, null)
    assert.deepEqual(notices[1].details, {
      targetId: 'missing-ticket',
      replacementId: 'rep-1',
      replacementSha: tip1,
      tipSha: tip1,
      reason: 'target ticket not found',
      mode: 'auto',
      actor: 'dag_add',
    })
    assert.equal(notices[2].type, 'ticket_supersede_skipped')
    assert.equal(notices[2].ticketId, 'old-1')
    assert.equal(notices[2].attempt, 1)
    assert.deepEqual(notices[2].details, {
      targetId: 'old-1',
      replacementId: 'rep-1',
      reason: 'fallback attempt check',
      mode: 'auto',
      actor: 'dag_add',
    })

    // Validation errors
    assert.throws(
      () => db.recordSupersedeSkipped('old-1', { replacementId: '', reason: 'x' }),
      /replacementId/,
    )
    assert.throws(
      () => db.recordSupersedeSkipped('old-1', { replacementId: 'rep-1', reason: '   ' }),
      /supersede skip reason/,
    )
    assert.throws(
      () => db.recordSupersedeSkipped('old-1', { attempt: -1, replacementId: 'rep-1', reason: 'x' }),
      /nonnegative integer/,
    )
  } finally {
    db.close()
  }
})
