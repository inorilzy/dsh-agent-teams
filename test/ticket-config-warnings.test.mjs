import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ticketConfigWarnings } from '../src/selection.mjs'

test('ticketConfigWarnings returns empty array for empty or non-array inputs', () => {
  assert.deepEqual(ticketConfigWarnings([]), [])
  assert.deepEqual(ticketConfigWarnings(null), [])
  assert.deepEqual(ticketConfigWarnings(undefined), [])
})

test('Heuristic A warns on EN no-change and diagnostic-only phrases on code tickets', () => {
  const cases = [
    { id: 'en-1', agent: 'implementer', title: 'Check cluster', prompt: 'Run health checks. No changes expected.' },
    { id: 'en-2', agent: 'implementer', title: 'Smoke probe', prompt: 'Verify build with no code changes.' },
    { id: 'en-3', agent: 'debugger', title: 'Investigate', prompt: 'Report DAG-Outcome: no_changes after collecting logs.' },
    { id: 'en-4', agent: 'implementer', title: 'Audit', prompt: 'Run test suite and do not edit any files.' },
    { id: 'en-5', agent: 'implementer', title: 'Probe', prompt: 'Collect metrics; do not modify code or commit.' },
    { id: 'en-6', agent: 'implementer', title: 'Check', prompt: 'Inspect failure and do not commit.' },
    { id: 'en-7', agent: 'implementer', title: 'Read-only check', prompt: 'Inspect logs.' },
    { id: 'en-8', agent: 'implementer', title: 'Diagnostic-only run', prompt: 'Collect stack trace.' },
    { id: 'en-9', agent: 'implementer', title: 'Verify-only pass', prompt: 'Run smoke script.' },
    { id: 'en-10', agent: 'debugger', title: 'Reproduce-only', prompt: 'Reproduce crash in worktree.' },
    { id: 'en-11', agent: 'implementer', title: 'Inspect-only', prompt: 'Check environment variables.' },
    { id: 'en-12', agent: 'implementer', title: 'Trace', prompt: 'Reproduce issue without modifying any files.' },
    { id: 'en-13', agent: 'implementer', title: 'Trace', prompt: 'Run diagnostics without editing code.' },
    { id: 'en-14', agent: 'implementer', title: 'Trace', prompt: 'Run checks without changing the repository.' },
    { id: 'en-15', agent: 'implementer', title: 'Trace', prompt: 'Run script without committing.' },
    { id: 'en-16', agent: 'implementer', title: 'Trace', prompt: 'Do not change anything; report output.' },
    { id: 'en-17', agent: 'implementer', files: ['src/a.js'], title: 'Trace', prompt: 'Diagnostic run; no_changes.' },
  ]

  for (const ticket of cases) {
    const warnings = ticketConfigWarnings([ticket])
    assert.equal(warnings.length, 1, `expected 1 warning for ${ticket.id}`)
    assert.ok(warnings[0].startsWith(`${ticket.id}: `), `expected id prefix for ${ticket.id}`)
    assert.match(warnings[0], /NEEDS_ATTENTION/)
    assert.match(warnings[0], /read-only kind/)
    assert.match(warnings[0], /agent: "verifier"/)
    assert.match(warnings[0], /final_verifier: false/)
  }
})

