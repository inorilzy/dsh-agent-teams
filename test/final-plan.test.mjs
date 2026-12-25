import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import { finalCriteria, verifierPrompt, parseVerifierReceipt } from '../src/final-verification.mjs'
import { normalizeManifest } from '../src/store.mjs'
import { captureSpecSnapshot, manifestReplayKey, specSnapshotHash, specSnapshotPrompt, specSnapshotSummary } from '../src/spec-snapshot.mjs'
import { mergeImportedManifest } from '../src/tracker.mjs'
import { draftWorkflow } from '../src/workflow-templates.mjs'
import { builtinAgents } from '../src/agents.mjs'

const work = (id, deps = []) => ({ id, title: id, prompt: 'Build ' + id, acceptance: ['Run ' + id], depends_on: deps })
const plan = (tickets, extra = {}) => prepareFinalPlan({ spec_id: 's', tickets, ...extra }, builtinAgents)

test('independent terminal verifiers cover every work tip, not each other; repeat submission is stable', () => {
  const input = [
    work('A'), work('B', ['A']), work('C'),
    { ...work('V', ['A']), agent: 'verifier', verify: ['check'] },
    { ...work('W', ['B']), final_verifier: true, agent: 'auditor' },
  ]
  const result = plan(input)
  assert.deepEqual(result.tickets.filter(t => t.finalVerifier).map(t => [t.id, t.dependsOn, t.agent]),
    [['V', ['A', 'B', 'C'], 'verifier'], ['W', ['B', 'C'], 'auditor']])
  assert.deepEqual(result.tickets[3].verify, ['check'])
  assert.deepEqual(input[3].depends_on, ['A'])
  assert.deepEqual(prepareFinalPlan(result, builtinAgents), result)
  assert.doesNotThrow(() => normalizeManifest(result, { check: [['node', '--version']] }, builtinAgents))
})

test('an intermediate tester is not the final verifier; generated IDs are case-insensitively unique', () => {
  const test = { ...work('FINAL-VERIFY'), agent: 'verifier' }
  const result = plan([test, work('B', [test.id])])
  assert.equal(result.tickets[0].finalVerifier, undefined)
  const last = result.tickets.at(-1)
  assert.equal(last.id, 'final-verify-2')
  assert.equal(last.agent, 'verifier')
  assert.equal(last.finalVerifier, true)
  assert.deepEqual(last.dependsOn, ['B'])
  assert.equal(last.verify, undefined)
  assert.equal(result.checks, undefined)
  assert.throws(() => plan([{ ...test, finalVerifier: true }, work('B', [test.id])]), /must be terminal/)
})

test('missing tickets are not synthesized as verifier-only plans; ambiguous opt-outs are rejected', () => {
  assert.throws(() => normalizeManifest(plan([])), /non-empty array/)
  assert.throws(() => plan([work('A')], { final_verification: { mode: 'skip', reason: ' ' } }), /explicit reason/)
  assert.throws(() => plan([work('A')], { finalVerification: { mode: 'off' } }), /required or skip/)
  assert.throws(() => plan([{ ...work('A'), final_verifier: 'true' }]), /boolean/)
  assert.throws(() => plan([work('A')], { finalVerification: { mode: 'skip', reason: 'no' },
    final_verification: { mode: 'required' } }), /only one/)
  assert.throws(() => plan([{ ...work('A'), finalVerifier: false, final_verifier: true }]), /only one/)
  assert.throws(() => plan([{ ...work('A'), agent: 'verifier' }], {
    final_verification: { mode: 'skip', reason: 'conflict' },
  }), /Cannot both/)
})

