import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { routeKey } from './agents.mjs'
import { classifyTicketWait, effectiveSupersessions, isDependencySatisfied } from './run-diagnostics.mjs'
import { fileOverlaps, isReadOnlyTicket } from './selection.mjs'
import { approvedRouteOf, DELIVERY_MODES, effectiveWorkerLimit, END_MODES, integrationOf, latestModelRoutes, latestUndeclared, latestWorkerReports, latestWorkerResults, planRevision, READ_ONLY_REPORT_ARTIFACT, readDeliveryConfig, readDeliveryState, readIntegrity, readSupersessions, readWorkerLimit } from './store.mjs'
import { runTiming } from './timing.mjs'
import { workerReportView } from './handoffs.mjs'
import { publicWorkerLifecycle, readWorkerLifecycles } from './lifecycle.mjs'
import { dispatchForTicket, latestDispatches } from './dispatch.mjs'
import { mailboxSummaries, readMailbox } from './mailbox.mjs'

import { specSnapshotSummary } from './spec-snapshot.mjs'
import { reviewCandidate } from './review-gate.mjs'
import { readFinalChecks, readFinalVerification } from './final-verification.mjs'
import { usageSummary, validCostMicros } from './usage-ledger.mjs'

const route = '/api/agent-teams.dashboard'
const noStore = { 'cache-control': 'no-store' }
const unreadableDiagnostic = '无法读取这轮任务的 SQLite 记录。请确认原仓库及运行记录仍然可用。'
// Version prefix invalidates older cached summaries that froze omitted caps or skipped approval overrides.
const summaryVersion = 'v3'

// A ledger writes recent pages to its -wal file, so both files decide whether a
// cached summary is current. A settled run never changes and stays cached; only
// an active run's growing WAL invalidates it. A missing file returns null so the
// caller still reports that run as unavailable instead of trusting stale data.
function ledgerSignature(file) {
  try {
    const main = statSync(file)
    let signature = summaryVersion + '|' + main.mtimeMs + ':' + main.size
    try {
      const wal = statSync(file + '-wal')
      signature += '|' + wal.mtimeMs + ':' + wal.size
    } catch {
      // No WAL file: the main file alone is the signature.
    }
    return signature
  } catch {
    return null
  }
}

// The summary fields a history row needs, without its ticket detail. maxWorkers
// stores the ledger's optional explicit per-run cap (null when omitted) so the
// caller can re-apply a changed global limit without reopening the ledger.
function summaryOf(data) {
  return {
    available: data.available ?? true,
    mode: data.mode,
    complete: data.complete,
    counts: data.counts,
    verifiedSha: data.verifiedSha ?? null,
    integrationRef: data.integrationRef ?? null,
    maxWorkers: Object.hasOwn(data, 'rawMaxWorkers') ? (data.rawMaxWorkers ?? null) : (data.maxWorkers ?? null),
    diagnostic: displayDiagnostic(data.diagnostic),
  }
}

function effectiveMaxWorkers(data, globalLimit) {
  if (data.available === false) return null
  const raw = Object.hasOwn(data, 'rawMaxWorkers') ? data.rawMaxWorkers : data.maxWorkers
  return effectiveWorkerLimit(raw, globalLimit)
}

function presetsView(agents) {
  return Object.entries(agents ?? {}).map(([id, p]) => ({
    id,
    name: p?.name ?? '',
    description: p?.description ?? '',
    provider: p?.provider ?? '',
    model: p?.model ?? '',
    reasoningEffort: p?.reasoningEffort ?? '',
    maxConcurrent: Number.isInteger(p?.maxConcurrent) && p.maxConcurrent > 0 ? p.maxConcurrent : 0,
    ...(Array.isArray(p?.fallbackModels) && p.fallbackModels.length && { fallbackModels: p.fallbackModels }),
  }))
}

function isSafeId(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.') &&
    !value.toLowerCase().endsWith('.lock') &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(value)
  )
}

function displayDiagnostic(value) {
  if (!value) return null
  return String(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/(\bbearer\s+)[\w.+/=~-]+/gi, '$1[redacted]')
    .replace(/(\b(?:api[_-]?key|access[_-]?token|authorization)\s*[=:]\s*)[^,\s]+/gi, '$1[redacted]')
    .slice(-2200)
}

// Keep the owner view focused on the current candidate's results. Never
// forward dispatch identities, ledger keys or arbitrary worker payloads.
function verificationView(final) {
  const { state, tipSha, ids, reason, receipts } = final
  return {
    state, tipSha, ids, reason: displayDiagnostic(reason),
    receipts: (receipts ?? []).filter((r) => r.candidateSha === tipSha).map((r) => ({
      ticketId: r.ticketId, attempt: r.attempt, candidateSha: r.candidateSha, verdict: r.verdict,
      results: r.results.map(({ criterion, status, evidence }) => ({
        criterion: displayDiagnostic(criterion), status, evidence: displayDiagnostic(evidence),
      })),
    })),
  }
}

// Only the coordinator can enroll a ledger. The browser supplies an opaque key,
// never a path or a repository to scan. A dashboard read never opens a run ledger
// as a writer; only the small summary cache index is written.
export class RunCatalog {
  constructor(profileDir) {
    this.index = profileDir ? join(profileDir, 'dsh-agent-teams', 'catalog.sqlite') : null
    this.live = new Map()
    // key -> { signature, summary }: this process's already-read history rows.
    this.cache = new Map()
    // Files this instance opened. A detail request must open the selected ledger
    // only; settled history comes from the cache, so the count stays constant.
    this.ledgerOpens = 0
    // Recovery failures reported by the attach scan, keyed by parentId + runId.
    // A run the host could not take over is shown as unreadable with its
    // diagnostic instead of disappearing from the board.
    this.failures = new Map()
  }

  // Remember a run that failed to attach so its board row can explain why.
  // The host reports the same failure to the captain; this keeps the board honest.
  reportFailure(parentId, runId, diagnostic, file = null) {
    const id = String(parentId) + '\u0000' + String(runId)
    this.failures.set(id, {
      parentId: String(parentId),
      runId: String(runId),
      file: file ? String(file) : null,
      diagnostic: displayDiagnostic(diagnostic) || unreadableDiagnostic,
      createdAt: Date.now(),
    })
  }

