import { commitFixture, fixtureShell, fixtureCleanup, fixtureTarball } from './fixtures/platform.mjs'
import test from 'node:test'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { reply } from './fixtures/provider.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const binPath = process.env.DSH_TEST_BIN
const chrome = process.env.DSH_TEST_CHROME
const driver = process.env.DSH_TEST_PUPPETEER
const project = resolve(import.meta.dirname, '..')
const maxLabel = '每个会话最大并发 Worker 数量'
const timeoutLabel = '验收超时（毫秒）'
const saveLabel = '保存配置'
const exampleButton = '补入示例验收项'
// A cross-platform assertion the review shows as an exact argv: A.txt only
// exists in a candidate checkout once the integrated A ticket has landed.
const verifierId = 'final-verify'
const fixtureCriteria = {
  B: 'B.txt contains done',
  C: 'C.txt contains done',
  final: 'Verify the integrated result against the frozen goal and acceptance criteria through the relevant real entry points.',
}
const fixtureCheck = "process.exitCode = require('fs').existsSync('A.txt') ? 0 : 1"

async function openBundle(page) {
  // On first launch DSH can show its preview notice before the sidebar is interactive.
  await page.waitForSelector('button[aria-label="插件"]', { visible: true })
  const dialog = await page.waitForSelector('[role="dialog"]', { timeout: 2500 }).catch(() => null)
  if (dialog) {
    const intro = await page
      .waitForSelector('::-p-aria(继续[role="button"])', { visible: true, timeout: 2500 })
      .catch(() => null)
    if (intro) {
      await intro.click()
      await page.waitForFunction(() => !document.querySelector('[role="dialog"]'))
    }
  }
  await page.locator('button[aria-label="插件"]').click()
  await page.locator('button[aria-label="查看 dsh-agent-teams"]').click()
}

async function openPanel(page) {
  await openBundle(page)
  await page.locator('button[aria-label="配置 dsh-agent-teams"]').click()
  await page.waitForSelector('input[aria-label="' + maxLabel + '"]', { visible: true })
}

const button = (name) => '::-p-aria(' + name + '[role="button"])'
const field = (label, section = '') => section + ' [aria-label="' + label + '"]'

async function input(page, label, value, section = '') {
  const handle = await page.waitForSelector(field(label, section).trim(), { visible: true })
  await handle.click({ clickCount: 3 })
  await page.keyboard.press('Backspace')
  await handle.type(value)
}

