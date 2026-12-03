// Read-only classification. A wait, a model timeout and a failed check are not
// interchangeable; only the coordinator can say whether a live lane is busy.
export const runStallMs = 5 * 60 * 1000

export function diagnoseRun({
  mode, rows, review, alive = [], verification, capacityUntil = 0, checkCooldownAt = 0,
  presetFull = () => false, workerCapacity = true, budgetBlocked = false,
  failedChecks = new Map(), lastProgressAt, now, idleMs = runStallMs,
}) {
  if (mode === 'staged') return { kind: 'plan-approval' }
  if (mode !== 'active') return null
  if (review?.state === 'pending') return { kind: 'owner-review' }
  if (review?.state === 'changes_requested') return { kind: 'review-changes' }
  if (verification) return verification === 'queued' ? { kind: 'check-queue' } : null
  const pending = rows.filter((r) => !['INTEGRATED', 'CANCELLED'].includes(r.status))
  if (!pending.length) return null
  const indexed = new Map(rows.map((r) => [r.id, r]))
  const ready = pending.filter((r) => r.status === 'PENDING' &&
    (r.dependsOn ?? []).every((id) => indexed.get(id)?.status === 'INTEGRATED'))
  const submitted = pending.some((r) => r.status === 'SUBMITTED')
  const running = pending.filter((r) => r.status === 'RUNNING')
  const canStart = workerCapacity && !budgetBlocked && ready.some((r) =>
    !presetFull(r.agent) && Math.max(r.retryAt ?? 0, capacityUntil) <= now)
  if (canStart) return null
  if (submitted) return checkCooldownAt > now && !running.length
    ? { kind: 'retry-cooldown', wakeAt: checkCooldownAt } : null

  if (running.length || alive.length) {
    // A live model/tool may be thinking. Capture uncertainty and never claim
    // a deadlock from a clock or from the absence of a chat message.
    const last = Math.max(lastProgressAt ?? now, ...alive.map((a) => a.at ?? 0))
    const wakeAt = last + idleMs
    if (now < wakeAt) return { wakeAt }
    const roots = running.map((r) => ({ id: r.id, attempt: r.attempt }))
    return roots.length ? { kind: 'suspected', roots, since: last } : null
  }
  if (ready.length) {
    if (budgetBlocked) return { kind: 'budget' }
    if (ready.every((r) => Math.max(r.retryAt ?? 0, capacityUntil) > now)) {
      return { kind: 'retry-cooldown', wakeAt: Math.min(...ready.map((r) => Math.max(r.retryAt ?? 0, capacityUntil))) }
    }
    return { kind: 'worker-capacity' }
  }

  const waiting = pending.filter((r) => r.status === 'PENDING')
  const roots = rows.filter((r) => r.status === 'NEEDS_ATTENTION' || r.status === 'CANCELLED').map((r) => {
    const seen = new Set([r.id]), queue = [r.id]
    while (queue.length) {
      const id = queue.shift()
      for (const w of waiting) {
        if (!seen.has(w.id) && w.dependsOn?.includes(id)) { seen.add(w.id); queue.push(w.id) }
      }
    }
    // Cancellation is a reason only for work it actually prevents.
    if (r.status === 'CANCELLED' && seen.size === 1) return null
    seen.delete(r.id)
    const check = failedChecks.get(r.id)
    return { id: r.id, attempt: r.attempt, status: r.status,
      checkId: check?.attempt === r.attempt ? check.checkId : null,
      sourceSha: r.sourceSha ?? null, affected: [...seen].sort() }
  }).filter(Boolean)
  if (roots.length) return { kind: 'blocked', roots }
  return null
}

export function diagnosticIdentity(diagnosis) {
  if (!['blocked', 'suspected'].includes(diagnosis?.kind) || !diagnosis.roots?.length) return null
  return JSON.stringify([diagnosis.kind, diagnosis.roots.map((r) =>
    [r.id, diagnosis.kind === 'suspected' ? r.attempt : null, r.status ?? null, r.checkId ?? null, r.sourceSha ?? null]
  ).sort((a, b) => a[0].localeCompare(b[0]))])
}

export function diagnosticNotice(diagnosis) {
  const roots = diagnosis.roots.slice(0, 8).map((r) => [
    r.id,
    r.checkId ? 'check ' + r.checkId + ' did not pass' : r.status === 'CANCELLED' ? 'cancelled prerequisite' : '',
    r.affected?.length ? 'affects ' + r.affected.slice(0, 8).join(', ') : '',
  ].filter(Boolean).join(' — ')).join('; ')
  return (diagnosis.kind === 'blocked' ? 'This run cannot advance: ' : 'Possible run stall; no verified progress, not a confirmed deadlock: ') +
    roots + '. Inspect the run dashboard or dag_status; no ticket, approval, check or dependency was changed.'
}
