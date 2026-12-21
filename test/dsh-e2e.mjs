import { commitFixture, fixtureCleanup, fixtureShell, fixtureTarball } from './fixtures/platform.mjs'
import test from 'node:test'
import { reply } from './fixtures/provider.mjs'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'

function fixtureToolErrors(messages) {
  return (messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content : [])
    .filter(part => part.type === 'tool_result' && part.is_error)
    .map(part => JSON.stringify(part.content).slice(0, 1000))
}
const binPath = process.env.DSH_TEST_BIN
const project = resolve(import.meta.dirname, '..')
const supportedHostRange = JSON.parse(readFileSync(join(project, 'package.json'))).engines.dsh
// engines.dsh is a SemVer range, not a list of tested exact versions. Each run
// validates compatibility and records only the installed host actually exercised.
let hostVersion = '',
  preflightError = ''
if (binPath) {
  try {
    const bin = realpathSync(binPath)
    const packageDir = join(dirname(bin), '..')
    const host = JSON.parse(readFileSync(join(packageDir, 'package.json')))
    assert.equal(host.name, '@deepseek-ai/dsh', 'DSH_TEST_BIN must belong to the installed @deepseek-ai/dsh package')
    assert.equal(bin, realpathSync(resolve(packageDir, host.bin.dsh)), 'DSH_TEST_BIN must be the package CLI entry')
    const semver = createRequire(bin)('semver')
    assert.ok(semver.valid(host.version), 'Installed DSH declares an invalid version')
    assert.ok(typeof supportedHostRange === 'string' && supportedHostRange.trim() && semver.validRange(supportedHostRange),
      'package.engines.dsh must declare a valid SemVer range')
    hostVersion = host.version
    // Match the host's dsh-app-boot plugin compatibility check, including RCs.
    assert.ok(semver.satisfies(hostVersion, supportedHostRange, { includePrerelease: true }),
      'DSH ' + hostVersion + ' does not satisfy package.engines.dsh ' + supportedHostRange)
    assert.equal(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8', timeout: 10000 }).trim(), hostVersion,
      'DSH CLI version must agree with the installed package')
  } catch (error) {
    preflightError = 'DSH_TEST_BIN preflight failed: ' + error.message
  }
}
const notRun = preflightError
  ? 'NOT RUN: ' + preflightError
  : 'NOT RUN: set DSH_TEST_BIN to the locally installed @deepseek-ai/dsh/lib/bin.js'
const smokeId = 'dsh-fixture'
const rollingTest = process.env.DSH_TEST_ROLLING === '1'

test('SDK smoke preflight validates installed DSH against package.engines.dsh', (t) => {
  t.diagnostic('Declared DSH compatibility range: ' + supportedHostRange)
  t.diagnostic(!binPath || preflightError ? notRun
    : 'RUN with DSH ' + hostVersion + ' at ' + realpathSync(binPath) + '; other host versions are not tested by this process.')
  assert.equal(preflightError, '')
})

// The shipped headless profile, read when a real host is present (js-yaml comes with DSH).
function exampleConfig(bin) {
  const yml = createRequire(bin)('js-yaml')
  return yml
    .load(readFileSync(join(project, 'examples', 'profile.patch.yml'), 'utf8'))
    .find((row) => row.id === 'dsh-agent-teams').config
}
function sawStaged(text) {
  return /mode\\*"\s*:\s*\\*"staged/.test(text)
}
function runManifest(workers) {
  const ids =
    workers === 1
      ? ['A']
      : Array.from({ length: workers + 2 }, (_, i) => 'T' + String(i + 1).padStart(2, '0'))
  const tickets = ids.map((id, i) => ({
    id,
    title: 'Local fixture ' + id,
    prompt: 'CHILD-FIXTURE-' + id,
    dependsOn: workers > 1 && i === ids.length - 1 ? [ids[0], ids[1]] : [],
    verify: ['fixture-file'],
  }))
  return { specId: smokeId, baseRef: 'main', maxWorkers: workers, tickets,
    final_verification: { mode: 'skip', reason: 'Measure caller-selected worker count; receipt tested separately' } }
}

function readFixtureLedger(repo, runId, read) {
  const file = join(repo, '.git', 'dsh-agent-teams', 'runs', runId, 'state.sqlite')
  assert.ok(existsSync(file), 'Expected the real host to persist its run ledger: ' + file)
  const db = new DatabaseSync(file, { readOnly: true })
  try { return read(db) } finally { db.close() }
}

