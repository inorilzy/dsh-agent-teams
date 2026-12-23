import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { readOnlyDiffContext } from '../src/coordinator.mjs'
import { runGhText } from '../src/tracker.mjs'

const win = process.platform === 'win32'
const exec = promisify(execFile)

async function fixture(t, name) {
  const root = await mkdtemp(join(tmpdir(), 'dag-f05-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const cwd = join(root, 'checkout')
  const bin = join(root, 'bin')
  await mkdir(cwd)
  await mkdir(bin)
  if (win) {
    await copyFile(join(process.env.SystemRoot, 'System32', 'where.exe'), join(cwd, name + '.exe'))
  } else {
    await writeFile(join(cwd, name), '#!/bin/sh\necho impostor\n', { mode: 0o755 })
  }
  const previous = process.env.PATH
  t.after(() => {
    process.env.PATH = previous
  })
  return { cwd, bin, previous }
}

test('read-only diff uses host Git for both summary and patch and omits unavailable context', async (t) => {
  const { cwd, previous } = await fixture(t, 'git')
  const git = async (...args) => (await exec('git', ['-C', cwd, ...args], { windowsHide: true })).stdout.trim()
  await git('init', '-q')
  for (const value of ['first', 'second']) {
    await writeFile(join(cwd, 'feature'), value + '\n')
    await git('add', 'feature')
    await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', value)
  }
  process.env.PATH = '.' + delimiter + previous
  const context = await readOnlyDiffContext(cwd, 'HEAD~1', 'HEAD')
  assert.match(context, /Diff summary:\n\s*feature\s+\|/)
  assert.match(context, /-first\r?\n\+second/)
  process.env.PATH = '.'
  assert.equal(await readOnlyDiffContext(cwd, 'HEAD~1', 'HEAD'), '')
})

test('gh ignores checkout programs, preserves arguments and prompt settings, and reports missing CLI', async (t) => {
  const { cwd, bin } = await fixture(t, 'gh')
  if (win) await copyFile(process.execPath, join(bin, 'gh.exe'))
  else await symlink(process.execPath, join(bin, 'gh'))
  process.env.PATH = ['.', bin].join(delimiter)
  const args = ['-e', 'console.log(process.argv[1], process.env.GH_PROMPT_DISABLED, process.env.NO_COLOR)', 'two words']
  assert.equal(await runGhText(cwd, args), 'two words 1 1')
  await assert.rejects(runGhText(cwd, ['-e', 'console.error("HTTP 404"); process.exit(1)']), { notFound: true })
  process.env.PATH = '.'
  await assert.rejects(runGhText(cwd, args), /GitHub CLI \(gh\) is not installed or not on PATH/)
})
