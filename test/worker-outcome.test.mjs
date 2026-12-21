import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Coordinator } from '../src/coordinator.mjs'
import { prepareFinalPlan } from '../src/final-plan.mjs'
import { readLedger, RunCatalog } from '../src/dashboard.mjs'
import {
  normalizeWorkerReport,
  parseWorkerOutcome,
  WORKER_OUTCOMES,
  WORKER_REPORT_LIMIT,
} from '../src/handoffs.mjs'
import {
  normalizeManifest,
  READ_ONLY_REPORT_ARTIFACT,
  RunStore,
  STATUS_LABELS,
  STATUSES,
} from '../src/store.mjs'

const exec = promisify(execFile)
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
}
const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: gitEnv })).stdout.trim()
const timeScale = process.platform === 'win32' ? 3 : 1
const timeout = (ms) => ms * timeScale

async function until(check, label = 'condition', ms = 60000) {
  const deadline = Date.now() + timeout(ms)
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await sleep(150)
  }
  throw new Error('Timed out waiting for: ' + label)
}

async function createRepo(t) {
  const root = await mkdtemp(join(tmpdir(), 'dag-worker-outcome-'))
  const cwd = join(root, 'project')
  await mkdir(cwd)
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'config', 'user.name', 'fixture')
  await git(cwd, 'config', 'user.email', 'fixture@example.invalid')
  await writeFile(join(cwd, 'README.md'), 'seed\n')
  await git(cwd, 'add', '--', 'README.md')
  await git(cwd, 'commit', '-qm', 'seed')
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  return { root, cwd }
}

async function commitStamped(job, file = job.ticketId + '.txt', content = job.ticketId + '\n') {
  await writeFile(join(job.cwd, file), content)
  await git(job.cwd, 'add', '--', file)
  await git(
    job.cwd,
    'commit',
    '-qm',
    'Deliver ' + job.ticketId,
    '-m',
    [
      'DAG-Run: ' + job.runId,
      'DAG-Ticket: ' + job.ticketId,
      'DAG-Attempt: ' + job.attempt,
      'DAG-Complete: yes',
    ].join('\n'),
  )
}

const defaultAgents = {
  implementer: { name: '实现者', instructions: 'Implement changes and tests.' },
  verifier: { name: '验收员', instructions: 'Verify real runtime behavior and report accurately.' },
  reviewer: { name: '审查', instructions: 'Review strictly read-only.' },
}

test('parseWorkerOutcome handles JSON, standalone markers, Chinese Markdown tables, code fences, and invalid values', () => {
  assert.deepEqual(WORKER_OUTCOMES, ['done', 'blocked', 'failed', 'no_changes'])
  assert.ok(STATUSES.includes('REJECTED'))
  assert.ok(STATUSES.includes('BLOCKED'))
  assert.equal(STATUS_LABELS.REJECTED, '验收未通过')
  assert.equal(STATUS_LABELS.BLOCKED, '已受阻')

  // Structured JSON (raw and fenced)
  const jsonFailed = parseWorkerOutcome(
    JSON.stringify({ outcome: 'failed', reason: 'Login API returned 500', summary: 'Acceptance failed' }),
  )
  assert.equal(jsonFailed.outcome, 'failed')
  assert.equal(jsonFailed.source, 'json')
  assert.equal(jsonFailed.invalid, false)
  assert.equal(jsonFailed.reason, 'Login API returned 500')

  const fencedBlocked = parseWorkerOutcome(
    '```json\n' + JSON.stringify({ outcome: 'BLOCKED', summary: 'Missing OAuth secret' }) + '\n```',
  )
  assert.equal(fencedBlocked.outcome, 'blocked')
  assert.equal(fencedBlocked.source, 'json')
  assert.equal(fencedBlocked.reason, 'Missing OAuth secret')

  // Custom Chinese Markdown summary with heading + table + trailing marker
  const zhSummary = [
    '## 总结',
    '已完成真实环境验收，发现登录接口在空密码时返回 500。',
    '',
    '| 状态 | 事项 | 说明 |',
    '| --- | --- | --- |',
    '| ✅ 完成 | 首页加载 | 200 OK |',
    '| ❌ 未完成 | 登录校验 | `POST /api/login` 返回 500 |',
    '',
    '```js',
    '// Example inside code fence must be ignored:',
    'DAG-Outcome: done',
    '```',
    '',
    'DAG-Outcome: failed — 登录接口空密码返回 500',
  ].join('\n')
  const parsedZh = parseWorkerOutcome(zhSummary)
  assert.equal(parsedZh.outcome, 'failed')
  assert.equal(parsedZh.source, 'marker')
  assert.equal(parsedZh.reason, '登录接口空密码返回 500')

  // Custom Chinese summary with bold/colon variant and table without inline reason
  const zhBold = [
    '## 总结',
    '缺少测试环境凭据，无法执行浏览器验收。',
    '',
    '| 状态 | 事项 |',
    '| --- | --- |',
    '| ❌ 未完成 | 浏览器验收 |',
    '',
    '- **DAG-Outcome**：`blocked`',
  ].join('\n')
  const parsedBold = parseWorkerOutcome(zhBold)
  assert.equal(parsedBold.outcome, 'blocked')
  assert.equal(parsedBold.reason, '缺少测试环境凭据，无法执行浏览器验收。')

  // Code-fence-only mention does not trigger a false declaration
  const fenceOnly = '## 总结\n修改了文档。\n```text\nDAG-Outcome: failed\n```\n'
  const parsedFenceOnly = parseWorkerOutcome(fenceOnly)
  assert.equal(parsedFenceOnly.outcome, null)
  assert.equal(parsedFenceOnly.invalid, false)

  // Prose mention does not trigger a false declaration
  const prose = 'The worker must output DAG-Outcome: failed when acceptance fails.'
  assert.equal(parseWorkerOutcome(prose).outcome, null)

  // Invalid outcome values degrade cleanly to outcome: null (legacy fallback)
  const invalidMarker = parseWorkerOutcome('## 总结\n完成\nDAG-Outcome: maybe')
  assert.equal(invalidMarker.outcome, null)
  assert.equal(invalidMarker.invalid, true)
  assert.equal(invalidMarker.rawOutcome, 'maybe')

  const invalidJson = parseWorkerOutcome(JSON.stringify({ outcome: 'unknown', summary: 'Done' }))
  assert.equal(invalidJson.outcome, null)
  assert.equal(invalidJson.invalid, true)

  // 4096-character limit preserved while parsedOverride retains outcome past boundary
  const longText = '报告正文\n' + 'x'.repeat(WORKER_REPORT_LIMIT + 200) + '\nDAG-Outcome: failed'
  const parsedFull = parseWorkerOutcome(longText)
  assert.equal(parsedFull.outcome, 'failed')
  const norm = normalizeWorkerReport(longText, false, parsedFull)
  assert.equal(norm.text.length, WORKER_REPORT_LIMIT)
  assert.equal(norm.truncated, true)
  assert.equal(norm.outcome, 'failed')
})

