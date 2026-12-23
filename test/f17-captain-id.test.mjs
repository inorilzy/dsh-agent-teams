import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Coordinator } from '../src/coordinator.mjs'
import { readLedger } from '../src/dashboard.mjs'
import { readMailbox } from '../src/mailbox.mjs'
import { RunStore, normalizeAppend, normalizeManifest } from '../src/store.mjs'

function tempDir(t, prefix = 'dag-f17-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function initGitRepo(cwd) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    }).trim()
  git('init', '-q', '-b', 'main')
  git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'seed')
  return git
}

function legacyManifest(tickets, specId = 'legacy') {
  return {
    specId,
    baseRef: 'refs/heads/main',
    tickets: tickets.map((t) => ({
      id: t.id,
      title: t.title ?? t.id,
      prompt: t.prompt ?? t.title ?? t.id,
      dependsOn: t.dependsOn ?? [],
      verify: t.verify ?? [],
      acceptance: t.acceptance ?? [],
    })),
  }
}

function assigned(id, childId = 'child-' + id) {
  return { baseSha: 'base', childId, path: '/work/' + id, branch: 'ticket/' + id }
}

const RESERVED_RE = /reserved for the mailbox captain recipient/i

test('normalizeManifest rejects captain (case-insensitive) for ticket IDs and models fan-out, without restricting other IDs', () => {
  for (const id of ['captain', 'Captain', 'CAPTAIN', 'cApTaIn']) {
    assert.throws(
      () => normalizeManifest({ spec_id: 's', tickets: [{ id, title: 'T' }] }),
      (err) => err instanceof TypeError && RESERVED_RE.test(err.message) && err.message.includes(id),
    )
    assert.throws(
      () =>
        normalizeManifest({
          spec_id: 's',
          tickets: [{ id, title: 'Fanout parent', models: [{ model: 'm1' }, { model: 'm2' }] }],
        }),
      (err) => err instanceof TypeError && RESERVED_RE.test(err.message) && err.message.includes(id),
    )
    assert.throws(
      () =>
        normalizeManifest({
          spec_id: 's',
          tickets: [{ id: 'review', title: 'Review', models: [{ id: 'ok-1', model: 'm1' }, { id, model: 'm2' }] }],
        }),
      (err) => err instanceof TypeError && RESERVED_RE.test(err.message) && err.message.includes(id),
    )
  }

  // Other ID types, role/preset names, and suffixed/prefixed ticket IDs remain allowed.
  const ok = normalizeManifest(
    {
      spec_id: 'captain',
      checks: { captain: [['node', '--version']] },
      tickets: [
        { id: 'captain-1', title: 'Prefixed', agent: 'captain', verify: ['captain'] },
        { id: 'my-captain', title: 'Suffixed' },
        { id: 'review', title: 'Fanout', models: [{ id: 'captain-a', model: 'm1' }, { id: 'captain_b', model: 'm2' }] },
      ],
    },
    {},
    { captain: { instructions: 'Role named captain' } },
  )
  assert.equal(ok.specId, 'captain')
  assert.deepEqual(
    ok.tickets.map((t) => t.id),
    ['captain-1', 'my-captain', 'captain-a', 'captain_b'],
  )
  assert.equal(ok.tickets[0].agent, 'captain')
})

