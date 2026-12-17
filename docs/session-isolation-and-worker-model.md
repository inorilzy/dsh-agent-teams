# Session Isolation, Wait Reasons, Collaboration Map & Multi-Model / Read-Only Worker Contracts

This design note freezes the shared contracts across `store`, `selection`, `run-diagnostics`, `handoffs`, `context-inputs`, `coordinator`, `dashboard`, `host/index`, and `client` so downstream implementation tickets can work in parallel without guessing shapes or semantics.

---

## 1. Per-Session Concurrency Isolation & Live Snapshot Payload

### 1.1 Isolation Key & Coordinator Counters
- **Key**: Immutable top-level session ID `parentId` (cached on in-memory `run` objects in `Coordinator`).
- **Counters** (in `Coordinator`, never persisted in SQLite):
  - `activeByParent: Map<parentId, number>`
  - `activeByParentAgent: Map<parentId, Map<agentId, number>>`
  - `hostCapacityByParent: Map<parentId, number>` (epoch ms until host `ACTIVATION_LIMIT_REACHED` cooldown ends)
- **Scheduling invariant**:
  - Runs with the same `parentId` share profile `maxWorkers` and per-template `maxConcurrent` (e.g., `verifier: maxConcurrent = 1`).
  - Runs with different `parentId`s are completely isolated from each other for `maxWorkers`, per-template `maxConcurrent`, and `hostCapacityByParent`.
  - On worker slot release, `Coordinator` wakes only runs whose `parentId` matches the released worker's `parentId`.
  - `CheckPool` (`maxConcurrentChecks`) remains independent of per-session worker quotas.

### 1.2 Live Snapshot `concurrency` & `presets[].maxConcurrent`
Included on live/attached snapshots (`Coordinator._snapshot` -> `dashboard.mjs` `selected` payload). **Omitted (`undefined`) on cold/unattached `readLedger` reads — never fabricated.**

```ts
type ConcurrencySnapshot = {
  sessionActive: number                 // activeByParent.get(parentId) ?? 0
  sessionLimit: number                  // global profile maxWorkers (1..32)
  runActive: number                     // run.work.size
  runLimit: number | null               // explicit per-run cap effectiveWorkerLimit(run.limit, sessionLimit), or null when omitted
  roleActive: Record<string, number>    // active count per agent preset ID within this parentId
  roleLimits: Record<string, number>    // positive maxConcurrent limits (> 0) keyed by agent preset ID
  hostCapacityUntil: number             // epoch ms (0 when not in host capacity cooldown)
}
```

Each entry in dashboard `selected.presets[]` also exposes:
```ts
maxConcurrent: number // 0 = unlimited beyond sessionLimit; positive integer = per-session cap for this template
```

### Decisions & Rejected Alternatives
- **Decision**: Expose `runLimit: null` when no explicit per-run `max_workers` was set, rather than duplicating `sessionLimit`.
  - *Why*: Lets `classifyTicketWait` and UI cleanly distinguish `run-capacity` (narrower per-run cap) from `session-capacity` (global per-session cap).
- **Rejected**: Storing live concurrency counters in SQLite.
  - *Why*: Live occupancy is process-scoped across multiple ledgers in the same `parentId`; cold ledger reads must not display stale or fabricated counts.

---

## 2. Per-Ticket `waitReason` & Enriched `runDiagnosis`

### 2.1 `waitReason` Contract (`src/run-diagnostics.mjs`: `classifyTicketWait(ticket, ctx)`)
Attached as `ticket.waitReason` (`WaitReason | null`) in snapshots. Non-waiting tickets (`RUNNING`, `PUBLISHING`, `INTEGRATED`, `NEEDS_ATTENTION`, `CANCELLED`, and non-queued `SUBMITTED`) return `null`.

