import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeEach, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  RunCatalog,
  catalogTtlMs,
  failureTtlMs,
  mountApproval,
  mountDashboard,
  mountModels,
  providerTimeoutMs,
  readLedger,
  resetProviderCache,
  validateMaxAgeMs,
} from '../src/dashboard.mjs'
import { RunStore, normalizeAppend, normalizeManifest } from '../src/store.mjs'
import { candidateKey } from '../src/final-verification.mjs'

function addRun(root, name, catalog, at) {
  const repo = join(root, name)
  mkdirSync(repo)
  const file = join(repo, 'state.sqlite')
  const db = new RunStore(file)
  const manifest = normalizeManifest(
    {
      spec_id: 'demo',
      tickets: [
        { id: 'A', title: 'A title', verify: ['test'] },
        { id: 'B', title: 'B title', depends_on: ['A'], verify: ['test'] },
      ],
    },
    { test: [['node', '--version']] },
  )
  const meta = {
    runId: 'same',
    parentId: 'captain-' + name,
    repo: { root: repo, commonDir: join(repo, '.git') },
    ref: 'refs/heads/integration/same',
    baseSha: 'start',
    manifest,
    policyHash: 'test',
  }
  db.init(meta)
  catalog.remember(file, meta, at)
  return { db, file }
}

test('dashboard history survives restart, separates projects, and never attaches or repairs a run', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'profile')
  const catalog = new RunCatalog(profile)
  const first = addRun(root, 'repo-1', catalog, 1000)
  const second = addRun(root, 'repo-2', catalog, 2000)
  const job = first.db.claim('A', {
    childId: 'child',
    path: '/fixture/work',
    branch: 'ticket/A',
    baseSha: 'start',
  })
  const initialEvents = first.db.events().length
  const cold = {
    maxWorkers: 16,
    runs: new Map(),
    peek() {
      throw Error('Unexpected attach')
    },
  }
  try {
    const restored = new RunCatalog(profile)
    const list = restored.read(cold, null)
    assert.equal(list.runs.length, 2)
    const keys = new Map(list.runs.map((row) => [row.repoName, row.key]))
    assert.notEqual(keys.get('repo-1'), keys.get('repo-2'))
    const data = restored.read(cold, keys.get('repo-1')).selected
    assert.equal(data.attached, false)
    assert.equal(data.counts.RUNNING, 1)
    assert.equal(data.tickets[0].livePhase, null)
    assert.deepEqual(data.tickets[1].dependsOn, ['A'])
    assert.equal(first.db.get('A').lease, job.lease)
    assert.equal(first.db.events().length, initialEvents)
    assert.deepEqual(new RunCatalog(join(root, 'other-profile')).read(cold, null).runs, [])
    const routes = { 'captain-repo-1': { provider: 'magpie', model: 'auto/claude-opus-5-5', maxTokens: 9 } }
    const withCaptain = restored.read(cold, keys.get('repo-1'), null, (id) => routes[id])
    assert.deepEqual(withCaptain.selected.captain, { provider: 'magpie', model: 'auto/claude-opus-5-5' })
    assert.equal(restored.read(cold, keys.get('repo-2'), null, (id) => routes[id]).selected.captain, null)
    const own = restored.read(cold, null, 'captain-repo-1')
    assert.deepEqual(own.runs.map((r) => r.repoName), ['repo-1'])
    assert.equal(own.selected.repoName, 'repo-1')
    assert.deepEqual(restored.read(cold, null, 'someone-else'), { runs: [], selected: null })
    assert.equal(restored.read(cold, keys.get('repo-2'), 'captain-repo-1'), null)
    assert.equal(restored.read(cold, keys.get('repo-1').replace(/^./, 'g')), null)
    second.db.close()
    rmSync(second.file)
    assert.equal(restored.read(cold, keys.get('repo-2')).selected.available, false)
    assert.equal(existsSync(second.file), false)
  } finally {
    first.db.close()
    if (existsSync(second.file)) second.db.close()
  }
})

test('dashboard totals include appended tickets in live and reopened views', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-append-total-'))
  const profile = join(root, 'profile')
  const catalog = new RunCatalog(profile)
  const { db, file } = addRun(root, 'appended', catalog, 1000)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const live = {
    maxWorkers: 16,
    runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active', complete: false, counts: { PENDING: db.tickets().length }, tickets: db.tickets(),
    }),
  }
  assert.equal(catalog.read(live, null).selected.total, 2)
  db.append(normalizeAppend([{ id: 'C', title: 'Appended', dependsOn: ['B'] }]), { policyHash: 'test' })
  for (const view of [
    catalog.read(live, null),
    new RunCatalog(profile).read({ maxWorkers: 16, runs: new Map() }, null),
  ]) {
    assert.equal(view.runs[0].total, 3)
    assert.equal(view.selected.total, 3)
    assert.deepEqual(view.selected.tickets.map(ticket => ticket.id), ['A', 'B', 'C'])
  }
})

test('only the selected run carries timing, including an old ledger and an attached run', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const catalog = new RunCatalog()
  const first = addRun(root, 'repo-1', catalog, 1000)
  const second = addRun(root, 'repo-2', catalog, 2000)
  first.db.claim('A', { childId: 'child', path: '/fixture/work', branch: 'ticket/A', baseSha: 'start' })
  const cold = { maxWorkers: 16, runs: new Map(), peek: () => assert.fail('Unexpected attach') }
  try {
    const keys = new Map(catalog.read(cold, null).runs.map((row) => [row.repoName, row.key]))
    const before = Date.now()
    const view = catalog.read(cold, keys.get('repo-1'))
    assert.ok(view.selected.now >= before)
    assert.equal(view.selected.timing.tickets.A.attempts, 1)
    assert.equal(view.selected.timing.runningSince, view.selected.timing.startedAt)
    assert.equal(view.selected.timing.totals.queueMs, null)
    for (const row of view.runs) assert.equal('timing' in row, false)

    // A ledger from before run_started named its mode still reads.
    first.db.close()
    const old = new DatabaseSync(first.file)
    old.exec(`UPDATE events SET details='{}' WHERE type='run_started'`)
    old.close()
    assert.equal(catalog.read(cold, keys.get('repo-1')).selected.timing.tickets.A.attempts, 1)

    // Attached rows other than the selected one are not asked for timing.
    const asked = []
    const attached = {
      maxWorkers: 16,
      runs: new Map([
        [first.file, {}],
        [second.file, {}],
      ]),
      peek(file, now) {
        asked.push([file, now])
        return { mode: 'active', complete: false, counts: {}, tickets: [], timing: now ? { fixture: now } : undefined }
      },
    }
    const live = catalog.read(attached, keys.get('repo-2'))
    assert.deepEqual(live.selected.timing, { fixture: live.selected.now })
    assert.deepEqual(asked.sort(([a], [b]) => (a === second.file ? -1 : b === second.file ? 1 : 0)), [
      [second.file, live.selected.now],
      [first.file, undefined],
    ])
  } finally {
    second.db.close()
  }
})