test('normalizeAppend and RunStore.append reject captain (case-insensitive) with zero partial writes', (t) => {
  for (const id of ['captain', 'Captain', 'CAPTAIN']) {
    assert.throws(() => normalizeAppend([{ id, title: 'Appended' }]), RESERVED_RE)
    assert.throws(
      () => normalizeAppend([{ id: 'valid', title: 'V' }, { id, title: 'C' }]),
      RESERVED_RE,
    )
    assert.throws(
      () => normalizeAppend([{ id: 'rev', title: 'R', models: [{ id, model: 'm1' }] }]),
      RESERVED_RE,
    )
  }

  const dir = tempDir(t)
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => db.close())
  const spec = normalizeManifest({ spec_id: 'append-check', tickets: [{ id: 'A', title: 'A' }] })
  db.init({
    runId: 'append-check',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/append-check',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: spec,
    mode: 'active',
  })
  const beforeTickets = db.tickets()
  const beforeEvents = db.events().length
  const beforeAppended = db.appended().length

  // Even a direct store.append call bypassing normalizeAppend must fail atomically.
  for (const badId of ['captain', 'Captain', 'CAPTAIN']) {
    assert.throws(
      () =>
        db.append(
          [
            { id: 'valid-new', title: 'Valid', prompt: 'Valid', dependsOn: [], verify: [], acceptance: [] },
            { id: badId, title: 'Bad', prompt: 'Bad', dependsOn: [], verify: [], acceptance: [] },
          ],
          { policyHash: 'p2' },
        ),
      RESERVED_RE,
    )
  }
  assert.deepEqual(db.tickets().map((r) => r.id), beforeTickets.map((r) => r.id))
  assert.equal(db.events().length, beforeEvents)
  assert.equal(db.appended().length, beforeAppended)
})

test('RunStore.approve rejects conflicting clone IDs (case-insensitive) without leaving partial writes', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => db.close())
  const spec = normalizeManifest({ spec_id: 'clone-check', tickets: [{ id: 'A', title: 'A' }, { id: 'B', title: 'B', depends_on: ['A'] }] })
  db.init({
    runId: 'clone-check',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/clone-check',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: spec,
    mode: 'staged',
  })

  for (const badId of ['captain', 'Captain', 'CAPTAIN']) {
    assert.throws(
      () => db.approve([{ id: 'A' }, { id: 'B' }, { id: 'A-m2', cloneOf: 'A' }, { id: badId, cloneOf: 'A' }]),
      (err) => err instanceof TypeError && RESERVED_RE.test(err.message) && err.message.includes(badId),
    )
    assert.equal(db.meta().mode, 'staged')
    assert.deepEqual(db.tickets().map((r) => r.id), ['A', 'B'])
    assert.deepEqual(db.get('B').dependsOn, ['A'])
    assert.equal(db.events().some((e) => e.type === 'run_approved'), false)
  }

  // Non-conflicting clone still approves normally.
  assert.equal(db.approve([{ id: 'A' }, { id: 'B' }, { id: 'A-m2', cloneOf: 'A' }]), true)
  assert.equal(db.meta().mode, 'active')
  assert.deepEqual(db.tickets().map((r) => r.id), ['A', 'A-m2', 'B'])
  assert.deepEqual(db.get('B').dependsOn, ['A', 'A-m2'])
})

test('Coordinator rejects captain in start, add, and approve without persisting partial state, while runId=captain works', async (t) => {
  const cwd = tempDir(t)
  initGitRepo(cwd)
  const co = new Coordinator({
    autoCleanup: false,
    requireApproval: true,
    launch: async () => assert.fail('must not launch while staged or rejected'),
  })
  t.after(() => co.close())

  // Initial plan rejection happens before creating any run directory or ledger.
  await assert.rejects(
    co.start({ cwd, parentId: 'parent-1', runId: 'bad-start', manifest: { spec_id: 's', tickets: [{ id: 'Captain', title: 'C' }] } }),
    RESERVED_RE,
  )
  assert.equal(existsSync(join(cwd, '.git', 'dsh-agent-teams', 'runs', 'bad-start')), false)

  // runId and spec_id named 'captain' remain allowed.
  const q = { cwd, parentId: 'parent-1', runId: 'captain' }
  const started = await co.start({
    ...q,
    manifest: {
      spec_id: 'captain',
      final_verification: { mode: 'skip', reason: 'test' },
      tickets: [{ id: 'A', title: 'A' }],
    },
  })
  assert.equal(started.runId, 'captain')
  assert.equal(started.mode, 'staged')

  // Appending 'captain' is rejected cleanly with no partial writes.
  await assert.rejects(
    co.add({ ...q, tickets: [{ id: 'good', title: 'Good' }, { id: 'captain', title: 'Bad' }] }),
    RESERVED_RE,
  )
  assert.deepEqual((await co.status(q)).tickets.map((r) => r.id), ['A'])

  // Approval clone named 'CAPTAIN' is rejected cleanly and leaves the run staged.
  const file = [...co.runs.keys()][0]
  const rev = (await co.status(q)).revision
  await assert.rejects(
    co.approve(file, [{ id: 'A' }, { id: 'CAPTAIN', cloneOf: 'A' }], { revision: rev }),
    RESERVED_RE,
  )
  const after = await co.status(q)
  assert.equal(after.mode, 'staged')
  assert.deepEqual(after.tickets.map((r) => r.id), ['A'])
})

