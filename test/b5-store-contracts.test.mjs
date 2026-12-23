import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isEffectiveSupersession } from '../src/run-diagnostics.mjs'
import { manifestReplayKey } from '../src/spec-snapshot.mjs'
import {
  READ_ONLY_REPORT_ARTIFACT,
  RunStore,
  allowsNoChangesCompletion,
  normalizeAppend,
  normalizeManifest,
  readDeliveryConfig,
  readSupersessions,
} from '../src/store.mjs'

const start = 'a'.repeat(40)
const tip1 = 'b'.repeat(40)
const tip2 = 'c'.repeat(40)
const src = 'd'.repeat(40)
const checks = { smoke: [[process.execPath, '--version']] }
const agents = {
  implementer: { instructions: 'Write code.' },
  reviewer: { instructions: 'Review read-only.' },
  verifier: { instructions: 'Verify acceptance.' },
}

function tempDb(t, prefix = 'dsh-b5-store-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return join(dir, 'state.sqlite')
}

function initRun(db, manifest, { mode = 'active', runId = 'b5-run' } = {}) {
  return db.init({
    runId,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/' + runId,
    baseSha: start,
    parentId: 'owner',
    policyHash: 'p',
    manifest,
    mode,
  })
}

function ticket(id, deps = [], extra = {}) {
  return { id, title: id, depends_on: deps, ...extra }
}

test('G01/P01: delivery alias mutual exclusion, explicit auto/manual preservation, no host-default baking, and replay stability', (t) => {
  const baseTickets = [ticket('A')]
  const nonDefaultHost = { onCompleteDelivery: 'pr', prProvider: 'gitlab' }
  const changedHost = { onCompleteDelivery: 'merge-ff', prProvider: 'github' }

  // 1. Conflicting delivery aliases and prProvider/pr_provider throw explicit TypeErrors.
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: 'pr', onCompleteDelivery: 'merge-ff' }),
    /conflicting delivery mode/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: { mode: 'manual' }, on_complete_delivery: 'pr' }),
    /conflicting delivery mode/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, onCompleteDelivery: 'pr', on_complete_delivery: 'merge-ff' }),
    /conflicting delivery mode/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: { mode: 'pr', prProvider: 'github', pr_provider: 'gitlab' } }),
    /conflicting prProvider and pr_provider/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: { prProvider: 'github' }, onCompleteDelivery: { prProvider: 'gitlab' } }),
    /conflicting delivery prProvider/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: null }),
    /delivery must be an object/,
  )
  assert.throws(
    () => normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: { mode: 'pr', prProvider: null } }),
    /delivery\.prProvider/,
  )

  // Matching aliases remain accepted and normalize cleanly.
  const sameAliases = normalizeManifest({
    spec_id: 's',
    tickets: baseTickets,
    delivery: { mode: 'pr', prProvider: 'github', pr_provider: 'github' },
    onCompleteDelivery: 'pr',
    on_complete_delivery: 'pr',
  })
  assert.deepEqual(sameAliases.delivery, { mode: 'pr', prProvider: 'github' })

  // 2. Undeclared delivery (and empty object) never bake host defaults -> replay survives host config changes.
  const undeclared1 = normalizeManifest({ spec_id: 's', tickets: baseTickets }, checks, agents, nonDefaultHost)
  const undeclared2 = normalizeManifest({ spec_id: 's', tickets: baseTickets }, checks, agents, changedHost)
  assert.equal(Object.hasOwn(undeclared1, 'delivery'), false)
  assert.equal(Object.hasOwn(undeclared2, 'delivery'), false)
  assert.equal(manifestReplayKey(undeclared1), manifestReplayKey(undeclared2))

  const emptyObj = normalizeManifest({ spec_id: 's', tickets: baseTickets, delivery: {} }, checks, agents, nonDefaultHost)
  assert.equal(Object.hasOwn(emptyObj, 'delivery'), false)

  // 3. Explicit prProvider:'auto' and explicit mode:'manual' stay intact and resist host defaults.
  const explicitAuto = normalizeManifest(
    { spec_id: 's', tickets: baseTickets, delivery: { mode: 'pr', prProvider: 'auto' } },
    checks,
    agents,
    nonDefaultHost,
  )
  assert.deepEqual(explicitAuto.delivery, { mode: 'pr', prProvider: 'auto' })
  assert.deepEqual(normalizeManifest(explicitAuto, checks, agents, nonDefaultHost), explicitAuto)

  const explicitSnakeAuto = normalizeManifest(
    { spec_id: 's', tickets: baseTickets, delivery: { pr_provider: 'auto' } },
    checks,
    agents,
    nonDefaultHost,
  )
  assert.deepEqual(explicitSnakeAuto.delivery, { prProvider: 'auto' })

  const explicitManual = normalizeManifest(
    { spec_id: 's', tickets: baseTickets, delivery: { mode: 'manual' } },
    checks,
    agents,
    nonDefaultHost,
  )
  assert.deepEqual(explicitManual.delivery, { mode: 'manual' })
  assert.deepEqual(normalizeManifest(explicitManual, checks, agents, nonDefaultHost), explicitManual)

  // 4. readDeliveryConfig precedence: approval override > explicit manifest > defaults > 'manual'/'auto'.
  const file = tempDb(t)
  const db = new RunStore(file)
  t.after(() => db.close())
  initRun(db, explicitAuto, { mode: 'staged', runId: 'd-auto' })
  assert.deepEqual(db.deliveryConfig(nonDefaultHost), { mode: 'pr', prProvider: 'auto' })
  assert.deepEqual(db.deliveryConfig(), { mode: 'pr', prProvider: 'auto' })
  db.approve(explicitAuto.tickets, { deliveryMode: 'merge-ff' })
  assert.deepEqual(db.deliveryConfig(nonDefaultHost), { mode: 'merge-ff', prProvider: 'auto' })

  const file2 = tempDb(t)
  const db2 = new RunStore(file2)
  t.after(() => db2.close())
  initRun(db2, explicitManual, { mode: 'active', runId: 'd-manual' })
  assert.deepEqual(db2.deliveryConfig(nonDefaultHost), { mode: 'manual', prProvider: 'gitlab' })

  const file3 = tempDb(t)
  const db3 = new RunStore(file3)
  t.after(() => db3.close())
  initRun(db3, undeclared1, { mode: 'active', runId: 'd-undeclared' })
  assert.deepEqual(db3.deliveryConfig(nonDefaultHost), { mode: 'pr', prProvider: 'gitlab' })
  assert.deepEqual(db3.deliveryConfig(), { mode: 'manual', prProvider: 'auto' })
  const rawDb = new DatabaseSync(file3)
  t.after(() => rawDb.close())
  assert.deepEqual(readDeliveryConfig(rawDb, undefined, changedHost), { mode: 'merge-ff', prProvider: 'github' })
  assert.deepEqual(readDeliveryConfig(rawDb, { prProvider: 'auto' }, nonDefaultHost), { mode: 'pr', prProvider: 'auto' })
})