```ts
type WaitReason =
  | { kind: 'plan-approval' }
  | { kind: 'paused' }
  | { kind: 'dependencies'; done: number; total: number }
  | { kind: 'budget' }
  | { kind: 'host-capacity'; until: number }
  | { kind: 'retry-cooldown'; until: number }
  | { kind: 'role-capacity'; agent: string; active: number; limit: number }
  | { kind: 'run-capacity'; active: number; limit: number }
  | { kind: 'session-capacity'; active: number; limit: number }
  | { kind: 'check-queue' }
```

**Evaluation Precedence**:
1. `status === 'SUBMITTED'`:
   - `queuedForCheck` (or `ticket.livePhase?.queuedForCheck` or `verification === 'queued'`) → `{ kind: 'check-queue' }`
   - `checkCooldownAt > now` → `{ kind: 'retry-cooldown', until: checkCooldownAt }`
   - otherwise `null`
2. `status !== 'PENDING'` → `null`
3. `mode === 'staged'` → `{ kind: 'plan-approval' }`
4. `mode === 'paused'` → `{ kind: 'paused' }`
5. `mode === 'cancelled'` → `null`
6. Unmet `dependsOn` (`done < total`) → `{ kind: 'dependencies', done, total }`
7. `budgetBlocked === true` → `{ kind: 'budget' }`
8. Cooldowns (`hostUntil = max(ctx.capacityUntil, concurrency?.hostCapacityUntil)`, `retryAt = ticket.retryAt`):
   - If `hostUntil > now` and `hostUntil >= retryAt` → `{ kind: 'host-capacity', until: hostUntil }`
   - Else if `retryAt > now` → `{ kind: 'retry-cooldown', until: retryAt }`
9. Live occupancy (only when `ctx.concurrency` is present; cold reads return `null` here):
   - Role cap (`ticket.agent` has `limit = roleLimits[agent] > 0` and `(roleActive[agent] ?? 0) >= limit`) → `{ kind: 'role-capacity', agent, active, limit }`
   - Narrower per-run cap (`runLimit != null && (sessionLimit == null || runLimit < sessionLimit) && runActive >= runLimit`) → `{ kind: 'run-capacity', active: runActive, limit: runLimit }`
   - Session cap (`sessionLimit != null && sessionActive >= sessionLimit`) → `{ kind: 'session-capacity', active: sessionActive, limit: sessionLimit }`
   - Equal/fallback per-run cap (`runLimit != null && runActive >= runLimit`) → `{ kind: 'run-capacity', active: runActive, limit: runLimit }`
10. Otherwise `null`.

### 2.2 Enriched `runDiagnosis` (`src/run-diagnostics.mjs`: `diagnoseRun(opts)`)
Preserves all existing `kind` values (`plan-approval`, `owner-review`, `review-changes`, `check-queue`, `retry-cooldown`, `worker-capacity`, `budget`, `blocked`, `suspected`) and adds:
- **`host-capacity`**: When all ready `PENDING` tickets are blocked by host `capacityUntil > now` (i.e. `wakeAt === effectiveCapacityUntil > now`), returns:
  `{ kind: 'host-capacity', wakeAt: effectiveCapacityUntil, until: effectiveCapacityUntil }`
  instead of conflating host capacity with per-ticket `retry-cooldown`.
- **Enriched `worker-capacity`**: When `concurrency` is supplied to `diagnoseRun`, enriches `{ kind: 'worker-capacity' }` with:
  - Run cap: `{ kind: 'worker-capacity', scope: 'run', reason: 'run-capacity', active, limit }`
  - Session cap: `{ kind: 'worker-capacity', scope: 'session', reason: 'session-capacity', active, limit }`
  - Role cap: `{ kind: 'worker-capacity', scope: 'role', reason: 'role-capacity', agent, active, limit }`
  When `concurrency` is omitted (legacy callers), returns `{ kind: 'worker-capacity' }` (with optional role fields if `presetFull` blocked runnable tickets).

### Decisions & Rejected Alternatives
- **Decision**: Evaluate `role-capacity` before `session-capacity` when both are saturated.
  - *Why*: If a `verifier` (`maxConcurrent = 1`) is waiting while `verifier` is `1/1` and the session is `4/4`, releasing an `implementer` will not unblock the `verifier`; reporting `role-capacity` tells the user the true bottleneck.