test('a plan under review has no timing until it is approved', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const file = join(repo, 'state.sqlite')
  const db = new RunStore(file)
  const manifest = normalizeManifest({ spec_id: 'demo', tickets: [{ id: 'A', title: 'A' }] })
  const meta = {
    runId: 'review',
    parentId: 'captain',
    repo: { root: repo, commonDir: join(repo, '.git') },
    ref: 'refs/heads/integration/review',
    baseSha: 'start',
    manifest,
    policyHash: 'test',
    mode: 'staged',
  }
  db.init(meta)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, 1000)
  const cold = { maxWorkers: 16, runs: new Map(), peek: () => assert.fail('Unexpected attach') }
  try {
    assert.equal(catalog.read(cold, null).selected.timing, null)
    assert.equal(db.approve(db.plan()), true)
    assert.equal(catalog.read(cold, null).selected.timing.tickets.A, undefined)
    assert.equal(typeof catalog.read(cold, null).selected.timing.startedAt, 'number')
  } finally {
    db.close()
  }
})

test('a cold plan under review still lists its manifest commands; other cold runs claim none', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const file = join(repo, 'state.sqlite')
  const db = new RunStore(file)
  const checks = { later: [['node', '', 'a b']] }
  const meta = {
    runId: 'cold',
    parentId: 'captain',
    repo: { root: repo, commonDir: join(repo, '.git') },
    ref: 'refs/heads/integration/cold',
    baseSha: 'start',
    manifest: normalizeManifest({ spec_id: 'demo', checks, tickets: [{ id: 'A', title: 'A' }] }),
    policyHash: 'test',
    mode: 'staged',
  }
  db.init(meta)
  const catalog = new RunCatalog()
  catalog.remember(file, meta, 1000)
  const cold = { maxWorkers: 16, runs: new Map(), peek: () => assert.fail('Unexpected attach') }
  try {
    const review = catalog.read(cold, null).selected
    assert.equal(review.attached, false)
    assert.deepEqual(review.checks, checks)
    assert.deepEqual(review.planChecks, ['later'])
    // A staged plan read without the coordinator still carries the same opaque
    // revision the coordinator's serial region will compare against.
    assert.match(review.revision, /^[0-9a-f]{64}$/)
    assert.equal(review.revision, db.revision())
    db.setMode('cancelled')
    const ended = catalog.read(cold, null).selected
    assert.deepEqual(ended.checks, {})
    assert.deepEqual(ended.planChecks, [])
    assert.equal(ended.revision, null)
  } finally {
    db.close()
  }
})

test('dashboard URL accepts only one opaque key and only supplies a GET route', async () => {
  let route,
    reads = 0
  const parents = []
  mountDashboard(
    {
      connection: {
        fetch: {
          register(r) {
            route = r
          },
        },
      },
    },
    {
      read(_co, key, parent) {
        reads++
        parents.push(parent)
        return key ? null : { runs: [], selected: null }
      },
    },
    {},
  )
  assert.deepEqual(route.methods, ['GET'])
  const get = (suffix) => route.fetch(new Request('http://localhost' + route.path + suffix))
  for (const input of [
    '?path=/tmp/private.sqlite',
    '?key=../private',
    '?key=a&key=b',
    '?extra=1',
    '?parent=a&parent=b',
    '?parent=' + encodeURIComponent('../x y'),
    '?parent=',
  ]) {
    assert.equal((await get(input)).status, 400, input)
  }
  assert.equal(reads, 0)
  const list = await get('')
  assert.match(list.headers.get('cache-control'), /no-store/)
  assert.deepEqual(await list.json(), { runs: [], selected: null })
  assert.equal((await get('?key=' + 'a'.repeat(64))).status, 404)
  assert.equal((await get('?parent=session_01:abc-9')).status, 200)
  assert.deepEqual(parents, [null, null, 'session_01:abc-9'])
})

const approvalHeaders = { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' }
const llm = {
  listProviders: () => [{ id: 'acme', name: 'Acme' }],
  async listModels(provider) {
    return [
      { provider, id: 'fast-1', name: 'Fast 1' },
      { provider, id: 'deep-2', name: 'Deep 2' },
    ]
  },
  async resolveModelInfo(provider, model) {
    return model === 'deep-2' ? { reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } } : {}
  },
}

function approvalRoute(getLlm = () => llm) {
  let route
  const calls = []
  const key = 'b'.repeat(64)
  const coordinator = {
    runs: new Map([['/runs/a/state.sqlite', {}]]),
    async approve(file, choices) {
      calls.push(['approve', choices])
      return { mode: 'active' }
    },
    async discard() {
      calls.push(['discard'])
      return { mode: 'cancelled' }
    },
  }
  const catalog = { entries: () => [{ key, file: '/runs/a/state.sqlite' }] }
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalog, coordinator, getLlm)
  const post = (body, headers = approvalHeaders, url = 'http://localhost') =>
    route.fetch(new Request(url + route.path, { method: 'POST', headers, body: JSON.stringify({ key, ...body }) }))
  return { post, calls }
}

test('approval POST requires a JSON body, the plugin header and a same-origin caller', async () => {
  const { post, calls } = approvalRoute()
  const discard = { action: 'discard' }
  assert.equal((await post(discard, { 'x-dsh-agent-teams': '1' })).status, 415, 'no content type')
  assert.equal((await post(discard, { 'content-type': 'text/plain', 'x-dsh-agent-teams': '1' })).status, 415)
  assert.equal((await post(discard, { 'content-type': 'application/json' })).status, 403, 'no plugin header')
  assert.equal((await post(discard, { ...approvalHeaders, 'x-dsh-agent-teams': '0' })).status, 403)
  assert.equal((await post(discard, { ...approvalHeaders, origin: 'https://evil.example' })).status, 403)
  assert.equal((await post(discard, { ...approvalHeaders, origin: 'null' })).status, 403)
  assert.deepEqual(calls, [], 'a refused request never reaches the coordinator')
  const json = { 'content-type': 'application/json; charset=utf-8', 'x-dsh-agent-teams': '1' }
  assert.equal((await post(discard, json)).status, 200)
  assert.equal((await post(discard, { ...approvalHeaders, origin: 'http://127.0.0.1:4000' }, 'http://127.0.0.1:4000')).status, 200)
  assert.equal(calls.length, 2)
})

test('approval checks each chosen model and reasoning effort against the model catalog', async () => {
  resetProviderCache()
  const { post, calls } = approvalRoute()
  const approve = (choice) => post({ action: 'approve', choices: [{ id: 'A', agent: 'docs', ...choice }] })
  for (const [choice, pattern] of [
    [{ provider: 'acme', model: 'missing-9' }, /missing-9/],
    [{ provider: 'other', model: 'fast-1' }, /other/],
    [{ provider: 'acme', model: 'fast-1', reasoningEffort: 'high' }, /high/],
    [{ provider: 'acme', model: 'deep-2', reasoningEffort: 'max' }, /max/],
    [{ provider: 'acme', model: 'x'.repeat(201) }, /200/],
    [{ provider: 'acme', model: 7 }, /model/],
  ]) {
    const response = await approve(choice)
    assert.equal(response.status, 400, JSON.stringify(choice))
    assert.match(await response.text(), pattern)
  }
  assert.equal((await post({ action: 'approve', choices: [null] })).status, 400)
  assert.deepEqual(calls, [])
  for (const choice of [
    { provider: 'acme', model: 'deep-2', reasoningEffort: 'high' },
    { provider: 'acme', model: 'fast-1', reasoningEffort: '' },
    { provider: '', model: 'fast-1' },
    { provider: '', model: '', reasoningEffort: '' },
  ]) {
    assert.equal((await approve(choice)).status, 200, JSON.stringify(choice))
  }
  assert.equal(calls.length, 4)
})

