import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { commitFixture, fixtureCleanup, fixtureShell } from './fixtures/platform.mjs'

test('fixture respects the advertised shell and writes a valid completion commit', t => {
  const root = mkdtempSync(join(tmpdir(), 'dag-fixture-dialect-'))
  fixtureCleanup(t, root)
  const run = (bin, args) => spawnSync(bin, args, { cwd: root, encoding: 'utf8', windowsHide: true })
  const git = (...args) => {
    const out = run('git', args)
    assert.equal(out.status, 0, out.stderr)
    return out.stdout.trim()
  }
  git('init', '-q')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  const tool = process.platform === 'win32' ? 'pwsh' : 'bash'
  assert.equal(fixtureShell([{ name: tool }]), tool)
  assert.equal(fixtureShell([{ name: 'dag_run' }]), undefined)
  const build = (id, requires = []) => {
    let sse = ''
    commitFixture({ writeHead() {}, write(s) { sse += s }, end() {} }, [{ name: tool }],
      { runId: 'local-fixture', id, requires, description: 'fixture' })
    const events = sse.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)))
    const args = JSON.parse(events.find(e => e.delta?.type === 'input_json_delta').delta.partial_json)
    return run(tool, tool === 'pwsh' ? ['-NoProfile', '-NonInteractive', '-Command', args.command] : ['-c', args.command])
  }
  // Missing prerequisites must fail without a completion commit.
  const rejected = build('B', ['A'])
  assert.notEqual(rejected.status, null, rejected.error?.message)
  assert.notEqual(rejected.status, 0)
  for (const [id, requires] of [['A', []], ['B', ['A']]]) {
    const { status, stderr, error } = build(id, requires)
    assert.equal(status, 0, stderr || error?.message)
    assert.equal(readFileSync(join(root, id + '.txt'), 'utf8'), 'fixture')
    assert.match(git('log', '-1', '--format=%B'), new RegExp('DAG-Ticket: ' + id + '\\s+DAG-Attempt: 1\\s+DAG-Complete: yes'))
  }
})