test('G03/P05: #append reuses one createdAt and approvedTickets orders by events.rowid with legacy createdAt fallback', (t) => {
  const realNow = Date.now
  t.after(() => { Date.now = realNow })
  Date.now = () => 1_700_000_000_500

  const file = tempDb(t)
  const db = new RunStore(file)
  t.after(() => db.close())
  const manifest = normalizeManifest({ spec_id: 'causal', tickets: [ticket('A')] }, checks, agents)
  initRun(db, manifest, { mode: 'staged', runId: 'causal-run' })

  // Same-millisecond staged append BEFORE approve.
  const pre = db.append(normalizeAppend([ticket('B', ['A'])], checks, agents), { policyHash: 'p1' })
  assert.equal(pre.appendedAt, 1_700_000_000_500)
  assert.equal(db.appended()[0].createdAt, pre.appendedAt)
  const preEvent = db.events().find((e) => e.type === 'tickets_appended' && e.details.batch === 1)
  assert.equal(preEvent.createdAt, pre.appendedAt)

  db.approve(db.plan())

  // Same-millisecond append AFTER approve.
  const post = db.append(normalizeAppend([ticket('C', ['B'])], checks, agents), { policyHash: 'p2' })
  assert.equal(post.appendedAt, 1_700_000_000_500)
  const postEvent = db.events().find((e) => e.type === 'tickets_appended' && e.details.batch === 2)
  assert.equal(postEvent.createdAt, post.appendedAt)

  // Even with identical timestamps, rowid distinguishes pre-approval (B) from post-approval (C).
  assert.deepEqual(db.approvedTickets().map((x) => x.id), ['A', 'B'])
  const approvalEvent = db.events().find((e) => e.type === 'run_approved')
  assert.deepEqual(db.approvedTickets(approvalEvent).map((x) => x.id), ['A', 'B'])

  // Rowid also wins over clock skew (earlier createdAt, later rowid -> still late).
  const raw = new DatabaseSync(file)
  raw.prepare("UPDATE appended SET createdAt=100 WHERE batch=2").run()
  raw.prepare("UPDATE events SET createdAt=100 WHERE type='tickets_appended' AND json_extract(details,'$.batch')=2").run()
  raw.close()
  assert.deepEqual(db.approvedTickets().map((x) => x.id), ['A', 'B'])

  // Explicit null approval excludes all appended tickets.
  assert.deepEqual(db.approvedTickets(null).map((x) => x.id), ['A'])

  // Legacy fallback: when tickets_appended event is missing, fall back to strict b.createdAt > approval.createdAt.
  const raw2 = new DatabaseSync(file)
  raw2.prepare("UPDATE appended SET createdAt=1700000000500 WHERE batch=2").run()
  raw2.prepare("DELETE FROM events WHERE type='tickets_appended' AND json_extract(details,'$.batch')=1").run()
  raw2.close()
  assert.deepEqual(db.approvedTickets().map((x) => x.id), ['A', 'B']) // same-ms stays included under strict >

  // Synthetic approval without eventId also uses strict > fallback.
  assert.deepEqual(db.approvedTickets({ createdAt: 1_700_000_000_499 }).map((x) => x.id), ['A'])
  assert.deepEqual(db.approvedTickets({ createdAt: 1_700_000_000_500 }).map((x) => x.id), ['A', 'B', 'C'])
})