  // Add the cache columns to an index created before them. Old rows read as NULL
  // (nothing cached) and are migrated incrementally on the next read.
  #ensureCacheColumns(db) {
    const columns = new Set(db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name))
    if (!columns.has('summary')) db.exec('ALTER TABLE runs ADD COLUMN summary TEXT')
    if (!columns.has('summarySig')) db.exec('ALTER TABLE runs ADD COLUMN summarySig TEXT')
  }

  remember(file, meta, createdAt) {
    const key = createHash('sha256')
      .update(JSON.stringify([file, meta.parentId]))
      .digest('hex')
    const row = {
      key,
      file,
      runId: meta.runId,
      parentId: meta.parentId,
      repoName: basename(meta.repo.root),
      specId: meta.manifest.specId,
      ...(meta.manifest.specSnapshot ? { specSnapshot: specSnapshotSummary(meta.manifest.specSnapshot) } : {}),
      total: meta.manifest.tickets.length,
      createdAt,
    }
    this.live.set(key, row)
    this.cache.delete(key)
    if (!this.index) return
    mkdirSync(dirname(this.index), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(this.index)
    try {
      db.exec(`PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS runs (
          key TEXT PRIMARY KEY, file TEXT NOT NULL, runId TEXT NOT NULL, parentId TEXT NOT NULL,
          repoName TEXT NOT NULL, specId TEXT NOT NULL, total INTEGER NOT NULL, createdAt INTEGER NOT NULL,
          summary TEXT, summarySig TEXT
        )`)
      this.#ensureCacheColumns(db)
      // Keep any cached summary on re-open; its signature decides whether it is
      // still current, so a restart does not need to reread every settled ledger.
      db.prepare(
        `INSERT INTO runs(key,file,runId,parentId,repoName,specId,total,createdAt,summary,summarySig)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(key) DO UPDATE SET
          file=excluded.file, runId=excluded.runId, parentId=excluded.parentId,
          repoName=excluded.repoName, specId=excluded.specId, total=excluded.total,
          createdAt=excluded.createdAt`,
      ).run(key, file, row.runId, row.parentId, row.repoName, row.specId, row.total, row.createdAt)
    } finally {
      db.close()
    }
  }

  // A session filter runs inside the index query, so one conversation's board
  // never loads another conversation's rows. Rows carry their cached summary
  // when available; an index from before the cache columns reads them as NULL.
  entries(parent = null) {
    const known = new Map()
    if (this.index && existsSync(this.index)) {
      const db = new DatabaseSync(this.index, { readOnly: true })
      try {
        const columns = new Set(db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name))
        const summary =
          columns.has('summary') && columns.has('summarySig')
            ? 'summary,summarySig'
            : 'NULL AS summary,NULL AS summarySig'
        const statement = db.prepare(
          `SELECT key,file,runId,parentId,repoName,specId,total,createdAt,${summary} FROM runs` +
            (parent === null ? '' : ' WHERE parentId=?'),
        )
        for (const row of parent === null ? statement.all() : statement.all(parent))
          known.set(row.key, row)
      } finally {
        db.close()
      }
    }
    // Entries remembered this process stay visible even when the index is missing
    // or not yet written, and their metadata wins over the index row; the cached
    // summary still comes from the index so a live entry does not force a ledger read.
    for (const [key, live] of this.live) {
      if (parent !== null && live.parentId !== parent) continue
      const cached = known.get(key)
      known.set(key, { ...cached, ...live, summary: cached?.summary ?? null, summarySig: cached?.summarySig ?? null })
    }
    return [...known.values()].sort((a, b) => b.createdAt - a.createdAt || a.key.localeCompare(b.key))
  }

  // A history row's summary: memory, then the persisted index, then the ledger.
  // Only a signature change (a write) reopens a ledger, so a settled history is
  // read once regardless of how many runs the board lists.
  #cachedSummary(entry, file, indexSummary, indexSignature, signature, coordinator) {
    if (signature) {
      const memo = this.cache.get(entry.key)
      if (memo && memo.signature === signature) return memo.summary
      if (indexSummary && indexSignature === signature) {
        const summary = JSON.parse(indexSummary)
        this.cache.set(entry.key, { signature, summary })
        return summary
      }
    }
    this.ledgerOpens++
    const summary = summaryOf(readLedger(file, entry, false, coordinator.maxWorkers))
    if (signature) this.#storeSummary(entry.key, summary, signature)
    return summary
  }

  #storeSummary(key, summary, signature) {
    this.cache.set(key, { signature, summary })
    if (!this.index) return
    try {
      const db = new DatabaseSync(this.index)
      try {
        db.exec('PRAGMA busy_timeout=1000;')
        this.#ensureCacheColumns(db)
        db.prepare('UPDATE runs SET summary=?,summarySig=? WHERE key=?').run(
          JSON.stringify(summary),
          signature,
          key,
        )
      } finally {
        db.close()
      }
    } catch {
      // The cache is advisory: a busy index just means the next read recomputes.
    }
  }

  // parent limits the view to runs started by that captain session. captainOf
  // returns a loaded captain's model route; unloaded captains show none.
  // The selected run's detail is read on demand; every other row is a cached
  // summary, so an unreadable unrelated ledger cannot hide the selected run.
  read(coordinator, key, parent = null, captainOf = () => undefined) {
    const known = this.entries(parent)
    // Runs the attach scan could not recover are listed as unreadable rows so
    // the user sees the failure with its diagnostic, not only in the host log.
    const failed = [...this.failures.values()].filter((f) => parent === null || f.parentId === parent)
    const knownRuns = new Set(known.map((row) => row.parentId + '\u0000' + row.runId))
    for (const f of failed) {
      if (knownRuns.has(f.parentId + '\u0000' + f.runId)) continue
      known.push({
        key: createHash('sha256')
          .update(JSON.stringify([f.file ?? 'recovery:' + f.parentId + ':' + f.runId, f.parentId]))
          .digest('hex'),
        file: f.file,
        runId: f.runId,
        parentId: f.parentId,
        repoName: f.file ? basename(dirname(dirname(dirname(f.file)))) : '',
        specId: '',
        total: 0,
        createdAt: f.createdAt,
        summary: null,
        summarySig: null,
      })
    }
    if (failed.length) known.sort((a, b) => b.createdAt - a.createdAt || a.key.localeCompare(b.key))
    const failedById = new Map(failed.map((f) => [f.parentId + '\u0000' + f.runId, f]))
    if (key && !known.some((entry) => entry.key === key)) return null
    const selectedKey = key ?? known[0]?.key
    let selected = null
    const now = Date.now()
    const runs = known.map((row) => {
      const { file, summary, summarySig, ...entry } = row
      const detail = entry.key === selectedKey
      let cursor = null, verificationActivity = []
      if (detail && file) {
        try { ({ cursor, verificationActivity } = readRunEvents(file, entry, null, 64, true)) } catch {}
      }
      const attached = coordinator.runs.has(file)
      // A run that is now attached is live even if an earlier scan failed it.
      const recovery = attached ? null : failedById.get(entry.parentId + '\u0000' + entry.runId)
      let data
      try {
        if (attached) {
          data = coordinator.peek(file, detail ? now : undefined)
          if (!data) throw new Error('run is no longer attached')
        } else if (detail) {
          const signature = ledgerSignature(file)
          this.ledgerOpens++
          data = readLedger(file, entry, true, coordinator.maxWorkers, coordinator.agents, now)
          // Refresh the cache only when the ledger changed since it was last read.
          if (signature && this.cache.get(entry.key)?.signature !== signature)
            this.#storeSummary(entry.key, summaryOf(data), signature)
        } else {
          data = this.#cachedSummary(entry, file, summary, summarySig, ledgerSignature(file), coordinator)
        }
      } catch {
        // Keep moved/deleted/unavailable repositories visible without inventing progress.
        data = {
          available: false,
          mode: 'unavailable',
          complete: false,
          counts: {},
          diagnostic: unreadableDiagnostic,
          tickets: [],
        }
      }
      if (recovery) {
        // A run that could not be recovered is not live even if a read-only
        // ledger read would succeed (for example another coordinator holds the lock).
        data = {
          available: false,
          mode: 'unavailable',
          complete: false,
          counts: {},
          diagnostic: recovery.diagnostic,
          tickets: [],
        }
      }
      if (data.supersessions && Array.isArray(data.tickets)) {
        const rawEntries = Object.entries(data.supersessions)
        const ticketById = new Map(data.tickets.map((row) => [row.id, row]))
        const valid = effectiveSupersessions(data.supersessions, ticketById)
        const dropped = rawEntries.filter(([id]) => !valid.has(id))
        if (dropped.length) {
          const counts = {}
          for (const t of data.tickets) counts[t.status] = (counts[t.status] ?? 0) + 1
          if (valid.size) {
            counts.SUPERSEDED = valid.size
            counts.CANCELLED = Math.max(0, (counts.CANCELLED ?? 0) - valid.size)
          }
          const filteredSupersessions = valid.size ? Object.fromEntries(valid) : undefined
          const budgetBlocked = Boolean(data.budget?.blocked)
          const tickets = data.tickets.map((t) => {
            if (!t.finalVerifier || t.status !== 'PENDING') return t
            return {
              ...t,
              waitReason: classifyTicketWait(t, {
                mode: data.mode,
                byId: ticketById,
                supersessions: filteredSupersessions,
                budgetBlocked,
                concurrency: data.concurrency ?? null,
                now,
              }),
            }
          })
          const { supersessions: _ignored, ...rest } = data
          data = {
            ...rest,
            counts,
            tickets,
            complete: Boolean(data.complete && dropped.every(([id]) => ticketById.get(id)?.status === 'INTEGRATED')),
            ...(filteredSupersessions ? { supersessions: filteredSupersessions } : {}),
          }
        }
      }
      const summaryRow = {
        ...entry,
        attached,
        available: data.available ?? true,
        mode: data.mode,
        complete: Boolean(data.complete && !data.halted && !data.diagnostic),
        counts: data.counts,
        // The indexed total reflects dag_run, not tickets later added by dag_add.
        total: Object.values(data.counts ?? {}).reduce((sum, count) => sum + count, 0) || entry.total,
        verifiedSha: data.verifiedSha ?? null,
        integrationRef: data.integrationRef ?? null,
        maxWorkers: effectiveMaxWorkers(data, coordinator.maxWorkers),
        diagnostic: displayDiagnostic(data.diagnostic),
        // In-memory only: true when this process has a halt reason. If mode is
        // still active, the hold was not written to the ledger. Unattached or
        // history rows have no process memory, so this is false.
        halted: Boolean(data.halted),
        // The final full check or its bisection while the live coordinator runs it.
        finalPhase: data.finalPhase ?? null,
      }
      const route = detail ? captainOf(entry.parentId) : undefined
      if (detail)
        selected = {
          ...summaryRow,
          baseRef: data.baseRef ?? null,
          ...(data.fast ? { fast: true } : {}),
          ...(data.hasChanges !== undefined && { hasChanges: Boolean(data.hasChanges) }),
          ...(data.deliveryConfig && { deliveryConfig: data.deliveryConfig }),
          // A cold read resolves deliveryConfig without the host default, so only a live run can be compared with it.
          ...(attached && coordinator.prProvider && { defaultPrProvider: coordinator.prProvider }),
          ...(data.delivery !== undefined && { delivery: data.delivery }),
          ...(cursor ? { eventCursor: cursor } : {}),
          verificationActivity,
          livePhaseRevision: coordinator.livePhaseRevision?.(file) ?? null,
          ...(data.cleanupPending ? { cleanupPending: true } : {}),
          ...(data.deliveryPending ? { deliveryPending: true } : {}),
          ...(data.delivering ? { delivering: data.delivering } : {}),
          reviewGate: Boolean(data.reviewGate || data.runReview),
          ...(data.runReview ? { runReview: data.runReview } : {}),
          ...(data.finalVerification ? { finalVerification: verificationView(data.finalVerification) } : {}),
          ...(data.supersessions ? { supersessions: Object.fromEntries(Object.entries(data.supersessions)
            .map(([id, row]) => [id, { replacementId: row.replacementId, reason: displayDiagnostic(row.reason),
              ...(row.mode && { mode: row.mode }), ...(row.actor && { actor: row.actor }) }])) } : {}),
          hostMaxWorkers: coordinator.maxWorkers,
          ...(data.runDiagnosis ? { runDiagnosis: data.runDiagnosis } : {}),
          ...(data.specSnapshot ? { specSnapshot: data.specSnapshot } : {}),
          ...(data.budget ? { budget: data.budget } : {}),
          ...(data.checkPool ? { checkPool: data.checkPool } : {}),
          ...(data.concurrency ? { concurrency: data.concurrency } : {}),
          ...(data.usage ? { usage: data.usage } : {}),
          captain: route?.model ? { provider: route.provider ?? '', model: route.model } : null,
          // The plan review offers the current presets; approval resolves them on the host.
          // Every other mode only reads them to name each ticket's frozen agent.
          presets: Array.isArray(data.presets)
            ? data.presets.map((p) => ({
                id: p.id,
                name: p?.name ?? '',
                description: p?.description ?? '',
                provider: p?.provider ?? '',
                model: p?.model ?? '',
                reasoningEffort: p?.reasoningEffort ?? '',
                maxConcurrent: Number.isInteger(p?.maxConcurrent) && p.maxConcurrent > 0 ? p.maxConcurrent : 0,
                ...(Array.isArray(p?.fallbackModels) && p.fallbackModels.length && { fallbackModels: p.fallbackModels }),
              }))
            : presetsView(coordinator.agents),
          // Every approved or reviewable command; the plan review shows them for approval.
          checks: data.checks ?? {},
          planChecks: data.planChecks ?? [],
          // Ticket pairs that may run together and declare overlapping files.
          fileOverlaps: data.fileOverlaps ?? [],
          // The integration mode frozen into the run manifest.
          integration: data.integration ?? { mode: 'each', selectChecksByFiles: false },
          // A merge train while the live coordinator runs it.
          trainPhase: data.trainPhase ?? null,
          // The opaque plan version the review shows and approval must echo back.
          revision: data.revision ?? null,
          // The server's clock, so a live board can count from timing.runningSince.
          timing: data.timing ?? null,
          now,
          tickets: (() => {
            const ticketById = new Map((data.tickets ?? []).map((row) => [row.id, row]))
            return data.tickets.map((t) => ({
            id: t.id,
            ...(t.finalVerifier && { finalVerifier: true }),
            ...(t.supersedes?.length && { supersedes: t.supersedes }),
            ...(t.supersedeReason && { supersedeReason: displayDiagnostic(t.supersedeReason) }),
            blocker: ticketBlocker(t, data, ticketById),
            waitReason: t.waitReason ?? null,
            ...(t.contextInputAudit ? { contextInputAudit: t.contextInputAudit } : {}),
            ...(t.contextInputs ? { contextInputs: t.contextInputs } : {}),
            title: t.title,
            kind: t.kind ?? null,
            kindInferred: Boolean(t.kindInferred),
            hasUserProduces: Boolean(t.hasUserProduces),
            readOnly: t.readOnly ?? isReadOnlyTicket(t),
            status: t.status,
            agent: t.agent ?? null,
            model: t.model ?? null,
            route: t.route ?? null,
            approvedRoute: t.approvedRoute ?? t.route ?? null,
            effectiveRoute: t.effectiveRoute ?? null,
            routeHistory: t.routeHistory ?? [],
            fanoutFrom: t.fanoutFrom ?? null,
            instanceLabel: t.instanceLabel ?? null,
            dependsOn: t.dependsOn,
            verify: t.verify ?? [],
            files: t.files ?? [],
            undeclaredFiles: t.undeclaredFiles ?? null,
            mailbox: t.mailbox ?? [],
            attempt: t.attempt,
            path: t.path,
            branch: t.branch,
            baseSha: t.baseSha,
            sourceSha: t.sourceSha,
            landedSha: t.landedSha,
            childId: t.childId,
            autoRetries: t.autoRetries,
            retryAt: t.retryAt,
            message: displayDiagnostic(t.message),
            livePhase: t.livePhase ?? null,
            dispatch: t.dispatch ?? null,
            // Worker modes: the latest worker-side check result of this ticket.
            workerVerify: t.workerVerify ?? null,
            workerOutcome: t.workerOutcome ?? t.workerReport?.outcome ?? null,
            workerReport: t.workerReport ?? null,
            previousWorkerReports: t.previousWorkerReports ?? [],
            workerLifecycle: t.workerLifecycle ?? null,
            cleanup: t.cleanup ?? null,
            cleanupReason: displayDiagnostic(t.cleanupReason),
            appended: t.appended ?? false,
            appendedAt: t.appendedAt ?? null,
          }))
          })(),
        }
      return summaryRow
    })
    return { runs, selected }
  }
}