// These facts must come from the real adapter and exact accepted attempt, not
// from parsing a status string or trusting the worker's own completion report.
function assertAttemptEvidence(repo, runId, ids) {
  readFixtureLedger(repo, runId, (db) => {
    for (const id of ids) {
      const row = db.prepare('SELECT * FROM tickets WHERE id=?').get(id)
      assert.equal(row.status, 'INTEGRATED', id)
      assert.equal(row.attempt, 1, id)
      const events = db.prepare('SELECT * FROM events WHERE ticketId=? ORDER BY rowid').all(id)
        .map((event) => ({ ...event, details: JSON.parse(event.details) }))
      const dispatch = events.filter((event) => event.type === 'dispatch_phase')
      assert.deepEqual(dispatch.map((event) => event.details.phase), ['workspace_ready', 'launch_requested', 'acknowledged'], id)
      const routes = events.filter((event) => event.type === 'model_route_selected')
      assert.equal(routes.length, 1, id)
      assert.equal(routes[0].details.phase, 'initial', id)
      assert.equal(routes[0].details.route.provider, 'deepseek-official', id)
      assert.equal(routes[0].details.route.model, 'deepseek-v4-pro', id)
      const reports = events.filter((event) => event.type === 'worker_report')
      assert.equal(reports.length, 1, id)
      assert.equal(reports[0].details.runId, runId, id)
      assert.equal(reports[0].details.ticketId, id, id)
      assert.equal(reports[0].details.sourceSha, row.sourceSha, id)
      assert.equal(reports[0].details.text, 'Fixture turn complete.', id)
      for (const event of [...dispatch, ...routes, ...reports]) {
        assert.equal(event.attempt, row.attempt, event.type + ' ' + id)
        assert.equal(event.details.childId, row.childId, event.type + ' ' + id)
        assert.equal(event.details.lease, row.lease, event.type + ' ' + id)
      }
      const life = db.prepare('SELECT * FROM worker_lifecycle WHERE ticketId=? AND attempt=?').get(id, row.attempt)
      assert.equal(life.childId, row.childId, id)
      assert.equal(life.lease, row.lease, id)
      assert.ok(life.lastActivityAt >= life.startedAt, id)
      assert.ok(['model-step', 'tool'].includes(life.lastActivityKind), id)
    }
  })
}

