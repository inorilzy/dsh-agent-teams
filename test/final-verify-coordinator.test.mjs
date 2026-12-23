import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { RunStore } from '../src/store.mjs'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import { parseVerifierReceipt } from '../src/final-verification.mjs'
import { readLedger, RunCatalog, mountDashboard } from '../src/dashboard.mjs'

const exec = promisify(execFile)
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env })).stdout.trim()
const check = (script, ...args) => [[process.execPath, '-e', script, ...args]]
const pass = check('process.exit(0)')
const limit = (ms) => ms * (process.platform === 'win32' ? 3 : 1)
const sleep = promisify(setTimeout)
async function until(read, label) {
  const deadline = Date.now() + limit(30000)
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await sleep(20)
  }
  throw Error('Timeout: ' + label)
}

async function launch(job) {
  return {
    dispose: async () => {},
    result: (async () => {
      const file = job.ticketId + '.txt'
      await writeFile(join(job.cwd, file), job.ticketId + '\n')
      await git(job.cwd, 'add', '--', file)
      const trailers = ['DAG-Run: ' + job.runId, 'DAG-Ticket: ' + job.ticketId, 'DAG-Attempt: ' + job.attempt, 'DAG-Complete: yes']
      await git(job.cwd, 'commit', '-qm', 'Deliver ' + job.ticketId, '-m', trailers.join('\n'))
      return { ok: true }
    })(),
  }
}

async function fixture(t, settings = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dag-final-'))
  const cwd = join(root, 'project')
  const coordinators = []
  t.after(async () => {
    for (const co of coordinators) await co.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  const q = { cwd, parentId: 'captain', runId: 'final' }
  const notices = []
  let ledgerFile
  const coordinator = (checks) => {
    const co = new Coordinator({
      checks: { fast: pass, ...checks },
      checkMeta: { fast: { fast: true } },
      checkTimeoutMs: limit(15000),
      integrationMode: 'end',
      launch,
      rememberRun: (file) => { ledgerFile = file },
      notify: async (notice) => {
        notices.push(notice)
        return true
      },
      ...settings,
    })
    coordinators.push(co)
    return co
  }
  const ticket = (id, verify, extra = {}) => ({ id, title: id, verify, ...extra })
  const start = (co, tickets) => co.start({ ...q, manifest: { spec_id: 'final', tickets } })
  const gate = async (name) => {
    const file = join(root, name)
    await writeFile(file, '')
    return file
  }
  const events = () => {
    const db = new RunStore(ledgerFile)
    try {
      return db.events()
    } finally {
      db.close()
    }
  }
  return { q, coordinator, ticket, start, gate, notices, events }
}

// A check can stay in flight while the coordinator's status is sampled.
const blocking = (gate) => check(
  "const fs=require('fs');const t=setInterval(()=>{if(!fs.existsSync(process.argv[1]))clearInterval(t)},20)", gate,
)

async function phaseOf(co, q, stage, checkId) {
  let last
  return until(async () => {
    const { finalPhase, diagnostic, mode, tickets } = await co.status(q)
    if (diagnostic) throw Error(diagnostic)
    last = {
      mode,
      phase: finalPhase ? { stage: finalPhase.stage, checkId: finalPhase.checkId } : null,
      tickets: tickets?.map(({ id, status, attempt }) => ({ id, status, attempt })),
    }
    return finalPhase?.stage === stage && finalPhase.checkId === checkId && finalPhase
  }, stage + ' check ' + checkId).catch((error) => {
    if (error.message !== 'Timeout: ' + stage + ' check ' + checkId) throw error
    throw Error(error.message + '; last fixture state=' + JSON.stringify(last), { cause: error })
  })
}

function assertPhase(phase, expected, earliest) {
  const { startedAt, ...fields } = phase
  assert.ok(Number.isInteger(startedAt) && startedAt >= earliest && startedAt <= Date.now())
  assert.deepEqual(fields, { ...expected, checkTimeoutMs: limit(15000) })
}

test('final phase reports failures accumulated before the current check finishes', { timeout: limit(30000) }, async (t) => {
  const { q, coordinator, ticket, start, gate } = await fixture(t)
  const first = await gate('first')
  const second = await gate('second')
  const co = coordinator({ lint: [...blocking(first), ...check('process.exit(1)')], suite: blocking(second) })
  const earliest = Date.now()
  await start(co, [ticket('A', ['lint', 'suite', 'fast'])])

  const lint = await phaseOf(co, q, 'final', 'lint')
  assertPhase(lint, { stage: 'final', checkId: 'lint', index: 1, total: 3, failed: [] }, earliest)
  await rm(first)

  const suite = await phaseOf(co, q, 'final', 'suite')
  assertPhase(suite, { stage: 'final', checkId: 'suite', index: 2, total: 3, failed: ['lint'] }, lint.startedAt + 1)
  assert.deepEqual(lint.failed, [], 'a previous snapshot is unchanged')
})

const failAfter = (gate) => check(
  "const fs=require('fs');const t=setInterval(()=>{if(!fs.existsSync(process.argv[1])){clearInterval(t);process.exitCode=1}},20)", gate,
)

async function failingRun(t, settings) {
  const fixtureRun = await fixture(t, { maxFinalRepairs: 0, ...settings })
  const { gate, coordinator, start, ticket } = fixtureRun
  const earlier = await gate('earlier')
  const latest = await gate('latest')
  const checks = {
    lint: check(
      "const fs=require('fs');if(fs.existsSync('B.txt'))process.exit(1);const t=setInterval(()=>{if(!fs.existsSync(process.argv[1]))clearInterval(t)},20)", earlier,
    ),
    suite: failAfter(latest),
  }
  const tickets = [ticket('A', ['lint', 'fast']), ticket('B', ['suite'], { depends_on: ['A'] })]
  const co = coordinator(checks)
  await start(co, tickets)
  return { ...fixtureRun, co, checks, earlier, latest }
}

test('bisect phase keeps every final failure when a probe reruns only some of them', { timeout: limit(30000) }, async (t) => {
  const { co, q, latest } = await failingRun(t)
  const final = await phaseOf(co, q, 'final', 'suite')
  await rm(latest)

  const phase = await phaseOf(co, q, 'bisect', 'lint')
  assertPhase(phase, { stage: 'bisect', checkId: 'lint', index: 1, total: 1, step: 1, failed: ['lint', 'suite'] }, final.startedAt + 1)
})

const noticeDelay = 100
const runningEvent = 'final_verify_running'
const bisectingEvent = 'final_verify_bisecting'

async function passRun(t, settings) {
  const f = await fixture(t, { finalVerifyNoticeDelayMs: noticeDelay, ...settings })
  const gate = await f.gate('passing')
  const checks = { suite: blocking(gate) }
  const co = f.coordinator(checks)
  await f.start(co, [f.ticket('A', ['fast', 'suite'])])
  await phaseOf(co, f.q, 'final', 'suite')
  return { ...f, co, checks, gate }
}

for (const integrationMode of ['end', 'worker-end']) {
  test(integrationMode + ': a long final check tells the captain which check is running', { timeout: limit(30000) }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { co, q, notices, events } = await passRun(t, {
      integrationMode,
      selectChecksByFiles: true,
      checkMeta: { fast: { files: ['**'], fast: true }, suite: { files: ['unmodified/**'] } },
    })
    const { verifiedSha } = await co.status(q)
    t.mock.timers.tick(noticeDelay - 1)
    assert.ok(!events().some((e) => e.type === runningEvent))
    t.mock.timers.tick(1)
    await co.status(q)

    const [event] = events().filter((e) => e.type === runningEvent)
    assert.match(event?.details.key, /^[0-9a-f]{64}$/)
    assert.deepEqual(event.details, {
      tipSha: verifiedSha, key: event.details.key, checks: ['fast', 'suite'], checkId: 'suite', index: 2, total: 2, failed: [],
    })
    const notice = await until(() => notices.find((n) => n.eventId === event.id), 'running notice')
    assert.equal(notice.parentId, q.parentId)
    assert.match(notice.text, /All implementation tickets are integrated.*final full verification.*suite \(2\/2\)/)
  })
}

test('the captain receives the failed check IDs while bisection is still running', { timeout: limit(30000) }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { co, q, earlier, latest, notices, events } = await failingRun(t, { finalVerifyNoticeDelayMs: noticeDelay })
  await phaseOf(co, q, 'final', 'suite')
  const { verifiedSha } = await co.status(q)
  await rm(latest)
  await phaseOf(co, q, 'bisect', 'lint')
  t.mock.timers.tick(noticeDelay)
  await co.status(q)

  const [event] = events().filter((e) => e.type === bisectingEvent)
  assert.match(event?.details.key, /^[0-9a-f]{64}$/)
  assert.deepEqual(event.details, { tipSha: verifiedSha, key: event.details.key, failed: ['lint', 'suite'] })
  assert.ok(!events().some((e) => e.type === 'final_verify_failed' || e.type === runningEvent))
  const notice = await until(() => notices.find((n) => n.eventId === event.id), 'bisection notice')
  assert.match(notice.text, /lint, suite.*bisecting.*ticket/)

  await rm(earlier)
  await until(async () => (await co.status(q)).mode === 'paused', 'bisection result')
  assert.deepEqual(events().filter((e) => [bisectingEvent, 'final_verify_failed'].includes(e.type)).map((e) => e.type), [
    bisectingEvent, 'final_verify_failed',
  ])
})

