import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { importTickets, runGh, writeback } from '../src/tracker.mjs'

const win = process.platform === 'win32'

function shQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

/**
 * Create an isolated cwd (with an untrusted ./gh impostor) and a trusted bin/gh
 * shim driven by a JSON behavior file, while recording every real invocation.
 */
async function ghFixture(t, scriptBody) {
  const root = await mkdtemp(join(tmpdir(), 'dag-f08-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const cwd = join(root, 'checkout')
  const bin = join(root, 'bin')
  const logFile = join(root, 'calls.jsonl')
  const implFile = join(root, 'gh-shim.mjs')
  await mkdir(cwd)
  await mkdir(bin)
  // Untrusted impostor inside checkout cwd; trusted resolution must ignore it.
  await writeFile(join(cwd, 'gh'), '#!/bin/sh\necho IMPOSTOR >&2\nexit 99\n', { mode: 0o755 })
  await writeFile(
    implFile,
    [
      "import { appendFileSync } from 'node:fs'",
      'const args = process.argv.slice(2)',
      `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({`,
      '  args,',
      '  cwd: process.cwd(),',
      '  promptDisabled: process.env.GH_PROMPT_DISABLED,',
      '  noColor: process.env.NO_COLOR,',
      '}) + "\\n")',
      scriptBody,
    ].join('\n') + '\n',
  )
  const wrapper = join(bin, 'gh')
  await writeFile(wrapper, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(implFile)} "$@"\n`, { mode: 0o755 })
  await chmod(wrapper, 0o755)
  const previousPath = process.env.PATH
  t.after(() => {
    process.env.PATH = previousPath
  })
  const readCalls = async () => {
    try {
      const raw = await readFile(logFile, 'utf8')
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    } catch (err) {
      if (err.code === 'ENOENT') return []
      throw err
    }
  }
  return { cwd, bin, previousPath, readCalls }
}

const source = { kind: 'github', repo: 'o/r', number: 42 }
const base = {
  source,
  runId: 'review-batch3',
  ref: 'refs/heads/integration/review-batch3',
  landedSha: '1234567890abcdef1234567890abcdef12345678',
}

test('writeback default runner handles plain URL, text, and empty stdout in comment and close order', { skip: win }, async (t) => {
  const { cwd, bin, readCalls } = await ghFixture(
    t,
    [
      'const key = args.slice(0, 2).join(" ")',
      'if (key === "issue comment") {',
      '  const out = process.env.F08_COMMENT_OUT ?? "https://github.com/o/r/issues/42#issuecomment-1001\\n"',
      '  process.stdout.write(out)',
      '  process.exit(0)',
      '}',
      'if (key === "issue close") {',
      '  const out = process.env.F08_CLOSE_OUT ?? "✓ Closed issue o/r#42 (Fix writeback)\\n"',
      '  process.stdout.write(out)',
      '  process.exit(0)',
      '}',
      'process.stderr.write("unexpected command: " + key + "\\n")',
      'process.exit(2)',
    ].join('\n'),
  )
  process.env.PATH = ['.', bin].join(delimiter)
  t.after(() => {
    delete process.env.F08_COMMENT_OUT
    delete process.env.F08_CLOSE_OUT
  })

  // 1) comment mode with plain URL stdout (real gh issue comment behavior)
  const commented = await writeback({ cwd, ...base, mode: 'comment' })
  assert.deepEqual(commented, { status: 'commented', target: 'o/r#42' })

  // 2) close mode with plain URL comment stdout + plain text close stdout
  const closedText = await writeback({ cwd, ...base, mode: 'close' })
  assert.deepEqual(closedText, { status: 'closed', target: 'o/r#42' })

  // 3) close mode with plain URL comment stdout + plain URL close stdout
  process.env.F08_COMMENT_OUT = 'https://github.com/o/r/issues/42#issuecomment-1002\n'
  process.env.F08_CLOSE_OUT = 'https://github.com/o/r/issues/42\n'
  const closedUrl = await writeback({ cwd, ...base, mode: 'close' })
  assert.deepEqual(closedUrl, { status: 'closed', target: 'o/r#42' })

  // 4) close mode with plain text comment stdout + empty close stdout
  process.env.F08_COMMENT_OUT = 'Comment posted\n'
  process.env.F08_CLOSE_OUT = ''
  const closedEmpty = await writeback({ cwd, ...base, mode: 'close' })
  assert.deepEqual(closedEmpty, { status: 'closed', target: 'o/r#42' })

  // 5) comment mode with empty stdout
  process.env.F08_COMMENT_OUT = ''
  const commentedEmpty = await writeback({ cwd, ...base, mode: 'comment' })
  assert.deepEqual(commentedEmpty, { status: 'commented', target: 'o/r#42' })

  const calls = await readCalls()
  assert.equal(calls.length, 8)
  assert.deepEqual(
    calls.map((c) => c.args.slice(0, 5)),
    [
      ['issue', 'comment', '42', '--repo', 'o/r'],
      ['issue', 'comment', '42', '--repo', 'o/r'],
      ['issue', 'close', '42', '--repo', 'o/r'],
      ['issue', 'comment', '42', '--repo', 'o/r'],
      ['issue', 'close', '42', '--repo', 'o/r'],
      ['issue', 'comment', '42', '--repo', 'o/r'],
      ['issue', 'close', '42', '--repo', 'o/r'],
      ['issue', 'comment', '42', '--repo', 'o/r'],
    ],
  )
  assert.deepEqual(calls[2].args, ['issue', 'close', '42', '--repo', 'o/r', '--reason', 'completed'])
  assert.match(calls[0].args.at(-1), /review-batch3.*integration\/review-batch3.*1234567890abcdef/)
  for (const call of calls) {
    assert.equal(call.promptDisabled, '1')
    assert.equal(call.noColor, '1')
  }
})

test('writeback aborts on comment failure, rejects on close failure, and enforces trusted gh resolution', { skip: win }, async (t) => {
  const { cwd, bin, readCalls } = await ghFixture(
    t,
    [
      'const key = args.slice(0, 2).join(" ")',
      'if (key === "issue comment") {',
      '  if (process.env.F08_FAIL === "comment") {',
      '    process.stderr.write("GraphQL: Could not add comment\\n")',
      '    process.exit(1)',
      '  }',
      '  process.stdout.write("https://github.com/o/r/issues/42#issuecomment-2002\\n")',
      '  process.exit(0)',
      '}',
      'if (key === "issue close") {',
      '  if (process.env.F08_FAIL === "close") {',
      '    process.stderr.write("HTTP 403: Resource not accessible\\n")',
      '    process.exit(1)',
      '  }',
      '  process.stdout.write("https://github.com/o/r/issues/42\\n")',
      '  process.exit(0)',
      '}',
      'process.exit(2)',
    ].join('\n'),
  )
  process.env.PATH = ['.', bin].join(delimiter)
  t.after(() => {
    delete process.env.F08_FAIL
  })

  // Comment failure in close mode must abort before close is attempted.
  process.env.F08_FAIL = 'comment'
  await assert.rejects(
    writeback({ cwd, ...base, mode: 'close' }),
    /gh issue comment failed: .*Could not add comment/,
  )
  let calls = await readCalls()
  assert.deepEqual(
    calls.map((c) => c.args.slice(0, 2)),
    [['issue', 'comment']],
  )

  // Close failure after plain-URL comment must reject and not falsely report success.
  process.env.F08_FAIL = 'close'
  await assert.rejects(
    writeback({ cwd, ...base, mode: 'close' }),
    /gh issue close failed: .*HTTP 403/,
  )
  calls = await readCalls()
  assert.deepEqual(
    calls.map((c) => c.args.slice(0, 2)),
    [
      ['issue', 'comment'],
      ['issue', 'comment'],
      ['issue', 'close'],
    ],
  )

  // Only "." on PATH: checkout ./gh impostor must be ignored and ENOENT surfaced.
  process.env.PATH = '.'
  await assert.rejects(
    writeback({ cwd, ...base, mode: 'comment' }),
    /GitHub CLI \(gh\) is not installed or not on PATH/,
  )
})

test('writeback skips without invoking gh when mode is disabled', { skip: win }, async (t) => {
  const { cwd, bin, readCalls } = await ghFixture(
    t,
    'process.stderr.write("gh must not be called\\n"); process.exit(9)',
  )
  process.env.PATH = ['.', bin].join(delimiter)

  for (const mode of ['off', undefined, '']) {
    const res = await writeback({ cwd, ...base, mode })
    assert.equal(res.status, 'skipped')
  }
  assert.deepEqual(await readCalls(), [])
})

test('default gh query path still parses JSON for importTickets and rejects non-JSON in runGh', { skip: win }, async (t) => {
  const { cwd, bin, readCalls } = await ghFixture(
    t,
    [
      'const endpoint = args.find((a) => a.startsWith("repos/"))',
      'if (endpoint === "repos/o/r/issues/1") {',
      '  process.stdout.write(JSON.stringify({ number: 1, title: "Spec", body: "Spec body", html_url: "https://github.com/o/r/issues/1" }))',
      '  process.exit(0)',
      '}',
      'if (endpoint && endpoint.startsWith("repos/o/r/issues/1/sub_issues")) {',
      '  process.stdout.write(JSON.stringify([[{ number: 2, title: "[T01] Task", body: "- [ ] works", state: "open", html_url: "https://github.com/o/r/issues/2", repository_url: "https://api.github.com/repos/o/r" }]]))',
      '  process.exit(0)',
      '}',
      'if (endpoint && endpoint.startsWith("repos/o/r/issues/2/dependencies/blocked_by")) {',
      '  process.stdout.write("[]")',
      '  process.exit(0)',
      '}',
      'if (args[0] === "plain") {',
      '  process.stdout.write("https://github.com/o/r/issues/1\\n")',
      '  process.exit(0)',
      '}',
      'if (args[0] === "empty") {',
      '  process.exit(0)',
      '}',
      'process.stderr.write("HTTP 404 Not Found\\n")',
      'process.exit(1)',
    ].join('\n'),
  )
  process.env.PATH = ['.', bin].join(delimiter)

  const imported = await importTickets({ cwd, spec: '#1', repo: 'o/r' })
  assert.equal(imported.manifest.spec_id, 'gh-1')
  assert.deepEqual(
    imported.manifest.tickets.map((ticket) => [ticket.id, ticket.title, ticket.acceptance]),
    [['T01', 'Task', ['works']]],
  )
  assert.equal(await runGh(cwd, ['empty']), null)
  await assert.rejects(runGh(cwd, ['plain']), SyntaxError)
  const calls = await readCalls()
  assert.equal(calls.length, 5)
})
