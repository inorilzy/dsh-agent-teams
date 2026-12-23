import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { Coordinator } from '../src/coordinator.mjs'
import { RunCatalog, readLedger } from '../src/dashboard.mjs'
import { RunStore, normalizeManifest } from '../src/store.mjs'

const exec = promisify(execFile)
const start = 'a'.repeat(40)
const tip1 = 'b'.repeat(40)
const tip2 = 'd'.repeat(40)
const tip3 = 'e'.repeat(40)
const src = 'c'.repeat(40)
const entry = { runId: 'f15-view', parentId: 'owner' }
const now = 1_000_000
const check = { smoke: [[process.execPath, '--version']] }

function renderClient(run, picked = 'V') {
  let definition
  vm.runInNewContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {},
    AbortController, URLSearchParams, fetch: () => new Promise(() => {}),
  })
  const fullRun = { key: 'f'.repeat(64), ...run }
  const queue = [{ runs: [fullRun], selected: fullRun }, fullRun.key, '', null, null, 'all', false, true, null, picked]
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [queue.length ? queue.shift() : typeof init === 'function' ? init() : init, () => {}],
    useRef: (current) => ({ current }),
    useEffect: (effect) => { effect() },
  }
  const registered = new Map()
  const slots = { inject: (_, fn) => fn(), register: (meta, component) => registered.set(meta.name, component) }
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots,
    inject: (names, fn) => {
      if (names.includes('sidebarRight')) fn({ effect: (f) => f(), slots, sidebarRightTabs: { register: () => {} } })
    },
  })
  const render = (n) => (!n || typeof n !== 'object') ? (n == null || typeof n === 'boolean' ? null : String(n))
    : typeof n.type === 'function' ? render(n.type(n.props))
    : { ...n, children: n.children.map(render).filter((c) => c !== null) }
  const text = (n) => typeof n === 'string' ? n : n.children.map(text).join('')
  const find = (n, m) => typeof n === 'string' ? undefined : m(n) ? n : n.children.map((c) => find(c, m)).find(Boolean)
  const root = render(registered.get('sidebar.right.pane.tab')({}))
  return {
    root,
    text,
    find,
    detail: (id) => {
      const node = find(root, (n) => n.props['data-dag-detail'] === id)
      return node ? text(node) : ''
    },
    node: (id) => find(root, (n) => n.props['data-dag-node'] === id),
    edge: (id) => find(root, (n) => n.props['data-dag-edge'] === id),
    legend: () => text(find(root, (n) => n.props['data-dag-legend'] !== undefined)),
    progress: () => find(root, (n) => n.type === 'progress')?.props.value,
  }
}