for (const action of ['cancel', 'stop'])
test(
  'real DSH ' + hostVersion + ' SDK: dag_' + action + ' stops an in-flight worker' +
    (action === 'stop' ? ' while another ticket continues' : ''),
  { skip: !binPath || preflightError ? notRun : false, timeout: 180000 },
  async (t) => {
    const bin = realpathSync(binPath)
    const singleTicket = action === 'stop'
    const runId = 'dsh-' + action + '-fixture'
    const root = mkdtempSync(join(tmpdir(), 'dsh-agent-teams-' + action + '-'))
    const cleanup = fixtureCleanup(t, root)
    const repo = join(root, 'repo'),
      home = join(root, 'dsh')
    mkdirSync(repo)
    mkdirSync(home)
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Local Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    const main = git('rev-parse', 'main')
    let captainRequests = 0,
      otherWorkerRequests = 0,
      childHeld = false,
      heldIdentity,
      fixtureError
    const server = createServer(async (req, res) => {
      try {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const request = JSON.parse(raw)
        const messages = JSON.stringify(request.messages)
        const toolErrors = fixtureToolErrors(request.messages)
        if (!messages.includes('ROOT-DAG-CONTROL')) {
          if (singleTicket && messages.includes('CHILD-FIXTURE-B')) {
            if (toolErrors.length) throw new Error('Fixture B tool failed: ' + toolErrors.join('; '))
            if (++otherWorkerRequests > 1) return reply(res)
            return commitFixture(res, request.tools, { runId, id: 'B',
              description: 'Commit the other ticket after A stopped' })
          }
          // The worker's model turn stays open: only the host's abort can end it.
          childHeld = true
          return
        }
        captainRequests++
        if (captainRequests === 1)
          return reply(res, 'dag_run', {
            runId,
            manifest: {
              specId: runId,
              baseRef: 'main',
              maxWorkers: 1,
              tickets: [{ id: 'A', title: 'Held worker', prompt: 'CHILD-FIXTURE-A' },
                ...(singleTicket ? [{ id: 'B', title: 'Other worker', prompt: 'CHILD-FIXTURE-B' }] : [])],
            },
          })
        if (captainRequests === 2) {
          for (let i = 0; i < 600 && !childHeld; i++) await delay(50)
          assert.ok(childHeld, 'The controlled worker must reach the real model endpoint')
          heldIdentity = readFixtureLedger(repo, runId, (db) =>
            db.prepare("SELECT attempt,childId,lease,status FROM tickets WHERE id='A'").get())
          assert.equal(heldIdentity.status, 'RUNNING')
          assert.ok(heldIdentity.childId && heldIdentity.lease, 'The held worker owns an exact attempt')
          if (singleTicket) {
            // The diagnostic cannot stop A or release its slot by itself.
            let warned = false
            for (let i = 0; i < 200 && !warned; i++) {
              warned = readFixtureLedger(repo, runId, (db) =>
                db.prepare("SELECT 1 FROM events WHERE type='worker_soft_timeout' AND ticketId='A'").get())
              if (!warned) await delay(50)
            }
            assert.ok(warned, 'The real scheduler must durably record its configured diagnostic')
            readFixtureLedger(repo, runId, (db) => {
              assert.equal(db.prepare("SELECT status FROM tickets WHERE id='A'").get().status, 'RUNNING')
              assert.equal(db.prepare("SELECT status FROM tickets WHERE id='B'").get().status, 'PENDING')
            })
          }
          return reply(res, 'dag_' + action, { runId, ...(singleTicket && { id: 'A' }) })
        }
        reply(res)
      } catch (err) {
        fixtureError = err
        res.writeHead(500)
        res.end('fixture failed')
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup(() => {
      server.closeAllConnections()
      server.close()
    })
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: 'local-fixture-only',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      DSH_TELEMETRY_MODE: 'OFF',
      DSH_PERMISSION_MODE: 'danger-full-access',
      NO_PROXY: '127.0.0.1',
      TERM: 'dumb',
    }
    const tarball = fixtureTarball(project, root, { cwd: root })
    execFileSync(process.execPath, [bin, 'plugin', '--profile', 'sdk', 'add', resolve(tarball)], {
      env,
      cwd: repo,
      stdio: 'pipe',
    })
    writeFileSync(
      join(home, 'profiles', 'sdk', 'cordis.patch.yml'),
      JSON.stringify([
        { id: 'dsh-agent-teams', config: { requireApproval: false, ...(singleTicket && { workerIdleTimeoutMs: 100 }) } },
        { id: 'session-telemetry-otel', disabled: true },
      ]),
    )
    const cp = spawn(process.execPath, [bin, '--profile', 'sdk'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const exit = once(cp, 'exit')
    cleanup(async () => {
      if (cp.exitCode === null && cp.signalCode === null) cp.kill()
      await exit
    })
    let stderr = '',
      next = 0
    cp.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-6000)
    })
    const pending = new Map(),
      results = [],
      finished = []
    createInterface({ input: cp.stdout }).on('line', (line) => {
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        return
      }
      if (frame.id != null) {
        const slot = pending.get(frame.id)
        pending.delete(frame.id)
        if (slot) frame.error ? slot.reject(Error(JSON.stringify(frame.error))) : slot.resolve(frame.result)
      } else if (frame.method === 'session.event' && frame.params.event.type === 'tool/result') {
        results.push(JSON.stringify(frame.params.event.data))
      } else if (frame.method === 'subagent.finished') finished.push(frame.params)
    })
    const ask = (method, params) =>
      new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        cp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    cp.once('exit', () => {
      for (const slot of pending.values()) slot.reject(Error('DSH exited: ' + stderr))
    })
    await ask('initialize', {
      cwd: repo,
      provider: 'deepseek-official',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'off',
      maxTokens: 2000,
    })
    await ask('session/prompt', {
      sessionId: 'captain',
      contentBlocks: [{ type: 'text', text: 'ROOT-DAG-CONTROL approved. Run and ' + action + ' the fixture.' }],
    })
    const settled = () => finished.length >= (singleTicket ? 2 : 1) && captainRequests >= 3 &&
      (!singleTicket || readFixtureLedger(repo, runId, (db) =>
        db.prepare("SELECT status FROM tickets WHERE id='B'").get()?.status === 'INTEGRATED'))
    for (let i = 0; i < 1200 && !settled(); i++) {
      if (fixtureError) throw fixtureError
      if (cp.exitCode !== null) throw Error('DSH exited: ' + stderr)
      await delay(75)
    }
    const diagnostics = JSON.stringify({ captainRequests, childHeld, finished, results: results.slice(-4), stderr })
    assert.ok(childHeld, diagnostics)
    assert.ok(results.some((r) => r.includes(singleTicket ? 'NEEDS_ATTENTION' : 'cancelled')), diagnostics)
    assert.equal(finished.length, singleTicket ? 2 : 1, diagnostics)
    const stoppedChild = finished.find((event) => event.childSessionId === heldIdentity.childId)
    assert.ok(stoppedChild, diagnostics)
    assert.notEqual(stoppedChild.stopReason, 'completed', diagnostics)
    if (singleTicket) {
      assert.equal(git('show', 'integration/' + runId + ':B.txt'), 'fixture')
      assert.equal(git('rev-parse', 'main'), main)
      readFixtureLedger(repo, runId, (db) => {
        assert.equal(db.prepare('SELECT mode FROM run').get().mode, 'active')
        const row = db.prepare("SELECT * FROM tickets WHERE id='A'").get()
        assert.equal(row.status, 'NEEDS_ATTENTION')
        assert.equal(row.lease, null, 'stop revoked the attempt')
        const life = db.prepare("SELECT * FROM worker_lifecycle WHERE ticketId='A'").get()
        assert.equal(row.childId, heldIdentity.childId)
        assert.equal(row.attempt, heldIdentity.attempt)
        assert.equal(life.childId, row.childId)
        assert.equal(life.attempt, row.attempt)
        assert.equal(life.lease, heldIdentity.lease)
        assert.ok(Number.isSafeInteger(life.stopRequestedAt) && life.stopRequestedAt > 0)
        assert.ok(Number.isSafeInteger(life.stoppedAt) && life.stoppedAt >= life.stopRequestedAt,
          'real disposal confirmed the exact activation stopped')
        assert.equal(life.stopError, null)
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='worker_soft_timeout' AND ticketId='A'").get().n, 1)
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='submitted' AND ticketId='A'").get().n, 0)
        const other = db.prepare("SELECT childId FROM tickets WHERE id='B'").get()
        assert.equal(finished.find((event) => event.childSessionId === other.childId)?.stopReason, 'completed')
      })
      assertAttemptEvidence(repo, runId, ['B'])
    } else assert.equal(git('rev-parse', 'integration/' + runId), main)
    await ask('shutdown', {})
  },
)

