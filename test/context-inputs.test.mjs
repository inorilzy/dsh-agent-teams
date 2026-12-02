import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeManifest } from '../src/store.mjs'
import { latestContextInputs, selectExplicitContext } from '../src/context-inputs.mjs'

const ticket = (id, extra = {}) => ({ id, title: id, ...extra })
test('explicit sources cannot refer to unrelated tickets or a differently declared artifact', () => {
  const make = (input) => normalizeManifest({ spec_id: 'x', tickets: [
    ticket('A', { produces: ['evidence'] }), ticket('B'), ticket('C', {
      depends_on: ['A','B'], consumes: ['evidence'], context_inputs: { inputs: [input] },
    }),
  ] })
  assert.throws(() => make({ ticketId: 'unrelated', kind: 'report' }), /direct dependency/)
  assert.throws(() => make({ ticketId: 'B', kind: 'artifact', name: 'evidence' }), /not declared by the selected dependency/)
  assert.deepEqual(make({ ticketId: 'A', kind: 'artifact', name: 'evidence' }).tickets[2].contextInputs.inputs,
    [{ ticketId: 'A', kind: 'artifact', name: 'evidence' }])
})

test('context order follows declarations, no historical report substitutes for a selected producer', () => {
  const row = { contextInputs: { maxChars: 6, inputs: [
    { ticketId: 'B', kind: 'report' }, { ticketId: 'A', kind: 'summary' },
    { ticketId: 'A', kind: 'artifact', name: 'image' },
  ] } }
  const rows = ['A','B'].map(id => ({ id, attempt: 2, status: 'INTEGRATED', childId: id, sourceSha: id, landedSha: id.toLowerCase() }))
  const report = (id, attempt, text) => ({ runId: 'r', ticketId: id, attempt, childId: id, sourceSha: id, text })
  const reports = new Map([['A', [report('A',1,'old')]], ['B', [report('B',2,'selected input')]]])
  const artifacts = [{ ticketId: 'A', name: 'image', attempt: 2, sourceSha: 'A', sha256: 'digest', artifactId: 'id' }]
  const selected = selectExplicitContext('r', row, rows, reports, artifacts)
  assert.deepEqual(selected, selectExplicitContext('r', row, [...rows].reverse(), reports, artifacts))
  assert.deepEqual(selected.audit.entries.map(e => e.status), ['truncated','missing','reference'])
  assert.match(selected.prompt, /select/)
  assert.doesNotMatch(selected.prompt, /selected input|old/)
  assert.equal(selected.audit.entries[2].sha256, 'digest')
  assert.equal(Object.hasOwn(selected.audit.entries[0], 'text'), false)
  const d = { ...selected.audit, ticketId: 'C', attempt: 1, childId: 'c', lease: 'do-not-expose' }
  const visible = latestContextInputs([{ type: 'worker_context', ticketId: 'C', attempt: 1, details: d }]).get('C')
  assert.equal(visible.promptHash, selected.audit.promptHash)
  assert.equal(Object.hasOwn(visible, 'lease'), false)
})