function createColdLedger(t, { withCheck = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-f15-view-'))
  const file = join(dir, 'state.sqlite')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const meta = {
    ...entry,
    repo: { root: '/work', commonDir: '/work/.git' },
    ref: 'refs/heads/integration/f15-view',
    baseSha: start,
    policyHash: 'p',
    manifest: normalizeManifest({
      spec_id: 'f15-view',
      final_verification: { mode: 'required' },
      tickets: [
        { id: 'A', title: 'A', ...(withCheck && { verify: ['smoke'] }) },
        { id: 'B', title: 'B' },
        { id: 'R', title: 'R', ...(withCheck && { verify: ['smoke'] }) },
        { id: 'V', title: 'V', depends_on: ['A', 'B', 'R'], final_verifier: true, acceptance: ['ok'] },
      ],
    }, withCheck ? check : {}),
  }
  const db = new RunStore(file)
  db.init(meta)
  return { db, file, dir, meta }
}

function injectSuperseded(file, ticketId, attempt, details) {
  const raw = new DatabaseSync(file)
  try {
    raw.prepare("UPDATE tickets SET status='CANCELLED',lease=NULL WHERE id=?").run(ticketId)
    raw.prepare(
      "INSERT INTO events(id,type,ticketId,attempt,createdAt,message,details) VALUES(?, 'ticket_superseded', ?, ?, ?, 'injected', ?)",
    ).run('ev-' + Math.random().toString(16).slice(2), ticketId, attempt, now, JSON.stringify(details))
  } finally {
    raw.close()
  }
}

function supersededEventCount(file) {
  const raw = new DatabaseSync(file, { readOnly: true })
  try {
    return raw.prepare("SELECT count(*) AS n FROM events WHERE type='ticket_superseded'").get().n
  } finally {
    raw.close()
  }
}

test('F15-view: invalid ticket_superseded stays excluded from counts, selected.supersessions, and client waitReason while preserving audit event', (t) => {
  const { db, file, meta } = createColdLedger(t, { withCheck: true })
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  db.close()

  injectSuperseded(file, 'A', 1, {
    replacementId: 'R', replacementSha: tip1, tipSha: start, reason: 'pending replacement', mode: 'manual', actor: 'owner',
  })
  const beforeEvents = supersededEventCount(file)

  const summary = readLedger(file, entry, false, 16, {}, now)
  const cold = readLedger(file, entry, true, 16, {}, now)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)

  assert.deepEqual(summary.counts, { CANCELLED: 1, PENDING: 3 })
  assert.deepEqual(cold.counts, { CANCELLED: 1, PENDING: 3 })
  assert.equal(cold.supersessions, undefined)
  assert.deepEqual(board.runs[0].counts, { CANCELLED: 1, PENDING: 3 })
  assert.deepEqual(board.selected.counts, { CANCELLED: 1, PENDING: 3 })
  assert.equal('supersessions' in board.selected, false)
  assert.equal(board.selected.complete, false)

  const v = board.selected.tickets.find((r) => r.id === 'V')
  assert.equal(v.blocker, 'dependencies')
  assert.deepEqual(v.waitReason, { kind: 'dependencies', done: 0, total: 3 })

  const ui = renderClient(board.selected, 'V')
  assert.match(ui.detail('V'), /等待依赖 \(0\/3\)/)
  assert.match(ui.detail('V'), /上游 A、B、R · 等待 A、B、R/)
  assert.equal(ui.node('A').props['data-tone'], 'neutral')
  assert.match(ui.node('A').props['aria-label'], /已取消/)
  assert.doesNotMatch(ui.node('A').props['aria-label'], /已由后续工单替代/)
  assert.equal(ui.edge('A>V').props['data-superseded'], undefined)
  assert.match(ui.legend(), /已取消 1/)
  assert.doesNotMatch(ui.legend(), /已替代/)
  assert.equal(ui.progress(), 0)

  // Raw audit event remains preserved.
  assert.equal(supersededEventCount(file), beforeEvents)
})

