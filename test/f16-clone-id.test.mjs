import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { Coordinator } from '../src/coordinator.mjs'
import { RunCatalog, mountApproval, resetProviderCache } from '../src/dashboard.mjs'

const isSafeServerId = (value) =>
  typeof value === 'string' &&
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value) &&
  !value.includes('..') &&
  !value.endsWith('.') &&
  !value.toLowerCase().endsWith('.lock') &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.]|$)/i.test(value)

const catalog = {
  providers: [
    {
      id: 'acme',
      name: 'Acme',
      models: [
        { id: 'fast-1', name: 'Fast 1', efforts: [{ id: 'low', name: 'Low' }] },
        { id: 'deep-2', name: 'Deep 2', efforts: [{ id: 'high', name: 'High' }] },
      ],
    },
  ],
  failures: [],
}

const llm = {
  listProviders: () => [{ id: 'acme', name: 'Acme' }],
  listModels: async () => [
    { id: 'fast-1', name: 'Fast 1' },
    { id: 'deep-2', name: 'Deep 2' },
  ],
  resolveModelInfo: async (_provider, id) => ({
    reasoning:
      id === 'deep-2'
        ? { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' }
        : { efforts: [{ id: 'low', name: 'Low' }] },
  }),
}

const approvalHeaders = {
  'content-type': 'application/json',
  'x-dsh-agent-teams': '1',
  origin: 'http://localhost',
  host: 'localhost',
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function initGitRepo(dir) {
  const git = (...args) =>
    execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    }).trim()
  git('init', '-b', 'main')
  writeFileSync(join(dir, 'README.md'), 'init\n')
  git('add', 'README.md')
  git('commit', '-m', 'init')
}

function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node.type === 'function') return render(node.type({ ...node.props, children: node.children }))
  return { ...node, children: node.children.map(render) }
}

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = find(item, predicate)
      if (hit) return hit
    }
    return undefined
  }
  if (predicate(node)) return node
  return find(node.children, predicate)
}

function text(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  return text(node.children)
}

function loadReview(run, clones = []) {
  let definition
  const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client.js'), 'utf8')
  const posts = []
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: (d) => (definition = d) } },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    fetch: (url, init) => {
      if (init?.method === 'POST') posts.push([url, JSON.parse(init.body)])
      return new Promise(() => {})
    },
    AbortController,
    URLSearchParams,
    structuredClone,
  })
  const seeds = [
    { runs: [run], selected: run },
    run.key,
    '',
    null,
    null,
    null,
    catalog,
    false,
    '',
    false,
    new Set(),
    null,
    null,
    null,
    run.revision,
    run.tickets.map((t) => t.id),
    new Set(),
    new Map(),
    '',
    clones,
  ]
  const sets = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: (init) => [
      seeds.length ? seeds.shift() : typeof init === 'function' ? init() : init,
      (v) => sets.push(v),
    ],
    useRef: (current) => ({ current }),
    useEffect: () => {},
  }
  const slots = {}
  const register = (meta, component) => (slots[meta.name] = { meta, component })
  definition.factory(() => react).apply({
    effect: (fn) => fn(),
    slots: { inject: (_, fn) => fn(), register },
    inject(_, fn) {
      fn({
        effect: (f) => f(),
        slots: { inject: (_, f) => f(), register },
        sidebarRightTabs: { register: () => () => {} },
        sidebarRight: { openTab: () => {}, openResource: () => {}, isExpanded: () => false },
        sessions: { refreshSubagents: async () => {}, subagentAddress: () => undefined, openSubagent: () => {} },
        get: () => undefined,
        uiConversation: { events: { register: () => () => {} } },
        configForms: {
          get: () => ({ getSnapshot: () => ({ status: 'loading' }), subscribe: () => () => {}, mutate: async () => true }),
        },
      })
    },
  })
  const { meta, component } = slots['sidebar.right.pane.tab']
  const pane = render({ type: component, props: { sessionId: 'captain', ...meta.inject?.('captain') }, children: [] })
  return { pane, posts, sets }
}

function addCloneViaUi(run, clones, ticketId) {
  const { pane, sets } = loadReview(run, clones)
  const btn = find(pane, (n) => n.props['data-dag-add-clone'] === ticketId)
  assert.ok(btn, `expected add-clone button for ${ticketId}`)
  btn.props.onClick()
  return JSON.parse(JSON.stringify(sets.at(-1)(clones)))
}