- **Rejected**: Replacing `worker-capacity` with three new top-level `runDiagnosis.kind` values.
  - *Why*: Existing tests and clients key on `runDiagnosis.kind === 'worker-capacity'`; keeping `kind: 'worker-capacity'` and adding `scope`/`reason`/`active`/`limit`/`agent` preserves full backward compatibility.

---

## 3. Read-Only Tickets

### 3.1 Kinds & Helpers
- `READ_ONLY_KINDS`: `'readonly'`, `'read-only'`, `'review'`, `'audit'`, `'explore'`
- Code kinds (unchanged): `undefined`, `'code'`, `'coding'`, `'implementation'`, `'work'`
- Helper `isReadOnlyTicket(ticketOrKind)` exported from `src/selection.mjs` and re-exported from `src/store.mjs`.
- **Validation**:
  - `normalizeTickets` rejects non-empty `verify` on any read-only ticket with a `TypeError`.
  - `fileOverlaps(tickets)` in `src/selection.mjs` excludes read-only tickets from overlap pairs while still preserving them in the dependency ancestry graph.

### 3.2 Store & Execution Semantics
- **Claim**: `RunStore.claim(id, { baseSha, childId, path, branch, ... })` allows `branch: null` when `isReadOnlyTicket(ticket)` is true (non-read-only tickets still require non-empty `branch`). On retry (`attempt > 0`), read-only tickets may claim a fresh ephemeral probe `path`.
- **Execution (Coordinator + Host)**:
  - Run in a detached read-only probe (`git.addProbe`, `branch: null`).
  - Write `readOnly: true` to `children/<childId>.json`.
  - Host `tools/pre-execute` enforces strict read-only allowlist when `readOnly === true`:
    `read`, `read_image`, `glob`, `grep`, `dag_ask`, `dag_reply`, `dag_mailbox`, `dag_artifact` (denying `write`, `edit`, `pwsh`, `bash`, etc.).
  - When `meta.baseSha !== row.baseSha`, provide read-only diff context (`git diff meta.baseSha...row.baseSha`) for `review`/`audit` tickets.
  - Release probe immediately upon completion or failure.
- **Built-in Report Artifact & Atomic Completion**:
  - Constants exported from `src/store.mjs`: `READ_ONLY_REPORT_ARTIFACT = 'report.md'`, `READ_ONLY_REPORT_LIMIT = 65536` (64 KiB).
  - Read-only tickets implicitly produce `'report.md'` in `checkGraph` (downstream tickets may declare `consumes: ['report.md']` and/or `contextInputs` referencing it without the read-only ticket repeating `produces: ['report.md']`).
  - `RunStore.completeReadOnly(id, lease, { attempt, childId, reviewedSha, message, detail, detailTruncated, artifacts = [], complete = true })`:
    - Atomically transitions `RUNNING -> INTEGRATED` with `sourceSha = reviewedSha`, `landedSha = reviewedSha`, `message`.
    - Leaves `run.tipSha` untouched.
    - Persists `artifacts` (bound to `reviewedSha`); if `detail` is non-empty and `artifacts` does not already contain `'report.md'`, automatically builds and persists the built-in `'report.md'` artifact (UTF-8, safely truncated on character boundary to `<= 64 KiB`).
    - Records `worker_report` event (bounded summary/text up to `WORKER_REPORT_LIMIT = 4096`) and `integrated` event (`{ lease, landedSha: reviewedSha, reviewedSha, readOnly: true }`).
    - Calls `#announceRunResult(run.tipSha, false)` when `complete && run.mode !== 'cancelled' && this.allResolved()`.

### Decisions & Rejected Alternatives
- **Decision**: Transition read-only tickets directly `RUNNING -> INTEGRATED` via `completeReadOnly()` with `sourceSha = landedSha = reviewedSha`.
  - *Why*: Reuses all downstream invariants (`claim()` dependency check, `allResolved()`, `integratedArtifacts()`, `workerReportView()`, `handoffContext()`) without touching the serial merge lane or advancing `run.tipSha`.