function parseObservation(raw) {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

// Read persisted usage/budget summaries in read-only mode, tolerating older
// ledgers that predate worker_usage or budget_reservations and malformed rows.
function readColdUsageAndBudget(db, budgetPolicy) {
  const hasTable = (name) => Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
  )
  const usageRows = hasTable('worker_usage')
    ? db.prepare('SELECT lease,observation FROM worker_usage').all()
    : []
  const observations = usageRows.map((row) => parseObservation(row.observation))
  const usage = usageSummary(observations)

  const validPolicy =
    budgetPolicy && typeof budgetPolicy === 'object' && !Array.isArray(budgetPolicy) &&
    Number.isSafeInteger(budgetPolicy.capMicros) && Number.isSafeInteger(budgetPolicy.perAttemptMicros) &&
    budgetPolicy.perAttemptMicros > 0 && budgetPolicy.capMicros >= budgetPolicy.perAttemptMicros &&
    budgetPolicy.capMicros <= 1_000_000_000_000
      ? { capMicros: budgetPolicy.capMicros, perAttemptMicros: budgetPolicy.perAttemptMicros }
      : null
  if (!validPolicy) return { usage, budget: null }

  const byLease = new Map()
  for (let i = 0; i < usageRows.length; i++) {
    const lease = usageRows[i].lease
    const entry = byLease.get(lease) ?? { observed: 0, unknown: 0 }
    const micros = validCostMicros(observations[i]?.cost)
    if (micros === null) entry.unknown++
    else entry.observed += micros
    byLease.set(lease, entry)
  }
  const reservationRows = hasTable('budget_reservations')
    ? db.prepare('SELECT * FROM budget_reservations ORDER BY rowid').all()
    : []
  const reservations = reservationRows.map((r) => ({
    ...r,
    ...(byLease.get(r.lease) ?? { observed: 0, unknown: 0 }),
  }))
  let spentMicros = 0
  let reservedMicros = 0
  for (const r of reservations) {
    const actual = r.actual ?? null
    spentMicros += Math.max(actual ?? 0, r.observed)
    if (actual === null) reservedMicros += Math.max(0, r.reserved - r.observed)
  }
  return {
    usage,
    budget: {
      ...validPolicy,
      spentMicros,
      reservedMicros,
      unsettled: reservations.filter((r) => (r.actual ?? null) === null).length,
      overcommitted: spentMicros + reservedMicros > validPolicy.capMicros,
      blocked: spentMicros + reservedMicros + validPolicy.perAttemptMicros > validPolicy.capMicros,
      reservations: reservations.map(({ lease, ...r }) => r),
    },
  }
}

