import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
import {
  READ_ONLY_REPORT_ARTIFACT,
  READ_ONLY_REPORT_LIMIT,
  RunStore,
  isReadOnlyTicket,
  normalizeAppend,
  normalizeManifest,
  reconcileInferredKind,
} from '../src/store.mjs'
import { fileOverlaps } from '../src/selection.mjs'
import { handoffContext } from '../src/handoffs.mjs'
import { selectExplicitContext } from '../src/context-inputs.mjs'

const checks = { unit: [['node', '--test']] }
const agents = {
  reviewer: {
    instructions: 'Review strictly read-only.',
    provider: 'default-prov',
    model: 'default-rev',
    reasoningEffort: 'medium',
    fallbackModels: [{ provider: 'fb-prov', model: 'fb-model' }],
  },
  auditor: {
    instructions: 'Audit security boundaries.',
    provider: '',
    model: '',
    reasoningEffort: '',
  },
}

function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dag-ro-fanout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'run.sqlite')
}

function initRun(db, manifest, { mode = 'active', runId = 'ro-run' } = {}) {
  return db.init({
    runId,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/' + runId,
    baseSha: 'base-sha',
    parentId: 'captain',
    policyHash: 'policy-hash',
    manifest,
    mode,
  })
}

test('read-only ticket kinds, verify rejection, and fileOverlaps exclusion', () => {
  for (const kind of ['readonly', 'read-only', 'review', 'audit', 'explore']) {
    assert.equal(isReadOnlyTicket({ kind }), true)
    assert.equal(isReadOnlyTicket(kind), true)
    const m = normalizeManifest({ spec_id: 'ro', tickets: [{ id: 'R', title: 'Read', kind, files: ['src/**'] }] }, checks)
    assert.equal(m.tickets[0].kind, kind)
    assert.deepEqual(normalizeManifest(m, checks), m)
    assert.throws(
      () => normalizeManifest({ spec_id: 'ro', tickets: [{ id: 'R', title: 'Read', kind, verify: ['unit'] }] }, checks),
      /read-only ticket.*cannot declare verify/,
    )
  }
  for (const kind of [undefined, 'code', 'coding', 'implementation', 'work']) {
    assert.equal(isReadOnlyTicket({ kind }), false)
  }
  assert.throws(
    () => normalizeManifest({ spec_id: 'ro', tickets: [{ id: 'X', title: 'Bad', kind: 'deploy' }] }, checks),
    /unsupported ticket kind/,
  )

  // Parallel read-only tickets never trigger fileOverlaps, and code tickets ordered
  // transitively through a read-only ticket remain ordered (not overlapping).
  assert.deepEqual(
    fileOverlaps([
      { id: 'R1', kind: 'review', dependsOn: [], files: ['src/**'] },
      { id: 'R2', kind: 'audit', dependsOn: [], files: ['src/**'] },
      { id: 'C1', kind: 'code', dependsOn: [], files: ['src/a.js'] },
      { id: 'R3', kind: 'readonly', dependsOn: ['C1'], files: ['src/a.js'] },
      { id: 'C2', dependsOn: ['R3'], files: ['src/a.js'] },
    ]),
    [],
  )
  assert.deepEqual(
    fileOverlaps([
      { id: 'C1', dependsOn: [], files: ['src/a.js'] },
      { id: 'R1', kind: 'review', dependsOn: [], files: ['src/a.js'] },
      { id: 'C2', dependsOn: [], files: ['src/*.js'] },
    ]),
    [{ tickets: ['C1', 'C2'], files: ['src/a.js ↔ src/*.js'] }],
  )
})