test('without a model catalog approval refuses a chosen model but accepts the host default', async () => {
  resetProviderCache()
  for (const getLlm of [
    () => undefined,
    () => ({ ...llm, listModels: async () => Promise.reject(Error('offline')) }),
  ]) {
    const { post, calls } = approvalRoute(getLlm)
    const refused = await post({ action: 'approve', choices: [{ id: 'A', provider: 'acme', model: 'fast-1' }] })
    assert.equal(refused.status, 503)
    assert.match(await refused.text(), /模型目录/)
    assert.equal((await post({ action: 'approve', choices: [{ id: 'A', model: '' }] })).status, 200)
    assert.equal(calls.length, 1)
  }
})

test('approval route approves or discards only an attached staged run named by its opaque key', async () => {
  resetProviderCache()
  let route
  const calls = []
  const key = 'b'.repeat(64)
  const catalog = { entries: () => [{ key, file: '/runs/a/state.sqlite' }] }
  const coordinator = {
    runs: new Map([['/runs/a/state.sqlite', {}]]),
    async approve(file, choices, options) {
      calls.push(['approve', file, choices, options])
      return { mode: 'active' }
    },
    async discard(file) {
      calls.push(['discard', file])
      return { mode: 'cancelled' }
    },
  }
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalog, coordinator, () => llm)
  assert.equal(route.path, '/api/agent-teams.approve')
  assert.deepEqual(route.methods, ['POST'])
  const post = (body) =>
    route.fetch(
      new Request('http://localhost' + route.path, { method: 'POST', headers: approvalHeaders, body: JSON.stringify(body) }),
    )
  const choices = [{ id: 'A', agent: 'docs', provider: 'acme', model: 'fast-1', reasoningEffort: '' }]
  const ok = await post({ key, action: 'approve', choices })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { mode: 'active' })
  assert.equal((await post({ key, action: 'discard' })).status, 200)
  assert.equal((await post({ key, action: 'approve', choices, maxWorkers: 8 })).status, 200)
  for (const bad of [0, 33, 2.5, '8']) assert.equal((await post({ key, action: 'approve', choices, maxWorkers: bad })).status, 400)
  assert.deepEqual(calls, [
    ['approve', '/runs/a/state.sqlite', choices, {}],
    ['discard', '/runs/a/state.sqlite'],
    ['approve', '/runs/a/state.sqlite', choices, { maxWorkers: 8 }],
  ])
  assert.equal((await post({ key: 'c'.repeat(64), action: 'approve', choices })).status, 404)
  assert.equal((await post({ key: '../x', action: 'approve', choices })).status, 400)
  assert.equal((await post({ key, action: 'launch' })).status, 400)
  assert.equal(
    (await route.fetch(new Request('http://localhost' + route.path, { method: 'POST', headers: approvalHeaders, body: '{' })))
      .status,
    400,
  )
  coordinator.runs.clear()
  assert.equal((await post({ key, action: 'approve', choices })).status, 409)
  coordinator.runs.set('/runs/a/state.sqlite', {})
  coordinator.approve = async () => {
    throw Error('This run is not waiting for approval')
  }
  const refused = await post({ key, action: 'approve', choices })
  assert.equal(refused.status, 409)
  assert.match(await refused.text(), /not waiting for approval/)
})

test('approval answers 404 for an unknown run and 409 for a detached run before it checks the chosen models', async () => {
  resetProviderCache()
  let route
  const calls = []
  let llmReads = 0
  const key = 'b'.repeat(64)
  const catalog = { entries: () => [{ key, file: '/runs/a/state.sqlite' }] }
  const coordinator = {
    runs: new Map([['/runs/a/state.sqlite', {}]]),
    async approve(file, choices) {
      calls.push(['approve', choices])
      return { mode: 'active' }
    },
  }
  mountApproval(
    { connection: { fetch: { register: (r) => (route = r) } } },
    catalog,
    coordinator,
    () => {
      llmReads++
      return llm
    },
  )
  const post = (body) =>
    route.fetch(new Request('http://localhost' + route.path, { method: 'POST', headers: approvalHeaders, body: JSON.stringify(body) }))
  // A choice that would be refused with 400 must not hide that the run is gone.
  const badChoices = [{ id: 'A', agent: 'docs', provider: 'acme', model: 'missing-9' }]
  const unknown = await post({ key: 'c'.repeat(64), action: 'approve', choices: badChoices })
  assert.equal(unknown.status, 404)
  assert.equal(llmReads, 0, 'an unknown run never reads the model catalog')
  coordinator.runs.clear()
  const detached = await post({ key, action: 'approve', choices: badChoices })
  assert.equal(detached.status, 409)
  assert.match(await detached.text(), /captain conversation/)
  assert.equal(llmReads, 0, 'a detached run never reads the model catalog')
  // Once attached, the same bad choice is refused on its own merits.
  coordinator.runs.set('/runs/a/state.sqlite', {})
  const refused = await post({ key, action: 'approve', choices: badChoices })
  assert.equal(refused.status, 400)
  assert.match(await refused.text(), /missing-9/)
  assert.deepEqual(calls, [])
})

test('approval turns an unexpected failure while checking the models into a readable 503', async () => {
  resetProviderCache()
  const choices = [{ id: 'A', agent: 'docs', provider: 'acme', model: 'fast-1' }]
  for (const getLlm of [
    () => {
      throw new Error('host llm service is not ready')
    },
    () => ({ ...llm, listProviders: () => null.missing }),
  ]) {
    resetProviderCache()
    const { post, calls } = approvalRoute(getLlm)
    const response = await post({ action: 'approve', choices })
    assert.equal(response.status, 503)
    assert.match(response.headers.get('cache-control'), /no-store/)
    const text = await response.text()
    assert.match(text, /暂时无法校验所选模型/)
    assert.match(text, /请稍后重试/)
    assert.doesNotMatch(text, /\n\s+at /, 'no stack trace in the answer')
    assert.deepEqual(calls, [], 'the coordinator is not reached')
  }
})

test('approval forwards the plan revision and refuses a malformed one before the coordinator', async () => {
  resetProviderCache()
  let route
  const calls = []
  const key = 'b'.repeat(64)
  const catalog = { entries: () => [{ key, file: '/runs/a/state.sqlite' }] }
  const coordinator = {
    runs: new Map([['/runs/a/state.sqlite', {}]]),
    async approve(file, choices, options) {
      calls.push(['approve', options])
      return { mode: 'active' }
    },
  }
  mountApproval({ connection: { fetch: { register: (r) => (route = r) } } }, catalog, coordinator, () => llm)
  const post = (body) =>
    route.fetch(
      new Request('http://localhost' + route.path, {
        method: 'POST',
        headers: approvalHeaders,
        body: JSON.stringify({ key, ...body }),
      }),
    )
  const choices = [{ id: 'A', agent: 'docs', provider: 'acme', model: 'fast-1', reasoningEffort: '' }]
  const revision = 'r'.repeat(64)
  assert.equal((await post({ action: 'approve', choices, revision })).status, 200)
  assert.deepEqual(calls.at(-1), ['approve', { revision }])
  assert.equal((await post({ action: 'approve', choices, revision: 7 })).status, 400)
  assert.equal((await post({ action: 'approve', choices, revision: 'x'.repeat(513) })).status, 400)
  assert.equal(calls.length, 1, 'a malformed revision never reaches the coordinator')
  // A stale revision surfaces the coordinator's diagnostic as a coded 409 so
  // the board can tell "review the new plan again" from any other refusal.
  coordinator.approve = async () => {
    const error = new Error('The plan changed after you reviewed it')
    error.status = 409
    error.code = 'stale-revision'
    throw error
  }
  const stale = await post({ action: 'approve', choices, revision })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), {
    code: 'stale-revision',
    message: 'The plan changed after you reviewed it',
  })
})

