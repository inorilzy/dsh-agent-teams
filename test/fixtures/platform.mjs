import { existsSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname, isAbsolute } from 'node:path'
import { reply } from './provider.mjs'

export function fixtureShell(tools) {
  const names = (tools ?? []).map((tool) => tool.name)
  return process.platform === 'win32'
    ? names.find((name) => name === 'pwsh') ?? names.find((name) => name === 'bash')
    : names.find((name) => name === 'bash') ?? names.find((name) => name === 'pwsh')
}

export function commitFixture(res, tools, { runId, id, description, requires = [], content = 'fixture' }) {
  const shell = fixtureShell(tools)
  if (!shell) throw new Error('Fixture worker did not receive a supported shell; tools: ' + (tools ?? []).map(t => t.name).join(', '))
  if (![runId, id, content, ...requires].every(value => /^[a-z0-9_-]+$/i.test(value)))
    throw new Error('Unexpected local fixture value')
  const file = id + '.txt'
  const trailers = ["DAG-Run: " + runId, "DAG-Ticket: " + id, "DAG-Attempt: 1", "DAG-Complete: yes"].join('\n')
  // DSH's managed Windows shell PATH may not contain Git. Use the exact input
  // argv in one Node subprocess rather than passing multiline Git trailers through pwsh.
  const psQuote = value => "'" + value.replaceAll("'", "''") + "'"
  const windowsGit = () => {
    const git = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/).map(line => line.trim()).find(path => isAbsolute(path) && existsSync(path))
    if (!git) throw new Error('Git is required for the Windows fixture')
    return git
  }
  const code = "const [git,file,body,msg,...requires]=process.argv.slice(1), fs=require('node:fs'), run=require('node:child_process').execFileSync;" +
    "for(const id of requires) if(!fs.existsSync(id+'.txt') || !fs.statSync(id+'.txt').isFile())process.exit(14);" +
    "fs.writeFileSync(file,body);run(git,['add','--',file],{stdio:'inherit'});" +
    "run(git,['commit','-m','fixture','-m',Buffer.from(msg,'base64').toString('utf8')],{stdio:'inherit'});"
  const command = shell === 'pwsh'
    ? '& ' + [process.execPath, '-e', code, process.platform === 'win32' ? windowsGit() : 'git',
        file, content, Buffer.from(trailers).toString('base64'), ...requires].map(psQuote).join(' ') +
        '; if (!$?) { exit 1 }'
    : [...requires.map(x => "test -f '" + x + ".txt'"), "printf '%s' '" + content + "' > '" + file + "'",
        "git add -- '" + file + "'", "git commit -m fixture -m '" + trailers + "'"].join(' && ')
  return reply(res, shell, { description, command })
}

export function fixtureTarball(project, root, options = {}) {
  if (process.env.DSH_TEST_TARBALL) return process.env.DSH_TEST_TARBALL
  const args = ['pack', project, '--pack-destination', root, '--silent']
  if (process.platform !== 'win32') return join(root, execFileSync('npm', args, { ...options, encoding: 'utf8' }).trim())
  // Windows cannot execFileSync an npm.cmd shim directly. Resolve the normal Node distribution's npm CLI.
  const adjacent = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const npm = [process.env.npm_execpath, adjacent].find(x => x?.endsWith('npm-cli.js') && existsSync(x))
  if (!npm) throw new Error('Pre-pack the plugin and set DSH_TEST_TARBALL (npm CLI could not be resolved)')
  return join(root, execFileSync(process.execPath, [npm, ...args], { ...options, encoding: 'utf8' }).trim())
}

export function fixtureCleanup(t, root) {
  const disposers = []
  t.after(async () => {
    const errors = []
    for (const dispose of disposers.reverse()) {
      try { await dispose() } catch (error) { errors.push(error) }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    catch (error) { errors.push(error) }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed')
  })
  return (dispose) => disposers.push(dispose)
}
