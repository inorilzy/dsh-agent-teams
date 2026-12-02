// Dispatch facts survive coordinator restarts. Only a versioned claim written
// before any external call can prove that an activation was never requested.
export const dispatchPhases = ['claimed', 'workspace_ready', 'launch_requested', 'acknowledged']

export function dispatchIdentity(runId, ticket) {
  return { runId, ticketId: ticket.id, attempt: ticket.attempt, childId: ticket.childId, lease: ticket.lease }
}

export function latestDispatches(events) {
  const states = new Map()
  for (const event of events) {
    const d = event.details
    if (!d || !event.ticketId || !Number.isInteger(event.attempt)) continue
    if (event.type === 'claimed' && d.dispatchVersion === 1) {
      states.set(event.ticketId, {
        runId: d.runId, ticketId: event.ticketId, attempt: event.attempt,
        childId: d.childId, lease: d.lease, phase: 'claimed',
        startedAt: event.createdAt, updatedAt: event.createdAt,
        outcome: null, message: null, messageId: null,
      })
    } else if (event.type === 'dispatch_phase' || event.type === 'dispatch_reconciled') {
      const previous = states.get(event.ticketId)
      if (!previous || previous.runId !== d.runId || previous.attempt !== event.attempt ||
          previous.childId !== d.childId || previous.lease !== d.lease) continue
      states.set(event.ticketId, {
        ...previous,
        ...(event.type === 'dispatch_phase' ? { phase: d.phase, messageId: d.messageId ?? previous.messageId } :
          { outcome: d.outcome, message: event.message }),
        updatedAt: event.createdAt,
      })
    }
  }
  return states
}

export function dispatchForTicket(states, ticket) {
  const state = states.get(ticket.id)
  // A requeue revokes the lease but still describes the same stopped attempt.
  return state?.attempt === ticket.attempt && state.childId === ticket.childId ? state : null
}