test('model catalog route lists every provider, its models and efforts, and reports a failing provider', async () => {
  resetProviderCache()
  let route
  const llm = {
    listProviders: () => [
      { id: 'acme', name: 'Acme' },
      { id: 'down', name: 'Down' },
    ],
    async listModels(provider) {
      if (provider === 'down') throw Error('offline')
      return [
        { provider, id: 'fast-1', name: 'Fast 1' },
        { provider, id: 'deep-2', name: 'Deep 2' },
      ]
    },
    async resolveModelInfo(provider, model) {
      return model === 'deep-2'
        ? { provider, id: model, name: 'Deep 2', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }
        : { provider, id: model, name: 'Fast 1' }
    },
  }
  mountModels({ connection: { fetch: { register: (r) => (route = r) } } }, () => llm)
  assert.equal(route.path, '/api/agent-teams.models')
  assert.deepEqual(route.methods, ['GET'])
  const response = await route.fetch(new Request('http://localhost' + route.path))
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.deepEqual(await response.json(), {
    providers: [
      {
        id: 'acme',
        name: 'Acme',
        models: [
          { id: 'fast-1', name: 'Fast 1', efforts: [], defaultEffort: null },
          { id: 'deep-2', name: 'Deep 2', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
        ],
      },
    ],
    failures: ['down'],
  })
  mountModels({ connection: { fetch: { register: (r) => (route = r) } } }, () => undefined)
  assert.deepEqual(await (await route.fetch(new Request('http://localhost' + route.path))).json(), {
    providers: [],
    failures: [],
  })
})

test('cold history exposes each ticket agent preset and model route', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-agents-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const file = join(repo, 'state.sqlite')
  const db = new RunStore(file)
  const manifest = normalizeManifest(
    {
      spec_id: 'demo',
      tickets: [
        { id: 'A', title: 'A', verify: ['test'], agent: 'docs' },
        { id: 'B', title: 'B', verify: ['test'] },
      ],
    },
    { test: [['node', '--version']] },
    { docs: { instructions: 'Docs.', provider: 'acme', model: 'fast-1' } },
  )
  const meta = {
    runId: 'agents',
    parentId: 'captain',
    repo: { root: repo, commonDir: join(repo, '.git') },
    ref: 'refs/heads/integration/agents',
    baseSha: 'start',
    manifest,
    policyHash: 'test',
  }
  db.init(meta)
  const catalog = new RunCatalog(join(root, 'profile'))
  catalog.remember(file, meta, 1)
  try {
    const cold = { maxWorkers: 16, runs: new Map() }
    const rows = catalog.read(cold, null).selected.tickets
    assert.deepEqual(
      rows.map((r) => [r.id, r.agent, r.model]),
      [
        ['A', 'docs', 'acme/fast-1'],
        ['B', null, null],
      ],
    )
  } finally {
    db.close()
  }
})

test('cold history carries declared files, their overlaps and the undeclared-files note', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-files-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  mkdirSync(repo)
  const file = join(repo, 'state.sqlite')
  const db = new RunStore(file)
  const manifest = normalizeManifest(
    {
      spec_id: 'demo',
      tickets: [
        { id: 'A', title: 'A', verify: ['test'], files: ['src/a.js', 'src/main.js'] },
        { id: 'B', title: 'B', verify: ['test'], files: ['src/b.js', 'src/main.js'] },
        { id: 'C', title: 'C', verify: ['test'], depends_on: ['A'], files: ['src/main.js'] },
        { id: 'D', title: 'D', verify: ['test'] },
      ],
    },
    { test: [['node', '--version']] },
  )
  const meta = {
    runId: 'files',
    parentId: 'captain',
    repo: { root: repo, commonDir: join(repo, '.git') },
    ref: 'refs/heads/integration/files',
    baseSha: 'start',
    manifest,
    policyHash: 'test',
  }
  db.init(meta)
  db.recordUndeclared('A', { sourceSha: 'a'.repeat(40), files: ['README.md'] })
  // B's note is about an earlier commit than the one it carries now, so it no longer applies.
  db.recordUndeclared('B', { sourceSha: 'c'.repeat(40), files: ['old.js'] })
  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE tickets SET sourceSha=? WHERE id=?').run('a'.repeat(40), 'A')
  raw.prepare('UPDATE tickets SET sourceSha=? WHERE id=?').run('b'.repeat(40), 'B')
  raw.close()
  const catalog = new RunCatalog(join(root, 'profile'))
  catalog.remember(file, meta, 1)
  try {
    const selected = catalog.read({ maxWorkers: 16, runs: new Map() }, null).selected
    // C depends on A, so only A–B and B–C may run together on src/main.js.
    assert.deepEqual(selected.fileOverlaps, [
      { tickets: ['A', 'B'], files: ['src/main.js'] },
      { tickets: ['B', 'C'], files: ['src/main.js'] },
    ])
    const byId = Object.fromEntries(selected.tickets.map((r) => [r.id, r]))
    assert.deepEqual(byId.A.files, ['src/a.js', 'src/main.js'])
    assert.deepEqual(byId.D.files, [])
    assert.deepEqual(byId.A.undeclaredFiles, { sourceSha: 'a'.repeat(40), files: ['README.md'] })
    assert.equal(byId.B.undeclaredFiles, null)
  } finally {
    db.close()
  }
})

test('cold history reads cleanup results, and a ledger from before cleanup as not cleaned', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-cleanup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const catalog = new RunCatalog(join(root, 'profile'))
  const cold = { maxWorkers: 16, runs: new Map() }
  const fresh = addRun(root, 'fresh', catalog, 2)
  const old = addRun(root, 'old', catalog, 1)
  try {
    const a = fresh.db.claim('A', { childId: 'child', path: '/fixture/A', branch: 'ticket/same/A', baseSha: 'start' })
    fresh.db.move('A', a.lease, 'RUNNING', 'SUBMITTED', { sourceSha: 'source' })
    fresh.db.intent('A', a.lease, { oldTip: 'start', sourceSha: 'source', candidateSha: 'landed' })
    fresh.db.finish('A', a.lease, 'landed')
    fresh.db.recordCleanup('A', 'skipped', 'not merged')
    const [freshKey, oldKey] = catalog.read(cold, null).runs.map((r) => r.key)
    const rows = catalog.read(cold, freshKey).selected.tickets
    assert.deepEqual(rows.map((r) => [r.id, r.cleanup, r.cleanupReason]), [
      ['A', 'skipped', 'not merged'],
      ['B', null, null],
    ])
    old.db.close()
    const legacy = new DatabaseSync(old.file)
    legacy.exec('ALTER TABLE tickets DROP COLUMN cleanupReason; ALTER TABLE tickets DROP COLUMN cleanup')
    legacy.close()
    const legacyRows = catalog.read(cold, oldKey).selected.tickets
    assert.deepEqual(legacyRows.map((r) => [r.id, r.cleanup, r.cleanupReason]), [
      ['A', null, null],
      ['B', null, null],
    ])
  } finally {
    fresh.db.close()
  }
})

