import * as git from './git.mjs'
import { runGh, runGhText } from './tracker.mjs'

export const DELIVERY_MODES = Object.freeze(['manual', 'pr', 'merge-ff'])
export const DELIVERY_FALLBACKS = Object.freeze(['pr', 'none'])
export const PR_PROVIDERS = Object.freeze(['auto', 'github', 'gitlab'])

function errorText(err) {
  const raw = String(err?.stderr || err?.stdout || err?.message || err || '').trim()
  return raw.replace(/\s+/g, ' ').slice(0, 400) || '未知错误'
}

/** Extract lowercased hostname from an HTTPS, HTTP, SSH, or SCP-style Git remote URL. */
export function parseRemoteHost(remoteUrl) {
  if (typeof remoteUrl !== 'string') return ''
  const trimmed = remoteUrl.trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase()
    } catch {
      return ''
    }
  }
  // SCP-style remote: [user@]host:path (avoid matching Windows drive letters like C:\path)
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return ''
  const scp = /^(?:[^@\s/]+@)?(\[[^\]]+\]|[^:\s/]+):/.exec(trimmed)
  if (scp) return scp[1].replace(/^\[|\]$/g, '').toLowerCase()
  return ''
}

/** Extract { host, owner, name } from a hosted HTTPS, HTTP, SSH, or SCP-style 2-segment remote URL. */
export function parseRemoteRepo(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null
  const trimmed = remoteUrl.trim()
  if (!trimmed) return null
  let host = ''
  let path = ''
  if (/^(?:https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      host = parsed.hostname.toLowerCase()
      path = parsed.pathname
    } catch {
      return null
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return null
  } else if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return null
  } else {
    const scp = /^(?:[^@\s/]+@)?(\[[^\]]+\]|[^:\s/]+):(.+)$/.exec(trimmed)
    if (!scp) return null
    host = scp[1].replace(/^\[|\]$/g, '').toLowerCase()
    path = scp[2]
  }
  if (!host) return null
  const cleaned = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length !== 2) return null
  return { host, owner: parts[0], name: parts[1] }
}

/**
 * Determine which PR/MR provider to use:
 * - explicit 'github' or 'gitlab' wins;
 * - 'auto' routes github.com / *.github.com to 'github' (gh CLI),
 *   and GitLab / self-hosted LAN hosts (IP or internal domains) to 'gitlab' (pure git push options).
 */
export function detectPrProvider(remoteUrl, configured = 'auto') {
  if (configured === 'github' || configured === 'gitlab') return configured
  const host = parseRemoteHost(remoteUrl)
  if (host === 'github.com' || host.endsWith('.github.com')) return 'github'
  return 'gitlab'
}

