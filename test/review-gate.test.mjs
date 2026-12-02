import { Coordinator } from '../src/coordinator.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest, normalizeAppend } from '../src/store.mjs'
import { readLedger, RunCatalog } from '../src/dashboard.mjs'
import { captureSpecSnapshot } from '../src/spec-snapshot.mjs'

test('owner review binds the final tip and requirements and reopens after appended fixes', t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-review-')), file = join(root, 'state.sqlite')
  let db = new RunStore(file)
  const cleanupDue = () => Coordinator.prototype._cleanupDue.call({ autoCleanup: true }, { db }, db.tickets())
  const acknowledge = () => {
    for (const item of db.pendingNotifications()) db.ackNotification(item.eventId)
  }
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const snapshot = captureSpecSnapshot('spec.md', 'original requirement')
  db.init({ runId: 'r', repo: { root, commonDir: root }, ref: 'ref', baseSha: 'base',
    parentId: 'cap', policyHash: 'policy', manifest: normalizeManifest({
      specId: 's', specSnapshot: snapshot, review_gate: true, integration: { mode: 'end' },
      tickets: [{ id: 'A', title: 'A' }],
    }) })
  const finish = (id, oldTip, newTip) => {
    const row = db.claim(id, { baseSha: oldTip, childId: 'child-' + id, path: join(root,id), branch: id })
    assert.ok(db.submitReceipt(id, row.lease, { attempt: 1, childId: row.childId, sourceSha: 'source-' + id, message: 'verified' }))
    assert.ok(db.intent(id, row.lease, { oldTip, sourceSha: 'source-' + id, candidateSha: newTip }))
    assert.ok(db.finish(id, row.lease, newTip, { complete: false }))
  }
  finish('A', 'base', 'first')
  assert.equal(db.reviewStatus().state, 'waiting_checks')
  assert.equal(db.completeRun('first'), true)
  const review = db.reviewStatus()
  assert.equal(review.specHash, snapshot.contentHash)
  assert.equal(review.state, 'pending')
  assert.ok(!db.events().some(e => e.type === 'run_completed'))
  assert.ok(db.events().some(e => e.type === 'run_review_pending'))
  db.close()
  db = new RunStore(file)
  assert.equal(db.reviewStatus().key, review.key)
  assert.throws(() => db.recordRunReview(review.key, 'changes_requested', ''), /Invalid/)
  assert.equal(db.recordRunReview(review.key, 'changes_requested', 'add regression').reviewer, 'authenticated-owner')
  assert.equal(readLedger(file, { runId: 'r', parentId: 'cap' }, false, 16).complete, false)
  const catalog = new RunCatalog()
  catalog.remember(file, db.meta(), Date.now())
  const cold = catalog.read({ maxWorkers: 16, runs: new Map() }, null, 'cap')
  assert.equal(cold.selected.runReview.key, review.key)
  assert.equal(cold.selected.runReview.state, 'changes_requested')
  db.append(normalizeAppend([{ id: 'B', title: 'Fix', dependsOn: ['A'] }]), { policyHash: 'policy', limit: 20 })
  finish('B', 'first', 'second')
  assert.equal(db.completeRun('second'), true)
  const next = db.reviewStatus()
  assert.notEqual(next.key, review.key)
  assert.throws(() => db.recordRunReview(review.key, 'approved', ''), /candidate changed/)
  const result = db.recordRunReview(next.key, 'approved', 'reviewed')
  assert.equal(cleanupDue(), false, 'wait for completion delivery')
  acknowledge()
  assert.equal(cleanupDue(), true)
  assert.equal(db.recordCleanup('A', 'cleaned'), true)
  assert.equal(db.recordCleanup('B', 'cleaned'), true)
  db.append(normalizeAppend([{ id: 'C', title: 'New work', dependsOn: ['B'] }]), { policyHash: 'policy', limit: 20 })
  finish('C', 'second', 'third')
  assert.equal(db.completeRun('third'), true)
  assert.equal(db.reviewStatus().state, 'pending')
  acknowledge()
  assert.equal(cleanupDue(), false, 'historical completion cannot release cleanup')
  db.recordRunReview(db.reviewStatus().key, 'approved', '')
  assert.equal(cleanupDue(), false)
  acknowledge()
  assert.equal(cleanupDue(), true)
  assert.equal(result.commit, 'second')
  assert.equal(db.events().filter(e => e.type === 'run_completed').length, 2)
  assert.equal(readLedger(file, { runId: 'r', parentId: 'cap' }, false, 16).complete, true)
})
