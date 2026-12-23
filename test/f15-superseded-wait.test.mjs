import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { RunCatalog, readLedger } from '../src/dashboard.mjs'
import { classifyTicketWait, isDependencySatisfied, isEffectiveSupersession } from '../src/run-diagnostics.mjs'
import { RunStore, normalizeManifest } from '../src/store.mjs'

const exec = promisify(execFile)
const now = 1_000_000
const start = 'a'.repeat(40)
const tip1 = 'b'.repeat(40)
const tip2 = 'd'.repeat(40)
const src = 'c'.repeat(40)
const entry = { runId: 'f15', parentId: 'owner' }
const check = { smoke: [[process.execPath, '--version']] }

function createColdLedger(t, { withCheck = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-f15-'))
  const file = join(dir, 'state.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const meta = {
    ...entry,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/f15',
    baseSha: start,
    policyHash: 'p',
    manifest: normalizeManifest(
      {
        spec_id: 'f15',
        final_verification: { mode: 'required' },
        tickets: [
          { id: 'A', title: 'A', ...(withCheck && { verify: ['smoke'] }) },
          { id: 'B', title: 'B' },
          { id: 'R', title: 'R', ...(withCheck && { verify: ['smoke'] }) },
          { id: 'V', title: 'V', depends_on: ['A', 'B', 'R'], final_verifier: true, acceptance: ['ok'] },
        ],
      },
      withCheck ? check : {},
    ),
  }
  const db = new RunStore(file)
  db.init(meta)
  return { db, file, meta }
}

function injectSuperseded(file, ticketId, attempt, details) {
  const raw = new DatabaseSync(file)
  try {
    raw.prepare("UPDATE tickets SET status='CANCELLED',lease=NULL WHERE id=?").run(ticketId)
    raw.prepare(
      "INSERT INTO events(id,type,ticketId,attempt,createdAt,message,details) VALUES(?, 'ticket_superseded', ?, ?, ?, 'injected', ?)",
    ).run('ev-' + ticketId + '-' + attempt + '-' + Math.random().toString(16).slice(2), ticketId, attempt, now, JSON.stringify(details))
  } finally {
    raw.close()
  }
}

test('F15: classifyTicketWait rejects invalid supersessions and allows only valid ones', () => {
  const validDep = { id: 'A', status: 'CANCELLED', attempt: 1, landedSha: null, verify: ['smoke'], dependsOn: [] }
  const validRep = { id: 'R', status: 'INTEGRATED', attempt: 1, landedSha: tip1, verify: ['smoke', 'lint'], dependsOn: [] }
  const v = { id: 'V', status: 'PENDING', agent: 'verifier', finalVerifier: true, dependsOn: ['A', 'R'] }
  const nonFinal = { id: 'W', status: 'PENDING', agent: 'implementer', dependsOn: ['A'] }

  const validSup = { A: { replacementId: 'R', replacementSha: tip1 } }
  assert.equal(classifyTicketWait(v, { mode: 'active', rows: [validDep, validRep, v], supersessions: validSup, now }), null)
  assert.deepEqual(
    classifyTicketWait(v, { mode: 'active', rows: [validDep, validRep, v], supersessions: validSup, budgetBlocked: true, now }),
    { kind: 'budget' },
  )
  assert.deepEqual(
    classifyTicketWait(v, {
      mode: 'active',
      rows: [validDep, validRep, v],
      supersessions: validSup,
      now,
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
    classifyTicketWait(nonFinal, { mode: 'active', rows: [validDep, validRep, nonFinal], supersessions: validSup, now }),
    { kind: 'dependencies', done: 0, total: 1 },
  )

  const invalidCases = [
    ['null entry', [validDep, validRep, v], { A: null }, 1],
    ['empty entry', [validDep, validRep, v], { A: {} }, 1],
    ['array entry', [validDep, validRep, v], { A: ['R'] }, 1],
    ['self replacement', [validDep, validRep, v], { A: { replacementId: 'A', replacementSha: tip1 } }, 1],
    ['prototype-inherited key', [validDep, validRep, v], Object.create({ A: { replacementId: 'R', replacementSha: tip1 } }), 1],
    ['bare Set', [validDep, validRep, v], new Set(['A']), 1],
    ['target NEEDS_ATTENTION', [{ ...validDep, status: 'NEEDS_ATTENTION' }, validRep, v], validSup, 1],
    ['target REJECTED', [{ ...validDep, status: 'REJECTED' }, validRep, v], validSup, 1],
    ['target BLOCKED', [{ ...validDep, status: 'BLOCKED' }, validRep, v], validSup, 1],
    ['target finalVerifier', [{ ...validDep, finalVerifier: true }, validRep, v], validSup, 1],
    ['target landed', [{ ...validDep, landedSha: tip2 }, validRep, v], validSup, 1],
    ['target attempt 0', [{ ...validDep, attempt: 0 }, validRep, v], validSup, 1],
    ['entry attempt mismatch', [validDep, validRep, v], { A: { replacementId: 'R', replacementSha: tip1, attempt: 2 } }, 1],
    ['missing replacement', [validDep, v], validSup, 0],
    ['replacement PENDING', [validDep, { ...validRep, status: 'PENDING', landedSha: null }, v], validSup, 0],
    ['replacement CANCELLED', [validDep, { ...validRep, status: 'CANCELLED', landedSha: null }, v], validSup, 0],
    ['replacement finalVerifier', [validDep, { ...validRep, finalVerifier: true }, v], validSup, 1],
    ['replacementSha mismatch', [validDep, validRep, v], { A: { replacementId: 'R', replacementSha: tip2 } }, 1],
    ['replacementSha empty', [validDep, validRep, v], { A: { replacementId: 'R', replacementSha: '' } }, 1],
    ['replacementSha null', [validDep, validRep, v], { A: { replacementId: 'R', replacementSha: null } }, 1],
    ['replacement misses verify check', [validDep, { ...validRep, verify: [] }, v], validSup, 1],
    ['no supersession', [validDep, validRep, v], null, 1],
  ]

  for (const [label, rows, supersessions, expectedDone] of invalidCases) {
    assert.deepEqual(
      classifyTicketWait(rows.at(-1), { mode: 'active', rows, supersessions, now }),
      { kind: 'dependencies', done: expectedDone, total: 2 },
      label,
    )
    const byId = new Map(rows.map((r) => [r.id, r]))
    assert.equal(isEffectiveSupersession('A', byId, supersessions), false, label)
    assert.equal(isDependencySatisfied(v, 'A', byId, supersessions), false, label)
  }
})

test('F15: cold readLedger and RunCatalog reject invalid supersessions and clear valid ones', (t) => {
  const { db, file, meta } = createColdLedger(t)
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  db.close()

  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const readBoard = () => catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null).selected.tickets.find((r) => r.id === 'V')
  const readCold = () => readLedger(file, entry, true, 16, {}, now).tickets.find((r) => r.id === 'V')

  // Case 1: Invalid supersession pointing to PENDING replacement R.
  injectSuperseded(file, 'A', 1, { replacementId: 'R', replacementSha: tip1, tipSha: start, reason: 'bad', mode: 'manual', actor: 'owner' })
  assert.deepEqual(readCold().waitReason, { kind: 'dependencies', done: 0, total: 3 })
  assert.equal(readBoard().blocker, 'dependencies')
  assert.deepEqual(readBoard().waitReason, { kind: 'dependencies', done: 0, total: 3 })

  // Case 2: R integrates with wrong landedSha -> still invalid supersession.
  const raw = new DatabaseSync(file)
  raw.prepare("UPDATE tickets SET status='INTEGRATED',landedSha=? WHERE id='R'").run(tip2)
  raw.close()
  assert.deepEqual(readCold().waitReason, { kind: 'dependencies', done: 1, total: 3 })
  assert.equal(readBoard().blocker, 'dependencies')
  assert.deepEqual(readBoard().waitReason, { kind: 'dependencies', done: 1, total: 3 })

  // Case 3: Matching landedSha makes supersession effective; B still unsatisfied -> 2/3.
  const raw2 = new DatabaseSync(file)
  raw2.prepare("UPDATE tickets SET landedSha=? WHERE id='R'").run(tip1)
  raw2.close()
  assert.deepEqual(readCold().waitReason, { kind: 'dependencies', done: 2, total: 3 })
  assert.equal(readBoard().blocker, 'dependencies')
  assert.deepEqual(readBoard().waitReason, { kind: 'dependencies', done: 2, total: 3 })

  // Case 4: B integrates -> all 3 satisfied, cold read clears waitReason and blocker.
  const raw3 = new DatabaseSync(file)
  raw3.prepare("UPDATE tickets SET status='INTEGRATED',landedSha=? WHERE id='B'").run(tip2)
  raw3.close()
  assert.equal(readCold().waitReason, null)
  assert.equal(readBoard().blocker, null)
  assert.equal(readBoard().waitReason, null)
})

test('F15: cold readLedger rejects supersession whose replacement lacks verify checks', (t) => {
  const { db, file, meta } = createColdLedger(t, { withCheck: true })
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  const b = db.claim('B', { baseSha: start, childId: 'cb', path: '/wt/b', branch: 't/b' })
  assert.equal(db.move('B', b.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('B', b.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(db.finish('B', b.lease, tip1), true)
  const r = db.claim('R', { baseSha: tip1, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(db.move('R', r.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('R', r.lease, { oldTip: tip1, sourceSha: src, candidateSha: tip2 }), true)
  assert.equal(db.finish('R', r.lease, tip2), true)
  db.close()

  injectSuperseded(file, 'A', 1, { replacementId: 'R', replacementSha: tip2, tipSha: tip2, reason: 'bad', mode: 'manual', actor: 'owner' })
  const raw = new DatabaseSync(file)
  const def = JSON.parse(raw.prepare("SELECT definition FROM tickets WHERE id='R'").get().definition)
  def.verify = []
  raw.prepare("UPDATE tickets SET definition=? WHERE id='R'").run(JSON.stringify(def))
  raw.close()

  const cold = readLedger(file, entry, true, 16, {}, now).tickets.find((t) => t.id === 'V')
  assert.deepEqual(cold.waitReason, { kind: 'dependencies', done: 2, total: 3 })
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null).selected.tickets.find((t) => t.id === 'V')
  assert.equal(board.blocker, 'dependencies')
})

test('F15: live Coordinator snapshot and RunCatalog align on valid supersession, budget, and invalid event', async (t) => {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
  const root = await mkdtemp(join(tmpdir(), 'dag-f15-live-'))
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
  let ledgerMeta
  const catalog = new RunCatalog()
  const co = new Coordinator({
    autoCleanup: false,
    notify: async () => true,
    agents: { verifier: { id: 'verifier', name: '验收员', maxConcurrent: 1 } },
    rememberRun: (file, meta) => {
      ledgerFile = file
      ledgerMeta = meta
      catalog.remember(file, meta, Date.now())
    },
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.finalVerifier) {
          return {
            ok: true,
            detail: JSON.stringify({
              verdict: 'PASS',
              summary: 'ok',
              results: [{ criterion: 'ok', status: 'PASS', evidence: 'ok' }],
            }),
          }
        }
        if (job.ticketId === 'old-leaf') return { ok: true, detail: 'DAG-Outcome: failed' }
        await writeFile(join(job.cwd, job.ticketId + '.txt'), 'ok\n')
        await git(job.cwd, 'add', '--', job.ticketId + '.txt')
        await git(job.cwd, 'commit', '-qm', job.ticketId, '-m', [
          'DAG-Run: ' + job.runId, 'DAG-Ticket: ' + job.ticketId, 'DAG-Attempt: ' + job.attempt, 'DAG-Complete: yes',
        ].join('\n'))
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'owner', runId: 'f15-live' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'f15-live',
      final_verification: { mode: 'required' },
      budget: { capMicros: 1000, perAttemptMicros: 1000 },
      tickets: [
        { id: 'old-leaf', title: 'Old leaf' },
        { id: 'rep-leaf', title: 'Replacement leaf' },
        { id: 'final-verify', title: 'Verify', agent: 'verifier', final_verifier: true, depends_on: ['old-leaf', 'rep-leaf'], acceptance: ['ok'] },
      ],
    },
  })

  const waitUntil = async (fn, label) => {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const val = await fn()
      if (val) return val
      await new Promise((r) => setTimeout(r, 80))
    }
    throw new Error('Timed out waiting for ' + label)
  }

  // Wait until old-leaf finishes (REJECTED) and budget blocks rep-leaf/final-verify with no active workers.
  const initial = await waitUntil(async () => {
    const s = await co.status(q)
    const liveRun = co.runs.get(ledgerFile)
    return s.budget?.blocked && liveRun?.work.size === 0 && !liveRun.integration ? s : null
  }, 'budget blocked and idle')
  assert.equal(initial.budget.blocked, true)

  // Inspect live snapshot & RunCatalog with invalid vs valid supersession + budgetBlocked.
  const run = co.runs.get(ledgerFile)
  assert.ok(run)
  const tip = run.db.meta().tipSha
  // Wait for old-leaf to be REJECTED (attempt >= 1), then inject an invalid supersession pointing to unintegrated rep-leaf.
  assert.equal(run.db.get('old-leaf').status, 'REJECTED')
  assert.equal(run.db.get('rep-leaf').status, 'PENDING')
  injectSuperseded(ledgerFile, 'old-leaf', run.db.get('old-leaf').attempt, {
    replacementId: 'rep-leaf',
    replacementSha: tip,
    tipSha: tip,
    reason: 'invalid while unintegrated',
    mode: 'manual',
    actor: 'owner',
  })
  const liveSnap = co.peek(ledgerFile, Date.now())
  const liveFv = liveSnap.tickets.find((r) => r.id === 'final-verify')
  assert.deepEqual(liveFv.waitReason, { kind: 'dependencies', done: 0, total: 2 })
  const liveBoard = catalog.read(co, null).selected.tickets.find((r) => r.id === 'final-verify')
  assert.equal(liveBoard.blocker, 'dependencies')
  assert.deepEqual(liveBoard.waitReason, { kind: 'dependencies', done: 0, total: 2 })
  // rep-leaf itself is still PENDING with no deps, so whole-run diagnosis reports budget for rep-leaf.
  assert.equal(liveSnap.runDiagnosis?.kind, 'budget')

  // If rep-leaf is CANCELLED (not integrated), the invalid supersession must not unlock final-verify in runDiagnosis either.
  const cancelRep = new DatabaseSync(ledgerFile)
  cancelRep.prepare("UPDATE tickets SET status='CANCELLED' WHERE id='rep-leaf'").run()
  cancelRep.close()
  const blockedSnap = co.peek(ledgerFile, Date.now())
  assert.equal(blockedSnap.runDiagnosis?.kind, 'blocked')
  assert.deepEqual(blockedSnap.tickets.find((r) => r.id === 'final-verify').waitReason, { kind: 'dependencies', done: 0, total: 2 })

  // Now mark rep-leaf INTEGRATED with matching landedSha:
  // valid supersession clears dependencies and exposes the real budget wait across snapshot, board, and diagnosis.
  const snapDb = new DatabaseSync(ledgerFile)
  snapDb.prepare("UPDATE tickets SET status='INTEGRATED',landedSha=? WHERE id='rep-leaf'").run(tip)
  snapDb.close()
  const okSnap = co.peek(ledgerFile, Date.now())
  const okFv = okSnap.tickets.find((r) => r.id === 'final-verify')
  assert.deepEqual(okFv.waitReason, { kind: 'budget' })
  const okBoard = catalog.read(co, null).selected.tickets.find((r) => r.id === 'final-verify')
  assert.equal(okBoard.blocker, 'budget')
  assert.deepEqual(okBoard.waitReason, { kind: 'budget' })
  assert.equal(okSnap.runDiagnosis?.kind, 'budget')

  // Cold read on the same ledger file clears dependency wait and reports the persisted budget block.
  const coldRead = readLedger(ledgerFile, ledgerMeta, true, 16, {}, Date.now())
  assert.equal(coldRead.budget?.blocked, true)
  const coldOk = coldRead.tickets.find((r) => r.id === 'final-verify')
  assert.deepEqual(coldOk.waitReason, { kind: 'budget' })
})