test('ticket route overrides merge onto template spec or create route-only spec idempotently', () => {
  const m = normalizeManifest(
    {
      spec_id: 'routes',
      tickets: [
        {
          id: 'T1',
          title: 'With template',
          kind: 'review',
          agent: 'reviewer',
          route: { provider: 'anthropic', model: 'claude-sonnet', reasoning_effort: 'high' },
        },
        {
          id: 'T2',
          title: 'Route only',
          kind: 'explore',
          route: { model: 'gemini-pro' },
        },
      ],
    },
    checks,
    agents,
  )
  assert.deepEqual(m.tickets[0].route, { provider: 'anthropic', model: 'claude-sonnet', reasoningEffort: 'high' })
  assert.deepEqual(m.tickets[0].agentSpec, {
    instructions: 'Review strictly read-only.',
    provider: 'anthropic',
    model: 'claude-sonnet',
    reasoningEffort: 'high',
    fallbackModels: [{ provider: 'fb-prov', model: 'fb-model' }],
  })
  assert.deepEqual(m.tickets[1].route, { model: 'gemini-pro' })
  assert.deepEqual(m.tickets[1].agentSpec, { model: 'gemini-pro' })
  assert.equal(Object.hasOwn(m.tickets[1], 'agent'), false)
  // Idempotent re-normalization preserves route + merged agentSpec exactly.
  assert.deepEqual(normalizeManifest(m, checks, agents), m)
  assert.equal(JSON.stringify(normalizeManifest(m, checks, agents)), JSON.stringify(m))

  assert.throws(
    () => normalizeManifest({ spec_id: 'routes', tickets: [{ id: 'Bad', title: 'Bad', route: { provider: 'p' } }] }),
    /must set a model/,
  )
})

test('manifest models fan-out expands siblings and rewrites downstream depends_on and contextInputs deterministically', () => {
  const raw = {
    spec_id: 'fanout',
    tickets: [
      { id: 'impl', title: 'Build feature' },
      {
        id: 'rev',
        title: 'Multi-model review',
        kind: 'review',
        agent: 'reviewer',
        depends_on: ['impl'],
        files: ['src/**'],
        models: [
          { provider: 'anthropic', model: 'claude-opus', reasoningEffort: 'high' },
          { id: 'rev-gpt', label: 'GPT-5 Audit', agent: 'auditor', provider: 'openai', model: 'gpt-5' },
        ],
      },
      {
        id: 'synth',
        title: 'Synthesize findings',
        kind: 'readonly',
        depends_on: ['rev'],
        consumes: [READ_ONLY_REPORT_ARTIFACT],
        context_inputs: {
          max_chars: 8000,
          inputs: [
            { ticketId: 'rev', kind: 'report' },
            { ticketId: 'rev', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
          ],
        },
      },
    ],
  }
  const m = normalizeManifest(raw, checks, agents)
  assert.deepEqual(
    m.tickets.map((t) => t.id),
    ['impl', 'rev-1', 'rev-gpt', 'synth'],
  )
  assert.equal(m.tickets[1].fanoutFrom, 'rev')
  assert.equal(m.tickets[1].instanceLabel, 'anthropic/claude-opus · high')
  assert.equal(m.tickets[1].agent, 'reviewer')
  assert.equal(m.tickets[1].agentSpec.instructions, 'Review strictly read-only.')
  assert.equal(m.tickets[1].agentSpec.model, 'claude-opus')
  assert.deepEqual(m.tickets[1].dependsOn, ['impl'])

  assert.equal(m.tickets[2].fanoutFrom, 'rev')
  assert.equal(m.tickets[2].instanceLabel, 'GPT-5 Audit')
  assert.equal(m.tickets[2].agent, 'auditor')
  assert.equal(m.tickets[2].agentSpec.instructions, 'Audit security boundaries.')
  assert.equal(m.tickets[2].agentSpec.model, 'gpt-5')

  assert.deepEqual(m.tickets[3].dependsOn, ['rev-1', 'rev-gpt'])
  assert.deepEqual(m.tickets[3].contextInputs, {
    maxChars: 8000,
    inputs: [
      { ticketId: 'rev-1', kind: 'report' },
      { ticketId: 'rev-gpt', kind: 'report' },
      { ticketId: 'rev-1', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
      { ticketId: 'rev-gpt', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
    ],
  })
  // Deterministic replay / idempotent re-normalization.
  assert.deepEqual(normalizeManifest(m, checks, agents), m)
  assert.equal(JSON.stringify(normalizeManifest(m, checks, agents)), JSON.stringify(m))

  // Validation errors.
  assert.throws(
    () => normalizeManifest({ spec_id: 'bad', tickets: [{ id: 'A', title: 'A', models: [] }] }),
    /non-empty array/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'bad',
        tickets: [{ id: 'A', title: 'A', route: { model: 'm1' }, models: [{ model: 'm2' }] }],
      }),
    /cannot specify both route and models/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'bad',
        tickets: [
          { id: 'A', title: 'A', models: [{ id: 'dup', model: 'm1' }, { id: 'DUP', model: 'm2' }] },
        ],
      }),
    /duplicate ticket ID/,
  )
  // Also works in normalizeAppend.
  const appended = normalizeAppend(
    [{ id: 'extra', title: 'Extra review', kind: 'review', models: [{ model: 'm1' }, { model: 'm2' }] }],
    checks,
    agents,
  )
  assert.deepEqual(
    appended.map((t) => [t.id, t.fanoutFrom]),
    [
      ['extra-1', 'extra'],
      ['extra-2', 'extra'],
    ],
  )
})