test('normal mailbox captain addressing and worker replies continue to work', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => db.close())
  const spec = normalizeManifest({ spec_id: 'mail-ok', tickets: [{ id: 'A', title: 'A' }] })
  db.init({
    runId: 'mail-ok',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/mail-ok',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: spec,
  })
  db.claim('A', assigned('A'))
  const captain = db.mailbox.actor({ parentId: 'parent-session' })
  const workerA = db.mailbox.actor({ parentId: 'parent-session', childId: 'child-A' })

  const q1 = db.mailbox.ask(workerA, { to: 'captain', requestKey: 'k1', question: 'Keep field?' })
  assert.deepEqual(q1.recipient, { kind: 'captain' })
  const r1 = db.mailbox.reply(captain, { id: q1.id, answer: 'Yes.' })
  assert.equal(r1.status, 'answered')
  assert.equal(db.mailbox.list(workerA, { id: q1.id }).threads[0].answer, 'Yes.')

  const q2 = db.mailbox.ask(captain, { to: 'A', requestKey: 'k2', question: 'Status?' })
  assert.deepEqual(q2.recipient, { kind: 'ticket', ticketId: 'A', attempt: 1 })
  const r2 = db.mailbox.reply(workerA, { id: q2.id, answer: 'Almost done.' })
  assert.equal(r2.status, 'answered')
  assert.equal(db.mailbox.list(captain, { id: q2.id }).threads[0].answer, 'Almost done.')
})

test('legacy ledgers with existing captain tickets remain readable and untouched; captain mailbox still addresses the captain', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'legacy.sqlite')
  let db = new RunStore(file)
  const legacy = legacyManifest([{ id: 'captain', title: 'Legacy captain ticket' }, { id: 'A', title: 'Worker A' }])
  db.init({
    runId: 'legacy-cap',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/legacy-cap',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: legacy,
    mode: 'staged',
  })

  // Legacy staged run with existing 'captain' ticket can still be approved without rewriting its ID.
  assert.equal(db.approve([{ id: 'captain' }, { id: 'A' }]), true)
  db.claim('captain', assigned('captain'))
  db.claim('A', assigned('A'))

  const captainActor = db.mailbox.actor({ parentId: 'parent-session' })
  const legacyTicketActor = db.mailbox.actor({ parentId: 'parent-session', childId: 'child-captain' })
  const workerA = db.mailbox.actor({ parentId: 'parent-session', childId: 'child-A' })

  // Mailbox to: 'captain' always addresses the captain session, not the legacy ticket.
  const asked = db.mailbox.ask(workerA, { to: 'captain', requestKey: 'from-a', question: 'Question for captain' })
  assert.deepEqual(asked.recipient, { kind: 'captain' })
  assert.throws(() => db.mailbox.reply(legacyTicketActor, { id: asked.id, answer: 'wrong' }), /original recipient/)
  const replied = db.mailbox.reply(captainActor, { id: asked.id, answer: 'From real captain' })
  assert.equal(replied.answer, 'From real captain')

  // Even the legacy ticket named 'captain' can ask the real captain session.
  const selfAsk = db.mailbox.ask(legacyTicketActor, { to: 'captain', requestKey: 'from-legacy', question: 'Ping captain' })
  assert.deepEqual(selfAsk.sender, { kind: 'ticket', ticketId: 'captain', attempt: 1 })
  assert.deepEqual(selfAsk.recipient, { kind: 'captain' })
  db.mailbox.reply(captainActor, { id: selfAsk.id, answer: 'Pong' })

  // A new ticket depending on legacy 'captain' stays allowed, while adding another 'captain' is rejected.
  const followUp = normalizeAppend([{ id: 'follow-up', title: 'Follow-up', depends_on: ['captain'] }])
  db.append(followUp, { policyHash: 'p-follow' })
  assert.throws(() => db.append([{ id: 'CAPTAIN', title: 'Dup', prompt: 'Dup', dependsOn: [], verify: [], acceptance: [] }], { policyHash: 'p' }), RESERVED_RE)

  db.close()

  // Reopening and cold-reading leaves historical IDs and threads intact.
  db = new RunStore(file)
  t.after(() => db.close())
  assert.deepEqual(db.tickets().map((r) => r.id), ['captain', 'A', 'follow-up'])
  const cold = readLedger(file, { runId: 'legacy-cap', parentId: 'parent-session' }, true, 16)
  assert.deepEqual(cold.tickets.map((r) => r.id), ['captain', 'A', 'follow-up'])
  const reader = new DatabaseSync(file, { readOnly: true })
  try {
    const threads = readMailbox(reader)
    assert.equal(threads.length, 2)
    assert.deepEqual(threads[0].recipient, { kind: 'captain' })
    assert.deepEqual(threads[1].sender, { kind: 'ticket', ticketId: 'captain', attempt: 1 })
  } finally {
    reader.close()
  }
})