test('Heuristic A warns on ZH no-change and diagnostic-only phrases on code tickets', () => {
  const cases = [
    { id: 'zh-1', agent: 'implementer', title: '排查构建', prompt: '运行构建命令，不修改仓库文件。' },
    { id: 'zh-2', agent: 'implementer', title: '检查脚本', prompt: '不改动代码，输出日志即可。' },
    { id: 'zh-3', agent: 'implementer', title: '检查配置', prompt: '不编辑文件，记录环境变量。' },
    { id: 'zh-4', agent: 'implementer', title: '执行测试', prompt: '运行脚本后不提交代码。' },
    { id: 'zh-5', agent: 'implementer', title: '日志收集', prompt: '排查失败原因，不要修改，直接汇报。' },
    { id: 'zh-6', agent: 'implementer', title: '日志收集', prompt: '收集崩溃信息，不要改动。' },
    { id: 'zh-7', agent: 'implementer', title: '运行检查', prompt: '跑完测试即可，不要提交。' },
    { id: 'zh-8', agent: 'debugger', title: '仅诊断问题', prompt: '输出错误堆栈。' },
    { id: 'zh-9', agent: 'debugger', title: '仅做诊断', prompt: '检查服务状态。' },
    { id: 'zh-10', agent: 'debugger', title: '仅排查原因', prompt: '查看失败日志。' },
    { id: 'zh-11', agent: 'implementer', title: '仅检查依赖', prompt: '确认版本一致。' },
    { id: 'zh-12', agent: 'implementer', title: '仅验证接口', prompt: '调用健康检查接口。' },
    { id: 'zh-13', agent: 'implementer', title: '仅验收流程', prompt: '走一遍端到端检查。' },
    { id: 'zh-14', agent: 'debugger', title: '仅复现缺陷', prompt: '触发一次超时错误。' },
    { id: 'zh-15', agent: 'implementer', title: '仅只读核对', prompt: '核对线上配置。' },
    { id: 'zh-16', agent: 'implementer', title: '仅分析性能', prompt: '采集火焰图。' },
    { id: 'zh-17', agent: 'implementer', title: '只读核查', prompt: '检查数据库 schema。' },
    { id: 'zh-18', agent: 'implementer', title: '健康检查', prompt: '无需改动，确认接口可达。' },
    { id: 'zh-19', agent: 'implementer', title: '运行脚本', prompt: '无需代码改动，直接回报结果。' },
    { id: 'zh-20', agent: 'implementer', title: '状态确认', prompt: '无需提交，输出检查结论。' },
    { id: 'zh-21', agent: 'implementer', title: '环境探测', prompt: '无仓库改动，只做排查。' },
  ]

  for (const ticket of cases) {
    const warnings = ticketConfigWarnings([ticket])
    assert.equal(warnings.length, 1, `expected 1 warning for ${ticket.id}`)
    assert.ok(warnings[0].startsWith(`${ticket.id}: `), `expected id prefix for ${ticket.id}`)
    assert.match(warnings[0], /NEEDS_ATTENTION/)
    assert.match(warnings[0], /agent: "verifier"/)
  }
})

test('Heuristic A takes precedence over Heuristic B and emits at most one warning per ticket', () => {
  const warnings = ticketConfigWarnings([
    {
      id: 'diag-empty',
      agent: 'implementer',
      title: 'Diagnostic-only check',
      prompt: 'Run tests with no code changes.',
    },
  ])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^diag-empty: .*NEEDS_ATTENTION/)
})

test('Heuristic B warns when an ordinary code ticket omits files, produces, and verify', () => {
  const warnings = ticketConfigWarnings([
    {
      id: 'impl-missing',
      agent: 'implementer',
      title: 'Add helper function',
      prompt: 'Implement helper and unit tests.',
    },
    {
      id: 'impl-empty-arrays',
      title: 'Refactor parser',
      prompt: 'Clean up token parsing.',
      files: ['   '],
      produces: [],
      verify: [],
    },
  ])

  assert.equal(warnings.length, 2)
  assert.match(warnings[0], /^impl-missing: .*no files, produces, or verify/)
  assert.match(warnings[0], /read-only kind/)
  assert.match(warnings[0], /agent: "verifier"/)
  assert.match(warnings[1], /^impl-empty-arrays: .*no files, produces, or verify/)
})

