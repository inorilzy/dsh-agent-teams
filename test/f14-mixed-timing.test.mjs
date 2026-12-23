import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { runTiming } from '../src/timing.mjs'

// [createdAt, type, ticketId?, details?]
const rows = (list) =>
  list.map(([createdAt, type, ticketId = null, details = {}]) => ({
    type,
    ticketId,
    attempt: null,
    createdAt,
    details,
  }))
const active = [0, 'run_started', null, { mode: 'active' }]

const codeTicket = [
  active,
  [10, 'claimed', 'A'],
  [60, 'submitted', 'A'],
  [100, 'verify_started', 'A', { checks: ['unit'] }],
  [150, 'check_finished', 'A', { checkId: 'unit', ms: 50, ok: true }],
  [160, 'publishing', 'A'],
  [170, 'integrated', 'A'],
]

test('readOnly integrated event does not null totals.queueMs or totals.verifyMs', () => {
  const timing = runTiming(rows([
    ...codeTicket,
    [180, 'claimed', 'R'],
    [250, 'integrated', 'R', { readOnly: true }],
    [250, 'run_completed'],
  ]), 1000)

  assert.equal(timing.tickets.A.queueMs, 40)
  assert.equal(timing.tickets.A.verifyMs, 50)
  assert.equal(timing.tickets.R.workerMs, 70)
  assert.equal(timing.tickets.R.queueMs, null)
  assert.equal(timing.tickets.R.verifyMs, null)
  assert.equal(timing.totals.workerMs, 120)
  assert.equal(timing.totals.attempts, 2)
  assert.equal(timing.totals.queueMs, 40)
  assert.equal(timing.totals.verifyMs, 50)
  assert.equal(timing.totals.checkRuns, 1)
})

test('noChanges integrated event does not null totals.queueMs or totals.verifyMs', () => {
  const timing = runTiming(rows([
    ...codeTicket,
    [180, 'claimed', 'N'],
    [240, 'integrated', 'N', { noChanges: true, outcome: 'no_changes' }],
    [240, 'run_completed'],
  ]), 1000)

  assert.equal(timing.tickets.A.queueMs, 40)
  assert.equal(timing.tickets.A.verifyMs, 50)
  assert.equal(timing.tickets.N.workerMs, 60)
  assert.equal(timing.tickets.N.queueMs, null)
  assert.equal(timing.tickets.N.verifyMs, null)
  assert.equal(timing.totals.workerMs, 110)
  assert.equal(timing.totals.attempts, 2)
  assert.equal(timing.totals.queueMs, 40)
  assert.equal(timing.totals.verifyMs, 50)
  assert.equal(timing.totals.checkRuns, 1)
})

test('finalVerifier integrated event does not null totals and preserves final check timing', () => {
  const timing = runTiming(rows([
    ...codeTicket,
    [200, 'check_finished', null, { checkId: 'full', ms: 100, ok: true, stage: 'final' }],
    [210, 'claimed', 'V'],
    [300, 'integrated', 'V', { finalVerifier: true }],
    [300, 'run_completed'],
  ]), 1000)

  assert.equal(timing.tickets.A.queueMs, 40)
  assert.equal(timing.tickets.A.verifyMs, 50)
  assert.equal(timing.tickets.V.workerMs, 90)
  assert.equal(timing.tickets.V.queueMs, null)
  assert.equal(timing.tickets.V.verifyMs, null)
  assert.equal(timing.totals.workerMs, 140)
  assert.equal(timing.totals.attempts, 2)
  assert.equal(timing.totals.queueMs, 40)
  assert.equal(timing.totals.verifyMs, 150)
  assert.equal(timing.totals.finalVerifyMs, 100)
  assert.equal(timing.totals.checkRuns, 2)
  assert.equal(timing.totals.checkFailures, 0)
})

