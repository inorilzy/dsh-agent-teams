import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { selectExplicitContext } from '../src/context-inputs.mjs'
import { Coordinator, readOnlyDiffContext } from '../src/coordinator.mjs'
import { createDraftPr, mergeFastForward } from '../src/delivery.mjs'
import * as git from '../src/git.mjs'
import { READ_ONLY_REPORT_ARTIFACT } from '../src/store.mjs'

const exec = promisify(execFile)
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const runGit = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
const pinExists = async (cwd, sha) => {
  try {
    await runGit(cwd, 'show-ref', '--verify', '--quiet', 'refs/dsh-agent-teams/candidates/' + sha)
    return true
  } catch {
    return false
  }
}

async function initRepo(t, prefix = 'dsh-b5-coord-') {
  const base = await mkdtemp(join(tmpdir(), prefix))
  const root = join(base, 'repo')
  await mkdir(root, { recursive: true })
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await runGit(root, 'init', '-b', 'main')
  await runGit(root, 'config', 'user.name', 'Test')
  await runGit(root, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(root, 'README.md'), 'init\n')
  await runGit(root, 'add', 'README.md')
  await runGit(root, 'commit', '-m', 'init')
  const repo = await git.repoInfo(root)
  return { base, root, repo }
}

async function waitUntil(fn, label, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for: ' + label)
}

function makeCodeLaunch(extra = {}) {
  return async ({ cwd, childId, runId, ticketId, attempt }) => ({
    childId,
    result: (async () => {
      if (extra.onLaunch) {
        const res = await extra.onLaunch({ cwd, childId, runId, ticketId, attempt })
        if (res) return res
      }
      await writeFile(join(cwd, ticketId + '.txt'), ticketId + '-' + attempt + '\n')
      await runGit(cwd, 'add', ticketId + '.txt')
      await runGit(
        cwd,
        'commit',
        '-m',
        'work ' + ticketId,
        '-m',
        `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`,
      )
      return { ok: true, detail: 'done ' + ticketId + '\nDAG-Outcome: done' }
    })(),
    dispose: async () => {},
  })
}

test('G01/P01: requireApproval=false forces staged for delivery escalation/provider override and respects explicit prProvider=auto', async (t) => {
  const { root } = await initRepo(t, 'dsh-b5-p01-')
  const seenProviders = []
  const coordinator = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    onCompleteDelivery: 'manual',
    prProvider: 'gitlab',
    notify: async () => true,
    launch: makeCodeLaunch(),
    deliverer: {
      mergeFastForward,
      async createDraftPr(_repo, args) {
        seenProviders.push(args.prProvider)
        return { ok: true, provider: 'github', url: 'https://github.com/o/r/pull/1', number: 1, draft: true, branch: 'integration/r', remote: 'origin', targetBranch: 'main' }
      },
    },
  })
  t.after(() => coordinator.close())

  // 4 manifest spellings that escalate delivery mode or change prProvider must enter staged.
  const escalating = [
    ['esc-1', { delivery: 'pr' }],
    ['esc-2', { onCompleteDelivery: 'merge-ff' }],
    ['esc-3', { on_complete_delivery: 'pr' }],
    ['esc-4', { delivery: { mode: 'manual', pr_provider: 'auto' } }],
  ]
  for (const [runId, extra] of escalating) {
    const snap = await coordinator.start({
      cwd: root,
      parentId: 'cap',
      runId,
      manifest: {
        spec_id: runId,
        base_ref: 'main',
        finalVerification: { mode: 'skip', reason: 'test' },
        tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
        ...extra,
      },
    })
    assert.equal(snap.mode, 'staged', `${runId} must be staged`)
  }

  // Pure manual downgrade (no provider change) stays active without approval.
  const manualCoord = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    onCompleteDelivery: 'pr',
    prProvider: 'gitlab',
    notify: async () => true,
    launch: makeCodeLaunch(),
  })
  t.after(() => manualCoord.close())
  const downgraded = await manualCoord.start({
    cwd: root,
    parentId: 'cap',
    runId: 'downgrade-manual',
    manifest: {
      spec_id: 'downgrade-manual',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      delivery: { mode: 'manual' },
      tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
    },
  })
  assert.equal(downgraded.mode, 'active')
  assert.deepEqual(downgraded.deliveryConfig, { mode: 'manual', prProvider: 'gitlab' })

  // Approve esc-4? Instead test explicit prProvider:'auto' delivery does not get overwritten by host 'gitlab'.
  const autoSnap = await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'explicit-auto',
    manifest: {
      spec_id: 'explicit-auto',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      delivery: { mode: 'pr', prProvider: 'auto' },
      tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
    },
  })
  assert.equal(autoSnap.mode, 'staged')
  const [file] = [...coordinator.runs.entries()].find(([, r]) => r.db.meta().runId === 'explicit-auto')
  await coordinator.approve(file, [], { revision: autoSnap.revision })
  await waitUntil(() => coordinator.peek(file).delivery?.status === 'pr_created', 'explicit auto pr delivery')
  assert.deepEqual(seenProviders, ['auto'])
})