// Only the model transport is simulated. The Web host runs real agents, Git and SQLite.
async function modelFixture(cleanup, integrationSha) {
  const calls = new Set()
  const toolErrors = []
  const gates = Object.fromEntries(['A', 'B', 'C', verifierId].map(id => [id, Promise.withResolvers()]))
  // A and B are the submitted plan; B waits for A and has no command of its own,
  // so it still runs A's integrated cumulative check. C is appended while staged.
  const manifest = {
    specId: 'web-test',
    maxWorkers: 2,
    tickets: [
      { id: 'A', title: 'Dashboard A', prompt: 'LOCAL-WORKER-A', dependsOn: [], verify: ['captain-check'], agent: 'implementer' },
      { id: 'B', title: 'Dashboard B', prompt: 'LOCAL-WORKER-B', acceptance: [fixtureCriteria.B], dependsOn: ['A'], verify: [], agent: 'implementer' },
    ],
    // A captain-written command that needs the user's review; the space-bearing
    // and empty arguments prove the panel keeps each argv boundary.
    checks: { 'captain-check': [['node', '-e', fixtureCheck, 'two words', '']] },
  }
  const appended = [
    { id: 'C', title: 'Dashboard C', prompt: 'LOCAL-WORKER-C', acceptance: [fixtureCriteria.C], dependsOn: ['A'], verify: ['captain-check'], agent: 'implementer' },
  ]
  const server = createServer(async (req, res) => {
    try {
      let input = ''
      for await (const chunk of req) input += chunk
      const data = JSON.parse(input)
      const text = JSON.stringify(data.messages)
      // Keep local tool diagnostics only. Never log the raw request or credentials.
      for (const message of data.messages ?? [])
        for (const part of Array.isArray(message.content) ? message.content : []) {
          if (part.type === 'tool_result' && part.is_error)
            toolErrors.push(JSON.stringify(part.content).slice(-650))
        }
      // A second captain turn appends to the still-staged plan. This changes the
      // plan revision the review shows and must invalidate the earlier approval.
      if (
        text.includes('APPEND-WEB-CAPTAIN') &&
        !calls.has('append') &&
        data.tools?.some((t) => t.name === 'dag_add')
      ) {
        calls.add('append')
        return reply(res, 'dag_add', { runId: 'web-board', tickets: appended })
      }
      if (
        text.includes('ROOT-WEB-CAPTAIN') &&
        !calls.has('captain') &&
        data.tools?.some((t) => t.name === 'dag_run')
      ) {
        calls.add('captain')
        return reply(res, 'dag_run', { runId: 'web-board', manifest })
      }
      if (!text.includes('ROOT-WEB-CAPTAIN') && text.includes('Ticket: ' + verifierId + ' —')) {
        const shell = fixtureShell(data.tools)
        assert.ok(shell, 'The verifier should use the real DSH tool surface')
        const candidateSha = integrationSha()
        assert.ok(text.includes(candidateSha), 'The verification prompt names the integrated SHA')
        const id = 'call-read-final-candidate'
        const result = data.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
          .find(part => part.type === 'tool_result' && part.tool_use_id === id)
        if (!result) {
          assert.ok(!calls.has(verifierId), 'The final candidate should dispatch once')
          calls.add(verifierId)
          await gates[verifierId].promise
          const command = shell === 'pwsh'
            ? "'B=' + (Get-Content -Raw B.txt -ErrorAction Stop); 'C=' + (Get-Content -Raw C.txt -ErrorAction Stop)"
            : "printf 'B=' && cat B.txt && printf '\nC=' && cat C.txt"
          return reply(res, shell, { command, description: 'Read both integrated artifacts' }, { id })
        }
        const output = JSON.stringify(result.content)
        assert.ok(!result.is_error && output.includes('B=done') && output.includes('C=done'),
          'A real host tool must observe both expected artifacts in its verifier checkout')
        const results = [
          { criterion: fixtureCriteria.final, status: 'PASS', evidence: 'Read both integrated files: B=done and C=done.' },
          { criterion: fixtureCriteria.B, status: 'PASS', evidence: 'The read of B.txt returned done.' },
          { criterion: fixtureCriteria.C, status: 'PASS', evidence: 'The read of C.txt returned done.' },
        ]
        return reply(res, undefined, undefined, { text: JSON.stringify({ candidateSha, verdict: 'PASS', results }) })
      }
      const id = text.match(/LOCAL-WORKER-([ABC])/)?.[1]
      if (
        !text.includes('ROOT-WEB-CAPTAIN') &&
        id &&
        !calls.has(id) &&
        fixtureShell(data.tools)
      ) {
        calls.add(id)
        await gates[id].promise
        return commitFixture(res, data.tools, { runId: 'web-board', id, content: 'done',
          requires: id === 'A' ? [] : ['A'],
          description: 'Commit the local dashboard test fixture' })
      }
      reply(res)
    } catch (error) {
      toolErrors.push(String(error))
      res.writeHead(500)
      res.end(String(error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup(() => {
    for (const gate of Object.values(gates)) gate.resolve()
    server.closeAllConnections()
    server.close()
  })
  return { gates, calls, toolErrors, url: 'http://127.0.0.1:' + server.address().port }
}

// Use DSH's authenticated Web Gateway to start a real top-level session without automating chat layout.
async function remote(page, method, request) {
  const result = await page.evaluate(
    async ({ method, request }) => {
      const res = await fetch('api/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: crypto.randomUUID(),
          method,
          payload: { args: { request } },
        }),
      })
      if (!res.ok) throw Error(method + ': HTTP ' + res.status)
      return (await res.json()).result
    },
    { method, request },
  )
  assert.ok(result.ok, method + ': ' + JSON.stringify(result.error))
  return result.value
}

test(
  'real DSH Web: approve exact commands, append, integrate, verify the delivered candidate and reload',
  {
    skip: !(binPath && chrome && driver) && 'Set DSH_TEST_BIN, DSH_TEST_CHROME and DSH_TEST_PUPPETEER',
    timeout: 300000,
  },
  async (t) => {
    const puppeteer = (await import(pathToFileURL(resolve(driver)).href)).default
    const root = mkdtempSync(join(tmpdir(), 'dsh-panel-web-'))
    const cleanup = fixtureCleanup(t, root)
    const repo = join(root, 'repo')
    mkdirSync(repo)
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Dashboard Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    const fixture = await modelFixture(cleanup, () => git('rev-parse', 'integration/web-board'))
    const env = {
      ...process.env,
      DSH_HOME: root,
      DSH_TELEMETRY_MODE: 'DISABLED',
      DEEPSEEK_API_KEY: 'local-fixture-only',
      DEEPSEEK_BASE_URL: fixture.url,
      DSH_PERMISSION_MODE: 'danger-full-access',
      NO_PROXY: '127.0.0.1',
    }
    const hostBin = resolve(binPath)
    const tarball = fixtureTarball(project, root)
    execFileSync(process.execPath, [hostBin, 'plugin', '--profile', 'web', 'add', resolve(tarball)], {
      cwd: root,
      env,
      stdio: 'pipe',
    })
    const host = spawn(process.execPath, [hostBin, '--profile', 'web', '--no-open', '--port', '0'], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = once(host, 'exit')
    cleanup(async () => {
      if (host.exitCode === null && host.signalCode === null) host.kill()
      await exited
    })
    let buf = ''
    host.stdout.on('data', (chunk) => {
      buf += chunk.toString()
    })
    host.stderr.on('data', (chunk) => {
      buf += chunk.toString()
    })
    let url
    for (let tick = 0; tick < 300 && host.exitCode === null; tick++) {
      url = buf.match(/^dsh web: (https?:\/\/[^\s]+)/m)?.[1]
      if (url) break
      await delay(100)
    }
    assert.ok(url, 'DSH web startup: ' + buf.replace(/token=[^\s]+/g, 'token=[redacted]').slice(-1000))
    const browser = await puppeteer.launch({
      executablePath: chrome,
      headless: true,
      args: [
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--lang=zh-CN',
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      ],
    })
    cleanup(() => browser.close())
    const page = await browser.newPage()
    await page.setViewport({ width: 1200, height: 850 })
    page.setDefaultTimeout(12000)
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'language', { get: () => 'zh-CN' })
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh'] })
    })
    await page.goto(url)
    await openPanel(page)
    assert.equal(await page.$eval(field(maxLabel).trim(), (el) => el.value), '16')
    assert.equal(await page.$eval(field(timeoutLabel).trim(), (el) => el.value), '120000')

    const yml = createRequire(hostBin)('js-yaml')
    const cfgPath = join(root, 'profiles', 'web', 'cordis.patch.yml')
    const before = readFileSync(cfgPath, 'utf8')
    await input(page, maxLabel, '33')
    await page.locator(button(saveLabel)).click()
    await page.waitForFunction(() =>
      document.querySelector('.dtd-panel [role="alert"]')?.textContent.includes('32'),
    )
    assert.equal(readFileSync(cfgPath, 'utf8'), before)
    await page.locator(button('丢弃修改')).click()
    assert.equal(await page.$eval(field(maxLabel).trim(), (el) => el.value), '16')

    await input(page, maxLabel, '6')
    await input(page, timeoutLabel, '24680')
    await page.locator(button('添加验收项')).click()
    await input(page, '验收项 ID', 'custom')
    await input(page, '命令 1 的程序', 'node')
    await page.locator(button('添加参数')).click()
    await input(page, '命令 1 的参数 1', '-e')
    await page.locator(button('添加参数')).click()
    await input(page, '命令 1 的参数 2', fixtureCheck)
    await page.locator(button(exampleButton)).click()
    assert.equal(await page.$$eval('[aria-label="验收项 ID"]', (items) => items.length), 4)
    assert.equal(readFileSync(cfgPath, 'utf8'), before, 'editing must not change the profile')
    await page.locator(button(saveLabel)).click()
    await page.waitForFunction(() =>
      document.querySelector('.dtd-panel [role="status"]')?.textContent.includes('已保存'),
    )

    const rows = yml.load(readFileSync(cfgPath, 'utf8'))
    const effective = rows.find((row) => row.id === 'dsh-agent-teams').config
    const demo = yml.load(readFileSync(join(project, 'examples', 'profile.patch.yml'), 'utf8'))[0].config
      .checks
    assert.deepEqual(effective, {
      maxWorkers: 6,
      checkTimeoutMs: 24680,
      checks: { custom: [['node', '-e', fixtureCheck]], ...demo },
    })
    // A fresh browser tab acquires the readback through settings, without React's in-memory draft.
    const second = await browser.newPage()
    await second.setViewport({ width: 1240, height: 900 })
    await second.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'language', { get: () => 'zh-CN' })
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh'] })
    })
    await second.goto(new URL('/', url).href)
    await openPanel(second)
    assert.equal(await second.$eval(field(maxLabel).trim(), (el) => el.value), '6')
    assert.equal(await second.$eval(field(timeoutLabel).trim(), (el) => el.value), '24680')
    assert.deepEqual(
      await second.$$eval('[aria-label="验收项 ID"]', (items) => items.map((el) => el.value).sort()),
      ['custom', 'greeting', 'normalize', 'welcome'],
    )
    if (process.env.DSH_TEST_UI_SCREENSHOT)
      await second.screenshot({ path: resolve(process.env.DSH_TEST_UI_SCREENSHOT) })
    // ---- Real captain conversation -> side review -> approve -> integrate ----
    // The board lives only in the conversation right sidebar now: this replaces
    // the retired plugin-detail board entry the old test waited on.
    const third = await browser.newPage()
    await third.setViewport({ width: 1240, height: 900 })
    await third.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'language', { get: () => 'zh-CN' })
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh'] })
    })
    await third.goto(url)
    const { workspace } = await remote(third, 'workspace/create', { path: repo })
    const { sessionId } = await remote(third, 'session/create', { workspaceId: workspace.workspaceId })
    await remote(third, 'session/selectModel', {
      sessionId,
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'off',
    })
    // Open this captain conversation on load, exactly as reopening the tab does.
    await third.evaluateOnNewDocument(
      ({ workspaceId, sessionId }) => {
        localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
        localStorage.setItem(
          'dsh.workspace.view.v5',
          JSON.stringify({
            groupBy: 'workspace',
            orderBy: 'updated',
            groupExpansion: { [workspaceId]: true },
            sessionOrderByAccount: { [workspaceId]: [sessionId], __flat_session_order__: [sessionId] },
          }),
        )
      },
      { workspaceId: workspace.workspaceId, sessionId },
    )
    await third.reload()
    await third.waitForSelector('[data-composer-input]', { visible: true, timeout: 30000 })

    const dashboard = (parent) =>
      third.evaluate(async (parent) => {
        const res = await fetch(
          'api/agent-teams.dashboard' + (parent ? '?parent=' + encodeURIComponent(parent) : ''),
          { cache: 'no-store' },
        )
        return { status: res.status, body: await res.json().catch(() => null) }
      }, parent)
    const planReaching = async (predicate) => {
      let last
      for (let i = 0; i < 200; i++) {
        last = await dashboard(sessionId)
        if (last.status === 200 && last.body?.selected && predicate(last.body.selected)) return last.body
        await delay(150)
      }
      throw Error('dashboard never reached the expected plan: ' + JSON.stringify(last))
    }

    await remote(third, 'session/prompt', {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: 'ROOT-WEB-CAPTAIN. Submit the plan, then stop for my review.' }],
    })
    const timeline = third.locator('::-p-text(Fixture turn complete.)').setTimeout(10000)
    await timeline.click()
    // The durable dag_run card and the conversation-header entry appear once staged.
    await third.waitForSelector('[data-dag-run-card="web-board"]', { visible: true })
    await third.locator('[data-dag-run-card="web-board"] button[title*="web-board"]').setTimeout(10000).click()
    await third.waitForFunction(() => Array.from(document.querySelectorAll('[role="tab"]'))
      .some(el => el.textContent.trim() === '工单 · web-board'))
    await third.waitForSelector('[aria-label="执行前计划审查"]', { visible: true })

    const first = await planReaching(
      (run) => run.mode === 'staged' && run.tickets.some((t) => t.id === 'A'),
    )
    const revision1 = first.selected.revision
    const runKey = first.selected.key
    const firstTickets = new Map(first.selected.tickets.map((t) => [t.id, t]))
    assert.ok(/^[0-9a-f]{64}$/.test(revision1), 'the review carries an opaque plan revision')
    assert.deepEqual(firstTickets.get('B').dependsOn, ['A'], 'B waits for A')
    assert.deepEqual(firstTickets.get('B').verify, [], 'B has no command of its own')
    assert.equal(firstTickets.get(verifierId)?.finalVerifier, true, 'dag_run supplies the independent verifier')
    assert.deepEqual(firstTickets.get(verifierId).dependsOn, ['B'])
    assert.deepEqual(firstTickets.get(verifierId).verify, [], 'adding a verifier does not invent an automatic command')
    await third.waitForSelector('[data-dag-task="' + verifierId + '"]', { visible: true })
    await third.waitForSelector('[data-dag-task="A"]', { visible: true })
    await third.waitForSelector('[data-dag-task="B"]', { visible: true })
    // The plan sets maxWorkers, yet the review keeps no run concurrency of its own.
    assert.equal(first.selected.maxWorkers, 2)
    assert.deepEqual(
      await third.$eval('[aria-label="执行前计划审查"]', (el) => ({
        field: !!el.querySelector('[aria-label="同时运行工单数"], [aria-label="并行"], input[type="number"]'),
        copy: /最多同时|同时运行工单数|成员是角色模板/.test(el.textContent),
      })),
      { field: false, copy: false },
      'the review has no concurrency field, card or summary',
    )
    if (process.env.DSH_TEST_REVIEW_SCREENSHOT)
      await (await third.$('[aria-label="执行前计划审查"]')).screenshot({ path: resolve(process.env.DSH_TEST_REVIEW_SCREENSHOT) })

    // The panel shows every manual command as an exact argv, including the
    // space-bearing and the empty argument.
    const expectedArgv = ['node', '-e', fixtureCheck, 'two words', '']
      .map((arg) => (/^[\p{L}\p{N}_@%+=:,./-]+$/u.test(arg) ? arg : JSON.stringify(arg)))
      .join(' ')
    assert.deepEqual(
      await third.$$eval('[data-dag-check="captain-check"] .dtd-check-cmd', (items) =>
        items.map((el) => el.textContent),
      ),
      [expectedArgv],
      'the review shows the full command and exact parameters',
    )
    assert.match(
      await third.$eval('[data-dag-check="captain-check"]', (el) => el.textContent),
      /队长编写，需你确认/,
    )
    assert.equal(
      await third.$eval('[data-dag-check="captain-check"] [data-dag-check-users]', (el) => el.textContent),
      '工单：A',
    )

    // A captain append while the plan is still staged changes the revision: the
    // approval bound to the earlier plan must be refused, and the refreshed
    // review must be confirmed again.
    await remote(third, 'session/prompt', {
      sessionId,
      requestId: randomUUID(),
      mode: 'queue',
      content: [{ type: 'text', text: 'APPEND-WEB-CAPTAIN. Add ticket C to the plan under review.' }],
    })
    const secondPlan = await planReaching(
      (run) =>
        run.mode === 'staged' &&
        run.tickets.some((t) => t.id === 'C') &&
        run.revision !== revision1,
    )
    assert.notEqual(secondPlan.selected.revision, revision1, 'appending changes the plan revision')
    const stale = await third.evaluate(
      async ({ key, revision, choices }) => {
        const res = await fetch('api/agent-teams.approve', {
          method: 'POST',
          // The host refuses an approval without the plugin header.
          headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
          body: JSON.stringify({ key, action: 'approve', revision, choices }),
        })
        return { status: res.status, body: (await res.text()).trim() }
      },
      { key: runKey, revision: revision1, choices: secondPlan.selected.tickets.map((t) => ({ id: t.id })) },
    )
    assert.equal(stale.status, 409, 'a stale revision is refused before dispatch')
    assert.match(stale.body, /plan changed|Refresh the plan/i)
    // The review refreshed to the current plan; C is visible and A is still staged.
    await third.waitForSelector('[data-dag-task="C"]', { visible: true })
    assert.equal(secondPlan.selected.tickets.length, 4)
    const final = secondPlan.selected.tickets.find(t => t.id === verifierId)
    assert.ok(final?.finalVerifier && final.dependsOn.includes('B') && final.dependsOn.includes('C'),
      'submitting C before approval makes the verifier wait for C too')
    await third.waitForFunction(() => document.querySelector('[data-dag-plan-summary]')?.textContent
      .includes('实现 3 票 → 最终验收 1 人'))
    assert.deepEqual([...fixture.calls], ['captain', 'append'], 'no work before explicit plan approval')

    // Confirm the refreshed plan from the real review button and watch dispatch.
    const approveButton = '[data-dag-actions] button.dtd-primary'
    assert.equal(await third.$eval(approveButton, element => element.disabled), true)
    await third.locator('[data-dag-plan-changed] button').click()
    await third.waitForSelector(approveButton + ':not(:disabled)', { visible: true })
    await third.locator(approveButton).click()
    await third.waitForFunction(() => !document.querySelector('[aria-label="执行前计划审查"]'), {
      timeout: 20000,
    })
    async function waitForProgress(id, text, integrated) {
      try {
        await third.waitForFunction(
          (id, text, value) =>
            document.querySelector('[data-dag-ticket="' + id + '"]')?.innerText.includes(text) &&
            document.querySelector('progress.dtd-sr')?.value === value,
          { timeout: 30000 },
          id,
          text,
          integrated,
        )
      } catch (error) {
        throw Error(
          'Waiting for ' +
            id +
            '/' +
            text +
            '. Model calls: ' +
            [...fixture.calls] +
            '. Tool errors: ' +
            JSON.stringify(fixture.toolErrors.slice(-3)) +
            '. Page: ' +
            (await third.evaluate(() => document.body.innerText)).slice(-800) +
            '. Host: ' +
            buf.replace(/token=[^\s]+/g, 'token=[redacted]').slice(-700),
          { cause: error },
        )
      }
    }
    const openTickets = async () => {
      const fold = await third.waitForFunction(() => Array.from(document.querySelectorAll('.dtd-fold > button'))
        .find(el => el.textContent.includes('4 张工单')))
      const target = fold.asElement()
      if (await target.evaluate(el => el.getAttribute('aria-expanded') === 'false')) await target.click()
      await third.waitForSelector('[data-dag-ticket="C"]', { visible: true })
    }
    await openTickets()
    await waitForProgress('A', '执行中', 0)
    assert.ok((await third.$eval('[data-dag-ticket="B"]', (e) => e.innerText)).includes('等待依赖'))
    assert.ok((await third.$eval('[data-dag-ticket="C"]', (e) => e.innerText)).includes('等待依赖'))
    if (process.env.DSH_TEST_BOARD_SCREENSHOT)
      await third.screenshot({ path: resolve(process.env.DSH_TEST_BOARD_SCREENSHOT) })
    fixture.gates.A.resolve()
    await waitForProgress('B', '执行中', 1)
    await waitForProgress('C', '执行中', 1)
    fixture.gates.B.resolve()
    fixture.gates.C.resolve()
    const verifying = await planReaching(run => run.counts.INTEGRATED === 3 && run.finalVerification?.state === 'running')
    const candidateSha = git('rev-parse', 'integration/web-board')
    assert.equal(verifying.selected.verifiedSha, candidateSha)
    assert.equal(verifying.selected.finalVerification.tipSha, candidateSha)
    assert.equal(verifying.selected.complete, false, 'product integration alone is not completion')
    await waitForProgress(verifierId, '执行中', 3)
    assert.equal(await third.$('[data-dag-branch]'), null, 'merge action stays hidden before verification')
    fixture.gates[verifierId].resolve()

    const matchingReceipt = (run) => run.complete && run.finalVerification?.state === 'passed' &&
      run.verifiedSha === candidateSha && run.finalVerification.tipSha === candidateSha
    const assertReceipt = (run) => {
      assert.equal(run.mode, 'active')
      assert.equal(run.counts.INTEGRATED, 4)
      assert.equal(run.total, run.tickets.length)
      assert.equal(run.finalVerification.receipts.length, 1)
      const [receipt] = run.finalVerification.receipts
      assert.equal(receipt.ticketId, verifierId)
      assert.equal(receipt.candidateSha, candidateSha)
      assert.equal(receipt.verdict, 'PASS')
      assert.equal(receipt.attempt, 1)
      assert.deepEqual(receipt.results.map(r => r.criterion).sort(), Object.values(fixtureCriteria).sort())
      assert.ok(receipt.results.every(r => r.status === 'PASS' && r.evidence.includes('done')))
    }
    assertReceipt((await planReaching(matchingReceipt)).selected)
    await waitForProgress(verifierId, '验收完成', 4)
    const progress = await third.$eval('progress[aria-label="已处理工单"]', el => ({max: el.max, value: el.value}))
    assert.deepEqual(progress, { max: 4, value: 4 })
    assert.equal(git('show', candidateSha + ':B.txt'), 'done')
    assert.equal(git('show', candidateSha + ':C.txt'), 'done')
    assert.deepEqual(git('ls-tree', '--name-only', candidateSha).split(/\r?\n/), ['A.txt', 'B.txt', 'C.txt'],
      'verification does not commit an extra product artifact')
    assert.equal(git('rev-parse', 'integration/web-board'), candidateSha, 'verification leaves the delivered commit intact')

    // The sidebar is live; the durable conversation card reads once per mount.
    // Reloading must refresh that card and reopen the same completed run.
    await third.reload()
    await third.waitForSelector('[data-composer-input]', { visible: true, timeout: 30000 })
    if (!(await third.$('[data-dag-run-card="web-board"]')))
      await third.locator('::-p-text(Fixture turn complete.)').setTimeout(10000).click()
    await third.waitForFunction(() =>
      document.querySelector('[data-dag-run-card="web-board"] [data-dag-run-state]')?.getAttribute('data-dag-run-state') === '已完成')
    const card = await third.$eval('[data-dag-run-card="web-board"]', el => el.innerText)
    assert.match(card, /已完成/)
    assert.match(card, /4 张工单/)
    assert.match(card, /实现者 · 3 张/)
    await third.locator('[data-dag-run-card="web-board"] button[title*="web-board"]').click()
    await third.waitForFunction(() => Array.from(document.querySelectorAll('[role="tab"]'))
      .some(el => el.textContent.trim() === '工单 · web-board'))
    await openTickets()
    await waitForProgress('B', '已集成', 4)
    await waitForProgress(verifierId, '验收完成', 4)
    assertReceipt((await planReaching(matchingReceipt)).selected)
    assert.equal(await third.$eval('[data-dag-branch] code', el => el.textContent),
      'git merge --ff-only ' + candidateSha)
    await third.locator('[data-dag-node="' + verifierId + '"]').click()
    const receiptSelector = '[data-dag-receipt="' + verifierId + '"]'
    await third.waitForSelector(receiptSelector, { visible: true })
    assert.equal(await third.$eval(receiptSelector + ' code', el => el.title), candidateSha)
    await third.locator(receiptSelector + ' summary').click()
    assert.match(await third.$eval(receiptSelector, el => el.innerText), /PASS · B\.txt contains done/)
    assert.match(await third.$eval(receiptSelector, el => el.innerText), /PASS · C\.txt contains done/)
    assert.equal(await third.$('[data-dag-verification-block]'), null)
    t.diagnostic('The reopened 工单 · web-board tab shows its durable receipt and SHA-specific merge command.')
    t.diagnostic(
      'Review showed the exact captain argv and the empty/space arguments; the appended plan refused the stale revision with 409 and needed a fresh confirm.',
    )
    t.diagnostic(
      'A integrated before B and C; their combined candidate waited at 3/4 until the real verifier read both artifacts and returned PASS.',
    )
    t.diagnostic(
      'Chromium round-trip verified for DSH ' +
        JSON.parse(readFileSync(join(dirname(hostBin), '..', 'package.json'))).version,
    )
  },
)
