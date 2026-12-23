import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'

const exec = promisify(execFile)
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
const git = (cwd, ...args) => exec('git', args, { cwd, env })
const code = { id: 'code', title: 'Introduce regression', verify: ['fast', 'slow'] }
const review = { id: 'review', title: 'Review', kind: 'review', depends_on: ['code'] }
const diagnostic = { id: 'probe', title: 'Probe', agent: 'verifier', final_verifier: false, depends_on: ['code'] }

async function run(t, tickets, baseline = false) {
  const root = await mkdtemp(join(tmpdir(), 'dag-f07-'))
  const cwd = join(root, 'repo')
  await mkdir(cwd)
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  if (baseline) {
    await writeFile(join(cwd, 'bad'), 'seed')
    await git(cwd, 'add', 'bad')
  }
  await git(cwd, 'commit', '--allow-empty', '-qm', 'seed')
  const co = new Coordinator({
    integrationMode: 'end',
    agents: { verifier: { name: 'Verifier', instructions: 'Report findings.' } },
    checks: {
      fast: [[process.execPath, '-e', 'process.exit(0)']],
      slow: [[process.execPath, '-e', "const fs=require('fs');if(fs.existsSync('bad')&&!fs.existsSync('fixed'))process.exit(1)"]],
      other: [[process.execPath, '-e', "if(require('fs').existsSync('second'))process.exit(1)"]],
    },
    checkMeta: { fast: { files: ['**'], fast: true }, slow: { files: ['**'] } },
    launch: async ({ ticketId, cwd, runId, attempt }) => ({
      dispose: async () => {},
      result: (async () => {
        if (['review', 'probe'].includes(ticketId)) return { ok: true, detail: 'Checked.\nDAG-Outcome: no_changes' }
        const file = ticketId.startsWith('fix-') ? 'fixed' : ticketId === 'code' ? 'bad' : ticketId
        await writeFile(join(cwd, file), ticketId)
        await git(cwd, 'add', file)
        await git(cwd, 'commit', '-qm', ticketId, '-m',
          `DAG-Run: ${runId}\nDAG-Ticket: ${ticketId}\nDAG-Attempt: ${attempt}\nDAG-Complete: yes`)
        return { ok: true }
      })(),
    }),
  })
  const q = { cwd, parentId: 'captain', runId: 'f07' }
  try {
    await co.start({ ...q, manifest: { spec_id: 'f07', tickets } })
    const db = [...co.runs.values()][0].db
    for (let i = 0; i < 1500; i++) {
      const status = await co.status(q)
      if (status.complete || status.mode === 'paused') {
        return { status, failure: db.events().find(e => e.type === 'final_verify_failed')?.details }
      }
      assert.ok(!status.counts.NEEDS_ATTENTION, JSON.stringify(status.tickets))
      await sleep(40)
    }
    assert.fail('Final checks did not settle')
  } finally {
    await co.close()
  }
}

for (const observer of [review, diagnostic]) {
  test(`F07: ${observer.id} shares the code SHA without owning its repair`, async t => {
    const { status, failure } = await run(t, [code, observer])
    const rows = new Map(status.tickets.map(row => [row.id, row]))
    assert.equal(rows.get(observer.id).landedSha, rows.get('code').landedSha)
    assert.equal(failure.culprit, 'code')
    assert.equal(failure.culpritSha, rows.get('code').landedSha)
    assert.equal(failure.repair, 'fix-code-1')
    assert.equal(rows.get('fix-code-1').status, 'INTEGRATED')
    assert.ok(status.complete)
  })
}

test('F07: a failing baseline is held without assigning a repair', async t => {
  const { status, failure } = await run(t, [code], true)
  assert.equal(failure.culprit, null)
  assert.equal(failure.repair, null)
  assert.equal(status.tickets.length, 1)
  assert.match(status.diagnostic, /base.*slow/i)
})

test('F07: failures introduced by different merges have no single repair owner', async t => {
  const { status, failure } = await run(t, [code,
    { id: 'second', title: 'Another regression', depends_on: ['code'], verify: ['other'] },
  ])
  assert.equal(failure.culprit, null)
  assert.equal(failure.repair, null)
  assert.equal(status.tickets.length, 2)
  assert.match(status.diagnostic, /different integration merges/)
})

test('F07: a later declaration of the check does not hide an earlier failing merge', async t => {
  const { status, failure } = await run(t, [
    { id: 'later', title: 'Later', depends_on: ['code'], verify: ['slow'] },
    { ...code, verify: ['fast'] },
  ])
  assert.equal(failure.culprit, 'code')
  assert.equal(failure.repair, 'fix-code-1')
  assert.ok(status.complete)
})

test('F07: passing earlier merge and failing tip in reverse declaration order', async t => {
  const { status, failure } = await run(t, [
    { ...code, depends_on: ['earlier'] },
    { id: 'earlier', title: 'Earlier', verify: ['slow'] },
  ])
  assert.equal(failure.repair, 'fix-code-1')
  assert.ok(status.complete)
})