test('every snapshot mode carries the presets so the progress board can name members', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-presets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const catalog = new RunCatalog(join(root, 'profile'))
  const { db, file } = addRun(root, 'repo', catalog, 1)
  const agents = { docs: { name: '文档员', description: '文档', instructions: 'Docs.', provider: 'acme', model: 'fast-1' } }
  const docs = { id: 'docs', name: '文档员', description: '文档', provider: 'acme', model: 'fast-1', reasoningEffort: '', maxConcurrent: 0 }
  try {
    const cold = { maxWorkers: 16, runs: new Map(), agents }
    const active = catalog.read(cold, null).selected
    assert.equal(active.mode, 'active')
    assert.deepEqual(active.presets, [docs])
    const attached = {
      ...cold,
      runs: new Map([[file, {}]]),
      peek: () => ({ mode: 'paused', complete: false, counts: {}, tickets: [] }),
    }
    assert.deepEqual(catalog.read(attached, null).selected.presets, [docs])
    assert.deepEqual(catalog.read({ maxWorkers: 16, runs: new Map() }, null).selected.presets, [])
  } finally {
    db.close()
  }
})

test('a run the recovery scan cannot attach is listed as unreadable with its diagnostic', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-recovery-board-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const catalog = new RunCatalog(join(root, 'profile'))
  const { db, file } = addRun(root, 'repo', catalog, 1)
  const cold = { maxWorkers: 16, runs: new Map(), peek: () => assert.fail('Unexpected attach') }
  try {
    const before = catalog.read(cold, null, 'captain-repo')
    assert.equal(before.runs.length, 1)
    assert.equal(before.selected.available, true)
    // The host reports a failed attach: same run, still listed, now unreadable with the reason.
    catalog.reportFailure('captain-repo', 'same', 'Another DSH coordinator owns this run: /runs/same', file)
    const view = catalog.read(cold, null, 'captain-repo')
    assert.equal(view.runs.length, 1)
    assert.equal(view.selected.available, false)
    assert.equal(view.selected.mode, 'unavailable')
    assert.match(view.selected.diagnostic, /Another DSH coordinator owns this run/)
    assert.deepEqual(view.selected.tickets, [])
    // Another captain neither sees this run nor its failure.
    assert.deepEqual(catalog.read(cold, null, 'someone-else'), { runs: [], selected: null })

    // A failure for a run missing from the index still appears as a board row.
    catalog.reportFailure('captain-ghost', 'ghost-run', 'Cannot read the run ledger x: not a database', '/nonexistent/runs/ghost-run/state.sqlite')
    const ghost = catalog.read(cold, null, 'captain-ghost')
    assert.equal(ghost.runs.length, 1)
    assert.equal(ghost.selected.runId, 'ghost-run')
    assert.equal(ghost.selected.available, false)
    assert.match(ghost.selected.diagnostic, /not a database/)
  } finally {
    db.close()
  }
})

test(
  'the installed DSH dispatcher rejects a non-owner before serving any dashboard data',
  {
    skip: !process.env.DSH_TEST_BIN && 'Set DSH_TEST_BIN to test host access control',
  },
  async (t) => {
    const requireHost = createRequire(resolve(process.env.DSH_TEST_BIN))
    const { HostConnectionService } = await import(
      pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-client-connection')).href
    )
    // An isolated ledger fixture per run: the owner sees only this run, and the
    // temp root is removed even if an assertion fails.
    const root = mkdtempSync(join(tmpdir(), 'dsh-access-'))
    const catalog = new RunCatalog(join(root, 'profile'))
    const { db, file } = addRun(root, 'owned-repo', catalog, 1)
    t.after(() => {
      db.close()
      rmSync(root, { recursive: true, force: true })
    })
    const coordinator = {
      runs: new Map([[file, {}]]),
      maxWorkers: 16,
      agents: {},
      peek: () => ({
        available: true,
        mode: 'active',
        complete: true,
        counts: { INTEGRATED: 2 },
        rawMaxWorkers: 1,
        tickets: [
          { id: 'A', title: 'A title', status: 'INTEGRATED', dependsOn: [], verify: [], attempt: 1 },
          { id: 'B', title: 'B title', status: 'INTEGRATED', dependsOn: ['A'], verify: [], attempt: 1 },
        ],
      }),
    }
    const connection = Object.create(HostConnectionService.prototype)
    connection.fetchRoutes = new Map()
    connection.interceptors = new Map()
    const scope = { effect: (f) => f() }
    let reads = 0
    const readOwn = catalog.read.bind(catalog)
    catalog.read = (...args) => {
      reads++
      return readOwn(...args)
    }
    mountDashboard(
      { connection: { fetch: { register: (route) => connection.registerFetchRoute(scope, route) } } },
      catalog,
      coordinator,
      () => undefined,
    )
    const host = connection.createSharedFetchHandler('/api')
    const url = 'http://localhost/api/agent-teams.dashboard'
    // A non-owner never reaches the ledger, whether it names a parent or a key.
    assert.equal(
      (await host.fetch(new Request(url + '?parent=captain-owned-repo'), { principal: { kind: 'remote' } })).status,
      403,
    )
    assert.equal(
      (await host.fetch(new Request(url + '?key=' + 'a'.repeat(64)), { principal: { kind: 'remote' } })).status,
      403,
    )
    assert.equal(reads, 0)
    // The owner reads only its own isolated run.
    const owned = await host.fetch(new Request(url + '?parent=captain-owned-repo'), {
      principal: { kind: 'owner' },
    })
    assert.equal(owned.status, 200)
    const view = await owned.json()
    assert.equal(view.runs.length, 1)
    assert.equal(view.selected.runId, 'same')
    // An older/partial coordinator can expose the history but cannot
    // authorize a delivery it has no capability to confirm.
    assert.equal(view.selected.complete, false)
    assert.equal(view.selected.deliveryUnconfirmed, true)
    assert.equal(reads, 1)
  },
)

test('selected dashboard exposes only bounded structured evidence from its own ledger', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-verification-activity-'))
  const catalog = new RunCatalog()
  const first = addRun(root, 'repo-1', catalog, 1000)
  const second = addRun(root, 'repo-2', catalog, 2000)
  t.after(() => { first.db.close(); second.db.close(); rmSync(root, {recursive:true,force:true}) })
  const cold = {maxWorkers:16,runs:new Map()}
  for (let i = 0; i < 45; i++) first.db.recordCheck('A', {checkId:'earlier-' + i,ms:10,ok:true})
  first.db.recordFinal('final_verify_running', 'do not expose raw output', {})
  first.db.recordCheck('A', {checkId:'api',ms:20,ok:false})
  first.db.recordFinal('final_verify_failed', 'sensitive raw message', {repair:'B', tipSha:'a'.repeat(40), output:'do not expose'})
  const writer = new DatabaseSync(first.file)
  writer.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('submitted-record','submitted','B',1,'sensitive raw message',JSON.stringify({sourceSha:'b'.repeat(40),lease:'do not expose'}),Date.now())
  writer.close()
  first.db.recordCheck('A', {checkId:'api',ms:30,ok:true})
  first.db.recordCheck('B', {checkId:'abort',ms:2,ok:false,aborted:true})
  second.db.recordCheck('A', {checkId:'isolated',ms:10,ok:true})
  const view = catalog.read(cold, null, 'captain-repo-1')
  const feed = view.selected.verificationActivity
  assert.equal(feed.length, 40)
  assert.deepEqual(feed.slice(0, 5).map(e => e.kind), ['check_aborted','check_repassed','repair_submitted','final_failed','check_failed'])
  assert.deepEqual(feed.slice(0, 5).map(e => e.checkId ?? e.repairTicket ?? e.sha), ['abort','api','b'.repeat(40),'B','api'])
  assert.ok(!view.runs.some(r => 'verificationActivity' in r))
  assert.doesNotMatch(JSON.stringify(feed), /sensitive|lease|isolated|earlier-0/)
})

