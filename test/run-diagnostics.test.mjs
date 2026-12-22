import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { diagnoseRun, diagnosticIdentity } from '../src/run-diagnostics.mjs'

const b = { id:'B', status:'NEEDS_ATTENTION', attempt:2, dependsOn:[] }
const c = { id:'C', status:'PENDING', attempt:0, dependsOn:['B'] }
const d = { id:'D', status:'PENDING', attempt:0, dependsOn:['C'] }
const a = { id:'A', status:'RUNNING', attempt:1, dependsOn:[] }
const args = { mode:'active', rows:[b,c,d], now:500000, lastProgressAt:300000 }

test('whole-run diagnosis follows transitive dependencies and checks the exact attempt', () => {
  const wrong = diagnoseRun({ ...args, failedChecks:new Map([['B',{attempt:1, checkId:'old'}]]) })
  assert.equal(wrong.roots[0].checkId, null)
  const match = diagnoseRun({ ...args, failedChecks:new Map([['B',{attempt:2, checkId:'paging-e2e'}]]) })
  assert.equal(match.kind,'blocked')
  assert.equal(match.roots[0].checkId,'paging-e2e')
  assert.deepEqual(match.roots[0].affected,['C','D'])
  assert.equal(diagnosticIdentity(match), diagnosticIdentity({...match, roots:[{...match.roots[0], affected:['C']}] }))
  assert.notEqual(diagnosticIdentity(match), diagnosticIdentity(wrong))
  const sameCheck = {...match, roots:[{...match.roots[0], attempt:3}]}
  assert.equal(diagnosticIdentity(match), diagnosticIdentity(sameCheck), 'same confirmed cause is not re-alerted just because the attempt number changed')
})

test('viable work, real worker activity and approval/known waits are distinct', () => {
  assert.equal(diagnoseRun({...args, rows:[b,c,d,{id:'X',status:'PENDING',dependsOn:[]}]}), null)
  assert.equal(diagnoseRun({...args, rows:[b,c,d,a], alive:[{id:'A',at:499999}]}).kind, undefined)
  assert.equal(diagnoseRun({...args, rows:[b,c,d,a], lastProgressAt:1000}).kind, 'suspected')
  assert.equal(diagnoseRun({...args, rows:[b,c,d,a], verification:'running'}), null)
  assert.equal(diagnoseRun({...args, rows:[b,c,d,a], verification:'queued'}).kind,'check-queue')
  assert.equal(diagnoseRun({...args, rows:[{...a,status:'PENDING',retryAt:500100}]}).kind,'retry-cooldown')
  assert.equal(diagnoseRun({...args, rows:[{...a,status:'SUBMITTED'}], checkCooldownAt:500100}).kind,'retry-cooldown')
  assert.equal(diagnoseRun({...args, rows:[{...a,status:'PENDING'}],workerCapacity:false}).kind,'worker-capacity')
  assert.equal(diagnoseRun({...args, review:{state:'pending'}}).kind,'owner-review')
  assert.equal(diagnoseRun({...args, mode:'staged'}).kind,'plan-approval')
  assert.equal(diagnoseRun({...args,mode:'paused'}),null)
  assert.equal(diagnoseRun({...args,mode:'cancelled'}),null)
  assert.equal(diagnosticIdentity(diagnoseRun({...args,verification:'queued'})),null)
})