// Read one ledger. `detail` also loads each ticket row; otherwise only the run
// summary and the evidence needed to decide completion are read. Exported so the history benchmark can measure
// the pre-cache cost without duplicating the queries.
export function readLedger(file, entry, detail, globalLimit, agents = {}, now = Date.now()) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    const run = db
      .prepare(
        `SELECT mode,diagnostic,ref AS integrationRef,baseSha,tipSha AS verifiedSha,
        json_extract(manifest, '$.baseRef') AS baseRef,
        json_extract(manifest, '$.fast') AS fast,
        json_extract(manifest, '$.delivery') AS deliveryJson,
        json_extract(manifest, '$.maxWorkers') AS maxWorkers,
        json_extract(manifest, '$.integration.mode') AS integrationMode, CASE WHEN json_type(manifest,'$.reviewGate') IS NOT NULL THEN manifest END AS manifestJson, policyHash FROM run
        WHERE singleton=1 AND runId=? AND parentId=?`,
      )
      .get(entry.runId, entry.parentId)
    if (!run) throw new Error('Mismatched DAG ledger')
    const counts = Object.fromEntries(
      db
        .prepare('SELECT status,count(*) AS n FROM tickets GROUP BY status')
        .all()
        .map((row) => [row.status, row.n]),
    )
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
    const rawSupersessions = readSupersessions(db)
    let supersessions = rawSupersessions
    if (rawSupersessions.size) {
      const statusRows = db
        .prepare(
          `SELECT id,status,attempt,landedSha,
            json_extract(definition,'$.finalVerifier') AS finalVerifier,
            json_extract(definition,'$.verify') AS checkIds FROM tickets`,
        )
        .all()
      const statusById = new Map(
        statusRows.map(({ checkIds, finalVerifier, ...row }) => [
          row.id,
          { ...row, finalVerifier: Boolean(finalVerifier), verify: checkIds ? JSON.parse(checkIds) : [] },
        ]),
      )
      supersessions = effectiveSupersessions(rawSupersessions, statusById)
    }
    if (supersessions.size) {
      counts.SUPERSEDED = supersessions.size
      counts.CANCELLED -= supersessions.size
    }
    // Use the writer's current-candidate rules; a historical verification or a Git receipt alone is insufficient.
    const { integrationMode, manifestJson, policyHash, baseSha, deliveryJson, fast, ...fields } = run
    const deliveryConfig = readDeliveryConfig(db, deliveryJson ? JSON.parse(deliveryJson) : undefined)
    const delivery = readDeliveryState(db, run.verifiedSha)
    const finalVerification = readFinalVerification(db)
    const needsChecks = END_MODES.has(integrationMode) || Boolean(finalVerification)
    const ready = run.mode !== 'cancelled' && !run.diagnostic && total > 0 &&
      (counts.INTEGRATED ?? 0) + supersessions.size === total &&
      (!finalVerification || ['passed', 'skipped'].includes(finalVerification.state)) &&
      (!needsChecks || readFinalChecks(db, run.verifiedSha))
    const runReview = manifestJson ? reviewCandidate(db, { runId: entry.runId, mode: run.mode,
      tipSha: run.verifiedSha, manifest: JSON.parse(manifestJson), policyHash }, ready) : null
    const rawMaxWorkers = readWorkerLimit(db, run.maxWorkers)
    const result = {
      ...fields,
      ...(fast ? { fast: true } : {}),
      hasChanges: Boolean(run.verifiedSha && baseSha && run.verifiedSha !== baseSha),
      deliveryConfig,
      delivery,
      ...(runReview ? { runReview } : {}),
      maxWorkers: effectiveWorkerLimit(rawMaxWorkers, globalLimit),
      // Kept raw so a later host-limit change re-applies without reopening the ledger.
      rawMaxWorkers,
      total,
      counts,
      complete: ready && (!runReview || runReview.state === 'approved'),
    }
    if (detail) {
      // A ledger from before worktree cleanup has no cleanup columns: not cleaned.
      const columns = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name))
      const cleanup = columns.has('cleanup') && columns.has('cleanupReason')
        ? 'cleanup,cleanupReason'
        : 'NULL AS cleanup,NULL AS cleanupReason'
      // One shared read of the integrity rows: the same rows RunStore.integrity()
      // returns, so the append list and plan revision cannot drift from the writer.
      const integrity = readIntegrity(db)
      const manifest = JSON.parse(integrity.run.manifest)
      const { usage, budget } = readColdUsageAndBudget(db, manifest.budget)
      result.usage = usage
      if (budget) result.budget = budget
      if (supersessions.size) result.supersessions = Object.fromEntries(supersessions)
      if (finalVerification) result.finalVerification = finalVerification
      result.integration = integrationOf(manifest)
      const appended = new Map(integrity.appended.map((r) => [r.ticketId, r.createdAt]))
      const workerResults = latestWorkerResults(db)
      const undeclared = latestUndeclared(db)
      const modelRoutes = latestModelRoutes(db)

      const reports = latestWorkerReports(db)
      const lifecycles = readWorkerLifecycles(db)
      const dispatches = latestDispatches(db.prepare(
        "SELECT type,ticketId,attempt,createdAt,message,details FROM events WHERE type IN ('claimed','dispatch_phase','dispatch_reconciled') ORDER BY rowid",
      ).all().map((e) => ({ ...e, details: JSON.parse(e.details) })))
      const mailbox = mailboxSummaries(readMailbox(db, now))
      result.tickets = db
        .prepare(
          `SELECT id,json_extract(definition,'$.title') AS title,
        json_extract(definition,'$.kind') AS kind,
        json_extract(definition,'$.kindInferred') AS kindInferred,
        json_extract(definition,'$.produces') AS produces,
        json_extract(definition,'$.fanoutFrom') AS fanoutFrom,
        json_extract(definition,'$.instanceLabel') AS instanceLabel,
        json_extract(definition,'$.dependsOn') AS deps,json_extract(definition,'$.verify') AS checkIds,
        json_extract(definition,'$.files') AS declared, json_extract(definition,'$.finalVerifier') AS verifier,
        json_extract(definition,'$.supersedes') AS replaces, json_extract(definition,'$.supersedeReason') AS replaceReason,
        status,attempt,baseSha,sourceSha,landedSha,
        path,branch,childId,message,autoRetries,retryAt,${cleanup},json_extract(definition,'$.agent') AS agent,
        json_extract(definition,'$.agentSpec.provider') AS provider,
        json_extract(definition,'$.agentSpec.model') AS modelId,
        json_extract(definition,'$.agentSpec') AS frozenRoute FROM tickets ORDER BY position`,
        )
        .all()
        .map(({ deps, checkIds, declared, produces, provider, modelId, frozenRoute, verifier, replaces, replaceReason, ...row }) => ({
          ...row,
          kind: row.kind ?? null,
          kindInferred: Boolean(row.kindInferred),
          hasUserProduces: Boolean(produces && JSON.parse(produces).some((name) => !row.kindInferred || name !== READ_ONLY_REPORT_ARTIFACT)),
          readOnly: isReadOnlyTicket(row),
          fanoutFrom: row.fanoutFrom ?? null,
          instanceLabel: row.instanceLabel ?? null,
          ...(verifier && { finalVerifier: true }),
          ...(replaces && { supersedes: JSON.parse(replaces) }),
          ...(replaceReason && { supersedeReason: replaceReason }),
          ...workerReportView(reports.get(row.id), row, entry.runId),
          dependsOn: JSON.parse(deps),
          verify: checkIds ? JSON.parse(checkIds) : [],
          files: declared ? JSON.parse(declared) : [],
          // As in Coordinator#_snapshot: only a note about the current submitted commit applies.
          undeclaredFiles: undeclared.get(row.id)?.sourceSha === row.sourceSha ? undeclared.get(row.id) : null,
          mailbox: mailbox.filter((thread) => [thread.sender, thread.recipient].some((actor) => actor.ticketId === row.id)),
          model: modelId ? [provider, modelId].filter(Boolean).join('/') : null,
          route: approvedRouteOf(frozenRoute ? JSON.parse(frozenRoute) : undefined),
          approvedRoute: approvedRouteOf(frozenRoute ? JSON.parse(frozenRoute) : undefined),
          effectiveRoute: modelRoutes.get(row.id)?.effectiveRoute ?? null,
          routeHistory: modelRoutes.get(row.id)?.routeHistory ?? [],
          livePhase: null,
          dispatch: dispatchForTicket(dispatches, row),
          workerVerify: workerResults.get(row.id) ?? null,
          workerLifecycle: publicWorkerLifecycle(lifecycles.get(row.id)),
          appended: appended.has(row.id),
          appendedAt: appended.get(row.id) ?? null,
        }))
      // Cold/unattached reads compute only static wait reasons (staged, paused,
      // unmet dependencies, retry cooldown) and omit live concurrency occupancy.
      const byId = new Map(result.tickets.map((t) => [t.id, t]))
      const budgetBlocked = Boolean(budget?.blocked)
      for (const t of result.tickets) {
        t.waitReason = classifyTicketWait(t, { mode: run.mode, byId, supersessions, budgetBlocked, now })
      }
      result.presets = presetsView(agents)
      // The same rule as Coordinator#_snapshot, from the same ticket fields.
      // A warning that fails to compute shows as none instead of hiding the run.
      try {
        result.fileOverlaps = fileOverlaps(result.tickets)
      } catch {
        result.fileOverlaps = []
      }
      // A plan waiting for approval shows the captain's commands even before its captain reopens.
      if (run.mode === 'staged') {
        const checks = manifest.checks ?? {}
        result.checks = checks
        result.planChecks = Object.keys(checks)
        // The same revision RunStore.revision() computes, built from the shared
        // integrity rows so a plan read without the coordinator still carries
        // the exact version, including each ticket's effective preset now.
        result.revision = planRevision({ ...integrity, agents })
      }
      result.timing = runTiming(
        db
          .prepare('SELECT type,ticketId,attempt,createdAt,details FROM events ORDER BY rowid')
          .all()
          .map((row) => ({ ...row, details: JSON.parse(row.details) })),
        now,
      )
    }
    return result
  } finally {
    db.close()
  }
}