test('dashboard live snapshots, cold detail, and history rows report consistent effective maxWorkers across global cap changes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-worker-cap-board-'))
  const profile = join(root, 'profile')
  const catalog = new RunCatalog(profile)
  const opened = []
  t.after(() => {
    for (const db of opened) {
      try {
        db.close()
      } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  })

  const makeRun = (name, at, { maxWorkers, mode = 'active', approve } = {}) => {
    const repo = join(root, name)
    mkdirSync(repo, { recursive: true })
    const file = join(repo, 'state.sqlite')
    const db = new RunStore(file)
    opened.push(db)
    const manifest = normalizeManifest({
      spec_id: 'cap-' + name,
      ...(maxWorkers !== undefined ? { max_workers: maxWorkers } : {}),
      tickets: [{ id: 'A', title: 'A title' }],
    })
    const meta = {
      runId: 'run-' + name,
      parentId: 'captain-cap',
      repo: { root: repo, commonDir: join(repo, '.git') },
      ref: 'refs/heads/integration/' + name,
      baseSha: 'start',
      manifest,
      policyHash: 'test',
      mode,
    }
    db.init(meta)
    if (approve) db.approve(db.plan(), approve === true ? {} : approve)
    catalog.remember(file, meta, at)
    const entry = catalog.entries('captain-cap').find((row) => row.runId === meta.runId)
    return { db, file, meta, entry }
  }

  const omittedStaged = makeRun('omitted-staged', 1, { mode: 'staged' })
  const omittedApproved = makeRun('omitted-approved', 2, { mode: 'staged', approve: true })
  const explicit6 = makeRun('explicit-6', 3, { maxWorkers: 6 })
  const legacy16 = makeRun('legacy-16', 4, { maxWorkers: 16 })
  const override2 = makeRun('override-2', 5, { maxWorkers: 16, mode: 'staged', approve: { maxWorkers: 2 } })
  const unavailable = makeRun('unavailable', 6)
  unavailable.db.close()
  rmSync(unavailable.file, { force: true })

  // Direct readLedger checks: omitted follows globalLimit (or null when omitted), never 0 or NaN.
  const directOmitted = readLedger(omittedStaged.file, omittedStaged.entry, false, 24)
  assert.equal(directOmitted.rawMaxWorkers, null)
  assert.equal(directOmitted.maxWorkers, 24)
  const directNoGlobal = readLedger(omittedApproved.file, omittedApproved.entry, true, undefined)
  assert.equal(directNoGlobal.rawMaxWorkers, null)
  assert.equal(directNoGlobal.maxWorkers, null)
  const directOverride = readLedger(override2.file, override2.entry, false, 24)
  assert.equal(directOverride.rawMaxWorkers, 2)
  assert.equal(directOverride.maxWorkers, 2)
  assert.equal(readLedger(override2.file, override2.entry, false, 1).maxWorkers, 1)
  assert.equal(readLedger(legacy16.file, legacy16.entry, false, 24).maxWorkers, 16)

  const liveSpecs = [
    [omittedStaged, null],
    [omittedApproved, null],
    [explicit6, 6],
    [legacy16, 16],
    [override2, 2],
  ]

  for (const globalLimit of [16, 24, 6, 1]) {
    const expected = {
      [omittedStaged.entry.key]: globalLimit,
      [omittedApproved.entry.key]: globalLimit,
      [explicit6.entry.key]: Math.min(6, globalLimit),
      [legacy16.entry.key]: Math.min(16, globalLimit),
      [override2.entry.key]: Math.min(2, globalLimit),
      [unavailable.entry.key]: null,
    }

    const liveCoordinator = {
      maxWorkers: globalLimit,
      runs: new Map(
        liveSpecs.map(([run, raw]) => [
          run.file,
          {
            mode: run.db.meta().mode,
            complete: false,
            counts: { PENDING: 1 },
            maxWorkers: raw === null ? globalLimit : Math.min(raw, globalLimit),
            rawMaxWorkers: raw,
            tickets: [{ id: 'A', title: 'A title', status: 'PENDING', dependsOn: [], verify: [], attempt: 0 }],
          },
        ]),
      ),
      peek(file) {
        return this.runs.get(file)
      },
    }
    const coldCoordinator = { maxWorkers: globalLimit, runs: new Map(), peek: () => assert.fail('Unexpected attach') }

    // Attached live view: both list rows and selected detail match expected effective limits.
    const liveView = catalog.read(liveCoordinator, omittedApproved.entry.key, 'captain-cap')
    assert.equal(liveView.selected.maxWorkers, expected[omittedApproved.entry.key])
    for (const row of liveView.runs) assert.equal(row.maxWorkers, expected[row.key], `live list ${row.runId} @ ${globalLimit}`)

    // Cold detail and unselected history rows match live snapshots at every global setting.
    for (const [run] of liveSpecs) {
      const coldView = catalog.read(coldCoordinator, run.entry.key, 'captain-cap')
      assert.equal(coldView.selected.maxWorkers, expected[run.entry.key], `cold detail ${run.meta.runId} @ ${globalLimit}`)
      for (const row of coldView.runs) assert.equal(row.maxWorkers, expected[row.key], `cold list ${row.runId} @ ${globalLimit}`)
    }
  }
})

