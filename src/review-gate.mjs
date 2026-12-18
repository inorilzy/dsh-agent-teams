import { createHash } from 'node:crypto'
import { specSnapshotHash } from './spec-snapshot.mjs'

const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function normalizeReviewGate(value) {
  if (value === undefined || value === false) return undefined
  if (value !== true && value?.mode !== 'owner')
    throw new TypeError('review_gate must be true or {mode:"owner"}')
  return { mode: 'owner', policyVersion: 1 }
}

export function reviewCandidate(db, run, ready) {
  const policy = run?.manifest.reviewGate
  if (!policy) return null
  if (!ready || run.mode === 'cancelled') return { state: 'waiting_checks' }
  const tickets = db.prepare('SELECT definition FROM tickets ORDER BY position').all().map(r => r.definition)
  const approvals = db.prepare("SELECT details FROM events WHERE type='run_approved' ORDER BY rowid").all()
  const supersessions = db.prepare("SELECT details FROM events WHERE type='ticket_superseded' ORDER BY rowid").all()
  const planHash = digest([tickets, approvals, ...(supersessions.length ? [supersessions] : [])])
  const specHash = specSnapshotHash(run.manifest.specSnapshot) ?? planHash
  const candidate = { commit: run.tipSha, specHash, planHash, policyVersion: policy.policyVersion }
  const key = digest([run.runId, run.policyHash, candidate])
  const row = db.prepare('SELECT * FROM review_decisions WHERE candidateKey=?').get(key)
  return { ...candidate, key, state: row?.verdict ?? 'pending',
    ...(row && { reviewer: row.reviewer, findings: row.findings, decidedAt: row.createdAt }) }
}