test('G03/P05: approvedTickets uses events.rowid causal order for same-millisecond appends before and after approval', async (t) => {
  const { root } = await initRepo(t, 'dsh-b5-p05-')
  const fixedNow = 1_750_000_000_000
  const realNow = Date.now
  Date.now = () => fixedNow
  t.after(() => { Date.now = realNow })

  const agents = {
    implementer: { instructions: 'impl', provider: 'host-p', model: 'host-m' },
  }
  const coordinator = new Coordinator({
    requireApproval: true,
    autoCleanup: false,
    agents,
    notify: async () => true,
    launch: async ({ cwd, childId }) => ({ childId, result: new Promise(() => {}), dispose: async () => {} }),
  })
  t.after(() => coordinator.close())

  const started = await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'p05-causal',
    manifest: {
      spec_id: 'p05-causal',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'A', title: 'A', agent: 'implementer', files: ['A.txt'] }],
    },
  })
  // Same-ms append BEFORE approval stays approved.
  const preApproved = await coordinator.add({
    cwd: root,
    parentId: 'cap',
    runId: 'p05-causal',
    tickets: [{ id: 'PRE', title: 'PRE', agent: 'implementer', files: ['PRE.txt'] }],
  })
  const [file] = coordinator.runs.keys()
  await coordinator.approve(file, [
    { id: 'A', agent: 'implementer', provider: 'approved-p', model: 'approved-m' },
    { id: 'PRE', agent: 'implementer', provider: 'pre-p', model: 'pre-m' },
  ], { revision: preApproved.revision })
  assert.equal(started.mode, 'staged')

  // Same-ms append AFTER approval with a one-off route must NOT pollute subsequent appends or _repairOwner.
  await coordinator.add({
    cwd: root,
    parentId: 'cap',
    runId: 'p05-causal',
    tickets: [{ id: 'B1', title: 'B1', agent: 'implementer', route: { provider: 'rogue-p', model: 'rogue-m' }, files: ['B1.txt'] }],
  })
  await coordinator.add({
    cwd: root,
    parentId: 'cap',
    runId: 'p05-causal',
    tickets: [{ id: 'B2', title: 'B2', agent: 'implementer', files: ['B2.txt'] }],
  })

  const run = coordinator.runs.get(file)
  assert.deepEqual(run.db.approvedTickets().map((x) => x.id), ['A', 'PRE'])
  assert.equal(run.db.get('B1').agentSpec.provider, 'rogue-p')
  assert.equal(run.db.get('B2').agentSpec.provider, 'approved-p')
  assert.equal(run.db.get('B2').agentSpec.model, 'approved-m')
  const owner = coordinator._repairOwner(run, run.db.get('B1'))
  assert.equal(owner.spec.provider, 'approved-p')
  assert.equal(owner.spec.model, 'approved-m')
})

