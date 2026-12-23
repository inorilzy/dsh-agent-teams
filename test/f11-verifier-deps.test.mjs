import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { handoffContext } from '../src/handoffs.mjs'
import {
  READ_ONLY_REPORT_ARTIFACT,
  RunStore,
  normalizeAppend,
  normalizeManifest,
} from '../src/store.mjs'

const exec = promisify(execFile)
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()

const agents = {
  implementer: { instructions: 'Implement code.' },
  reviewer: { instructions: 'Review strictly read-only.' },
  verifier: { instructions: 'Verify the integrated candidate.' },
}

function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-f11-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'run.sqlite')
}

function initStagedRun(db, manifest, runId = 'f11-run') {
  return db.init({
    runId,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/' + runId,
    baseSha: 'base-sha',
    parentId: 'captain',
    policyHash: 'policy-hash',
    manifest,
    mode: 'staged',
  })
}

function depsFor(db, ticketId) {
  return db
    .integrity()
    .dependencies.filter((d) => d.ticketId === ticketId)
    .map((d) => d.upstream)
}

function completeCode(db, id, oldTip, sourceSha, landedSha, detail = `${id} done`) {
  const claimed = db.claim(id, {
    baseSha: oldTip,
    childId: `c-${id}`,
    path: `/w/${id}`,
    branch: `b/${id}`,
  })
  assert.ok(claimed, `${id} should claim`)
  assert.equal(
    db.submitReceipt(id, claimed.lease, {
      attempt: claimed.attempt,
      childId: claimed.childId,
      sourceSha,
      message: `${id} submitted`,
      detail,
    }),
    true,
  )
  assert.equal(db.intent(id, claimed.lease, { oldTip, sourceSha, candidateSha: landedSha }), true)
  assert.equal(db.finish(id, claimed.lease, landedSha, { complete: false }), true)
}

function completeReadOnly(db, id, reviewedSha, detail) {
  const claimed = db.claim(id, {
    baseSha: reviewedSha,
    childId: `c-${id}`,
    path: `/probe/${id}`,
    branch: null,
  })
  assert.ok(claimed, `${id} should claim`)
  assert.equal(
    db.completeReadOnly(id, claimed.lease, {
      attempt: claimed.attempt,
      childId: claimed.childId,
      reviewedSha,
      message: `${id} reviewed`,
      detail,
      complete: false,
    }),
    true,
  )
}

async function until(check, label, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for: ' + label)
}

