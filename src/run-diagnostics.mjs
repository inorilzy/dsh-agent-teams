// Read-only classification. A wait, a model timeout and a failed check are not
// interchangeable; only the coordinator can say whether a live lane is busy.
export const runStallMs = 5 * 60 * 1000

function positiveCap(value) {
  return Number.isInteger(value) && value > 0 ? value : null
}

function hasSuperseded(supersessions, id) {
  if (!supersessions || typeof supersessions !== 'object') return false
  if (supersessions instanceof Map || supersessions instanceof Set) return supersessions.has(id)
  return Object.hasOwn(supersessions, id)
}

function depSatisfied(ticket, depId, byId, supersessions) {
  return byId.get(depId)?.status === 'INTEGRATED'
    || (Boolean(ticket?.finalVerifier) && hasSuperseded(supersessions, depId))
}

/**
 * Whether `depId` has an effective supersession matching the ledger contract:
 * `supersessions` must carry a replacement record (never a bare Set), the
 * cancelled target must be non-final and unlanded, and its replacement row must
 * exist, be integrated and non-final with a non-empty `landedSha`, cover target
 * checks when present, and match `replacementSha` when recorded.
 */
export function isEffectiveSupersession(depId, byId, supersessions) {
  if (!supersessions || typeof supersessions !== 'object' || supersessions instanceof Set) return false
  let entry
  if (supersessions instanceof Map) {
    if (!supersessions.has(depId)) return false
    entry = supersessions.get(depId)
  } else {
    if (!Object.hasOwn(supersessions, depId)) return false
    entry = supersessions[depId]
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const replacementId = entry.replacementId
  if (typeof replacementId !== 'string' || !replacementId || replacementId === depId) return false
  const dep = byId?.get(depId)
  if (!dep || dep.status !== 'CANCELLED' || dep.finalVerifier || dep.landedSha) return false
  if (dep.attempt !== undefined && (!Number.isInteger(dep.attempt) || dep.attempt < 1)) return false
  if (entry.attempt !== undefined && dep.attempt !== entry.attempt) return false
  const replacement = byId.get(replacementId)
  if (!replacement || replacement.status !== 'INTEGRATED' || replacement.finalVerifier) return false
  if (typeof replacement.landedSha !== 'string' || !replacement.landedSha) return false
  if (Object.hasOwn(entry, 'replacementSha') &&
      (typeof entry.replacementSha !== 'string' || !entry.replacementSha || replacement.landedSha !== entry.replacementSha)) {
    return false
  }
  if (Array.isArray(dep.verify) && dep.verify.length &&
      (!Array.isArray(replacement.verify) || !dep.verify.every((name) => replacement.verify.includes(name)))) {
    return false
  }
  return true
}

/**
 * Whether a single ticket's dependency `depId` is satisfied by integration or
 * (for `finalVerifier` only) by an effective supersession.
 */
export function isDependencySatisfied(ticket, depId, byId, supersessions) {
  return byId?.get(depId)?.status === 'INTEGRATED'
    || (Boolean(ticket?.finalVerifier) && isEffectiveSupersession(depId, byId, supersessions))
}

/**
 * Filter a supersession Map or plain object to entries passing
 * `isEffectiveSupersession`. Returns a new Map so callers share one rule.
 */
export function effectiveSupersessions(supersessions, byId) {
  const result = new Map()
  if (!supersessions || typeof supersessions !== 'object' || supersessions instanceof Set) return result
  const entries = supersessions instanceof Map ? supersessions.entries() : Object.entries(supersessions)
  for (const [id, entry] of entries) {
    if (isEffectiveSupersession(id, byId, supersessions)) result.set(id, entry)
  }
  return result
}

/**
 * Classify why a single PENDING (or queued SUBMITTED) ticket is waiting.
 * Cold/unattached reads omit `ctx.concurrency` and never fabricate live occupancy.
 */
export function classifyTicketWait(ticket, ctx = {}) {
  if (!ticket) return null
  const now = ctx.now ?? Date.now()
  if (ticket.status === 'SUBMITTED') {
    if (ctx.queuedForCheck === true || ticket.livePhase?.queuedForCheck === true || ctx.verification === 'queued') {
      return { kind: 'check-queue' }
    }
    if ((ctx.checkCooldownAt ?? 0) > now) {
      return { kind: 'retry-cooldown', until: ctx.checkCooldownAt }
    }
    return null
  }
  if (ticket.status !== 'PENDING') return null
  if (ctx.mode === 'staged') return { kind: 'plan-approval' }
  if (ctx.mode === 'paused') return { kind: 'paused' }
  if (ctx.mode === 'cancelled') return null

  const deps = Array.isArray(ticket.dependsOn) ? ticket.dependsOn : []
  if (deps.length) {
    const byId = ctx.byId instanceof Map
      ? ctx.byId
      : new Map((ctx.rows ?? ctx.tickets ?? []).map((r) => [r.id, r]))
    const done = deps.filter((id) => isDependencySatisfied(ticket, id, byId, ctx.supersessions)).length
    if (done < deps.length) return { kind: 'dependencies', done, total: deps.length }
  }
  if (ctx.budgetBlocked) return { kind: 'budget' }

  const concurrency = ctx.concurrency ?? null
  const hostUntil = Math.max(ctx.capacityUntil ?? 0, concurrency?.hostCapacityUntil ?? 0)
  const retryAt = ticket.retryAt ?? 0
  if (hostUntil > now && hostUntil >= retryAt) return { kind: 'host-capacity', until: hostUntil }
  if (retryAt > now) return { kind: 'retry-cooldown', until: retryAt }

  if (concurrency) {
    if (ticket.agent) {
      const roleLimit = positiveCap(concurrency.roleLimits?.[ticket.agent])
      const roleActive = concurrency.roleActive?.[ticket.agent] ?? 0
      if (roleLimit !== null && roleActive >= roleLimit) {
        return { kind: 'role-capacity', agent: ticket.agent, active: roleActive, limit: roleLimit }
      }
    }
    const sessionLimit = positiveCap(concurrency.sessionLimit)
    const sessionActive = concurrency.sessionActive ?? 0
    const runLimit = positiveCap(concurrency.runLimit)
    const runActive = concurrency.runActive ?? 0
    if (runLimit !== null && (sessionLimit === null || runLimit < sessionLimit) && runActive >= runLimit) {
      return { kind: 'run-capacity', active: runActive, limit: runLimit }
    }
    if (sessionLimit !== null && sessionActive >= sessionLimit) {
      return { kind: 'session-capacity', active: sessionActive, limit: sessionLimit }
    }
    if (runLimit !== null && runActive >= runLimit) {
      return { kind: 'run-capacity', active: runActive, limit: runLimit }
    }
  }
  return null
}

export function diagnoseRun({
  mode, rows, review, alive = [], verification, capacityUntil = 0, checkCooldownAt = 0,
  presetFull = () => false, workerCapacity = true, budgetBlocked = false, concurrency = null,
  failedChecks = new Map(), supersessions = null, lastProgressAt, now, idleMs = runStallMs,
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
    (r.dependsOn ?? []).every((id) => depSatisfied(r, id, indexed, supersessions)))
  const submitted = pending.some((r) => r.status === 'SUBMITTED')
  const running = pending.filter((r) => r.status === 'RUNNING')
  const effectiveCapacityUntil = Math.max(capacityUntil ?? 0, concurrency?.hostCapacityUntil ?? 0)
  const sessionLimit = positiveCap(concurrency?.sessionLimit)
  const runLimit = positiveCap(concurrency?.runLimit)
  const sessionFull = sessionLimit !== null && (concurrency.sessionActive ?? 0) >= sessionLimit
  const runFull = runLimit !== null && (concurrency.runActive ?? 0) >= runLimit
  const hasWorkerCapacity = workerCapacity && !sessionFull && !runFull
  const roleIsFull = (agent) => {
    if (presetFull(agent)) return true
    if (!agent || !concurrency?.roleLimits) return false
    const cap = positiveCap(concurrency.roleLimits[agent])
    return cap !== null && (concurrency.roleActive?.[agent] ?? 0) >= cap
  }
  const canStart = hasWorkerCapacity && !budgetBlocked && ready.some((r) =>
    !roleIsFull(r.agent) && Math.max(r.retryAt ?? 0, effectiveCapacityUntil) <= now)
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
    if (ready.every((r) => Math.max(r.retryAt ?? 0, effectiveCapacityUntil) > now)) {
      const wakeAt = Math.min(...ready.map((r) => Math.max(r.retryAt ?? 0, effectiveCapacityUntil)))
      if (effectiveCapacityUntil > now && wakeAt === effectiveCapacityUntil) {
        return { kind: 'host-capacity', wakeAt, until: effectiveCapacityUntil }
      }
      return { kind: 'retry-cooldown', wakeAt, until: wakeAt }
    }
    const runnable = ready.filter((r) => Math.max(r.retryAt ?? 0, effectiveCapacityUntil) <= now)
    if (concurrency) {
      const runActive = concurrency.runActive ?? 0
      const sessionActive = concurrency.sessionActive ?? 0
      if (runLimit !== null && (sessionLimit === null || runLimit < sessionLimit) && runActive >= runLimit) {
        return { kind: 'worker-capacity', scope: 'run', reason: 'run-capacity', active: runActive, limit: runLimit }
      }
      if (sessionLimit !== null && sessionActive >= sessionLimit) {
        return { kind: 'worker-capacity', scope: 'session', reason: 'session-capacity', active: sessionActive, limit: sessionLimit }
      }
      if (runLimit !== null && runActive >= runLimit) {
        return { kind: 'worker-capacity', scope: 'run', reason: 'run-capacity', active: runActive, limit: runLimit }
      }
      for (const r of runnable) {
        if (!r.agent) continue
        const cap = positiveCap(concurrency.roleLimits?.[r.agent])
        const active = concurrency.roleActive?.[r.agent] ?? 0
        if (cap !== null && active >= cap) {
          return { kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent: r.agent, active, limit: cap }
        }
      }
    }
    if (workerCapacity) {
      const roleBlocked = runnable.find((r) => r.agent && presetFull(r.agent))
      if (roleBlocked) {
        return { kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent: roleBlocked.agent }
      }
    }
    return { kind: 'worker-capacity' }
  }

  const waiting = pending.filter((r) => r.status === 'PENDING')
  const roots = rows
    .filter((r) => ['NEEDS_ATTENTION', 'REJECTED', 'BLOCKED', 'CANCELLED'].includes(r.status)
      && !(r.status === 'CANCELLED' && hasSuperseded(supersessions, r.id)))
    .map((r) => {
    const seen = new Set([r.id]), queue = [r.id]
    while (queue.length) {
      const id = queue.shift()
      for (const w of waiting) {
        if (!seen.has(w.id) && w.dependsOn?.includes(id) && !depSatisfied(w, id, indexed, supersessions)) {
          seen.add(w.id); queue.push(w.id)
        }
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
    r.checkId
      ? 'check ' + r.checkId + ' did not pass'
      : r.status === 'REJECTED'
        ? 'rejected (acceptance/verification failed)'
        : r.status === 'BLOCKED'
          ? 'blocked'
          : r.status === 'CANCELLED'
            ? 'cancelled prerequisite'
            : '',
    r.affected?.length ? 'affects ' + r.affected.slice(0, 8).join(', ') : '',
  ].filter(Boolean).join(' — ')).join('; ')
  return (diagnosis.kind === 'blocked' ? 'This run cannot advance: ' : 'Possible run stall; no verified progress, not a confirmed deadlock: ') +
    roots + '. Inspect the run dashboard or dag_status; no ticket, approval, check or dependency was changed.'
}