function assertNoProgress(events, notices) {
  assert.ok(!events().some((e) => e.type === runningEvent || e.type === bisectingEvent))
  assert.ok(!notices.some((n) => /Running final full verification|Automatically bisecting/.test(n.text)))
}

test('final verification that passes within the delay sends no progress notice', { timeout: limit(30000) }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { co, q, events, notices, gate } = await passRun(t)
  await rm(gate)
  const complete = await until(async () => {
    const snapshot = await co.status(q)
    return snapshot.complete && !snapshot.finalPhase && snapshot
  }, 'final verification complete')
  assert.equal(complete.counts.INTEGRATED, 1)
  t.mock.timers.tick(noticeDelay)
  assertNoProgress(events, notices)
})

test('restarting final verification at the same tip does not resend its running notice', { timeout: limit(30000) }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { co, q, coordinator, checks, notices, events } = await passRun(t)
  t.mock.timers.tick(noticeDelay)
  const event = await until(() => events().find((e) => e.type === runningEvent), 'first running event')
  await until(() => notices.some((n) => n.eventId === event.id), 'first running notice')
  await co.close()

  const resumed = coordinator(checks)
  assert.deepEqual(await resumed.attach(q), { attached: [q.runId], failures: [] })
  await phaseOf(resumed, q, 'final', 'suite')
  t.mock.timers.tick(noticeDelay * 2)
  await resumed.status(q)
  await resumed.close()

  const starts = events().filter((e) => e.type === 'final_verify_started')
  assert.deepEqual(starts.map((e) => e.details.tipSha), [event.details.tipSha, event.details.tipSha])
  assert.deepEqual(events().filter((e) => e.type === runningEvent), [event])
  assert.equal(notices.filter((n) => /Running final full verification/.test(n.text)).length, 1)
})