// A catalog host that counts reads. models(provider) decides what each provider
// answers; delays and hangs are up to the test.
function countingLlm(ids, models) {
  const calls = []
  const llm = {
    calls,
    listProviders: () => ids.map((id) => ({ id, name: id.toUpperCase() })),
    async listModels(provider) {
      calls.push(provider)
      return models(provider)
    },
    async resolveModelInfo() {
      return {}
    },
  }
  return llm
}
const listOf = (...ids) => ids.map((id) => ({ id, name: id }))
const catalogRoute = (getLlm) => {
  let route
  mountModels({ connection: { fetch: { register: (r) => (route = r) } } }, getLlm)
  return async () => (await route.fetch(new Request('http://localhost' + route.path))).json()
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

describe('model catalog cache', { concurrency: 1 }, () => {
  beforeEach(resetProviderCache)

  test('model catalog reads each provider once within the cache window and shares reads in flight', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const llm = countingLlm(['acme', 'beta'], async () => listOf('m1'))
  const read = catalogRoute(() => llm)
  // Three overlapping requests cost one read per provider.
  const burst = await Promise.all([read(), read(), read()])
  assert.deepEqual(llm.calls.sort(), ['acme', 'beta'])
  assert.deepEqual(burst[0], burst[2])
  // A later request inside the TTL is served from the cache.
  t.mock.timers.tick(catalogTtlMs - 1)
  await read()
  assert.equal(llm.calls.length, 2)
  // After the TTL the provider is read again.
  t.mock.timers.tick(2)
  await read()
  assert.equal(llm.calls.length, 4)
})

test('model catalog reads providers concurrently, not one after another', async () => {
  const delay = 120
  const llm = countingLlm(['a', 'b', 'c', 'd'], async () => {
    await sleep(delay)
    return listOf('m1')
  })
  const started = Date.now()
  const body = await catalogRoute(() => llm)()
  const took = Date.now() - started
  assert.deepEqual(body.providers.map((p) => p.id), ['a', 'b', 'c', 'd'])
  assert.ok(took < delay * 2.5, 'four 120ms providers took ' + took + 'ms; serial reads would take 480ms+')
})

test('model catalog reads a provider\'s model details concurrently and keeps the list order', async () => {
  let running = 0
  let peak = 0
  const llm = countingLlm(['acme'], async () => listOf('m1', 'm2', 'm3', 'm4', 'm5', 'm6'))
  llm.resolveModelInfo = async (provider, id) => {
    peak = Math.max(peak, ++running)
    await sleep(30)
    running--
    return id === 'm3' ? { reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } } : {}
  }
  const body = await catalogRoute(() => llm)()
  assert.deepEqual(body.providers[0].models.map((m) => m.id), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'])
  assert.equal(body.providers[0].models[2].defaultEffort, 'high')
  assert.ok(peak > 1, 'model details were read one at a time')
})

test('a provider that never answers times out without holding back the others', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const llm = countingLlm(['acme', 'hung', 'beta'], (provider) =>
    provider === 'hung' ? new Promise(() => {}) : listOf('m1'),
  )
  const pending = catalogRoute(() => llm)()
  // Let the live providers settle, then reach the hung provider's time limit.
  await new Promise((done) => setImmediate(done))
  t.mock.timers.tick(providerTimeoutMs)
  const body = await pending
  assert.deepEqual(body.providers.map((p) => p.id), ['acme', 'beta'])
  assert.deepEqual(body.failures, ['hung'])
})

test('a failed provider read is retried after a short delay, not kept for the full cache window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let up = false
  const llm = countingLlm(['acme', 'flaky'], (provider) => {
    if (provider === 'flaky' && !up) throw Error('offline')
    return listOf('m1')
  })
  const read = catalogRoute(() => llm)
  assert.deepEqual((await read()).failures, ['flaky'])
  up = true
  // Inside the failure window the failed answer is reused, and the good provider is not re-read.
  t.mock.timers.tick(failureTtlMs - 1)
  assert.deepEqual((await read()).failures, ['flaky'])
  assert.equal(llm.calls.filter((p) => p === 'acme').length, 1)
  t.mock.timers.tick(2)
  const body = await read()
  assert.deepEqual(body.failures, [])
  assert.deepEqual(body.providers.map((p) => p.id), ['acme', 'flaky'])
  assert.ok(failureTtlMs < catalogTtlMs)
})

test('approval validates against a catalog no older than the validation window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let models = listOf('fast-1', 'deep-2')
  const llm = countingLlm(['acme'], async () => models)
  const getLlm = () => llm
  const read = catalogRoute(getLlm)
  const { post } = approvalRoute(getLlm)
  const choice = (model) => ({ action: 'approve', choices: [{ id: 'A', provider: 'acme', model }] })
  assert.equal((await read()).providers[0].models.length, 2)
  // The settings page may keep showing a model for the whole TTL ...
  models = listOf('deep-2', 'new-3')
  t.mock.timers.tick(validateMaxAgeMs + 1)
  assert.equal((await read()).providers[0].models.length, 2)
  // ... but an approval re-reads, so the removed model is refused and the new one accepted.
  const removed = await post(choice('fast-1'))
  assert.equal(removed.status, 400)
  assert.match(await removed.text(), /Unknown model/)
  assert.equal((await post(choice('new-3'))).status, 200)
})

test('model catalog cache still hits when the host returns a new llm object each time', async () => {
  let calls = 0
  const service = {
    listProviders: () => [{ id: 'acme', name: 'Acme' }],
    async listModels() {
      calls++
      // Stay in flight long enough for the overlapping requests to both start.
      await sleep(40)
      return listOf('fast-1')
    },
    async resolveModelInfo() {
      return {}
    },
  }
  // The host (cordis getTraceable) returns a new Proxy on every ctx.get('llm').
  const getLlm = () => new Proxy(service, { get: (target, prop) => target[prop] })
  const read = catalogRoute(getLlm)
  const burst = await Promise.all([read(), read()])
  assert.equal(
    calls,
    1,
    'concurrent reads share the in-flight request even when each getLlm() is a new object',
  )
  assert.deepEqual(burst[0], burst[1])
  await read()
  assert.equal(calls, 1, 'within the 45s cache window the same provider is not read again')
})
})

test('selected live view separates replacements and exposes only the current verification evidence', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-current-result-'))
  const catalog = new RunCatalog()
  const { db, file } = addRun(root, 'live', catalog, 1000)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const tipSha = 'a'.repeat(40)
  const receipt = {
    ticketId: 'V', attempt: 2, candidateSha: tipSha, verdict: 'NOT_RUN',
    key: 'private-key', lease: 'private-lease', childId: 'internal-agent',
    results: [{ criterion: 'Desktop', status: 'NOT_RUN', evidence: 'missing; api_key=private-token' }],
  }
  const coordinator = {
    maxWorkers: 4, agents: { verifier: { maxConcurrent: 1 } }, runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active', complete: false, verifiedSha: tipSha, reviewGate: true,
      counts: { SUPERSEDED: 1, CANCELLED: 0, INTEGRATED: 1, PENDING: 1, NEEDS_ATTENTION: 1 },
      supersessions: { A: { replacementId: 'B', reason: 'absorbed', hidden: true } },
      tickets: [
        { id: 'A', status: 'CANCELLED' }, { id: 'B', status: 'INTEGRATED', landedSha: tipSha },
        { id: 'V', status: 'NEEDS_ATTENTION', finalVerifier: true, attempt: 2 },
        { id: 'W', status: 'PENDING', finalVerifier: true, dependsOn: ['A', 'B'] },
      ],
      finalVerification: { state: 'not_run', tipSha, ids: ['V', 'W'], key: 'private-key',
        receipts: [{ ...receipt, candidateSha: 'b'.repeat(40) }, receipt] },
    }),
  }
  const { runs, selected } = catalog.read(coordinator, null)
  assert.equal(selected.hostMaxWorkers, 4)
  assert.equal(selected.presets[0].maxConcurrent, 1)
  assert.equal(selected.reviewGate, true)
  assert.deepEqual(selected.supersessions, { A: { replacementId: 'B', reason: 'absorbed' } })
  assert.equal(selected.tickets.at(-1).blocker, null)
  assert.equal(selected.tickets.at(-1).finalVerifier, true)
  assert.equal(selected.finalVerification.receipts.length, 1)
  assert.equal(selected.finalVerification.receipts[0].results[0].evidence, 'missing; api_key=[redacted]')
  assert.doesNotMatch(JSON.stringify(selected.finalVerification), /private-|internal-agent/)
  assert.ok(!('finalVerification' in runs[0]))
})

