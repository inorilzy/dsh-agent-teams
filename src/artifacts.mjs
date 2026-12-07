import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'

export const artifactFileLimit = 1024 * 1024
export const artifactRunLimit = 64 * 1024 * 1024
const maxCount = 4
const mediaTypes = { '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const filenamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/
const reserved = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex')

export function artifactInbox(root, row) {
  return join(root, 'artifact-inbox', sha256(row.id), String(row.attempt), sha256(row.lease))
}

function confined(root, child) {
  const part = relative(root, child)
  return part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

async function prepareDirectory(root, path) {
  if (!confined(root, path)) throw new Error('Artifact directory escaped its run')
  const rootReal = await realpath(root)
  let target = root
  for (const part of relative(root, path).split(sep)) {
    target = join(target, part)
    try { await mkdir(target, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    const info = await lstat(target)
    if (!info.isDirectory() || info.isSymbolicLink() || !confined(rootReal, await realpath(target)))
      throw new Error('Unsafe artifact directory')
  }
  return target
}

export async function prepareArtifactInbox(root, row) {
  return prepareDirectory(root, artifactInbox(root, row))
}

function reportArtifacts(detail, truncated) {
  if (truncated || typeof detail !== 'string' || detail.length > 4096) return []
  let value
  try { value = JSON.parse(detail.trim().replace(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/i, '$1')) }
  catch { return [] }
  if (value?.artifacts === undefined) return []
  if (!Array.isArray(value.artifacts) || value.artifacts.length > maxCount) throw new Error('Report takes at most four artifacts')
  return value.artifacts
}

async function readBounded(root, file) {
  const real = await realpath(file)
  if (!confined(await realpath(root), real)) throw new Error('Artifact escaped its attempt directory')
  const pathStat = await lstat(file)
  if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.nlink !== 1 || pathStat.size > artifactFileLimit)
    throw new Error('Artifact must be a regular file no larger than 1 MiB')
  const handle = await open(real, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.ino !== pathStat.ino || before.dev !== pathStat.dev || before.size !== pathStat.size)
      throw new Error('Artifact changed before opening')
    const buffer = Buffer.alloc(before.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await handle.stat()
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs)
      throw new Error('Artifact changed while being read')
    return buffer.subarray(0, offset)
  } finally { await handle.close() }
}

export async function collectArtifacts(root, row, detail, truncated) {
  const entries = reportArtifacts(detail, truncated)
  if (!entries.length) return []
  const folder = await prepareArtifactInbox(root, row)
  const names = new Set()
  return Promise.all(entries.map(async ({ name, file } = {}) => {
    if (typeof name !== 'string' || !row.produces?.includes(name) || names.has(name))
      throw new Error('Artifact name must be unique and declared in produces')
    names.add(name)
    if (typeof file !== 'string' || !filenamePattern.test(file) || reserved.test(file))
      throw new Error('Use a single portable artifact filename')
    const suffix = extname(file).toLowerCase(), mediaType = mediaTypes[suffix]
    if (!mediaType) throw new Error('Unsupported artifact media type')
    const bytes = await readBounded(folder, join(folder, file))
    if (mediaType.startsWith('image/')) {
      const valid = suffix === '.png' ? bytes.subarray(0, 8).equals(pngMagic)
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      if (!valid) throw new Error('Image magic does not match artifact extension')
    } else {
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (body.includes('\0')) throw new Error('Artifact text contains NUL')
      if (suffix === '.json') JSON.parse(body)
    }
    return { name, relativePath: file, mediaType, sha256: sha256(bytes), size: bytes.length, bytes }
  }))
}

export function artifactId(runId, row, data) {
  return sha256(JSON.stringify([runId, row.id, row.attempt, row.lease, data.name, data.sha256]))
}

export async function exportArtifact(root, artifact) {
  const bytes = Buffer.from(artifact.bytes)
  if (sha256(bytes) !== artifact.sha256) throw new Error('Stored artifact hash does not match')
  const { bytes: _data, ...record } = artifact
  if (!/^[a-f0-9]{64}$/.test(record.artifactId) || !filenamePattern.test(record.relativePath))
    throw new Error('Invalid artifact registry record')
  const folder = await prepareDirectory(root, join(root, 'artifact-reads'))
  const file = join(folder, record.artifactId + extname(record.relativePath).toLowerCase())
  const matches = async () => {
    try { return sha256(await readBounded(folder, file)) === record.sha256 } catch { return false }
  }
  if (await matches()) return { ...record, path: file }
  // 先写同目录临时文件再原子 rename：并发读取者永远看不到写了一半的文件；
  // 目标已损坏（崩溃残留、被改写）时直接覆盖修复，而不是永久报错。
  const temp = join(folder, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    const handle = await open(temp, 'wx', 0o600)
    try { await handle.writeFile(bytes) } finally { await handle.close() }
    try { await rename(temp, file) } catch (error) {
      // Windows 上目标正被并发读取者打开时 rename 可能 EPERM/EBUSY；此时若别人已写入正确内容就算成功。
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await matches()) return { ...record, path: file }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw error
    }
  } finally { await rm(temp, { force: true }).catch(() => {}) }
  return { ...record, path: file }
}