- **Rejected**: Adding a new SQLite status (`COMPLETED` or `REVIEWED`).
  - *Why*: Would require schema migrations and branching across every status check in `store`, `coordinator`, `dashboard`, and `client`. Keeping `INTEGRATED` + `isReadOnlyTicket(ticket)` keeps storage simple and lets the UI render `"已完成"` / `"审查基线"`.

---

## 4. Multi-Model Parallel Fan-Out & Plan Review Cloning

### 4.1 Manifest `route` & `models` Fan-Out (`src/store.mjs`)
- **Single-ticket `route`**:
  ```ts
  route?: { provider?: string; model: string; reasoningEffort?: string }
  ```
  - Merged onto `ticket.agentSpec`, preserving template `instructions` and `fallbackModels` when `agent` is set, or creating a route-only `agentSpec` when `agent` is omitted.
  - Preserved as normalized `ticket.route` so `normalizeManifest(m, checks, agents)` remains 100% idempotent.
- **Declarative `models` fan-out**:
  ```ts
  models?: Array<{
    id?: string              // defaults to `${origId}-${index + 1}`
    label?: string           // defaults to formatRoute(route) / agent / `#${index + 1}`
    agent?: string           // overrides parent ticket's agent template
    provider?: string
    model?: string           // required unless entry.agent is set without route fields
    reasoningEffort?: string
  }>
  ```
  - Non-empty array (1..32 entries); cannot be combined with `route` on the same raw ticket.
  - Expands deterministically in `normalizeTickets` into independent sibling tickets preserving `fanoutFrom: origId`, `instanceLabel`, and shared `title`, `prompt`, `kind`, `acceptance`, `files`, `produces`, `consumes`, `dependsOn`, `verify`, `source`.
  - Automatically rewrites every downstream ticket's `dependsOn` and `contextInputs.inputs` referencing `origId` to reference all expanded sibling IDs (preserving order, deduplicated).

### 4.2 Plan Review Cloning (`POST /api/agent-teams.approve` & `RunStore.approve`)
- Each entry in `choices` may carry optional `cloneOf: <existingTicketId>` (plus `id`, `agent`, `provider`, `model`, `reasoningEffort`, `instanceLabel`).
- `RunStore.approve(tickets, { maxWorkers, memberDefaults } = {})`:
  - Existing staged tickets must still appear in exact plan order (100% backward-compatible when no `cloneOf` entries are present).
  - Each `cloneOf` entry must have a unique safe `id` (case-insensitive across the entire run) and reference an existing staged ticket ID.
  - In one atomic SQLite transaction:
    1. Updates existing staged ticket definitions (`agent`, `agentSpec`, and when cloned, `fanoutFrom`/`instanceLabel`).
    2. Inserts each cloned sibling as a full independent `tickets` row (`status = 'PENDING'`) positioned immediately after its source ticket, copying the source definition fields with the new `id`, `agent`, `agentSpec`, `fanoutFrom`, `instanceLabel`.
    3. Expands every ticket's `dependsOn`, `contextInputs.inputs`, and SQLite `dependencies` rows whenever an upstream ticket was cloned.
    4. Validates the resulting graph with `checkGraph`.
    5. Records `expansions: [{ id, cloneOf, fanoutFrom, instanceLabel }]` in `run_approved` event details (omitted when no clones were added).
  - Leaves `run.manifest` untouched so `dag_run` replay stays idempotent.

### 4.3 Handoffs & Explicit Context (`src/handoffs.mjs`, `src/context-inputs.mjs`)
- Both `handoffContext(runId, row, tickets, reports, { modelRoutes, artifacts })` and `selectExplicitContext(runId, row, upstreamRows, reports, artifacts, { modelRoutes })` include (when present on the upstream ticket):
  - `model`: formatted effective model label (`effectiveModelLabel`, preferring runtime `effectiveRoute` over frozen `agentSpec`/`route`)
  - `fanoutFrom`, `instanceLabel`
  - `readOnly: true` (in `handoffContext` for read-only tickets)
  - `reportArtifact: { artifactId, name: 'report.md', sha256, size }` whenever a matching integrated `report.md` artifact exists, preventing truncation loss for downstream synthesis or captain review.

### Decisions & Rejected Alternatives
- **Decision**: Expand multi-model parallel tasks into independent SQLite `tickets` rows at normalization (`models`) and/or approval (`cloneOf`).
  - *Why*: Preserves the 1-ticket = 1-active-worker invariant across leases, mailbox threads, stop/retry, budget reservations, artifacts, and the collaboration graph.
- **Rejected**: Running multiple concurrent workers inside a single `tickets` row.
  - *Why*: Breaks attempt/lease uniqueness, mailbox addressing, retry semantics, and per-worker progress tracking.

---

## 5. Adaptive Graphical Collaboration Map (`LiveCollaboration` / `CollaborationMap`)

- Measure container pixel `width` (fallback `320`) and compute dynamic SVG `height`; set `viewBox="0 0 W H"` and remove `preserveAspectRatio="none"`.
- **Layout modes**:
  - `members.length <= 6 && width >= 340`: existing circular ring layout.
  - `members.length > 6 || width < 340`: **Captain-Hub** (top center) + responsive multi-column compact **Worker grid** inside a vertical scroll container, supporting 17+ members (1 captain + 16+ workers) with zero node overlap.
- **Never** degrade active/plan members to a `<select>` dropdown (keep the historical-attempt picker separate).
- Display short worker-instance model badges, pending mailbox arrows, and click-to-highlight member records.

---

## 6. Chinese UI Wording Conventions

### 6.1 Settings & Template vs. Worker Instance
| Concept | Wording |
| --- | --- |
| Global concurrency cap | `最大并发 Worker 数（每会话）` |
| Global cap hint | `全局统一配置，按顶层会话独立计数，不同会话互不阻塞。实际并发还受 DSH 子智能体上限限制。` |
| Presets section heading | `Agent 模板` |
| Add template button | `添加 Agent 模板` |
| Per-template cap label | `单模板并发上限（每会话）` |
| Per-template cap hint | `同一顶层会话内，使用该模板的 Worker 最多同时运行几个。0 表示仅受会话并发上限约束。` |
| Plan Review member defaults | `角色模板与默认模型` |
| Plan Review ticket instances | `工单与 Worker 实例` |
| Plan Review add model button | `+ 添加并行模型` |

### 6.2 Waiting Reasons (`waitReason`)
| `waitReason.kind` | Label |
| --- | --- |
| `plan-approval` | `等待执行前审批` |
| `paused` | `任务已暂停` |
| `dependencies` | `等待依赖 (${done}/${total})` |
| `session-capacity` | `等待会话并发名额 (${active}/${limit})` |
| `run-capacity` | `等待本轮并发名额 (${active}/${limit})` |
| `role-capacity` | `等待模板并发名额 (${agent} ${active}/${limit})` |
| `host-capacity` | `等待宿主并发配额冷却 (${secs}s)` |
| `retry-cooldown` | `等待退避重试 (${secs}s)` |
| `budget` | `等待预算额度` |
| `check-queue` | `等待验收队列` |
| `null` (cold/unattached `PENDING`) | `待派工` |

### 6.3 Read-Only Tickets
| Concept | Wording |
| --- | --- |
| Badge / kind label | `review`: `审查` · `audit`: `审计` · `explore`: `探索` · `readonly`/`read-only`: `只读` |
| Completed status (`INTEGRATED`) | `已完成`（非代码工单不显示 `已集成`） |
| Baseline commit label | `审查基线` |
| Worktree / branch label | `只读检出（无分支）` |
| Full report artifact | `完整报告 (report.md)` |
