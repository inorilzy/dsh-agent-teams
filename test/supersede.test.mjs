import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunStore, normalizeManifest } from '../src/store.mjs'
import { mountApproval, readLedger } from '../src/dashboard.mjs'

const check = { smoke: [[process.execPath, '--version']] }
const tip = 'b'.repeat(40)
const start = 'a'.repeat(40)
const entry = { runId: 'replace', parentId: 'owner', file: '', key: 'f'.repeat(64) }
const choice = { id:'acceptance', attempt: 1, replacementId: 'acceptance-r3',
  replacementSha: tip, tipSha: tip, reason: 'Third round covers both earlier scopes' }

function fixture(t, { mode = 'end', downstream = false, coverage = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-supersede-'))
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const ticket = (id, verify, depends_on = []) => ({ id, title: id, verify, depends_on })
  db.init({
    ...entry, repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/replace', baseSha: start, policyHash: 'checks',
    manifest: normalizeManifest({ spec_id: 'replace', integration: { mode }, tickets: [
      ticket('acceptance', ['smoke']), ticket('acceptance-r2', ['smoke']),
      ticket('acceptance-r3', coverage ? ['smoke'] : []),
      ...(downstream ? [ticket('still-needs-old', [], ['acceptance'])] : []),
    ] }, check),
  })
  function claim(id) {
    return db.claim(id, { baseSha: start, childId: 'child-' + id, path: '/wt/' + id, branch: 'ticket/' + id })
  }
  for (const id of ['acceptance', 'acceptance-r2']) {
    const row = claim(id)
    assert.equal(db.move(id, row.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'Original error' }), true)
  }
  const next = claim('acceptance-r3')
  const source = 'c'.repeat(40)
  assert.equal(db.move(next.id, next.lease, 'RUNNING', 'SUBMITTED', { sourceSha: source }), true)
  assert.equal(db.intent(next.id, next.lease, { oldTip: start, sourceSha: source, candidateSha: tip }), true)
  assert.equal(db.finish(next.id, next.lease, tip), true)
  return { db, file }
}

test('two failed leaves can be replaced by one newer integrated ticket without skipping final checks', (t) => {
  const { db, file } = fixture(t)
  const cold = () => readLedger(file, entry, true, 16)
  assert.equal(cold().complete, false)
  assert.equal(db.supersede(choice.id, choice), true)
  assert.equal(db.allResolved(), false)
  assert.equal(db.supersede('acceptance-r2', choice), true)
  assert.equal(db.allResolved(), true)
  assert.equal(db.get('acceptance').message, 'Original error')
  assert.equal(db.get('acceptance').landedSha, null)
  assert.equal(cold().complete, false)
  assert.equal(cold().counts.SUPERSEDED, 2)
  assert.equal(cold().total, 3)
  assert.equal(cold().supersessions.acceptance.replacementId, 'acceptance-r3')
  assert.equal(db.events().filter((e) => e.type === 'run_completed').length, 0)
  assert.equal(db.completeRun(tip, { checks: ['smoke'] }), true)
  assert.equal(cold().complete, true)
  assert.equal(db.supersede(choice.id, choice), false)
  assert.equal(db.events().filter((e) => e.type === 'run_completed').length, 1)
})

test('refuses stale attempts, stale candidates, missing check scope and old tickets with downstream', (t) => {
  const { db } = fixture(t, { downstream: true })
  assert.equal(db.supersede('acceptance', choice), false)
  assert.equal(db.supersede('acceptance-r2', { ...choice, attempt: 2 }), false)
  assert.equal(db.supersede('acceptance-r2', { ...choice, replacementSha: start }), false)
  assert.equal(db.supersede('acceptance-r2', { ...choice, tipSha: start }), false)
  assert.equal(db.supersede('acceptance-r2', { ...choice, replacementId: 'acceptance' }), false)
  assert.equal(db.supersessions().size, 0)
  const lacking = fixture(t, { coverage: false }).db
  assert.equal(lacking.supersede(choice.id, choice), false)
})

test('normal cancellation is not a supersession and each mode finishes with the receipt', (t) => {
  const { db, file } = fixture(t, { mode: 'each' })
  const old = db.get('acceptance')
  assert.equal(db.move(old.id, old.lease, 'NEEDS_ATTENTION', 'CANCELLED'), true)
  assert.equal(db.supersede('acceptance-r2', choice), true)
  assert.equal(db.allResolved(), false)
  assert.equal(readLedger(file, entry, false, 16).complete, false)
  const next = fixture(t, { mode: 'each' })
  assert.equal(next.db.supersede('acceptance', choice), true)
  assert.equal(next.db.supersede('acceptance-r2', choice), true)
  assert.equal(readLedger(next.file, entry, false, 16).complete, true)
  assert.equal(next.db.events().filter((e) => e.type === 'run_completed').length, 1)
})

test('owner approval route checks scope, request shape and attachment before forwarding', async () => {
  let route, call
  mountApproval({ connection: { fetch: { register: (def) => { route = def } } } },
    { entries: () => [entry] },
    { runs: new Map([[entry.file, true]]), supersede: async (...args) => { call = args; return {} } })
  const post = (body, headers = {}) => route.fetch(new Request('http://host/api/agent-teams.approve', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1', ...headers },
    body: JSON.stringify(body),
  }))
  const body = { key: entry.key, action: 'supersede', ...choice }
  assert.equal((await post(body, { origin: 'https://elsewhere.invalid' })).status, 403)
  assert.equal((await post({ ...body, reason: '' })).status, 400)
  assert.equal((await post({ ...body, tipSha: 'old' })).status, 400)
  assert.equal((await post({ ...body, key: 'e'.repeat(64) })).status, 404)
  assert.equal(call, undefined)
  assert.equal((await post(body)).status, 200)
  assert.deepEqual(call, [entry.file, choice])
})