test('mixed run keeps exact totals across code, readOnly, noChanges, finalVerifier and run-level checks without double counting', () => {
  const timing = runTiming(rows([
    active,
    [10, 'claimed', 'A'],
    [30, 'check_finished', 'A', { checkId: 'unit', ms: 20, ok: true, stage: 'worker' }],
    [60, 'submitted', 'A'],
    [70, 'checks_selected', 'A', { stage: 'lane', run: ['unit'], skipped: ['slow'], fallback: null, changed: 1 }],
    [100, 'verify_started', 'A', { checks: ['unit'] }],
    [150, 'check_finished', 'A', { checkId: 'unit', ms: 50, ok: true }],
    [160, 'integrated', 'A'],
    [170, 'claimed', 'R'],
    [200, 'integrated', 'R', { readOnly: true }],
    [210, 'claimed', 'N'],
    [260, 'integrated', 'N', { noChanges: true, outcome: 'no_changes' }],
    [270, 'claimed', 'C'],
    [300, 'submitted', 'C'],
    [310, 'verify_started', 'C', { checks: [] }],
    [320, 'integrated', 'C'],
    [330, 'check_finished', null, { checkId: 'slow', ms: 100, ok: true, stage: 'final' }],
    [340, 'check_finished', null, { checkId: 'slow', ms: 30, ok: false, aborted: true, stage: 'bisect' }],
    [350, 'claimed', 'V'],
    [400, 'integrated', 'V', { finalVerifier: true }],
    [400, 'run_completed'],
  ]), 1000)

  assert.equal(timing.tickets.A.queueMs, 40)
  assert.equal(timing.tickets.A.verifyMs, 70)
  assert.equal(timing.tickets.C.queueMs, 10)
  assert.equal(timing.tickets.C.verifyMs, 0)
  for (const id of ['R', 'N', 'V']) {
    assert.equal(timing.tickets[id].queueMs, null)
    assert.equal(timing.tickets[id].verifyMs, null)
  }
  assert.deepEqual(timing.totals, {
    workerMs: 50 + 30 + 50 + 30 + 50,
    queueMs: 50,
    verifyMs: 20 + 50 + 0 + 100 + 30,
    checkRuns: 4,
    checkFailures: 0,
    conflicts: 0,
    attempts: 5,
    skippedChecks: 1,
    finalVerifyMs: 130,
    workerVerifyMs: 20,
  })
})

test('no-merge run keeps totals.queueMs and totals.verifyMs null instead of fabricating zero', () => {
  const withoutChecks = runTiming(rows([
    active,
    [10, 'claimed', 'R'],
    [30, 'integrated', 'R', { readOnly: true }],
    [40, 'claimed', 'N'],
    [70, 'integrated', 'N', { noChanges: true }],
    [80, 'claimed', 'V'],
    [100, 'integrated', 'V', { finalVerifier: true }],
    [100, 'run_completed'],
  ]), 1000)

  assert.equal(withoutChecks.totals.workerMs, 70)
  assert.equal(withoutChecks.totals.attempts, 3)
  assert.equal(withoutChecks.totals.queueMs, null)
  assert.equal(withoutChecks.totals.verifyMs, null)
  assert.equal(withoutChecks.totals.checkRuns, 0)
  assert.equal(withoutChecks.totals.finalVerifyMs, 0)

  const withFinalCheck = runTiming(rows([
    active,
    [10, 'claimed', 'R'],
    [30, 'integrated', 'R', { readOnly: true }],
    [40, 'check_finished', null, { checkId: 'full', ms: 100, ok: true, stage: 'final' }],
    [50, 'claimed', 'V'],
    [80, 'integrated', 'V', { finalVerifier: true }],
    [80, 'run_completed'],
  ]), 1000)

  assert.equal(withFinalCheck.totals.queueMs, null)
  assert.equal(withFinalCheck.totals.verifyMs, null)
  assert.equal(withFinalCheck.totals.checkRuns, 1)
  assert.equal(withFinalCheck.totals.finalVerifyMs, 100)
})

test('old ledger and truly missing merge verification still keep totals unknown', () => {
  // Missing verify_started on an ordinary integrated ticket alongside verified & non-merge tickets.
  const oldMixed = runTiming(rows([
    ...codeTicket,
    [180, 'claimed', 'R'],
    [200, 'integrated', 'R', { readOnly: true }],
    [210, 'claimed', 'OLD'],
    [220, 'submitted', 'OLD'],
    [230, 'integrated', 'OLD'],
    [240, 'check_finished', null, { checkId: 'full', ms: 90, ok: true, stage: 'final' }],
    [240, 'run_completed'],
  ]), 1000)

  assert.equal(oldMixed.tickets.A.queueMs, 40)
  assert.equal(oldMixed.tickets.A.verifyMs, 50)
  assert.equal(oldMixed.tickets.R.queueMs, null)
  assert.equal(oldMixed.tickets.OLD.queueMs, null)
  assert.equal(oldMixed.tickets.OLD.verifyMs, null)
  assert.equal(oldMixed.totals.queueMs, null)
  assert.equal(oldMixed.totals.verifyMs, null)
  assert.equal(oldMixed.totals.checkRuns, 2)
  assert.equal(oldMixed.totals.finalVerifyMs, 90)

  // Explicit false flags are still ordinary merge-lane integrations.
  const explicitFalse = runTiming(rows([
    ...codeTicket,
    [180, 'claimed', 'B'],
    [190, 'submitted', 'B'],
    [200, 'integrated', 'B', { readOnly: false, noChanges: false, finalVerifier: false }],
  ]), 1000)
  assert.equal(explicitFalse.totals.queueMs, null)
  assert.equal(explicitFalse.totals.verifyMs, null)

  // A later non-merge integrated event must not clear a prior missing merge-lane integration.
  const priorMergeMissing = runTiming(rows([
    ...codeTicket,
    [180, 'claimed', 'X'],
    [190, 'integrated', 'X'],
    [200, 'integrated', 'X', { readOnly: true }],
  ]), 1000)
  assert.equal(priorMergeMissing.totals.queueMs, null)
  assert.equal(priorMergeMissing.totals.verifyMs, null)
})