test('legacy worker without declaration and invalid declaration still succeed with valid commit; done without commit fails and saves report', { timeout: timeout(120000) }, async (t) => {
  const { cwd } = await createRepo(t)
  const notices = []
  const prompts = new Map()
  const catalog = new RunCatalog()
  const co = new Coordinator({
    autoCleanup: false,
    agents: defaultAgents,
    notify: async (n) => {
      notices.push(n)
      return true
    },
    rememberRun: (...args) => catalog.remember(...args),
    launch: async (job) => {
      prompts.set(job.ticketId, job.prompt)
      return {
        dispose: async () => {},
        result: (async () => {
          if (job.ticketId === 'legacy') {
            await commitStamped(job)
            return { ok: true, detail: 'Old worker plain report without outcome marker.' }
          }
          if (job.ticketId === 'invalid-decl') {
            await commitStamped(job)
            return { ok: true, detail: 'Completed.\nDAG-Outcome: bogus_value' }
          }
          if (job.ticketId === 'done-ok') {
            await commitStamped(job)
            return {
              ok: true,
              detail: JSON.stringify({ outcome: 'done', summary: 'Implemented feature with tests.' }),
            }
          }
          // done-no-commit: declares done without committing
          return {
            ok: true,
            detail: '## 总结\n我已经写完代码了（但忘了提交）。\n\nDAG-Outcome: done',
          }
        })(),
      }
    },
  })
  const q = { cwd, parentId: 'captain', runId: 'outcome-done' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'outcome-done',
        tickets: [
          { id: 'legacy', title: 'Legacy worker', agent: 'implementer' },
          { id: 'invalid-decl', title: 'Invalid declaration fallback', agent: 'implementer' },
          { id: 'done-ok', title: 'Explicit done with commit', agent: 'implementer' },
          { id: 'done-no-commit', title: 'Explicit done without commit', agent: 'implementer' },
        ],
      },
    })

    const snap = await until(async () => {
      const s = await co.status(q)
      const byId = new Map(s.tickets.map((x) => [x.id, x]))
      return (
        byId.get('legacy').status === 'INTEGRATED' &&
        byId.get('invalid-decl').status === 'INTEGRATED' &&
        byId.get('done-ok').status === 'INTEGRATED' &&
        byId.get('done-no-commit').status === 'NEEDS_ATTENTION' &&
        s.pendingNotifications === 0 &&
        s
      )
    }, 'all 4 done/legacy tickets settled')

    assert.equal(snap.complete, false)
    const byId = new Map(snap.tickets.map((x) => [x.id, x]))
    assert.equal(byId.get('legacy').workerOutcome, null)
    assert.equal(byId.get('invalid-decl').workerOutcome, null)
    assert.equal(byId.get('invalid-decl').workerReport.invalidOutcome, 'bogus_value')
    assert.equal(byId.get('done-ok').workerOutcome, 'done')

    const bad = byId.get('done-no-commit')
    assert.equal(bad.status, 'NEEDS_ATTENTION')
    assert.equal(bad.sourceSha, null)
    assert.equal(bad.workerOutcome, 'done')
    assert.ok(bad.workerReport)
    assert.equal(bad.workerReport.sourceSha, null)
    assert.match(bad.workerReport.text, /忘了提交/)
    assert.match(bad.message, /Worker declared done without a valid completion commit/)

    // Verify cold dashboard read also sees the failure report and outcome
    const board = catalog.read({ maxWorkers: 16, runs: new Map() }, null).selected
    const boardBad = board.tickets.find((x) => x.id === 'done-no-commit')
    assert.equal(boardBad.workerReport.outcome, 'done')
    assert.match(boardBad.workerReport.text, /忘了提交/)

    // Verify captain notification distinguishes execution exception + outcome=done
    assert.ok(notices.some((n) => /\[执行异常 \| outcome=done\]/.test(n.text) && n.text.includes('done-no-commit')))

    // Verify worker prompt includes commit authorization and outcome declaration rules
    const worktreePrompt = prompts.get('done-ok')
    assert.match(worktreePrompt, /Git commit authorization:.*overrides any global AGENTS\.md/i)
    assert.match(worktreePrompt, /do NOT run `git push`/i)
    assert.match(worktreePrompt, /DAG-Outcome: <done\|no_changes\|failed\|blocked>/)
    assert.match(worktreePrompt, /Keep the entire report under 4096 characters/)
  } finally {
    await co.close()
  }
})