test('F15-view: invalid supersession as sole remaining cancelled ticket does not mark cold ledger complete', (t) => {
  const { db, file, meta } = createColdLedger(t)
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  const b = db.claim('B', { baseSha: start, childId: 'cb', path: '/wt/b', branch: 't/b' })
  assert.equal(db.move('B', b.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('B', b.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(db.finish('B', b.lease, tip1), true)
  const r = db.claim('R', { baseSha: tip1, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(db.move('R', r.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('R', r.lease, { oldTip: tip1, sourceSha: src, candidateSha: tip2 }), true)
  assert.equal(db.finish('R', r.lease, tip2), true)
  db.close()

  // Inject mismatched replacementSha and mark V integrated in ledger directly to isolate completion check.
  injectSuperseded(file, 'A', 1, {
    replacementId: 'R', replacementSha: tip3, tipSha: tip2, reason: 'stale sha', mode: 'manual', actor: 'owner',
  })
  const raw = new DatabaseSync(file)
  raw.prepare("UPDATE tickets SET status='INTEGRATED',landedSha=? WHERE id='V'").run(tip2)
  raw.close()

  const summary = readLedger(file, entry, false, 16, {}, now)
  const cold = readLedger(file, entry, true, 16, {}, now)
  assert.equal(summary.complete, false)
  assert.equal(cold.complete, false)
  assert.deepEqual(summary.counts, { CANCELLED: 1, INTEGRATED: 3 })
  assert.deepEqual(cold.counts, { CANCELLED: 1, INTEGRATED: 3 })
  assert.equal(cold.supersessions, undefined)

  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)
  assert.equal(board.selected.complete, false)
  assert.equal('supersessions' in board.selected, false)
  assert.equal(supersededEventCount(file), 1)
})

test('F15-view: valid manual and auto supersessions stay effective after subsequent tip advance', (t) => {
  const { db, file, meta } = createColdLedger(t, { withCheck: true })
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  const r = db.claim('R', { baseSha: start, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(db.move('R', r.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('R', r.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(db.finish('R', r.lease, tip1), true)
  assert.equal(db.supersede('A', {
    attempt: 1, replacementId: 'R', replacementSha: tip1, tipSha: tip1,
    reason: 'covers A', mode: 'auto', actor: 'dag_add',
  }), true)

  // Advance run.tipSha from tip1 to tip2 by integrating B afterwards.
  const b = db.claim('B', { baseSha: tip1, childId: 'cb', path: '/wt/b', branch: 't/b' })
  assert.equal(db.move('B', b.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('B', b.lease, { oldTip: tip1, sourceSha: src, candidateSha: tip2 }), true)
  assert.equal(db.finish('B', b.lease, tip2), true)
  db.close()

  const summary = readLedger(file, entry, false, 16, {}, now)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)

  assert.equal(summary.counts.SUPERSEDED, 1)
  assert.equal(summary.counts.CANCELLED, 0)
  assert.equal(board.runs[0].counts.SUPERSEDED, 1)
  assert.equal(board.selected.counts.SUPERSEDED, 1)
  assert.equal(board.selected.counts.CANCELLED, 0)
  assert.equal(board.selected.verifiedSha, tip2)
  assert.deepEqual(board.selected.supersessions, {
    A: { replacementId: 'R', reason: 'covers A', mode: 'auto', actor: 'dag_add' },
  })
  const v = board.selected.tickets.find((x) => x.id === 'V')
  assert.equal(v.blocker, null)
  assert.equal(v.waitReason, null)

  const uiV = renderClient(board.selected, 'V')
  assert.match(uiV.detail('V'), /待派工[\s\S]*上游 A、B、R · 均已处理/)
  assert.equal(uiV.edge('A>V').props['data-superseded'], 'true')
  assert.match(uiV.legend(), /已替代 1/)
  assert.doesNotMatch(uiV.legend(), /已取消/)

  const uiA = renderClient(board.selected, 'A')
  assert.equal(uiA.node('A').props['data-tone'], 'superseded')
  assert.match(uiA.detail('A'), /替代工单：R（自动） · covers A/)

  // Manual supersession also stays effective after tip advance without the auto label.
  const manual = createColdLedger(t, { withCheck: true })
  const ma = manual.db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(manual.db.move('A', ma.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  const mr = manual.db.claim('R', { baseSha: start, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(manual.db.move('R', mr.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(manual.db.intent('R', mr.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(manual.db.finish('R', mr.lease, tip1), true)
  assert.equal(manual.db.supersede('A', {
    attempt: 1, replacementId: 'R', replacementSha: tip1, tipSha: tip1,
    reason: 'manual covers A', mode: 'manual', actor: 'authenticated-owner',
  }), true)
  const mb = manual.db.claim('B', { baseSha: tip1, childId: 'cb', path: '/wt/b', branch: 't/b' })
  assert.equal(manual.db.move('B', mb.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(manual.db.intent('B', mb.lease, { oldTip: tip1, sourceSha: src, candidateSha: tip2 }), true)
  assert.equal(manual.db.finish('B', mb.lease, tip2), true)
  manual.db.close()

  const manualCatalog = new RunCatalog()
  manualCatalog.remember(manual.file, manual.meta, now)
  const manualBoard = manualCatalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)
  assert.equal(manualBoard.selected.counts.SUPERSEDED, 1)
  assert.equal(manualBoard.selected.counts.CANCELLED, 0)
  assert.deepEqual(manualBoard.selected.supersessions, {
    A: { replacementId: 'R', reason: 'manual covers A', mode: 'manual', actor: 'authenticated-owner' },
  })
  assert.match(renderClient(manualBoard.selected, 'A').detail('A'), /替代工单：R · manual covers A/)
  assert.match(renderClient(manualBoard.selected, 'V').detail('V'), /待派工[\s\S]*上游 A、B、R · 均已处理/)
})

test('F15-view: legacy ticket_superseded without mode, actor, or replacementSha remains compatible end-to-end', (t) => {
  const { db, file, meta } = createColdLedger(t)
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  const r = db.claim('R', { baseSha: start, childId: 'cr', path: '/wt/r', branch: 't/r' })
  assert.equal(db.move('R', r.lease, 'RUNNING', 'SUBMITTED', { sourceSha: src }), true)
  assert.equal(db.intent('R', r.lease, { oldTip: start, sourceSha: src, candidateSha: tip1 }), true)
  assert.equal(db.finish('R', r.lease, tip1), true)
  db.close()

  injectSuperseded(file, 'A', 1, { replacementId: 'R', reason: 'legacy owner receipt' })

  const summary = readLedger(file, entry, false, 16, {}, now)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, now)
  const board = catalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)

  assert.equal(summary.counts.SUPERSEDED, 1)
  assert.equal(summary.counts.CANCELLED, 0)
  assert.deepEqual(board.selected.supersessions, {
    A: { replacementId: 'R', reason: 'legacy owner receipt' },
  })
  const v = board.selected.tickets.find((x) => x.id === 'V')
  assert.equal(v.blocker, 'dependencies')
  assert.deepEqual(v.waitReason, { kind: 'dependencies', done: 2, total: 3 })

  const ui = renderClient(board.selected, 'A')
  assert.equal(ui.node('A').props['data-tone'], 'superseded')
  assert.match(ui.detail('A'), /替代工单：R · legacy owner receipt/)
  assert.match(renderClient(board.selected, 'V').detail('V'), /等待依赖 \(2\/3\)[\s\S]*等待 B/)
})

test('F15-view: RunCatalog invalidates stale v2 cached summary and filters invalid peek supersessions', (t) => {
  const { db, file, dir, meta } = createColdLedger(t)
  const a = db.claim('A', { baseSha: start, childId: 'ca', path: '/wt/a', branch: 't/a' })
  assert.equal(db.move('A', a.lease, 'RUNNING', 'NEEDS_ATTENTION', { message: 'fail' }), true)
  db.close()

  injectSuperseded(file, 'A', 1, {
    replacementId: 'R', replacementSha: tip1, tipSha: start, reason: 'bad', mode: 'manual', actor: 'owner',
  })
  const profileDir = join(dir, 'profile')
  const catalog = new RunCatalog(profileDir)
  catalog.remember(file, meta, now)

  // Seed a stale v2 summary cache row claiming SUPERSEDED: 1 for the exact same file stat.
  const main = statSync(file)
  const staleSig = 'v2|' + main.mtimeMs + ':' + main.size
  const idx = new DatabaseSync(catalog.index)
  idx.prepare('UPDATE runs SET summary=?, summarySig=?').run(
    JSON.stringify({ available: true, mode: 'active', complete: false, counts: { CANCELLED: 0, PENDING: 3, SUPERSEDED: 1 } }),
    staleSig,
  )
  idx.close()

  // Add a second run so the first one is read via summary cache rather than detail.
  const otherDir = mkdtempSync(join(tmpdir(), 'dsh-f15-view-other-'))
  t.after(() => rmSync(otherDir, { recursive: true, force: true }))
  const otherFile = join(otherDir, 'state.sqlite')
  const otherMeta = { ...meta, runId: 'newer' }
  const otherDb = new RunStore(otherFile)
  otherDb.init(otherMeta)
  otherDb.close()
  catalog.remember(otherFile, otherMeta, now + 1000)

  const coldCatalog = new RunCatalog(profileDir)
  const list = coldCatalog.read({ maxWorkers: 16, agents: {}, runs: new Map() }, null)
  const oldRow = list.runs.find((r) => r.runId === entry.runId)
  assert.deepEqual(oldRow.counts, { CANCELLED: 1, PENDING: 3 })

  // A live peek() with an invalid supersession is also sanitized consistently.
  const mockBoard = catalog.read({
    maxWorkers: 16,
    agents: {},
    runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active',
      complete: true,
      counts: { SUPERSEDED: 1, CANCELLED: 0, PENDING: 1, INTEGRATED: 1 },
      supersessions: { A: { replacementId: 'R', replacementSha: tip2, reason: 'mismatch' } },
      tickets: [
        { id: 'A', status: 'CANCELLED', attempt: 1, landedSha: null, dependsOn: [] },
        { id: 'R', status: 'INTEGRATED', attempt: 1, landedSha: tip1, dependsOn: [] },
        { id: 'V', status: 'PENDING', finalVerifier: true, dependsOn: ['A', 'R'], waitReason: { kind: 'dependencies', done: 1, total: 2 } },
      ],
    }),
  }, list.runs.find((r) => r.runId === entry.runId).key)
  assert.equal('supersessions' in mockBoard.selected, false)
  assert.equal(mockBoard.selected.complete, false)
  assert.deepEqual(mockBoard.selected.counts, { CANCELLED: 1, PENDING: 1, INTEGRATED: 1 })
  assert.deepEqual(mockBoard.runs.find((r) => r.runId === entry.runId).counts, { CANCELLED: 1, PENDING: 1, INTEGRATED: 1 })
  const mv = mockBoard.selected.tickets.find((x) => x.id === 'V')
  assert.equal(mv.blocker, 'dependencies')
  const ui = renderClient(mockBoard.selected, 'V')
  assert.match(ui.detail('V'), /等待依赖 \(1\/2\)/)
  assert.match(ui.legend(), /已取消 1/)
  assert.doesNotMatch(ui.legend(), /已替代/)
})

test('F15-view: client ignores malformed supersession entries without dropping valid legacy records', () => {
  const run = {
    runId: 'malformed',
    mode: 'active',
    complete: false,
    total: 3,
    counts: { CANCELLED: 1, PENDING: 1, INTEGRATED: 1 },
    supersessions: {
      A: null,
      B: {},
      C: ['R'],
      D: { replacementId: 'D', reason: 'self' },
    },
    tickets: [
      { id: 'A', status: 'CANCELLED', dependsOn: [] },
      { id: 'R', status: 'INTEGRATED', dependsOn: [] },
      { id: 'V', status: 'PENDING', finalVerifier: true, dependsOn: ['A', 'R'], waitReason: { kind: 'dependencies', done: 1, total: 2 } },
    ],
  }
  const ui = renderClient(run, 'V')
  assert.match(ui.detail('V'), /等待依赖 \(1\/2\)/)
  assert.equal(ui.node('A').props['data-tone'], 'neutral')
  assert.equal(ui.edge('A>V').props['data-superseded'], undefined)
  assert.match(ui.legend(), /已取消 1/)
  assert.doesNotMatch(ui.legend(), /已替代/)
  assert.equal(ui.progress(), 1)
})

test('F15-view: live Coordinator._snapshot and RunCatalog align on counts, supersessions, and client view', async (t) => {
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
  const root = await mkdtemp(join(tmpdir(), 'dag-f15-view-live-'))
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')

  let ledgerFile
  const catalog = new RunCatalog()
  const co = new Coordinator({
    autoCleanup: false,
    notify: async () => true,
    agents: { verifier: { id: 'verifier', name: '验收员', maxConcurrent: 1 } },
    rememberRun: (file, meta) => {
      ledgerFile = file
      catalog.remember(file, meta, Date.now())
    },
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        if (job.ticketId === 'old-leaf') return { ok: true, detail: 'DAG-Outcome: failed' }
        await writeFile(join(job.cwd, job.ticketId + '.txt'), 'ok\n')
        await git(job.cwd, 'add', '--', job.ticketId + '.txt')
        await git(job.cwd, 'commit', '-qm', job.ticketId, '-m', [
          'DAG-Run: ' + job.runId, 'DAG-Ticket: ' + job.ticketId, 'DAG-Attempt: ' + job.attempt, 'DAG-Complete: yes',
        ].join('\n'))
        return { ok: true, detail: 'DAG-Outcome: done' }
      })(),
    }),
  })
  t.after(() => co.close())

  const q = { cwd, parentId: 'owner', runId: 'f15-view-live' }
  await co.start({
    ...q,
    manifest: {
      spec_id: 'f15-view-live',
      final_verification: { mode: 'required' },
      budget: { capMicros: 1000, perAttemptMicros: 1000 },
      tickets: [
        { id: 'old-leaf', title: 'Old leaf' },
        { id: 'rep-leaf', title: 'Replacement leaf' },
        { id: 'final-verify', title: 'Verify', agent: 'verifier', final_verifier: true, depends_on: ['old-leaf', 'rep-leaf'], acceptance: ['ok'] },
      ],
    },
  })

  const waitUntil = async (fn, label) => {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const val = await fn()
      if (val) return val
      await new Promise((r) => setTimeout(r, 80))
    }
    throw new Error('Timed out waiting for ' + label)
  }

  await waitUntil(async () => {
    const s = await co.status(q)
    const liveRun = co.runs.get(ledgerFile)
    return s.budget?.blocked && liveRun?.work.size === 0 && !liveRun.integration ? s : null
  }, 'budget blocked and idle')

  const run = co.runs.get(ledgerFile)
  const tip = run.db.meta().tipSha
  injectSuperseded(ledgerFile, 'old-leaf', run.db.get('old-leaf').attempt, {
    replacementId: 'rep-leaf', replacementSha: tip, tipSha: tip, reason: 'invalid pending', mode: 'manual', actor: 'owner',
  })

  const liveSnap = co.peek(ledgerFile, Date.now())
  const liveBoard = catalog.read(co, null)
  assert.equal(liveSnap.supersessions, undefined)
  assert.equal(liveSnap.counts.SUPERSEDED, undefined)
  assert.equal(liveSnap.counts.CANCELLED, 1)
  assert.equal('supersessions' in liveBoard.selected, false)
  assert.equal(liveBoard.selected.counts.SUPERSEDED, undefined)
  assert.equal(liveBoard.selected.counts.CANCELLED, 1)
  assert.equal(liveBoard.runs[0].counts.SUPERSEDED, undefined)
  assert.equal(liveBoard.runs[0].counts.CANCELLED, 1)

  const invalidUi = renderClient(liveBoard.selected, 'final-verify')
  assert.match(invalidUi.detail('final-verify'), /等待依赖 \(0\/2\)/)
  assert.equal(invalidUi.node('old-leaf').props['data-tone'], 'neutral')
  assert.match(invalidUi.legend(), /已取消 1/)
  assert.doesNotMatch(invalidUi.legend(), /已替代/)

  // Once rep-leaf integrates at matching landedSha, snapshot, board, and UI all agree.
  const raw = new DatabaseSync(ledgerFile)
  raw.prepare("UPDATE tickets SET status='INTEGRATED',landedSha=? WHERE id='rep-leaf'").run(tip)
  raw.close()

  const validSnap = co.peek(ledgerFile, Date.now())
  const validBoard = catalog.read(co, null)
  assert.equal(validSnap.counts.SUPERSEDED, 1)
  assert.equal(validSnap.counts.CANCELLED, 0)
  assert.equal(validBoard.selected.counts.SUPERSEDED, 1)
  assert.equal(validBoard.selected.counts.CANCELLED, 0)
  assert.deepEqual(validBoard.selected.supersessions, {
    'old-leaf': { replacementId: 'rep-leaf', reason: 'invalid pending', mode: 'manual', actor: 'owner' },
  })
  assert.deepEqual(validBoard.selected.tickets.find((x) => x.id === 'final-verify').waitReason, { kind: 'budget' })
  const validUi = renderClient(validBoard.selected, 'final-verify')
  assert.match(validUi.detail('final-verify'), /等待预算额度/)
  assert.equal(validUi.node('old-leaf').props['data-tone'], 'superseded')
  assert.match(validUi.legend(), /已替代 1/)
  assert.doesNotMatch(validUi.legend(), /已取消/)
  assert.equal(supersededEventCount(ledgerFile), 1)
})