test('RunStore.approve supports atomic cloneOf sibling expansion and downstream rewiring', (t) => {
  const file = tempDb(t)
  let db = new RunStore(file)
  const manifest = normalizeManifest(
    {
      spec_id: 'clone-approve',
      tickets: [
        { id: 'prep', title: 'Prepare' },
        { id: 'rev', title: 'Review', kind: 'review', agent: 'reviewer', depends_on: ['prep'] },
        {
          id: 'synth',
          title: 'Synthesize',
          kind: 'readonly',
          depends_on: ['rev'],
          consumes: [READ_ONLY_REPORT_ARTIFACT],
          context_inputs: { inputs: [{ ticketId: 'rev', kind: 'report' }] },
        },
      ],
    },
    checks,
    agents,
  )
  try {
    initRun(db, manifest, { mode: 'staged', runId: 'clone-run' })
    const beforeManifest = JSON.stringify(db.meta().manifest)

    // Validation errors reject malformed clones before changing state.
    assert.throws(
      () =>
        db.approve([
          ...manifest.tickets,
          { id: 'rev', cloneOf: 'rev', agent: 'reviewer', agentSpec: { model: 'm2' } },
        ]),
      /duplicate ticket ID/,
    )
    assert.throws(
      () =>
        db.approve([
          ...manifest.tickets,
          { id: 'rev-2', cloneOf: 'missing', agent: 'reviewer', agentSpec: { model: 'm2' } },
        ]),
      /cloneOf must reference an existing staged ticket ID/,
    )
    assert.equal(db.meta().mode, 'staged')

    const ok = db.approve([
      { id: 'prep' },
      {
        id: 'rev',
        agent: 'reviewer',
        agentSpec: { instructions: 'Review strictly read-only.', provider: 'anthropic', model: 'claude' },
      },
      {
        id: 'rev-2',
        cloneOf: 'rev',
        agent: 'reviewer',
        agentSpec: { instructions: 'Review strictly read-only.', provider: 'openai', model: 'gpt-5' },
        instanceLabel: 'GPT-5',
      },
      { id: 'synth' },
    ])
    assert.equal(ok, true)
    assert.equal(db.meta().mode, 'active')
    // Manifest remains untouched for idempotent dag_run replay.
    assert.equal(JSON.stringify(db.meta().manifest), beforeManifest)

    const rows = db.tickets()
    assert.deepEqual(
      rows.map((r) => r.id),
      ['prep', 'rev', 'rev-2', 'synth'],
    )
    assert.equal(rows[1].fanoutFrom, 'rev')
    assert.equal(rows[1].instanceLabel, 'anthropic/claude')
    assert.equal(rows[2].fanoutFrom, 'rev')
    assert.equal(rows[2].instanceLabel, 'GPT-5')
    assert.equal(rows[2].kind, 'review')
    assert.deepEqual(rows[2].dependsOn, ['prep'])
    assert.deepEqual(rows[3].dependsOn, ['rev', 'rev-2'])
    assert.deepEqual(rows[3].contextInputs.inputs, [
      { ticketId: 'rev', kind: 'report' },
      { ticketId: 'rev-2', kind: 'report' },
    ])

    const approvedEvent = db.events().find((e) => e.type === 'run_approved')
    assert.deepEqual(approvedEvent.details.expansions, [
      { id: 'rev-2', cloneOf: 'rev', fanoutFrom: 'rev', instanceLabel: 'GPT-5' },
    ])

    // Reopen ledger and verify downstream dependency enforcement requires BOTH rev and rev-2.
    db.close()
    db = new RunStore(file)
    const prep = db.claim('prep', { baseSha: 'base-sha', childId: 'c-prep', path: '/w/prep', branch: 'b/prep' })
    assert.equal(db.move('prep', prep.lease, 'RUNNING', 'SUBMITTED', { sourceSha: 's-prep' }), true)
    assert.equal(db.intent('prep', prep.lease, { oldTip: 'base-sha', sourceSha: 's-prep', candidateSha: 'tip-1' }), true)
    assert.equal(db.finish('prep', prep.lease, 'tip-1'), true)

    const r1 = db.claim('rev', { baseSha: 'tip-1', childId: 'c-r1', path: '/probe/r1', branch: null })
    const r2 = db.claim('rev-2', { baseSha: 'tip-1', childId: 'c-r2', path: '/probe/r2', branch: null })
    assert.ok(r1 && r2)
    assert.equal(r1.branch, null)
    assert.equal(r2.branch, null)

    assert.equal(
      db.completeReadOnly('rev', r1.lease, {
        attempt: r1.attempt,
        childId: r1.childId,
        reviewedSha: 'tip-1',
        message: 'Claude review done',
        detail: 'Claude finding #1',
      }),
      true,
    )
    // synth still blocked until rev-2 also completes!
    assert.equal(
      db.claim('synth', { baseSha: 'tip-1', childId: 'c-s', path: '/probe/synth', branch: null }),
      null,
    )
    assert.equal(
      db.completeReadOnly('rev-2', r2.lease, {
        attempt: r2.attempt,
        childId: r2.childId,
        reviewedSha: 'tip-1',
        message: 'GPT review done',
        detail: 'GPT finding #1',
      }),
      true,
    )
    const synth = db.claim('synth', { baseSha: 'tip-1', childId: 'c-s', path: '/probe/synth', branch: null })
    assert.ok(synth, 'synth unlocks once both original and cloned sibling complete')
  } finally {
    db.close()
  }
})