test('no_changes completes read-only and verifier tickets without commit (persisting report.md), while flagging coding tickets', { timeout: timeout(120000) }, async (t) => {
  const { cwd } = await createRepo(t)
  const seedSha = await git(cwd, 'rev-parse', 'main')
  const notices = []
  const prompts = new Map()
  const co = new Coordinator({
    autoCleanup: false,
    agents: defaultAgents,
    notify: async (n) => {
      notices.push(n)
      return true
    },
    launch: async (job) => {
      prompts.set(job.ticketId, job.prompt)
      return {
        dispose: async () => {},
        result: (async () => {
          if (job.ticketId === 'ro-check') {
            return { ok: true, detail: '## 总结\n只读检查通过，无问题。\n\nDAG-Outcome: no_changes' }
          }
          if (job.ticketId === 'verify-ok') {
            return {
              ok: true,
              detail: '## 总结\n真实宿主命令全部通过，无需改动仓库文件。\n\nDAG-Outcome: no_changes',
            }
          }
          if (job.ticketId === 'after-verify') {
            await commitStamped(job)
            return { ok: true, detail: 'Landed downstream change.\nDAG-Outcome: done' }
          }
          if (job.ticketId === 'code-no-changes') {
            return {
              ok: true,
              detail: '## 总结\n排查后认为无需修改代码。\n\nDAG-Outcome: no_changes',
            }
          }
          // verify-dirty: verifier declares no_changes but leaves untracked file
          await writeFile(join(job.cwd, 'leftover.tmp'), 'dirty')
          return { ok: true, detail: 'Passed with leftover.\nDAG-Outcome: no_changes' }
        })(),
      }
    },
  })
  const q = { cwd, parentId: 'captain', runId: 'outcome-no-changes' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'outcome-no-changes',
        tickets: [
          { id: 'ro-check', title: 'Read-only check', kind: 'review', agent: 'reviewer' },
          { id: 'verify-ok', title: 'Verifier no changes', agent: 'verifier', depends_on: ['ro-check'] },
          { id: 'after-verify', title: 'Downstream after verifier', agent: 'implementer', depends_on: ['verify-ok'] },
          { id: 'code-no-changes', title: 'Coding declares no_changes', agent: 'implementer' },
          { id: 'verify-dirty', title: 'Verifier dirty no_changes', agent: 'verifier' },
        ],
      },
    })

    const snap = await until(async () => {
      const s = await co.status(q)
      const byId = new Map(s.tickets.map((x) => [x.id, x]))
      return (
        byId.get('after-verify').status === 'INTEGRATED' &&
        byId.get('code-no-changes').status === 'NEEDS_ATTENTION' &&
        byId.get('verify-dirty').status === 'NEEDS_ATTENTION' &&
        s.pendingNotifications === 0 &&
        s
      )
    }, 'no_changes scenarios settled')

    const byId = new Map(snap.tickets.map((x) => [x.id, x]))
    assert.equal(byId.get('ro-check').status, 'INTEGRATED')
    assert.equal(byId.get('ro-check').workerOutcome, 'no_changes')
    assert.equal(byId.get('ro-check').landedSha, seedSha)

    assert.equal(byId.get('verify-ok').status, 'INTEGRATED')
    assert.equal(byId.get('verify-ok').workerOutcome, 'no_changes')
    assert.equal(byId.get('verify-ok').landedSha, seedSha)

    // report.md artifacts persisted for both read-only and verifier no_changes
    const roArt = snap.artifacts.find((a) => a.ticketId === 'ro-check' && a.name === READ_ONLY_REPORT_ARTIFACT)
    const verArt = snap.artifacts.find((a) => a.ticketId === 'verify-ok' && a.name === READ_ONLY_REPORT_ARTIFACT)
    assert.ok(roArt, 'read-only no_changes persists report.md')
    assert.ok(verArt, 'verifier no_changes persists report.md')

    // Coding ticket declaring no_changes is flagged as NEEDS_ATTENTION with report saved
    const codeNo = byId.get('code-no-changes')
    assert.equal(codeNo.status, 'NEEDS_ATTENTION')
    assert.equal(codeNo.workerOutcome, 'no_changes')
    assert.match(codeNo.message, /Code ticket declared no_changes/)
    assert.match(codeNo.workerReport.text, /无需修改代码/)
    assert.ok(notices.some((n) => /\[执行异常 \| outcome=no_changes\]/.test(n.text) && n.text.includes('code-no-changes')))

    // Verifier leaving dirty files fails with clear diagnostic + report saved
    const verDirty = byId.get('verify-dirty')
    assert.equal(verDirty.status, 'NEEDS_ATTENTION')
    assert.match(verDirty.message, /uncommitted changes/)
    assert.match(verDirty.workerReport.text, /Passed with leftover/)

    // Read-only prompt includes outcome protocol
    assert.match(prompts.get('ro-check'), /DAG-Outcome: <no_changes\|done\|failed\|blocked>/)
  } finally {
    await co.close()
  }
})