test('tracker additions keep declared edges, supplement a frozen spec and reuse the new verifier', () => {
  const parent = captureSpecSnapshot('spec.md', 'Original parent')
  const appendix = captureSpecSnapshot('form.png', 'Attachment: also handle errors')
  const imported = { dependencyMode: 'declared', manifest: { spec_id: 's', spec_snapshot: parent, tickets: [
    work('T01'), { ...work('T02', ['T01']), source: { kind: 'local', path: '02.md' } },
  ] } }
  const submit = spec_snapshot => prepareFinalPlan(mergeImportedManifest(imported, { spec_snapshot, tickets: [
    { id: 'T02', prompt_append: 'Check the empty state.', acceptance: ['Empty state'] },
    { ...work('T03', ['T02']), final_verifier: true },
  ] }), builtinAgents)
  const result = submit(appendix)
  assert.deepEqual(result.tickets.map(t => t.id), ['T01', 'T02', 'T03'])
  assert.equal(result.tickets[2].finalVerifier, true)
  assert.equal(result.tickets[2].agent, 'verifier')
  assert.deepEqual(result.tickets[2].dependsOn, ['T02'])
  assert.deepEqual(result.tickets[1].depends_on, ['T01'])
  assert.equal(result.tickets[1].source.path, '02.md')
  assert.equal(result.tickets[1].prompt, 'Build T02\n\nCheck the empty state.')
  assert.deepEqual(result.tickets[1].acceptance, ['Run T02', 'Empty state'])
  const normalized = normalizeManifest(result, {}, builtinAgents)
  const snapshot = normalized.specSnapshot
  assert.equal(snapshot.body, parent.body)
  assert.deepEqual(snapshot.supplement, appendix)
  assert.deepEqual(submit(snapshot).spec_snapshot, snapshot)
  assert.throws(() => mergeImportedManifest(imported, { tickets: [work('T03'), work('T03')] }), /duplicate ticket/)
  assert.match(specSnapshotPrompt(snapshot), /Original parent.*Attachment: also handle errors/)
  assert.equal(specSnapshotSummary(snapshot).supplement.body, undefined)
  assert.notEqual(specSnapshotHash(snapshot), specSnapshotHash(parent))
  assert.equal(manifestReplayKey(normalized), manifestReplayKey(normalizeManifest(
    submit({ ...appendix, capturedAt: appendix.capturedAt + 1 }), {}, builtinAgents)))
  assert.throws(() => submit({ ...appendix, body: 'edited' }), /does not match/)
  assert.throws(() => mergeImportedManifest(imported, { tickets: [{ ...work('T03'), source: { kind: 'github' } }] }),
    /tracker source/)
})

test('feature review produces the last product record, then one read-only final stage', () => {
  const draft = draftWorkflow({ spec_id: 'feature', goal: 'Build X', template: 'feature' }, builtinAgents)
  const unchanged = prepareFinalPlan(draft, builtinAgents)
  assert.deepEqual(unchanged, draft)
  const review = draft.tickets.find(t => t.id === 'review')
  assert.equal(review.agent, undefined)
  assert.deepEqual(review.files, ['.agent-teams/feature/review.md'])
  assert.equal(draft.tickets.at(-1).agent, 'verifier')
  assert.deepEqual(draft.tickets.at(-1).dependsOn, ['review'])
})

test('an acceptance deliverable stays a normal Git ticket even when owned by the verifier preset', () => {
  for (const outputs of [{ files: ['scripts/acceptance.mjs'] }, { produces: ['runtime-report'] }]) {
    const author = { ...work('report'), agent: 'verifier', ...outputs }
    const prepared = plan([author])
    assert.equal(prepared.tickets.length, 2)
    assert.deepEqual(prepared.tickets[0], author)
    assert.deepEqual(prepared.tickets[1].dependsOn, ['report'])
    assert.equal(prepared.tickets[1].finalVerifier, true)
    assert.throws(() => plan([{ ...author, final_verifier: true }]), /cannot declare files or produces/)
  }
})

test('matching criterion text on different platforms must retain both ticket scopes and observations', () => {
  const expectation = 'The native build installs'
  const input = ['Windows', 'macOS'].map((os, i) => ({
    id: 'T' + i, title: 'Test installer', prompt: 'Install the ' + os + ' native build', acceptance: [expectation],
  }))
  const { tickets } = normalizeManifest(plan(input), {}, builtinAgents)
  const row = { ...tickets.at(-1), baseSha: '1'.repeat(40), path: '/fixture' }
  const criteria = finalCriteria(row, tickets)
  const prompt = verifierPrompt({ manifest: {} }, row, tickets, '', '', '/evidence')
  assert.match(prompt, /Windows native build/)
  assert.match(prompt, /macOS native build/)
  assert.deepEqual(criteria.slice(-2), ['[T0] ' + expectation, '[T1] ' + expectation])
  const partial = JSON.stringify({ candidateSha: row.baseSha, verdict: 'PASS', results: criteria.slice(0, -1)
    .map(criterion => ({ criterion, status: 'PASS', evidence: 'Installed successfully on Windows' })) })
  assert.throws(() => parseVerifierReceipt(partial, false, row.baseSha, criteria), /Missing required/)
})

test('final verification checks behavior only, not lint, format or full suites', () => {
  const { tickets } = normalizeManifest(plan([work('A')]), {}, builtinAgents)
  const row = { ...tickets.at(-1), baseSha: '1'.repeat(40), path: '/fixture' }
  const prompt = verifierPrompt({ manifest: {} }, row, tickets, '', '', '/evidence')
  assert.match(prompt, /Verify functionality and user-visible behavior only/)
  assert.match(prompt, /do not run lint, format checks or unrelated full suites/)
  assert.doesNotMatch(prompt, /empty\/filtered test run/)
  assert.match(builtinAgents.verifier.instructions, /For independent final verification, check functionality only and do not run lint or format checks/)
})