test('restarting bisection at the same tip does not resend its notice', { timeout: limit(30000) }, async (t) => {
  const { co, q, coordinator, checks, latest, notices, events } = await failingRun(t, { finalVerifyNoticeDelayMs: 0 })
  await phaseOf(co, q, 'final', 'suite')
  await rm(latest)
  await phaseOf(co, q, 'bisect', 'lint')
  const [event] = events().filter((e) => e.type === bisectingEvent)
  await until(() => notices.some((n) => n.eventId === event.id), 'first bisection notice')
  await co.close()

  const resumed = coordinator(checks)
  assert.deepEqual(await resumed.attach(q), { attached: [q.runId], failures: [] })
  await phaseOf(resumed, q, 'bisect', 'lint')
  await resumed.close()

  const starts = events().filter((e) => e.type === 'final_verify_started')
  assert.deepEqual(starts.map((e) => e.details.tipSha), [event.details.tipSha, event.details.tipSha])
  assert.deepEqual(events().filter((e) => e.type === bisectingEvent), [event])
  assert.equal(notices.filter((n) => /Automatically bisecting/.test(n.text)).length, 1)
})

test('refreshing settings preserves the notice delay unless a finite replacement is supplied', async () => {
  const co = new Coordinator({ launch })
  try {
    const settings = { checks: {}, maxWorkers: 16, checkTimeoutMs: 15000 }
    assert.equal(co.finalVerifyNoticeDelayMs, 30000)
    co.updateSettings({ ...settings, finalVerifyNoticeDelayMs: 42 })
    co.updateSettings(settings)
    assert.throws(() => co.updateSettings({ ...settings, finalVerifyNoticeDelayMs: Infinity }), /Invalid final verification notice delay/)
    assert.equal(co.finalVerifyNoticeDelayMs, 42)
  } finally {
    await co.close()
  }
})

for (const delay of [0, -1]) {
  test('notice delay ' + delay + ' disables the running progress notice', { timeout: limit(30000) }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { co, q, events, notices } = await passRun(t, { finalVerifyNoticeDelayMs: delay })
    t.mock.timers.tick(30001)
    await co.status(q)
    assertNoProgress(events, notices)
  })
}

for (const operation of ['cancel', 'close']) {
  test(operation + ' during final verification prevents a delayed notice', { timeout: limit(30000) }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const schedule = t.mock.method(globalThis, 'setTimeout')
    const clear = t.mock.method(globalThis, 'clearTimeout')
    const { co, q, events, notices } = await passRun(t)
    const timers = schedule.mock.calls.filter(({ arguments: args }) => args[1] === noticeDelay)
    assert.equal(timers.length, 1)
    await co[operation](q)
    assert.ok(clear.mock.calls.some(({ arguments: args }) => args[0] === timers[0].result))
    t.mock.timers.tick(noticeDelay)
    await co.close()

    assert.ok(events().some((e) => e.type === 'check_finished' && e.details.stage === 'final' && e.details.aborted))
    assertNoProgress(events, notices)
  })
}

for (const [integrationMode, stage] of [['worker', 'worker'], ['train', 'train']]) {
  test(stage + ' checks retain their existing live phase shape', { timeout: limit(30000) }, async (t) => {
    const { co, q } = await passRunForTicket(t, integrationMode)
    const phase = await until(async () => {
      const { tickets: [ticket], diagnostic } = await co.status(q)
      if (diagnostic) throw Error(diagnostic)
      return ticket.livePhase?.checkId === 'suite' && ticket.livePhase
    }, stage + ' check')
    assert.deepEqual(phase, { stage, checkId: 'suite', index: 1, total: 1 })
  })
}

async function passRunForTicket(t, integrationMode) {
  const { q, coordinator, ticket, start, gate } = await fixture(t, { integrationMode })
  const co = coordinator({ suite: blocking(await gate('ticket')) })
  await start(co, [ticket('A', ['suite'])])
  return { co, q }
}

test('owner replaces two failed old verifiers after real Git integration, then final checks run', { timeout: limit(30000) }, async (t) => {
  const { q, coordinator, ticket, start, events } = await fixture(t, {
    launch: async (job) => job.ticketId.startsWith('old-')
      ? { dispose: async () => {}, result: Promise.resolve({ ok: true }) }
      : launch(job),
  })
  const co = coordinator({ suite: pass })
  await start(co, [
    ticket('impl', ['fast']),
    ticket('old-1', ['suite'], { depends_on: ['impl'] }),
    ticket('old-2', ['suite'], { depends_on: ['impl'] }),
    ticket('retest', ['suite'], { depends_on: ['impl'] }),
  ])
  let last
  const blocked = await until(async () => {
    const snapshot = last = await co.status(q)
    const [run] = co.runs.values()
    return snapshot.counts.NEEDS_ATTENTION === 2 && snapshot.counts.INTEGRATED === 2 &&
      !run.integration && !run.work.size && snapshot
  }, 'the retest is integrated and both old verify tickets are blocked').catch((e) => {
    throw Error(e.message + '; ' + JSON.stringify({ diagnostic: last?.diagnostic,
      tickets: last?.tickets?.map(({ id, status, message }) => ({ id, status, message })) }), { cause: e })
  })
  assert.equal(blocked.complete, false)
  assert.equal(events().filter((e) => e.type === 'final_verify_started').length, 0)
  const replacement = blocked.tickets.find((row) => row.id === 'retest')
  const [file] = co.runs.keys()
  const choice = { id: 'old-1', attempt: 1, replacementId: replacement.id,
    replacementSha: replacement.landedSha, tipSha: blocked.verifiedSha, reason: 'Retest covers the previous scope' }
  await assert.rejects(() => co.supersede(file, { ...choice, tipSha: 'a'.repeat(40) }), /candidate changed/)
  await co.supersede(file, choice)
  assert.equal((await co.status(q)).counts.NEEDS_ATTENTION, 1)
  const after = await co.supersede(file, { ...choice, id: 'old-2' })
  assert.equal(after.counts.SUPERSEDED, 2)
  const completed = await until(async () => {
    const snapshot = await co.status(q)
    return snapshot.complete && snapshot
  }, 'final checks on the same tip')
  assert.equal(completed.verifiedSha, blocked.verifiedSha)
  assert.equal(events().filter((e) => e.type === 'run_completed').length, 1)
  await assert.rejects(() => co.add({ ...q, tickets: [ticket('unsafe', [], { depends_on: ['old-1'] })] }),
    /superseded ticket/)
})