test('failed (REJECTED) and blocked (BLOCKED) stay independent, block downstream, do not auto-retry, notify captain, and support dag_retry and dag_add', { timeout: timeout(120000) }, async (t) => {
  const { cwd } = await createRepo(t)
  const notices = []
  const attempts = new Map()
  const catalog = new RunCatalog()
  const co = new Coordinator({
    autoCleanup: false,
    retryDelayMs: 50,
    maxAutoRetries: 2,
    agents: defaultAgents,
    notify: async (n) => {
      notices.push(n)
      return true
    },
    rememberRun: (...args) => catalog.remember(...args),
    launch: async (job) => {
      attempts.set(job.ticketId, (attempts.get(job.ticketId) ?? 0) + 1)
      return {
        dispose: async () => {},
        result: (async () => {
          if (job.ticketId === 'impl') {
            await commitStamped(job)
            return { ok: true, detail: 'Initial impl.\nDAG-Outcome: done' }
          }
          if (job.ticketId === 'verify') {
            if (job.attempt === 1) {
              // Include "TIMEOUT" in text to prove REJECTED never triggers transient auto-retry!
              return {
                ok: true,
                detail: [
                  '## 总结',
                  '登录页提交超时（TIMEOUT），验收未通过。',
                  '',
                  '| 状态 | 事项 | 说明 |',
                  '| --- | --- | --- |',
                  '| ❌ 未完成 | 登录流程 | 请求超时 |',
                  '',
                  'DAG-Outcome: failed — 登录页提交超时，验收未通过',
                ].join('\n'),
              }
            }
            return { ok: true, detail: '复测全部通过。\nDAG-Outcome: no_changes' }
          }
          if (job.ticketId === 'deploy-prep') {
            if (job.attempt === 1) {
              return {
                ok: true,
                detail: JSON.stringify({
                  outcome: 'blocked',
                  reason: '缺少 staging 凭证（RATE_LIMIT 模拟）',
                  summary: 'Blocked waiting for staging credentials',
                }),
              }
            }
            await commitStamped(job)
            return { ok: true, detail: JSON.stringify({ outcome: 'done', summary: 'Unblocked and committed.' }) }
          }
          if (job.ticketId === 'fix-login') {
            await commitStamped(job, 'fix.txt', 'fixed\n')
            return { ok: true, detail: 'Fixed timeout.\nDAG-Outcome: done' }
          }
          await commitStamped(job)
          return { ok: true, detail: 'Downstream done.\nDAG-Outcome: done' }
        })(),
      }
    },
  })
  const q = { cwd, parentId: 'captain', runId: 'outcome-reject-block' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'outcome-reject-block',
        tickets: [
          { id: 'impl', title: 'Impl', agent: 'implementer' },
          { id: 'verify', title: 'Acceptance', agent: 'verifier', depends_on: ['impl'] },
          { id: 'release', title: 'Release after verify', agent: 'implementer', depends_on: ['verify'] },
          { id: 'deploy-prep', title: 'Blocked task', agent: 'implementer' },
          { id: 'after-block', title: 'Blocked downstream', agent: 'implementer', depends_on: ['deploy-prep'] },
        ],
      },
    })

    const stuck = await until(async () => {
      const s = await co.status(q)
      const byId = new Map(s.tickets.map((x) => [x.id, x]))
      return (
        byId.get('verify').status === 'REJECTED' &&
        byId.get('deploy-prep').status === 'BLOCKED' &&
        s.pendingNotifications === 0 &&
        s
      )
    }, 'verify REJECTED and deploy-prep BLOCKED')

    // Wait briefly to confirm zero automatic retries happen
    await sleep(200)
    assert.equal(attempts.get('verify'), 1, 'REJECTED must not auto-retry')
    assert.equal(attempts.get('deploy-prep'), 1, 'BLOCKED must not auto-retry')
    assert.equal(attempts.get('release') ?? 0, 0, 'downstream of REJECTED stays blocked')
    assert.equal(attempts.get('after-block') ?? 0, 0, 'downstream of BLOCKED stays blocked')

    assert.equal(stuck.complete, false)
    assert.equal(stuck.counts.REJECTED, 1)
    assert.equal(stuck.counts.BLOCKED, 1)
    assert.equal(stuck.runDiagnosis?.kind, 'blocked')
    const diagIds = stuck.runDiagnosis.roots.map((r) => r.id).sort()
    assert.deepEqual(diagIds, ['deploy-prep', 'verify'])

    const byId = new Map(stuck.tickets.map((x) => [x.id, x]))
    assert.equal(byId.get('verify').workerOutcome, 'failed')
    assert.equal(byId.get('verify').workerReport.reason, '登录页提交超时，验收未通过')
    assert.equal(byId.get('deploy-prep').workerOutcome, 'blocked')
    assert.equal(byId.get('deploy-prep').workerReport.reason, '缺少 staging 凭证（RATE_LIMIT 模拟）')
    assert.equal(byId.get('release').status, 'PENDING')
    assert.equal(byId.get('after-block').status, 'PENDING')

    // Captain notifications clearly distinguish rejected vs blocked with reason summary
    assert.ok(
      notices.some((n) => /\[验收未通过 \| outcome=failed\]/.test(n.text) && n.text.includes('登录页提交超时')),
      'captain receives rejection notice with reason',
    )
    assert.ok(
      notices.some((n) => /\[工单受阻 \| outcome=blocked\]/.test(n.text) && n.text.includes('缺少 staging 凭证')),
      'captain receives blocked notice with reason',
    )

    // Cold dashboard read exposes REJECTED, BLOCKED, counts, and reports
    const cold = catalog.read({ maxWorkers: 16, runs: new Map() }, null).selected
    assert.equal(cold.complete, false)
    assert.equal(cold.counts.REJECTED, 1)
    assert.equal(cold.counts.BLOCKED, 1)
    assert.equal(cold.tickets.find((x) => x.id === 'verify').workerReport.outcome, 'failed')
    assert.equal(cold.tickets.find((x) => x.id === 'deploy-prep').workerReport.outcome, 'blocked')

    // Captain can append a fix ticket via dag_add, and retry REJECTED & BLOCKED tickets via dag_retry
    await co.add({
      ...q,
      tickets: [{ id: 'fix-login', title: 'Fix login timeout', agent: 'implementer', depends_on: ['impl'] }],
    })
    await until(async () => (await co.status(q)).tickets.find((x) => x.id === 'fix-login')?.status === 'INTEGRATED', 'fix lands')

    await co.retry({ ...q, id: 'verify' })
    await co.retry({ ...q, id: 'deploy-prep' })

    const done = await until(async () => {
      const s = await co.status(q)
      return s.complete && s
    }, 'run completes after dag_add and dag_retry')

    const finalVerify = done.tickets.find((x) => x.id === 'verify')
    assert.equal(finalVerify.status, 'INTEGRATED')
    assert.equal(finalVerify.attempt, 2)
    assert.equal(finalVerify.workerOutcome, 'no_changes')
    assert.equal(finalVerify.previousWorkerReports[0].attempt, 1)
    assert.equal(finalVerify.previousWorkerReports[0].outcome, 'failed')

    const finalBlocked = done.tickets.find((x) => x.id === 'deploy-prep')
    assert.equal(finalBlocked.status, 'INTEGRATED')
    assert.equal(finalBlocked.attempt, 2)
    assert.equal(finalBlocked.previousWorkerReports[0].outcome, 'blocked')
  } finally {
    await co.close()
  }
})

test('all failure paths persist worker reports: non-ok exit, thrown error, dag_stop, and interrupted delivery', { timeout: timeout(120000) }, async (t) => {
  const { cwd } = await createRepo(t)
  let releaseStop
  const stopStarted = new Promise((r) => {
    releaseStop = r
  })
  let stopWaitResolve
  const stopWait = new Promise((r) => {
    stopWaitResolve = r
  })
  const co = new Coordinator({
    autoCleanup: false,
    retryDelayMs: 20,
    maxAutoRetries: 1,
    workerStopTimeoutMs: 500,
    notify: async () => true,
    launch: async (job) => {
      if (job.ticketId === 'non-ok') {
        return {
          dispose: async () => {},
          result: Promise.resolve({ ok: false, detail: 'error — model returned empty response' }),
        }
      }
      if (job.ticketId === 'throws') {
        return {
          dispose: async () => {},
          result: Promise.reject(new Error('Fatal worker crash during setup')),
        }
      }
      if (job.ticketId === 'interrupted') {
        return {
          dispose: async () => {},
          result: Promise.reject(Object.assign(new Error('TRANSPORT stream closed unexpectedly'), { code: 'TRANSPORT' })),
        }
      }
      // stopped
      releaseStop()
      return {
        dispose: async () => {
          stopWaitResolve({ ok: false, detail: 'aborted — stopped' })
        },
        result: stopWait,
      }
    },
  })
  const q = { cwd, parentId: 'captain', runId: 'outcome-failures' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'outcome-failures',
        tickets: [
          { id: 'non-ok', title: 'Non-ok result' },
          { id: 'throws', title: 'Thrown exception' },
          { id: 'interrupted', title: 'Interrupted delivery' },
          { id: 'stopped', title: 'Stopped ticket' },
        ],
      },
    })

    await stopStarted
    await co.stop({ ...q, id: 'stopped' })

    const snap = await until(async () => {
      const s = await co.status(q)
      return s.tickets.every((x) => x.status === 'NEEDS_ATTENTION') && s
    }, 'all failure tickets settled in NEEDS_ATTENTION')

    const byId = new Map(snap.tickets.map((x) => [x.id, x]))

    assert.ok(byId.get('non-ok').workerReport)
    assert.match(byId.get('non-ok').workerReport.text, /model returned empty response/)

    assert.ok(byId.get('throws').workerReport)
    assert.match(byId.get('throws').workerReport.text, /Fatal worker crash during setup/)

    assert.ok(byId.get('stopped').workerReport)
    assert.match(byId.get('stopped').workerReport.text, /Worker stopped/)

    const intr = byId.get('interrupted')
    assert.equal(intr.attempt, 2, 'interrupted retried once then settled')
    assert.ok(intr.workerReport)
    assert.match(intr.workerReport.text, /TRANSPORT stream closed/)
    assert.equal(intr.previousWorkerReports.length, 1, 'first interrupted attempt report preserved in history')
    assert.match(intr.previousWorkerReports[0].text, /TRANSPORT stream closed/)
  } finally {
    await co.close()
  }
})