const cases = [
  { workers: 1, title: 'one ticket and idle captain wake' },
  { workers: 16, title: '16 workers, rolling refill and a dependent ticket' },
  { workers: 1, custom: true, title: 'a manifest check stays staged with requireApproval off' },
]
for (const { workers, title, custom } of cases)
  test(
    'real DSH ' + hostVersion + ' SDK: ' + title,
    {
      skip: !binPath || preflightError
        ? notRun
        : workers > 1 && !rollingTest
          ? 'NOT RUN: set DSH_TEST_ROLLING=1 for the 16-worker load test'
          : false,
      timeout: 180000,
    },
    async (t) => {
      const manifest = runManifest(workers),
        ids = manifest.tickets.map((t) => t.id),
        last = ids.at(-1)
      const workerCalls = new Map()
      let refillWhileSlow = false,
        slowFinished = false,
        active = 0,
        peak = 0
      const bin = realpathSync(binPath)
      const root = mkdtempSync(join(tmpdir(), 'dsh-agent-teams-smoke-'))
      const cleanup = fixtureCleanup(t, root)
      const repo = join(root, 'repo'),
        home = join(root, 'dsh')
      mkdirSync(repo)
      mkdirSync(home)
      const git = (...args) =>
        execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      git('init', '-q', '-b', 'main')
      git('config', 'user.name', 'Local Fixture')
      git('config', 'user.email', 'fixture@example.invalid')
      git('commit', '-q', '--allow-empty', '-m', 'base')
      const main = git('rev-parse', 'main')
      // A captain-written command, outside the profile. The marker shows whether it ran.
      const marker = join(root, 'own-check-ran')
      if (custom) {
        manifest.checks = {
          'own-check': [['node', '-e', "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker]],
        }
        manifest.tickets[0].verify = ['own-check']
      }
      let childSessionId,
        sentRevival = false,
        blockedRevival = false
      let captainRequests = 0,
        childRequests = 0,
        sawDagTool = false,
        fixtureError,
        receivedNotice = false,
        captainIdle = false,
        sawStagedResult = false,
        stagedResult = ''
      const notifications = []
      const server = createServer(async (req, res) => {
        try {
          if (req.method !== 'POST' || !req.url.endsWith('/v1/messages'))
            throw Error('Unexpected fixture request: ' + req.url)
          let raw = ''
          for await (const chunk of req) raw += chunk
          const data = JSON.parse(raw),
            isCaptain = JSON.stringify(data.messages).includes('ROOT-DAG-SMOKE')
          if (isCaptain) {
            sawDagTool ||= data.tools.some((t) => t.name === 'dag_run')
            if (
              ++captainRequests > 1 &&
              JSON.stringify(data.messages).includes('REVIVE-RETIRED-SMOKE') &&
              !sentRevival
            ) {
              sentRevival = true
              const properties = data.tools.find((tool) => tool.name === 'send_message')?.input_schema?.properties
              const targetKey = properties?.agent ? 'agent' : properties?.agent_id ? 'agent_id' : null
              assert.ok(targetKey, 'The host must advertise a supported send_message target parameter')
              return reply(res, 'send_message', {
                [targetKey]: childSessionId,
                message: 'Try to continue the old task.',
              })
            }
            if (captainRequests === 1) return reply(res, 'dag_run', { manifest, runId: smokeId })
          } else {
            const id = JSON.stringify(data.messages).match(/CHILD-FIXTURE-(A|T\d+)/)?.[1]
            if (!ids.includes(id)) throw Error('Unknown worker fixture assignment')
            childRequests++
            const count = (workerCalls.get(id) ?? 0) + 1
            workerCalls.set(id, count)
            const toolErrors = fixtureToolErrors(data.messages)
            if (toolErrors.length) throw new Error('Fixture worker tool failed: ' + toolErrors.join('; '))
            if (count !== 1) return reply(res)
            if (workers > 1) {
              if (id === ids[workers]) refillWhileSlow = !slowFinished
              const until = Date.now() + 45000
              while (workerCalls.size < workers && Date.now() < until) await delay(50)
              if (id === ids[0]) {
                while (!refillWhileSlow && Date.now() < until) await delay(50)
                if (!refillWhileSlow)
                  throw Error('No rolling refill while the first ticket was still running')
              }
            }
            for (let i = 0; i < 100 && !captainIdle; i++) await delay(30)
            // These commands and filenames are fixed locally; no remote model controls this test.
            return commitFixture(res, data.tools, { runId: smokeId, id,
              requires: workers > 1 && id === last ? ['T01', 'T02'] : [],
              description: 'Commit the fixed local smoke fixture' })
          }
          reply(res)
        } catch (err) {
          fixtureError = err
          res.writeHead(500)
          res.end('fixture failed')
        }
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      cleanup(() => {
        server.closeAllConnections()
        server.close()
      })
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        DSH_HOME: home,
        DEEPSEEK_API_KEY: 'local-fixture-only',
        DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + server.address().port,
        DSH_TELEMETRY_MODE: 'OFF',
        DSH_PERMISSION_MODE: 'danger-full-access',
        NO_PROXY: '127.0.0.1',
        TERM: 'dumb',
      }
      const tarball = fixtureTarball(project, root, { cwd: root })
      execFileSync(process.execPath, [bin, 'plugin', '--profile', 'sdk', 'add', resolve(tarball)], {
        env,
        cwd: repo,
        stdio: 'pipe',
      })
      const profile = join(home, 'profiles', 'sdk')
      const profileConfig = JSON.parse(readFileSync(join(profile, 'package.json')))
      assert.ok(profileConfig.dsh.profile.bundles.includes('dsh-agent-teams'))
      const headless = exampleConfig(bin)
      assert.equal(
        headless.requireApproval,
        false,
        'examples/profile.patch.yml must turn approval off so trusted profile checks can finish a headless first run',
      )
      writeFileSync(
        join(profile, 'cordis.patch.yml'),
        JSON.stringify([
          {
            id: 'dsh-agent-teams',
            config: {
              // The documented headless setting. An SDK session has no review panel.
              requireApproval: headless.requireApproval,
              maxWorkers: workers,
              checks: { 'fixture-file': [['git', 'diff', '--check', 'HEAD^', 'HEAD']] },
            },
          },
          { id: 'subagent', config: { maxActiveSubagents: workers } },
          { id: 'session-telemetry-otel', disabled: true },
        ]),
      )
      const cp = spawn(process.execPath, [bin, '--profile', 'sdk'], {
        cwd: repo,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const exit = once(cp, 'exit')
      let stderr = '',
        next = 0
      cleanup(async () => {
        if (cp.exitCode === null && cp.signalCode === null) cp.kill()
        await exit
      })
      cp.stderr.on('data', (d) => {
        stderr = (stderr + d).slice(-6000)
      })
      const pending = new Map()
      const stdout = createInterface({ input: cp.stdout })
      stdout.on('line', (line) => {
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          return
        }
        if (frame.id != null) {
          const slot = pending.get(frame.id)
          if (!slot) return
          pending.delete(frame.id)
          frame.error ? slot.reject(Error(JSON.stringify(frame.error))) : slot.resolve(frame.result)
        } else if (frame.method === 'session.event') {
          const event = frame.params.event
          if (
            frame.params.sessionId === childSessionId &&
            event.type === 'turn/end' &&
            event.data.reason.kind === 'blocked'
          )
            blockedRevival = true
          if (event.type === 'tool/result') {
            const text = JSON.stringify(event.data)
            if (sawStaged(text)) stagedResult = text
            sawStagedResult ||= sawStaged(text)
            notifications.push(text.slice(0, 1400))
          }
          if (frame.params.sessionId === 'captain' && event.type === 'turn/end') captainIdle = true
          if (frame.params.sessionId === 'captain' && event.type === 'agent/inbox/spliced') {
            receivedNotice ||= event.data.inserted.some((m) => m.source?.kind === 'dsh-agent-teams')
          }
        } else if (frame.method === 'subagent.started') {
          childSessionId ??= frame.params.childSessionId
          active++
          peak = Math.max(peak, active)
        } else if (frame.method === 'subagent.finished') {
          active--
          if (workerCalls.size > 0 && workerCalls.get(ids[0]) >= 2) slowFinished = true
          notifications.push(frame.params)
        }
      })
      const ask = (method, params) =>
        new Promise((resolve, reject) => {
          const id = ++next
          pending.set(id, { resolve, reject })
          cp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        })
      cp.once('exit', () => {
        for (const slot of pending.values()) slot.reject(Error('DSH exited: ' + stderr))
      })
      await ask('initialize', {
        cwd: repo,
        provider: 'deepseek-official',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'off',
        maxTokens: 2000,
      })
      await ask('session/prompt', {
        sessionId: 'captain',
        contentBlocks: [{ type: 'text', text: 'ROOT-DAG-SMOKE approved. Run the fixture.' }],
      })
      if (custom) {
        // No review panel: the run must stay staged. No worker, and the command must not run.
        for (let i = 0; i < 400 && !(captainIdle && captainRequests >= 2); i++) {
          if (fixtureError) throw fixtureError
          const failedTool = notifications.find((n) => typeof n === 'string' && n.includes('"isError":true'))
          if (failedTool) throw Error('DSH tool failed: ' + failedTool + ' ' + stderr)
          if (cp.exitCode !== null) throw Error('DSH exited: ' + stderr)
          await delay(75)
        }
        await delay(1500)
        const diagnostics = JSON.stringify({ captainRequests, childRequests, sawStagedResult, stagedResult, notifications, stderr })
        assert.ok(sawDagTool && sawStagedResult, 'dag_run should return mode staged. ' + diagnostics)
        // The approval is bound to the plan revision this result carries.
        assert.match(stagedResult, /revision/, 'a staged result must carry its plan revision. ' + diagnostics)
        assert.equal(childRequests, 0, 'No worker may start before the user approves. ' + diagnostics)
        assert.equal(childSessionId, undefined)
        assert.equal(existsSync(marker), false, 'The unreviewed manifest command must not run')
        assert.equal(git('rev-parse', 'refs/heads/integration/' + smokeId), main, 'A staged run must not publish')
        assert.equal(git('rev-parse', 'main'), main)
        t.diagnostic('requireApproval false: manifest check stayed staged and did not run.')
        await ask('shutdown', {})
        return
      }
      for (
        let i = 0;
        i < (workers === 1 ? 500 : 1500) &&
        !(receivedNotice && captainRequests >= 3 && workerCalls.size === ids.length);
        i++
      ) {
        if (fixtureError) throw fixtureError
        const failedTool = notifications.find((n) => typeof n === 'string' && n.includes('"isError":true'))
        if (failedTool) throw Error('DSH tool failed: ' + failedTool + ' ' + stderr)
        if (cp.exitCode !== null) throw Error('DSH exited: ' + stderr)
        await delay(75)
      }
      const diagnostics = JSON.stringify({
        captainRequests,
        childRequests,
        workers: [...workerCalls.keys()],
        peak,
        notifications: notifications.slice(-7),
        stderr,
      })
      assert.ok(sawDagTool && childRequests >= 2 && receivedNotice && captainRequests >= 3, diagnostics)
      assert.ok(
        notifications.some((n) => n?.stopReason === 'completed'),
        diagnostics,
      )
      if (workers > 1) {
        assert.equal(peak, workers, diagnostics)
        assert.ok(refillWhileSlow, diagnostics)
        assert.equal(workerCalls.get(last), 2)
      }
      assert.deepEqual(readFixtureLedger(repo, smokeId, (db) =>
        db.prepare('SELECT id, status, message FROM tickets ORDER BY id').all().filter(row => row.status !== 'INTEGRATED')),
        [], diagnostics)
      for (const id of ids) {
        assert.equal(git('show', 'integration/' + smokeId + ':' + id + '.txt'), 'fixture')
        assert.equal(existsSync(join(repo, id + '.txt')), false)
      }
      assert.equal(git('rev-parse', 'main'), main)
      assertAttemptEvidence(repo, smokeId, ids)
      if (workers === 1) {
        const before = childRequests
        await ask('session/prompt', {
          sessionId: 'captain',
          contentBlocks: [{ type: 'text', text: 'REVIVE-RETIRED-SMOKE' }],
        })
        for (let i = 0; i < 100 && !blockedRevival; i++) await delay(50)
        assert.ok(
          sentRevival && blockedRevival,
          'Expected DSH to block a cold-resumed retired child. ' + JSON.stringify(notifications.slice(-4)),
        )
        assert.equal(childRequests, before, 'Retired child reached the model endpoint')
      }
      t.diagnostic(
        'Verified ' +
          ids.length +
          ' tickets; peak real subagents ' +
          peak +
          (workers > 1 ? ', observed rolling refill before slow task ended' : '') +
          ', Git integration and captain inbox.',
      )
      await ask('shutdown', {})
    },
  )

test('real DSH SDK: read-only investigation hands off to dependent DAG implementation and verifier tickets',
  { skip: !binPath || preflightError ? notRun : false, timeout: 90000 },
  async (t) => {
    const bin = realpathSync(binPath)
    const root = mkdtempSync(join(tmpdir(), 'dsh-preset-handoff-'))
    const cleanup = fixtureCleanup(t, root)
    const repo = join(root, 'repo'), home = join(root, 'dsh')
    mkdirSync(repo)
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Local Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    git('commit', '-q', '--allow-empty', '-m', 'base')
    const runId = 'ticket-only-fixture'
    const explorationErrors = []
    const criterion = 'A.txt contains fixture on the integrated candidate'
    const childTurns = [], finished = [], toolResults = [], pending = new Map()
    let fixtureError, stderr = '', next = 0, stage = 0
    const server = createServer(async (req, res) => {
      try {
        let raw = ''
        for await (const chunk of req) raw += chunk
        const request = JSON.parse(raw)
        const messages = JSON.stringify(request.messages)
        const errors = fixtureToolErrors(request.messages)
        if (messages.includes('ROOT-PRESET-HANDOFF')) {
          if (stage === 0) {
            stage++
            return reply(res, 'dag_preset_subagent', {
              preset: 'explorer', name: 'fixture-explore',
              description: 'Inspect fixture scope', prompt: 'CHILD-EXPLORE-PRESET',
            }, { id: 'call-explore-preset' })
          }
          if (stage === 1 && messages.includes('FIXTURE-EXPLORATION-DONE')) {
            stage++
            return reply(res, 'dag_run', { runId, manifest: {
              specId: runId, baseRef: 'main', maxWorkers: 1,
              tickets: [
                { id: 'A', title: 'Implement fixture', prompt: 'DAG-BUILD-FIXTURE', agent: 'implementer' },
                { id: 'V', title: 'Verify fixture', prompt: 'DAG-VERIFY-FIXTURE', dependsOn: ['A'], agent: 'verifier', acceptance: [criterion] },
              ],
            } }, { id: 'call-start-run' })
          }
          if (stage === 2) {
            assert.deepEqual(errors, [])
            stage++
            return reply(res, 'dag_preset_subagent', {
              preset: 'verifier', name: 'bypass-attempt',
              description: 'Invalid outside verification', prompt: 'NO-BYPASS-CHILD',
            }, { id: 'call-bypass' })
          }
          if (stage === 3) {
            assert.match(errors.join(' '), /DAG already submitted/)
            stage++
          }
          return reply(res)
        }
        if (messages.includes('CHILD-EXPLORE-PRESET')) {
          assert.ok(messages.includes('Role (explorer):'))
          if (!messages.includes('call-forbidden-write')) {
            childTurns.push('explorer')
            return reply(res, 'write', { path: 'forbidden.txt', content: 'must not exist' }, { id: 'call-forbidden-write' })
          }
          assert.match(errors.join(' '), /investigation can only read\/search files/)
          explorationErrors.push(...errors)
          return reply(res, undefined, undefined, { text: 'FIXTURE-EXPLORATION-DONE' })
        }
        assert.deepEqual(errors, [])
        const verify = messages.includes('DAG-VERIFY-FIXTURE')
        const id = verify ? 'V' : 'A'
        const role = verify ? 'verifier' : 'implementer'
        assert.ok(messages.includes('Role (' + role + '):'))
        if (verify) {
          const shell = fixtureShell(request.tools)
          assert.ok(shell)
          const command = shell === 'pwsh' ? 'Get-Content -Raw A.txt' : 'cat A.txt'
          if (!messages.includes('call-read-candidate')) {
            childTurns.push(role)
            return reply(res, shell, { command, description: 'Check the integrated implementation' },
              { id: 'call-read-candidate' })
          }
          const output = request.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
            .find(part => part.type === 'tool_result' && part.tool_use_id === 'call-read-candidate')
          assert.ok(output && JSON.stringify(output.content).includes('fixture'), 'Read the actual fixture in the verifier checkout')
          const candidateSha = git('rev-parse', 'integration/' + runId)
          assert.ok(messages.includes(candidateSha), 'Verifier prompt pins the exact candidate')
          const results = [{ criterion, status: 'PASS', evidence: command + ' returned fixture' }]
          return reply(res, undefined, undefined, { text: JSON.stringify({ candidateSha, verdict: 'PASS', results }) })
        }
        if (messages.includes('call-bash') || messages.includes('call-pwsh')) return reply(res)
        childTurns.push(role)
        return commitFixture(res, request.tools, { runId, id, description: 'Commit the implementation fixture' })
      } catch (error) {
        fixtureError = error
        res.writeHead(500).end('Fixture failed')
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    cleanup(() => { server.closeAllConnections(); server.close() })
    const env = {
      PATH: process.env.PATH, HOME: root, DSH_HOME: home,
      DEEPSEEK_API_KEY: 'local-fixture-only',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      DSH_TELEMETRY_MODE: 'OFF', DSH_PERMISSION_MODE: 'danger-full-access', NO_PROXY: '127.0.0.1', TERM: 'dumb',
    }
    const tarball = fixtureTarball(project, root, { cwd: root })
    execFileSync(process.execPath, [bin, 'plugin', '--profile', 'sdk', 'add', tarball], { cwd: repo, env })
    writeFileSync(join(home, 'profiles', 'sdk', 'cordis.patch.yml'),
      JSON.stringify([{ id: 'session-telemetry-otel', disabled: true },
        { id: 'dsh-agent-teams', config: { requireApproval: false } }]))
    const cp = spawn(process.execPath, [bin, '--profile', 'sdk'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const exit = once(cp, 'exit')
    cleanup(async () => {
      if (cp.exitCode === null && cp.signalCode === null) cp.kill()
      await exit
    })
    cp.stderr.on('data', (d) => { stderr = (stderr + d).slice(-6000) })
    createInterface({ input: cp.stdout }).on('line', (line) => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame.id != null) {
        const slot = pending.get(frame.id)
        pending.delete(frame.id)
        if (slot) frame.error ? slot.reject(Error(JSON.stringify(frame.error))) : slot.resolve(frame.result)
      } else if (frame.method === 'subagent.finished') {
        finished.push(frame.params)
      } else if (frame.method === 'session.event' && frame.params.event.type === 'tool/result') {
        toolResults.push(JSON.stringify(frame.params.event.data))
      }
    })
    const ask = (method, params) => new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve, reject })
      cp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
    cp.once('exit', () => {
      for (const slot of pending.values()) slot.reject(Error('DSH exited: ' + stderr))
    })
    await ask('initialize', {
      cwd: repo, provider: 'deepseek-official', model: 'deepseek-v4-pro',
      reasoningEffort: 'off', maxTokens: 2000,
    })
    await ask('session/prompt', {
      sessionId: 'captain', contentBlocks: [{ type: 'text', text: 'ROOT-PRESET-HANDOFF' }],
    })
    for (let i = 0; i < 400 && (stage !== 4 || finished.length < 3 || !existsSync(join(repo, '.git', 'dsh-agent-teams', 'runs', runId, 'state.sqlite')) || !readFixtureLedger(repo, runId, (db) =>
      db.prepare("SELECT status FROM tickets WHERE id='V'").get()?.status === 'INTEGRATED')); i++) {
      if (fixtureError) throw fixtureError
      if (cp.exitCode !== null) throw Error('DSH exited: ' + stderr)
      await delay(75)
    }
    if (fixtureError) throw fixtureError
    const evidence = JSON.stringify({ stage, childTurns, finished, toolResults, stderr })
    assert.equal(stage, 4, evidence)
    assert.deepEqual(childTurns, ['explorer', 'implementer', 'verifier'], evidence)
    assert.equal(finished.length, 3, evidence)
    assert.equal(new Set(finished.map(event => event.childSessionId)).size, 3, evidence)
    for (const event of finished) {
      assert.ok(event.childSessionId, evidence)
      assert.equal(event.stopReason, 'completed', evidence)
    }
    assert.equal(explorationErrors.length, 1, evidence)
    assert.equal(existsSync(join(repo, 'forbidden.txt')), false)
    assertAttemptEvidence(repo, runId, ['A'])
    readFixtureLedger(repo, runId, db => {
      const v = db.prepare("SELECT status,childId,attempt FROM tickets WHERE id='V'").get()
      const row = db.prepare("SELECT details FROM events WHERE type='final_verifier_receipt' AND ticketId='V'").get()
      assert.equal(v.status, 'INTEGRATED', evidence)
      assert.ok(row, evidence)
      const receipt = JSON.parse(row.details)
      assert.equal(receipt.childId, v.childId)
      assert.equal(receipt.attempt, v.attempt)
      assert.equal(receipt.verdict, 'PASS')
      assert.equal(receipt.results[0].criterion, criterion)
      assert.equal(receipt.candidateSha, git('rev-parse', 'integration/' + runId))
      assert.equal(receipt.candidateSha, db.prepare("SELECT landedSha FROM tickets WHERE id='A'").get().landedSha)
    })
    assert.equal(git('show', 'integration/' + runId + ':A.txt'), 'fixture')
    assert.equal(git('ls-tree', '--name-only', 'integration/' + runId), 'A.txt', 'Evidence does not alter the product tree')
    assert.equal(existsSync(join(repo, 'A.txt')), false)
    await ask('shutdown', {})
  })