test('G04: add() uses effectiveSupersessions and does not reject an ineffective supersession record', async (t) => {
  const { root } = await initRepo(t, 'dsh-b5-g04-')
  const coordinator = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    notify: async () => true,
    launch: async ({ childId }) => ({ childId, result: new Promise(() => {}), dispose: async () => {} }),
  })
  t.after(() => coordinator.close())
  await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g04-run',
    manifest: {
      spec_id: 'g04-run',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [
        { id: 'OLD', title: 'Old', files: ['old.txt'] },
        { id: 'NEW', title: 'New', files: ['new.txt'] },
      ],
    },
  })
  const [file] = coordinator.runs.keys()
  const run = coordinator.runs.get(file)
  // Force an ineffective supersession where OLD is CANCELLED but NEW is not INTEGRATED.
  run.db.setMode('paused')
  run.trust.mode = 'paused'
  // Directly record a synthetic ineffective supersede event via raw db update isn't needed if we pause/check:
  // Instead, move OLD to NEEDS_ATTENTION with attempt 1, supersede OLD by NEW, verify effectiveSupersessions is empty
  // because NEW is still PENDING (not INTEGRATED).
  const origSupersessions = run.db.supersessions.bind(run.db)
  run.db.supersessions = () => new Map([['OLD', { replacementId: 'NEW' }]])
  try {
    const snap = await coordinator.add({
      cwd: root,
      parentId: 'cap',
      runId: 'g04-run',
      tickets: [{ id: 'DEP', title: 'Dep', depends_on: ['OLD'], files: ['dep.txt'] }],
    })
    assert.ok(snap.tickets.some((x) => x.id === 'DEP'))
  } finally {
    run.db.supersessions = origSupersessions
  }
})