// Run the public plan normalization, real worktrees, SQLite, command probes
// and scheduler together. Only the host's model turns are scripted here.
function receipt(job, verdict = 'PASS', evidence = 'Inspected the expected files in the detached checkout') {
  const { results } = JSON.parse(job.prompt.split('\n').at(-1))
  return { ok: true, detail: JSON.stringify({
    candidateSha: job.baseSha, verdict,
    results: results.map(({ criterion }) => ({ criterion, status: verdict, evidence })),
  }) }
}

const plan = (tickets, options = {}, agents = {}) => prepareFinalPlan({ spec_id: 'final', tickets, ...options }, agents)
const work = (id, extra = {}) => ({ id, title: id, acceptance: ['Inspect ' + id + '.txt'], ...extra })
const state = (co, q, predicate, label) => until(async () => {
  const snapshot = await co.status(q)
  if (predicate(snapshot)) return snapshot
  if (snapshot.halted) throw Error(snapshot.diagnostic)
  return false
}, label)
const completed = (co, q) => state(co, q, s => s.complete, 'verified candidate')
const verifierLaunch = verify => async job => job.finalVerifier
  ? { dispose: async () => {}, result: Promise.resolve().then(() => verify(job)) }
  : launch(job)

test('cleanup reclaims only the intact checkout of a confirmed retired verifier, even after restart', { timeout: limit(30000) }, async t => {
  const accepted = Promise.withResolvers(), release = Promise.withResolvers()
  const { q, coordinator } = await fixture(t, {
    autoCleanup: false,
    launch: verifierLaunch(async job => {
      await writeFile(join(job.cwd, 'verify.log'), 'observations')
      accepted.resolve(job)
      await release.promise
      return receipt(job)
    }),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  const job = await accepted.promise
  try {
    const active = await co.cleanup(q)
    assert.ok(active.leftovers.some(r => /sweep deferred/.test(r.reason)), JSON.stringify(active.leftovers))
  } finally { release.resolve() }
  await completed(co, q)
  await co.close()

  const reopened = coordinator()
  const dirty = await reopened.cleanup(q)
  assert.ok(dirty.leftovers.some(r => r.kind === 'verifier' && r.status === 'skipped' && /local files/.test(r.reason)))
  await rm(join(job.cwd, 'verify.log'))
  // Even a clean tree must still be at the verifier's own frozen candidate.
  const prior = await git(q.cwd, 'rev-parse', 'main')
  await git(job.cwd, 'switch', '--detach', prior)
  const drifted = await reopened.cleanup(q)
  assert.ok(drifted.leftovers.some(r => r.kind === 'verifier' && r.status === 'skipped' && /HEAD moved/.test(r.reason)))
  await git(job.cwd, 'switch', '--detach', job.baseSha)
  const settled = await reopened.cleanup(q)
  assert.ok(settled.leftovers.some(r => r.kind === 'verifier' && r.status === 'removed'))
  assert.doesNotMatch(await git(q.cwd, 'worktree', 'list', '--porcelain'), /verifiers/)
})

test('a clean detached verifier checkout is preserved when the host cannot confirm exit', { timeout: limit(30000) }, async t => {
  let path
  const { q, coordinator, events } = await fixture(t, {
    autoCleanup: false,
    canRetry: async () => false,
    launch: async job => {
      if (!job.finalVerifier) return launch(job)
      path = job.cwd
      return {
        dispose: async () => { throw Error('Host cannot confirm disposal') },
        result: Promise.resolve(receipt(job)),
      }
    },
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  const blocked = await state(co, q, s => s.counts.NEEDS_ATTENTION === 1, 'unconfirmed exit')
  assert.equal(blocked.complete, false)
  assert.equal(await git(path, 'status', '--porcelain'), '')
  assert.ok(!events().some(e => e.type === 'final_verifier_exited' || e.type === 'final_verifier_receipt'))
  await co.close()

  const reopened = coordinator()
  const sweep = await reopened.cleanup(q)
  assert.ok(sweep.leftovers.some(r => r.kind === 'verifier' && r.status === 'skipped' && /exit is not confirmed/.test(r.reason)))
  assert.match(await git(q.cwd, 'worktree', 'list', '--porcelain'), /verifiers/)
  await reopened.retry({ ...q, id: 'final-verify', isolated: true })
  const afterRetry = await reopened.cleanup(q)
  assert.ok(afterRetry.leftovers.some(r => /exit is not confirmed|sweep deferred/.test(r.reason)))
})

test('receipt requires exact SHA, complete criteria, concrete evidence and a consistent verdict', () => {
  const sha = '1'.repeat(40)
  const row = { criterion: 'Open the settings page', status: 'PASS', evidence: 'Clicked settings; the form appeared' }
  const parse = (results, overrides = {}) => parseVerifierReceipt(
    JSON.stringify({ verdict: 'PASS', candidateSha: sha, results, ...overrides }), false, sha, [row.criterion])
  assert.equal(parse([row]).verdict, 'PASS')
  for (const results of [[], [row, row], [{ ...row, criterion: 'other' }], [{ ...row, status: 'NOT_RUN' }],
    [{ ...row, status: 'FAIL' }], [{ ...row, evidence: 'ok' }], [{ ...row, evidence: '' }]]) assert.throws(() => parse(results))
  assert.throws(() => parse([row], { candidateSha: '2'.repeat(40) }), /SHA/)
  assert.throws(() => parseVerifierReceipt('ok', false, sha, []), /JSON/)
  assert.throws(() => parseVerifierReceipt('{}', true, sha, []), /truncated/)
})

test('unconfigured checks are not green; the independent receipt precedes owner review and survives restart', async t => {
  const verified = []
  const { q, coordinator, events, notices } = await fixture(t, {
    autoCleanup: false,
    launch: verifierLaunch(async job => {
      assert.equal(await git(job.cwd, 'branch', '--show-current'), '')
      assert.equal(await git(job.cwd, 'rev-parse', 'HEAD'), job.baseSha)
      assert.equal(await git(job.cwd, 'show', 'HEAD:A.txt'), 'A')
      verified.push(job)
      return receipt(job)
    }),
  })
  const co = coordinator()
  const manifest = plan([work('A')], { review_gate: true })
  await co.start({ ...q, manifest })
  const first = await state(co, q, s => s.runReview?.state === 'pending', 'owner sign-off')
  assert.equal(first.complete, false)
  assert.equal(first.finalVerification.state, 'passed')
  assert.equal(first.finalVerification.receipts[0].candidateSha, first.tickets[0].landedSha)
  assert.equal(first.tickets[1].branch, null)
  assert.equal(first.tickets[1].finalVerifier, true)
  assert.equal(first.verifiedSha, first.tickets[0].landedSha)
  assert.equal(events().filter(e => e.type === 'final_checks_unconfigured').length, 1)
  assert.ok(!events().some(e => ['final_verified', 'run_completed'].includes(e.type)))
  const [file] = co.runs.keys()
  await co.review(file, first.runReview.key, 'approved', '')
  await until(() => notices.some(n => n.text.includes('git merge --ff-only ' + first.verifiedSha)), 'pinned notice')
  assert.ok(notices.some(n => /no automated checks configured; independent verification passed/.test(n.text)))
  assert.ok(!notices.some(n => /final checks passed/.test(n.text)))
  await co.close()
  assert.equal(readLedger(file, q, true, 16).complete, true)
  const again = coordinator()
  assert.equal((await again.start({ ...q, manifest })).complete, true)
  await completed(again, q)
  assert.equal(verified.length, 1)
  await git(q.cwd, 'update-ref', 'refs/heads/integration/final', await git(q.cwd, 'rev-parse', 'main'))
  const replay = await again.start({ ...q, manifest })
  assert.equal(replay.complete, false, 'a hot dag_run replay also rechecks the integration ref')
  const moved = await again.status(q)
  assert.equal(moved.halted, true)
  assert.equal(moved.complete, false)
  assert.equal(readLedger(file, q, true, 16).complete, false)
})

test('a panel waits for every implementation and one explicit command union; all see the same immutable candidate', async t => {
  const agents = { verifier: { instructions: 'Check the delivered product.' } }
  const jobs = []
  const panel = ['V1', 'V2', 'V3']
  const { q, coordinator, events } = await fixture(t, {
    agents, requireApproval: true, autoCleanup: false,
    launch: verifierLaunch(async job => {
      assert.equal(await git(job.cwd, 'show', 'HEAD:A.txt'), 'A')
      assert.equal(await git(job.cwd, 'show', 'HEAD:B.txt'), 'B')
      assert.equal(await git(job.cwd, 'show', 'HEAD:C.txt'), 'C')
      jobs.push(job)
      await until(() => jobs.length === 3, 'all panel members in flight')
      return receipt(job)
    }),
  })
  const co = coordinator({ product: check("process.exitCode = ['A','B','C'].every(x => require('fs').existsSync(x+'.txt')) ? 0 : 1") })
  const manifest = plan([work('A'), work('B'), ...panel.map(id => ({
    id, title: id, agent: 'verifier', dependsOn: ['A'], verify: ['product'], acceptance: ['Confirm ' + id],
  }))], { max_workers: 3 }, agents)
  await co.start({ ...q, manifest })
  const staged = await co.add({ ...q, tickets: [work('C')] })
  assert.deepEqual(staged.tickets.find(t => t.id === 'V1').dependsOn, ['A', 'B', 'C'])
  const [file] = co.runs.keys()
  await co.approve(file, panel.map(id => ({ id, agent: 'verifier', model: 'model-' + id })), { revision: staged.revision })
  const result = await completed(co, q)
  assert.equal(result.finalVerification.receipts.length, 3)
  assert.equal(new Set(jobs.map(j => j.cwd)).size, 3)
  assert.deepEqual([...new Set(jobs.map(j => j.baseSha))], [result.verifiedSha])
  for (const job of jobs) assert.equal(job.agentOptions.model, 'model-' + job.ticketId)
  const checks = events().filter(e => e.type === 'final_verified')
  assert.deepEqual(checks.map(e => e.details.checks), [['product']])
  assert.equal(events().filter(e => e.type === 'run_completed').length, 1)
  assert.equal((await git(q.cwd, 'rev-list', '--count', '--first-parent', 'main..integration/final')), '3')
})

test('NOT_RUN, FAIL, plain text and dirty worktrees cannot complete; retry reuses the same SHA but a fresh attempt', async t => {
  const jobs = []
  const { q, coordinator, events } = await fixture(t, {
    autoCleanup: false,
    launch: verifierLaunch(async job => {
      jobs.push(job)
      if (job.attempt === 1) return receipt(job, 'NOT_RUN', 'Windows runner is unavailable')
      if (job.attempt === 2) return receipt(job, 'FAIL', 'Clicked settings and observed a blank page')
      if (job.attempt === 3) return { ok: true, detail: 'ok' }
      if (job.attempt === 4) await writeFile(join(job.cwd, 'A.txt'), 'changed locally')
      return receipt(job)
    }),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  for (const [i, expected] of ['not_run', 'failed', 'not_run', 'not_run'].entries()) {
    const blocked = await state(co, q, s => s.counts.NEEDS_ATTENTION === 1, 'blocked ' + i)
    assert.equal(blocked.complete, false)
    assert.equal(blocked.finalVerification.state, expected)
    if (i === 0) assert.match(blocked.finalVerification.reason, /Windows runner is unavailable/)
    if (i === 3) assert.match(blocked.finalVerification.reason, /tracked|checkout|probe/i)
    assert.ok(!events().some(e => e.type === 'run_completed'))
    await co.retry({ ...q, id: 'final-verify' })
  }
  const done = await completed(co, q)
  assert.equal(done.finalVerification.receipts[0].attempt, 5)
  assert.equal(new Set(jobs.map(j => j.cwd)).size, 5)
  assert.equal(new Set(jobs.map(j => j.baseSha)).size, 1)
  assert.equal(events().filter(e => e.type === 'final_checks_unconfigured').length, 1)
  assert.equal(await git(q.cwd, 'show', 'integration/final:A.txt'), 'A')
})

test('dag_add while a verifier is active invalidates its receipt; late fixes re-open only the terminal stage', async t => {
  const jobs = [], release = Promise.withResolvers()
  const { q, coordinator, events } = await fixture(t, {
    launch: verifierLaunch(async job => {
      jobs.push(job)
      if (job.attempt === 1) await release.promise
      return receipt(job)
    }),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')], { max_workers: 1 }) })
  await until(() => jobs.length === 1, 'first verifier')
  await assert.rejects(co.add({ ...q, tickets: [work('bad', { depends_on: ['final-verify'] })] }), /cannot depend/)
  const open = await co.add({ ...q, tickets: [work('B')] })
  assert.equal(open.verifiedSha, jobs[0].baseSha, 'scope changed before any new commit')
  await until(() => jobs.length === 2, 'obsolete verifier released the only slot without awaiting an old reply')
  release.resolve()
  const current = await completed(co, q)
  assert.equal(jobs.length, 2)
  assert.notEqual(jobs[0].baseSha, current.verifiedSha)
  assert.equal(events().filter(e => e.type === 'final_verifier_stale').length, 1)
  assert.deepEqual(events().filter(e => e.type === 'final_verifier_receipt').map(e => e.attempt), [2])
  const batch = { ...q, tickets: [work('C')] }
  const reopened = await co.add(batch)
  assert.equal(reopened.complete, false)
  assert.equal(reopened.finalVerification.state, 'pending')
  assert.deepEqual(reopened.finalVerification.receipts, [])
  const final = await completed(co, q)
  assert.deepEqual(final.tickets.map(t => [t.id, t.attempt]), [['A', 1], ['final-verify', 3], ['B', 1], ['C', 1]])
  assert.equal(final.finalVerification.receipts[0].candidateSha, final.verifiedSha)
  assert.ok(final.finalVerification.receipts[0].results.some(r => r.criterion === 'Inspect C.txt'))
  assert.equal((await co.add(batch)).complete, true, 'idempotent retry must not reopen the stage')
  assert.equal(jobs.length, 3)
})

test('a repair ticket changes the final candidate before any detached verifier is launched', async t => {
  const jobs = []
  const { q, coordinator, events } = await fixture(t, {
    launch: verifierLaunch(async job => {
      jobs.push(job)
      assert.equal(await git(job.cwd, 'show', 'HEAD:fix-A-1.txt'), 'fix-A-1')
      return receipt(job)
    }),
  })
  const co = coordinator({ smoke: check("const fs=require('fs');if(fs.existsSync('A.txt')&&!fs.existsSync('fix-A-1.txt'))process.exit(1)") })
  await co.start({ ...q, manifest: plan([work('A', { verify: ['fast', 'smoke'] })]) })
  const done = await completed(co, q)
  assert.deepEqual(jobs.map(job => job.baseSha), [done.verifiedSha])
  assert.equal(events().find(e => e.type === 'final_verify_failed').details.repair, 'fix-A-1')
  assert.ok(done.finalVerification.receipts[0].results.some(r => r.criterion.includes('smoke')))
})

test('a previously failed implementation may be superseded, but its final verifier may not', async t => {
  const { q, coordinator } = await fixture(t, {
    launch: async job => job.ticketId === 'A'
      ? { dispose: async () => {}, result: Promise.resolve({ ok: false, detail: 'blocked' }) }
      : verifierLaunch(j => receipt(j))(job),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  await state(co, q, s => s.counts.NEEDS_ATTENTION === 1, 'failed A')
  await co.add({ ...q, tickets: [work('B')] })
  const ready = await state(co, q, s => s.counts.INTEGRATED === 1, 'integrated replacement')
  const [file] = co.runs.keys()
  await until(() => !co.runs.get(file).integration && !co.runs.get(file).work.has('A'), 'replacement lane released')
  await co.supersede(file, { id: 'A', attempt: 1, replacementId: 'B', replacementSha: ready.verifiedSha,
    tipSha: ready.verifiedSha, reason: 'B implements the A requirement' })
  const done = await completed(co, q)
  assert.equal(done.counts.SUPERSEDED, 1)
  assert.ok(done.finalVerification.receipts[0].results.some(r => r.criterion === 'Inspect A.txt'))
  await state(co, q, s => !s.cleanupPending, 'cleanup reaches a stable state')
})

test('a failing command on a superseded scope neither creates a redundant repair nor holds the appended fix', async t => {
  const { q, coordinator, events, gate } = await fixture(t, { launch: verifierLaunch(job => receipt(job)), maxFinalRepairs: 0 })
  const file = await gate('wait')
  const co = coordinator({ slow: check(
    "const fs=require('fs');const t=setInterval(()=>{if(!fs.existsSync(process.argv[1])){clearInterval(t);process.exitCode=fs.existsSync('B.txt')?0:1}},20)", file) })
  await co.start({ ...q, manifest: plan([work('A', { verify: ['fast', 'slow'] })]) })
  await phaseOf(co, q, 'final', 'slow')
  await co.add({ ...q, tickets: [work('B')] })
  await rm(file)
  const done = await completed(co, q)
  assert.equal(done.tickets.length, 3)
  assert.ok(!events().some(e => ['final_verify_failed', 'final_verify_bisecting', 'run_blocked'].includes(e.type)))
})

test('movement of the physical integration ref invalidates an otherwise successful final command', async t => {
  const { q, coordinator, gate, events } = await fixture(t)
  const file = await gate('wait')
  const co = coordinator({ slow: blocking(file) })
  await co.start({ ...q, manifest: plan([work('A', { verify: ['fast', 'slow'] })]) })
  await phaseOf(co, q, 'final', 'slow')
  await git(q.cwd, 'update-ref', 'refs/heads/integration/final', await git(q.cwd, 'rev-parse', 'main'))
  await rm(file)
  const moved = await state(co, q, s => s.halted, 'drift detected')
  assert.equal(moved.complete, false)
  assert.match(moved.diagnostic, /Integration ref changed/)
  assert.ok(!events().some(e => ['final_verified', 'run_completed', 'final_verifier_receipt'].includes(e.type)))
})

test('reconnect cannot replay an old completion while the new integrated candidate is waiting for checks', async t => {
  let connected = false
  const inbox = []
  const { q, coordinator, gate } = await fixture(t, {
    launch: verifierLaunch(job => receipt(job)),
    notify: async event => connected && !!inbox.push(event.text),
  })
  const file = await gate('second')
  const checks = { slow: blocking(file) }
  const co = coordinator(checks)
  await co.start({ ...q, manifest: plan([work('A', { verify: ['fast'] })]) })
  const first = await completed(co, q)
  assert.ok(first.pendingNotifications)
  await co.add({ ...q, tickets: [work('B', { verify: ['slow'] })] })
  await phaseOf(co, q, 'final', 'slow')
  await co.close()
  connected = true
  const reopened = coordinator(checks)
  const second = await reopened.status(q)
  assert.equal(second.complete, false)
  assert.notEqual(second.verifiedSha, first.verifiedSha)
  await phaseOf(reopened, q, 'final', 'slow')
  assert.ok(!inbox.some(text => text.includes('git merge')))
  await rm(file)
  const done = await completed(reopened, q)
  await until(() => inbox.some(text => text.includes('git merge --ff-only ' + done.verifiedSha)), 'current notice')
  assert.equal(inbox.filter(text => text.includes('git merge')).length, 1)
})

test('explicit opt-out is distinct from a pass, still honors commands and does not create a verifier', async t => {
  const { q, coordinator, events, notices } = await fixture(t)
  const co = coordinator({ smoke: pass })
  await co.start({ ...q, manifest: plan([work('A', { verify: ['smoke'] })],
    { final_verification: { mode: 'skip', reason: 'Explicit owner choice' } }) })
  const done = await completed(co, q)
  assert.equal(done.finalVerification.state, 'skipped')
  assert.equal(done.tickets.length, 1)
  assert.equal(events().filter(e => e.type === 'final_verified').length, 1)
  await until(() => notices.some(e => e.text.includes('independent verification skipped: Explicit owner choice')), 'skip notice')
})

test('pausing admits no new work but retains the active verifier receipt for the same candidate', async t => {
  const jobs = [], release = Promise.withResolvers()
  const { q, coordinator, events, notices } = await fixture(t, {
    launch: verifierLaunch(async job => {
      jobs.push(job)
      await release.promise
      return receipt(job)
    }),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  await until(() => jobs.length === 1, 'verifier admitted')
  await co.pause(q)
  release.resolve()
  const paused = await state(co, q, s => s.finalVerification.state === 'passed', 'receipt retained')
  assert.equal(paused.mode, 'paused')
  assert.ok(!notices.some(n => n.text.includes('git merge')))
  await co.resume(q)
  const done = await completed(co, q)
  await until(() => notices.some(n => n.text.includes('git merge --ff-only ' + done.verifiedSha)), 'resumed notice')
  assert.equal(jobs.length, 1)
  assert.equal(events().filter(e => e.type === 'final_verifier_receipt').length, 1)
})

test('a verifier-only failing command cannot attribute the failure to an untested implementation prefix', async t => {
  const { q, coordinator, events } = await fixture(t, { launch: verifierLaunch(job => receipt(job)) })
  const co = coordinator({ post: check("process.exitCode=require('fs').existsSync('A.txt')?1:0") })
  await co.start({ ...q, manifest: plan([work('A'), work('B', { depends_on: ['A'] }),
    { id: 'V', title: 'Verify the product', final_verifier: true, verify: ['post'] }]) })
  const paused = await state(co, q, s => s.halted, 'unassigned command failure')
  assert.match(paused.diagnostic, /no implementation ticket owns these final checks: post/)
  assert.equal(paused.tickets.length, 3)
  assert.equal(paused.complete, false)
  assert.ok(!events().some(e => ['final_verify_bisecting', 'bisect_step'].includes(e.type)))
  const details = events().find(e => e.type === 'final_verify_failed').details
  assert.equal(details.culprit, null)
  assert.equal(details.repair, null)
})

test('an invalid but retired verifier is reopened by a repair, not left blocking the new scope', async t => {
  const { q, coordinator } = await fixture(t, {
    launch: verifierLaunch(job => job.attempt === 1 ? { ok: true, detail: 'ok' } : receipt(job)),
  })
  const co = coordinator()
  await co.start({ ...q, manifest: plan([work('A')]) })
  await state(co, q, s => s.finalVerification.state === 'not_run', 'invalid report')
  await co.add({ ...q, tickets: [work('B')] })
  const done = await completed(co, q)
  assert.equal(done.finalVerification.receipts[0].attempt, 2)
  assert.equal(done.finalVerification.receipts[0].candidateSha, done.verifiedSha)
})

test('skipping the independent role does not skip unfiltered final commands in a non-end mode', async t => {
  const { q, coordinator, events } = await fixture(t, {
    integrationMode: 'each', selectChecksByFiles: true,
    checkMeta: { smoke: { files: ['unmodified/**'] } },
  })
  const co = coordinator({ smoke: pass })
  await co.start({ ...q, manifest: plan([work('A', { verify: ['smoke'] })],
    { final_verification: { mode: 'skip', reason: 'Explicit owner choice' } }) })
  const done = await completed(co, q)
  assert.equal(done.finalVerification.state, 'skipped')
  assert.deepEqual(events().filter(e => e.type === 'final_verified').map(e => e.details.checks), [['smoke']])
})

test('the dashboard rechecks the selected live delivery without waking the run or rewriting history', async t => {
  const catalog = new RunCatalog()
  const { q, coordinator } = await fixture(t, {
    autoCleanup: false,
    launch: verifierLaunch(job => receipt(job)),
    rememberRun: (file, meta, at) => catalog.remember(file, meta, at),
  })
  const co = coordinator()
  let endpoint
  mountDashboard({ connection: { fetch: { register: route => { endpoint = route } } } }, catalog, co)
  const read = async () => {
    const response = await endpoint.fetch(new Request('http://localhost' + endpoint.path + '?parent=captain'))
    assert.equal(response.status, 200)
    return response.json()
  }
  await co.start({ ...q, manifest: plan([work('A')]) })
  const completedRun = await completed(co, q)
  await until(() => ![...co.runs.values()][0].db.pendingNotifications().length, 'delivery acknowledged')
  assert.equal((await read()).selected.complete, true)
  const [run] = co.runs.values()
  const count = run.db.events().length
  await git(q.cwd, 'update-ref', 'refs/heads/integration/final', await git(q.cwd, 'rev-parse', 'main'))
  const moved = await read()
  assert.equal(moved.selected.complete, false)
  assert.equal(moved.runs[0].complete, false)
  assert.equal(moved.selected.deliveryUnconfirmed, true)
  assert.match(moved.selected.diagnostic, /dag_status/)
  assert.equal(moved.selected.finalVerification.receipts[0].candidateSha, completedRun.verifiedSha)
  assert.equal(run.haltError, '')
  assert.equal(run.db.events().length, count)
  await git(q.cwd, 'update-ref', 'refs/heads/integration/final', completedRun.verifiedSha)
  assert.equal((await read()).selected.complete, true)
})

test('imported final verifier triggers tracker writeback after a passing receipt (Codex P2)', async t => {
  const written = []
  const { q, coordinator, events } = await fixture(t, {
    trackerWriteback: 'close',
    launch: verifierLaunch(job => receipt(job)),
    writeback: async (payload) => {
      written.push({ number: payload.source?.number, mode: payload.mode, landedSha: payload.landedSha })
      return { target: payload.source?.repo + '#' + payload.source?.number }
    },
  })
  const co = coordinator()
  const manifest = plan([
    work('A', { source: { kind: 'github', repo: 'acme/repo', number: 101 } }),
    {
      id: 'V-GH',
      title: 'Imported verifier',
      prompt: 'Verify A',
      depends_on: ['A'],
      acceptance: ['Verify A end-to-end'],
      final_verifier: true,
      source: { kind: 'github', repo: 'acme/repo', number: 102 },
    },
  ])
  await co.start({ ...q, manifest })
  const done = await completed(co, q)
  await until(() => written.length === 2, 'both implementation and imported final verifier wrote back')
  assert.deepEqual(
    written.map((w) => [w.number, w.mode, w.landedSha]),
    [
      [101, 'close', done.verifiedSha],
      [102, 'close', done.verifiedSha],
    ],
  )
  assert.deepEqual(
    events().filter((e) => e.type === 'writeback_done').map((e) => e.ticketId),
    ['A', 'V-GH'],
  )
})