// Provider/model/effort choices for the settings form. Read-only: it never
// changes any session's model. A provider whose catalog fails or times out is
// named in failures and its models are omitted; the other providers still answer.
//
// Each provider is read on its own, concurrently, under a time limit, and the
// result is cached per provider so the settings form, the plan review and the
// approval check do not each redo the whole read.
//   - A good read is reused for catalogTtlMs, a failed or timed-out one only for
//     failureTtlMs, so a provider that comes back is picked up quickly.
//   - Reads already in flight are shared, so concurrent requests cost one read.
//   - Approval-time validation passes validateMaxAgeMs: an answer older than that
//     is read again, so a model removed (or added) a moment ago does not decide a
//     user's approval from a 45-second-old list.
export const catalogTtlMs = 45_000
export const failureTtlMs = 5_000
export const validateMaxAgeMs = 5_000
export const providerTimeoutMs = 8_000
const modelInfoConcurrency = 8

// provider id -> { promise, ok, settledAt }
// The host may return a new llm Proxy on every ctx.get('llm'), so the cache
// is keyed by provider id, not by that object. Tests call resetProviderCache()
// so cases do not leak entries into one another.
const providerCache = new Map()

export function resetProviderCache() {
  providerCache.clear()
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

async function readProviderModels(llm, provider) {
  const listed = await llm.listModels(provider.id)
  return mapLimit([...listed], modelInfoConcurrency, async (model) => {
    let reasoning
    try {
      reasoning = (await llm.resolveModelInfo?.(provider.id, model.id))?.reasoning
    } catch {
      // Effort metadata is optional; the model stays selectable without it.
    }
    return {
      id: model.id,
      name: model.name || model.id,
      efforts: (reasoning?.efforts ?? []).map(({ id, name }) => ({ id, name: name || id })),
      defaultEffort: reasoning?.defaultEffort ?? null,
    }
  })
}

function withTimeout(promise, ms) {
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('provider catalog timed out')), ms)
    timer.unref?.()
  })
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

// Models of one provider: an array, or null when the read failed or timed out.
function providerModels(llm, provider, maxAgeMs) {
  const entry = providerCache.get(provider.id)
  if (entry) {
    if (entry.settledAt === null) return entry.promise
    const ttl = entry.ok ? catalogTtlMs : failureTtlMs
    if (Date.now() - entry.settledAt < Math.min(ttl, maxAgeMs)) return entry.promise
  }
  const fresh = { settledAt: null, ok: false, promise: null }
  fresh.promise = withTimeout(readProviderModels(llm, provider), providerTimeoutMs).then(
    (models) => {
      fresh.ok = true
      fresh.settledAt = Date.now()
      return models
    },
    () => {
      fresh.settledAt = Date.now()
      return null
    },
  )
  providerCache.set(provider.id, fresh)
  return fresh.promise
}