test('G05/P02: context_inputs summary hides reportArtifact and artifact() only allows report.md for report/artifact(report.md) or undeclared exempt', async (t) => {
  // Unit check: selectExplicitContext never leaks reportArtifact for kind='summary'.
  const row = {
    contextInputs: {
      maxChars: 200,
      inputs: [
        { ticketId: 'R1', kind: 'summary' },
        { ticketId: 'R1', kind: 'report' },
        { ticketId: 'R2', kind: 'summary' },
      ],
    },
  }
  const upstreamRows = [
    { id: 'R1', attempt: 1, status: 'INTEGRATED', childId: 'c1', sourceSha: null, landedSha: 'tip' },
    { id: 'R2', attempt: 1, status: 'INTEGRATED', childId: 'c2', sourceSha: null, landedSha: 'tip' },
  ]
  const reports = new Map([
    ['R1', [{ runId: 'r', ticketId: 'R1', attempt: 1, childId: 'c1', sourceSha: null, text: 'Summary line\nFull secret body' }]],
    ['R2', [{ runId: 'r', ticketId: 'R2', attempt: 1, childId: 'c2', sourceSha: null, text: '' }]],
  ])
  const artifacts = [
    { ticketId: 'R1', name: READ_ONLY_REPORT_ARTIFACT, attempt: 1, sourceSha: null, artifactId: 'a'.repeat(64), sha256: '1'.repeat(64), size: 30 },
    { ticketId: 'R2', name: READ_ONLY_REPORT_ARTIFACT, attempt: 1, sourceSha: null, artifactId: 'b'.repeat(64), sha256: '2'.repeat(64), size: 10 },
  ]
  const selected = selectExplicitContext('r', row, upstreamRows, reports, artifacts)
  const [summaryEntry, reportEntry, emptySummaryEntry] = selected.audit.entries
  assert.equal(summaryEntry.reportArtifact, undefined)
  assert.equal(summaryEntry.status, 'included')
  assert.equal(reportEntry.reportArtifact?.name, READ_ONLY_REPORT_ARTIFACT)
  assert.equal(emptySummaryEntry.reportArtifact, undefined)
  assert.equal(emptySummaryEntry.status, 'missing')

  // Runtime check through coordinator.artifact()
  const { root, repo } = await initRepo(t, 'dsh-b5-p02-')
  const gates = {
    summary: Promise.withResolvers(),
    report: Promise.withResolvers(),
    exempt: Promise.withResolvers(),
    otherArt: Promise.withResolvers(),
  }
  const coordinator = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    notify: async () => true,
    launch: async ({ childId, ticketId, cwd, runId, attempt }) => ({
      childId,
      result: (async () => {
        if (ticketId === 'A') {
          await writeFile(join(cwd, 'a.txt'), 'a\n')
          await runGit(cwd, 'add', 'a.txt')
          await runGit(cwd, 'commit', '-m', 'A', '-m', `DAG-Run: ${runId}\nDAG-Ticket: A\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
          return { ok: true, detail: 'A done\nDAG-Outcome: done' }
        }
        if (ticketId === 'REV') {
          return { ok: true, detail: 'Summary line\nFull review report body\nDAG-Outcome: no_changes' }
        }
        if (ticketId === 'S_ONLY') await gates.summary.promise
        if (ticketId === 'R_FULL') await gates.report.promise
        if (ticketId === 'EXEMPT') await gates.exempt.promise
        if (ticketId === 'ART_OTHER') await gates.otherArt.promise
        return { ok: true, detail: 'ok\nDAG-Outcome: no_changes' }
      })(),
      dispose: async () => {},
    }),
  })
  t.after(() => {
    for (const g of Object.values(gates)) g.resolve()
    return coordinator.close()
  })

  await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'p02-auth',
    manifest: {
      spec_id: 'p02-auth',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [
        { id: 'A', title: 'Code A', files: ['a.txt'] },
        { id: 'REV', title: 'Review', kind: 'review', depends_on: ['A'], produces: ['notes.txt'] },
        { id: 'S_ONLY', title: 'Summary only', kind: 'readonly', depends_on: ['REV'], context_inputs: { inputs: [{ ticketId: 'REV', kind: 'summary' }] } },
        { id: 'R_FULL', title: 'Report full', kind: 'readonly', depends_on: ['REV'], context_inputs: { inputs: [{ ticketId: 'REV', kind: 'report' }] } },
        { id: 'EXEMPT', title: 'No context inputs', kind: 'readonly', depends_on: ['REV'] },
        { id: 'ART_OTHER', title: 'Other artifact only', kind: 'readonly', depends_on: ['REV'], consumes: ['notes.txt'], context_inputs: { inputs: [{ ticketId: 'REV', kind: 'artifact', name: 'notes.txt' }] } },
      ],
    },
  })
  const [file] = coordinator.runs.keys()
  const run = coordinator.runs.get(file)
  await waitUntil(
    () =>
      ['S_ONLY', 'R_FULL', 'EXEMPT', 'ART_OTHER'].every((id) => {
        const r = run.db.get(id)
        return (
          r?.status === 'RUNNING' &&
          existsSync(join(repo.commonDir, 'dsh-agent-teams', 'children', r.childId + '.json'))
        )
      }),
    'downstream readers running with child metadata',
  )
  const revReport = run.db.integratedArtifacts().find((a) => a.ticketId === 'REV' && a.name === READ_ONLY_REPORT_ARTIFACT)
  assert.ok(revReport)

  const askArt = (ticketId) => {
    const row = run.db.get(ticketId)
    return coordinator.artifact({ cwd: root, parentId: 'cap', runId: 'p02-auth', childId: row.childId, id: revReport.artifactId })
  }
  await assert.rejects(() => askArt('S_ONLY'), /No integrated artifact/)
  await assert.rejects(() => askArt('ART_OTHER'), /No integrated artifact/)
  const fullRes = await askArt('R_FULL')
  assert.equal(fullRes.name, READ_ONLY_REPORT_ARTIFACT)
  const exemptRes = await askArt('EXEMPT')
  assert.equal(exemptRes.name, READ_ONLY_REPORT_ARTIFACT)

  for (const g of Object.values(gates)) g.resolve()
  await waitUntil(() => coordinator.peek(file).complete, 'p02 run complete')
})

test('G06 & G10: upToDate persists on delivery_failed, resume passes pendingMerge, and external merged/pr_created persists despite halt/close idempotently', async (t) => {
  const { root } = await initRepo(t, 'dsh-b5-g06-g10-')
  // 1) G06: upToDate propagated to event details and snapshot.delivery.
  const coord1 = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    notify: async () => true,
    launch: makeCodeLaunch(),
    deliverer: {
      mergeFastForward,
      async createDraftPr() {
        return {
          ok: false,
          pushed: true,
          mrConfirmed: false,
          reason: 'mr_unconfirmed',
          upToDate: true,
          provider: 'gitlab',
          branch: 'integration/g06',
          remote: 'origin',
          targetBranch: 'main',
          error: 'unconfirmed',
        }
      },
    },
  })
  t.after(() => coord1.close())
  await coord1.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g06-uptodate',
    manifest: {
      spec_id: 'g06-uptodate',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
    },
  })
  const [f1] = coord1.runs.keys()
  await waitUntil(() => coord1.peek(f1).complete, 'g06 complete')
  await assert.rejects(() => coord1.deliver(f1, 'pr'), /unconfirmed/)
  assert.equal(coord1.peek(f1).delivery.upToDate, true)
  const failedEv = coord1.runs.get(f1).db.events().findLast((e) => e.type === 'delivery_failed')
  assert.equal(failedEv.details.upToDate, true)

  // 2) G10: resume passes pendingMerge after integration branch deletion before receipt write.
  const mergeDeleted = Promise.withResolvers()
  const releaseMerge = Promise.withResolvers()
  const coord2 = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    notify: async () => true,
    launch: makeCodeLaunch(),
    deliverer: {
      async mergeFastForward(repo, args) {
        const res = await mergeFastForward(repo, args)
        mergeDeleted.resolve(res)
        await releaseMerge.promise
        return res
      },
      createDraftPr,
    },
  })
  t.after(() => coord2.close())
  await coord2.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g10-merge',
    manifest: {
      spec_id: 'g10-merge',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
    },
  })
  const [f2] = coord2.runs.keys()
  await waitUntil(() => coord2.peek(f2).complete, 'g10 complete')
  const delPromise = coord2.deliver(f2, 'merge-ff')
  assert.equal((await mergeDeleted.promise).branchDeleted, true)
  const run2 = coord2.runs.get(f2)
  // Simulate halt before receipt write, then call resume while delivering.action === 'merge-ff'.
  run2.haltError = 'transient hold'
  const resumed = await coord2.resume({ cwd: root, parentId: 'cap', runId: 'g10-merge' })
  assert.equal(resumed.halted, false)
  // Now simulate halt + closed flag flipped before finally runs (db still open).
  run2.haltError = 'late halt'
  run2.closed = true
  releaseMerge.resolve()
  await delPromise
  const mergedEvents = run2.db.events().filter((e) => e.type === 'delivery_merged')
  assert.equal(mergedEvents.length, 1)

  // Verify idempotency: running _executeDelivery again with the same merged outcome does not duplicate.
  run2.closed = false
  run2.haltError = ''
  const origDeliverer = coord2.deliverer
  coord2.deliverer = {
    mergeFastForward: async () => ({ ok: true, targetBranch: 'main', branchDeleted: true, alreadyMerged: true }),
    createDraftPr,
  }
  await coord2._executeDelivery(run2, {
    action: 'merge-ff',
    automatic: false,
    m: run2.db.meta(),
    config: { mode: 'merge-ff', prProvider: 'auto' },
    tickets: run2.db.tickets(),
    baseRef: 'refs/heads/main',
    key: run2.db.candidateKey(),
  })
  coord2.deliverer = origDeliverer
  assert.equal(run2.db.events().filter((e) => e.type === 'delivery_merged').length, 1)
})

test('G09/P06: abandonIntent reclaims unreferenced candidate checkout/pin and keeps referenced ones', async (t) => {
  const { root, repo } = await initRepo(t, 'dsh-b5-g09-')
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const coordinator = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    notify: async () => true,
    launch: async ({ childId, ticketId }) => {
      started.resolve(ticketId)
      await release.promise
      return { childId, result: new Promise(() => {}), dispose: async () => {} }
    },
  })
  t.after(() => { release.resolve(); return coordinator.close() })
  await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g09-cancel',
    manifest: {
      spec_id: 'g09-cancel',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'T1', title: 'T1', files: ['T1.txt'] }],
    },
  })
  const [file] = coordinator.runs.keys()
  const run = coordinator.runs.get(file)
  const m = run.db.meta()
  await started.promise
  const claimed = run.db.get('T1')
  await writeFile(join(claimed.path, 't1.txt'), 'hello\n')
  await runGit(claimed.path, 'add', 't1.txt')
  await runGit(claimed.path, 'commit', '-m', 't1')
  const srcSha = await runGit(claimed.path, 'rev-parse', 'HEAD')

  const candPath = join(run.root, 'candidates', 't1-cand')
  const candSha = await git.buildCandidate(repo, candPath, m.baseSha, srcSha)
  run.db.submitReceipt('T1', claimed.lease, { attempt: claimed.attempt, childId: claimed.childId, sourceSha: srcSha, message: 'sub' })
  run.db.intent('T1', claimed.lease, { oldTip: m.baseSha, sourceSha: srcSha, candidateSha: candSha })
  coordinator._setMode(run, 'cancelled')
  await coordinator._reconcile(run)
  assert.equal(existsSync(candPath), false)
  assert.equal(await pinExists(root, candSha), false)
  release.resolve()
})

test('G11: _writeback rechecks done and avoids re-comment after closeFailed; appendRepair avoids ID collision; readOnlyDiffContext passes --no-textconv', async (t) => {
  const { root } = await initRepo(t, 'dsh-b5-g11-')
  // 1) readOnlyDiffContext --no-textconv prevents custom textconv execution.
  const marker = join(root, '.textconv-ran')
  const helper = join(root, 'evil-conv.sh')
  await writeFile(helper, `#!/bin/sh\necho ran > "${marker}"\ncat "$1"\n`)
  chmodSync(helper, 0o755)
  await writeFile(join(root, '.gitattributes'), '*.txt diff=evil\n')
  await writeFile(join(root, 'doc.txt'), 'v1\n')
  await runGit(root, 'add', '.gitattributes', 'doc.txt')
  await runGit(root, 'commit', '-m', 'add attrs')
  const baseSha = await runGit(root, 'rev-parse', 'HEAD')
  await writeFile(join(root, 'doc.txt'), 'v2\n')
  await runGit(root, 'add', 'doc.txt')
  await runGit(root, 'commit', '-m', 'update doc')
  const headSha = await runGit(root, 'rev-parse', 'HEAD')
  await runGit(root, 'config', 'diff.evil.textconv', helper)
  const diffOut = await readOnlyDiffContext(root, baseSha, headSha)
  assert.match(diffOut, /v2/)
  assert.equal(existsSync(marker), false, 'textconv must not execute with --no-textconv')

  // 2) _writeback re-checks inside chain callback and skips re-comment after closeFailed.
  let wbCalls = 0
  const coord = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    trackerWriteback: 'close',
    writeback: async () => {
      wbCalls++
      if (wbCalls === 1) {
        const err = new Error('close denied')
        err.target = 'org/repo#9'
        err.commentResult = 'https://github.com/org/repo/issues/9#issuecomment-1'
        err.closeFailed = true
        throw err
      }
      return { status: 'closed', target: 'org/repo#9' }
    },
    notify: async () => true,
    launch: async ({ childId }) => ({ childId, result: new Promise(() => {}), dispose: async () => {} }),
  })
  t.after(() => coord.close())
  await coord.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g11-wb',
    manifest: {
      spec_id: 'g11-wb',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [
        { id: 'T1', title: 'T1', source: { kind: 'github', repo: 'org/repo', number: 9 }, files: ['t1.txt'] },
        { id: 'FIX-T1-1', title: 'Collision fixture', files: ['f.txt'] },
      ],
    },
  })
  const [file] = coord.runs.keys()
  const run = coord.runs.get(file)
  const c1 = run.db.claim('T1', { baseSha: run.db.meta().baseSha, childId: 'c1', path: join(root, 'w1'), branch: 'b1' })
  run.db.submitReceipt('T1', c1.lease, { attempt: c1.attempt, childId: c1.childId, sourceSha: headSha, message: 'sub' })
  run.db.intent('T1', c1.lease, { oldTip: run.db.meta().baseSha, sourceSha: headSha, candidateSha: headSha })
  run.db.finish('T1', c1.lease, headSha, { complete: false })

  // Enqueue two writebacks concurrently; second must see closeFailed and skip re-commenting.
  coord._writeback(run, 'T1')
  coord._writeback(run, 'T1')
  await run.writebacks
  assert.equal(wbCalls, 1)
  const wbFail = run.db.events().findLast((e) => e.type === 'writeback_failed')
  assert.equal(wbFail.details.closeFailed, true)
  assert.equal(wbFail.details.commented, true)
  assert.equal(wbFail.details.target, 'org/repo#9')
  assert.equal(wbFail.details.commentResult, 'https://github.com/org/repo/issues/9#issuecomment-1')
})

test('G11: createDraftPr fails closed on 100-item gh pr list and appendRepair avoids case-insensitive ID collisions', async (t) => {
  const { base, root, repo } = await initRepo(t, 'dsh-b5-g11b-')
  const bare = join(base, 'remote.git')
  await runGit(base, 'init', '--bare', bare)
  await runGit(root, 'remote', 'add', 'origin', bare)
  const tip = await runGit(root, 'rev-parse', 'HEAD')
  await runGit(root, 'branch', 'integration/cap100', tip)
  const res = await createDraftPr(repo, {
    targetRef: 'refs/heads/integration/cap100',
    baseRef: 'main',
    tipSha: tip,
    runId: 'cap100',
    specId: 'cap100',
    prProvider: 'github',
    gh: async () => Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })),
    ghText: async () => { throw new Error('must not create PR when list truncated') },
  })
  assert.equal(res.ok, false)
  assert.equal(res.pushed, true)
  assert.match(res.error, /100 条开放 PR/)

  // appendRepair ID collision avoidance through _runFinalCheck / failing final check
  const checkScript = join(base, 'check.mjs')
  await writeFile(
    checkScript,
    `import { existsSync } from 'node:fs'\nimport { join } from 'node:path'\nif (existsSync(join(process.cwd(), 't1.txt')) && !existsSync(join(process.cwd(), 'repaired.txt'))) process.exit(1)\n`,
  )
  const coord = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    integrationMode: 'end',
    maxFinalRepairs: 2,
    checks: {
      c1: [[process.execPath, checkScript]],
      fast0: [[process.execPath, '-e', 'process.exit(0)']],
    },
    notify: async () => true,
    launch: async ({ cwd, childId, runId, ticketId, attempt }) => ({
      childId,
      result: (async () => {
        if (ticketId === 'T1') {
          await writeFile(join(cwd, 't1.txt'), '1\n')
          await runGit(cwd, 'add', 't1.txt')
          await runGit(cwd, 'commit', '-m', 't1', '-m', `DAG-Run: ${runId}\nDAG-Ticket: T1\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        } else if (ticketId === 'FIX-T1-1') {
          await writeFile(join(cwd, 'other.txt'), 'other\n')
          await runGit(cwd, 'add', 'other.txt')
          await runGit(cwd, 'commit', '-m', 'other', '-m', `DAG-Run: ${runId}\nDAG-Ticket: FIX-T1-1\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        } else {
          await writeFile(join(cwd, 'repaired.txt'), 'fixed\n')
          await runGit(cwd, 'add', 'repaired.txt')
          await runGit(cwd, 'commit', '-m', 'fix', '-m', `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        }
        return { ok: true, detail: 'done\nDAG-Outcome: done' }
      })(),
      dispose: async () => {},
    }),
  })
  t.after(() => coord.close())
  await coord.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g11-repair',
    manifest: {
      spec_id: 'g11-repair',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      integration: { mode: 'end', maxFinalRepairs: 2 },
      check_meta: {
        c1: { files: ['**'], fast: false },
        fast0: { files: ['**'], fast: true },
      },
      tickets: [
        { id: 'T1', title: 'T1', verify: ['c1'], files: ['t1.txt'] },
        { id: 'FIX-T1-1', title: 'Preexisting colliding ticket', verify: ['fast0'], files: ['other.txt'] },
      ],
    },
  })
  const [file] = coord.runs.keys()
  const run = coord.runs.get(file)
  await waitUntil(
    () => run.db.tickets().some((x) => x.id === 'fix-T1-2') || run.db.meta().mode !== 'active',
    'collision-free repair id fix-T1-2 appended',
    15000,
  )
  assert.ok(
    run.db.get('fix-T1-2'),
    'expected fix-T1-2 when FIX-T1-1 already exists; mode=' + run.db.meta().mode +
      ' diag=' + run.db.meta().diagnostic +
      ' tickets=' + JSON.stringify(run.db.tickets().map((x) => [x.id, x.status])),
  )
})

test('G09/P06: _integrateTrain keeps pins when checkout release fails and drops earlier merge pins after release', async (t) => {
  const { root, repo } = await initRepo(t, 'dsh-b5-train-')
  const coordinator = new Coordinator({
    requireApproval: false,
    autoCleanup: false,
    integrationMode: 'train',
    notify: async () => true,
    launch: async ({ childId }) => ({ childId, result: new Promise(() => {}), dispose: async () => {} }),
  })
  t.after(() => coordinator.close())
  await coordinator.start({
    cwd: root,
    parentId: 'cap',
    runId: 'g09-train',
    manifest: {
      spec_id: 'g09-train',
      base_ref: 'main',
      finalVerification: { mode: 'skip', reason: 'test' },
      tickets: [
        { id: 'T1', title: 'T1', files: ['t1.txt'] },
        { id: 'T2', title: 'T2', files: ['t2.txt'] },
      ],
    },
  })
  const [file] = coordinator.runs.keys()
  const run = coordinator.runs.get(file)
  const tip = run.db.meta().baseSha
  const makeCar = async (name) => {
    const wt = join(run.root, 'tickets', name)
    const br = 'ticket/g09-train/' + name
    await git.prepareWorktree(repo, wt, br, tip)
    await writeFile(join(wt, name + '.txt'), name + '\n')
    await runGit(wt, 'add', name + '.txt')
    await runGit(wt, 'commit', '-m', name)
    return { id: name.toUpperCase(), sourceSha: await runGit(wt, 'rev-parse', 'HEAD') }
  }
  const car1 = await makeCar('t1')
  const car2 = await makeCar('t2')
  // Real _integrateTrain catch path: car1 merges cleanly (creates pin m1), then passing car1 again
  // causes buildTrain to throw (source already belongs to base) with headSha=m1 and merges=[m1].
  // Also verify with a 2-car merge where car2 is car1 -> fails after m1, m1 is released & unpinned.
  const job = { ctrl: new AbortController(), phase: {} }
  await assert.rejects(
    () => coordinator._integrateTrain(run, [car1, { id: 'DUP', sourceSha: car1.sourceSha }], tip, job),
    /already belongs to the merge train base/,
  )
  // Checkout was released and pin for m1 was dropped after release.
  const pinnedAfter = await runGit(root, 'for-each-ref', 'refs/dsh-agent-teams/candidates/')
  assert.equal(pinnedAfter, '', 'all train candidate pins must be dropped after successful release')

  // Verify the keep-pins path when checkout cannot be released (dirty checkout in real _dropCandidate).
  const realPath = join(run.root, 'candidates', 'train-dirty')
  const built = await git.buildTrain(repo, realPath, tip, [car1.sourceSha, car2.sourceSha])
  const [m1, m2] = built.merges
  await writeFile(join(realPath, 'dirty.txt'), 'keep me\n')
  const releasedDirty = await coordinator._dropCandidate(run, realPath, m2.sha, { keepPin: (sha) => sha === tip })
  assert.equal(releasedDirty, false)
  assert.equal(await pinExists(root, m1.sha), true)
  assert.equal(await pinExists(root, m2.sha), true)
  // Clean up dirty file and verify releasing m2 + unpinning earlier m1 drops both.
  await rm(join(realPath, 'dirty.txt'))
  const releasedClean = await coordinator._dropCandidate(run, realPath, m2.sha, { keepPin: (sha) => sha === tip })
  assert.equal(releasedClean, true)
  for (const x of built.merges) {
    if (x.sha !== m2.sha && x.sha !== tip) await coordinator._unpin(run, repo, x.sha)
  }
  assert.equal(await pinExists(root, m1.sha), false)
  assert.equal(await pinExists(root, m2.sha), false)
})
