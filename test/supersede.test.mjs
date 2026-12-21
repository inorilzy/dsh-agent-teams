import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Coordinator } from '../src/coordinator.mjs'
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

test('REJECTED and BLOCKED leaf tickets can be superseded in both RunStore and Coordinator', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-supersede-outcomes-'))
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  db.init({
    ...entry,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/replace',
    baseSha: start,
    policyHash: 'checks',
    manifest: normalizeManifest({
      spec_id: 'replace',
      tickets: [
        { id: 'rej-leaf', title: 'Rejected leaf', verify: ['smoke'] },
        { id: 'blk-leaf', title: 'Blocked leaf', verify: ['smoke'] },
        { id: 'fix-all', title: 'Replacement', verify: ['smoke'] },
      ],
    }, check),
  })
  const r1 = db.claim('rej-leaf', { baseSha: start, childId: 'c1', path: '/wt/1', branch: 'ticket/1' })
  assert.equal(db.recordOutcome('rej-leaf', r1.lease, {
    attempt: 1, childId: 'c1', status: 'REJECTED', outcome: 'failed', message: 'Failed check', detail: 'DAG-Outcome: failed',
  }), true)
  const r2 = db.claim('blk-leaf', { baseSha: start, childId: 'c2', path: '/wt/2', branch: 'ticket/2' })
  assert.equal(db.recordOutcome('blk-leaf', r2.lease, {
    attempt: 1, childId: 'c2', status: 'BLOCKED', outcome: 'blocked', message: 'Missing env', detail: 'DAG-Outcome: blocked',
  }), true)
  const r3 = db.claim('fix-all', { baseSha: start, childId: 'c3', path: '/wt/3', branch: 'ticket/3' })
  const source = 'c'.repeat(40)
  assert.equal(db.move('fix-all', r3.lease, 'RUNNING', 'SUBMITTED', { sourceSha: source }), true)
  assert.equal(db.intent('fix-all', r3.lease, { oldTip: start, sourceSha: source, candidateSha: tip }), true)
  assert.equal(db.finish('fix-all', r3.lease, tip), true)

  assert.equal(db.supersede('rej-leaf', {
    id: 'rej-leaf', attempt: 1, replacementId: 'fix-all', replacementSha: tip, tipSha: tip, reason: 'Covered by fix-all',
  }), true)
  assert.equal(db.supersede('blk-leaf', {
    id: 'blk-leaf', attempt: 1, replacementId: 'fix-all', replacementSha: tip, tipSha: tip, reason: 'Unblocked in fix-all',
  }), true)
  assert.equal(db.allResolved(), true)
  assert.equal(readLedger(file, entry, true, 16).counts.SUPERSEDED, 2)
  assert.equal(readLedger(file, entry, true, 16).complete, true)

  // Coordinator.supersede accepts REJECTED and BLOCKED leaves end-to-end
  const exec = promisify(execFile)
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
  const root = await mkdtemp(join(tmpdir(), 'dag-co-supersede-'))
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')

  let ledgerFile
  const co = new Coordinator({
    autoCleanup: false,
    notify: async () => true,
    rememberRun: (f) => { ledgerFile = f },
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'rej') return { ok: true, detail: 'DAG-Outcome: failed' }
        if (job.ticketId === 'blk') return { ok: true, detail: 'DAG-Outcome: blocked' }
        await writeFile(join(job.cwd, 'fixed.txt'), 'ok\n')
        await git(job.cwd, 'add', '--', 'fixed.txt')
        await git(job.cwd, 'commit', '-qm', 'fix', '-m', [
          'DAG-Run: ' + job.runId, 'DAG-Ticket: ' + job.ticketId, 'DAG-Attempt: ' + job.attempt, 'DAG-Complete: yes',
        ].join('\n'))
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  const q = { cwd, parentId: 'owner', runId: 'co-supersede-rb' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'co-supersede-rb',
        tickets: [
          { id: 'rej', title: 'Rejected leaf' },
          { id: 'blk', title: 'Blocked leaf' },
          { id: 'rep', title: 'Replacement' },
        ],
      },
    })
    let snap
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const s = await co.status(q)
      const liveRun = co.runs.get(ledgerFile)
      const map = new Map(s.tickets.map((x) => [x.id, x.status]))
      if (
        map.get('rej') === 'REJECTED' &&
        map.get('blk') === 'BLOCKED' &&
        map.get('rep') === 'INTEGRATED' &&
        liveRun &&
        !liveRun.integration &&
        liveRun.work.size === 0
      ) {
        snap = s
        break
      }
      await new Promise((r) => setTimeout(r, 120))
    }
    assert.ok(snap, 'rej/blk/rep settled')
    const rep = snap.tickets.find((x) => x.id === 'rep')

    const afterRej = await co.supersede(ledgerFile, {
      id: 'rej', attempt: 1, replacementId: 'rep', replacementSha: rep.landedSha, tipSha: snap.verifiedSha, reason: 'Replaced rej',
    })
    assert.equal(afterRej.complete, false)
    assert.equal(afterRej.counts.SUPERSEDED, 1)

    const afterBlk = await co.supersede(ledgerFile, {
      id: 'blk', attempt: 1, replacementId: 'rep', replacementSha: rep.landedSha, tipSha: snap.verifiedSha, reason: 'Replaced blk',
    })
    assert.equal(afterBlk.complete, true)
    assert.equal(afterBlk.counts.SUPERSEDED, 2)
  } finally {
    await co.close()
  }
})
