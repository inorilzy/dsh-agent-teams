import { assertFinalVerifierKind } from './selection.mjs'

// Public dag_run plans (inline, file, template or tracker) converge here before
// approval. Persist the role independently of the preset/model selected later.
const defaultCriterion = 'Verify the integrated result against the frozen goal and acceptance criteria through the relevant real entry points.'
const deps = ticket => ticket.dependsOn ?? ticket.depends_on ?? []

function nextId(tickets) {
  const ids = new Set(tickets.map(t => String(t.id).toLowerCase()))
  let id = 'final-verify'
  for (let i = 2; ids.has(id); i++) id = 'final-verify-' + i
  return id
}

export function prepareFinalPlan(input, agents = {}) {
  // Keep the normalizer's precise errors for malformed/empty manifests. Never
  // make an empty plan look like a valid one-ticket run by adding a verifier.
  if (!Array.isArray(input?.tickets) || !input.tickets.length) return input
  if (input.fast !== undefined && typeof input.fast !== 'boolean')
    throw new TypeError('manifest.fast must be a boolean')
  const { final_verification, ...manifest } = input
  if (manifest.finalVerification !== undefined && final_verification !== undefined)
    throw new TypeError('Use only one of final_verification and finalVerification')
  const policy =
    manifest.finalVerification ??
    final_verification ??
    (manifest.fast ? { mode: 'skip', reason: 'fast mode (/dag fast)' } : { mode: 'required' })
  if (!['required', 'skip'].includes(policy.mode))
    throw new TypeError('final_verification.mode must be required or skip')
  const tickets = [...manifest.tickets]
  const referenced = new Set()
  for (const ticket of tickets) {
    if (!ticket || !Array.isArray(deps(ticket))) throw new TypeError('Each ticket needs a valid dependency list')
    for (const dep of deps(ticket)) referenced.add(dep)
  }
  const finals = new Set()
  for (const ticket of tickets) {
    if (ticket.finalVerifier !== undefined && ticket.final_verifier !== undefined)
      throw new TypeError(ticket.id + ': use only one of final_verifier and finalVerifier')
    const explicit = ticket.finalVerifier ?? ticket.final_verifier
    if (explicit !== undefined && typeof explicit !== 'boolean')
      throw new TypeError(ticket.id + ': final_verifier must be a boolean')
    if (explicit && referenced.has(ticket.id))
      throw new Error(ticket.id + ': a final verifier must be terminal; move dependent work before it')
    // A regular tester may need to commit an acceptance script, publish
    // artifacts or unblock dependent work. Its preset alone must not take
    // those deliverables away by switching to an evidence-only checkout.
    const writes = ticket.files?.length || ticket.produces?.length
    if (explicit && writes) throw new Error(ticket.id + ': a final verifier cannot declare files or produces')
    if (explicit ?? (ticket.agent === 'verifier' && !writes && !referenced.has(ticket.id))) {
      assertFinalVerifierKind(ticket)
      finals.add(ticket)
    }
  }
  if (policy.mode === 'skip') {
    if (finals.size) throw new Error('Cannot both request final verifier tickets and skip final verification')
    if (typeof policy.reason !== 'string' || !policy.reason.trim())
      throw new TypeError('Skipping final verification requires an explicit reason')
    return { ...manifest, finalVerification: { mode: 'skip', reason: policy.reason.trim() } }
  }
  if (!finals.size) {
    const ticket = {
      id: nextId(tickets), title: '独立终验',
      prompt: 'Verify the final candidate independently. Check actual behavior, or review the content for documentation-only work. Report observed evidence and missing requirements; do not edit or commit.',
    }
    finals.add(ticket)
    tickets.push(ticket)
  }

  // Keep every declared edge and add only missing implementation tips. Late
  // additions and repairs are also fenced by the runtime, not this static graph.
  const work = tickets.filter(t => !finals.has(t))
  const covered = new Set(work.flatMap(deps))
  const tips = work.filter(t => !covered.has(t.id)).map(t => t.id)
  manifest.tickets = tickets.map(ticket => {
    if (!finals.has(ticket)) return ticket
    const { final_verifier, depends_on, ...result } = ticket
    const existing = deps(ticket)
    result.finalVerifier = true
    result.dependsOn = [...existing, ...tips.filter(id => !existing.includes(id))]
    if (!result.agent && Object.hasOwn(agents, 'verifier')) result.agent = 'verifier'
    if (result.acceptance === undefined || (Array.isArray(result.acceptance) && !result.acceptance.length))
      result.acceptance = [defaultCriterion]
    return result
  })
  return { ...manifest, finalVerification: { mode: 'required' } }
}