async function modelCatalog(llm, { maxAgeMs = Infinity } = {}) {
  const providers = []
  const failures = []
  const known = llm?.listProviders?.() ?? []
  if (llm) {
    for (const id of [...providerCache.keys()]) {
      if (!known.some((p) => p.id === id)) providerCache.delete(id)
    }
  }
  const results = await Promise.all(
    known.map(async (provider) => {
      try {
        return await providerModels(llm, provider, maxAgeMs)
      } catch {
        return null
      }
    }),
  )
  known.forEach((provider, i) => {
    const models = results[i]
    if (!models) failures.push(provider.id)
    else if (models.length) providers.push({ id: provider.id, name: provider.name || provider.id, models })
  })
  return { providers, failures }
}

export function mountModels(ctx, getLlm) {
  ctx.connection.fetch.register({
    path: '/api/agent-teams.models',
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      return Response.json(await modelCatalog(getLlm()), { headers: noStore })
    },
  })
}

const approvalLimit = 256 * 1024
const fieldLimit = 200
const refuse = (status, text) => new Response(text, { status, headers: noStore })

// A cross-site form cannot set a custom header or a JSON type without a CORS
// preflight, and a browser that names an Origin must name this host.
function crossSite(request) {
  const type = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') return refuse(415, 'Approval requires an application/json body')
  if (request.headers.get('x-dsh-agent-teams') !== '1') return refuse(403, 'Missing x-dsh-agent-teams: 1 header')
  const origin = request.headers.get('origin')
  if (origin !== null) {
    let host
    try {
      host = new URL(origin).host
    } catch {
      host = null
    }
    if (!host || host !== (request.headers.get('host') ?? new URL(request.url).host))
      return refuse(403, 'Cross-origin approval refused')
  }
  return null
}

class ChoiceError extends Error {
  constructor(text, status = 400) {
    super(text)
    this.status = status
  }
}

// Each choice names known text fields; a chosen model must be listed in the
// model catalog, and its reasoning effort among that model's efforts.
async function checkChoices(choices, getLlm, { isTickets = false } = {}) {
  let models
  const seenIds = new Set()
  const cloneIds = new Set()
  const cloneSources = []
  for (const c of choices) {
    if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new ChoiceError('Each choice must be an object')
    for (const field of ['id', 'agent', 'provider', 'model', 'reasoningEffort']) {
      const value = c[field] ?? ''
      if (typeof value !== 'string') throw new ChoiceError(field + ' must be text')
      if (value.length > fieldLimit) throw new ChoiceError(field + ' is longer than ' + fieldLimit + ' characters')
    }
    if (isTickets) {
      if (!isSafeId(c.id)) throw new ChoiceError('id is not a safe ticket ID: ' + String(c.id ?? ''))
      const lowerId = c.id.toLowerCase()
      if (lowerId === 'captain') {
        throw new ChoiceError(
          'id "' + c.id + '" is reserved for the mailbox captain recipient (case-insensitive); choose another ticket ID',
        )
      }
      if (seenIds.has(lowerId)) throw new ChoiceError('Duplicate ticket ID in approval: ' + c.id)
      seenIds.add(lowerId)
      if (c.cloneOf !== undefined) {
        if (typeof c.cloneOf !== 'string') throw new ChoiceError('cloneOf must be text')
        if (c.cloneOf.length > fieldLimit) throw new ChoiceError('cloneOf is longer than ' + fieldLimit + ' characters')
        if (!isSafeId(c.cloneOf)) throw new ChoiceError('cloneOf is not a safe ticket ID: ' + c.cloneOf)
        if (c.cloneOf.toLowerCase() === lowerId) throw new ChoiceError(c.id + ': cloneOf cannot reference itself')
        cloneIds.add(lowerId)
        cloneSources.push({ id: c.id, cloneOf: c.cloneOf })
      }
      if (c.instanceLabel !== undefined) {
        if (typeof c.instanceLabel !== 'string' || !c.instanceLabel.trim())
          throw new ChoiceError('instanceLabel must be non-empty text')
        if (c.instanceLabel.length > fieldLimit)
          throw new ChoiceError('instanceLabel is longer than ' + fieldLimit + ' characters')
      }
    }
    const provider = (c.provider ?? '').trim(),
      model = (c.model ?? '').trim(),
      effort = (c.reasoningEffort ?? '').trim()
    if (!model) {
      if (provider || effort)
        throw new ChoiceError((c.id || c.agent || 'choice') + ' sets a provider or reasoning effort without a model')
      continue
    }
    models ??= await modelCatalog(getLlm?.(), { maxAgeMs: validateMaxAgeMs })
    const listed = models.providers.filter((p) => !provider || p.id === provider)
    const found = listed.flatMap((p) => p.models).find((m) => m.id === model)
    if (!found) {
      if (!models.providers.length || (provider ? models.failures.includes(provider) : models.failures.length))
        throw new ChoiceError('模型目录暂不可用，无法校验 ' + model + '。请改用宿主默认模型或稍后重试。', 503)
      throw new ChoiceError(
        provider && !listed.length ? 'Unknown provider: ' + provider : 'Unknown model: ' + [provider, model].filter(Boolean).join('/'),
      )
    }
    if (effort && !found.efforts.some((e) => e.id === effort))
      throw new ChoiceError('Model ' + model + ' does not support reasoning effort ' + effort)
  }
  for (const { id, cloneOf } of cloneSources) {
    if (cloneIds.has(cloneOf.toLowerCase())) {
      throw new ChoiceError(id + ': cloneOf cannot reference another clone: ' + cloneOf)
    }
  }
}

function checkOneRoute(route, models, label) {
  const provider = String(route?.provider ?? '').trim()
  const model = String(route?.model ?? '').trim()
  const effort = String(route?.reasoningEffort ?? '').trim()
  if (!model) {
    if (provider || effort)
      return { ok: false, error: new ChoiceError(label + ' sets a provider or reasoning effort without a model') }
    return { ok: true, route: { provider: '', model: '', reasoningEffort: '', inherited: true } }
  }
  const listed = models.providers.filter((p) => !provider || p.id === provider)
  let foundProvider = null
  let found = null
  for (const p of listed) {
    const match = p.models.find((m) => m.id === model)
    if (match) {
      foundProvider = p
      found = match
      break
    }
  }
  if (!found) {
    if (!models.providers.length || (provider ? models.failures.includes(provider) : models.failures.length))
      return { ok: false, error: new ChoiceError('模型目录暂不可用，无法校验 ' + model + '。请稍后重试。', 503) }
    return {
      ok: false,
      error: new ChoiceError(
        provider && !listed.length
          ? 'Unknown provider: ' + provider
          : 'Unknown model: ' + [provider, model].filter(Boolean).join('/'),
      ),
    }
  }
  if (effort && !found.efforts.some((e) => e.id === effort)) {
    return {
      ok: false,
      error: new ChoiceError('Model ' + model + ' does not support reasoning effort ' + effort),
    }
  }
  return {
    ok: true,
    route: {
      provider: foundProvider.id,
      model: found.id,
      ...(effort && { reasoningEffort: effort }),
    },
  }
}

/**
 * Resolve and validate the ordered model route chain for one ticket/preset spec.
 * When fallbackModels are configured, startup-unavailable routes are skipped as
 * long as at least one route in the chain is available; if every route fails,
 * the primary error is thrown.
 */