/** Clean a value so it contains no CR/LF/NUL characters prohibited by Git push options. */
export function sanitizePushOptionValue(value, maxLen = 200) {
  return String(value ?? '')
    .replace(/[\r\n\0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

/** Parse a GitLab MR URL and IID from `git push` stdout/stderr banners. */
export function parseGitLabMrOutput(output) {
  const text = String(output ?? '')
  const match = /(https?:\/\/[^\s"'<>()]+?\/(?:-\/)?merge_requests\/(\d+))(?:[.,;:!?]*(?:\s|$|["'<>()]))/i.exec(text)
  if (!match) return { url: null, number: null }
  const number = Number(match[2])
  if (!Number.isSafeInteger(number) || number <= 0) return { url: null, number: null }
  return { url: match[1].replace(/[.,;:]+$/, ''), number }
}

/** Parse a GitHub PR URL and number from `gh pr create` stdout. */
export function parseGitHubPrUrl(output) {
  const text = String(output ?? '')
  const match = /(https?:\/\/[^\s"'<>()]+?\/pull\/(\d+))(?:[.,;:!?]*(?:\s|$|["'<>()]))/i.exec(text)
  if (!match) return { url: null, number: null }
  const number = Number(match[2])
  if (!Number.isSafeInteger(number) || number <= 0) return { url: null, number: null }
  return { url: match[1].replace(/[.,;:]+$/, ''), number }
}

const shaPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

function parseGitHubPrRepo(prUrl) {
  if (typeof prUrl !== 'string') return null
  let parsed
  try {
    parsed = new URL(prUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(parsed.pathname)
  if (!match) return null
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number <= 0) return null
  return {
    url: parsed.origin + '/' + match[1] + '/' + match[2] + '/pull/' + number,
    host: parsed.hostname.toLowerCase(),
    owner: match[1],
    name: match[2],
    number,
  }
}

function classifyGitHubPrCandidate(pr, { targetBranch, branch, tipSha, remoteRepo }) {
  if (!pr || typeof pr !== 'object') return { kind: 'ignore' }
  if (pr.state !== undefined && String(pr.state).toUpperCase() !== 'OPEN') return { kind: 'ignore' }

  const baseRefName = typeof pr.baseRefName === 'string' ? pr.baseRefName : null
  const headRefName = typeof pr.headRefName === 'string' ? pr.headRefName : null
  if (baseRefName !== null && baseRefName !== targetBranch) return { kind: 'ignore' }
  if (headRefName !== null && headRefName !== branch) return { kind: 'ignore' }

  const parsedUrl = parseGitHubPrRepo(pr.url)
  const headOwner = typeof pr.headRepositoryOwner?.login === 'string' ? pr.headRepositoryOwner.login.trim() : ''
  const headName = typeof pr.headRepository?.name === 'string' ? pr.headRepository.name.trim() : ''
  const headRepoKey = headOwner && headName ? (headOwner + '/' + headName).toLowerCase() : null
  const baseRepoKey = parsedUrl ? (parsedUrl.owner + '/' + parsedUrl.name).toLowerCase() : null
  const remoteRepoKey = remoteRepo ? (remoteRepo.owner + '/' + remoteRepo.name).toLowerCase() : null

  if (remoteRepo) {
    if (parsedUrl && parsedUrl.host !== remoteRepo.host) return { kind: 'ignore' }
    if (headRepoKey && headRepoKey !== remoteRepoKey) return { kind: 'ignore' }
    if (pr.isCrossRepository === true && baseRepoKey === remoteRepoKey) return { kind: 'ignore' }
  } else {
    if (pr.isCrossRepository === true) return { kind: 'ignore' }
    if (headRepoKey && baseRepoKey && headRepoKey !== baseRepoKey) return { kind: 'ignore' }
  }

  const sameSlot =
    baseRefName === targetBranch &&
    headRefName === branch &&
    Boolean(headRepoKey) &&
    (remoteRepoKey ? headRepoKey === remoteRepoKey : Boolean(baseRepoKey && headRepoKey === baseRepoKey))

  if (!sameSlot) return { kind: 'ignore' }

  if (!parsedUrl || !Number.isSafeInteger(pr.number) || pr.number !== parsedUrl.number) {
    return { kind: 'conflict', reason: '已存在同源同目标的开放 PR，但缺少有效的 PR 链接或编号，无法确认复用' }
  }
  if (typeof pr.isCrossRepository !== 'boolean') {
    return { kind: 'conflict', reason: '已存在开放 PR #' + pr.number + '，但缺少 isCrossRepository 字段，无法确认来源仓库身份' }
  }
  const expectedCross = headRepoKey !== baseRepoKey
  if (pr.isCrossRepository !== expectedCross) {
    return { kind: 'conflict', reason: '已存在开放 PR #' + pr.number + '，但仓库来源标记与仓库信息不一致，无法确认复用' }
  }
  if (typeof pr.isDraft !== 'boolean') {
    return { kind: 'conflict', reason: '已存在开放 PR #' + pr.number + '，但缺少 isDraft 状态字段，无法确认草稿状态' }
  }
  const headOid = typeof pr.headRefOid === 'string' ? pr.headRefOid.trim() : ''
  if (!shaPattern.test(headOid)) {
    return { kind: 'conflict', reason: '已存在开放 PR #' + pr.number + '，但缺少有效的 headRefOid，无法核对提交 SHA' }
  }
  if (headOid.toLowerCase() !== tipSha.toLowerCase()) {
    return {
      kind: 'conflict',
      reason:
        '已存在开放 PR #' + pr.number + '（' + parsedUrl.url + '），但其 HEAD 提交为 ' +
        headOid.slice(0, 12) + '，与本次推送的 ' + tipSha.slice(0, 12) + ' 不一致，未复用',
    }
  }
  return { kind: 'match', pr: { url: parsedUrl.url, number: pr.number, draft: pr.isDraft } }
}

/** Build concise title/body/single-line description for a run's Draft PR or MR. */
export function buildPrMeta({ runId, specId, tipSha, baseRef, tickets = [] }) {
  const cleanRun = sanitizePushOptionValue(runId, 80)
  const cleanSpec = sanitizePushOptionValue(specId, 100)
  const baseTitle = cleanSpec && cleanSpec !== cleanRun ? `DAG(${cleanRun}): ${cleanSpec}` : `DAG: ${cleanRun}`
  const title = sanitizePushOptionValue(baseTitle, 160)
  const integrated = tickets.filter((t) => t?.status === 'INTEGRATED' && !t?.finalVerifier)
  const lines = [
    `Automated Draft PR/MR from DSH Agent Teams run \`${cleanRun}\`.`,
    '',
    `- Verified commit: \`${String(tipSha ?? '').slice(0, 12)}\``,
    `- Base ref: \`${sanitizePushOptionValue(baseRef || 'main', 80)}\``,
    `- Integrated tickets: ${integrated.length}`,
  ]
  for (const t of integrated.slice(0, 20)) {
    lines.push(`  - \`${sanitizePushOptionValue(t.id, 60)}\`: ${sanitizePushOptionValue(t.title ?? '', 120)}`)
  }
  if (integrated.length > 20) lines.push(`  - ... (+${integrated.length - 20} more)`)
  const ticketIds = integrated.slice(0, 10).map((t) => sanitizePushOptionValue(t.id, 40)).join(', ')
  const singleLineDescription = sanitizePushOptionValue(
    `DSH Agent Teams run ${cleanRun} (${String(tipSha ?? '').slice(0, 12)}) -> ${baseRef || 'main'}` +
      (integrated.length ? `; ${integrated.length} ticket(s): ${ticketIds}${integrated.length > 10 ? ', ...' : ''}` : ''),
    400,
  )
  return { title, body: lines.join('\n'), singleLineDescription }
}

/** Attempt a safe fast-forward merge into baseRef, deleting the local integration branch on success. */
export async function mergeFastForward(repo, { targetRef, baseRef, tipSha, deleteIntegrationBranch = true }) {
  return git.fastForwardToBase(repo, {
    targetRef,
    baseRef,
    expectedSha: tipSha,
    deleteTarget: deleteIntegrationBranch,
  })
}

/**
 * Push the integration branch and create a Draft PR (GitHub via `gh`) or
 * Draft MR (GitLab via pure `git push --push-option=...`, no extra CLI needed).
 */
export async function createDraftPr(
  repo,
  {
    targetRef,
    baseRef,
    tipSha,
    runId,
    specId,
    tickets = [],
    prProvider = 'auto',
    remote = 'origin',
    gh = runGh,
    ghText = runGhText,
  },
) {
  const url = await git.remoteUrl(repo, remote)
  if (!url) {
    return { ok: false, error: '未配置远端仓库 ' + remote + '，无法推送并创建 Draft PR / MR' }
  }
  const actual = await git.resolveRef(repo, targetRef)
  if (actual !== tipSha) {
    return {
      ok: false,
      error: '集成分支指向已变化（期望 ' + tipSha.slice(0, 12) + '，实际 ' + actual.slice(0, 12) + '）',
    }
  }
  const provider = detectPrProvider(url, prProvider)
  const localRef = await git.resolveBaseBranchRef(repo, baseRef)
  if (!localRef) return { ok: false, error: '无法确定目标本地分支，无法创建 Draft PR / MR' }
  const targetBranch = localRef.replace(/^refs\/heads\//, '')
  const branch = targetRef.replace(/^refs\/heads\//, '')
  const { title, body, singleLineDescription } = buildPrMeta({ runId, specId, tipSha, baseRef: targetBranch, tickets })

  if (provider === 'github') {
    try {
      await git.pushBranch(repo, { remote, ref: targetRef, expectedSha: tipSha })
    } catch (err) {
      return { ok: false, pushed: false, provider, branch, remote, targetBranch, error: '推送集成分支失败：' + errorText(err) }
    }
    const remoteRepo = parseRemoteRepo(url)
    try {
      const existingList = await gh(repo.root, [
        'pr',
        'list',
        '--base',
        targetBranch,
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'url,number,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner',
        '--limit',
        '100',
      ])
      if (existingList !== null && !Array.isArray(existingList)) {
        return {
          ok: false,
          pushed: true,
          provider,
          branch,
          remote,
          targetBranch,
          error: 'gh pr list 返回了非数组结果，无法核对现有开放 PR 身份',
        }
      }
      if (Array.isArray(existingList) && existingList.length >= 100) {
        return {
          ok: false,
          pushed: true,
          provider,
          branch,
          remote,
          targetBranch,
          error: 'gh pr list 返回了 100 条开放 PR（已达查询上限），可能存在被截断的同源 PR，请先在 GitHub 核对',
        }
      }
      const matches = []
      const seenUrls = new Set()
      const conflicts = []
      for (const item of existingList ?? []) {
        const verdict = classifyGitHubPrCandidate(item, { targetBranch, branch, tipSha, remoteRepo })
        if (verdict.kind === 'match' && !seenUrls.has(verdict.pr.url)) {
          seenUrls.add(verdict.pr.url)
          matches.push(verdict.pr)
        } else if (verdict.kind === 'conflict') {
          conflicts.push(verdict.reason)
        }
      }
      if (matches.length === 1) {
        return {
          ok: true,
          pushed: true,
          provider,
          branch,
          remote,
          targetBranch,
          url: matches[0].url,
          number: matches[0].number,
          draft: matches[0].draft,
          reused: true,
        }
      }
      if (matches.length > 1) {
        return {
          ok: false,
          pushed: true,
          provider,
          branch,
          remote,
          targetBranch,
          error: '找到多个身份匹配的开放 GitHub PR（' + matches.map((m) => '#' + m.number).join(', ') + '），无法确定应复用哪一条',
        }
      }
      if (conflicts.length > 0) {
        return { ok: false, pushed: true, provider, branch, remote, targetBranch, error: conflicts[0] }
      }
      const created = await ghText(repo.root, [
        'pr', 'create', '--draft', '--base', targetBranch, '--head', branch, '--title', title, '--body', body,
      ])
      const parsed = parseGitHubPrUrl(created)
      if (!parsed.url || !Number.isSafeInteger(parsed.number) || parsed.number <= 0) {
        return {
          ok: false,
          pushed: true,
          provider,
          branch,
          remote,
          targetBranch,
          error: '已推送分支 ' + branch + '，但未能从 gh pr create 输出解析到有效的 GitHub PR 链接，请先在 GitHub 核对',
        }
      }
      return {
        ok: true,
        pushed: true,
        provider,
        branch,
        remote,
        targetBranch,
        url: parsed.url,
        number: parsed.number,
        draft: true,
      }
    } catch (err) {
      return { ok: false, pushed: true, provider, branch, remote, targetBranch, error: '创建 GitHub Draft PR 失败：' + errorText(err) }
    }
  }

  // GitLab (including self-hosted LAN GitLab): pure git push options, no extra CLI required.
  // Prefixing "Draft: " works on GitLab 13.2+ while merge_request.draft handles GitLab 15.0+.
  const draftTitle = /^draft:/i.test(title) ? title : 'Draft: ' + title
  const pushOptions = [
    'merge_request.create',
    'merge_request.draft',
    'merge_request.target=' + sanitizePushOptionValue(targetBranch, 128),
    'merge_request.title=' + sanitizePushOptionValue(draftTitle, 180),
    'merge_request.description=' + sanitizePushOptionValue(singleLineDescription, 400),
  ]
  try {
    const out = await git.pushBranch(repo, { remote, ref: targetRef, expectedSha: tipSha, pushOptions })
    const combined = (out.stderr ?? '') + '\n' + (out.stdout ?? '')
    const parsed = parseGitLabMrOutput(combined)
    if (!parsed.url || !Number.isSafeInteger(parsed.number) || parsed.number <= 0) {
      const upToDate = /Everything up-to-date/i.test(combined)
      const shortSha = tipSha.slice(0, 12)
      return {
        ok: false,
        pushed: true,
        mrConfirmed: false,
        reason: 'mr_unconfirmed',
        upToDate,
        provider,
        branch,
        remote,
        targetBranch,
        tipSha,
        url: null,
        number: null,
        draft: true,
        error: upToDate
          ? '远端 ' + remote + ' 分支 ' + branch + ' 已指向提交 ' + shortSha + '（Everything up-to-date），未返回 GitLab MR 链接，无法确认目标分支 ' + targetBranch + ' 的 MR 状态，请先在 GitLab 核对'
          : '已将提交 ' + shortSha + ' 推送到 ' + remote + '/' + branch + '，但远端未返回 GitLab MR 链接，无法确认目标分支 ' + targetBranch + ' 的 MR 已创建，请先在 GitLab 核对',
      }
    }
    return {
      ok: true,
      pushed: true,
      mrConfirmed: true,
      provider,
      branch,
      remote,
      targetBranch,
      url: parsed.url,
      number: parsed.number,
      draft: true,
    }
  } catch (err) {
    const detail = errorText(err)
    const unsupported = /does not support push options|push options are not supported/i.test(detail)
    return {
      ok: false,
      pushed: false,
      mrConfirmed: false,
      provider,
      branch,
      remote,
      targetBranch,
      error: unsupported
        ? '远端 Git 服务器不支持 Git push options（merge_request.create），请检查 GitLab 服务端配置：' + detail
        : '推送并创建 GitLab Draft MR 失败：' + detail,
    }
  }
}