function removeCloneViaUi(run, clones, cloneId) {
  const { pane, sets } = loadReview(run, clones)
  const btn = find(pane, (n) => n.props['aria-label'] === '移除并行实例 ' + cloneId)
  assert.ok(btn, `expected remove button for ${cloneId}`)
  btn.props.onClick()
  return JSON.parse(JSON.stringify(sets.at(-1)(clones)))
}

function approveBodyViaUi(run, clones) {
  const { pane, posts } = loadReview(run, clones)
  const approve = find(pane, (n) => n.type === 'button' && text(n) === '确认并启动')
  assert.ok(approve, 'expected approve button')
  approve.props.onClick()
  assert.equal(posts.length, 1)
  return posts[0][1]
}

function stagedRunFixture(ticketIds, extraTickets = []) {
  const tickets = [
    ...ticketIds.map((id) => ({
      id,
      title: 'Review ' + id,
      kind: 'review',
      status: 'PENDING',
      dependsOn: [],
      attempt: 0,
      agent: 'reviewer',
      route: { provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    })),
    ...extraTickets,
  ]
  return {
    key: 'f'.repeat(64),
    runId: 'f16-ui',
    parentId: 'captain',
    mode: 'staged',
    attached: true,
    revision: 'r'.repeat(64),
    total: tickets.length,
    counts: { PENDING: tickets.length },
    captain: { provider: 'acme', model: 'fast-1' },
    presets: [{ id: 'reviewer', name: '审查', provider: 'acme', model: 'fast-1', reasoningEffort: '', maxConcurrent: 0 }],
    tickets,
  }
}

test('F16 component: 77-80 char IDs reserve actual suffix length across -m2..-m10 and stay server-safe', () => {
  for (const len of [77, 78, 79, 80]) {
    const id = 'a'.repeat(len)
    const run = stagedRunFixture([id])
    let clones = []
    for (let i = 0; i < 10; i++) clones = addCloneViaUi(run, clones, id)

    assert.equal(clones.length, 10)
    const expectedFirstBase = 'a'.repeat(Math.min(len, 77))
    const expectedTenBase = 'a'.repeat(Math.min(len, 76))
    assert.equal(clones[0].id, expectedFirstBase + '-m2', `len=${len} first clone`)
    assert.equal(clones[7].id, expectedFirstBase + '-m9', `len=${len} -m9 clone`)
    assert.equal(clones[8].id, expectedTenBase + '-m10', `len=${len} -m10 clone`)
    assert.equal(clones[9].id, expectedTenBase + '-m11', `len=${len} -m11 clone`)

    const seen = new Set([id.toLowerCase()])
    for (const c of clones) {
      assert.ok(c.id.length <= 80, `len=${len}: ${c.id} exceeds 80`)
      assert.ok(isSafeServerId(c.id), `len=${len}: ${c.id} fails isSafeId`)
      assert.equal(c.cloneOf, id, `len=${len}: cloneOf must stay full original ID`)
      assert.ok(!seen.has(c.id.toLowerCase()), `len=${len}: duplicate ID ${c.id}`)
      seen.add(c.id.toLowerCase())
    }
  }
})

test('F16 component: same truncated prefix, case conflicts, existing instances, remove & re-add, and special valid prefixes', () => {
  const prefix77 = 'x'.repeat(77)
  const prefix76 = 'x'.repeat(76)
  const t1 = prefix77 + '1' // len 78
  const t2 = 'X'.repeat(77) + '2' // len 78, case-insensitive same prefix as t1
  const t3 = prefix77 + '34' // len 79
  const t4 = prefix77 + '567' // len 80
  const existingUpper = prefix77 + '-M2' // len 80, conflicts with -m2
  const existingTenUpper = prefix76 + '-M10' // len 80, conflicts with -m10
  const run = stagedRunFixture([t1, t2, t3, t4, existingUpper, existingTenUpper])

  let clones = []
  clones = addCloneViaUi(run, clones, t1) // skips -M2 -> -m3
  clones = addCloneViaUi(run, clones, t2) // skips -m3 -> -m4
  clones = addCloneViaUi(run, clones, t3) // -m5
  clones = addCloneViaUi(run, clones, t4) // -m6
  assert.deepEqual(
    clones.map((c) => [c.id, c.cloneOf]),
    [
      [prefix77 + '-m3', t1],
      ['X'.repeat(77) + '-m4', t2],
      [prefix77 + '-m5', t3],
      [prefix77 + '-m6', t4],
    ],
  )

  // Remove middle clone and re-add: reuses freed slot with new owner's cloneOf.
  clones = removeCloneViaUi(run, clones, 'X'.repeat(77) + '-m4')
  clones = addCloneViaUi(run, clones, t3)
  assert.deepEqual(clones.at(-1), { id: prefix77 + '-m4', cloneOf: t3, provider: 'acme', model: 'fast-1', reasoningEffort: '' })

  // Fill through -m9 and cross to -m10 (skipping existing -M10 case-insensitively -> -m11).
  while (clones.length < 6) clones = addCloneViaUi(run, clones, t1)
  clones = addCloneViaUi(run, clones, t4)
  assert.equal(clones.at(-1).id, prefix77 + '-m9')
  clones = addCloneViaUi(run, clones, t2)
  assert.equal(clones.at(-1).id, 'X'.repeat(76) + '-m11')
  assert.equal(clones.at(-1).cloneOf, t2)

  // Removing -m9 and re-adding reuses -m9 without colliding with -m11.
  clones = removeCloneViaUi(run, clones, prefix77 + '-m9')
  clones = addCloneViaUi(run, clones, t1)
  assert.equal(clones.at(-1).id, prefix77 + '-m9')
  assert.equal(clones.at(-1).cloneOf, t1)

  const allLower = new Set(run.tickets.map((t) => t.id.toLowerCase()))
  for (const c of clones) {
    assert.ok(isSafeServerId(c.id))
    assert.ok(!allLower.has(c.id.toLowerCase()))
    allLower.add(c.id.toLowerCase())
  }

  // Valid long IDs with dot, ".lock" in prefix, and Windows reserved word prefix with hyphen.
  const trickyIds = [
    'd'.repeat(76) + '.b', // len 78 -> d*76 + '.-m2'
    'l'.repeat(72) + '.lockabc', // len 80 -> l*72 + '.lock-m2'
    'con-' + 'r'.repeat(76), // len 80 -> 'con-' + r*73 + '-m2'
  ]
  const trickyRun = stagedRunFixture(trickyIds)
  let trickyClones = []
  for (const id of trickyIds) trickyClones = addCloneViaUi(trickyRun, trickyClones, id)
  for (const c of trickyClones) {
    assert.ok(c.id.length <= 80)
    assert.ok(isSafeServerId(c.id), `tricky clone ID invalid: ${c.id}`)
  }

  // Ordinary short ID keeps exact existing behavior.
  const shortRun = stagedRunFixture(['RV'])
  let shortClones = []
  for (let i = 0; i < 9; i++) shortClones = addCloneViaUi(shortRun, shortClones, 'RV')
  assert.equal(shortClones[0].id, 'RV-m2')
  assert.equal(shortClones[7].id, 'RV-m9')
  assert.equal(shortClones[8].id, 'RV-m10')
  assert.ok(shortClones.every((c) => c.cloneOf === 'RV'))
})

test('F16 e2e approval: 77-80 char boundaries, colliding prefixes, -m9->-m10, and short ID expand deps accurately', async (t) => {
  resetProviderCache()
  const root = makeTempDir(t, 'dag-f16-approve-')
  const repoDir = join(root, 'repo')
  mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)

  const catalogStore = new RunCatalog(join(root, 'profile'))
  const agents = {
    reviewer: { name: '审查', description: '代码审查', instructions: 'Review.', provider: 'acme', model: 'fast-1', maxConcurrent: 0 },
    verifier: { name: '验收员', description: '验收', instructions: 'Verify.', provider: '', model: '', maxConcurrent: 1 },
  }
  const pending = []
  const coordinator = new Coordinator({
    agents,
    requireApproval: true,
    maxWorkers: 1,
    rememberRun: (file, meta, startedAt) => catalogStore.remember(file, meta, startedAt),
    notify: async () => true,
    launch: async ({ childId, ticketId }) => {
      let resolveResult
      const result = new Promise((resolve) => {
        resolveResult = resolve
      })
      pending.push({ resolveResult })
      return { childId, messageId: 'm-' + ticketId, result, dispose: async () => {} }
    },
  })
  let route
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalogStore, coordinator, () => llm)

  const approveWithUi = async (runId, manifestTickets, planMutations) => {
    await coordinator.start({
      cwd: repoDir,
      parentId: 'captain',
      runId,
      manifest: { spec_id: runId, tickets: manifestTickets },
    })
    const staged = catalogStore.read(coordinator, null, 'captain').selected
    assert.equal(staged.mode, 'staged')
    const clones = planMutations(staged)
    const body = approveBodyViaUi(staged, clones)
    const res = await route.fetch(
      new Request('http://localhost' + route.path, {
        method: 'POST',
        headers: approvalHeaders,
        body: JSON.stringify({ key: staged.key, ...body }),
      }),
    )
    const raw = await res.text()
    assert.equal(res.status, 200, `${runId} rejected (${res.status}): ${raw}`)
    const payload = JSON.parse(raw)
    assert.equal(payload.mode, 'active')
    return { staged, clones, approved: payload }
  }

  try {
    // 1. All four boundary lengths (77, 78, 79, 80) including crossing -m9 -> -m10 on 77-char ID.
    for (const len of [77, 78, 79, 80]) {
      const id = 'b'.repeat(len)
      const count = len === 77 ? 9 : 2
      const { clones, approved } = await approveWithUi(
        `f16-len-${len}`,
        [
          { id, title: 'Review long', kind: 'review', agent: 'reviewer' },
          { id: 'SUM', title: 'Synthesize', kind: 'review', agent: 'reviewer', depends_on: [id] },
        ],
        (staged) => {
          let list = []
          for (let i = 0; i < count; i++) list = addCloneViaUi(staged, list, id)
          return list
        },
      )
      const expectedDeps = [id, ...clones.map((c) => c.id)]
      assert.deepEqual(approved.tickets.find((x) => x.id === 'SUM').dependsOn, expectedDeps)
      for (const c of clones) {
        assert.ok(c.id.length <= 80 && isSafeServerId(c.id))
        const row = approved.tickets.find((x) => x.id === c.id)
        assert.ok(row, `missing approved clone ${c.id}`)
        assert.equal(row.fanoutFrom, id)
      }
    }

    // 2. Same truncated prefix + case conflict + crossing -m9 -> -m10 + separate downstream synthesis tickets.
    const p77 = 'p'.repeat(77)
    const idA = p77 + '1' // len 78
    const idB = 'P'.repeat(77) + '2' // len 78
    const { clones: mixClones, approved: mixApproved } = await approveWithUi(
      'f16-prefix-mix',
      [
        { id: idA, title: 'Review A', kind: 'review', agent: 'reviewer' },
        { id: idB, title: 'Review B', kind: 'review', agent: 'reviewer' },
        { id: 'SUM-A', title: 'Sum A', kind: 'review', agent: 'reviewer', depends_on: [idA] },
        { id: 'SUM-B', title: 'Sum B', kind: 'review', agent: 'reviewer', depends_on: [idB] },
      ],
      (staged) => {
        let list = []
        // 5 clones on A, 4 clones on B -> 9 clones total (-m2 .. -m10).
        for (let i = 0; i < 4; i++) {
          list = addCloneViaUi(staged, list, idA)
          list = addCloneViaUi(staged, list, idB)
        }
        list = addCloneViaUi(staged, list, idA)
        return list
      },
    )
    const aClones = mixClones.filter((c) => c.cloneOf === idA).map((c) => c.id)
    const bClones = mixClones.filter((c) => c.cloneOf === idB).map((c) => c.id)
    assert.equal(aClones.length, 5)
    assert.equal(bClones.length, 4)
    assert.equal(aClones.at(-1), 'p'.repeat(76) + '-m10')
    assert.deepEqual(mixApproved.tickets.find((x) => x.id === 'SUM-A').dependsOn, [idA, ...aClones])
    assert.deepEqual(mixApproved.tickets.find((x) => x.id === 'SUM-B').dependsOn, [idB, ...bClones])

    // 3. Ordinary short ID still approves normally without regression.
    const { approved: shortApproved } = await approveWithUi(
      'f16-short',
      [
        { id: 'RV', title: 'Review short', kind: 'review', agent: 'reviewer' },
        { id: 'S', title: 'Sum short', kind: 'review', agent: 'reviewer', depends_on: ['RV'] },
      ],
      (staged) => addCloneViaUi(staged, [], 'RV'),
    )
    assert.deepEqual(shortApproved.tickets.find((x) => x.id === 'S').dependsOn, ['RV', 'RV-m2'])
  } finally {
    for (const p of pending) p.resolveResult({ ok: false, detail: 'cancelled' })
    await coordinator.close()
  }
})