test('historical 7-status ledgers remain readable via readLedger and migrate seamlessly in RunStore', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dag-legacy-ledger-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'state.sqlite')

  const manifest = normalizeManifest({
    spec_id: 'legacy-run',
    tickets: [
      { id: 'T1', title: 'Done legacy ticket' },
      { id: 'T2', title: 'Running legacy ticket', depends_on: ['T1'] },
    ],
  })

  // Create a historical pre-outcome SQLite ledger with only the old 7 statuses and no cleanup columns
  const raw = new DatabaseSync(file)
  raw.exec(`
    CREATE TABLE run (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), runId TEXT NOT NULL,
      repo TEXT NOT NULL, ref TEXT NOT NULL, baseSha TEXT NOT NULL,
      manifest TEXT NOT NULL, parentId TEXT NOT NULL, policyHash TEXT NOT NULL, tipSha TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('staged', 'active', 'paused', 'cancelled')), diagnostic TEXT
    );
    CREATE TABLE tickets (
      id TEXT PRIMARY KEY, definition TEXT NOT NULL, position INTEGER NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('PENDING','RUNNING','SUBMITTED','PUBLISHING','INTEGRATED','NEEDS_ATTENTION','CANCELLED')),
      attempt INTEGER NOT NULL DEFAULT 0, lease TEXT, baseSha TEXT, sourceSha TEXT, landedSha TEXT,
      childId TEXT, path TEXT, branch TEXT, message TEXT,
      retryAt INTEGER NOT NULL DEFAULT 0 CHECK(retryAt >= 0), autoRetries INTEGER NOT NULL DEFAULT 0 CHECK(autoRetries >= 0)
    );
    CREATE TABLE dependencies (
      ticketId TEXT NOT NULL REFERENCES tickets(id), upstream TEXT NOT NULL REFERENCES tickets(id),
      PRIMARY KEY(ticketId, upstream)
    );
    CREATE TABLE events (
      id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, ticketId TEXT, attempt INTEGER,
      message TEXT NOT NULL, details TEXT NOT NULL, createdAt INTEGER NOT NULL
    );
    CREATE TABLE outbox (
      eventId TEXT PRIMARY KEY REFERENCES events(id), parentId TEXT NOT NULL, acknowledgedAt INTEGER
    );
  `)
  raw
    .prepare('INSERT INTO run VALUES (1,?,?,?,?,?,?,?,?,?,NULL)')
    .run(
      'legacy-run',
      JSON.stringify({ root: dir, commonDir: join(dir, '.git') }),
      'refs/heads/integration/legacy-run',
      'base-sha',
      JSON.stringify(manifest),
      'captain',
      'policy-hash',
      'landed-1',
      'active',
    )
  raw
    .prepare(
      "INSERT INTO tickets(id,definition,position,status,attempt,lease,baseSha,sourceSha,landedSha,childId,path,branch,message) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run('T1', JSON.stringify(manifest.tickets[0]), 0, 'INTEGRATED', 1, 'lease-1', 'base-sha', 'src-1', 'landed-1', 'child-1', '/w/1', 'ticket/legacy-run/1', 'T1 integrated')
  raw
    .prepare(
      "INSERT INTO tickets(id,definition,position,status,attempt,lease,baseSha,sourceSha,landedSha,childId,path,branch,message) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run('T2', JSON.stringify(manifest.tickets[1]), 1, 'RUNNING', 1, 'lease-2', 'landed-1', null, null, 'child-2', '/w/2', 'ticket/legacy-run/2', null)
  raw.prepare('INSERT INTO dependencies VALUES (?,?)').run('T2', 'T1')
  raw
    .prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?)')
    .run('ev-start', 'run_started', null, null, 'Run started', JSON.stringify({ mode: 'active' }), 1000)
  // Legacy worker_report event (no outcome, no reason, no lease)
  raw
    .prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?)')
    .run(
      'ev-rep',
      'worker_report',
      'T1',
      1,
      'Worker handoff report recorded',
      JSON.stringify({
        version: 1,
        text: 'Legacy report text.',
        structured: null,
        truncated: false,
        runId: 'legacy-run',
        ticketId: 'T1',
        attempt: 1,
        childId: 'child-1',
        sourceSha: 'src-1',
      }),
      1500,
    )
  raw.close()

  // 1. Cold read-only dashboard reads the unmigrated historical ledger cleanly
  const entry = { runId: 'legacy-run', parentId: 'captain' }
  const coldBefore = readLedger(file, entry, true, 16)
  assert.equal(coldBefore.complete, false)
  assert.equal(coldBefore.tickets[0].status, 'INTEGRATED')
  assert.equal(coldBefore.tickets[0].workerReport.text, 'Legacy report text.')
  assert.equal(coldBefore.tickets[0].workerReport.outcome, null)
  assert.equal(coldBefore.tickets[0].workerOutcome, null)

  // 2. Opening with RunStore migrates CHECK constraint in place without losing data or breaking FKs
  const store = new RunStore(file)
  try {
    assert.equal(store.get('T1').status, 'INTEGRATED')
    assert.equal(store.get('T2').status, 'RUNNING')
    assert.equal(
      store.recordOutcome('T2', 'lease-2', {
        attempt: 1,
        childId: 'child-2',
        status: 'REJECTED',
        outcome: 'failed',
        reason: 'Regression detected',
        message: 'Acceptance failed: Regression detected',
        detail: 'Regression detected\nDAG-Outcome: failed',
      }),
      true,
    )
    assert.equal(store.get('T2').status, 'REJECTED')
    assert.equal(store.allResolved(), false)
    assert.equal(store.retry('T2'), true)
    assert.equal(store.get('T2').status, 'PENDING')

    const coldAfter = readLedger(file, entry, true, 16)
    assert.equal(coldAfter.tickets[1].previousWorkerReports[0].outcome, 'failed')
  } finally {
    store.close()
  }
})