test('read-only claim and completeReadOnly persist report.md up to 64 KiB, keep tipSha intact, and feed handoffs', (t) => {
  const file = tempDb(t)
  const db = new RunStore(file)
  const manifest = normalizeManifest(
    {
      spec_id: 'ro-complete',
      tickets: [
        { id: 'code', title: 'Code ticket' },
        {
          id: 'audit',
          title: 'Security audit',
          kind: 'audit',
          models: [
            { id: 'audit-a', provider: 'anthropic', model: 'claude-opus', label: 'Claude Opus' },
            { id: 'audit-b', provider: 'openai', model: 'gpt-5', label: 'GPT-5' },
          ],
        },
        {
          id: 'synth',
          title: 'Synthesis',
          kind: 'readonly',
          depends_on: ['audit'],
          consumes: [READ_ONLY_REPORT_ARTIFACT],
          context_inputs: {
            maxChars: 120,
            inputs: [
              { ticketId: 'audit', kind: 'report' },
              { ticketId: 'audit', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
            ],
          },
        },
      ],
    },
    checks,
    agents,
  )
  try {
    initRun(db, manifest, { runId: 'ro-complete' })

    // Code ticket still rejects branch: null.
    assert.throws(
      () => db.claim('code', { baseSha: 'base-sha', childId: 'c-code', path: '/w/code', branch: null }),
      /branch must be non-empty text/,
    )

    // Complete code ticket to advance tipSha to tip-code.
    const codeRow = db.claim('code', { baseSha: 'base-sha', childId: 'c-code', path: '/w/code', branch: 'b/code' })
    assert.throws(
      () =>
        db.completeReadOnly('code', codeRow.lease, {
          attempt: codeRow.attempt,
          childId: codeRow.childId,
          reviewedSha: 'base-sha',
          message: 'cannot complete code as readonly',
        }),
      /not a read-only ticket/,
    )
    assert.equal(db.move('code', codeRow.lease, 'RUNNING', 'SUBMITTED', { sourceSha: 'src-code' }), true)
    assert.equal(db.intent('code', codeRow.lease, { oldTip: 'base-sha', sourceSha: 'src-code', candidateSha: 'tip-code' }), true)
    assert.equal(db.finish('code', codeRow.lease, 'tip-code'), true)
    assert.equal(db.meta().tipSha, 'tip-code')

    // Read-only sibling A fails once, retries on a fresh probe path with branch: null.
    const a1 = db.claim('audit-a', { baseSha: 'tip-code', childId: 'c-a1', path: '/probe/a1', branch: null })
    assert.ok(a1)
    assert.equal(db.move('audit-a', a1.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'transient' }), true)
    assert.equal(db.retry('audit-a'), true)
    const a2 = db.claim('audit-a', { baseSha: 'tip-code', childId: 'c-a2', path: '/probe/a2', branch: null })
    assert.ok(a2)
    assert.equal(a2.attempt, 2)
    assert.equal(a2.path, '/probe/a2')

    // Multi-byte UTF-8 report exceeding 64 KiB truncates cleanly on a UTF-8 boundary.
    const bigChinese = '安全审查发现：'.repeat(4000) // > 64 KiB in UTF-8
    assert.ok(Buffer.byteLength(bigChinese, 'utf8') > READ_ONLY_REPORT_LIMIT)
    assert.equal(
      db.completeReadOnly('audit-a', 'stale-lease', {
        attempt: a2.attempt,
        childId: a2.childId,
        reviewedSha: 'tip-code',
        message: 'stale',
        detail: bigChinese,
      }),
      false,
    )
    assert.equal(
      db.completeReadOnly('audit-a', a2.lease, {
        attempt: a2.attempt,
        childId: a2.childId,
        reviewedSha: 'tip-code',
        message: 'Audit A complete',
        detail: bigChinese,
      }),
      true,
    )
    assert.equal(db.meta().tipSha, 'tip-code', 'tipSha is untouched by completeReadOnly')

    // Verify stored report.md artifact is valid UTF-8 and <= 64 KiB.
    const artsAfterA = db.integratedArtifacts()
    assert.equal(artsAfterA.length, 1)
    assert.equal(artsAfterA[0].name, READ_ONLY_REPORT_ARTIFACT)
    assert.ok(artsAfterA[0].size <= READ_ONLY_REPORT_LIMIT)
    const storedA = db.artifact(artsAfterA[0].artifactId)
    const decodedA = new TextDecoder('utf-8', { fatal: true }).decode(storedA.bytes)
    assert.ok(decodedA.startsWith('安全审查发现：'))
    assert.equal(createHash('sha256').update(storedA.bytes).digest('hex'), storedA.sha256)

    // Complete sibling B with explicit summary JSON report.
    const b1 = db.claim('audit-b', { baseSha: 'tip-code', childId: 'c-b1', path: '/probe/b1', branch: null })
    assert.equal(
      db.completeReadOnly('audit-b', b1.lease, {
        attempt: b1.attempt,
        childId: b1.childId,
        reviewedSha: 'tip-code',
        message: 'Audit B complete',
        detail: JSON.stringify({ summary: 'Found race condition in lock.mjs', risks: ['stale lease'] }),
      }),
      true,
    )

    // Handoff context and explicit context surface model labels, fanoutFrom, instanceLabel, and reportArtifact!
    const allRows = db.tickets()
    const synthRow = allRows.find((r) => r.id === 'synth')
    const reports = db.workerReports()
    const artifacts = db.integratedArtifacts()
    const modelRoutes = new Map([
      ['audit-a', { effectiveRoute: { provider: 'anthropic', model: 'claude-opus-4', reasoningEffort: 'high' } }],
    ])

    const handoff = handoffContext('ro-complete', synthRow, allRows, reports, { modelRoutes, artifacts })
    const parsed = JSON.parse(handoff.split('JSON data follows:\n')[1])
    assert.equal(parsed.reports.length, 2)
    assert.equal(parsed.reports[0].ticketId, 'audit-a')
    assert.equal(parsed.reports[0].model, 'anthropic/claude-opus-4 · high')
    assert.equal(parsed.reports[0].fanoutFrom, 'audit')
    assert.equal(parsed.reports[0].instanceLabel, 'Claude Opus')
    assert.equal(parsed.reports[0].readOnly, true)
    assert.equal(parsed.reports[0].reportArtifact.name, READ_ONLY_REPORT_ARTIFACT)
    assert.equal(parsed.reports[0].reportArtifact.artifactId, artsAfterA[0].artifactId)
    assert.equal(parsed.reports[1].ticketId, 'audit-b')
    assert.equal(parsed.reports[1].model, 'openai/gpt-5')
    assert.equal(parsed.reports[1].instanceLabel, 'GPT-5')
    assert.ok(parsed.reports[1].reportArtifact.artifactId)

    const explicit = selectExplicitContext('ro-complete', synthRow, allRows, reports, artifacts, { modelRoutes })
    const [e0, e1, e2, e3] = explicit.audit.entries
    assert.equal(e0.model, 'anthropic/claude-opus-4 · high')
    assert.equal(e0.fanoutFrom, 'audit')
    assert.equal(e0.instanceLabel, 'Claude Opus')
    assert.equal(e0.reportArtifact.artifactId, artsAfterA[0].artifactId)
    assert.equal(e1.model, 'openai/gpt-5')
    assert.equal(e1.reportArtifact.name, READ_ONLY_REPORT_ARTIFACT)
    assert.equal(e2.status, 'reference')
    assert.equal(e2.model, 'anthropic/claude-opus-4 · high')
    assert.equal(e3.status, 'reference')
    assert.equal(e3.model, 'openai/gpt-5')

    // Completing final read-only synth ticket triggers run_completed at tip-code.
    const s1 = db.claim('synth', { baseSha: 'tip-code', childId: 'c-s1', path: '/probe/s1', branch: null })
    assert.equal(
      db.completeReadOnly('synth', s1.lease, {
        attempt: s1.attempt,
        childId: s1.childId,
        reviewedSha: 'tip-code',
        message: 'Synthesis complete',
        detail: 'Deduplicated findings across Claude Opus and GPT-5.',
      }),
      true,
    )
    assert.equal(db.allResolved(), true)
    assert.equal(db.meta().tipSha, 'tip-code')
    const notice = db.pendingNotifications().find((e) => e.type === 'run_completed')
    assert.ok(notice)
    assert.equal(notice.details.landedSha, 'tip-code')
  } finally {
    db.close()
  }
})