const exec = promisify(execFile)
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env })).stdout.trim()

async function repo(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-f14-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return cwd
}

async function until(check, label) {
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(40)
  }
  throw Error('Timeout: ' + label)
}

test('Coordinator mixed run preserves measured queueMs, verifyMs, finalVerifyMs and check counts', { timeout: 180000 }, async (t) => {
  const cwd = await repo(t)
  const co = new Coordinator({
    maxWorkers: 4,
    integrationMode: 'end',
    agents: { verifier: { instructions: 'Verify behavior.' } },
    checks: { unit: [[process.execPath, '-e', 'process.exit(0)']] },
    checkMeta: { unit: { files: ['**/*'], fast: true } },
    notify: async () => true,
    launch: async (job) => {
      if (job.finalVerifier) {
        const { results } = JSON.parse(job.prompt.split('\n').at(-1))
        return {
          result: Promise.resolve({
            ok: true,
            detail: JSON.stringify({
              candidateSha: job.baseSha,
              verdict: 'PASS',
              results: results.map(({ criterion }) => ({ criterion, status: 'PASS', evidence: 'Verified integrated candidate' })),
            }),
          }),
          dispose: async () => {},
        }
      }
      if (job.readOnly) {
        return { result: Promise.resolve({ ok: true, detail: 'Review complete' }), dispose: async () => {} }
      }
      if (job.verifier) {
        return { result: Promise.resolve({ ok: true, detail: 'DAG-Outcome: no_changes\nDiagnostics clean' }), dispose: async () => {} }
      }
      await writeFile(join(job.cwd, job.ticketId + '.txt'), job.ticketId)
      await git(job.cwd, 'add', '--', job.ticketId + '.txt')
      const trailers = [
        'DAG-Run: ' + job.runId,
        'DAG-Ticket: ' + job.ticketId,
        'DAG-Attempt: ' + job.attempt,
        'DAG-Complete: yes',
      ].join('\n')
      await git(job.cwd, 'commit', '-qm', 'Deliver ' + job.ticketId, '-m', trailers)
      return { result: Promise.resolve({ ok: true }), dispose: async () => {} }
    },
  })
  const q = { cwd, parentId: 'captain', runId: 'f14-mixed' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'f14-mixed',
        final_verification: { mode: 'required' },
        tickets: [
          { id: 'code', title: 'Code change', verify: ['unit'], files: ['code.txt'] },
          { id: 'rev', title: 'Read-only review', kind: 'review', depends_on: ['code'] },
          { id: 'diag', title: 'No-changes verifier', agent: 'verifier', final_verifier: false, depends_on: ['code'] },
          { id: 'fv', title: 'Final verifier', agent: 'verifier', final_verifier: true, acceptance: ['Integrated candidate is verified'], depends_on: ['rev', 'diag'] },
        ],
      },
    })
    const status = await until(async () => {
      const s = await co.status(q)
      const stuck = s.tickets.find((r) => ['NEEDS_ATTENTION', 'REJECTED', 'BLOCKED'].includes(r.status))
      if (stuck) throw new Error('Ticket stuck: ' + stuck.id + ' ' + stuck.status + ' ' + stuck.message)
      return s.complete && s
    }, 'mixed run completes')
    const { timing } = status
    assert.equal(timing.tickets.code.queueMs >= 0 && typeof timing.tickets.code.queueMs === 'number', true)
    assert.equal(timing.tickets.code.verifyMs >= 0 && typeof timing.tickets.code.verifyMs === 'number', true)
    for (const id of ['rev', 'diag', 'fv']) {
      assert.equal(timing.tickets[id].queueMs, null)
      assert.equal(timing.tickets[id].verifyMs, null)
    }
    const [[, run]] = co.runs
    const finalChecks = run.db.events().filter((e) => e.type === 'check_finished' && !e.ticketId)
    const finalMs = finalChecks.reduce((n, e) => n + e.details.ms, 0)
    assert.equal(timing.totals.queueMs, timing.tickets.code.queueMs)
    assert.equal(timing.totals.verifyMs, timing.tickets.code.verifyMs + finalMs)
    assert.equal(timing.totals.finalVerifyMs, finalMs)
    assert.equal(timing.totals.checkRuns, 2)
    assert.equal(timing.totals.checkFailures, 0)
    assert.equal(timing.totals.attempts, 4)
  } finally {
    await co.close()
  }
})
