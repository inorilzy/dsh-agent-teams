import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AUTO_READ_ONLY_AGENT_KINDS,
  READ_ONLY_KINDS,
  inferTicketKind,
  isReadOnlyTicket,
} from '../src/selection.mjs'

test('AUTO_READ_ONLY_AGENT_KINDS freezes the three read-only presets mapped to valid READ_ONLY_KINDS', () => {
  assert.equal(Object.isFrozen(AUTO_READ_ONLY_AGENT_KINDS), true)
  assert.deepEqual(AUTO_READ_ONLY_AGENT_KINDS, {
    reviewer: 'review',
    auditor: 'audit',
    explorer: 'explore',
  })
  for (const kind of Object.values(AUTO_READ_ONLY_AGENT_KINDS)) {
    assert.equal(READ_ONLY_KINDS.has(kind), true)
    assert.equal(isReadOnlyTicket(kind), true)
  }
})

test('inferTicketKind infers read-only kind when kind is omitted or blank for reviewer, auditor, and explorer', () => {
  assert.deepEqual(inferTicketKind({ id: 'R', agent: 'reviewer' }), { kind: 'review', kindInferred: true })
  assert.deepEqual(inferTicketKind({ id: 'A', agent: ' auditor ' }), { kind: 'audit', kindInferred: true })
  assert.deepEqual(inferTicketKind({ id: 'E', agent: 'explorer', kind: '   ' }), { kind: 'explore', kindInferred: true })
  assert.deepEqual(
    inferTicketKind({ id: 'R2', agent: 'reviewer', files: [], produces: [], verify: [] }),
    { kind: 'review', kindInferred: true },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'R3', agent: 'reviewer', files: ['   '] }),
    { kind: 'review', kindInferred: true },
  )
})

test('inferTicketKind leaves non-read-only presets, missing tickets, and Object.prototype keys undefined', () => {
  for (const agent of ['architect', 'debugger', 'implementer', 'frontend', 'scribe', 'verifier', '', 'toString', 'constructor']) {
    assert.deepEqual(inferTicketKind({ id: 'T', agent }), { kind: undefined, kindInferred: false }, agent)
  }
  assert.deepEqual(inferTicketKind(null), { kind: undefined, kindInferred: false })
  assert.deepEqual(inferTicketKind(undefined), { kind: undefined, kindInferred: false })
  assert.deepEqual(inferTicketKind({}), { kind: undefined, kindInferred: false })
})

test('explicit kind is normalized and never overwritten across owner changes', () => {
  assert.deepEqual(
    inferTicketKind({ id: 'T1', kind: '  REVIEW ', agent: 'implementer' }),
    { kind: 'review', kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'T2', kind: 'code', agent: 'reviewer' }),
    { kind: 'code', kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'T3', kind: 'audit', kindInferred: false, agent: 'implementer', files: ['src/a.mjs'] }),
    { kind: 'audit', kindInferred: false },
  )
})

test('files, produces, verify, and finalVerifier opt out of automatic read-only inference', () => {
  assert.deepEqual(
    inferTicketKind({ id: 'F', agent: 'reviewer', files: ['src/index.mjs'] }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'P1', agent: 'auditor', produces: ['audit.json'] }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'P2', agent: 'auditor', produces: ['report.md'] }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'V', agent: 'explorer', verify: ['unit'] }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'FV1', agent: 'reviewer', finalVerifier: true }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ id: 'FV2', agent: 'auditor', final_verifier: true }),
    { kind: undefined, kindInferred: false },
  )
})

test('re-evaluating an inferred ticket ignores synthetic report.md and toggles cleanly across owner changes', () => {
  const initial = { id: 'R', agent: 'reviewer' }
  const step1 = { ...initial, ...inferTicketKind(initial), produces: ['report.md'] }
  assert.equal(step1.kind, 'review')
  assert.equal(step1.kindInferred, true)

  // Reassigning reviewer -> auditor updates inferred kind while ignoring synthetic report.md
  const asAuditor = { ...step1, agent: 'auditor' }
  assert.deepEqual(inferTicketKind(asAuditor), { kind: 'audit', kindInferred: true })
  assert.deepEqual(
    inferTicketKind({ ...step1, agent: 'explorer', produces: [{ name: 'report.md' }] }),
    { kind: 'explore', kindInferred: true },
  )

  // Non-synthetic produces on an inferred ticket still opt out of automatic read-only inference
  assert.deepEqual(
    inferTicketKind({ ...step1, produces: ['report.md', 'findings.json'] }),
    { kind: undefined, kindInferred: false },
  )
  assert.deepEqual(
    inferTicketKind({ ...step1, produces: [{ name: 'findings.json' }] }),
    { kind: undefined, kindInferred: false },
  )

  // Reassigning reviewer -> implementer exits inferred read-only mode
  const reassignedToCode = { ...step1, agent: 'implementer' }
  const step2Result = inferTicketKind(reassignedToCode)
  assert.deepEqual(step2Result, { kind: undefined, kindInferred: false })

  // Once synthetic report.md is stripped along with kind/kindInferred, reassigning implementer -> reviewer re-infers review
  const backToReviewer = { id: 'R', agent: 'reviewer', kind: step2Result.kind, kindInferred: step2Result.kindInferred, produces: [] }
  assert.deepEqual(inferTicketKind(backToReviewer), { kind: 'review', kindInferred: true })
})
