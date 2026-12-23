import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import { normalizeManifest, reconcileInferredKind, RunStore } from '../src/store.mjs'

const ticket = { id: 'R', title: 'Review', acceptance: ['Check the result'] }
const plan = fields => ({ spec_id: 'roles', finalVerification: { mode: 'required' }, tickets: [{ ...ticket, ...fields }] })
const conflict = /R: read-only ticket.*final verifier.*final_verifier: false/

test('explicit and automatically selected final verifiers reject read-only kinds', () => {
  for (const kind of ['readonly', 'read-only', 'review', 'audit', 'explore', ' Review ']) {
    for (const role of [{ final_verifier: true }, { finalVerifier: true }, { agent: 'verifier' }]) {
      assert.throws(() => prepareFinalPlan(plan({ kind, ...role })), conflict)
    }
  }
})

test('direct normalization rejects conflicting roles before model expansion', () => {
  for (const models of [undefined, [{ agent: 'reviewer' }]]) {
    assert.throws(() => normalizeManifest(plan({ kind: 'audit', finalVerifier: true, models }), {}, {
      reviewer: { instructions: 'Review' },
    }), conflict)
  }
})

test('a non-final read-only verifier keeps its kind alongside independent final verification', () => {
  const prepared = prepareFinalPlan(plan({ agent: 'verifier', kind: 'audit', final_verifier: false }))
  const [review, final] = normalizeManifest(prepared, {}, { verifier: { instructions: 'Verify' } }).tickets
  assert.equal(review.kind, 'audit')
  assert.ok(!review.finalVerifier)
  assert.equal(final.finalVerifier, true)
  assert.deepEqual(final.dependsOn, ['R'])
})

function legacyRun(t, mode) {
  const db = new RunStore(':memory:')
  t.after(() => db.close())
  const manifest = normalizeManifest(plan({ finalVerifier: true }))
  manifest.tickets[0].kind = 'review' // Previously accepted persisted definition.
  db.init({ runId: 'legacy', repo: { root: '/work', commonDir: '/work/.git' }, ref: 'refs/heads/integration/legacy',
    baseSha: 'base', parentId: 'captain', policyHash: 'policy', manifest, mode })
  return db
}

test('approval rejects legacy conflicts on reassignment and cloning without changing the ledger', t => {
  const db = legacyRun(t, 'staged')
  const before = db.integrity()
  const [source] = db.plan()
  const clone = { ...source, id: 'R2', cloneOf: 'R', agent: 'reviewer' }
  assert.throws(() => reconcileInferredKind(source, clone), /R2: read-only ticket.*final verifier/)
  assert.throws(() => db.approve([{ id: 'R', agent: 'implementer' }, clone]), conflict)
  assert.deepEqual(db.integrity(), before)
})

test('legacy active conflicts cannot claim a worker on resume', t => {
  const db = legacyRun(t, 'active')
  assert.throws(() => db.claim('R', { childId: 'worker', baseSha: 'base', branch: null, path: '/probe' }), conflict)
  assert.equal(db.get('R').attempt, 0)
})