test('Properly configured code tickets with files, produces, or verify emit no warnings', () => {
  const warnings = ticketConfigWarnings([
    {
      id: 'with-files',
      agent: 'implementer',
      title: 'Implement feature',
      prompt: 'Update src/a.js with the new helper.',
      files: ['src/a.js'],
    },
    {
      id: 'with-produces',
      agent: 'architect',
      title: 'Generate schema artifact',
      prompt: 'Write schema artifact.',
      produces: ['schema.json'],
    },
    {
      id: 'with-verify',
      agent: 'debugger',
      title: 'Fix regression',
      prompt: 'Fix edge case in parser.',
      verify: ['unit'],
    },
  ])
  assert.deepEqual(warnings, [])
})

test('False-positive guards prevent warnings on ordinary scoped constraints in EN and ZH', () => {
  const warnings = ticketConfigWarnings([
    {
      id: 'fp-1',
      agent: 'implementer',
      title: 'Update widget',
      prompt: 'Edit src/a.js. Do not modify unrelated files and keep existing lockfile unchanged.',
      files: ['src/a.js'],
    },
    {
      id: 'fp-2',
      agent: 'implementer',
      title: 'Fix bug',
      prompt: 'Patch src/a.js. Do not edit lockfiles or package-lock.json, and do not commit secrets.',
      files: ['src/a.js'],
    },
    {
      id: 'fp-3',
      agent: 'implementer',
      title: 'Scoped change',
      prompt: 'Update handler without modifying unrelated files or editing lockfiles. No changes to package.json.',
      files: ['src/a.js'],
    },
    {
      id: 'fp-4',
      agent: 'implementer',
      title: 'Path guard',
      prompt: 'Only change src/a.js; do not modify files outside src/a.js and do not edit files under vendor/.',
      files: ['src/a.js'],
    },
    {
      id: 'fp-5',
      agent: 'implementer',
      title: 'TypeScript field',
      prompt: 'Mark windowId as readonly on the exported interface.',
      files: ['src/types.ts'],
    },
    {
      id: 'fp-6',
      agent: 'implementer',
      title: '中文范围约束',
      prompt: '修改 src/a.js，不要修改其他文件，不修改无关文件，不要改动 lockfile，不提交临时文件。',
      files: ['src/a.js'],
    },
  ])
  assert.deepEqual(warnings, [])
})

test('Read-only tickets, non-final verifiers, and finalVerifiers emit zero warnings', () => {
  const warnings = ticketConfigWarnings([
    { id: 'ro-review', kind: 'review', title: 'Read-only review', prompt: 'No changes.' },
    { id: 'ro-audit', kind: 'audit', title: '只读审计', prompt: '不修改仓库代码。' },
    { id: 'ro-explore', kind: 'explore', title: 'Explore codebase', prompt: 'Inspect-only.' },
    { id: 'ro-readonly', kind: 'readonly', title: 'Read-only check', prompt: 'Do not commit.' },
    { id: 'ro-hyphen', kind: 'read-only', title: 'Read-only check', prompt: 'Do not modify files.' },
    { id: 'ro-inferred-reviewer', agent: 'reviewer', title: '仅审查代码', prompt: '不修改任何文件。' },
    { id: 'ro-inferred-auditor', agent: 'auditor', title: 'Audit', prompt: 'No code changes.' },
    { id: 'ro-inferred-explorer', agent: 'explorer', title: 'Explore', prompt: 'Read-only.' },
    { id: 'verifier-non-final', agent: 'verifier', title: 'Diagnostic-only check', prompt: 'Run tests; no_changes.' },
    { id: 'verifier-final-camel', agent: 'implementer', finalVerifier: true, title: 'Verify-only', prompt: 'No changes.' },
    { id: 'verifier-final-snake', agent: 'implementer', final_verifier: true, title: '仅验收', prompt: '不提交。' },
  ])
  assert.deepEqual(warnings, [])
})

test('Explicit kind: "code" on a read-only preset is inspected as a code ticket', () => {
  const warnings = ticketConfigWarnings([
    {
      id: 'forced-code',
      agent: 'reviewer',
      kind: 'code',
      title: 'Review and report',
      prompt: 'Read-only check, no changes.',
    },
  ])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^forced-code: .*NEEDS_ATTENTION/)
})
