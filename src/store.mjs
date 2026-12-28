import { sqliteTransaction } from './sqlite-transaction.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { formatRoute, normalizeFallbackModels } from './agents.mjs'
import { assertFinalVerifierKind, AUTO_READ_ONLY_AGENT_KINDS, compileGlob, inferTicketKind, isReadOnlyTicket, READ_ONLY_KINDS } from './selection.mjs'
import { decodeWorkerReport, normalizeWorkerReport, parseWorkerOutcome, WORKER_OUTCOMES, WORKER_REPORT_LIMIT } from './handoffs.mjs'
import { readWorkerLifecycles } from './lifecycle.mjs'
import { dispatchForTicket, dispatchIdentity, dispatchPhases, latestDispatches } from './dispatch.mjs'
import { TicketMailbox } from './mailbox.mjs'
import { normalizeSpecSnapshot } from './spec-snapshot.mjs'
import { artifactId, artifactRunLimit } from './artifacts.mjs'
import { normalizeContextInputs } from './context-inputs.mjs'
import { estimate, normalizePrices, normalizeUsage, usageSummary, validCostMicros } from './usage-ledger.mjs'
import {
  candidateKey, finalCriteria, parseVerifierReceipt, readFinalChecks, readFinalVerification,
} from './final-verification.mjs'
import { normalizeReviewGate, reviewCandidate } from './review-gate.mjs'
import { DELIVERY_FALLBACKS, DELIVERY_MODES, PR_PROVIDERS } from './delivery.mjs'
import { effectiveSupersessions } from './run-diagnostics.mjs'

export {
  AUTO_READ_ONLY_AGENT_KINDS,
  DELIVERY_MODES,
  PR_PROVIDERS,
  inferTicketKind,
  isReadOnlyTicket,
  READ_ONLY_KINDS,
  WORKER_OUTCOMES,
  parseWorkerOutcome,
}
export const READ_ONLY_REPORT_ARTIFACT = 'report.md'
export const READ_ONLY_REPORT_LIMIT = 64 * 1024
const CODE_KINDS = Object.freeze(new Set(['code', 'coding', 'implementation', 'work']))
const MAX_FANOUT_MODELS = 32

/** Whether a ticket uses the verifier/acceptance role. */
export function isVerifierTicket(ticket) {
  return ticket?.agent === 'verifier'
}

/**
 * Re-evaluate automatic read-only kind inference when an omitted or inferred
 * ticket's owner changes at plan approval (including cloneOf siblings).
 * Explicit kinds (`Boolean(oldTicket?.kind) && !oldTicket?.kindInferred`) are never overwritten.
 */
export function reconcileInferredKind(oldTicket, nextTicket) {
  if (nextTicket.finalVerifier ?? nextTicket.final_verifier) assertFinalVerifierKind(nextTicket)
  if (oldTicket?.kind && !oldTicket?.kindInferred) return nextTicket
  const inferred = inferTicketKind({
    ...nextTicket,
    kind: oldTicket?.kind,
    kindInferred: Boolean(oldTicket?.kindInferred),
  })
  const out = { ...nextTicket }
  if (inferred.kindInferred && inferred.kind) {
    out.kind = inferred.kind
    out.kindInferred = true
  } else {
    delete out.kind
    delete out.kindInferred
    if (oldTicket?.kindInferred && Array.isArray(out.produces)) {
      const filtered = out.produces.filter((p) => (typeof p === 'string' ? p : p?.name) !== READ_ONLY_REPORT_ARTIFACT)
      if (filtered.length) out.produces = filtered
      else delete out.produces
    }
  }
  return out
}

/** Tickets permitted to complete without a Git commit when declaring `no_changes`. */
export function allowsNoChangesCompletion(ticket) {
  return !ticket?.finalVerifier && (isReadOnlyTicket(ticket) || isVerifierTicket(ticket))
}

// Only an explicit owner receipt resolves a cancelled leaf for completion.
export function readSupersessions(db) {
  const out = new Map()
  for (const { ticketId, details } of db.prepare(
    "SELECT e.ticketId,e.details FROM events e JOIN tickets t ON t.id=e.ticketId AND t.attempt=e.attempt WHERE e.type='ticket_superseded' AND t.status='CANCELLED' ORDER BY e.rowid",
  ).all()) {
    try {
      out.set(ticketId, JSON.parse(details))
    } catch {
      // Fail closed on corrupted receipt JSON so it cannot satisfy completion or mask an invalid latest record.
      out.set(ticketId, null)
    }
  }
  return out
}

function sameDispatch(run, ticket, identity) {
  return identity && identity.runId === run?.runId && identity.ticketId === ticket.id &&
    identity.attempt === ticket.attempt && identity.childId === ticket.childId &&
    identity.lease === ticket.lease && ticket.lease !== null
}

/**
 * The raw ledger arrays that decide what a plan approves: the run row, every
 * ticket definition, the dependency edges, the dag_add batches and the approval
 * records. Kept in one place so the coordinator's ledger digest, the plan
 * revision and the read-only dashboard all hash the same rows.
 */
export function ledgerSnapshot({ run, tickets, dependencies, appended, approvals }) {
  return {
    run: [run.runId, run.repo, run.ref, run.baseSha, run.parentId, run.policyHash, run.manifest],
    tickets: tickets.map((t) => [t.id, t.position, t.definition]),
    dependencies: dependencies.map((d) => [d.ticketId, d.upstream]),
    appended: appended.map((a) => [a.ticketId, a.batch, a.definition, a.policyHash, a.createdAt]),
    approvals: approvals.map((a) => a.details),
  }
}

// The preset fields approval resolves for a ticket right now: the preset named
// by its definition, resolved from the live settings, or the copy frozen at
// dag_run when that preset has since been removed (approve's own fallback). A
// settings edit that changes any of these must change the plan revision, so a
// review of the old preset cannot be approved as if nothing changed.
function effectivePreset(ticket, agents) {
  let definition = ticket?.definition
  if (typeof definition === 'string') {
    try {
      definition = JSON.parse(definition)
    } catch {
      return null
    }
  }
  const agent = definition?.agent
  if (typeof agent !== 'string' || !agent) return null
  if (agents && Object.hasOwn(agents, agent)) return agentSpec(agents, agent)
  const frozen = definition.agentSpec
  return frozen && typeof frozen === 'object' && !Array.isArray(frozen) ? frozen : {}
}

/**
 * The opaque revision the plan review carries for a staged run. It covers every
 * ledger field that decides what the user is approving: each ticket definition,
 * the effective preset fields approval would freeze for that ticket now, the
 * dependency edges, the dag_add batches and their frozen commands, the
 * submission (manifest, which holds the command registry) and the approval
 * records. A stale approval names an older revision.
 *
 * Both the live coordinator (RunStore.revision) and the read-only dashboard
 * (readLedger) build the same digest from raw ledger rows so a refresh shows the
 * exact revision the coordinator checks in its serial region.
 */
export function planRevision({ run, tickets, dependencies, appended, approvals, agents = {} }) {
  const snapshot = ledgerSnapshot({ run, tickets, dependencies, appended, approvals })
  return createHash('sha256')
    .update(
      JSON.stringify([
        run.mode,
        snapshot.run,
        tickets.map((t, i) => [...snapshot.tickets[i], effectivePreset(t, agents)]),
        snapshot.dependencies,
        snapshot.appended,
        snapshot.approvals,
      ]),
    )
    .digest('hex')
}

/**
 * Run the ledger integrity queries against any open connection, so the writer
 * (RunStore.integrity) and the read-only dashboard (readLedger) read the same
 * rows instead of keeping two copies that can drift.
 */
export function readIntegrity(db) {
  const hasAppended = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='appended'").get(),
  )
  return {
    run: db
      .prepare('SELECT runId,repo,ref,baseSha,manifest,parentId,policyHash,mode FROM run WHERE singleton=1')
      .get(),
    tickets: db.prepare('SELECT id,position,definition FROM tickets ORDER BY position').all(),
    dependencies: db.prepare('SELECT ticketId,upstream FROM dependencies ORDER BY ticketId,upstream').all(),
    appended: hasAppended
      ? db.prepare('SELECT ticketId,batch,definition,policyHash,createdAt FROM appended ORDER BY batch,rowid').all()
      : [],
    approvals: db.prepare("SELECT details FROM events WHERE type='run_approved' ORDER BY rowid").all(),
  }
}

export const STATUSES = Object.freeze([
  'PENDING',
  'RUNNING',
  'SUBMITTED',
  'PUBLISHING',
  'INTEGRATED',
  'REJECTED',
  'BLOCKED',
  'NEEDS_ATTENTION',
  'CANCELLED',
])
export const RETRYABLE_STATUSES = Object.freeze(new Set(['NEEDS_ATTENTION', 'REJECTED', 'BLOCKED']))
export const OUTCOME_STATUS_MAP = Object.freeze({ failed: 'REJECTED', blocked: 'BLOCKED' })
export const STATUS_LABELS = Object.freeze({
  PENDING: '待执行',
  RUNNING: '执行中',
  SUBMITTED: '已提交',
  PUBLISHING: '合并中',
  INTEGRATED: '已完成',
  REJECTED: '验收未通过',
  BLOCKED: '已受阻',
  NEEDS_ATTENTION: '执行异常',
  CANCELLED: '已取消',
})
const STATES_SQL = STATUSES.map((s) => "'" + s + "'").join(', ')
// staged: created but waiting for the user's approval; nothing is dispatched.
const MODES = new Set(['staged', 'active', 'paused', 'cancelled'])
const EDITABLE = new Set(['sourceSha', 'landedSha', 'message', 'childId', 'path', 'branch', 'baseSha'])
// claim, retry, intent and finish have additional invariants. Those transitions
// are not available through the generic CAS.
const MOVES = {
  PENDING: ['NEEDS_ATTENTION', 'CANCELLED'],
  RUNNING: ['PENDING', 'SUBMITTED', 'NEEDS_ATTENTION', 'REJECTED', 'BLOCKED', 'CANCELLED'],
  SUBMITTED: ['NEEDS_ATTENTION', 'CANCELLED'],
  PUBLISHING: ['SUBMITTED', 'NEEDS_ATTENTION'],
  NEEDS_ATTENTION: ['SUBMITTED', 'CANCELLED'],
  REJECTED: ['CANCELLED'],
  BLOCKED: ['CANCELLED'],
}

function record(value, field) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(field + ' must be an object')
  return value
}

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0'))
    throw new TypeError(field + ' must be non-empty text')
  return value
}

const RESERVED_TICKET_IDS = Object.freeze(new Set(['captain']))

function assertTicketIdAllowed(id, field = 'ticket ID') {
  if (typeof id === 'string' && RESERVED_TICKET_IDS.has(id.toLowerCase())) {
    throw new TypeError(
      field + ' "' + id + '" is reserved for the mailbox captain recipient (case-insensitive); choose another ticket ID',
    )
  }
  return id
}

function safeId(value, field) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) ||
    value.includes('..') ||
    value.endsWith('.') ||
    value.toLowerCase().endsWith('.lock') ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(value)
  ) {
    throw new TypeError(field + ' is not a safe ID')
  }
  return value
}

function safeTicketId(value, field) {
  return assertTicketIdAllowed(safeId(value, field), field)
}

function gitRef(value) {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(value) ||
    value.includes('..') ||
    (value.startsWith('refs/') && !value.startsWith('refs/heads/')) ||
    value
      .split('/')
      .some(
        (part) => !part || part.startsWith('.') || part.endsWith('.') || part.toLowerCase().endsWith('.lock'),
      )
  ) {
    throw new TypeError('baseRef must be a branch/ref name or commit ID')
  }
  return value
}

function strings(value, field, validator = text) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError(field + ' must be an array')
  const list = value.map((item) => validator(item, field))
  if (new Set(list).size !== list.length) throw new TypeError(field + ' has duplicate entries')
  return list
}

// A ticket's declared files: repository-relative globs in selection.mjs syntax.
function fileGlob(value, field) {
  text(value, field)
  const parts = value.split('/')
  if (value.startsWith('/') || value.includes('\\') || parts.some((p) => p === '' || p === '.' || p === '..'))
    throw new TypeError(field + ' must hold repository-relative paths or globs: ' + value)
  try {
    compileGlob(value)
  } catch (err) {
    if (err instanceof TypeError && /at most \d+ characters/.test(err.message)) {
      const shown = value.length > 40 ? value.slice(0, 40) + '…' : value
      throw new TypeError(field + ': ' + err.message + ' (' + shown + ')')
    }
    throw err
  }
  return value
}

function commandExists(registry, name) {
  if (!Object.hasOwn(registry, name)) throw new TypeError('unknown verification check: ' + name)
  argvList(registry[name], name)
}

function argvList(commands, name) {
  if (
    !Array.isArray(commands) ||
    commands.length === 0 ||
    commands.some(
      (argv) =>
        !Array.isArray(argv) ||
        !argv.length ||
        typeof argv[0] !== 'string' ||
        !argv[0].trim() ||
        argv.some((arg) => typeof arg !== 'string' || arg.includes('\0')),
    )
  ) {
    throw new TypeError('check registry entry must be a non-empty list of argv arrays: ' + name)
  }
}

// The resolved preset is stored with the ticket, so later profile edits cannot
// change a run's instructions or model route. Empty fields are omitted.
export function agentSpec(registry, name) {
  if (!Object.hasOwn(registry, name)) throw new TypeError('unknown agent preset: ' + name)
  const preset = record(registry[name], 'agent preset ' + name)
  const spec = {}
  for (const field of ['instructions', 'provider', 'model', 'reasoningEffort']) {
    const value = preset[field] ?? ''
    if (typeof value !== 'string') throw new TypeError('agent preset ' + name + '.' + field + ' must be a string')
    if (value.trim()) spec[field] = value.trim()
  }
  if ((spec.provider || spec.reasoningEffort) && !spec.model)
    throw new TypeError('agent preset ' + name + ' sets a provider or reasoning effort without a model')
  const fallbackModels = normalizeFallbackModels(preset.fallbackModels, 'agent preset ' + name)
  if (fallbackModels.length) spec.fallbackModels = fallbackModels
  return spec
}

// Where dag_import found the ticket; a GitHub source lets the run report back
// on that issue. Only these exact shapes are kept.
function trackerSource(value, field) {
  record(value, field)
  if (value.kind === 'github') {
    if (typeof value.repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value.repo))
      throw new TypeError(field + '.repo must look like owner/name')
    if (!Number.isSafeInteger(value.number) || value.number < 1)
      throw new TypeError(field + '.number must be an issue number')
    const source = { kind: 'github', repo: value.repo, number: value.number }
    if (value.url !== undefined) source.url = text(value.url, field + '.url')
    return source
  }
  if (value.kind === 'local') return { kind: 'local', path: text(value.path, field + '.path') }
  throw new TypeError(field + '.kind must be github or local')
}

function normalizeRoute(raw, field) {
  record(raw, field)
  const route = {}
  const reasoning = raw.reasoningEffort ?? raw.reasoning_effort
  for (const [key, value] of [
    ['provider', raw.provider],
    ['model', raw.model],
    ['reasoningEffort', reasoning],
  ]) {
    if (value !== undefined && value !== null) {
      if (typeof value !== 'string') throw new TypeError(field + '.' + key + ' must be a string')
      if (value.trim()) route[key] = value.trim()
    }
  }
  if (!route.model) throw new TypeError(field + ' must set a model')
  return route
}

function mergeRouteSpec(baseSpec, route) {
  const spec = {}
  if (baseSpec?.instructions) spec.instructions = baseSpec.instructions
  if (route.provider) spec.provider = route.provider
  spec.model = route.model
  if (route.reasoningEffort) spec.reasoningEffort = route.reasoningEffort
  if (baseSpec?.fallbackModels?.length) spec.fallbackModels = baseSpec.fallbackModels
  return spec
}

function expandDepList(deps, expansionMap) {
  if (!expansionMap.size || !deps.length) return deps
  const out = []
  const seen = new Set()
  for (const dep of deps) {
    const targets = expansionMap.get(dep) ?? [dep]
    for (const target of targets) {
      if (!seen.has(target)) {
        seen.add(target)
        out.push(target)
      }
    }
  }
  return out
}

function expandRawContextInputs(raw, expansionMap) {
  if (raw === undefined || !expansionMap.size) return raw
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.inputs)) return raw
  const expanded = []
  const seen = new Set()
  for (const entry of raw.inputs) {
    if (entry && typeof entry === 'object' && typeof entry.ticketId === 'string' && expansionMap.has(entry.ticketId)) {
      for (const targetId of expansionMap.get(entry.ticketId)) {
        const key = JSON.stringify([targetId, entry.kind, entry.kind === 'artifact' ? entry.name : null])
        if (!seen.has(key)) {
          seen.add(key)
          expanded.push({ ...entry, ticketId: targetId })
        }
      }
    } else {
      const key =
        entry && typeof entry === 'object'
          ? JSON.stringify([entry.ticketId, entry.kind, entry.kind === 'artifact' ? entry.name : null])
          : null
      if (key === null || !seen.has(key)) {
        if (key !== null) seen.add(key)
        expanded.push(entry)
      }
    }
  }
  return { ...raw, inputs: expanded }
}

function buildReadOnlyReportArtifact(detail) {
  if (typeof detail !== 'string') return null
  const clean = detail.replace(/\u0000/g, '').trim()
  if (!clean) return null
  let bytes = Buffer.from(clean, 'utf8')
  if (bytes.length > READ_ONLY_REPORT_LIMIT) {
    let end = READ_ONLY_REPORT_LIMIT
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
    bytes = bytes.subarray(0, end)
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
    name: READ_ONLY_REPORT_ARTIFACT,
    relativePath: READ_ONLY_REPORT_ARTIFACT,
    mediaType: 'text/markdown',
    sha256,
    size: bytes.length,
    bytes,
  }
}

function ticketProduces(ticket) {
  const list = ticket.produces ?? []
  return isReadOnlyTicket(ticket) && !list.includes(READ_ONLY_REPORT_ARTIFACT)
    ? [...list, READ_ONLY_REPORT_ARTIFACT]
    : list
}