test('a diagnostic enqueue is atomic and deduplicated across reopen even after delivery', (t) => {
  const root = mkdtempSync(join(tmpdir(),'stall-ledger-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const file = join(root,'run.sqlite')
  let db = new RunStore(file)
  // A run must already have an owner for the existing outbox insert.
  const setup = {
    runId:'sample', repo:{root,commonDir:root}, ref:'refs/heads/integration/sample',
    baseSha:'seed', manifest:normalizeManifest({spec_id:'sample',tickets:[{id:'A',title:'A'}]}),
    parentId:'captain', policyHash:'test',
  }
  try {
    db.init(setup)
    assert.equal(db.recordRunDiagnostic('same-token','First notice'),true)
    assert.equal(db.recordRunDiagnostic('same-token','Another notice'),false)
    const msg = db.pendingNotifications().filter(e=>e.type==='run_blockage_diagnosed')
    assert.equal(msg.length,1)
    db.ackNotification(msg[0].eventId)
    db.close()
    db = new RunStore(file)
    assert.equal(db.recordRunDiagnostic('same-token','Do not notify again'),false)
    assert.equal(db.pendingNotifications().filter(e=>e.type==='run_blockage_diagnosed').length,0)
  } finally { db.close() }
})

test('diagnoseRun treats finalVerifier as ready when raw CANCELLED deps are superseded', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'R', status: 'INTEGRATED', attempt: 1, dependsOn: [] },
    { id: 'V', status: 'PENDING', attempt: 0, dependsOn: ['A', 'R'], agent: 'verifier', finalVerifier: true },
  ]
  const base = { mode: 'active', rows, now: 500000, lastProgressAt: 300000 }

  for (const supersessions of [
    new Map([['A', { replacementId: 'R' }]]),
    new Set(['A']),
    { A: { replacementId: 'R' } },
  ]) {
    assert.equal(diagnoseRun({ ...base, supersessions }), null)
    assert.deepEqual(
      diagnoseRun({ ...base, supersessions, presetFull: (agent) => agent === 'verifier' }),
      { kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent: 'verifier' },
    )
  }

  // Without supersessions, the raw CANCELLED dep blocks finalVerifier as a cancelled root.
  const withoutSupersessions = diagnoseRun(base)
  assert.equal(withoutSupersessions?.kind, 'blocked')
  assert.deepEqual(withoutSupersessions?.roots.map((r) => ({ id: r.id, status: r.status, affected: r.affected })), [
    { id: 'A', status: 'CANCELLED', affected: ['V'] },
  ])
})

test('diagnoseRun excludes superseded CANCELLED rows from roots and satisfied edges from affected', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'B', status: 'NEEDS_ATTENTION', attempt: 1, dependsOn: [] },
    { id: 'V', status: 'PENDING', attempt: 0, dependsOn: ['A', 'B'], agent: 'verifier', finalVerifier: true },
  ]
  const result = diagnoseRun({
    mode: 'active',
    rows,
    supersessions: new Map([['A', { replacementId: 'R' }]]),
    now: 500000,
    lastProgressAt: 300000,
  })
  assert.equal(result?.kind, 'blocked')
  assert.deepEqual(result?.roots.map((r) => ({ id: r.id, status: r.status, affected: r.affected })), [
    { id: 'B', status: 'NEEDS_ATTENTION', affected: ['V'] },
  ])

  // A non-superseded CANCELLED dep still blocks finalVerifier.
  const unsuperseded = diagnoseRun({
    mode: 'active',
    rows: [
      { id: 'U', status: 'CANCELLED', attempt: 1, dependsOn: [] },
      { id: 'V', status: 'PENDING', attempt: 0, dependsOn: ['U'], agent: 'verifier', finalVerifier: true },
    ],
    supersessions: new Set(['A']),
    now: 500000,
    lastProgressAt: 300000,
  })
  assert.equal(unsuperseded?.kind, 'blocked')
  assert.deepEqual(unsuperseded?.roots.map((r) => ({ id: r.id, status: r.status, affected: r.affected })), [
    { id: 'U', status: 'CANCELLED', affected: ['V'] },
  ])

  // Satisfied superseded edges are ignored when propagating affected to finalVerifier.
  const satisfiedEdge = diagnoseRun({
    mode: 'active',
    rows: [
      { id: 'X', status: 'NEEDS_ATTENTION', attempt: 1, dependsOn: [] },
      { id: 'Y', status: 'NEEDS_ATTENTION', attempt: 1, dependsOn: [] },
      { id: 'V', status: 'PENDING', attempt: 0, dependsOn: ['X', 'Y'], agent: 'verifier', finalVerifier: true },
    ],
    supersessions: new Set(['X']),
    now: 500000,
    lastProgressAt: 300000,
  })
  assert.equal(satisfiedEdge?.kind, 'blocked')
  assert.deepEqual(satisfiedEdge?.roots.map((r) => ({ id: r.id, status: r.status, affected: r.affected })), [
    { id: 'X', status: 'NEEDS_ATTENTION', affected: [] },
    { id: 'Y', status: 'NEEDS_ATTENTION', affected: ['V'] },
  ])
})

test('diagnoseRun does not treat non-finalVerifier with superseded CANCELLED dep as ready', () => {
  const rows = [
    { id: 'A', status: 'CANCELLED', attempt: 1, dependsOn: [] },
    { id: 'W', status: 'PENDING', attempt: 0, dependsOn: ['A'], agent: 'implementer' },
  ]
  const result = diagnoseRun({
    mode: 'active',
    rows,
    supersessions: new Set(['A']),
    workerCapacity: false,
    now: 500000,
    lastProgressAt: 300000,
  })
  assert.notEqual(result?.kind, 'worker-capacity')
})