export async function resolveRouteChain(spec, getLlm, { label = 'agent', inheritedPrimary = null, models } = {}) {
  const s = spec ?? {}
  const fallbacks = Array.isArray(s.fallbackModels) ? s.fallbackModels : []
  const primaryProvider = String(s.provider ?? '').trim()
  const primaryModel = String(s.model ?? '').trim()
  const primaryEffort = String(s.reasoningEffort ?? '').trim()
  if (!primaryModel && (primaryProvider || primaryEffort)) {
    throw new ChoiceError(label + ' sets a provider or reasoning effort without a model')
  }
  const needsCatalog = Boolean(primaryModel) || fallbacks.some((f) => String(f?.model ?? '').trim())
  const catalog = models ?? (needsCatalog ? await modelCatalog(getLlm?.(), { maxAgeMs: validateMaxAgeMs }) : { providers: [], failures: [] })

  const routes = []
  const skipped = []
  const seen = new Set()
  let firstError = null
  const add = (entry) => {
    const key = routeKey(entry)
    if (seen.has(key)) return
    seen.add(key)
    routes.push(entry)
  }

  if (!primaryModel) {
    const inherited = inheritedPrimary?.model
      ? {
          ...(inheritedPrimary.provider && { provider: String(inheritedPrimary.provider).trim() }),
          model: String(inheritedPrimary.model).trim(),
          ...(inheritedPrimary.reasoningEffort && {
            reasoningEffort: String(inheritedPrimary.reasoningEffort).trim(),
          }),
          inherited: true,
        }
      : { provider: '', model: '', reasoningEffort: '', inherited: true }
    add(inherited)
  } else {
    const primaryRes = checkOneRoute(
      { provider: primaryProvider, model: primaryModel, reasoningEffort: primaryEffort },
      catalog,
      label,
    )
    if (primaryRes.ok) add(primaryRes.route)
    else {
      firstError ??= primaryRes.error
      skipped.push({
        provider: primaryProvider,
        model: primaryModel,
        ...(primaryEffort && { reasoningEffort: primaryEffort }),
        reason: primaryRes.error.message,
      })
    }
  }

  for (const [i, fb] of fallbacks.entries()) {
    const fbRes = checkOneRoute(fb, catalog, `${label}.fallbackModels[${i}]`)
    if (fbRes.ok && !fbRes.route.inherited) add(fbRes.route)
    else if (!fbRes.ok) {
      firstError ??= fbRes.error
      skipped.push({
        provider: String(fb?.provider ?? '').trim(),
        model: String(fb?.model ?? '').trim(),
        ...(String(fb?.reasoningEffort ?? '').trim() && { reasoningEffort: String(fb.reasoningEffort).trim() }),
        reason: fbRes.error.message,
      })
    }
  }

  if (!routes.length) throw firstError ?? new ChoiceError('No available model route for ' + label)
  return { routes, skipped, models: catalog }
}

// Validate the routes a staged plan will actually dispatch, not only the ones a
// user typed: a ticket that keeps its planned preset still inherits that
// preset's provider/model/effort (and fallbackModels). The coordinator calls this
// inside its serial region so every effective route resolves before any worker starts.
export async function validateTicketRoutes(tickets, getLlm) {
  let models
  for (const ticket of tickets) {
    const spec = ticket?.agentSpec ?? {}
    const hasExplicit =
      Boolean(String(spec.model ?? '').trim()) ||
      (Array.isArray(spec.fallbackModels) && spec.fallbackModels.some((f) => String(f?.model ?? '').trim()))
    if (hasExplicit && !models) models = await modelCatalog(getLlm?.(), { maxAgeMs: validateMaxAgeMs })
    await resolveRouteChain(spec, getLlm, { label: ticket.id, models })
  }
}

// The user's decision on a staged plan. Like the dashboard read, the managed
// dispatcher admits only the owner; the body names the run by its opaque key.
export function mountApproval(ctx, catalog, coordinator, getLlm = () => undefined) {
  ctx.connection.fetch.register({
    path: '/api/agent-teams.approve',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const refused = crossSite(request)
      if (refused) return refused
      let body
      try {
        const raw = await request.text()
        if (raw.length > approvalLimit) throw new Error('too large')
        body = JSON.parse(raw)
      } catch {
        return new Response('Invalid approval request', { status: 400, headers: noStore })
      }
      const { key, action, choices, memberDefaults, maxWorkers, deliveryMode, revision, candidateKey, findings } = body ?? {}
      const supersede = action === 'supersede'
      const deliver = action === 'deliver_merge' || action === 'deliver_pr'
      const { id, attempt, replacementId, replacementSha, tipSha, reason } = body ?? {}
      const validId = (value) => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(value)
      const validSha = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
      const review = action === 'review_approve' || action === 'review_changes'
      if (
        typeof key !== 'string' ||
        !/^[0-9a-f]{64}$/.test(key) ||
        (!review && !supersede && !deliver && !['approve', 'discard'].includes(action)) ||
        (deliver && !validSha(tipSha)) ||
        (supersede && (!validId(id) || !validId(replacementId) || id === replacementId ||
          !Number.isSafeInteger(attempt) || attempt < 1 || !validSha(replacementSha) || !validSha(tipSha) ||
          typeof reason !== 'string' || !reason.trim() || reason.length > 2000)) ||
        (review && (typeof candidateKey !== 'string' || !/^[0-9a-f]{64}$/.test(candidateKey) ||
          typeof findings !== 'string' || findings.length > 2000)) ||
        (action === 'approve' && (!Array.isArray(choices) || (memberDefaults !== undefined && !Array.isArray(memberDefaults)))) ||
        (deliveryMode !== undefined && !DELIVERY_MODES.includes(deliveryMode)) ||
        (maxWorkers !== undefined && (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 32)) ||
        // An old client sends no revision; the coordinator answers with a
        // refresh/upgrade diagnostic. A non-string or oversized one is malformed.
        (revision !== undefined && (typeof revision !== 'string' || revision.length > 512))
      ) {
        return new Response('Invalid approval request', { status: 400, headers: noStore })
      }
      // Name the run first: an unknown or detached run must answer 404/409 before
      // any choice validation, so a bad choice never masks "this run is gone".
      const entry = catalog.entries().find((row) => row.key === key)
      if (!entry) return new Response('Unknown run', { status: 404, headers: noStore })
      if (!coordinator.runs.has(entry.file)) {
        return new Response('Open the captain conversation of this run first', { status: 409, headers: noStore })
      }
      if (action === 'approve') {
        try {
          await checkChoices(choices, getLlm, { isTickets: true })
          if (memberDefaults) await checkChoices(memberDefaults, getLlm)
        } catch (error) {
          if (error instanceof ChoiceError) return refuse(error.status, error.message)
          // Not a refusal of the user's choices: the model catalog or host broke.
          // Answer with readable text, never a raw stack.
          return refuse(503, '暂时无法校验所选模型：' + (displayDiagnostic(error?.message)?.slice(0, 200) || '模型目录出错') + '。请稍后重试。')
        }
      }
      try {
        const snapshot =
          action === 'approve'
            ? await coordinator.approve(entry.file, choices, {
                ...(maxWorkers !== undefined && { maxWorkers }),
                ...(deliveryMode !== undefined && { deliveryMode }),
                ...(memberDefaults !== undefined && { memberDefaults }),
                ...(revision !== undefined && { revision }),
              })
            : deliver
              ? await coordinator.deliver(entry.file, action === 'deliver_merge' ? 'merge-ff' : 'pr', { tipSha })
              : review
                ? await coordinator.review(entry.file, candidateKey, action === 'review_approve' ? 'approved' : 'changes_requested', findings)
                : supersede
                  ? await coordinator.supersede(entry.file, { id, attempt, replacementId, replacementSha, tipSha, reason })
                  : await coordinator.discard(entry.file)
        return Response.json(snapshot, { headers: noStore })
      } catch (error) {
        const message = displayDiagnostic(error?.message) || 'Approval failed'
        // A stale or missing plan revision is the only refusal the board treats
        // as "review the new plan again"; every other refusal (duplicate or
        // unknown ticket, a bad route, a tampered ledger) keeps its own message.
        const code = typeof error?.code === 'string' ? error.code : null
        return new Response(code ? JSON.stringify({ code, message }) : message, {
          status: error?.status ?? 409,
          headers: code ? { ...noStore, 'content-type': 'application/json' } : noStore,
        })
      }
    },
  })
}