// Each ticket's own fields; IDs must differ case-insensitively within the list.
// Supports optional per-ticket `route` overrides and declarative `models` fan-out.
// Declarative auto-superseding (`supersedes` + `supersede_reason`/`supersedeReason`)
// is allowed only in `dag_add` (`allowSupersedes: true`), never in `dag_run`,
// `finalVerifier`, or `models` fan-out, and is omitted from normalized JSON when unset.
function normalizeTickets(list, checkRegistry, agentRegistry, { allowSupersedes = false } = {}) {
  if (!Array.isArray(list) || !list.length) throw new TypeError('tickets must be a non-empty array')
  const rawNames = new Set()
  const finalNames = new Set()
  const fanoutMap = new Map()
  const drafts = []

  const registerFinalId = (id) => {
    const key = id.toLowerCase()
    if (finalNames.has(key)) throw new TypeError('duplicate ticket ID (case-insensitive): ' + id)
    finalNames.add(key)
  }

  for (const raw of list) {
    record(raw, 'ticket')
    const origId = safeTicketId(raw.id, 'ticket ID')
    const rawKey = origId.toLowerCase()
    if (rawNames.has(rawKey)) throw new TypeError('duplicate ticket ID (case-insensitive): ' + origId)
    rawNames.add(rawKey)
    let explicitKind
    if (raw.kind !== undefined) {
      if (typeof raw.kind !== 'string') {
        throw new TypeError(
          origId +
            ': unsupported ticket kind ' +
            raw.kind +
            ' (supported kinds: code, coding, implementation, work, readonly, read-only, review, audit, explore)',
        )
      }
      const trimmedKind = raw.kind.trim()
      if (trimmedKind) {
        const lowerKind = trimmedKind.toLowerCase()
        if (!CODE_KINDS.has(lowerKind) && !READ_ONLY_KINDS.has(lowerKind)) {
          throw new TypeError(
            origId +
              ': unsupported ticket kind ' +
              raw.kind +
              ' (supported kinds: code, coding, implementation, work, readonly, read-only, review, audit, explore)',
          )
        }
        explicitKind = lowerKind
      }
    }
    const title = text(raw.title, origId + '.title')
    const prompt = text(raw.prompt ?? raw.description ?? title, origId + '.prompt')
    const dependsOn = strings(raw.dependsOn ?? raw.depends_on, origId + '.dependsOn', safeId)
    // Optional: an empty list means no check of the ticket's own; checks of tickets
    // already integrated still run on its candidate.
    const verify = strings(raw.verify, origId + '.verify', safeId)
    verify.forEach((name) => commandExists(checkRegistry, name))
    if (explicitKind && !raw.kindInferred && isReadOnlyTicket(explicitKind) && verify.length > 0) {
      throw new TypeError(origId + ': read-only ticket (' + explicitKind + ') cannot declare verify checks')
    }
    const acceptance = strings(raw.acceptance, origId + '.acceptance')
    const final = raw.finalVerifier ?? raw.final_verifier
    if (final !== undefined && typeof final !== 'boolean') throw new TypeError(origId + ': invalid final_verifier flag')
    if (final) assertFinalVerifierKind(raw)
    if (final && !acceptance.length) throw new TypeError(origId + ': a final verifier needs acceptance criteria')
    const files = strings(raw.files, origId + '.files', fileGlob)
    const produces = raw.produces !== undefined ? strings(raw.produces, origId + '.produces') : undefined
    if (final && (files.length || produces?.length))
      throw new TypeError(origId + ': a final verifier cannot declare files or produces')
    const consumes = raw.consumes !== undefined ? strings(raw.consumes, origId + '.consumes') : undefined
    const source = raw.source !== undefined ? trackerSource(raw.source, origId + '.source') : undefined
    const rawContextInputs = raw.contextInputs ?? raw.context_inputs
    const hasSupersedes = raw.supersedes !== undefined
    const hasSnakeReason = raw.supersede_reason !== undefined
    const hasCamelReason = raw.supersedeReason !== undefined
    if (!allowSupersedes && (hasSupersedes || hasSnakeReason || hasCamelReason)) {
      throw new TypeError(origId + ': supersedes and supersede_reason are only allowed in dag_add')
    }
    if (hasSnakeReason && hasCamelReason) {
      throw new TypeError(origId + ': cannot specify both supersede_reason and supersedeReason')
    }
    let supersedes
    if (hasSupersedes) {
      if (!Array.isArray(raw.supersedes)) throw new TypeError(origId + '.supersedes must be an array')
      const unique = [...new Set(raw.supersedes.map((item) => safeId(item, origId + '.supersedes')))]
      if (!unique.length) throw new TypeError(origId + '.supersedes must be a non-empty array')
      supersedes = unique
    }
    const rawSupersedeReason = hasCamelReason ? raw.supersedeReason : raw.supersede_reason
    let supersedeReason
    if (rawSupersedeReason !== undefined) {
      if (!supersedes) throw new TypeError(origId + ': supersede_reason requires non-empty supersedes')
      if (typeof rawSupersedeReason !== 'string' || rawSupersedeReason.includes('\0'))
        throw new TypeError(origId + '.supersedeReason must be a string of 1 to 2000 characters')
      const trimmed = rawSupersedeReason.trim()
      if (!trimmed || trimmed.length > 2000)
        throw new TypeError(origId + '.supersedeReason must be 1 to 2000 characters')
      supersedeReason = trimmed
    }
    if (supersedes && final) {
      throw new TypeError(origId + ': a final verifier cannot declare supersedes')
    }
    if (supersedes && raw.models !== undefined) {
      throw new TypeError(origId + ': supersedes cannot be combined with models fan-out')
    }

    if (raw.models !== undefined) {
      if (raw.route !== undefined) throw new TypeError(origId + ': cannot specify both route and models')
      if (!Array.isArray(raw.models) || raw.models.length === 0)
        throw new TypeError(origId + '.models must be a non-empty array')
      if (raw.models.length > MAX_FANOUT_MODELS)
        throw new RangeError(origId + '.models supports at most ' + MAX_FANOUT_MODELS + ' entries')
      const parentAgent = raw.agent !== undefined ? safeId(raw.agent, origId + '.agent') : undefined
      const siblingIds = []
      for (const [index, entry] of raw.models.entries()) {
        const entryField = origId + '.models[' + index + ']'
        record(entry, entryField)
        const defaultSuffix = '-' + (index + 1)
        const siblingId =
          entry.id !== undefined
            ? safeTicketId(entry.id, entryField + '.id')
            : safeTicketId(origId.slice(0, Math.max(1, 80 - defaultSuffix.length)) + defaultSuffix, entryField + '.id')
        registerFinalId(siblingId)
        const entryAgent = entry.agent !== undefined ? safeId(entry.agent, siblingId + '.agent') : parentAgent
        const baseSpec = entryAgent !== undefined ? agentSpec(agentRegistry, entryAgent) : null
        const hasRouteField =
          entry.provider !== undefined ||
          entry.model !== undefined ||
          entry.reasoningEffort !== undefined ||
          entry.reasoning_effort !== undefined
        const route = hasRouteField || entryAgent === undefined ? normalizeRoute(entry, entryField) : undefined
        const spec = route ? mergeRouteSpec(baseSpec, route) : baseSpec ? { ...baseSpec } : undefined
        const instanceLabel =
          entry.label !== undefined
            ? text(entry.label, entryField + '.label').trim()
            : route
              ? formatRoute(route)
              : baseSpec?.model
                ? formatRoute(baseSpec)
                : (entryAgent ?? '#' + (index + 1))
        const inferred = inferTicketKind({
          kind: explicitKind,
          kindInferred: raw.kindInferred === true,
          finalVerifier: Boolean(final),
          files,
          produces,
          verify,
          agent: entryAgent,
        })
        if (isReadOnlyTicket(inferred) && verify.length > 0) {
          throw new TypeError(siblingId + ': read-only ticket (' + inferred.kind + ') cannot declare verify checks')
        }
        siblingIds.push(siblingId)
        drafts.push({
          base: {
            id: siblingId,
            title,
            prompt,
            dependsOn: [...dependsOn],
            verify: [...verify],
            acceptance: [...acceptance],
            ...(final && { finalVerifier: true }),
            ...(inferred.kind !== undefined && { kind: inferred.kind }),
            ...(inferred.kindInferred && { kindInferred: true }),
            ...(files.length && { files: [...files] }),
            ...(produces !== undefined && { produces: [...produces] }),
            ...(consumes !== undefined && { consumes: [...consumes] }),
          },
          tail: {
            ...(entryAgent !== undefined && { agent: entryAgent }),
            ...(route !== undefined && { route }),
            ...(spec !== undefined && { agentSpec: spec }),
            fanoutFrom: origId,
            instanceLabel,
            ...(source !== undefined && { source: { ...source } }),
          },
          rawContextInputs,
        })
      }
      fanoutMap.set(origId, siblingIds)
      continue
    }

    registerFinalId(origId)
    let agent
    let baseSpec = null
    if (raw.agent !== undefined) {
      agent = safeId(raw.agent, origId + '.agent')
      baseSpec = agentSpec(agentRegistry, agent)
    }
    let route
    let spec
    if (raw.route !== undefined) {
      route = normalizeRoute(raw.route, origId + '.route')
      spec = mergeRouteSpec(baseSpec, route)
    } else if (baseSpec !== null) {
      spec = baseSpec
    }
    const fanoutFrom = raw.fanoutFrom !== undefined ? safeId(raw.fanoutFrom, origId + '.fanoutFrom') : undefined
    const instanceLabel =
      raw.instanceLabel !== undefined ? text(raw.instanceLabel, origId + '.instanceLabel').trim() : undefined
    const inferred = inferTicketKind({
      kind: explicitKind,
      kindInferred: raw.kindInferred === true,
      finalVerifier: Boolean(final),
      files,
      produces,
      verify,
      agent,
    })
    if (isReadOnlyTicket(inferred) && verify.length > 0) {
      throw new TypeError(origId + ': read-only ticket (' + inferred.kind + ') cannot declare verify checks')
    }

    drafts.push({
      base: {
        id: origId,
        title,
        prompt,
        dependsOn,
        verify,
        acceptance,
        ...(final && { finalVerifier: true }),
        ...(inferred.kind !== undefined && { kind: inferred.kind }),
        ...(inferred.kindInferred && { kindInferred: true }),
        // Kept only when non-empty, so a manifest without files keeps its exact JSON and run identity.
        ...(files.length && { files }),
        ...(produces !== undefined && { produces }),
        ...(consumes !== undefined && { consumes }),
        ...(supersedes !== undefined && { supersedes }),
        ...(supersedeReason !== undefined && { supersedeReason }),
      },
      tail: {
        ...(agent !== undefined && { agent }),
        ...(route !== undefined && { route }),
        ...(spec !== undefined && { agentSpec: spec }),
        ...(fanoutFrom !== undefined && { fanoutFrom }),
        ...(instanceLabel !== undefined && { instanceLabel }),
        ...(source !== undefined && { source }),
      },
      rawContextInputs,
    })
  }

  return drafts.map(({ base, tail, rawContextInputs }) => {
    const ticket = { ...base, dependsOn: expandDepList(base.dependsOn, fanoutMap) }
    const contextInputs = normalizeContextInputs(expandRawContextInputs(rawContextInputs, fanoutMap), ticket)
    if (contextInputs) ticket.contextInputs = contextInputs
    return { ...ticket, ...tail }
  })
}

// Dependencies must name listed tickets without a cycle, and every consumed
// artifact must come from a dependency or an external input. User-declared
// `produces` propagate transitively (runtime dag_artifact/evidence expose only
// direct dependsOn); implicit `report.md` from read-only tickets is scoped to
// direct dependsOn only, matching runtime access rules.
function checkGraph(tickets, externalInputs) {
  const byId = new Map(tickets.map((t) => [t.id, t]))
  const downstream = new Map(tickets.map((t) => [t.id, []]))
  const remaining = new Map(tickets.map((t) => [t.id, t.dependsOn.length]))
  for (const ticket of tickets) {
    for (const dep of ticket.dependsOn) {
      if (!byId.has(dep)) throw new TypeError(ticket.id + ': unknown dependency ' + dep)
      if (byId.get(dep).finalVerifier)
        throw new TypeError(ticket.id + ': cannot depend on a final verifier; depend on the implementation instead')
      downstream.get(dep).push(ticket.id)
    }
    for (const input of ticket.contextInputs?.inputs ?? []) {
      const producer = byId.get(input.ticketId)
      if (input.kind === 'artifact' && (!producer || !ticketProduces(producer).includes(input.name)))
        throw new TypeError(ticket.id + ': artifact is not declared by the selected dependency: ' + input.name)
    }
  }
  // A topological walk carries the transitive set of explicitly declared
  // artifacts; implicit read-only report.md is added only for direct dependents.
  const ready = tickets.filter((t) => !t.dependsOn.length).map((t) => t.id)
  const declaredAt = new Map()
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index]
    const ticket = byId.get(id)
    const declared = new Set(externalInputs)
    let hasDirectReadOnlyReport = false
    for (const dep of ticket.dependsOn) {
      for (const artifact of declaredAt.get(dep)) declared.add(artifact)
      if (isReadOnlyTicket(byId.get(dep))) hasDirectReadOnlyReport = true
    }
    for (const artifact of ticket.consumes ?? []) {
      const available = declared.has(artifact) || (artifact === READ_ONLY_REPORT_ARTIFACT && hasDirectReadOnlyReport)
      if (!available)
        throw new TypeError(id + ': no declared dependency or external input produces ' + artifact)
    }
    for (const artifact of ticket.produces ?? []) declared.add(artifact)
    declaredAt.set(id, declared)
    for (const next of downstream.get(id)) {
      const count = remaining.get(next) - 1
      remaining.set(next, count)
      if (count === 0) ready.push(next)
    }
  }
  if (ready.length !== tickets.length) throw new TypeError('ticket dependency cycle')
}

/**
 * Latest worker_verify_finished per ticket, without the output tail. Shared by
 * RunStore and the read-only dashboard so both show the same result.
 * @param db - an open DatabaseSync on a run ledger.
 */
export function latestWorkerResults(db) {
  const out = new Map()
  for (const row of db
    .prepare("SELECT ticketId,details FROM events WHERE type='worker_verify_finished' AND ticketId IS NOT NULL ORDER BY rowid")
    .all()) {
    const { sourceSha, coveredTip, ok, failed } = JSON.parse(row.details)
    out.set(row.ticketId, { sourceSha, coveredTip: coveredTip ?? null, ok: ok === true, failed: failed ?? [] })
  }
  return out
}

/**
 * Latest files_undeclared per ticket: { sourceSha, files }. Shared by RunStore
 * and the read-only dashboard so both show the same result.
 */
export function latestUndeclared(db) {
  const out = new Map()
  for (const row of db
    .prepare("SELECT ticketId,details FROM events WHERE type='files_undeclared' AND ticketId IS NOT NULL ORDER BY rowid")
    .all()) {
    // A diagnostic row that does not parse is skipped, never fatal to the snapshot.
    let details
    try {
      details = JSON.parse(row.details)
    } catch {
      continue
    }
    const { sourceSha, files } = details ?? {}
    out.set(row.ticketId, { sourceSha, files: Array.isArray(files) ? files : [] })
  }
  return out
}

/** The route frozen in the ticket definition, never rewritten by runtime fallback. */
export function approvedRouteOf(spec = {}) {
  return {
    provider: spec?.provider ?? '',
    model: spec?.model ?? '',
    reasoningEffort: spec?.reasoningEffort ?? '',
    ...(spec?.fallbackModels?.length && { fallbackModels: spec.fallbackModels }),
  }
}

function executionRoute(value) {
  record(value, 'model route')
  const route = {}
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    if (value[key] !== undefined && typeof value[key] !== 'string')
      throw new TypeError('model route.' + key + ' must be a string')
    route[key] = (value[key] ?? '').trim()
  }
  text(route.model, 'model route.model')
  return route
}

/**
 * The current attempt's actual model routes. Historical attempts remain in the
 * ledger, but cannot become the effective route of a replacement worker. Shared
 * by the coordinator and read-only dashboard, including after a host restart.
 */
export function latestModelRoutes(db) {
  const out = new Map()
  const rows = db.prepare(
    `SELECT e.id,e.ticketId,e.attempt,e.createdAt,e.details,t.childId,t.lease
     FROM events e JOIN tickets t ON t.id=e.ticketId AND t.attempt=e.attempt
     WHERE e.type='model_route_selected' ORDER BY e.rowid`,
  ).all()
  for (const row of rows) {
    try {
      const details = JSON.parse(row.details)
      if (details.childId !== row.childId || (row.lease !== null && details.lease !== row.lease)) continue
      const route = executionRoute(details.route)
      const entry = {
        eventId: row.id,
        attempt: row.attempt,
        childId: row.childId,
        createdAt: row.createdAt,
        phase: details.phase,
        route,
        from: details.from ?? null,
        reason: details.reason ?? '',
        skipped: details.skipped ?? [],
      }
      const history = out.get(row.ticketId)?.routeHistory ?? []
      history.push(entry)
      out.set(row.ticketId, { effectiveRoute: route, routeHistory: history })
    } catch {
      // An unreadable diagnostic must not hide the rest of a run's dashboard.
    }
  }
  return out
}

/** Three recent durable reports per ticket: current submission plus bounded history. */
export function latestWorkerReports(db) {
  const out = new Map()
  for (const event of db.prepare(`SELECT ticketId,attempt,createdAt,details FROM (
    SELECT ticketId,attempt,createdAt,details,
      row_number() OVER (PARTITION BY ticketId ORDER BY rowid DESC) AS recent
    FROM events WHERE type='worker_report' AND ticketId IS NOT NULL
  ) WHERE recent <= 3 ORDER BY ticketId,recent`).all()) {
    const report = decodeWorkerReport(event)
    if (report) out.set(event.ticketId, [...(out.get(event.ticketId) ?? []), report])
  }
  return out
}

/** Every integration mode the profile and manifest accept; the set is fixed so configs stay valid across builds. */
export const INTEGRATION_MODES = Object.freeze(['each', 'end', 'worker', 'worker-end', 'train'])
/** The modes this build can run; the rest are refused at dag_run instead of silently running as each. */
export const IMPLEMENTED_MODES = Object.freeze(new Set(['each', 'end', 'worker', 'worker-end', 'train']))
/** Modes whose lane runs only fast checks and whose run completes after one final full check. */
export const END_MODES = Object.freeze(new Set(['end', 'worker-end']))
/** Modes that check each submitted commit in a probe, in parallel and outside the integration lane. */
export const WORKER_MODES = Object.freeze(new Set(['worker', 'worker-end']))
const defaultFinalRepairs = 2
const defaultTrainSize = 4

/**
 * The integration settings a run froze into its manifest. A manifest without
 * the field (every run from before 0.16, and every default run) is each with
 * file selection off.
 */
export function integrationOf(manifest) {
  const frozen = manifest?.integration
  return {
    mode: typeof frozen?.mode === 'string' ? frozen.mode : 'each',
    selectChecksByFiles: frozen?.selectChecksByFiles === true,
  }
}

/** How many fix tickets a failed final check may append automatically; only end modes freeze it. */
export function maxFinalRepairsOf(manifest) {
  const value = manifest?.integration?.maxFinalRepairs
  return Number.isSafeInteger(value) && value >= 0 ? value : defaultFinalRepairs
}

/** How many submitted tickets one merge train takes at most; only train freezes it. */
export function trainSizeOf(manifest) {
  const value = manifest?.integration?.trainSize
  return Number.isSafeInteger(value) && value >= 1 ? value : defaultTrainSize
}

const isWorkerLimit = (value) => Number.isInteger(value) && value >= 1 && value <= 32

/**
 * Effective worker cap for one run. An omitted per-run limit (`null`/`undefined`)
 * follows the live global limit; an explicit `1..32` per-run limit only narrows it
 * and never exceeds the global limit. Returns `null` if neither is a valid `1..32` integer.
 */
export function effectiveWorkerLimit(runLimit, globalLimit) {
  const run = isWorkerLimit(runLimit) ? runLimit : null
  const global = isWorkerLimit(globalLimit) ? globalLimit : null
  if (run !== null && global !== null) return Math.min(global, run)
  return run ?? global
}

/**
 * Read a ledger's optional explicit per-run worker cap: the latest approval
 * override when recorded, else the manifest's explicit `maxWorkers`, or `null`
 * when omitted (meaning the run follows the live global cap).
 */
export function readWorkerLimit(db, manifestMaxWorkers) {
  const row = db
    .prepare("SELECT details FROM events WHERE type='run_approved' ORDER BY rowid DESC LIMIT 1")
    .get()
  const chosen = row ? JSON.parse(row.details).maxWorkers : undefined
  if (isWorkerLimit(chosen)) return chosen
  const planned = manifestMaxWorkers !== undefined
    ? manifestMaxWorkers
    : JSON.parse(db.prepare('SELECT manifest FROM run WHERE singleton=1').get()?.manifest ?? '{}').maxWorkers
  return isWorkerLimit(planned) ? planned : null
}

function integrationMode(value, field) {
  if (!INTEGRATION_MODES.includes(value))
    throw new TypeError(field + ' must be one of ' + INTEGRATION_MODES.join(', '))
  if (!IMPLEMENTED_MODES.has(value))
    throw new TypeError('integration mode ' + value + ' is not implemented in this build')
  return value
}

function parseDeliveryEntry(raw, field) {
  if (typeof raw === 'string') {
    if (!DELIVERY_MODES.includes(raw))
      throw new TypeError(field + ' must be one of ' + DELIVERY_MODES.join(', '))
    return { mode: raw }
  }
  record(raw, field)
  const hasCamel = raw.prProvider !== undefined
  const hasSnake = raw.pr_provider !== undefined
  if (hasCamel && hasSnake && raw.prProvider !== raw.pr_provider) {
    throw new TypeError(field + ' cannot specify conflicting prProvider and pr_provider')
  }
  const mode = raw.mode
  const prProvider = hasCamel ? raw.prProvider : raw.pr_provider
  const fallback = raw.fallback
  if (mode !== undefined && !DELIVERY_MODES.includes(mode))
    throw new TypeError('delivery.mode must be one of ' + DELIVERY_MODES.join(', '))
  if (prProvider !== undefined && !PR_PROVIDERS.includes(prProvider))
    throw new TypeError('delivery.prProvider must be one of ' + PR_PROVIDERS.join(', '))
  if (fallback !== undefined && !DELIVERY_FALLBACKS.includes(fallback))
    throw new TypeError('delivery.fallback must be one of ' + DELIVERY_FALLBACKS.join(', '))
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(prProvider !== undefined ? { prProvider } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
  }
}