test('omitted-kind reviewer, auditor, and explorer tickets (single and models fan-out) auto-infer read-only kind, implicit report.md, and exclude fileOverlaps', () => {
  const fullAgents = {
    ...agents,
    explorer: { instructions: 'Explore read-only.' },
    implementer: { instructions: 'Write code.' },
    verifier: { instructions: 'Verify behavior.' },
  }
  const m = normalizeManifest(
    {
      spec_id: 'auto-ro',
      tickets: [
        { id: 'impl', title: 'Implement feature', agent: 'implementer', files: ['src/a.mjs'] },
        { id: 'rev', title: 'Auto review', agent: 'reviewer', depends_on: ['impl'] },
        { id: 'exp', title: 'Auto explore', agent: 'explorer', kind: '   ' },
        {
          id: 'fan',
          title: 'Fanout audit/review',
          agent: 'reviewer',
          depends_on: ['impl'],
          models: [
            { provider: 'anthropic', model: 'claude' },
            { id: 'fan-aud', agent: 'auditor', provider: 'openai', model: 'gpt-5' },
          ],
        },
        {
          id: 'synth',
          title: 'Synthesize auto reports',
          agent: 'explorer',
          depends_on: ['rev', 'fan'],
          consumes: [READ_ONLY_REPORT_ARTIFACT],
          context_inputs: {
            inputs: [
              { ticketId: 'rev', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
              { ticketId: 'fan', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT },
            ],
          },
        },
        { id: 'explicit-ro', title: 'Explicit review', kind: 'review', agent: 'reviewer' },
        { id: 'rev-files', title: 'Reviewer with files opt-out', agent: 'reviewer', files: ['src/a.mjs'] },
        { id: 'aud-prod', title: 'Auditor with produces opt-out', agent: 'auditor', produces: ['findings.json'] },
        { id: 'exp-ver', title: 'Explorer with verify opt-out', agent: 'explorer', verify: ['unit'] },
        { id: 'ver', title: 'Regular verifier', agent: 'verifier', depends_on: ['impl'] },
      ],
    },
    checks,
    fullAgents,
  )

  const byId = new Map(m.tickets.map((t) => [t.id, t]))
  assert.equal(byId.get('impl').kind, undefined)
  assert.equal(Boolean(byId.get('impl').kindInferred), false)

  assert.equal(byId.get('rev').kind, 'review')
  assert.equal(byId.get('rev').kindInferred, true)
  assert.equal(isReadOnlyTicket(byId.get('rev')), true)

  assert.equal(byId.get('exp').kind, 'explore')
  assert.equal(byId.get('exp').kindInferred, true)

  assert.equal(byId.get('fan-1').kind, 'review')
  assert.equal(byId.get('fan-1').kindInferred, true)
  assert.equal(byId.get('fan-aud').kind, 'audit')
  assert.equal(byId.get('fan-aud').kindInferred, true)

  assert.equal(byId.get('synth').kind, 'explore')
  assert.equal(byId.get('synth').kindInferred, true)

  assert.equal(byId.get('explicit-ro').kind, 'review')
  assert.equal(Boolean(byId.get('explicit-ro').kindInferred), false)

  for (const id of ['rev-files', 'aud-prod', 'exp-ver', 'ver']) {
    assert.equal(byId.get(id).kind, undefined, id)
    assert.equal(Boolean(byId.get(id).kindInferred), false, id)
    assert.equal(isReadOnlyTicket(byId.get(id)), false, id)
  }

  assert.equal(JSON.stringify(normalizeManifest(m, checks, fullAgents)), JSON.stringify(m))
  assert.deepEqual(fileOverlaps(m.tickets), [{ tickets: ['impl', 'rev-files'], files: ['src/a.mjs'] }])

  const app = normalizeAppend([{ id: 'app-aud', title: 'Appended audit', agent: 'auditor' }], checks, fullAgents)
  assert.equal(app[0].kind, 'audit')
  assert.equal(app[0].kindInferred, true)

  // reconcileInferredKind strips any synthetic report.md when exiting inferred read-only mode
  const stripped = reconcileInferredKind(
    { id: 'rev', kind: 'review', kindInferred: true, agent: 'reviewer', produces: [READ_ONLY_REPORT_ARTIFACT] },
    { id: 'rev', kind: 'review', kindInferred: true, agent: 'implementer', produces: [READ_ONLY_REPORT_ARTIFACT] },
  )
  assert.equal(stripped.kind, undefined)
  assert.equal(stripped.kindInferred, undefined)
  assert.equal(stripped.produces, undefined)
})

test('RunStore.approve, Coordinator.approve, Coordinator._snapshot, RunCatalog.read, and readLedger sync kindInferred across owner changes and clones and enforce checkGraph', async (t) => {
  const fullAgents = {
    ...agents,
    explorer: { instructions: 'Explore read-only.' },
    implementer: { instructions: 'Write code.' },
  }

  // 1. RunStore.approve enforces checkGraph even without cloneOf when reassigning inferred reviewer -> implementer breaks downstream report.md consumer
  const brokenFile = tempDb(t)
  const brokenDb = new RunStore(brokenFile)
  try {
    const m = normalizeManifest(
      {
        spec_id: 'approve-graph-check',
        tickets: [
          { id: 'rev', title: 'Auto review', agent: 'reviewer' },
          { id: 'consumer', title: 'Consume report', depends_on: ['rev'], consumes: [READ_ONLY_REPORT_ARTIFACT] },
        ],
      },
      checks,
      fullAgents,
    )
    initRun(brokenDb, m, { mode: 'staged', runId: 'graph-check' })
    assert.throws(
      () =>
        brokenDb.approve([
          { id: 'rev', agent: 'implementer', agentSpec: { instructions: 'Write code.' } },
          { id: 'consumer' },
        ]),
      /no declared dependency or external input produces report\.md/,
    )
    assert.equal(brokenDb.meta().mode, 'staged')
  } finally {
    brokenDb.close()
  }

  // 2. End-to-end Coordinator.approve + _snapshot + RunCatalog.read + readLedger with reassignment and cloneOf
  const exec = promisify(execFile)
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
  const root = await mkdtemp(join(tmpdir(), 'dag-approve-infer-'))
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')

  const catalog = new RunCatalog()
  let ledgerFile
  const co = new Coordinator({
    autoCleanup: false,
    agents: fullAgents,
    notify: async () => true,
    rememberRun: (f, meta, at) => {
      ledgerFile = f
      catalog.remember(f, meta, at)
    },
    // Block admission after approve by pausing via capacity/never-resolving launch; we inspect snapshot immediately!
    launch: async () => ({ dispose: async () => {}, result: new Promise(() => {}) }),
  })
  const q = { cwd, parentId: 'captain', runId: 'approve-infer-e2e' }
  try {
    // Manifest check triggers staged mode without running any worker yet
    const staged = await co.start({
      ...q,
      manifest: {
        spec_id: 'approve-infer-e2e',
        checks: { noop: [[process.execPath, '-e', '0']] },
        tickets: [
          { id: 'was-ro', title: 'Inferred reviewer -> implementer', agent: 'reviewer' },
          { id: 'was-code', title: 'Implementer -> reviewer + auditor/explorer/code clones', agent: 'implementer' },
          { id: 'explicit-ro', title: 'Explicit review -> implementer keeps kind', kind: 'review', agent: 'reviewer' },
          { id: 'code-files', title: 'Code with files -> reviewer stays code', agent: 'implementer', files: ['src/x.js'] },
        ],
      },
    })
    assert.equal(staged.mode, 'staged')
    const expectedBefore = [
      ['was-ro', 'review', true, true],
      ['was-code', null, false, false],
      ['explicit-ro', 'review', false, true],
      ['code-files', null, false, false],
    ]
    assert.deepEqual(
      staged.tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedBefore,
    )
    const entry = catalog.entries()[0]
    assert.deepEqual(
      readLedger(ledgerFile, entry, true, 16, fullAgents).tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedBefore,
    )
    assert.deepEqual(
      catalog.read(co, entry.key).selected.tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedBefore,
    )

    const approved = await co.approve(
      ledgerFile,
      [
        { id: 'was-ro', agent: 'implementer' },
        { id: 'was-code', agent: 'reviewer', provider: 'default-prov', model: 'default-rev' },
        { id: 'was-code-aud', cloneOf: 'was-code', agent: 'auditor' },
        { id: 'was-code-exp', cloneOf: 'was-code', agent: 'explorer' },
        { id: 'was-code-impl', cloneOf: 'was-code', agent: 'implementer' },
        { id: 'explicit-ro', agent: 'implementer' },
        { id: 'code-files', agent: 'reviewer', provider: 'default-prov', model: 'default-rev' },
      ],
      { revision: staged.revision },
    )
    const expectedAfter = [
      ['was-ro', null, false, false],
      ['was-code', 'review', true, true],
      ['was-code-aud', 'audit', true, true],
      ['was-code-exp', 'explore', true, true],
      ['was-code-impl', null, false, false],
      ['explicit-ro', 'review', false, true],
      ['code-files', null, false, false],
    ]
    assert.deepEqual(
      approved.tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedAfter,
    )
    assert.deepEqual(
      catalog.read(co, entry.key).selected.tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedAfter,
    )
    assert.deepEqual(
      readLedger(ledgerFile, entry, true, 16, fullAgents).tickets.map((x) => [x.id, x.kind, x.kindInferred, x.readOnly]),
      expectedAfter,
    )
    await co.cancel(q)
  } finally {
    await co.close()
  }
})