function ticketBlocker(ticket, run, byId = new Map((run.tickets ?? []).map((t) => [t.id, t]))) {
  if (run.mode === 'staged') return 'plan-approval'
  if (run.mode === 'paused') return 'run-paused'
  if (ticket.livePhase?.queuedForCheck) return 'check-capacity'
  if (ticket.status === 'PENDING') {
    if ((ticket.dependsOn ?? []).some((id) => !isDependencySatisfied(ticket, id, byId, run.supersessions)))
      return 'dependencies'
    if (run.budget?.blocked) return 'budget'
  }
  if (ticket.status === 'SUBMITTED' && !ticket.livePhase) return 'integration'
  if (ticket.status === 'NEEDS_ATTENTION' && ticket.workerLifecycle?.stopRequestedAt && !ticket.workerLifecycle.stoppedAt)
    return 'stop-unconfirmed'
  return null
}

const activityId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 100
  && !/[\u0000-\u001f\u007f]/.test(value) ? value : null
const activitySha = (value) => typeof value === 'string' && /^[0-9a-f]{7,64}$/.test(value) ? value : null

// Only publish structured verification evidence. Never surface raw commands,
// shell output, private lease values, or free text from the event log.
function readVerificationActivity(db) {
  const rows = db.prepare(`
    SELECT id, type, ticketId, attempt, createdAt, details FROM events
    WHERE type IN ('check_finished','submitted','final_verify_failed','final_verified','final_checks_unconfigured')
    ORDER BY rowid DESC LIMIT 40
  `).all().reverse()
  const failed = new Set()
  const repairs = new Set()
  const result = []
  for (const { id, type, ticketId, attempt, createdAt, details } of rows) {
    let evidence
    try { evidence = JSON.parse(details) ?? {} } catch { continue }
    const row = { id, ticketId: activityId(ticketId), attempt, createdAt }
    if (type === 'check_finished') {
      const checkId = activityId(evidence.checkId)
      const stage = ['worker','lane','train','final','bisect'].includes(evidence.stage) ? evidence.stage : 'lane'
      if (!checkId || typeof evidence.ok !== 'boolean') continue
      const key = JSON.stringify([row.ticketId, stage, checkId])
      let kind = 'check_aborted'
      if (!evidence.aborted && !evidence.ok) {
        failed.add(key)
        kind = 'check_failed'
      } else if (!evidence.aborted) {
        kind = failed.delete(key) ? 'check_repassed' : 'check_passed'
      }
      result.push({ ...row, kind, checkId, stage })
    } else if (type === 'submitted') {
      const sha = activitySha(evidence.sourceSha)
      if (sha) result.push({ ...row, kind: repairs.has(row.ticketId) ? 'repair_submitted' : 'submitted', sha })
    } else if (type === 'final_verify_failed') {
      const repairTicket = activityId(evidence.repair)
      if (repairTicket) repairs.add(repairTicket)
      result.push({ ...row, kind: 'final_failed', repairTicket, sha: activitySha(evidence.tipSha) })
    } else if (type === 'final_verified' || type === 'final_checks_unconfigured') {
      const checked = type === 'final_verified' && Array.isArray(evidence.checks) && evidence.checks.length > 0
      result.push({ ...row, kind: checked ? 'final_passed' : 'final_unconfigured', sha: activitySha(evidence.tipSha) })
    }
  }
  return result.reverse()
}

/** Read a bounded event page without constructing a full dashboard snapshot. */
export function readRunEvents(file, entry, cursor, limit = 64, includeVerification = false) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN')
    if (!db.prepare('SELECT 1 FROM run WHERE singleton=1 AND runId=? AND parentId=?').get(entry.runId, entry.parentId))
      throw new Error('Mismatched DAG ledger')
    const end = db.prepare('SELECT rowid AS seq,id FROM events ORDER BY rowid DESC LIMIT 1').get()
      ?? { seq: 0, id: '' }
    if (!cursor) return { cursor: end, events: [], more: false, reset: false,
      ...(includeVerification && { verificationActivity: readVerificationActivity(db) }) }
    const anchor = cursor.seq ? db.prepare('SELECT id FROM events WHERE rowid=?').get(cursor.seq)?.id : ''
    if (cursor.seq > end.seq || cursor.id !== anchor)
      return { cursor: end, events: [], more: false, reset: true }
    const rows = db.prepare('SELECT rowid AS seq,id,type,ticketId,attempt,createdAt FROM events WHERE rowid>? ORDER BY rowid LIMIT ?')
      .all(cursor.seq, limit + 1)
    const more = rows.length > limit
    const events = rows.slice(0, limit)
    const last = events.at(-1)
    return { cursor: last ? { seq: last.seq, id: last.id } : cursor, events, more, reset: false }
  } finally { db.close() }
}

// The managed Connection exact-route dispatcher rejects non-owner Peers before
// invoking this handler, including in Desktop's transport. No public web route.
export function mountDashboard(ctx, catalog, coordinator, captainOf) {
  ctx.connection.fetch.register({
    path: route,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const query = new URL(request.url).searchParams
      const key = query.get('key')
      const parent = query.get('parent')
      const after = query.get('after'), anchor = query.get('anchor')
      if (
        [...query.keys()].some((k) => !['key', 'parent', 'after', 'anchor'].includes(k)) ||
        query.getAll('after').length > 1 || query.getAll('anchor').length > 1 ||
        ((after === null) !== (anchor === null)) ||
        (after !== null && (!key || !/^\d{1,16}$/.test(after) || !Number.isSafeInteger(Number(after)) ||
          (Number(after) === 0 ? anchor !== '' : !/^[a-f0-9-]{36}$/.test(anchor)))) ||
        query.getAll('key').length > 1 ||
        query.getAll('parent').length > 1 ||
        (key !== null && !/^[0-9a-f]{64}$/.test(key)) ||
        (parent !== null && !/^[A-Za-z0-9_.:-]{1,200}$/.test(parent))
      ) {
        return new Response('Invalid run key', { status: 400, headers: noStore })
      }
      try {
        if (after !== null) {
          const entry = catalog.entries(parent).find(row => row.key === key)
          if (!entry) return new Response('Unknown run', { status: 404, headers: noStore })
          const page = readRunEvents(entry.file, entry, { seq: Number(after), id: anchor })
          return Response.json({ ...page, livePhaseRevision: coordinator.livePhaseRevision?.(entry.file) ?? null },
            { headers: noStore })
        }
        const view = catalog.read(coordinator, key, parent, captainOf)
        const selected = view?.selected
        // A signed receipt remains historical evidence for its SHA even
        // after someone moves the branch. Never offer a stale merge action.
        if (selected?.attached && selected.complete) {
          const entry = catalog.entries(parent).find(row => row.key === selected.key)
          if (!entry || await coordinator.deliveryCurrent?.(entry.file, selected.verifiedSha) !== true) {
            const warning = {
              complete: false, deliveryUnconfirmed: true,
              diagnostic: '无法确认当前集成分支仍是已验收的提交。请先用 dag_status 核对版本，不要合并。',
            }
            Object.assign(selected, warning)
            for (const row of view.runs) if (row.key === selected.key) Object.assign(row, warning)
          }
        }
        return view
          ? Response.json(view, { headers: noStore })
          : new Response('Unknown run', { status: 404, headers: noStore })
      } catch {
        return new Response('Run index unavailable', { status: 503, headers: noStore })
      }
    },
  })
}