test('F11: staged append B on A -> V propagates effective dependencies and DB edges to cloned finalVerifier V-2', (t) => {
  const db = new RunStore(tempDb(t))
  t.after(() => db.close())

  const manifest = normalizeManifest(
    {
      spec_id: 'f11-clone-v',
      final_verification: { mode: 'required' },
      tickets: [
        { id: 'A', title: 'Implement A', agent: 'implementer', files: ['a.txt'] },
        {
          id: 'V',
          title: 'Final verify',
          agent: 'verifier',
          final_verifier: true,
          depends_on: ['A'],
          acceptance: ['All changes verified'],
        },
      ],
    },
    {},
    agents,
  )
  initStagedRun(db, manifest, 'f11-clone-v')

  db.append(
    normalizeAppend([{ id: 'B', title: 'Review B', kind: 'review', agent: 'reviewer', depends_on: ['A'] }], {}, agents),
    { policyHash: 'policy-hash' },
  )

  assert.equal(
    db.approve([
      { id: 'A', agent: 'implementer', agentSpec: { instructions: 'Implement code.' } },
      { id: 'V', agent: 'verifier', agentSpec: { instructions: 'Verify.', provider: 'acme', model: 'm1' } },
      { id: 'B', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.' } },
      {
        id: 'V-2',
        cloneOf: 'V',
        agent: 'verifier',
        agentSpec: { instructions: 'Verify.', provider: 'zeta', model: 'm2' },
        instanceLabel: 'Zeta-V2',
      },
    ]),
    true,
  )

  const v = db.get('V')
  const v2 = db.get('V-2')
  assert.deepEqual(v.dependsOn, ['A', 'B'])
  assert.deepEqual(v2.dependsOn, ['A', 'B'])
  assert.deepEqual(depsFor(db, 'V'), ['A', 'B'])
  assert.deepEqual(depsFor(db, 'V-2'), ['A', 'B'])

  completeCode(db, 'A', 'base-sha', 'src-a', 'tip-a', 'A implemented')
  completeReadOnly(db, 'B', 'tip-a', 'B review findings')

  const rows = db.tickets()
  const reports = db.workerReports()
  const artifacts = db.integratedArtifacts()
  for (const verifier of [v, v2]) {
    const handoff = handoffContext('f11-clone-v', db.get(verifier.id), rows, reports, { artifacts })
    const parsed = JSON.parse(handoff.split('JSON data follows:\n')[1])
    assert.deepEqual(
      parsed.reports.map((r) => r.ticketId),
      ['A', 'B'],
      `${verifier.id} handoff should include A and B once`,
    )
    const bEntry = parsed.reports.find((r) => r.ticketId === 'B')
    assert.equal(bEntry.reportArtifact?.name, READ_ONLY_REPORT_ARTIFACT)
  }
})

test('F11: cloning both V and appended B expands effective dependencies once without duplicates or interior leak', (t) => {
  const db = new RunStore(tempDb(t))
  t.after(() => db.close())

  const manifest = normalizeManifest(
    {
      spec_id: 'f11-clone-vb',
      final_verification: { mode: 'required' },
      tickets: [
        { id: 'A', title: 'Implement A', agent: 'implementer', files: ['a.txt'] },
        {
          id: 'V',
          title: 'Final verify',
          agent: 'verifier',
          final_verifier: true,
          depends_on: ['A'],
          acceptance: ['All changes verified'],
        },
      ],
    },
    {},
    agents,
  )
  initStagedRun(db, manifest, 'f11-clone-vb')

  // Append an interior review X and a leaf review B depending on X.
  // Only leaf B is added to V's direct barrier; interior X must remain indirect.
  db.append(
    normalizeAppend(
      [
        { id: 'X', title: 'Interior explore X', kind: 'explore', agent: 'reviewer', depends_on: ['A'] },
        { id: 'B', title: 'Leaf review B', kind: 'review', agent: 'reviewer', depends_on: ['X'] },
      ],
      {},
      agents,
    ),
    { policyHash: 'policy-hash' },
  )

  assert.equal(
    db.approve([
      { id: 'A', agent: 'implementer', agentSpec: { instructions: 'Implement code.' } },
      { id: 'V', agent: 'verifier', agentSpec: { instructions: 'Verify.', provider: 'acme', model: 'v1' } },
      { id: 'X', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.' } },
      { id: 'B', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.', provider: 'acme', model: 'b1' } },
      {
        id: 'V-2',
        cloneOf: 'V',
        agent: 'verifier',
        agentSpec: { instructions: 'Verify.', provider: 'zeta', model: 'v2' },
      },
      {
        id: 'B-2',
        cloneOf: 'B',
        agent: 'reviewer',
        agentSpec: { instructions: 'Review strictly read-only.', provider: 'zeta', model: 'b2' },
        instanceLabel: 'Zeta-B2',
      },
    ]),
    true,
  )

  const v = db.get('V')
  const v2 = db.get('V-2')
  assert.deepEqual(v.dependsOn, ['A', 'B', 'B-2'])
  assert.deepEqual(v2.dependsOn, ['A', 'B', 'B-2'])
  assert.deepEqual(depsFor(db, 'V'), ['A', 'B', 'B-2'])
  assert.deepEqual(depsFor(db, 'V-2'), ['A', 'B', 'B-2'])
  assert.deepEqual(db.get('B').dependsOn, ['X'])
  assert.deepEqual(db.get('B-2').dependsOn, ['X'])
  assert.deepEqual(depsFor(db, 'B-2'), ['X'])

  completeCode(db, 'A', 'base-sha', 'src-a', 'tip-a', 'A implemented')
  completeReadOnly(db, 'X', 'tip-a', 'X interior report')
  completeReadOnly(db, 'B', 'tip-a', 'B primary review report')
  completeReadOnly(db, 'B-2', 'tip-a', 'B-2 cloned review report')

  const rows = db.tickets()
  const reports = db.workerReports()
  const artifacts = db.integratedArtifacts()
  for (const id of ['V', 'V-2']) {
    const handoff = handoffContext('f11-clone-vb', db.get(id), rows, reports, { artifacts })
    const parsed = JSON.parse(handoff.split('JSON data follows:\n')[1])
    assert.deepEqual(
      parsed.reports.map((r) => r.ticketId),
      ['A', 'B', 'B-2'],
      `${id} handoff must contain A, B, B-2 once and exclude interior X`,
    )
    const b2 = parsed.reports.find((r) => r.ticketId === 'B-2')
    assert.equal(b2.fanoutFrom, 'B')
    assert.equal(b2.instanceLabel, 'Zeta-B2')
    assert.equal(b2.reportArtifact?.name, READ_ONLY_REPORT_ARTIFACT)
  }
})

test('F11: end-to-end Coordinator approve + artifact scope gives V and V-2 access to B/B-2 reports without leaking X or unrelated artifacts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dag-f11-e2e-'))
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
  const verifierPrompts = new Map()
  const verifierArtifactChecks = new Map()

  const co = new Coordinator({
    autoCleanup: false,
    agents,
    notify: async () => true,
    rememberRun: (f) => {
      ledgerFile = f
    },
    launch: async (job) => {
      if (job.ticketId === 'A') {
        const inboxMatch = job.prompt.match(/attempt-only inbox: ("[^"]+")/)
        const inbox = inboxMatch ? JSON.parse(inboxMatch[1]) : null
        if (inbox) await writeFile(join(inbox, 'notes.txt'), 'private A artifact\n')
        await writeFile(join(job.cwd, 'a.txt'), 'from A\n')
        await git(job.cwd, 'add', '--', 'a.txt')
        const trailers = [
          'Implement A',
          '',
          `DAG-Run: ${job.runId}`,
          `DAG-Ticket: ${job.ticketId}`,
          `DAG-Attempt: ${job.attempt}`,
          'DAG-Complete: yes',
        ].join('\n')
        await git(job.cwd, 'commit', '-qm', trailers)
        return {
          dispose: async () => {},
          result: Promise.resolve({
            ok: true,
            detail: JSON.stringify({
              summary: 'A done',
              artifacts: inbox ? [{ name: 'secret-notes', file: 'notes.txt' }] : [],
            }),
          }),
        }
      }
      if (job.readOnly) {
        return {
          dispose: async () => {},
          result: Promise.resolve({
            ok: true,
            detail: `${job.ticketId} read-only report content`,
          }),
        }
      }
      if (job.finalVerifier) {
        verifierPrompts.set(job.ticketId, job.prompt)
        const status = await co.status({ cwd, parentId: 'captain', runId: job.runId })
        const artOf = (ticketId, name = READ_ONLY_REPORT_ARTIFACT) =>
          status.artifacts.find((a) => a.ticketId === ticketId && a.name === name)
        const bArt = artOf('B')
        const b2Art = artOf('B-2')
        const xArt = artOf('X')
        const aSecretArt = artOf('A', 'secret-notes')
        assert.ok(bArt && b2Art && xArt && aSecretArt, 'all upstream artifacts should exist before verification')

        const readAsWorker = async (art) => {
          const res = await co.artifact({ cwd, parentId: 'captain', childId: job.childId, id: art.artifactId })
          return readFile(res.path, 'utf8')
        }

        const bText = await readAsWorker(bArt)
        const b2Text = await readAsWorker(b2Art)
        let xDenied = false
        try {
          await readAsWorker(xArt)
        } catch (err) {
          xDenied = /No integrated artifact with this ID in the caller scope/.test(err.message)
        }
        let aSecretDenied = false
        try {
          await readAsWorker(aSecretArt)
        } catch (err) {
          aSecretDenied = /No integrated artifact with this ID in the caller scope/.test(err.message)
        }
        verifierArtifactChecks.set(job.ticketId, { bText, b2Text, xDenied, aSecretDenied })

        const sha = await git(job.cwd, 'rev-parse', 'HEAD')
        return {
          dispose: async () => {},
          result: Promise.resolve({
            ok: true,
            detail: JSON.stringify({
              candidateSha: sha,
              verdict: 'PASS',
              results: [{ criterion: 'All changes verified', status: 'PASS', evidence: 'Checked A, B, B-2 reports' }],
            }),
          }),
        }
      }
      throw new Error('Unexpected job: ' + job.ticketId)
    },
  })

  const q = { cwd, parentId: 'captain', runId: 'f11-e2e' }
  try {
    const staged = await co.start({
      ...q,
      manifest: {
        spec_id: 'f11-e2e',
        checks: { noop: [[process.execPath, '-e', '0']] },
        final_verification: { mode: 'required' },
        tickets: [
          { id: 'A', title: 'Implement A', agent: 'implementer', files: ['a.txt'], produces: ['secret-notes'] },
          {
            id: 'V',
            title: 'Final verify',
            agent: 'verifier',
            final_verifier: true,
            depends_on: ['A'],
            acceptance: ['All changes verified'],
          },
        ],
      },
    })
    assert.equal(staged.mode, 'staged')

    await co.add({
      ...q,
      tickets: [
        { id: 'X', title: 'Interior X', kind: 'explore', agent: 'reviewer', depends_on: ['A'] },
        { id: 'B', title: 'Leaf review B', kind: 'review', agent: 'reviewer', depends_on: ['X'] },
      ],
    })
    const beforeApprove = await co.status(q)
    assert.equal(beforeApprove.mode, 'staged')

    const approved = await co.approve(
      ledgerFile,
      [
        { id: 'A', agent: 'implementer' },
        { id: 'V', agent: 'verifier', provider: 'acme', model: 'v1' },
        { id: 'X', agent: 'reviewer' },
        { id: 'B', agent: 'reviewer', provider: 'acme', model: 'b1' },
        { id: 'V-2', cloneOf: 'V', agent: 'verifier', provider: 'zeta', model: 'v2' },
        { id: 'B-2', cloneOf: 'B', agent: 'reviewer', provider: 'zeta', model: 'b2' },
      ],
      { revision: beforeApprove.revision },
    )
    assert.equal(approved.mode, 'active')
    assert.deepEqual(approved.tickets.find((x) => x.id === 'V').dependsOn, ['A', 'B', 'B-2'])
    assert.deepEqual(approved.tickets.find((x) => x.id === 'V-2').dependsOn, ['A', 'B', 'B-2'])

    await until(async () => (await co.status(q)).complete, 'f11-e2e completes')

    for (const id of ['V', 'V-2']) {
      const prompt = verifierPrompts.get(id)
      assert.ok(prompt, `${id} should have been launched`)
      const handoffSection = prompt.split('Worker handoff context')[1]
      assert.ok(handoffSection, `${id} prompt should include handoff context`)
      assert.match(handoffSection, /"ticketId":"B"/)
      assert.match(handoffSection, /"ticketId":"B-2"/)
      assert.doesNotMatch(handoffSection, /"ticketId":"X"/)

      const checks = verifierArtifactChecks.get(id)
      assert.deepEqual(checks, {
        bText: 'B read-only report content',
        b2Text: 'B-2 read-only report content',
        xDenied: true,
        aSecretDenied: true,
      })
    }
  } finally {
    await co.close()
  }
})

test('F11: explicit contextInputs on finalVerifier expand once across clones without widening to unrelated deps', (t) => {
  const db = new RunStore(tempDb(t))
  t.after(() => db.close())

  const manifest = normalizeManifest(
    {
      spec_id: 'f11-context-once',
      final_verification: { mode: 'required' },
      tickets: [
        { id: 'A', title: 'Review A', kind: 'review', agent: 'reviewer' },
        {
          id: 'V',
          title: 'Final verify',
          agent: 'verifier',
          final_verifier: true,
          depends_on: ['A'],
          acceptance: ['Verified A and B'],
          context_inputs: {
            max_chars: 4000,
            inputs: [{ ticketId: 'A', kind: 'report' }],
          },
        },
      ],
    },
    {},
    agents,
  )
  initStagedRun(db, manifest, 'f11-context-once')

  db.append(
    normalizeAppend([{ id: 'B', title: 'Review B', kind: 'review', agent: 'reviewer' }], {}, agents),
    { policyHash: 'policy-hash' },
  )

  assert.equal(
    db.approve([
      { id: 'A', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.', provider: 'acme', model: 'a1' } },
      { id: 'V', agent: 'verifier', agentSpec: { instructions: 'Verify.', provider: 'acme', model: 'v1' } },
      { id: 'B', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.', provider: 'acme', model: 'b1' } },
      { id: 'A-2', cloneOf: 'A', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.', provider: 'zeta', model: 'a2' } },
      { id: 'V-2', cloneOf: 'V', agent: 'verifier', agentSpec: { instructions: 'Verify.', provider: 'zeta', model: 'v2' } },
      { id: 'B-2', cloneOf: 'B', agent: 'reviewer', agentSpec: { instructions: 'Review strictly read-only.', provider: 'zeta', model: 'b2' } },
    ]),
    true,
  )

  for (const id of ['V', 'V-2']) {
    const row = db.get(id)
    assert.deepEqual(row.dependsOn, ['A', 'A-2', 'B', 'B-2'])
    assert.deepEqual(depsFor(db, id), ['A', 'A-2', 'B', 'B-2'])
    assert.deepEqual(row.contextInputs, {
      maxChars: 4000,
      inputs: [
        { ticketId: 'A', kind: 'report' },
        { ticketId: 'A-2', kind: 'report' },
      ],
    })
  }
})