test('detached board requires a settled command stage and current evidence even outside end mode', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-detached-verification-'))
  const catalog = new RunCatalog()
  const file = join(root, 'state.sqlite')
  const db = new RunStore(file)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  const manifest = normalizeManifest({ spec_id: 'demo', review_gate: true, tickets: [
    { id: 'A', title: 'Product' }, { id: 'V', title: 'Verifier', depends_on: ['A'] },
  ] })
  manifest.finalVerification = { mode: 'required' }
  manifest.tickets[1].finalVerifier = true
  const meta = { runId: 'run', parentId: 'owner', repo: { root, commonDir: join(root, '.git') },
    ref: 'refs/heads/integration/run', baseSha: 'f'.repeat(40), manifest, policyHash: 'test', mode: 'staged' }
  db.init(meta)
  catalog.remember(file, meta, 1000)
  const writer = new DatabaseSync(file)
  try {
    const insert = writer.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)')
    for (const [id, type, checks] of [
      ['one', 'final_verified', ['test']], ['two', 'final_verified', []], ['three', 'final_checks_unconfigured', []],
    ]) insert.run(id, type, null, null, 'test', JSON.stringify({ tipSha: meta.baseSha, checks }), Date.now())
  } finally { writer.close() }
  const { selected } = catalog.read({ maxWorkers: 4, runs: new Map() }, null)
  assert.equal(selected.attached, false)
  assert.equal(selected.complete, false)
  assert.equal(selected.reviewGate, true)
  assert.equal(selected.runReview.state, 'waiting_checks')
  assert.equal(selected.tickets[1].finalVerifier, true)
  assert.equal(selected.finalVerification.state, 'pending')
  assert.deepEqual(selected.finalVerification.ids, ['V'])
  assert.deepEqual(selected.verificationActivity.map(e => e.kind),
    ['final_unconfigured', 'final_unconfigured', 'final_passed'])

  // Restore a settled verifier in an 'each' run. The old, unkeyed command
  // events above cannot advance it to owner review.
  const view = () => catalog.read({ maxWorkers: 4, runs: new Map() }, null).selected
  const resumed = new DatabaseSync(file)
  try {
    resumed.exec("UPDATE run SET mode='active'")
    resumed.prepare("UPDATE tickets SET status='INTEGRATED',attempt=1,baseSha=?,landedSha=?").run(meta.baseSha, meta.baseSha)
    resumed.exec("UPDATE tickets SET childId='worker',lease='lease' WHERE id='V'")
    const key = candidateKey(resumed)
    const insert = resumed.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)')
    insert.run('result', 'final_verifier_receipt', 'V', 1, 'test', JSON.stringify({
      key, ticketId: 'V', attempt: 1, childId: 'worker', lease: 'lease', candidateSha: meta.baseSha,
      verdict: 'PASS', results: [{ criterion: 'Desktop', status: 'PASS', evidence: 'Window visible' }],
    }), Date.now())
    assert.equal(view().finalVerification.state, 'passed')
    assert.equal(view().runReview.state, 'waiting_checks')
    insert.run('settled', 'final_checks_unconfigured', null, null, 'test',
      JSON.stringify({ key, tipSha: meta.baseSha, checks: [] }), Date.now())
    assert.equal(view().runReview.state, 'pending')
    resumed.exec("UPDATE run SET diagnostic='Reconcile before proceeding'")
    assert.equal(view().runReview.state, 'waiting_checks')
  } finally { resumed.close() }
})

// 03-board: cold reads, history rows and live snapshots all carry the new
// failure states and the declared outcome; an undeclared report stays null.
test('dashboard passes rejected and blocked states with the declared outcome and reason in cold, history and live reads', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-outcome-'))
  const profile = join(root, 'profile')
  const catalog = new RunCatalog(profile)
  const { db, file } = addRun(root, 'outcome', catalog, 1000)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const job = db.claim('A', { childId: 'child-a', path: '/fixture/work', branch: 'ticket/A', baseSha: 'start' })
  assert.equal(db.recordOutcome('A', job.lease, {
    attempt: job.attempt, childId: 'child-a', status: 'REJECTED', message: 'Worker declared failed',
    detail: '## 总结\n| 项 | 结果 |\n| --- | --- |\n| 登录 | 失败 |\n\nDAG-Outcome: failed — 登录页 500',
  }), true)
  const cold = { maxWorkers: 16, runs: new Map(), peek() { throw Error('Unexpected attach') } }
  const view = new RunCatalog(profile).read(cold, null)
  assert.equal(view.runs[0].counts.REJECTED, 1)
  assert.equal(view.runs[0].complete, false)
  const [a, b] = view.selected.tickets
  assert.equal(a.status, 'REJECTED')
  assert.equal(a.workerOutcome, 'failed')
  assert.equal(a.workerReport.outcome, 'failed')
  assert.equal(a.workerReport.reason, '登录页 500')
  assert.equal(a.workerReport.sourceSha, null)
  assert.match(a.workerReport.text, /DAG-Outcome: failed/)
  assert.equal(b.status, 'PENDING')
  // The cached history summary keeps the new status count after a reopen.
  assert.equal(new RunCatalog(profile).read(cold, null).runs[0].counts.REJECTED, 1)

  // A live snapshot without workerOutcome falls back to its report's outcome.
  const live = {
    maxWorkers: 16,
    runs: new Map([[file, {}]]),
    peek: () => ({
      mode: 'active', complete: false, counts: { BLOCKED: 1, PENDING: 1 },
      tickets: db.tickets().map((row) => row.id === 'A'
        ? { ...row, status: 'BLOCKED', workerReport: { ...a.workerReport, outcome: 'blocked', reason: '缺少账号' } }
        : row),
    }),
  }
  const attached = catalog.read(live, null).selected
  assert.equal(attached.counts.BLOCKED, 1)
  assert.equal(attached.tickets[0].status, 'BLOCKED')
  assert.equal(attached.tickets[0].workerOutcome, 'blocked')
  assert.equal(attached.tickets[0].workerReport.reason, '缺少账号')
  assert.equal(attached.tickets[1].workerOutcome, null)
})

test('a needs-attention report without a declaration reads as an undeclared execution error', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dag-outcome-legacy-'))
  const profile = join(root, 'profile')
  const catalog = new RunCatalog(profile)
  const { db } = addRun(root, 'legacy', catalog, 1000)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const job = db.claim('A', { childId: 'child-a', path: '/fixture/work', branch: 'ticket/A', baseSha: 'start' })
  db.recordOutcome('A', job.lease, {
    attempt: job.attempt, childId: 'child-a', status: 'NEEDS_ATTENTION',
    message: 'Ticket must have a clean worktree and a new commit', detail: 'old free-form summary',
  })
  const data = new RunCatalog(profile).read({ maxWorkers: 16, runs: new Map() }, null).selected
  const [a] = data.tickets
  assert.equal(a.status, 'NEEDS_ATTENTION')
  assert.equal(a.workerOutcome, null)
  assert.equal(a.workerReport.outcome, null)
  assert.equal(a.workerReport.text, 'old free-form summary')
  assert.equal(a.message, 'Ticket must have a clean worktree and a new commit')
  assert.equal(data.counts.NEEDS_ATTENTION, 1)
})