test('auto read-only execution, fail-closed invalid DAG-Outcome, screenshot coding tightening, verifier no_changes writeback, and dag_retry baseline refresh', { timeout: timeout(240000) }, async (t) => {
  const { cwd } = await createRepo(t)
  const seedSha = await git(cwd, 'rev-parse', 'main')
  const notices = []
  const writebackCalls = []
  const observed = new Map()
  let ledgerFile

  const agents = {
    ...defaultAgents,
    frontend: {
      name: '前端',
      instructions: 'Implement UI, capture a real screenshot, and inspect it with read_image.',
    },
  }

  const co = new Coordinator({
    autoCleanup: false,
    retryDelayMs: 30,
    maxAutoRetries: 2,
    trackerWriteback: 'comment',
    writeback: async (payload) => {
      writebackCalls.push(payload)
      return { status: 'commented', target: payload.source.repo + '#' + payload.source.number }
    },
    agents,
    notify: async (n) => {
      notices.push(n)
      return true
    },
    rememberRun: (f) => {
      ledgerFile = f
    },
    launch: async (job) => {
      const hasFix = existsSync(join(job.cwd, 'fix-1.txt'))
      observed.set(job.ticketId + '#' + job.attempt, {
        cwd: job.cwd,
        branch: job.branch,
        baseSha: job.baseSha,
        readOnly: Boolean(job.readOnly),
        hasFix,
      })
      return {
        dispose: async () => {},
        result: (async () => {
          if (job.ticketId === 'auto-rev') {
            if (job.attempt === 1) {
              // Explicit invalid outcome with TIMEOUT keyword must fail-closed without auto-retry!
              return {
                ok: true,
                detail: '## 审查报告\n暂未发现阻塞（TIMEOUT 文本验证禁止自动重试）。\n\nDAG-Outcome: looks_good',
              }
            }
            return {
              ok: true,
              detail: '## 审查报告\n已确认 fix-1.txt 合入。\n\nDAG-Outcome: no_changes',
            }
          }
          if (job.ticketId === 'ver-import') {
            if (job.attempt === 1) {
              // Commitless non-read-only ticket with invalid outcome must fail-closed without auto-retry!
              return {
                ok: true,
                detail: '## 验收结论\n模拟 RATE_LIMIT 字样但写了非法结果。\n\nDAG-Outcome: LGTM',
              }
            }
            return {
              ok: true,
              detail: '## 验收结论\n在快进后的最新基线上验收通过。\n\nDAG-Outcome: no_changes',
            }
          }
          if (job.ticketId === 'ui-shot') {
            if (job.attempt === 1) {
              return {
                ok: true,
                detail: '## 总结\n虽指令含 screenshot/read_image，但代码票不得以 no_changes 免提交。\n\nDAG-Outcome: no_changes',
              }
            }
            await commitStamped(job, 'ui-shot.txt', 'ui\n')
            return { ok: true, detail: 'Committed UI.\nDAG-Outcome: done' }
          }
          if (job.ticketId === 'iso-code') {
            if (job.attempt === 1) {
              return { ok: true, detail: 'Need fix-1 first.\nDAG-Outcome: failed' }
            }
            await commitStamped(job, 'iso.txt', 'iso\n')
            return { ok: true, detail: 'Committed on refreshed isolated base.\nDAG-Outcome: done' }
          }
          if (job.ticketId === 'dirty-code') {
            if (job.attempt === 1) {
              await writeFile(join(job.cwd, 'wip.txt'), 'uncommitted-work\n')
              return { ok: false, detail: 'interrupted with local edits' }
            }
            const preserved = await readFile(join(job.cwd, 'wip.txt'), 'utf8')
            await commitStamped(job, 'wip.txt', preserved + 'completed\n')
            return { ok: true, detail: 'Finished preserved dirty worktree.\nDAG-Outcome: done' }
          }
          // fix-1
          await commitStamped(job, 'fix-1.txt', 'repair\n')
          return { ok: true, detail: 'Landed fix-1.\nDAG-Outcome: done' }
        })(),
      }
    },
  })

  const q = { cwd, parentId: 'captain', runId: 'closure-e2e' }
  try {
    await co.start({
      ...q,
      manifest: {
        spec_id: 'closure-e2e',
        tickets: [
          { id: 'auto-rev', title: 'Auto inferred reviewer (no kind)', agent: 'reviewer' },
          {
            id: 'ver-import',
            title: 'Imported verifier',
            agent: 'verifier',
            source: { kind: 'github', repo: 'acme/app', number: 77 },
          },
          { id: 'ui-shot', title: 'Frontend with screenshot instructions', agent: 'frontend' },
          { id: 'iso-code', title: 'Isolated retry target', agent: 'implementer' },
          { id: 'dirty-code', title: 'Dirty in-place retry target', agent: 'implementer' },
        ],
      },
    })

    const phase1 = await until(async () => {
      const s = await co.status(q)
      const byId = new Map(s.tickets.map((x) => [x.id, x]))
      return (
        byId.get('auto-rev').status === 'NEEDS_ATTENTION' &&
        byId.get('ver-import').status === 'NEEDS_ATTENTION' &&
        byId.get('ui-shot').status === 'NEEDS_ATTENTION' &&
        byId.get('iso-code').status === 'REJECTED' &&
        byId.get('dirty-code').status === 'NEEDS_ATTENTION' &&
        s.pendingNotifications === 0 &&
        s
      )
    }, 'phase 1 tickets settled')

    await sleep(180)
    const p1 = new Map(phase1.tickets.map((x) => [x.id, x]))

    // 1. Auto-inferred reviewer ran as read-only probe, failed closed on invalid outcome, released probe, preserved report & rawOutcome
    const rev1 = p1.get('auto-rev')
    assert.equal(rev1.kind, 'review')
    assert.equal(rev1.kindInferred, true)
    assert.equal(rev1.readOnly, true)
    assert.equal(rev1.attempt, 1, 'invalid read-only outcome must not auto-retry')
    assert.equal(observed.get('auto-rev#1').readOnly, true)
    assert.equal(observed.get('auto-rev#1').branch, null)
    assert.equal(existsSync(observed.get('auto-rev#1').cwd), false, 'probe released cleanly on invalid outcome')
    assert.equal(rev1.workerReport?.invalidOutcome, 'looks_good')
    assert.match(rev1.workerReport?.text ?? '', /暂未发现阻塞/)
    assert.match(rev1.message, /looks_good/)
    assert.ok(notices.some((n) => n.text.includes('auto-rev') && n.text.includes('looks_good')))

    // 2. Commitless verifier failed closed on invalid outcome without auto-retry
    const ver1 = p1.get('ver-import')
    assert.equal(ver1.attempt, 1, 'invalid commitless outcome must not auto-retry')
    assert.equal(ver1.workerReport?.invalidOutcome, 'LGTM')
    assert.match(ver1.message, /LGTM/)
    assert.ok(notices.some((n) => n.text.includes('ver-import') && n.text.includes('LGTM')))

    // 3. Frontend ticket with screenshot/read_image instructions was blocked from no_changes completion
    const ui1 = p1.get('ui-shot')
    assert.equal(ui1.status, 'NEEDS_ATTENTION')
    assert.match(ui1.message, /Code ticket declared no_changes/)

    // 4. Append fix-1 and wait for it to integrate so run.tipSha advances past seedSha
    await co.add({
      ...q,
      tickets: [{ id: 'fix-1', title: 'Land fix-1', agent: 'implementer' }],
    })
    const afterFix = await until(async () => {
      const s = await co.status(q)
      return s.tickets.find((x) => x.id === 'fix-1')?.status === 'INTEGRATED' && s
    }, 'fix-1 integrated')
    const fixTipSha = afterFix.verifiedSha
    assert.notEqual(fixTipSha, seedSha)

    // 5. Retry all 5 tickets: read-only, clean uncommitted in-place (ver-import & ui-shot), isolated, and dirty in-place!
    await co.retry({ ...q, id: 'auto-rev' })
    await co.retry({ ...q, id: 'ver-import' })
    await co.retry({ ...q, id: 'ui-shot' })
    await co.retry({ ...q, id: 'iso-code', isolated: true })
    await co.retry({ ...q, id: 'dirty-code' })

    const done = await until(async () => {
      const s = await co.status(q)
      return s.complete && s
    }, 'all retried tickets complete')

    // Read-only retry refreshed baseSha to fixTipSha, saw fix-1.txt, and persisted report.md
    assert.equal(observed.get('auto-rev#2').baseSha, fixTipSha)
    assert.equal(observed.get('auto-rev#2').hasFix, true)
    assert.ok(done.artifacts.some((a) => a.ticketId === 'auto-rev' && a.name === READ_ONLY_REPORT_ARTIFACT))

    // Clean uncommitted worktrees (ver-import & ui-shot) fast-forwarded to fixTipSha on in-place retry!
    assert.equal(observed.get('ver-import#2').cwd, observed.get('ver-import#1').cwd)
    assert.equal(observed.get('ver-import#2').baseSha, fixTipSha)
    assert.equal(observed.get('ver-import#2').hasFix, true)
    assert.equal(observed.get('ui-shot#2').baseSha, fixTipSha)
    assert.equal(observed.get('ui-shot#2').hasFix, true)

    // Isolated retry refreshed baseSha to fixTipSha in a new worktree
    assert.notEqual(observed.get('iso-code#2').cwd, observed.get('iso-code#1').cwd)
    assert.equal(observed.get('iso-code#2').baseSha, fixTipSha)
    assert.equal(observed.get('iso-code#2').hasFix, true)

    // Dirty in-place retry preserved original seedSha base and uncommitted wip.txt!
    assert.equal(observed.get('dirty-code#2').cwd, observed.get('dirty-code#1').cwd)
    assert.equal(observed.get('dirty-code#2').baseSha, seedSha)
    assert.equal(observed.get('dirty-code#2').hasFix, false)

    // Imported verifier completing via completeNoChanges triggered tracker writeback!
    const liveRun = co.runs.get(ledgerFile)
    if (liveRun?.writebacks) await liveRun.writebacks
    assert.equal(writebackCalls.length, 1)
    assert.equal(writebackCalls[0].source.number, 77)
    assert.equal(writebackCalls[0].landedSha, fixTipSha)
    assert.ok(liveRun.db.events().some((e) => e.ticketId === 'ver-import' && e.type === 'writeback_done'))
  } finally {
    await co.close()
  }
})