function normalizeDelivery(input) {
  const aliases = [
    ['delivery', input.delivery],
    ['onCompleteDelivery', input.onCompleteDelivery],
    ['on_complete_delivery', input.on_complete_delivery],
  ].filter(([, value]) => value !== undefined)
  if (!aliases.length) return undefined
  let mode
  let modeSource
  let prProvider
  let providerSource
  let fallback
  let fallbackSource
  for (const [name, value] of aliases) {
    const parsed = parseDeliveryEntry(value, name)
    if (parsed.mode !== undefined) {
      if (mode !== undefined && mode !== parsed.mode) {
        throw new TypeError(
          'conflicting delivery mode between ' + modeSource + ' (' + mode + ') and ' + name + ' (' + parsed.mode + ')',
        )
      }
      mode = parsed.mode
      modeSource = name
    }
    if (parsed.prProvider !== undefined) {
      if (prProvider !== undefined && prProvider !== parsed.prProvider) {
        throw new TypeError(
          'conflicting delivery prProvider between ' +
            providerSource +
            ' (' +
            prProvider +
            ') and ' +
            name +
            ' (' +
            parsed.prProvider +
            ')',
        )
      }
      prProvider = parsed.prProvider
      providerSource = name
    }
    if (parsed.fallback !== undefined) {
      if (fallback !== undefined && fallback !== parsed.fallback) {
        throw new TypeError(
          'conflicting delivery fallback between ' +
            fallbackSource +
            ' (' +
            fallback +
            ') and ' +
            name +
            ' (' +
            parsed.fallback +
            ')',
        )
      }
      fallback = parsed.fallback
      fallbackSource = name
    }
  }
  if (mode === undefined && prProvider === undefined && fallback === undefined) return undefined
  return {
    ...(mode !== undefined ? { mode } : {}),
    ...(prProvider !== undefined ? { prProvider } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
  }
}

/**
 * Read a ledger's effective post-completion delivery config:
 * approval-time `deliveryMode` override (when chosen in Plan Review) > explicit manifest delivery > defaults ('manual'/'auto' fallback).
 */
export function readDeliveryConfig(db, manifestDelivery, defaults = {}) {
  const row = db
    .prepare("SELECT details FROM events WHERE type='run_approved' ORDER BY rowid DESC LIMIT 1")
    .get()
  const chosen = row ? JSON.parse(row.details).deliveryMode : undefined
  const base = manifestDelivery !== undefined
    ? manifestDelivery
    : JSON.parse(db.prepare('SELECT manifest FROM run WHERE singleton=1').get()?.manifest ?? '{}').delivery
  const defaultMode = DELIVERY_MODES.includes(defaults?.onCompleteDelivery) ? defaults.onCompleteDelivery : 'manual'
  const defaultProvider = PR_PROVIDERS.includes(defaults?.prProvider) ? defaults.prProvider : 'auto'
  const mode = DELIVERY_MODES.includes(chosen)
    ? chosen
    : DELIVERY_MODES.includes(base?.mode)
      ? base.mode
      : defaultMode
  const prProvider = PR_PROVIDERS.includes(base?.prProvider) ? base.prProvider : defaultProvider
  const fallback = DELIVERY_FALLBACKS.includes(base?.fallback) ? base.fallback : undefined
  return { mode, prProvider, ...(fallback !== undefined ? { fallback } : {}) }
}

const DELIVERY_EVENT_TYPES = Object.freeze([
  'delivery_merged',
  'delivery_pr_created',
  'delivery_failed',
  'delivery_skipped',
])

/**
 * Read the latest post-completion delivery outcome recorded for a specific verified tipSha.
 * Returns null if no delivery has been recorded for this tipSha (including older ledgers).
 */
export function readDeliveryState(db, tipSha) {
  if (!tipSha) return null
  const row = db
    .prepare(
      `SELECT type, message, details, createdAt FROM events
       WHERE type IN ('delivery_merged','delivery_pr_created','delivery_failed','delivery_skipped','tickets_appended')
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get()
  // Appends also invalidate older, unkeyed receipts at the same SHA.
  if (!row || row.type === 'tickets_appended') return null
  let details
  try { details = JSON.parse(row.details) ?? {} } catch { return null }
  if (details.tipSha !== tipSha || (details.key && details.key !== candidateKey(db))) return null
  const status = row.type.slice('delivery_'.length)
  return {
    status,
    tipSha: details.tipSha,
    ...(details.baseRef !== undefined && { baseRef: details.baseRef }),
    ...(details.targetBranch !== undefined && { targetBranch: details.targetBranch }),
    ...(details.branch !== undefined && { branch: details.branch }),
    ...(details.branchDeleted !== undefined && { branchDeleted: Boolean(details.branchDeleted) }),
    ...(details.branchDeleteSkippedReason && { branchDeleteSkippedReason: details.branchDeleteSkippedReason }),
    ...(details.alreadyMerged !== undefined && { alreadyMerged: Boolean(details.alreadyMerged) }),
    ...(details.remote && { remote: details.remote }),
    ...(details.provider && { provider: details.provider }),
    ...(details.url !== undefined && { url: details.url }),
    ...(details.number !== undefined && { number: details.number }),
    ...(details.draft !== undefined && { draft: Boolean(details.draft) }),
    ...(details.reused !== undefined && { reused: Boolean(details.reused) }),
    ...(details.automatic !== undefined && { automatic: Boolean(details.automatic) }),
    ...(details.action && { action: details.action }),
    ...(details.fallbackFrom && { fallbackFrom: details.fallbackFrom }),
    ...(details.fallbackReason && { fallbackReason: details.fallbackReason }),
    ...(details.fallbackAttempted !== undefined && { fallbackAttempted: Boolean(details.fallbackAttempted) }),
    ...(details.fallbackSkipped !== undefined && { fallbackSkipped: Boolean(details.fallbackSkipped) }),
    ...(details.fallbackError && { fallbackError: details.fallbackError }),
    ...(details.error && { error: details.error }),
    ...(details.reason && { reason: details.reason }),
    ...(details.upToDate !== undefined && { upToDate: Boolean(details.upToDate) }),
    at: row.createdAt,
  }
}

function normalizeIntegration(raw, defaults) {
  if (raw !== undefined) record(raw, 'integration')
  const mode = integrationMode(raw?.mode ?? defaults.integrationMode ?? 'each', 'integration.mode')
  const select = raw?.select_checks_by_files ?? raw?.selectChecksByFiles ?? defaults.selectChecksByFiles ?? false
  if (typeof select !== 'boolean') throw new TypeError('integration.select_checks_by_files must be a boolean')
  if (mode === 'train') {
    const size = raw?.train_size ?? raw?.trainSize ?? defaults.trainSize ?? defaultTrainSize
    if (!Number.isSafeInteger(size) || size < 2 || size > 16)
      throw new RangeError('integration.train_size must be an integer between 2 and 16')
    return { mode, selectChecksByFiles: select, trainSize: size }
  }
  if (!END_MODES.has(mode)) return { mode, selectChecksByFiles: select }
  const repairs = raw?.max_final_repairs ?? raw?.maxFinalRepairs ?? defaults.maxFinalRepairs ?? defaultFinalRepairs
  if (!Number.isSafeInteger(repairs) || repairs < 0 || repairs > 10)
    throw new RangeError('integration.max_final_repairs must be an integer between 0 and 10')
  return { mode, selectChecksByFiles: select, maxFinalRepairs: repairs }
}

function metaEntry(value, field) {
  record(value, field)
  const entry = {}
  if (value.files !== undefined) entry.files = strings(value.files, field + '.files')
  if (value.fast !== undefined) {
    if (typeof value.fast !== 'boolean') throw new TypeError(field + '.fast must be a boolean')
    entry.fast = value.fast
  }
  return entry
}

// Metadata for the check IDs the tickets use: the profile's as the base, the
// manifest's field by field on top. A manifest entry for an unused or unknown
// ID is an error (the captain wrote it); a profile entry for one is ignored.
function normalizeCheckMeta(raw, profile, used) {
  const merged = {}
  if (profile !== undefined && profile !== null) {
    record(profile, 'checkMeta')
    for (const id of Object.keys(profile))
      if (used.has(id)) merged[id] = metaEntry(profile[id], 'checkMeta.' + id)
  }
  if (raw !== undefined) {
    record(raw, 'check_meta')
    for (const id of Object.keys(raw)) {
      if (!used.has(id)) throw new TypeError('check_meta names ' + id + ', which no ticket verifies')
      merged[id] = { ...merged[id], ...metaEntry(raw[id], 'check_meta.' + id) }
    }
  }
  const out = {}
  // Ticket order keeps the stored JSON stable for the same plan.
  for (const id of used) {
    const entry = merged[id]
    if (!entry) continue
    const files = entry.files ?? []
    const fast = entry.fast ?? false
    if (files.length || fast) out[id] = { files, fast }
  }
  return out
}

/**
 * Accept the spec author's snake_case or the stored camelCase representation.
 * defaults carries the profile's integrationMode, selectChecksByFiles and
 * checkMeta; the manifest's own integration / check_meta win over them.
 */
function normalizeBudget(value) {
  if (value === undefined) return undefined
  const { capMicros, perAttemptMicros } = record(value, 'budget')
  if (!Number.isSafeInteger(capMicros) || !Number.isSafeInteger(perAttemptMicros) ||
      perAttemptMicros <= 0 || capMicros < perAttemptMicros || capMicros > 1_000_000_000_000)
    throw new RangeError('budget requires 0 < perAttemptMicros <= capMicros <= 1000000000000')
  return { capMicros, perAttemptMicros }
}

export function normalizeManifest(input, checkRegistry = {}, agentRegistry = {}, defaults = {}) {
  record(input, 'manifest')
  record(checkRegistry, 'checkRegistry')
  record(agentRegistry, 'agentRegistry')
  record(defaults, 'defaults')
  const rawSpecId = input.specId ?? input.spec_id
  if (rawSpecId === undefined || rawSpecId === null || rawSpecId === '') {
    throw new TypeError('manifest.spec_id is required (1–80 letters, numbers, hyphens, dots or underscores)')
  }
  const specId = safeId(rawSpecId, 'specId')
  if (input.fast !== undefined && typeof input.fast !== 'boolean') {
    throw new TypeError('manifest.fast must be a boolean')
  }
  const fast = input.fast === true
  const baseRef = gitRef(input.baseRef ?? input.base_ref ?? (fast ? 'HEAD' : 'main'))
  const rawMaxWorkers = input.maxWorkers !== undefined ? input.maxWorkers : input.max_workers
  let maxWorkers
  if (rawMaxWorkers !== undefined) {
    if (!isWorkerLimit(rawMaxWorkers))
      throw new RangeError('maxWorkers must be an integer between 1 and 32')
    maxWorkers = rawMaxWorkers
  }
  if (!Array.isArray(input.tickets) || !input.tickets.length)
    throw new TypeError('tickets must be a non-empty array')
  const externalInputs = strings(input.externalInputs ?? input.external_inputs, 'externalInputs')
  const checks = planChecks(input.checks, checkRegistry)
  const tickets = normalizeTickets(input.tickets, { ...checkRegistry, ...checks }, agentRegistry)
  checkGraph(tickets, externalInputs)
  // Public dag_run always supplies a policy. Preserve unmarked, pre-gate
  // ledgers (and their replay identity) instead of silently adding workers.
  const policy = input.finalVerification ?? input.final_verification
  const marked = tickets.some(t => t.finalVerifier)
  let finalVerification
  if (policy || marked) {
    if (policy?.mode === 'skip' && !marked)
      finalVerification = { mode: 'skip', reason: text(policy.reason, 'finalVerification.reason').trim() }
    else if (policy?.mode === 'required' && marked)
      finalVerification = { mode: 'required' }
    else throw new TypeError('Final verification policy and terminal verifier tickets disagree')
  }
  const budget = normalizeBudget(input.budget)
  const reviewGate = normalizeReviewGate(input.reviewGate ?? input.review_gate)
  const usagePrices = normalizePrices(input.usagePrices ?? input.usage_prices)
  const specSnapshot = normalizeSpecSnapshot(input.specSnapshot ?? input.spec_snapshot)
  const integration = normalizeIntegration(input.integration, defaults)
  let delivery = normalizeDelivery(input)
  if (fast) {
    if (Object.keys(checks).length) {
      throw new TypeError('fast mode does not allow custom manifest checks')
    }
    if (tickets.length !== 1 || tickets[0].fanoutFrom) {
      throw new TypeError('fast mode requires exactly one ticket (no multi-ticket split or models fan-out)')
    }
    if (tickets[0].finalVerifier) {
      throw new TypeError('fast mode cannot use a final verifier ticket')
    }
    if (isReadOnlyTicket(tickets[0])) {
      throw new TypeError('fast mode requires a code-committing ticket, not a read-only ticket')
    }
    if (reviewGate) {
      throw new TypeError('fast mode does not support review_gate')
    }
    if (finalVerification && finalVerification.mode !== 'skip') {
      throw new TypeError('fast mode skips independent final verification')
    }
    if (!finalVerification) {
      finalVerification = { mode: 'skip', reason: 'fast mode (/dag fast)' }
    }
    if (delivery) {
      if (delivery.mode !== undefined && delivery.mode !== 'merge-ff') {
        throw new TypeError('fast mode only supports local merge-ff delivery')
      }
      if (delivery.fallback !== undefined && delivery.fallback !== 'none') {
        throw new TypeError('fast mode disables PR/MR fallback (delivery.fallback must be "none")')
      }
      if (delivery.prProvider !== undefined) {
        throw new TypeError('fast mode does not push to remotes or accept delivery.prProvider')
      }
    }
    delivery = { mode: 'merge-ff', fallback: 'none' }
  }
  const used = new Set(tickets.flatMap((t) => t.verify))
  const checkMeta = normalizeCheckMeta(input.check_meta ?? input.checkMeta, defaults.checkMeta, used)
  // Optional fields (including maxWorkers) are written only when explicitly set,
  // so omitted max_workers stays distinct from an explicit 16 in persistence and replay.
  return {
    specId,
    baseRef,
    ...(fast ? { fast: true } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    tickets,
    ...(specSnapshot ? { specSnapshot } : {}),
    ...(usagePrices ? { usagePrices } : {}),
    ...(budget ? { budget } : {}),
    ...(reviewGate ? { reviewGate } : {}),
    ...(finalVerification ? { finalVerification } : {}),
    ...(externalInputs.length ? { externalInputs } : {}),
    ...(Object.keys(checks).length ? { checks } : {}),
    ...(integration.mode !== 'each' || integration.selectChecksByFiles ? { integration } : {}),
    ...(delivery ? { delivery } : {}),
    ...(Object.keys(checkMeta).length ? { checkMeta } : {}),
  }
}

const planCheckLimit = 20
const planCommandLimit = 10
const planArgLimit = 4096

/**
 * Checks the captain writes into the manifest: { id: [argv, ...] }. They run
 * only after the user approves the plan, and may not reuse a profile check ID,
 * so a ticket's verify ID names exactly one command list.
 */
function planChecks(value, profileChecks) {
  if (value === undefined) return {}
  record(value, 'checks')
  const ids = Object.keys(value)
  if (ids.length > planCheckLimit) throw new RangeError('checks takes at most ' + planCheckLimit + ' IDs')
  const checks = {}
  for (const id of ids) {
    safeId(id, 'check ID')
    if (Object.hasOwn(profileChecks, id))
      throw new TypeError('check ' + id + ' is already a profile check; use it by ID or pick another ID')
    argvList(value[id], id)
    if (value[id].length > planCommandLimit)
      throw new RangeError('check ' + id + ' takes at most ' + planCommandLimit + ' commands')
    if (value[id].some((argv) => argv.some((arg) => arg.length > planArgLimit)))
      throw new RangeError('check ' + id + ' has an argument longer than ' + planArgLimit + ' characters')
    checks[id] = value[id].map((argv) => [...argv])
  }
  return checks
}

/**
 * The tickets of one dag_add batch, by the manifest's per-ticket rules. Their
 * dependencies are checked against the run by RunStore.append.
 */
export function normalizeAppend(input, checkRegistry = {}, agentRegistry = {}) {
  record(checkRegistry, 'checkRegistry')
  record(agentRegistry, 'agentRegistry')
  return normalizeTickets(input, checkRegistry, agentRegistry, { allowSupersedes: true })
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS run (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1), runId TEXT NOT NULL,
    repo TEXT NOT NULL, ref TEXT NOT NULL, baseSha TEXT NOT NULL,
    manifest TEXT NOT NULL, parentId TEXT NOT NULL, policyHash TEXT NOT NULL, tipSha TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('staged', 'active', 'paused', 'cancelled')), diagnostic TEXT
  );
  CREATE TABLE IF NOT EXISTS tickets (
    id TEXT PRIMARY KEY, definition TEXT NOT NULL, position INTEGER NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK(status IN (${STATES_SQL})), attempt INTEGER NOT NULL DEFAULT 0,
    lease TEXT, baseSha TEXT, sourceSha TEXT, landedSha TEXT, childId TEXT, path TEXT, branch TEXT, message TEXT,
    retryAt INTEGER NOT NULL DEFAULT 0 CHECK(retryAt >= 0), autoRetries INTEGER NOT NULL DEFAULT 0 CHECK(autoRetries >= 0),
    cleanup TEXT CHECK(cleanup IN ('cleaned', 'skipped')), cleanupReason TEXT
  );
  CREATE TABLE IF NOT EXISTS dependencies (
    ticketId TEXT NOT NULL REFERENCES tickets(id), upstream TEXT NOT NULL REFERENCES tickets(id),
    PRIMARY KEY(ticketId, upstream)
  );
  CREATE TABLE IF NOT EXISTS retired_resources (
    kind TEXT NOT NULL CHECK(kind IN ('path','branch','childId')), value TEXT NOT NULL,
    PRIMARY KEY (kind,value)
  );
  CREATE TABLE IF NOT EXISTS worker_lifecycle (
    ticketId TEXT NOT NULL REFERENCES tickets(id), lease TEXT NOT NULL, attempt INTEGER NOT NULL,
    childId TEXT NOT NULL, startedAt INTEGER NOT NULL, lastActivityAt INTEGER NOT NULL,
    lastActivityKind TEXT, softTimeoutAt INTEGER, softTimeoutReason TEXT,
    stopRequestedAt INTEGER, stoppedAt INTEGER, stopError TEXT,
    PRIMARY KEY(ticketId, lease)
  );
  CREATE TABLE IF NOT EXISTS review_decisions (
    candidateKey TEXT PRIMARY KEY, verdict TEXT NOT NULL, reviewer TEXT NOT NULL,
    findings TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS budget_reservations (
    lease TEXT PRIMARY KEY, ticketId TEXT NOT NULL REFERENCES tickets(id), attempt INTEGER NOT NULL,
    reserved INTEGER NOT NULL, actual INTEGER, reason TEXT, createdAt INTEGER NOT NULL, settledAt INTEGER,
    UNIQUE(ticketId,attempt)
  );
  CREATE TABLE IF NOT EXISTS worker_usage (
    childId TEXT NOT NULL, seq INTEGER NOT NULL, ticketId TEXT NOT NULL REFERENCES tickets(id),
    attempt INTEGER NOT NULL, lease TEXT NOT NULL, observation TEXT NOT NULL, createdAt INTEGER NOT NULL,
    PRIMARY KEY(childId,seq)
  );
  CREATE TABLE IF NOT EXISTS pending_handoffs (
    ticketId TEXT PRIMARY KEY REFERENCES tickets(id), attempt INTEGER NOT NULL,
    childId TEXT NOT NULL, lease TEXT NOT NULL, sourceSha TEXT NOT NULL, report TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS artifacts (
    artifactId TEXT PRIMARY KEY, ticketId TEXT NOT NULL REFERENCES tickets(id), attempt INTEGER NOT NULL,
    childId TEXT NOT NULL, lease TEXT NOT NULL, sourceSha TEXT NOT NULL, name TEXT NOT NULL,
    relativePath TEXT NOT NULL, sha256 TEXT NOT NULL, mediaType TEXT NOT NULL, size INTEGER NOT NULL, bytes BLOB NOT NULL,
    UNIQUE(ticketId, attempt, lease, name)
  );
  CREATE TABLE IF NOT EXISTS intents (
    ticketId TEXT PRIMARY KEY REFERENCES tickets(id), lease TEXT NOT NULL, oldTip TEXT NOT NULL,
    sourceSha TEXT NOT NULL, candidateSha TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, ticketId TEXT, attempt INTEGER,
    message TEXT NOT NULL, details TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS outbox (
    eventId TEXT PRIMARY KEY REFERENCES events(id), parentId TEXT NOT NULL, acknowledgedAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS appended (
    ticketId TEXT PRIMARY KEY REFERENCES tickets(id), batch INTEGER NOT NULL CHECK(batch >= 1),
    definition TEXT NOT NULL, policyHash TEXT NOT NULL, createdAt INTEGER NOT NULL
  );
`

// A retired checkout can still host a writer whose exit could not be proven.
// Keep the keys conservative across case-insensitive workspaces and Git refs.
function resourceKeys({ path, branch, childId }) {
  return [
    ['path', path == null ? null : resolve(path).toLowerCase()],
    ['branch', branch == null ? null : branch.replace(/^refs\/heads\//, '').toLowerCase()],
    ['childId', childId],
  ].filter(([, value]) => value != null)
}

function ticketRow(row) {
  if (!row) return null
  const { definition, position, ...runtime } = row
  return { ...JSON.parse(definition), ...runtime }
}

function eventRow(row) {
  return { ...row, eventId: row.id, details: JSON.parse(row.details) }
}

export class RunStore {
  #db

  constructor(dbPath) {
    this.#db = new DatabaseSync(dbPath)
    try {
      this.#db.exec(
        'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;',
      )
      this.#db.exec(SCHEMA)
      this.mailbox = new TicketMailbox(this.#db)
      // Ledgers from before worktree cleanup lack its columns: NULL reads as not cleaned.
      const columns = new Set(this.#db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name))
      if (!columns.has('cleanup'))
        this.#db.exec("ALTER TABLE tickets ADD COLUMN cleanup TEXT CHECK(cleanup IN ('cleaned', 'skipped'))")
      if (!columns.has('cleanupReason')) this.#db.exec('ALTER TABLE tickets ADD COLUMN cleanupReason TEXT')
      // Ledgers from before explicit worker outcomes lack REJECTED/BLOCKED in the tickets CHECK constraint.
      const ticketsSql =
        this.#db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tickets'").get()?.sql ?? ''
      if (ticketsSql && (!ticketsSql.includes("'REJECTED'") || !ticketsSql.includes("'BLOCKED'"))) {
        this.#migrateTicketsStatuses()
      }
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #migrateTicketsStatuses() {
    this.#db.exec('PRAGMA foreign_keys=OFF')
    try {
      this.#transaction(() => {
        this.#db.exec(`
          CREATE TABLE tickets_new (
            id TEXT PRIMARY KEY, definition TEXT NOT NULL, position INTEGER NOT NULL UNIQUE,
            status TEXT NOT NULL CHECK(status IN (${STATES_SQL})), attempt INTEGER NOT NULL DEFAULT 0,
            lease TEXT, baseSha TEXT, sourceSha TEXT, landedSha TEXT, childId TEXT, path TEXT, branch TEXT, message TEXT,
            retryAt INTEGER NOT NULL DEFAULT 0 CHECK(retryAt >= 0), autoRetries INTEGER NOT NULL DEFAULT 0 CHECK(autoRetries >= 0),
            cleanup TEXT CHECK(cleanup IN ('cleaned', 'skipped')), cleanupReason TEXT
          );
          INSERT INTO tickets_new (id, definition, position, status, attempt, lease, baseSha, sourceSha, landedSha, childId, path, branch, message, retryAt, autoRetries, cleanup, cleanupReason)
          SELECT id, definition, position, status, attempt, lease, baseSha, sourceSha, landedSha, childId, path, branch, message, retryAt, autoRetries, cleanup, cleanupReason FROM tickets;
          DROP TABLE tickets;
          ALTER TABLE tickets_new RENAME TO tickets;
        `)
      })
    } finally {
      this.#db.exec('PRAGMA foreign_keys=ON')
    }
  }

  #savepoint = 0

  #transaction(work) {
    if (!this.#db.isTransaction) return sqliteTransaction(this.#db, work)
    const name = 'sp_' + ++this.#savepoint
    this.#db.exec('SAVEPOINT ' + name)
    try {
      const value = work()
      this.#db.exec('RELEASE SAVEPOINT ' + name)
      return value
    } catch (error) {
      try {
        if (this.#db.isTransaction) {
          this.#db.exec('ROLLBACK TO SAVEPOINT ' + name)
          this.#db.exec('RELEASE SAVEPOINT ' + name)
        }
      } catch {}
      throw error
    }
  }

  #event(type, ticket, message, details = {}, notify = false, createdAt = Date.now()) {
    const id = randomUUID()
    this.#db
      .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        id,
        type,
        ticket?.id ?? null,
        ticket?.attempt ?? null,
        message,
        JSON.stringify(details),
        createdAt,
      )
    if (notify)
      this.#db
        .prepare('INSERT INTO outbox(eventId,parentId) SELECT ?,parentId FROM run WHERE singleton=1')
        .run(id)
  }

  init({ runId, repo, ref, baseSha, baseBranchRef, manifest, parentId, policyHash, mode = 'active' }) {
    if (mode !== 'active' && mode !== 'staged') throw new TypeError('a run starts active or staged')
    safeId(runId, 'runId')
    text(repo?.root, 'repo.root')
    text(repo?.commonDir, 'repo.commonDir')
    text(ref, 'ref')
    text(baseSha, 'baseSha')
    text(parentId, 'parentId')
    text(policyHash, 'policyHash')
    return this.#transaction(() => {
      if (this.meta()) throw new Error('run already initialized')
      this.#db
        .prepare('INSERT INTO run VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
        .run(
          runId,
          JSON.stringify({ root: repo.root, commonDir: repo.commonDir, baseBranchRef }),
          ref,
          baseSha,
          JSON.stringify(manifest),
          parentId,
          policyHash,
          baseSha,
          mode,
        )
      const insert = this.#db.prepare(
        "INSERT INTO tickets(id, definition, position, status) VALUES (?, ?, ?, 'PENDING')",
      )
      const edge = this.#db.prepare('INSERT INTO dependencies(ticketId, upstream) VALUES (?, ?)')
      manifest.tickets.forEach((t, i) => insert.run(t.id, JSON.stringify(t), i))
      for (const t of manifest.tickets) for (const upstream of t.dependsOn) edge.run(t.id, upstream)
      // The mode tells timing whether this start waits for an approval.
      this.#event('run_started', null, 'Run started', { ref, baseSha, mode })
      return this.meta()
    })
  }

  meta() {
    const row = this.#db
      .prepare(
        'SELECT runId,repo,ref,baseSha,manifest,parentId,policyHash,tipSha,mode,diagnostic FROM run WHERE singleton=1',
      )
      .get()
    return row ? { ...row, repo: JSON.parse(row.repo), manifest: JSON.parse(row.manifest) } : null
  }

  setMode(mode) {
    if (!MODES.has(mode)) throw new TypeError('invalid run mode: ' + mode)
    return this.#transaction(() => {
      const run = this.meta()
      if (!run || run.mode === mode || run.mode === 'cancelled') return false
      // Leaving staged other than by cancel requires approve().
      if (run.mode === 'staged' && mode !== 'cancelled') return false
      if (mode === 'staged') return false
      this.#db
        .prepare(
          "UPDATE run SET mode=?, diagnostic=CASE WHEN ?='active' THEN NULL ELSE diagnostic END WHERE singleton=1",
        )
        .run(mode, mode)
      if (mode === 'cancelled') {
        // A running child may still be writing. A publisher may already have
        // executed Git CAS. Their coordinators settle those records explicitly.
        const unstarted = this.#db
          .prepare("SELECT * FROM tickets WHERE status IN ('PENDING', 'SUBMITTED') ORDER BY position")
          .all()
        this.#db
          .prepare("UPDATE tickets SET status='CANCELLED' WHERE status IN ('PENDING', 'SUBMITTED')")
          .run()
        for (const old of unstarted)
          this.#event('cancelled', old, 'Run cancelled', { from: old.status, lease: old.lease })
      }
      this.#event('run_' + mode, null, 'Run ' + mode, {}, mode === 'cancelled')
      return true
    })
  }

  /**
   * Stop dispatch and record a diagnostic.
   * @param message - the diagnostic shown to the captain and the board.
   * @param options.staged - return the run to staged: the user never approved it.
   * @returns true when the run was held.
   */
  hold(message, { staged = false } = {}) {
    text(message, 'diagnostic')
    return this.#transaction(() => {
      const run = this.meta()
      if (!run || (run.mode !== 'active' && run.diagnostic === message)) return false
      // A staged run keeps waiting for approval and a cancelled run stays final;
      // both only record the diagnostic.
      this.#db
        .prepare(
          "UPDATE run SET mode=CASE WHEN mode='cancelled' THEN 'cancelled' WHEN mode='staged' OR ? THEN 'staged' ELSE 'paused' END,diagnostic=? WHERE singleton=1",
        )
        .run(staged ? 1 : 0, message)
      this.#event('run_blocked', null, message, { previousMode: run.mode }, true)
      return true
    })
  }

  /** The caller has settled what the diagnostic reported. Its run_blocked event stays in the log. */
  clearDiagnostic() {
    return this.#transaction(() => {
      this.#db.prepare('UPDATE run SET diagnostic=NULL WHERE singleton=1').run()
      return true
    })
  }

  /**
   * Leave staged for active with the user's per-ticket choices. Each ticket
   * definition row takes the given agent/agentSpec in one transaction, before
   * any ticket can be claimed. The run manifest keeps the submitted plan, so
   * dag_run with the original manifest stays idempotent; dispatch, snapshots
   * and the board read the approved ticket definitions.
   * @param tickets - every ticket definition of the run, with its approved agent fields.
   * @returns true when the run was staged and is now active.
   */
  approve(tickets, { maxWorkers, memberDefaults, deliveryMode } = {}) {
    if (maxWorkers !== undefined && !isWorkerLimit(maxWorkers))
      throw new TypeError('maxWorkers must be an integer from 1 to 32')
    if (deliveryMode !== undefined && !DELIVERY_MODES.includes(deliveryMode))
      throw new TypeError('deliveryMode must be one of ' + DELIVERY_MODES.join(', '))
    if (!Array.isArray(tickets))
      throw new TypeError('approval must list the run ticket set in order')
    return this.#transaction(() => {
      const run = this.meta()
      const plan = run ? this.plan() : []
      const ids = plan.map((t) => t.id)
      const baseEntries = tickets.filter((t) => t?.cloneOf === undefined)
      const cloneEntries = tickets.filter((t) => t?.cloneOf !== undefined)
      if (baseEntries.length !== ids.length || baseEntries.some((t, i) => t?.id !== ids[i]))
        throw new TypeError('approval must list the run ticket set in order')
      const planById = new Map(plan.map((t) => [t.id, t]))
      const seenLower = new Set(ids.map((id) => id.toLowerCase()))
      const clonesBySource = new Map()
      for (const entry of cloneEntries) {
        record(entry, 'clone ticket')
        const cloneId = safeTicketId(entry.id, 'clone ticket ID')
        const lower = cloneId.toLowerCase()
        if (seenLower.has(lower)) throw new TypeError('duplicate ticket ID (case-insensitive): ' + cloneId)
        seenLower.add(lower)
        if (typeof entry.cloneOf !== 'string' || !planById.has(entry.cloneOf)) {
          throw new TypeError(cloneId + ': cloneOf must reference an existing staged ticket ID: ' + entry.cloneOf)
        }
        const group = clonesBySource.get(entry.cloneOf) ?? []
        group.push({ ...entry, id: cloneId })
        clonesBySource.set(entry.cloneOf, group)
      }
      if (run.mode !== 'staged') return false

      const expansionMap = new Map()
      for (const [sourceId, clones] of clonesBySource) {
        expansionMap.set(sourceId, [sourceId, ...clones.map((c) => c.id)])
      }

      const expandTicketRefs = (ticket) => {
        if (!expansionMap.size) return ticket
        const dependsOn = expandDepList(ticket.dependsOn, expansionMap)
        const next = { ...ticket, dependsOn }
        if (ticket.contextInputs) {
          next.contextInputs = normalizeContextInputs(expandRawContextInputs(ticket.contextInputs, expansionMap), next)
        }
        return next
      }

      // A staged append also extends the terminal barrier in the tickets table.
      // Derive both original tickets and cloneOf siblings from the effective
      // pre-expansion definitions so references expand once and stay aligned.
      const effectivePlan = plan.map((old) =>
        old.finalVerifier ? { ...old, dependsOn: [...this.get(old.id).dependsOn] } : old,
      )
      const effectiveById = new Map(effectivePlan.map((t) => [t.id, t]))

      const approvedExisting = effectivePlan.map((old, i) => {
        const entry = baseEntries[i]
        const { agent, agentSpec: _spec, route: _route, ...rest } = old
        let next = { ...rest }
        if (entry.agent !== undefined) next.agent = safeId(entry.agent, old.id + '.agent')
        if (entry.agentSpec !== undefined) next.agentSpec = record(entry.agentSpec, old.id + '.agentSpec')
        next = reconcileInferredKind(old, next)
        if (entry.fanoutFrom !== undefined) next.fanoutFrom = safeId(entry.fanoutFrom, old.id + '.fanoutFrom')
        else if (clonesBySource.has(old.id)) next.fanoutFrom = old.fanoutFrom ?? old.id
        if (entry.instanceLabel !== undefined)
          next.instanceLabel = text(entry.instanceLabel, old.id + '.instanceLabel').trim()
        else if (clonesBySource.has(old.id)) {
          const derived = formatRoute(next.agentSpec)
          next.instanceLabel = old.instanceLabel ?? (derived !== 'inherit' ? derived : old.id)
        }
        return expandTicketRefs(next)
      })

      const expansions = []
      if (!cloneEntries.length) {
        checkGraph(approvedExisting, run.manifest.externalInputs ?? [])
        const update = this.#db.prepare('UPDATE tickets SET definition=? WHERE id=?')
        for (const t of approvedExisting) update.run(JSON.stringify(t), t.id)
      } else {
        const ordered = []
        for (const existing of approvedExisting) {
          ordered.push(existing)
          const clones = clonesBySource.get(existing.id) ?? []
          const src = effectiveById.get(existing.id)
          for (const c of clones) {
            const { agent: _a, agentSpec: _s, route: _r, ...rest } = src
            let next = { ...rest, id: c.id }
            if (c.agent !== undefined) next.agent = safeId(c.agent, c.id + '.agent')
            if (c.agentSpec !== undefined) next.agentSpec = record(c.agentSpec, c.id + '.agentSpec')
            next = reconcileInferredKind(src, next)
            next.fanoutFrom =
              c.fanoutFrom !== undefined ? safeId(c.fanoutFrom, c.id + '.fanoutFrom') : (src.fanoutFrom ?? src.id)
            const derived = formatRoute(next.agentSpec)
            next.instanceLabel =
              c.instanceLabel !== undefined
                ? text(c.instanceLabel, c.id + '.instanceLabel').trim()
                : derived !== 'inherit'
                  ? derived
                  : c.id
            const expanded = expandTicketRefs(next)
            ordered.push(expanded)
            expansions.push({
              id: expanded.id,
              cloneOf: c.cloneOf,
              fanoutFrom: expanded.fanoutFrom,
              instanceLabel: expanded.instanceLabel,
            })
          }
        }
        checkGraph(ordered, run.manifest.externalInputs ?? [])
        this.#db.prepare('UPDATE tickets SET position=-(position+1)').run()
        const update = this.#db.prepare('UPDATE tickets SET definition=?, position=? WHERE id=?')
        const insert = this.#db.prepare(
          "INSERT INTO tickets(id, definition, position, status) VALUES (?, ?, ?, 'PENDING')",
        )
        const edge = this.#db.prepare('INSERT OR IGNORE INTO dependencies(ticketId, upstream) VALUES (?, ?)')
        ordered.forEach((t, pos) => {
          if (planById.has(t.id)) update.run(JSON.stringify(t), pos, t.id)
          else insert.run(t.id, JSON.stringify(t), pos)
        })
        for (const t of ordered) for (const upstream of t.dependsOn) edge.run(t.id, upstream)
      }

      this.#db.prepare("UPDATE run SET mode='active', diagnostic=NULL WHERE singleton=1").run()
      // The review shows every manifest check, so approval covers each of them.
      // An approval without this record predates that and covers none on its own.
      // maxWorkers, when the user chose one, is the concurrency cap for this run.
      const planChecks = Object.keys(run.manifest.checks ?? {})
      const details = maxWorkers === undefined ? { planChecks } : { planChecks, maxWorkers }
      if (memberDefaults?.length) details.memberDefaults = memberDefaults
      if (expansions.length) details.expansions = expansions
      if (deliveryMode !== undefined) details.deliveryMode = deliveryMode
      this.#event('run_approved', null, 'Plan approved by the user; dispatch started', details, true)
      return true
    })
  }

  /** Effective post-completion delivery config (approval override, else manifest, else default). */
  deliveryConfig(defaults) {
    return readDeliveryConfig(this.#db, this.meta()?.manifest?.delivery, defaults)
  }

  /** Latest delivery outcome recorded for tipSha, or null if undelivered. */
  deliveryState(tipSha = this.meta()?.tipSha) {
    return readDeliveryState(this.#db, tipSha)
  }

  /** Explicit per-run worker cap (approval override, else manifest maxWorkers), or null when omitted. */
  workerLimit() {
    return readWorkerLimit(this.#db, this.meta()?.manifest?.maxWorkers)
  }

  /** The manifest check IDs the user saw and approved; empty before approval and for older approvals. */
  approvedChecks() {
    return this.#approvals().flatMap((row) => JSON.parse(row.details).planChecks ?? [])
  }

  /**
   * Tickets whose route the user approved: every ticket except those appended
   * after approval (all appended ones when no approval exists). Causal order is
   * determined strictly by SQLite `events.rowid` between `tickets_appended`
   * (matched via `details.batch`) and `run_approved`, falling back to strict
   * `batch.createdAt > approval.createdAt` only when either event row is absent
   * in legacy ledgers.
   */
  approvedTickets(approval) {
    let approvalRowid = null
    let approvalCreatedAt = null
    let hasApproval = false
    if (approval === undefined) {
      const row = this.#db
        .prepare("SELECT rowid, createdAt FROM events WHERE type='run_approved' ORDER BY rowid LIMIT 1")
        .get()
      if (row) {
        hasApproval = true
        approvalRowid = row.rowid
        approvalCreatedAt = row.createdAt
      }
    } else if (approval) {
      hasApproval = true
      approvalCreatedAt = approval.createdAt
      const eventId = approval.eventId ?? approval.id
      if (typeof eventId === 'string' && eventId) {
        const row = this.#db.prepare('SELECT rowid, createdAt FROM events WHERE id=?').get(eventId)
        if (row) {
          approvalRowid = row.rowid
          if (approvalCreatedAt === undefined) approvalCreatedAt = row.createdAt
        }
      }
    }
    const appendedRowidByBatch = new Map()
    if (approvalRowid !== null) {
      for (const row of this.#db
        .prepare("SELECT rowid, details FROM events WHERE type='tickets_appended' ORDER BY rowid")
        .all()) {
        try {
          const batch = JSON.parse(row.details)?.batch
          if (Number.isInteger(batch) && !appendedRowidByBatch.has(batch)) {
            appendedRowidByBatch.set(batch, row.rowid)
          }
        } catch {}
      }
    }
    const late = new Set(
      this.appended()
        .filter((b) => {
          if (!hasApproval) return true
          const batchRowid = appendedRowidByBatch.get(b.batch)
          if (approvalRowid !== null && batchRowid !== undefined) {
            return batchRowid > approvalRowid
          }
          return b.createdAt > approvalCreatedAt
        })
        .flatMap((b) => b.tickets.map((t) => t.id)),
    )
    return this.tickets().filter((t) => !late.has(t.id))
  }

  #approvals() {
    return this.#db.prepare("SELECT details FROM events WHERE type='run_approved' ORDER BY rowid").all()
  }

  /**
   * Append one dag_add batch. The run manifest is left as submitted; the batch
   * is recorded beside it. Only additions: an ID already in the run is refused,
   * except that repeating an earlier batch exactly returns its result.
   * @param tickets - normalizeAppend output; dependencies may name run or batch tickets.
   * @param options.policyHash - digest of the batch's frozen verification commands.
   * @param options.limit - the most tickets a run may take through appends.
   * @returns { batch, appendedAt, tickets: ids, added } where added is false for a repeat.
   */
  append(tickets, { policyHash, limit = Infinity } = {}) {
    if (!Array.isArray(tickets) || !tickets.length) throw new TypeError('tickets must be a non-empty array')
    text(policyHash, 'policyHash')
    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0))
      throw new TypeError('limit must be a nonnegative integer')
    return this.#transaction(() => this.#append(tickets, policyHash, limit))
  }

  /**
   * A failed final check located at one ticket: append its fix ticket and
   * record final_verify_failed (notifying the captain) in one transaction, so
   * the repair count read from the events never misses an appended fix.
   * Not bounded by maxAppendedTickets; maxFinalRepairs bounds it.
   * @param ticket - one normalized ticket definition.
   * @param details - { tipSha, failed, culprit, culpritSha }.
   */
  appendRepair(ticket, { policyHash, details }) {
    text(policyHash, 'policyHash')
    record(details, 'final failure')
    return this.#transaction(() => {
      const result = this.#append([ticket], policyHash, Infinity)
      this.#event(
        'final_verify_failed',
        null,
        'Final check failed (' + details.failed.join(', ') + ') at ' + details.tipSha + '; located ' +
          details.culprit + ', appended ' + ticket.id,
        { ...details, repair: ticket.id },
        true,
      )
      return result
    })
  }

  #append(tickets, policyHash, limit) {
    // Presets resolve to a route at append time; the request is the ticket without it.
    const request = ({ agentSpec, ...rest }) => JSON.stringify(rest)
    {
      const run = this.meta()
      if (!run) throw new Error('run is not initialized')
      if (run.mode === 'cancelled') throw new Error('A cancelled run cannot take more tickets; start a new run')
      const batches = this.appended()
      const same = batches.find(
        (b) => b.tickets.length === tickets.length && b.tickets.every((t, i) => request(t) === request(tickets[i])),
      )
      if (same)
        return { batch: same.batch, appendedAt: same.createdAt, tickets: same.tickets.map((t) => t.id), added: false }
      const existing = this.tickets()
      if (tickets.some(t => t.finalVerifier))
        throw new TypeError('Choose final verifiers in the original plan, not dag_add')
      const appendedIds = new Set(batches.flatMap((b) => b.tickets.map((t) => t.id)))
      const known = new Map(existing.map((t) => [t.id.toLowerCase(), t.id]))
      for (const t of tickets) {
        assertTicketIdAllowed(t.id, 'ticket ID')
        const old = known.get(t.id.toLowerCase())
        if (old === t.id && appendedIds.has(t.id))
          throw new TypeError(t.id + ' was already appended with a different definition')
        if (old) throw new TypeError('duplicate ticket ID (case-insensitive): ' + t.id)
      }
      const count = batches.reduce((n, b) => n + b.tickets.length, 0)
      if (count + tickets.length > limit)
        throw new RangeError(
          'Appending ' +
            tickets.length +
            ' tickets would exceed maxAppendedTickets (' +
            limit +
            ', ' +
            count +
            ' already appended) for this run; start a new run with dag_run',
        )
      const allTickets = [...existing, ...tickets]
      checkGraph(allTickets, run.manifest.externalInputs ?? [])
      if (tickets.some((t) => t.supersedes !== undefined)) {
        const existingById = new Map(existing.map((t) => [t.id, t]))
        const supersessions = this.supersessions()
        const activeClaims = new Map()
        for (const row of existing) {
          if (RETRYABLE_STATUSES.has(row.status) || row.status === 'CANCELLED') continue
          for (const target of row.supersedes ?? []) {
            if (!activeClaims.has(target)) activeClaims.set(target, row.id)
          }
        }
        const batchClaims = new Map()
        for (const t of tickets) {
          if (t.supersedes === undefined) continue
          if (!Array.isArray(t.supersedes) || !t.supersedes.length)
            throw new TypeError(t.id + '.supersedes must be a non-empty array')
          if (t.finalVerifier)
            throw new TypeError(t.id + ': a final verifier cannot declare supersedes')
          for (const oldId of t.supersedes) {
            const old = existingById.get(oldId)
            if (!old)
              throw new TypeError(t.id + ': supersede target does not exist in existing tickets: ' + oldId)
            if (old.finalVerifier)
              throw new TypeError(t.id + ': cannot supersede a final verifier ticket: ' + oldId)
            if (supersessions.has(oldId))
              throw new TypeError(t.id + ': ticket is already superseded: ' + oldId)
            if (!RETRYABLE_STATUSES.has(old.status))
              throw new TypeError(
                t.id +
                  ': supersede target ' +
                  oldId +
                  ' must be in NEEDS_ATTENTION, REJECTED, or BLOCKED status (got ' +
                  old.status +
                  ')',
              )
            if (old.attempt < 1)
              throw new TypeError(t.id + ': supersede target ' + oldId + ' has not attempted execution yet')
            if (old.landedSha)
              throw new TypeError(t.id + ': supersede target ' + oldId + ' already landed at ' + old.landedSha)
            if (this.#hasIntent(oldId))
              throw new TypeError(t.id + ': supersede target ' + oldId + ' has an active publish intent')
            if (t.dependsOn.includes(oldId))
              throw new TypeError(t.id + ': replacement ticket cannot depend on superseded ticket ' + oldId)
            const dependent = allTickets.find((other) => !other.finalVerifier && other.dependsOn.includes(oldId))
            if (dependent)
              throw new TypeError(
                t.id + ': cannot supersede ' + oldId + ' because non-final ticket ' + dependent.id + ' depends on it',
              )
            const missing = old.verify.filter((name) => !t.verify.includes(name))
            if (missing.length)
              throw new TypeError(
                t.id +
                  ': replacement ticket must cover verify checks of ' +
                  oldId +
                  ' (missing: ' +
                  missing.join(', ') +
                  ')',
              )
            const activeClaimer = activeClaims.get(oldId)
            if (activeClaimer)
              throw new TypeError(
                t.id +
                  ': supersede target ' +
                  oldId +
                  ' already has an active or integrated replacement: ' +
                  activeClaimer,
              )
            const batchClaimer = batchClaims.get(oldId)
            if (batchClaimer)
              throw new TypeError(
                t.id + ': duplicate supersede target ' + oldId + ' in batch (already targeted by ' + batchClaimer + ')',
              )
            batchClaims.set(oldId, t.id)
          }
        }
      }
      const batch = (batches.at(-1)?.batch ?? 0) + 1
      const createdAt = Date.now()
      const start = this.#db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS n FROM tickets').get().n
      const insert = this.#db.prepare(
        "INSERT INTO tickets(id, definition, position, status) VALUES (?, ?, ?, 'PENDING')",
      )
      const edge = this.#db.prepare('INSERT INTO dependencies(ticketId, upstream) VALUES (?, ?)')
      const note = this.#db.prepare('INSERT INTO appended VALUES (?, ?, ?, ?, ?)')
      tickets.forEach((t, i) => {
        insert.run(t.id, JSON.stringify(t), start + i)
        note.run(t.id, batch, JSON.stringify(t), policyHash, createdAt)
      })
      for (const t of tickets) for (const upstream of t.dependsOn) edge.run(t.id, upstream)
      // Extend only the system barrier, never edit a product assignment.
      // An in-flight worker retains its lease until disposal, but the changed
      // scope invalidates its receipt even before another commit lands.
      const interior = new Set(tickets.flatMap(t => t.dependsOn))
      const verifiers = existing.filter(t => t.finalVerifier)
      const retired = verifiers.some(t => t.status === 'NEEDS_ATTENTION') ? this.retiredVerifierPaths() : null
      for (const verifier of verifiers) {
        const definition = JSON.parse(this.#db.prepare('SELECT definition FROM tickets WHERE id=?').get(verifier.id).definition)
        for (const ticket of tickets) {
          if (interior.has(ticket.id)) continue
          definition.dependsOn.push(ticket.id)
          edge.run(verifier.id, ticket.id)
        }
        this.#db.prepare('UPDATE tickets SET definition=? WHERE id=?').run(JSON.stringify(definition), verifier.id)
        // A malformed report can also be superseded, but not an unknown
        // activation. An explicit stop still requires the captain to retry.
        if (verifier.status === 'INTEGRATED' || (verifier.status === 'NEEDS_ATTENTION' &&
            verifier.lease && retired.get(verifier.path) === verifier.baseSha)) this.#reopenVerifier(verifier)
      }
      const ids = tickets.map((t) => t.id)
      this.#event('tickets_appended', null, 'Appended ' + ids.join(', '), { batch, tickets: ids }, false, createdAt)
      return { batch, appendedAt: createdAt, tickets: ids, added: true }
    }
  }

  /** Each dag_add batch in order: { batch, createdAt, policyHash, tickets: definitions }. */
  appended() {
    const batches = []
    for (const row of this.#db
      .prepare('SELECT ticketId,batch,definition,policyHash,createdAt FROM appended ORDER BY batch,rowid')
      .all()) {
      let last = batches.at(-1)
      if (last?.batch !== row.batch) {
        last = { batch: row.batch, createdAt: row.createdAt, policyHash: row.policyHash, tickets: [] }
        batches.push(last)
      }
      last.tickets.push(JSON.parse(row.definition))
    }
    return batches
  }

  /** The submitted plan: the manifest tickets, then each appended ticket as appended. */
  plan() {
    return [...this.meta().manifest.tickets, ...this.appended().flatMap((b) => b.tickets)]
  }

  /**
   * The raw ledger fields that decide what may run and how it is accepted:
   * the run row (including mode), every ticket definition, the dependency
   * edges, the append records and the approval records. The coordinator pins
   * a digest of them against outside edits.
   */
  integrity() {
    return readIntegrity(this.#db)
  }

  /**
   * The opaque plan revision a staged plan is approved against. It is derived
   * from integrity(), so any change that would alter what runs or how it is
   * accepted (an appended ticket, a frozen command, an approval record, or the
   * effective preset a ticket would resolve now) makes an earlier snapshot's
   * revision stale.
   */
  revision(agents = {}) {
    return planRevision({ ...this.integrity(), agents })
  }

  get(id) {
    return ticketRow(this.#db.prepare('SELECT * FROM tickets WHERE id=?').get(id))
  }
  tickets() {
    return this.#db.prepare('SELECT * FROM tickets ORDER BY position').all().map(ticketRow)
  }

  startedAt() {
    return this.#db.prepare("SELECT createdAt FROM events WHERE type='run_started' ORDER BY rowid LIMIT 1").get().createdAt
  }

  claim(id, { baseSha, childId, path, branch, dispatchVersion, maxWorkers, refreshBase = false }) {
    for (const [field, value] of Object.entries({ baseSha, childId, path })) text(value, field)
    if (branch !== null) text(branch, 'branch')
    if (dispatchVersion !== undefined && dispatchVersion !== 1) throw new TypeError('unsupported dispatch version')
    if (maxWorkers !== undefined && !isWorkerLimit(maxWorkers))
      throw new RangeError('maxWorkers must be an integer between 1 and 32')
    if (typeof refreshBase !== 'boolean') throw new TypeError('refreshBase must be a boolean')
    return this.#transaction(() => {
      const run = this.meta()
      if (!run || run.mode !== 'active') return null
      const previous = this.get(id)
      if (!previous) return null
      const readOnly = isReadOnlyTicket(previous)
      if (previous.status !== 'PENDING') return null
      if (previous.finalVerifier) {
        assertFinalVerifierKind(previous)
        if (branch !== null || baseSha !== run.tipSha || !this.productsResolved() || !this.finalChecksSettled(baseSha)) return null
      } else if (!readOnly) {
        text(branch, 'branch')
      }
      if (!previous.finalVerifier && previous.attempt === 0) {
        if (baseSha !== run.tipSha) return null
      } else if (!previous.finalVerifier) {
        if (readOnly || previous.path === null || refreshBase) {
          if (baseSha !== run.tipSha) return null
        } else if (previous.baseSha !== baseSha) {
          return null
        }
        if (!readOnly && previous.path !== null && (previous.branch !== branch || previous.path !== path)) return null
      }
      const retired = this.#db.prepare('SELECT 1 FROM retired_resources WHERE kind=? AND value=?')
      if (resourceKeys({ path, branch, childId }).some(([kind, value]) => retired.get(kind, value)))
        return null
      const limit = effectiveWorkerLimit(this.workerLimit(), maxWorkers)
      const active = this.#db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE status='RUNNING'").get().n
      if (limit !== null && active >= limit) return null
      const budget = this.budgetStatus(run.manifest.budget)
      if (budget?.blocked) return null
      const lease = randomUUID()
      const changed = this.#db
        .prepare(
          `UPDATE tickets SET status='RUNNING', attempt=attempt+1, lease=?,
        baseSha=?, childId=?, path=?, branch=?, sourceSha=NULL, landedSha=NULL, retryAt=0
        WHERE id=? AND status='PENDING' AND retryAt <= ?
        AND (?=1 OR NOT EXISTS (SELECT 1 FROM dependencies d JOIN tickets up ON up.id=d.upstream
                        WHERE d.ticketId=tickets.id AND (up.status!='INTEGRATED' OR up.landedSha IS NULL)))
        AND NOT EXISTS (SELECT 1 FROM tickets busy WHERE busy.status='RUNNING'
                        AND (busy.path=? OR (? IS NOT NULL AND busy.branch=?) OR busy.childId=?))`,
        )
        .run(lease, baseSha, childId, path, branch, id, Date.now(), previous.finalVerifier ? 1 : 0, path, branch, branch, childId)
      if (changed.changes !== 1) return null
      const ticket = this.get(id)
      const now = Date.now()
      this.#db.prepare(`INSERT INTO worker_lifecycle
        (ticketId,lease,attempt,childId,startedAt,lastActivityAt) VALUES (?,?,?,?,?,?)`)
        .run(id, lease, ticket.attempt, childId, now, now)
      if (budget) this.#db.prepare('INSERT INTO budget_reservations VALUES (?,?,?,?,NULL,NULL,?,NULL)')
        .run(lease, id, ticket.attempt, budget.perAttemptMicros, now)
      this.#event('claimed', ticket, 'Ticket claimed', {
        lease, baseSha, childId, path, branch,
        ...(dispatchVersion === 1 && { dispatchVersion, runId: run.runId }),
      })
      return ticket
    })
  }

  /** Record a host-observed selection only while this exact worker owns the attempt. */
  recordContextInputs(id, identity, audit) {
    return this.#transaction(() => {
      const row = this.get(id), run = this.meta()
      if (!row || run?.mode === 'cancelled' || row.status !== 'RUNNING' || !sameDispatch(run, row, identity))
        return false
      this.#event('worker_context', row, 'Prepared explicit worker context', { ...audit, ...identity })
      return true
    })
  }

  recordUsage(identity, details) {
    if (!Number.isSafeInteger(details.seq) || details.seq < 0 ||
        !['assistant/message', 'assistant/attempt'].includes(details.outcome)) return false
    return this.#transaction(() => {
      const run = this.meta()
      if (run?.runId !== identity.runId || !this.#db.prepare(
        'SELECT 1 FROM worker_lifecycle WHERE ticketId=? AND lease=? AND childId=? AND attempt=?',
      ).get(identity.ticketId, identity.lease, identity.childId, identity.attempt)) return false
      const clean = (value) => typeof value === 'string' && value.length <= 200 ? value : null
      const observation = { provider: clean(details.provider), model: clean(details.model),
        turn: details.turn, step: details.step, outcome: details.outcome, finish: clean(details.finish),
        usage: normalizeUsage(details.usage) }
      observation.cost = estimate(observation, run.manifest.usagePrices)
      return this.#db.prepare(
        'INSERT OR IGNORE INTO worker_usage VALUES (?,?,?,?,?,?,?)',
      ).run(identity.childId, details.seq, identity.ticketId, identity.attempt, identity.lease,
        JSON.stringify(observation), Date.now()).changes === 1
    })
  }

  usageLedger({ ticketId, offset = 0, limit = 50 } = {}) {
    const select = 'SELECT ticketId,attempt,childId,seq,observation,createdAt FROM worker_usage'
    const ordered = ' ORDER BY rowid DESC LIMIT ? OFFSET ?'
    const rows = ticketId
      ? this.#db.prepare(select + ' WHERE ticketId=?' + ordered).all(ticketId, limit, offset)
      : this.#db.prepare(select + ordered).all(limit, offset)
    return rows.map(({ observation, ...row }) => ({ ...row, ...JSON.parse(observation) }))
  }

  budgetStatus(policy = this.meta()?.manifest.budget) {
    if (!policy) return null
    const usage = new Map()
    for (const row of this.#db.prepare('SELECT lease,observation FROM worker_usage').all()) {
      const entry = usage.get(row.lease) ?? { observed: 0, unknown: 0 }
      const micros = validCostMicros(JSON.parse(row.observation)?.cost)
      if (micros === null) entry.unknown++
      else entry.observed += micros
      usage.set(row.lease, entry)
    }
    const reservations = this.#db.prepare('SELECT * FROM budget_reservations ORDER BY rowid').all().map(r => ({
      ...r, ...(usage.get(r.lease) ?? { observed: 0, unknown: 0 }),
    }))
    let spentMicros = 0, reservedMicros = 0
    for (const r of reservations) {
      spentMicros += Math.max(r.actual ?? 0, r.observed)
      if (r.actual === null) reservedMicros += Math.max(0, r.reserved - r.observed)
    }
    return { ...policy, spentMicros, reservedMicros, unsettled: reservations.filter(r => r.actual === null).length,
      overcommitted: spentMicros + reservedMicros > policy.capMicros,
      blocked: spentMicros + reservedMicros + policy.perAttemptMicros > policy.capMicros,
      reservations: reservations.map(({ lease, ...r }) => r) }
  }

  settleBudget(ticketId, attempt, actualMicros, reason) {
    if (!Number.isSafeInteger(attempt) || attempt < 1 ||
        !Number.isSafeInteger(actualMicros) || actualMicros < 0 || actualMicros > 1_000_000_000_000 ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 500)
      throw new TypeError('Budget settlement requires attempt, nonnegative actualMicros and a brief evidence reason')
    return this.#transaction(() => {
      const r = this.#db.prepare('SELECT * FROM budget_reservations WHERE ticketId=? AND attempt=?').get(ticketId, attempt)
      if (!r) throw new Error('No reservation for that ticket attempt')
      const t = this.get(ticketId)
      if (t.attempt === attempt && t.status === 'RUNNING')
        throw new Error('Cannot settle a running attempt')
      const observed = this.#db.prepare('SELECT observation FROM worker_usage WHERE lease=?').all(r.lease)
        .reduce((n, row) => n + (validCostMicros(JSON.parse(row.observation)?.cost) ?? 0), 0)
      if (actualMicros < observed) throw new Error('Settlement cannot be below observed priced usage')
      if (r.actual !== null) {
        if (r.actual !== actualMicros || r.reason !== reason.trim()) throw new Error('Reservation already settled')
        return this.budgetStatus()
      }
      this.#db.prepare('UPDATE budget_reservations SET actual=?,reason=?,settledAt=? WHERE lease=?')
        .run(actualMicros, reason.trim(), Date.now(), r.lease)
      return this.budgetStatus()
    })
  }

  #releaseUnusedReservation({ ticketId, attempt, childId, lease }) {
    if (!lease) return false
    const hasUsage = this.#db.prepare(
      'SELECT 1 FROM worker_usage WHERE lease=? OR childId=? OR (ticketId=? AND attempt=?) LIMIT 1',
    ).get(lease, childId, ticketId, attempt)
    if (hasUsage) return false
    const hadActivity = this.#db.prepare(
      'SELECT 1 FROM worker_lifecycle WHERE ticketId=? AND lease=? AND lastActivityKind IS NOT NULL LIMIT 1',
    ).get(ticketId, lease)
    if (hadActivity) return false
    return this.#db.prepare(
      'DELETE FROM budget_reservations WHERE lease=? AND ticketId=? AND attempt=? AND actual IS NULL',
    ).run(lease, ticketId, attempt).changes === 1
  }

  #prelaunchDispatch(ticket) {
    const prior = dispatchForTicket(latestDispatches(this.events()), ticket)
    return prior && prior.lease === ticket.lease && ['claimed', 'workspace_ready'].includes(prior.phase) ? prior : null
  }

  reconcileUnusedReservations() {
    return this.#transaction(() => {
      const run = this.meta()
      if (!run) return 0
      const unsettled = this.#db.prepare(
        'SELECT lease,ticketId,attempt FROM budget_reservations WHERE actual IS NULL',
      ).all()
      if (!unsettled.length) return 0
      const byAttempt = new Map()
      for (const event of this.events()) {
        const d = event.details
        if (!d || !event.ticketId || !Number.isInteger(event.attempt) || d.runId !== run.runId) continue
        const key = `${event.ticketId}\0${event.attempt}\0${d.lease}`
        if (event.type === 'claimed' && d.dispatchVersion === 1) {
          byAttempt.set(key, {
            runId: d.runId, ticketId: event.ticketId, attempt: event.attempt,
            childId: d.childId, lease: d.lease, phase: 'claimed', outcome: null, code: null,
          })
        } else if (event.type === 'dispatch_phase' || event.type === 'dispatch_reconciled') {
          const prev = byAttempt.get(key)
          if (!prev || prev.childId !== d.childId) continue
          if (event.type === 'dispatch_phase') prev.phase = d.phase
          else {
            prev.outcome = d.outcome
            if (d.code) prev.code = d.code
          }
        }
      }
      let released = 0
      for (const r of unsettled) {
        const ticket = this.get(r.ticketId)
        if (ticket?.status === 'RUNNING' && ticket.lease === r.lease) continue
        const state = byAttempt.get(`${r.ticketId}\0${r.attempt}\0${r.lease}`)
        if (!state) continue
        const provablyUnstarted =
          ['claimed', 'workspace_ready'].includes(state.phase) ||
          (state.phase === 'launch_requested' && state.outcome === 'not_started' && state.code === 'ACTIVATION_LIMIT_REACHED')
        if (!provablyUnstarted) continue
        if (this.#releaseUnusedReservation(state)) released++
      }
      return released
    })
  }

  usageSummary() {
    return usageSummary(this.#db.prepare('SELECT observation FROM worker_usage').all()
      .map(row => JSON.parse(row.observation)))
  }

  recordModelRoute(id, identity, details) {
    return this.#transaction(() => {
      const run = this.meta(), ticket = this.get(id)
      if (!run || run.mode === 'cancelled' || run.runId !== identity?.runId ||
          !ticket || ticket.status !== 'RUNNING' || ticket.attempt !== identity.attempt ||
          ticket.childId !== identity.childId || !ticket.lease || ticket.lease !== identity.lease) return false
      record(details, 'model route event')
      if (!['initial', 'fallback'].includes(details.phase)) throw new TypeError('invalid model route phase')
      const route = executionRoute(details.route)
      // A host-default route can be unresolved until the first fallback. Its
      // empty inherited placeholder must not discard the known target route.
      const from = typeof details.from?.model === 'string' && details.from.model.trim()
        ? executionRoute(details.from) : null
      const reason = String(details.reason ?? '').slice(0, 600)
      const skipped = (Array.isArray(details.skipped) ? details.skipped : []).map((item) => ({
        ...executionRoute(item), reason: String(item.reason ?? '').slice(0, 300),
      }))
      this.#event('model_route_selected', ticket, id + ' selected ' + [route.provider, route.model].filter(Boolean).join('/'), {
        childId: ticket.childId, lease: ticket.lease, phase: details.phase, route, from, reason, skipped,
      })
      return true
    })
  }

  modelRoutes() {
    return latestModelRoutes(this.#db)
  }

  workerLifecycles() {
    return readWorkerLifecycles(this.#db)
  }

  recordWorkerActivity(id, lease, childId, kind, at = Date.now()) {
    if (!['model-step', 'tool'].includes(kind)) throw new TypeError('Unknown worker activity')
    if (!Number.isSafeInteger(at) || at < 0) throw new TypeError('Invalid activity time')
    return this.#transaction(() => {
      const t = this.get(id)
      if (this.meta()?.mode === 'cancelled' || t?.status !== 'RUNNING' || t.lease !== lease || t.childId !== childId)
        return false
      return this.#db.prepare(`UPDATE worker_lifecycle SET lastActivityAt=MAX(lastActivityAt,?),lastActivityKind=?
        WHERE ticketId=? AND lease=? AND childId=? AND stopRequestedAt IS NULL`)
        .run(at, kind, id, lease, childId).changes === 1
    })
  }

  warnWorker(id, lease, reason, at = Date.now()) {
    return this.#transaction(() => {
      const t = this.get(id)
      if (t?.status !== 'RUNNING' || t.lease !== lease || this.meta()?.mode === 'cancelled') return false
      const changed = this.#db.prepare(`UPDATE worker_lifecycle SET softTimeoutAt=?,softTimeoutReason=?
        WHERE ticketId=? AND lease=? AND softTimeoutAt IS NULL AND stopRequestedAt IS NULL`)
        .run(at, reason, id, lease).changes
      if (!changed) return false
      this.#event('worker_soft_timeout', t,
        'Worker ' + reason + ' threshold reached; diagnostic only. Inspect progress or use dag_stop for this ticket.',
        { lease, reason, at }, true)
      return true
    })
  }

  // Revocation and its durable receipt commit before the adapter receives stop.
  stopWorker(id, lease) {
    return this.#transaction(() => {
      const t = this.get(id), run = this.meta()
      if (t?.status !== 'RUNNING' || t.lease !== lease || this.#hasIntent(id)) return false
      const prelaunch = run ? this.#prelaunchDispatch(t) : null
      const now = Date.now()
      this.#db.prepare(`UPDATE worker_lifecycle SET stopRequestedAt=? WHERE ticketId=? AND lease=?`)
        .run(now, id, lease)
      this.#db.prepare("UPDATE tickets SET status='NEEDS_ATTENTION',lease=NULL,message=? WHERE id=? AND lease=?")
        .run('Stop requested; worker authorization revoked. Waiting for termination confirmation.', id, lease)
      if (prelaunch) this.#releaseUnusedReservation(dispatchIdentity(run.runId, t))
      this.#event('worker_stop_requested', t, 'Worker stop requested; execution lease revoked', { lease, at: now })
      return true
    })
  }

  recordWorkerStop(id, lease, { confirmed, error = null }) {
    return this.#transaction(() => {
      const life = this.#db.prepare('SELECT * FROM worker_lifecycle WHERE ticketId=? AND lease=?').get(id, lease)
      if (!life?.stopRequestedAt || life.stoppedAt || (!confirmed && life.stopError)) return false
      const now = Date.now()
      const note = confirmed
        ? 'Worker stopped. The retained worktree can be resumed with dag_retry.'
        : 'Worker stop is unconfirmed; the old worktree must not be reused without proof of termination. Wait for any pending Git or cleanup work to finish before retrying; use isolated retry when termination remains unconfirmed. ' + String(error ?? '')
      this.#db.prepare('UPDATE worker_lifecycle SET stoppedAt=?,stopError=? WHERE ticketId=? AND lease=?')
        .run(confirmed ? now : null, confirmed ? null : String(error ?? 'No termination confirmation'), id, lease)
      const t = this.get(id)
      if (t?.attempt === life.attempt && t.childId === life.childId && t.status === 'NEEDS_ATTENTION' && t.lease === null)
        this.#db.prepare('UPDATE tickets SET message=? WHERE id=?').run(note, id)
      this.#event(confirmed ? 'worker_stopped' : 'worker_stop_unconfirmed',
        { id, attempt: life.attempt }, note, { lease, at: now }, true)
      return true
    })
  }

  // Detached verifier paths are never reused. Retain an exact historical exit
  // fact so a later cleanup cannot infer that an unknown activation stopped.
  recordVerifierExit(identity) {
    return this.#transaction(() => {
      if (this.meta()?.runId !== identity.runId || !this.get(identity.ticketId)?.finalVerifier ||
          !this.#db.prepare(`SELECT 1 FROM worker_lifecycle
            WHERE ticketId=? AND attempt=? AND childId=? AND lease=?`)
            .get(identity.ticketId, identity.attempt, identity.childId, identity.lease) ||
          this.#db.prepare(`SELECT 1 FROM events WHERE type='final_verifier_exited' AND ticketId=?
            AND attempt=? AND json_extract(details,'$.lease')=?`).get(identity.ticketId, identity.attempt, identity.lease))
        return false
      this.#event('final_verifier_exited', { id: identity.ticketId, attempt: identity.attempt },
        'Detached verifier exit confirmed', identity)
      return true
    })
  }

  retiredVerifierPaths() {
    return new Map(this.#db.prepare(`
      SELECT json_extract(c.details,'$.path') AS path, json_extract(c.details,'$.baseSha') AS sha
      FROM events c JOIN tickets t ON t.id=c.ticketId JOIN worker_lifecycle w
        ON w.ticketId=c.ticketId AND w.attempt=c.attempt
        AND w.lease=json_extract(c.details,'$.lease') AND w.childId=json_extract(c.details,'$.childId')
      WHERE c.type='claimed' AND json_extract(t.definition,'$.finalVerifier')=1 AND
        (w.stoppedAt IS NOT NULL OR EXISTS (
          SELECT 1 FROM events e WHERE e.ticketId=c.ticketId AND e.attempt=c.attempt
          AND json_extract(e.details,'$.lease')=w.lease AND json_extract(e.details,'$.childId')=w.childId
          AND (e.type IN ('final_verifier_exited','final_verifier_receipt')
            OR (e.type='dispatch_reconciled' AND json_extract(e.details,'$.outcome')='not_started'))
        ))
    `).all().map(({ path, sha }) => [path, sha]))
  }

  // The launch boundary must be committed before calling the host. Missing
  // acknowledgement then means "unknown", never "safe to launch again".
  recordDispatch(id, identity, phase, messageId = null) {
    if (!dispatchPhases.includes(phase) || phase === 'claimed') throw new TypeError('invalid dispatch phase')
    if (messageId !== null) text(messageId, 'dispatch messageId')
    return this.#transaction(() => {
      const ticket = this.get(id), run = this.meta()
      if (!ticket || run?.mode === 'cancelled' || ticket.status !== 'RUNNING' ||
          !sameDispatch(run, ticket, identity)) return false
      const prior = dispatchForTicket(latestDispatches(this.events()), ticket)
      if (!prior || prior.lease !== ticket.lease) return false
      const before = dispatchPhases.indexOf(prior.phase), after = dispatchPhases.indexOf(phase)
      if (after === before) return true
      if (after !== before + 1) return false
      this.#event('dispatch_phase', ticket, 'Dispatch ' + phase, { ...identity, phase, messageId })
      return true
    })
  }

  reconcileDispatch(id, identity, { outcome, sourceSha = null, message, handoff }) {
    const target = { not_started: 'PENDING', completion_adopted: 'SUBMITTED', uncertain: 'NEEDS_ATTENTION' }[outcome]
    if (!target) throw new TypeError('invalid dispatch recovery outcome')
    text(message, 'dispatch recovery message')
    if (target === 'SUBMITTED') text(sourceSha, 'submitted sourceSha')
    return this.#transaction(() => {
      const ticket = this.get(id), run = this.meta()
      if (!ticket || ticket.status !== 'RUNNING' || !sameDispatch(run, ticket, identity)) return false
      if (ticket.finalVerifier && target === 'SUBMITTED') return false
      if (run.mode === 'cancelled' && target !== 'NEEDS_ATTENTION') return false
      const prior = dispatchForTicket(latestDispatches(this.events()), ticket)
      if (!prior || prior.lease !== ticket.lease) return false
      if (outcome === 'not_started' && !['claimed', 'workspace_ready'].includes(prior.phase)) return false
      this.#db.prepare('UPDATE tickets SET status=?,lease=?,sourceSha=?,message=? WHERE id=? AND lease=?')
        .run(target, target === 'PENDING' ? null : ticket.lease, sourceSha, message, id, ticket.lease)
      const budgetReleased = outcome === 'not_started' ? this.#releaseUnusedReservation(identity) : false
      if (target === 'SUBMITTED' && handoff) this.#storeHandoff(ticket, run, sourceSha, handoff)
      this.#event('dispatch_reconciled', ticket, message, {
        ...identity, outcome, phase: prior.phase, ...(budgetReleased && { budgetReleased: true }),
      })
      this.#event(target.toLowerCase(), ticket, message,
        { from: 'RUNNING', to: target, lease: ticket.lease, sourceSha }, target === 'NEEDS_ATTENTION')
      return true
    })
  }

  requeueRejectedActivation(id, identity, { code = 'ACTIVATION_LIMIT_REACHED', message }) {
    if (code !== 'ACTIVATION_LIMIT_REACHED') throw new TypeError('unsupported activation rejection code')
    text(message, 'activation rejection message')
    return this.#transaction(() => {
      const ticket = this.get(id), run = this.meta()
      if (!ticket || !run || run.mode === 'cancelled' || ticket.status !== 'RUNNING' ||
          !sameDispatch(run, ticket, identity)) return false
      const prior = dispatchForTicket(latestDispatches(this.events()), ticket)
      if (!prior || prior.lease !== ticket.lease || prior.phase !== 'launch_requested') return false
      this.#db.prepare("UPDATE tickets SET status='PENDING',lease=NULL,message=? WHERE id=? AND status='RUNNING' AND lease=?")
        .run(message, id, ticket.lease)
      const budgetReleased = this.#releaseUnusedReservation(identity)
      this.#event('dispatch_reconciled', ticket, message, {
        ...identity, outcome: 'not_started', phase: prior.phase, code,
        ...(budgetReleased && { budgetReleased: true }),
      })
      this.#event('pending', ticket, message, {
        from: 'RUNNING', to: 'PENDING', lease: ticket.lease, message, code,
        ...(budgetReleased && { budgetReleased: true }),
      })
      return true
    })
  }

  move(id, lease, from, to, patch = {}, eventDetails = {}) {
    if (!MOVES[from]?.includes(to)) throw new TypeError('invalid ticket transition: ' + from + ' -> ' + to)
    const entries = Object.entries(record(patch, 'patch'))
    const extra = eventDetails === undefined ? {} : record(eventDetails, 'eventDetails')
    for (const [field, value] of entries) {
      if (!EDITABLE.has(field)) throw new TypeError('unsupported ticket field: ' + field)
      if (value !== null && typeof value !== 'string') throw new TypeError('invalid value for ' + field)
    }
    return this.#transaction(() => {
      const ticket = this.get(id), run = this.meta()
      if (!ticket || ticket.status !== from || ticket.lease !== lease) return false
      if (run?.mode === 'cancelled' && (to === 'PENDING' || to === 'SUBMITTED')) return false
      if (ticket.status === 'NEEDS_ATTENTION' && this.#hasIntent(id)) return false
      if (to === 'SUBMITTED') {
        if (ticket.finalVerifier || lease === null) return false
        // A late result may only return through the same non-revoked lease.
        // Its caller must verify the durable Git receipt before this CAS.
        const source =
          from === 'NEEDS_ATTENTION'
            ? patch.sourceSha
            : Object.hasOwn(patch, 'sourceSha')
              ? patch.sourceSha
              : ticket.sourceSha
        text(source, 'submitted sourceSha')
      }
      const releasePrelaunch =
        from === 'RUNNING' &&
        !['SUBMITTED', 'PUBLISHING', 'INTEGRATED'].includes(to) &&
        Boolean(run && this.#prelaunchDispatch(ticket))
      const fields = ['status=?', ...entries.map(([field]) => field + '=?')]
      if (to === 'PENDING') fields.push('lease=NULL')
      this.#db
        .prepare('UPDATE tickets SET ' + fields.join(',') + ' WHERE id=? AND status=? AND lease IS ?')
        .run(to, ...entries.map(([, v]) => v), id, from, lease)
      if (releasePrelaunch) this.#releaseUnusedReservation(dispatchIdentity(run.runId, ticket))
      if (from === 'PUBLISHING' && to === 'SUBMITTED')
        this.#db.prepare('DELETE FROM intents WHERE ticketId=? AND lease=?').run(id, lease)
      this.#event(
        to.toLowerCase(),
        ticket,
        patch.message ?? id + ' ' + to,
        { ...extra, from, to, lease, ...patch },
        RETRYABLE_STATUSES.has(to),
      )
      return true
    })
  }

  // Stage a bounded declaration before reading the inbox. It is not an accepted
  // report and is never exposed to consumers. One slot per producer; the exact
  // execution identity and Git source must still match on adoption.
  stageHandoff(row, sourceSha, { detail, detailTruncated, parsedOutcome }) {
    const report = JSON.stringify({
      detail: typeof detail === 'string' ? detail.slice(0, WORKER_REPORT_LIMIT) : undefined,
      detailTruncated: detailTruncated === true || detail?.length > WORKER_REPORT_LIMIT,
      ...(parsedOutcome && { parsedOutcome }),
    })
    return this.#db.prepare(`INSERT OR REPLACE INTO pending_handoffs
      SELECT id,attempt,childId,lease,?,? FROM tickets
      WHERE id=? AND status='RUNNING' AND attempt=? AND childId=? AND lease=?`)
      .run(sourceSha, report, row.id, row.attempt, row.childId, row.lease).changes === 1
  }

  pendingHandoff(row, sourceSha) {
    const pending = this.#db.prepare(`SELECT report FROM pending_handoffs
      WHERE ticketId=? AND attempt=? AND childId=? AND lease=? AND sourceSha=?`)
      .get(row.id, row.attempt, row.childId, row.lease, sourceSha)
    return pending ? JSON.parse(pending.report) : null
  }

  #storeHandoff(ticket, run, sourceSha, { detail, detailTruncated, parsedOutcome, artifacts = [] }) {
    const { id, attempt, childId, lease } = ticket
    const report = normalizeWorkerReport(detail, detailTruncated, parsedOutcome)
    if (artifacts.length) {
      const used = this.#db.prepare('SELECT COALESCE(SUM(size),0) AS used FROM artifacts').get().used
      if (used + artifacts.reduce((n, a) => n + a.size, 0) > artifactRunLimit)
        throw new Error('Run artifact registry reached its 64 MiB limit')
      const put = this.#db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      for (const a of artifacts) {
        if (!ticket.produces?.includes(a.name) || !ArrayBuffer.isView(a.bytes) || a.bytes.byteLength !== a.size)
          throw new Error('Invalid captured artifact')
        put.run(artifactId(run.runId, ticket, a), id, attempt, childId, lease, sourceSha,
          a.name, a.relativePath, a.sha256, a.mediaType, a.size, a.bytes)
      }
    }
    if (report) this.#event('worker_report', ticket, 'Worker handoff report recorded', {
      ...report, runId: run.runId, ticketId: id, attempt, childId, lease, sourceSha,
    })
    if (ticket.produces?.length)
      this.#db.prepare('DELETE FROM pending_handoffs WHERE ticketId=?').run(id)
  }

  /** The caller must verify the Git completion receipt before entering this transaction. */
  submitReceipt(id, lease, receipt, { retry = false } = {}) {
    const { attempt, childId, sourceSha, message } = receipt
    const from = retry ? 'NEEDS_ATTENTION' : 'RUNNING'
    text(sourceSha, 'submitted sourceSha')
    text(message, 'submission message')
    return this.#transaction(() => {
      const ticket = this.get(id), run = this.meta()
      if (!ticket || ticket.finalVerifier || run?.mode === 'cancelled' || ticket.status !== from ||
          ticket.lease !== lease || !lease || ticket.attempt !== attempt || ticket.childId !== childId ||
          (retry && this.#hasIntent(id))) return false
      this.#db.prepare("UPDATE tickets SET status='SUBMITTED',sourceSha=?,message=? WHERE id=?")
        .run(sourceSha, message, id)
      this.#event('submitted', ticket, message, { from, to: 'SUBMITTED', lease, sourceSha, message })
      this.#storeHandoff(ticket, run, sourceSha, receipt)
      return true
    })
  }

  /**
   * Complete a read-only ticket atomically (RUNNING -> INTEGRATED) without
   * advancing run.tipSha or touching the Git merge lane. Persists any captured
   * artifacts (and auto-synthesizes the built-in `report.md` artifact up to
   * 64 KiB from `detail` when not already supplied) bound to `reviewedSha`.
   */
  completeReadOnly(
    id,
    lease,
    { attempt, childId, reviewedSha, message, detail, detailTruncated, parsedOutcome, artifacts = [], complete = true },
  ) {
    return this.#completeWithoutCommit(id, lease, {
      attempt,
      childId,
      reviewedSha,
      message,
      detail,
      detailTruncated,
      parsedOutcome,
      artifacts,
      complete,
      requireReadOnly: true,
    })
  }

  /**
   * Complete a read-only or verifier/acceptance ticket that explicitly declared
   * `no_changes` (RUNNING -> INTEGRATED) without advancing run.tipSha. Persists
   * `report.md` and the bounded worker report bound to `reviewedSha`.
   */
  completeNoChanges(
    id,
    lease,
    { attempt, childId, reviewedSha, message, detail, detailTruncated, parsedOutcome, artifacts = [], complete = true },
  ) {
    return this.#completeWithoutCommit(id, lease, {
      attempt,
      childId,
      reviewedSha,
      message,
      detail,
      detailTruncated,
      parsedOutcome,
      artifacts,
      complete,
      requireReadOnly: false,
    })
  }

  #completeWithoutCommit(
    id,
    lease,
    { attempt, childId, reviewedSha, message, detail, detailTruncated, parsedOutcome, artifacts = [], complete = true, requireReadOnly },
  ) {
    text(reviewedSha, 'reviewedSha')
    text(message, 'completion message')
    if (!Array.isArray(artifacts)) throw new TypeError('artifacts must be an array')
    const report = normalizeWorkerReport(detail, detailTruncated, parsedOutcome)
    const builtInReport = artifacts.some((a) => a?.name === READ_ONLY_REPORT_ARTIFACT)
      ? null
      : buildReadOnlyReportArtifact(detail)
    const allArtifacts = builtInReport ? [...artifacts, builtInReport] : artifacts
    return this.#transaction(() => {
      const ticket = this.get(id),
        run = this.meta()
      if (!ticket) return false
      if (requireReadOnly) {
        if (!isReadOnlyTicket(ticket)) throw new TypeError(id + ' is not a read-only ticket')
      } else if (!allowsNoChangesCompletion(ticket)) {
        throw new TypeError(id + ' cannot complete with no_changes')
      }
      if (
        run?.mode === 'cancelled' ||
        ticket.status !== 'RUNNING' ||
        ticket.lease !== lease ||
        !lease ||
        ticket.attempt !== attempt ||
        ticket.childId !== childId
      ) {
        return false
      }
      const changed = this.#db
        .prepare(
          "UPDATE tickets SET status='INTEGRATED', sourceSha=?, landedSha=?, message=? WHERE id=? AND status='RUNNING' AND lease=?",
        )
        .run(reviewedSha, reviewedSha, message, id, lease)
      if (changed.changes !== 1) return false
      const updated = this.get(id)
      if (allArtifacts.length) {
        const used = this.#db.prepare('SELECT COALESCE(SUM(size),0) AS used FROM artifacts').get().used
        if (used + allArtifacts.reduce((n, a) => n + (a?.size ?? 0), 0) > artifactRunLimit)
          throw new Error('Run artifact registry reached its 64 MiB limit')
        const put = this.#db.prepare('INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        for (const a of allArtifacts) {
          const allowed = a?.name === READ_ONLY_REPORT_ARTIFACT || ticket.produces?.includes(a?.name)
          if (!allowed || !ArrayBuffer.isView(a.bytes) || a.bytes.byteLength !== a.size)
            throw new Error('Invalid captured artifact')
          put.run(
            artifactId(run.runId, updated, a),
            id,
            attempt,
            childId,
            lease,
            reviewedSha,
            a.name,
            a.relativePath,
            a.sha256,
            a.mediaType,
            a.size,
            a.bytes,
          )
        }
      }
      if (report) {
        this.#event('worker_report', updated, 'Worker handoff report recorded', {
          ...report,
          runId: run.runId,
          ticketId: id,
          attempt,
          childId,
          lease,
          sourceSha: reviewedSha,
        })
      }
      const readOnly = isReadOnlyTicket(ticket)
      this.#event(
        'integrated',
        updated,
        readOnly ? id + ' completed (read-only)' : id + ' completed (no_changes)',
        {
          lease,
          landedSha: reviewedSha,
          reviewedSha,
          ...(readOnly ? { readOnly: true } : { noChanges: true }),
          ...(report?.outcome && { outcome: report.outcome }),
        },
      )
      if (complete && run.mode !== 'cancelled' && this.allResolved()) {
        this.#announceRunResult(run.tipSha)
      }
      return true
    })
  }

  /**
   * Atomically settle a RUNNING attempt into REJECTED, BLOCKED, or NEEDS_ATTENTION,
   * persisting any worker report (with sourceSha: null) and emitting a captain notice.
   */
  recordOutcome(
    id,
    lease,
    {
      attempt,
      childId,
      status,
      outcome = null,
      reason = null,
      message,
      detail,
      detailTruncated = false,
      parsedOutcome,
    },
  ) {
    if (!RETRYABLE_STATUSES.has(status)) throw new TypeError('invalid worker outcome status: ' + status)
    text(message, 'outcome message')
    const report = normalizeWorkerReport(detail, detailTruncated, parsedOutcome)
    const effectiveOutcome = outcome ?? report?.outcome ?? null
    const effectiveReason = (typeof reason === 'string' && reason.trim()) ? reason.trim().slice(0, 600) : (report?.reason ?? null)
    return this.#transaction(() => {
      const ticket = this.get(id),
        run = this.meta()
      if (
        !ticket ||
        !run ||
        ticket.status !== 'RUNNING' ||
        ticket.lease !== lease ||
        !lease ||
        ticket.attempt !== attempt ||
        ticket.childId !== childId
      ) {
        return false
      }
      if (run.mode === 'cancelled' && status !== 'NEEDS_ATTENTION') return false
      const moved = this.move(
        id,
        lease,
        'RUNNING',
        status,
        { message },
        {
          ...(effectiveOutcome && { outcome: effectiveOutcome }),
          ...(effectiveReason && { reason: effectiveReason }),
        },
      )
      if (!moved) return false
      if (report) {
        this.#event('worker_report', this.get(id), 'Worker final report recorded', {
          ...report,
          ...(effectiveOutcome && { outcome: effectiveOutcome }),
          ...(effectiveReason && { reason: effectiveReason }),
          runId: run.runId,
          ticketId: id,
          attempt,
          childId,
          lease,
          sourceSha: null,
        })
      }
      return true
    })
  }

  /**
   * Persist a worker report for an attempt whose ticket row was already transitioned
   * (e.g., stopped via stopWorker, deferred on transient retry, or cancelled).
   */
  recordWorkerReport(
    id,
    {
      attempt,
      childId,
      lease = null,
      sourceSha = null,
      detail,
      detailTruncated = false,
      outcome = null,
      reason = null,
      parsedOutcome,
    },
  ) {
    const report = normalizeWorkerReport(detail, detailTruncated, parsedOutcome)
    if (!report) return false
    const effectiveOutcome = outcome ?? report.outcome ?? null
    const effectiveReason = (typeof reason === 'string' && reason.trim()) ? reason.trim().slice(0, 600) : (report.reason ?? null)
    return this.#transaction(() => {
      const ticket = this.get(id),
        run = this.meta()
      if (!ticket || !run || ticket.attempt !== attempt || ticket.childId !== childId) return false
      const dup = this.#db
        .prepare(
          "SELECT 1 FROM events WHERE type='worker_report' AND ticketId=? AND attempt=? AND json_extract(details,'$.childId')=? LIMIT 1",
        )
        .get(id, attempt, childId)
      if (dup) return false
      this.#event('worker_report', ticket, 'Worker final report recorded', {
        ...report,
        ...(effectiveOutcome && { outcome: effectiveOutcome }),
        ...(effectiveReason && { reason: effectiveReason }),
        runId: run.runId,
        ticketId: id,
        attempt,
        childId,
        ...(lease !== null && { lease }),
        sourceSha,
      })
      return true
    })
  }

  integratedArtifacts() {
    return this.#db.prepare(`SELECT a.artifactId,a.ticketId,a.attempt,a.sourceSha,a.name,
      a.relativePath,a.sha256,a.mediaType,a.size FROM artifacts a JOIN tickets t ON t.id=a.ticketId
      WHERE t.status='INTEGRATED' AND t.attempt=a.attempt AND t.childId=a.childId AND t.sourceSha=a.sourceSha
      ORDER BY t.position,a.name`).all()
  }

  artifact(id) {
    return this.#db.prepare(`SELECT a.* FROM artifacts a JOIN tickets t ON t.id=a.ticketId
      WHERE a.artifactId=? AND t.status='INTEGRATED' AND t.attempt=a.attempt
      AND t.childId=a.childId AND t.sourceSha=a.sourceSha`).get(id)
  }

  workerReports() {
    return latestWorkerReports(this.#db)
  }

  #hasIntent(id) {
    return Boolean(this.#db.prepare('SELECT 1 FROM intents WHERE ticketId=?').get(id))
  }

  intent(id, lease, { oldTip, sourceSha, candidateSha }) {
    for (const [field, value] of Object.entries({ oldTip, sourceSha, candidateSha })) text(value, field)
    return this.#transaction(() => {
      const run = this.meta()
      if (run?.mode !== 'active' || run.tipSha !== oldTip) return false
      // One serial publisher per run, including unresolved publication failures.
      if (this.#db.prepare('SELECT 1 FROM intents LIMIT 1').get()) return false
      const ticket = this.get(id)
      if (
        !ticket ||
        ticket.status !== 'SUBMITTED' ||
        ticket.lease !== lease ||
        ticket.sourceSha !== sourceSha
      )
        return false
      this.#db
        .prepare('INSERT INTO intents VALUES (?, ?, ?, ?, ?)')
        .run(id, lease, oldTip, sourceSha, candidateSha)
      this.#db.prepare("UPDATE tickets SET status='PUBLISHING' WHERE id=?").run(id)
      this.#event('publishing', ticket, 'Candidate ready to publish', {
        lease,
        oldTip,
        sourceSha,
        candidateSha,
      })
      return true
    })
  }

  intents() {
    return this.#db
      .prepare(
        'SELECT ticketId AS id,ticketId,lease,oldTip,sourceSha,candidateSha FROM intents ORDER BY rowid',
      )
      .all()
      .map((r) => ({ ...r }))
  }

  /** The exclusive coordinator must first establish that Git still points to oldTip. */
  abandonIntent(id, lease) {
    return this.#transaction(() => {
      if (this.meta()?.mode !== 'cancelled') return false
      const intent = this.#db.prepare('SELECT * FROM intents WHERE ticketId=? AND lease=?').get(id, lease)
      if (!intent) return false
      const note = 'Cancelled before publishing the verified candidate'
      const changed = this.#db
        .prepare(
          "UPDATE tickets SET status='CANCELLED',message=? WHERE id=? AND lease=? AND status='PUBLISHING'",
        )
        .run(note, id, lease)
      if (changed.changes !== 1) return false
      this.#db.prepare('DELETE FROM intents WHERE ticketId=? AND lease=?').run(id, lease)
      this.#event('cancelled', this.get(id), note, intent)
      return true
    })
  }

  /**
   * @param options.complete - false in end modes: the last integration does not
   * complete the run, completeRun does after the final full check.
   */
  finish(id, lease, landedSha, { complete = true } = {}) {
    return this.#transaction(() => {
      const publishing = this.#db
        .prepare('SELECT oldTip,candidateSha FROM intents WHERE ticketId=? AND lease=?')
        .get(id, lease)
      const run = this.meta()
      if (!publishing || publishing.candidateSha !== landedSha || publishing.oldTip !== run?.tipSha)
        return false
      const change = this.#db
        .prepare(
          "UPDATE tickets SET status='INTEGRATED', landedSha=? WHERE id=? AND status IN ('PUBLISHING','NEEDS_ATTENTION') AND lease=?",
        )
        .run(landedSha, id, lease)
      if (change.changes !== 1) return false
      this.#db
        .prepare('UPDATE run SET tipSha=? WHERE singleton=1 AND tipSha=?')
        .run(landedSha, publishing.oldTip)
      this.#db.prepare('DELETE FROM intents WHERE ticketId=? AND lease=?').run(id, lease)
      this.#event('integrated', this.get(id), id + ' integrated', { lease, landedSha })
      if (
        complete &&
        run.mode !== 'cancelled' &&
        this.allResolved()
      ) {
        this.#announceRunResult(landedSha)
      }
      return true
    })
  }

  supersessions() { return readSupersessions(this.#db) }

  allResolved({ productsOnly = false } = {}) {
    const rows = this.tickets()
    const unresolved = rows.filter((t) =>
      t.status !== 'INTEGRATED' && (!productsOnly || !t.finalVerifier))
    if (!unresolved.length) return true
    const byId = new Map(rows.map((t) => [t.id, t]))
    const valid = effectiveSupersessions(this.supersessions(), byId)
    return unresolved.every((t) => t.status === 'CANCELLED' && valid.has(t.id))
  }

  productsResolved() { return this.allResolved({ productsOnly: true }) }
  candidateKey() { return candidateKey(this.#db) }
  finalVerification() { return readFinalVerification(this.#db) }
  finalChecksSettled(tipSha) { return readFinalChecks(this.#db, tipSha) }
  finalVerified(tipSha) { return readFinalChecks(this.#db, tipSha, { passedOnly: true }) }

  #reopenVerifier(ticket) {
    this.#db.prepare(`UPDATE tickets SET status='PENDING', lease=NULL, baseSha=NULL, childId=NULL,
      path=NULL, branch=NULL, sourceSha=NULL, landedSha=NULL, message=NULL, retryAt=0, autoRetries=0
      WHERE id=?`).run(ticket.id)
    this.#event('final_verifier_stale', ticket, 'Verification scope changed; awaiting the new candidate',
      { candidateSha: ticket.baseSha })
  }

  retireStaleVerification(identity, key, { activationRejected = false } = {}) {
    return this.#transaction(() => {
      const ticket = this.get(identity.ticketId), run = this.meta()
      if (!ticket?.finalVerifier || ticket.status !== 'RUNNING' || run.mode === 'cancelled' ||
          !sameDispatch(run, ticket, identity) || key === this.candidateKey()) return false
      const prior = dispatchForTicket(latestDispatches(this.events()), ticket)
      const canRelease = Boolean(prior && prior.lease === ticket.lease && (
        ['claimed', 'workspace_ready'].includes(prior.phase) ||
        (activationRejected && prior.phase === 'launch_requested')
      ))
      if (canRelease) this.#releaseUnusedReservation(identity)
      this.#reopenVerifier(ticket)
      return true
    })
  }

  // The dispatch, checked-out commit and frozen scope are host facts; only
  // the per-criterion observations and verdict come from the worker.
  submitVerification(identity, key, result) {
    return this.#transaction(() => {
      const ticket = this.get(identity.ticketId), run = this.meta()
      if (!ticket?.finalVerifier || ticket.status !== 'RUNNING' || run.mode === 'cancelled' ||
          !sameDispatch(run, ticket, identity)) return false
      // Pausing stops admission, not a verifier already reading this exact
      // candidate. A safety hold, unlike a user pause, cannot accept results.
      if (run.diagnostic || ticket.baseSha !== run.tipSha || key !== this.candidateKey() ||
          !this.productsResolved() || !this.finalChecksSettled(run.tipSha)) {
        this.#reopenVerifier(ticket)
        return false
      }
      const receipt = parseVerifierReceipt(result.detail, result.detailTruncated, run.tipSha,
        finalCriteria(ticket, this.tickets()))
      const passed = receipt.verdict === 'PASS'
      const explanation = receipt.results.filter(r => r.status !== 'PASS')
        .map(r => r.criterion + ': ' + r.evidence).join('; ').slice(0, 2400)
      const message = ticket.id + ' ' + receipt.verdict + ' at ' + run.tipSha +
        (passed ? '' : ': ' + explanation + '. Retry this verifier after resolving the blocker, or append a repair with dag_add.')
      this.#db.prepare('UPDATE tickets SET status=?,landedSha=?,message=? WHERE id=?')
        .run(passed ? 'INTEGRATED' : 'NEEDS_ATTENTION', passed ? run.tipSha : null, message, ticket.id)
      this.#event('final_verifier_receipt', ticket, message, { ...identity, key, ...receipt }, !passed)
      this.#event(passed ? 'integrated' : 'needs_attention', ticket, message,
        { from: 'RUNNING', lease: ticket.lease, finalVerifier: true, landedSha: passed ? run.tipSha : null })
      if (passed && this.allResolved()) this.#announceRunResult(run.tipSha)
      return true
    })
  }

  supersede(id, { attempt, replacementId, replacementSha, tipSha, reason, mode = 'manual', actor = 'authenticated-owner' }) {
    text(reason, 'supersede reason')
    if (!reason.trim() || reason.length > 2000) throw new Error('A reason of 1 to 2000 characters is required')
    if (mode !== 'manual' && mode !== 'auto') throw new TypeError('supersede mode must be manual or auto')
    text(actor, 'supersede actor')
    const cleanActor = actor.trim()
    return this.#transaction(() => {
      const run = this.meta(), old = this.get(id), next = this.get(replacementId)
      if (run?.mode !== 'active' || run.tipSha !== tipSha || !RETRYABLE_STATUSES.has(old?.status) ||
          old.attempt !== attempt || old.attempt < 1 || old.landedSha || next?.status !== 'INTEGRATED' ||
          !replacementSha || next.landedSha !== replacementSha ||
          old.finalVerifier || next.finalVerifier ||
          this.#db.prepare("SELECT 1 FROM dependencies d JOIN tickets t ON t.id=d.ticketId WHERE d.upstream=? AND json_extract(t.definition,'$.finalVerifier') IS NOT 1").get(id) ||
          this.#db.prepare('SELECT 1 FROM intents WHERE ticketId=?').get(id) ||
          !old.verify.every((name) => next.verify.includes(name)) ||
          !this.#db.prepare('SELECT 1 FROM tickets a JOIN tickets b ON b.position>a.position WHERE a.id=? AND b.id=?').get(id,replacementId))
        return false
      this.#db.prepare("UPDATE tickets SET status='CANCELLED',lease=NULL WHERE id=?").run(id)
      this.#event('ticket_superseded', this.get(id), id + ' superseded by ' + replacementId, {
        replacementId, replacementSha, tipSha, reason: reason.trim(), mode, actor: cleanActor,
      })
      if (!END_MODES.has(integrationOf(run.manifest).mode) && this.allResolved()) this.#announceRunResult(tipSha)
      return true
    })
  }

  /**
   * Record an audit event when a declarative auto-supersede is skipped at
   * integration time because a runtime guard did not hold. Emits a captain
   * notification without holding the run or changing any ticket status.
   */
  recordSupersedeSkipped(
    id,
    { attempt = null, replacementId, replacementSha = null, tipSha = null, reason, declaredReason = null },
  ) {
    if (id !== null && id !== undefined) text(id, 'ticket id')
    if (attempt !== null && (!Number.isSafeInteger(attempt) || attempt < 0))
      throw new TypeError('attempt must be a nonnegative integer or null')
    text(replacementId, 'replacementId')
    if (replacementSha !== null) text(replacementSha, 'replacementSha')
    if (tipSha !== null) text(tipSha, 'tipSha')
    text(reason, 'supersede skip reason')
    if (declaredReason !== null && (typeof declaredReason !== 'string' || declaredReason.includes('\0')))
      throw new TypeError('declaredReason must be a string or null')
    const cleanReason = reason.trim()
    const cleanDeclared = typeof declaredReason === 'string' && declaredReason.trim() ? declaredReason.trim() : null
    return this.#transaction(() => {
      if (!this.meta()) return false
      const existing = id ? this.get(id) : null
      const ticket = existing
        ? { id: existing.id, attempt: attempt ?? existing.attempt }
        : null
      const details = {
        ...(id ? { targetId: id } : {}),
        replacementId,
        ...(replacementSha !== null && { replacementSha }),
        ...(tipSha !== null && { tipSha }),
        reason: cleanReason,
        ...(cleanDeclared !== null && { declaredReason: cleanDeclared }),
        mode: 'auto',
        actor: 'dag_add',
      }
      const targetLabel = id ?? '(unknown)'
      const message = 'Auto-supersede of ' + targetLabel + ' by ' + replacementId + ' skipped: ' + cleanReason
      this.#event('ticket_supersede_skipped', ticket, message, details, true)
      return true
    })
  }

  // Settle the command stage only. A required independent verifier still
  // has to run, even when there are no commands for this candidate.
  completeRun(tipSha, { checks = [], key = this.candidateKey() } = {}) {
    text(tipSha, 'tipSha')
    return this.#transaction(() => {
      const run = this.meta()
      if (run?.mode !== 'active' || run.tipSha !== tipSha || !this.productsResolved() ||
          key !== this.candidateKey()) return false
      const expected = new Set(this.tickets().flatMap(t => t.verify))
      if (expected.size !== checks.length || !checks.every(id => expected.delete(id)))
        throw new Error('Final checks must cover exactly the frozen check IDs')
      if (!this.finalChecksSettled(tipSha)) {
        this.#event(checks.length ? 'final_verified' : 'final_checks_unconfigured', null,
          (checks.length ? 'Final checks passed at ' : 'No automated checks configured at ') + tipSha,
          { checks, key, tipSha })
      }
      if (!this.allResolved()) return false
      this.#announceRunResult(tipSha)
      return true
    })
  }

  #reviewReady(run) {
    if (run.mode === 'cancelled' || run.diagnostic || !this.allResolved()) return false
    const verification = this.finalVerification()
    if (verification && !['passed', 'skipped'].includes(verification.state)) return false
    return (!END_MODES.has(integrationOf(run.manifest).mode) && !verification) ||
      this.finalChecksSettled(run.tipSha)
  }

  reviewStatus() {
    const run = this.meta()
    return run?.manifest.reviewGate ? reviewCandidate(this.#db, run, this.#reviewReady(run)) : null
  }

  complete() {
    const run = this.meta()
    return this.#reviewReady(run) && (!run.manifest.reviewGate || this.reviewStatus()?.state === 'approved')
  }

  #announceRunResult(tipSha) {
    const run = this.meta()
    if (!this.#reviewReady(run)) return
    const review = this.reviewStatus()
    if (run.manifest.reviewGate && review?.state !== 'approved') {
      if (review?.state === 'pending' && !this.#db.prepare(
        "SELECT 1 FROM events WHERE type='run_review_pending' AND json_extract(details,'$.key')=?",
      ).get(review.key)) this.#event('run_review_pending', null,
        'This run is waiting for owner review of ' + tipSha + ' in the dashboard.', review, true)
      return
    }
    const key = this.candidateKey()
    if (this.#db.prepare(
      "SELECT 1 FROM events WHERE type='run_completed' AND json_extract(details,'$.key')=?",
    ).get(key)) return
    const superseded = this.supersessions().size
    const settled = superseded ? 'All remaining tickets integrated (' + superseded + ' superseded)' : 'All tickets integrated'
    const finalVerified = this.finalVerified(tipSha)
    const verification = this.finalVerification()
    const automation = finalVerified ? '; final checks passed' :
      this.tickets().some(t => t.verify.length) ? '' : '; no automated checks configured'
    const evidence = verification?.state === 'passed' ? '; independent verification passed: ' + verification.ids.join(', ') :
      verification?.state === 'skipped' ? '; independent verification skipped: ' + verification.reason.slice(0, 500) : ''
    this.#event('run_completed', null, settled + ' at ' + tipSha + automation + evidence, {
      landedSha: tipSha, key, ...(finalVerified && { finalVerified: true }), ...(review?.key && { reviewKey: review.key }),
    }, true)
  }

  recordRunReview(key, verdict, findings) {
    if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key) ||
        !['approved', 'changes_requested'].includes(verdict) || typeof findings !== 'string' ||
        findings.length > 2000 || (verdict === 'changes_requested' && !findings.trim()))
      throw new TypeError('Invalid run review decision')
    return this.#transaction(() => {
      const run = this.meta()
      const candidate = this.reviewStatus()
      if (run?.mode !== 'active' || candidate?.key !== key)
        throw Object.assign(new Error('Review candidate changed; inspect the current commit and requirements'), { code: 'stale-review' })
      if (candidate.state !== 'pending') {
        if (candidate.state === verdict && candidate.findings === findings.trim()) return candidate
        throw new Error('Candidate already reviewed; submit any fixes as new tickets')
      }
      this.#db.prepare('INSERT INTO review_decisions VALUES (?,?,?,?,?)')
        .run(key, verdict, 'authenticated-owner', findings.trim(), Date.now())
      const reviewed = this.reviewStatus()
      this.#event('run_review_decided', null,
        verdict === 'approved' ? 'Owner approved final run review' : 'Owner requested changes before final acceptance',
        reviewed, verdict === 'changes_requested')
      if (verdict === 'approved') this.#announceRunResult(run.tipSha)
      return reviewed
    })
  }

  /** Fix tickets a failed final check has appended so far in this run. */
  finalRepairs() {
    return this.#db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type='final_verify_failed' AND json_extract(details,'$.repair') IS NOT NULL")
      .get().n
  }

  /**
   * The ledger preserves progress across restarts and outbox acknowledgements.
   * Callers serialize this check with recordFinal to notify once per type and tip.
   */
  hasFinalEvent(type, tipSha, key = null) {
    return Boolean(
      this.#db
        .prepare(`SELECT 1 FROM events WHERE type=? AND json_extract(details,'$.tipSha')=?
          AND (? IS NULL OR json_extract(details,'$.key')=?) LIMIT 1`)
        .get(type, tipSha, key, key),
    )
  }

  /**
   * Final-check progress is ledger-only by default. Pass true or { notify: true }
   * to enqueue a captain notification in the same transaction as the event.
   */
  recordFinal(type, message, details, options = {}) {
    if (![
      'final_verify_started', 'final_verify_running', 'final_verify_bisecting', 'bisect_step', 'final_verify_failed',
    ].includes(type))
      throw new TypeError('not a final-check event: ' + type)
    text(message, 'message')
    record(details, 'details')
    const notify = typeof options === 'boolean' ? options : options.notify
    this.#transaction(() => this.#event(type, null, message, details, Boolean(notify)))
  }

  /**
   * A merge-train progress event: train_started { tipSha, tickets, merges, conflicts, checks },
   * train_bisect_step { sha, ok, checks }, train_failed { tipSha, failed, culprit, culpritSha, published }
   * or train_passed { tipSha, lastSha, tickets }. Timing only; the captain is not notified.
   */
  recordTrain(type, message, details) {
    if (!['train_started', 'train_bisect_step', 'train_failed', 'train_passed'].includes(type))
      throw new TypeError('not a merge-train event: ' + type)
    text(message, 'message')
    record(details, 'details')
    this.#transaction(() => this.#event(type, null, message, details))
  }

  /**
   * A probe or candidate checkout that was kept instead of removed, or leftovers
   * the cleanup swept: checkout_release_kept { kind, path } or
   * checkout_swept { removed, skipped: [{ path, reason }] }. Ledger-only.
   */
  recordCheckoutRelease(type, message, details) {
    if (!['checkout_release_kept', 'checkout_swept'].includes(type))
      throw new TypeError('not a checkout-release event: ' + type)
    text(message, 'message')
    record(details, 'details')
    this.#transaction(() => this.#event(type, null, message, details))
  }

  /**
   * When each ticket last entered SUBMITTED, as the ledger sequence of that
   * submitted event: the merge train takes submissions first in, first out.
   */
  submittedOrder() {
    const out = new Map()
    for (const row of this.#db
      .prepare("SELECT ticketId, MAX(rowid) AS seq FROM events WHERE type='submitted' AND ticketId IS NOT NULL GROUP BY ticketId")
      .all())
      out.set(row.ticketId, row.seq)
    return out
  }

  /**
   * Send a submitted ticket whose trial merge conflicted back to its own
   * branch: the next attempt resumes the same worktree and frozen base and
   * merges the integration tip itself. Bounded per ticket.
   * @returns true when the ticket was requeued.
   */
  requeueConflict(id, lease, { message, maxRetries = 2 }) {
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new TypeError('maxRetries must be a nonnegative integer')
    text(message, 'conflict message')
    return this.#transaction(() => {
      if (this.meta()?.mode !== 'active' || this.#hasIntent(id)) return false
      const used = this.#db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE type='conflict_requeued' AND ticketId=?")
        .get(id).n
      if (used >= maxRetries) return false
      const result = this.#db
        .prepare(
          "UPDATE tickets SET status='PENDING', lease=NULL, retryAt=0, message=? WHERE id=? AND status='SUBMITTED' AND lease=?",
        )
        .run(message, id, lease)
      if (result.changes !== 1) return false
      this.#event('conflict_requeued', this.get(id), message, { oldLease: lease, conflictRetries: used + 1 })
      return true
    })
  }

  /**
   * Send a submitted ticket whose checks failed (worker-side checks, or the
   * merge train located it) back to its own branch, like requeueConflict: the
   * next attempt resumes the same worktree with the failure as its diagnostic.
   * Counted apart from conflicts.
   * @returns true when the ticket was requeued; false past maxRetries or on a stale lease.
   */
  requeueCheckFailure(id, lease, { message, maxRetries = 2 }) {
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new TypeError('maxRetries must be a nonnegative integer')
    text(message, 'check failure message')
    return this.#transaction(() => {
      if (this.meta()?.mode !== 'active' || this.#hasIntent(id)) return false
      const used = this.#db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE type='check_requeued' AND ticketId=?")
        .get(id).n
      if (used >= maxRetries) return false
      const result = this.#db
        .prepare(
          "UPDATE tickets SET status='PENDING', lease=NULL, retryAt=0, message=? WHERE id=? AND status='SUBMITTED' AND lease=?",
        )
        .run(message, id, lease)
      if (result.changes !== 1) return false
      this.#event('check_requeued', this.get(id), message, { oldLease: lease, checkRetries: used + 1 })
      return true
    })
  }

  /**
   * The worker-side checks of one submitted commit ended. Timing only; the
   * captain is not notified. The ledger keeps the result so a restart reuses it.
   * @param details - { sourceSha, coveredTip, ok, checks, failed, output }.
   */
  recordWorkerVerify(id, details) {
    record(details, 'worker verification')
    text(details.sourceSha, 'sourceSha')
    const note = id + ' worker-side checks ' + (details.ok ? 'passed' : 'failed') + ' at ' + details.sourceSha
    this.#transaction(() => this.#event('worker_verify_finished', this.get(id), note, details))
  }

  /** The latest worker-side result for this exact commit of the ticket, or null. */
  workerVerify(id, sourceSha) {
    const row = this.#db
      .prepare(
        "SELECT details FROM events WHERE type='worker_verify_finished' AND ticketId=? AND json_extract(details,'$.sourceSha')=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, sourceSha)
    return row ? JSON.parse(row.details) : null
  }

  /** The latest worker-side result of every ticket that has one, by ticket ID. */
  workerResults() {
    return latestWorkerResults(this.#db)
  }

  /** The worker-mode lane runs every check again: reason is tip-moved or not-covered. Timing only. */
  recordReverify(id, details) {
    record(details, 'reverify')
    this.#transaction(() =>
      this.#event('reverify', this.get(id), id + ' checks run again in the lane (' + details.reason + ')', details),
    )
  }

  /** Call only after this generation's writer has demonstrably quiesced. */
  defer(id, lease, { at, message, maxRetries = 2 }) {
    if (!Number.isSafeInteger(at) || at < 0)
      throw new TypeError('at must be a nonnegative epoch time in milliseconds')
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new TypeError('maxRetries must be a nonnegative integer')
    text(message, 'defer message')
    return this.#transaction(() => {
      const run = this.meta(), ticketBefore = this.get(id)
      if (run?.mode !== 'active' || !ticketBefore || ticketBefore.status !== 'RUNNING' || ticketBefore.lease !== lease)
        return false
      const prelaunch = this.#prelaunchDispatch(ticketBefore)
      const result = this.#db
        .prepare(
          `UPDATE tickets SET status='PENDING', lease=NULL, retryAt=?, autoRetries=autoRetries+1, message=?
        WHERE id=? AND status='RUNNING' AND lease=? AND autoRetries < ?`,
        )
        .run(at, message, id, lease, maxRetries)
      if (result.changes !== 1) return false
      if (prelaunch) this.#releaseUnusedReservation(dispatchIdentity(run.runId, ticketBefore))
      const ticket = this.get(id)
      this.#event('retry_deferred', ticket, message, { oldLease: lease, at, autoRetries: ticket.autoRetries })
      return true
    })
  }

  retry(id, { isolated = false } = {}) {
    if (typeof isolated !== 'boolean') throw new TypeError('isolated must be a boolean')
    return this.#transaction(() => {
      const run = this.meta()
      if (!run || run.mode === 'cancelled') return false
      const ticket = this.get(id)
      if (!ticket || !RETRYABLE_STATUSES.has(ticket.status) || this.#hasIntent(id)) return false
      if (isolated) {
        const reserve = this.#db.prepare('INSERT OR IGNORE INTO retired_resources(kind,value) VALUES (?,?)')
        for (const [kind, value] of resourceKeys(ticket)) reserve.run(kind, value)
        this.#db
          .prepare(
            `UPDATE tickets SET status='PENDING',lease=NULL,baseSha=?,path=NULL,branch=NULL,childId=NULL,
          sourceSha=NULL,retryAt=0,autoRetries=0 WHERE id=?`,
          )
          .run(run.tipSha, id)
        const { path, branch, childId, attempt, lease, baseSha, sourceSha } = ticket
        this.#event(
          'isolated_retry_requested',
          ticket,
          'Retry in a new isolated worktree; original checkout preserved',
          { path, branch, childId, attempt, lease, baseSha, sourceSha },
        )
      } else if (isReadOnlyTicket(ticket)) {
        this.#db
          .prepare("UPDATE tickets SET status='PENDING', lease=NULL, baseSha=?, retryAt=0, autoRetries=0 WHERE id=?")
          .run(run.tipSha, id)
        this.#event('retry_requested', ticket, 'Ticket retry requested', { oldLease: ticket.lease })
      } else {
        this.#db
          .prepare("UPDATE tickets SET status='PENDING', lease=NULL, retryAt=0, autoRetries=0 WHERE id=?")
          .run(id)
        this.#event('retry_requested', ticket, 'Ticket retry requested', { oldLease: ticket.lease })
      }
      return true
    })
  }

  /**
   * Record one integrated ticket's worktree cleanup.
   * @param status - 'cleaned' or 'skipped'; a cleaned ticket is never reopened.
   * @param reason - why it was skipped.
   * @returns true when the ticket's record changed.
   */
  recordCleanup(id, status, reason = null) {
    if (status !== 'cleaned' && status !== 'skipped') throw new TypeError('invalid cleanup status: ' + status)
    if (reason !== null) text(reason, 'cleanup reason')
    return this.#transaction(() => {
      const changed = this.#db
        .prepare(
          `UPDATE tickets SET cleanup=?, cleanupReason=? WHERE id=? AND status='INTEGRATED'
          AND cleanup IS NOT 'cleaned'`,
        )
        .run(status, status === 'cleaned' ? null : reason, id)
      if (changed.changes !== 1) return false
      const ticket = this.get(id)
      this.#event('cleanup_' + status, ticket, reason ?? id + ' worktree and branch removed', {
        path: ticket.path,
        branch: ticket.branch,
      })
      return true
    })
  }

  /** Record the result of post-completion delivery (merged, pr_created, failed, skipped). */
  recordDelivery(status, message, details = {}, notify = false) {
    const type = 'delivery_' + status
    if (!DELIVERY_EVENT_TYPES.includes(type)) throw new TypeError('invalid delivery status: ' + status)
    text(message, 'delivery message')
    record(details, 'delivery details')
    this.#transaction(() => this.#event(type, null, message, details, notify))
  }

  /** Record the result of reporting an integrated ticket back to its tracker issue. */
  recordWriteback(id, status, message, details = {}) {
    this.#transaction(() => this.#event('writeback_' + status, this.get(id), message, details))
  }

  /** The integration lane starts on this ticket. Timing only; the captain is not notified. */
  recordVerifyStart(id, checks) {
    this.#transaction(() => this.#event('verify_started', this.get(id), id + ' verification started', { checks }))
  }

  /**
   * One check command ended. Timing only; the captain is not notified.
   * @param id - the ticket, or null for a run-level check (final, bisect, train).
   * @param stage - lane (the default, not stored), worker, final, bisect or train.
   */
  recordCheck(id, { checkId, ms, ok, aborted = false, stage = 'lane' }) {
    const details = aborted ? { checkId, ms, ok, aborted } : { checkId, ms, ok }
    if (stage !== 'lane') details.stage = stage
    this.#transaction(() =>
      this.#event('check_finished', id ? this.get(id) : null, checkId + (ok ? ' passed' : ' did not pass'), details),
    )
  }

  /**
   * Which checks a candidate runs after file selection. Timing only; the captain is not notified.
   * @param id - the ticket, or null for a run-level selection.
   * @param details - { stage, run, skipped, fallback, changed }.
   */
  recordSelection(id, details) {
    record(details, 'selection')
    const note =
      (details.run?.length ?? 0) + ' checks selected, ' + (details.skipped?.length ?? 0) + ' skipped' +
      (details.fallback ? ' (' + details.fallback + ')' : '')
    this.#transaction(() => this.#event('checks_selected', id ? this.get(id) : null, note, details))
  }

  /**
   * A submitted commit changed files its ticket did not declare. A diagnostic
   * for the captain's next plan, never a gate; the captain is not notified.
   * @param details - { sourceSha, files }.
   */
  recordUndeclared(id, details) {
    record(details, 'undeclared files')
    text(details.sourceSha, 'sourceSha')
    const note = id + ' changed ' + details.files.length + ' undeclared file(s): ' + details.files.slice(0, 5).join(', ')
    this.#transaction(() => this.#event('files_undeclared', this.get(id), note, details))
  }

  /** The latest undeclared-files diagnostic of every ticket that has one, by ticket ID. */
  undeclaredResults() {
    return latestUndeclared(this.#db)
  }

  events() {
    return this.#db.prepare('SELECT * FROM events ORDER BY rowid').all().map(eventRow)
  }

  diagnosticEvidence() {
    const last = this.#db.prepare(`
      SELECT createdAt FROM events WHERE type IN
      ('run_started','run_approved','run_active','claimed','dispatch_phase','submitted','integrated',
       'check_finished','retry_requested','isolated_retry_requested','final_verified','run_review_decided','tickets_appended')
      ORDER BY rowid DESC LIMIT 1
    `).get()?.createdAt
    const failures = new Map()
    const rows = this.#db.prepare(`
      SELECT t.id, e.attempt, e.details
      FROM tickets t JOIN events e ON e.rowid=(
        SELECT rowid FROM events WHERE ticketId=t.id AND attempt=t.attempt AND type='check_finished'
        ORDER BY rowid DESC LIMIT 1
      ) WHERE t.status='NEEDS_ATTENTION'
    `).all()
    for (const row of rows) {
      const d = JSON.parse(row.details)
      if (d.ok === false && !d.aborted && typeof d.checkId === 'string' &&
          /^[A-Za-z0-9_.:-]{1,100}$/.test(d.checkId))
        failures.set(row.id, { attempt: row.attempt, checkId: d.checkId })
    }
    return { lastProgressAt: last, failedChecks: failures }
  }

  recordRunDiagnostic(key, message) {
    return this.#transaction(() => {
      if (this.#db.prepare(`
        SELECT 1 FROM events WHERE type='run_blockage_diagnosed'
        AND json_extract(details,'$.key')=? LIMIT 1
      `).get(key)) return false
      this.#event('run_blockage_diagnosed', null, message, { key }, true)
      return true
    })
  }

  pendingNotifications() {
    return this.#db
      .prepare(
        `SELECT e.*, o.parentId FROM outbox o JOIN events e ON e.id=o.eventId
      WHERE o.acknowledgedAt IS NULL ORDER BY e.rowid`,
      )
      .all()
      .map(eventRow)
  }

  ackNotification(id) {
    return (
      this.#db
        .prepare('UPDATE outbox SET acknowledgedAt=? WHERE eventId=? AND acknowledgedAt IS NULL')
        .run(Date.now(), id).changes === 1
    )
  }

  close() {
    this.#db.close()
  }
}