test('repeating an already-persisted legacy append batch with captain remains idempotent', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'legacy-append.sqlite')
  const db = new RunStore(file)
  t.after(() => db.close())
  db.init({
    runId: 'legacy-append',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/legacy-append',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: legacyManifest([{ id: 'A', title: 'A' }]),
  })
  const legacyBatch = [{ id: 'captain', title: 'Old', prompt: 'Old', dependsOn: [], verify: [], acceptance: [] }]
  // Seed pre-F17 appended row directly via SQL (never mutates existing rows on open/read).
  const raw = new DatabaseSync(file)
  try {
    raw.prepare("INSERT INTO tickets(id, definition, position, status) VALUES (?, ?, ?, 'PENDING')")
      .run('captain', JSON.stringify(legacyBatch[0]), 1)
    raw.prepare('INSERT INTO appended VALUES (?, ?, ?, ?, ?)')
      .run('captain', 1, JSON.stringify(legacyBatch[0]), 'old-policy', 1000)
  } finally {
    raw.close()
  }

  const repeated = db.append(legacyBatch, { policyHash: 'old-policy' })
  assert.deepEqual(repeated, { batch: 1, appendedAt: 1000, tickets: ['captain'], added: false })
})

test('legacy ledger with mixed-case Captain ticket preserves exact-ID mailbox addressing', (t) => {
  const dir = tempDir(t)
  const file = join(dir, 'legacy-case.sqlite')
  const db = new RunStore(file)
  t.after(() => db.close())
  db.init({
    runId: 'legacy-case',
    parentId: 'parent-session',
    repo: { root: dir, commonDir: join(dir, '.git') },
    ref: 'refs/heads/integration/legacy-case',
    baseSha: 'base',
    policyHash: 'policy',
    manifest: legacyManifest([{ id: 'Captain', title: 'Legacy mixed case' }, { id: 'A', title: 'A' }]),
  })
  db.claim('Captain', assigned('Captain'))
  db.claim('A', assigned('A'))

  const workerA = db.mailbox.actor({ parentId: 'parent-session', childId: 'child-A' })
  const mixed = db.mailbox.actor({ parentId: 'parent-session', childId: 'child-Captain' })
  const captain = db.mailbox.actor({ parentId: 'parent-session' })

  const toMixed = db.mailbox.ask(workerA, { to: 'Captain', requestKey: 'mixed', question: 'Legacy ticket?' })
  assert.deepEqual(toMixed.recipient, { kind: 'ticket', ticketId: 'Captain', attempt: 1 })
  assert.equal(db.mailbox.reply(mixed, { id: toMixed.id, answer: 'Yes, legacy' }).answer, 'Yes, legacy')

  const toCaptain = db.mailbox.ask(workerA, { to: 'captain', requestKey: 'real', question: 'Real captain?' })
  assert.deepEqual(toCaptain.recipient, { kind: 'captain' })
  assert.equal(db.mailbox.reply(captain, { id: toCaptain.id, answer: 'Yes, captain' }).answer, 'Yes, captain')
})