test('pre-launch failures never fabricate worker_report and finalVerifier failures/stops stay isolated from outcome parsing', { timeout: timeout(180000) }, async (t) => {
  const { cwd } = await createRepo(t)
  let launches = 0
  let stopEnteredResolve
  const stopEntered = new Promise((r) => {
    stopEnteredResolve = r
  })
  let releaseStopWorker
  const holdStopWorker = new Promise((r) => {
    releaseStopWorker = r
  })

  const co = new Coordinator({
    autoCleanup: false,
    requireApproval: true,
    workerStopTimeoutMs: 500,
    notify: async () => true,
    launch: async (job) => {
      launches++
      if (!job.finalVerifier) {
        return {
          dispose: async () => {},
          result: commitStamped(job).then(() => ({ ok: true, detail: 'Implemented A\nDAG-Outcome: done' })),
        }
      }
      if (job.attempt === 1) {
        return {
          dispose: async () => {},
          result: Promise.resolve({ ok: false, detail: '## 终验异常\nDAG-Outcome: failed — must not leak' }),
        }
      }
      stopEnteredResolve()
      return {
        dispose: async () => {
          releaseStopWorker({ ok: false, detail: 'DAG-Outcome: blocked — stopped verifier' })
        },
        result: holdStopWorker,
      }
    },
  })

  // 1A. Pre-launch ledger failure + resume reconciliation must never fabricate a worker_report
  const preQ = { cwd, parentId: 'captain', runId: 'prelaunch-no-fake-report' }
  const finalQ = { cwd, parentId: 'captain', runId: 'final-verifier-isolated' }
  try {
    const stagedPre = await co.start({
      ...preQ,
      manifest: { spec_id: preQ.runId, tickets: [{ id: 'P', title: 'Pre-launch failure ticket' }] },
    })
    const preRun = [...co.runs.values()].find((r) => r.db.meta().runId === preQ.runId)
    const origRecordDispatch = preRun.db.recordDispatch
    let failPreOnce = true
    preRun.db.recordDispatch = (...args) => {
      if (failPreOnce) {
        failPreOnce = false
        throw new Error('SQLITE_FULL prelaunch')
      }
      return origRecordDispatch.apply(preRun.db, args)
    }
    await co.approve(preRun.file, [], { revision: stagedPre.revision })
    const preFailed = await until(async () => {
      const s = await co.status(preQ)
      return s.tickets[0].status === 'NEEDS_ATTENTION' && s
    }, 'pre-launch failure moved directly to NEEDS_ATTENTION')
    assert.equal(launches, 0, 'worker was never launched')
    assert.equal(preFailed.tickets[0].workerReport, null, 'pre-launch error must not fabricate workerReport')
    assert.equal(preRun.db.workerReports().size, 0, 'no worker_report event written on pre-launch error')

    // 1B. finalVerifier failure and dag_stop bypass recordOutcome, worker_report, and parseWorkerOutcome
    const stagedFinal = await co.start({
      ...finalQ,
      manifest: prepareFinalPlan({
        spec_id: finalQ.runId,
        tickets: [{ id: 'A', title: 'Work A', acceptance: ['A.txt exists'] }],
      }),
    })
    const finalRun = [...co.runs.values()].find((r) => r.db.meta().runId === finalQ.runId)
    const finalOutcomeCalls = []
    const origRecordOutcome = finalRun.db.recordOutcome.bind(finalRun.db)
    const origRecordWorkerReport = finalRun.db.recordWorkerReport.bind(finalRun.db)
    finalRun.db.recordOutcome = (id, ...rest) => {
      finalOutcomeCalls.push(['recordOutcome', id])
      return origRecordOutcome(id, ...rest)
    }
    finalRun.db.recordWorkerReport = (id, ...rest) => {
      finalOutcomeCalls.push(['recordWorkerReport', id])
      return origRecordWorkerReport(id, ...rest)
    }

    await co.approve(finalRun.file, [], { revision: stagedFinal.revision })
    const finalFail1 = await until(async () => {
      const s = await co.status(finalQ)
      const fv = s.tickets.find((x) => x.id === 'final-verify')
      return fv?.status === 'NEEDS_ATTENTION' && s
    }, 'final-verify attempt 1 settled in NEEDS_ATTENTION')
    const fv1 = finalFail1.tickets.find((x) => x.id === 'final-verify')
    assert.equal(fv1.status, 'NEEDS_ATTENTION', 'finalVerifier never maps DAG-Outcome: failed to REJECTED')
    assert.equal(fv1.workerOutcome ?? null, null)
    assert.equal(fv1.workerReport, null)
    assert.equal(finalRun.db.workerReports().has('final-verify'), false)
    assert.deepEqual(
      finalOutcomeCalls.filter(([, id]) => id === 'final-verify'),
      [],
      'finalVerifier failure must not call recordOutcome or recordWorkerReport',
    )

    await co.retry({ ...finalQ, id: 'final-verify' })
    await stopEntered
    await co.stop({ ...finalQ, id: 'final-verify' })
    await until(() => !finalRun.work.has('final-verify'), 'stopped final-verify released runner')
    const finalFail2 = await co.status(finalQ)
    const fv2 = finalFail2.tickets.find((x) => x.id === 'final-verify')
    assert.equal(fv2.status, 'NEEDS_ATTENTION')
    assert.equal(fv2.workerReport, null)
    assert.equal(finalRun.db.workerReports().has('final-verify'), false)
    assert.deepEqual(finalOutcomeCalls.filter(([, id]) => id === 'final-verify'), [])
  } finally {
    releaseStopWorker?.({ ok: false })
    await co.close()
  }
})