test('G04: allResolved reuses effectiveSupersessions and isEffectiveSupersession requires non-empty replacement.landedSha', (t) => {
  // Unit check: legacy entry without replacementSha still needs non-empty replacement.landedSha.
  const dep = { id: 'A', status: 'CANCELLED', attempt: 1, landedSha: null, verify: ['smoke'], dependsOn: [] }
  const repBase = { id: 'R', status: 'INTEGRATED', attempt: 1, verify: ['smoke'], dependsOn: [] }
  const legacyEntry = { A: { replacementId: 'R', reason: 'legacy' } }

  assert.equal(isEffectiveSupersession('A', new Map([['A', dep], ['R', { ...repBase, landedSha: tip1 }]]), legacyEntry), true)
  assert.equal(isEffectiveSupersession('A', new Map([['A', dep], ['R', { ...repBase, landedSha: null }]]), legacyEntry), false)
  assert.equal(isEffectiveSupersession('A', new Map([['A', dep], ['R', { ...repBase, landedSha: '' }]]), legacyEntry), false)
  assert.equal(isEffectiveSupersession('A', new Map([['A', dep], ['R', repBase]]), legacyEntry), false)

  // Ledger check: corrupted / invalid ticket_superseded cannot satisfy allResolved(), productsResolved(), or complete().
  const file = tempDb(t)
  const db = new RunStore(file)
  t.after(() => db.close())
  const manifest = normalizeManifest(
    {
      spec_id: 'g04',
      final_verification: { mode: 'required' },
      tickets: [
        ticket('A', [], { verify: ['smoke'] }),
        ticket('R', [], { verify: ['smoke'] }),
        ticket('V', ['A', 'R'], { final_verifier: true, acceptance: ['ok'] }),
      ],
    },
    checks,
    agents,
  )
  initRun(db, manifest, { runId: 'g04-run' })
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)

  const raw = new DatabaseSync(file)
  t.after(() => raw.close())
  // Inject invalid ticket_superseded while R is still PENDING.
  raw.prepare("UPDATE tickets SET status='CANCELLED', lease=NULL WHERE id='A'").run()
  raw.prepare(
    "INSERT INTO events(id,type,ticketId,attempt,createdAt,message,details) VALUES(?, 'ticket_superseded', 'A', 1, 1000, 'bad', ?)",
  ).run('ev-bad-1', JSON.stringify({ replacementId: 'R', replacementSha: tip1, reason: 'bad' }))
  assert.equal(db.productsResolved(), false)
  assert.equal(db.allResolved(), false)

  // Integrate R with tip1, but keep mismatched replacementSha -> still unresolved.
  const r = db.claim('R', { baseSha: start, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(db.move('R', r.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('R', r.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(db.finish('R', r.lease, tip1), true)
  raw.prepare("UPDATE events SET details=? WHERE id='ev-bad-1'").run(
    JSON.stringify({ replacementId: 'R', replacementSha: tip2, reason: 'wrong sha' }),
  )
  assert.equal(db.productsResolved(), false)

  // Malformed JSON in latest ticket_superseded fails closed in readSupersessions & allResolved.
  raw.prepare(
    "INSERT INTO events(id,type,ticketId,attempt,createdAt,message,details) VALUES(?, 'ticket_superseded', 'A', 1, 1001, 'corrupt', '{not-json')",
  ).run('ev-bad-json')
  assert.equal(readSupersessions(raw).get('A'), null)
  assert.equal(db.productsResolved(), false)

  // Missing verify check on replacement -> still unresolved.
  raw.prepare("DELETE FROM events WHERE id='ev-bad-json'").run()
  raw.prepare("UPDATE events SET details=? WHERE id='ev-bad-1'").run(
    JSON.stringify({ replacementId: 'R', reason: 'legacy ok' }),
  )
  const rDef = JSON.parse(raw.prepare("SELECT definition FROM tickets WHERE id='R'").get().definition)
  raw.prepare("UPDATE tickets SET definition=? WHERE id='R'").run(JSON.stringify({ ...rDef, verify: [] }))
  assert.equal(db.productsResolved(), false)

  // Restore verify check; legacy receipt with non-empty replacement.landedSha resolves products.
  raw.prepare("UPDATE tickets SET definition=? WHERE id='R'").run(JSON.stringify(rDef))
  assert.equal(db.productsResolved(), true)
  assert.equal(db.allResolved(), false) // V is still pending.
})

test('G05/P02: implicit report.md is direct-only and non-final verifier does not promise report.md without explicit produces', () => {
  // 1. Non-final verifier without produces:['report.md'] cannot satisfy consumes:['report.md'] or artifact context_inputs.
  assert.throws(
    () =>
      normalizeManifest(
        {
          spec_id: 'g05-ver-consumes',
          tickets: [
            { id: 'ver', title: 'Non-final verifier', agent: 'verifier' },
            { id: 'next', title: 'Next', depends_on: ['ver'], consumes: [READ_ONLY_REPORT_ARTIFACT] },
          ],
        },
        checks,
        agents,
      ),
    /no declared dependency or external input produces report\.md/,
  )
  assert.throws(
    () =>
      normalizeManifest(
        {
          spec_id: 'g05-ver-ctx',
          tickets: [
            { id: 'ver', title: 'Non-final verifier', agent: 'verifier' },
            {
              id: 'next',
              title: 'Next',
              depends_on: ['ver'],
              consumes: [READ_ONLY_REPORT_ARTIFACT],
              context_inputs: { inputs: [{ ticketId: 'ver', kind: 'artifact', name: READ_ONLY_REPORT_ARTIFACT }] },
            },
          ],
        },
        checks,
        agents,
      ),
    /artifact is not declared by the selected dependency: report\.md/,
  )

  // Non-final verifier WITH explicit produces:['report.md'] satisfies consumes.
  const explicitVer = normalizeManifest(
    {
      spec_id: 'g05-ver-explicit',
      tickets: [
        { id: 'ver', title: 'Non-final verifier', agent: 'verifier', produces: [READ_ONLY_REPORT_ARTIFACT] },
        { id: 'next', title: 'Next', depends_on: ['ver'], consumes: [READ_ONLY_REPORT_ARTIFACT] },
      ],
    },
    checks,
    agents,
  )
  assert.equal(explicitVer.tickets.length, 2)

  // 2. Read-only implicit report.md is direct-only, NOT transitive.
  const directRo = normalizeManifest(
    {
      spec_id: 'g05-ro-direct',
      tickets: [
        { id: 'rev', title: 'Review', agent: 'reviewer' },
        { id: 'next', title: 'Next', depends_on: ['rev'], consumes: [READ_ONLY_REPORT_ARTIFACT] },
      ],
    },
    checks,
    agents,
  )
  assert.equal(directRo.tickets.length, 2)

  assert.throws(
    () =>
      normalizeManifest(
        {
          spec_id: 'g05-ro-transitive',
          tickets: [
            { id: 'rev', title: 'Review', agent: 'reviewer' },
            { id: 'mid', title: 'Mid', depends_on: ['rev'] },
            { id: 'leaf', title: 'Leaf', depends_on: ['mid'], consumes: [READ_ONLY_REPORT_ARTIFACT] },
          ],
        },
        checks,
        agents,
      ),
    /no declared dependency or external input produces report\.md/,
  )

  // 3. Explicit user-declared produces (e.g. 'api') remain transitive (preserving existing store contract).
  const transitiveApi = normalizeManifest(
    {
      spec_id: 'g05-api-transitive',
      external_inputs: ['db'],
      tickets: [
        { id: 'A', title: 'A', produces: ['api'] },
        { id: 'B', title: 'B', depends_on: ['A'] },
        { id: 'C', title: 'C', depends_on: ['B'], consumes: ['api', 'db'] },
      ],
    },
    checks,
    agents,
  )
  assert.equal(transitiveApi.tickets.length, 3)

  // 4. Coding ticket declaring produces:['report.md'] does NOT qualify for no_changes/report.md exemption.
  const codingReport = normalizeManifest(
    {
      spec_id: 'g05-coding-report',
      tickets: [{ id: 'code', title: 'Code', agent: 'implementer', produces: [READ_ONLY_REPORT_ARTIFACT] }],
    },
    checks,
    agents,
  )
  assert.equal(allowsNoChangesCompletion(codingReport.tickets[0]), false)
})

test('G11: models default expansion safely truncates IDs over 80 chars, preserves uniqueness, and keeps short IDs unchanged', () => {
  // 1. Short ID stays exact rev-1 / rev-2.
  const shortMan = normalizeManifest({
    spec_id: 'g11-short',
    tickets: [
      { id: 'rev', title: 'Review', models: [{ model: 'm1' }, { model: 'm2' }] },
      { id: 'sum', title: 'Sum', depends_on: ['rev'] },
    ],
  })
  assert.deepEqual(shortMan.tickets.map((t) => t.id), ['rev-1', 'rev-2', 'sum'])
  assert.deepEqual(shortMan.tickets[2].dependsOn, ['rev-1', 'rev-2'])

  // 2. 78-80 char IDs truncate to fit suffix length across -1..-10.
  for (const len of [78, 79, 80]) {
    const longId = 'a'.repeat(len)
    const models = Array.from({ length: 10 }, (_, i) => ({ model: 'm' + (i + 1) }))
    const man = normalizeManifest({
      spec_id: 'g11-' + len,
      tickets: [
        { id: longId, title: 'Long fanout', models },
        { id: 'sum', title: 'Sum', depends_on: [longId] },
      ],
    })
    const siblings = man.tickets.slice(0, 10)
    assert.equal(siblings[0].id, 'a'.repeat(Math.min(len, 78)) + '-1')
    assert.equal(siblings[8].id, 'a'.repeat(Math.min(len, 78)) + '-9')
    assert.equal(siblings[9].id, 'a'.repeat(Math.min(len, 77)) + '-10')
    assert.equal(new Set(siblings.map((s) => s.id.toLowerCase())).size, 10)
    for (const s of siblings) {
      assert.ok(s.id.length <= 80)
      assert.equal(s.fanoutFrom, longId)
    }
    assert.deepEqual(man.tickets[10].dependsOn, siblings.map((s) => s.id))
  }

  // 3. Collision after truncation throws duplicate ticket ID; explicit >80 id still throws.
  const collidingBase = 'z'.repeat(78)
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'g11-collide',
        tickets: [
          { id: collidingBase + '-1', title: 'Existing' },
          { id: collidingBase + '99', title: 'Fanout', models: [{ model: 'm1' }] },
        ],
      }),
    /duplicate ticket ID/,
  )
  assert.throws(
    () =>
      normalizeManifest({
        spec_id: 'g11-explicit-long',
        tickets: [{ id: 'rev', title: 'Fanout', models: [{ id: 'x'.repeat(81), model: 'm1' }] }],
      }),
    /safe ID/,
  )
})