test('overwriting run.db.move injects ledger faults across REJECTED, BLOCKED, and NEEDS_ATTENTION worker outcome transitions', { timeout: timeout(180000) }, async (t) => {
  const { cwd } = await createRepo(t)
  const unhandled = []
  const onUnhandled = (err) => unhandled.push(err)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const cases = [
    { runId: 'fault-rejected', target: 'REJECTED', reply: { ok: true, detail: '验收失败\nDAG-Outcome: failed — 接口 500' } },
    { runId: 'fault-blocked', target: 'BLOCKED', reply: { ok: true, detail: '环境受阻\nDAG-Outcome: blocked — 缺少密钥' } },
    { runId: 'fault-attention', target: 'NEEDS_ATTENTION', reply: { ok: false, detail: 'Worker crashed mid-step' } },
  ]
  const gates = new Map(cases.map((c) => [c.runId, Promise.withResolvers()]))

  const co = new Coordinator({
    autoCleanup: false,
    notify: async () => true,
    launch: async (job) => ({
      dispose: async () => {},
      result: (async () => {
        await gates.get(job.runId).promise
        if (job.attempt === 1) return cases.find((c) => c.runId === job.runId).reply
        await commitStamped(job)
        return { ok: true, detail: 'Fixed\nDAG-Outcome: done' }
      })(),
    }),
  })

  try {
    for (const c of cases) {
      const q = { cwd, parentId: 'captain', runId: c.runId }
      await co.start({
        ...q,
        manifest: { spec_id: c.runId, tickets: [{ id: 'T', title: c.runId }] },
      })
      const run = [...co.runs.values()].find((r) => r.db.meta().runId === c.runId)
      const origMove = run.db.move.bind(run.db)
      let tripped = false
      run.db.move = (...args) => {
        if (!tripped && args[3] === c.target) {
          tripped = true
          throw new Error('SQLITE_FULL on ' + c.target)
        }
        return origMove(...args)
      }
      gates.get(c.runId).resolve()

      const held = await until(async () => {
        const s = await co.status(q)
        return s.mode === 'paused' && !run.work.has('T') && s
      }, 'held ' + c.runId)
      assert.equal(tripped, true, 'run.db.move intercepted ' + c.target)
      assert.match(held.diagnostic, new RegExp('SQLITE_FULL on ' + c.target))
      assert.equal(run.db.get('T').status, 'RUNNING', 'failed move rolled back status change for ' + c.target)
      assert.equal(run.db.workerReports().size, 0, 'failed move rolled back worker_report in transaction for ' + c.target)

      run.db.move = origMove
      const resumed = await co.resume(q)
      assert.equal(resumed.tickets[0].status, 'NEEDS_ATTENTION')
      assert.equal(resumed.tickets[0].workerReport, null, 'resume reconciliation does not fabricate worker_report')
      await co.retry({ ...q, id: 'T' })
      await until(async () => (await co.status(q)).complete, 'recovered ' + c.runId)
    }
    await sleep(150)
    assert.deepEqual(unhandled, [])
  } finally {
    for (const g of gates.values()) g.resolve()
    await co.close()
  }
})
