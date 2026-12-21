import * as git from './git.mjs'
import { runGh, runGhText } from './tracker.mjs'

export const DELIVERY_MODES = Object.freeze(['manual', 'pr', 'merge-ff'])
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
  const match = /(https?:\/\/[^\s"'<>()]+?\/(?:-\/)?merge_requests\/(\d+))/i.exec(text)
  if (!match) return { url: null, number: null }
  return { url: match[1].replace(/[.,;:]+$/, ''), number: Number(match[2]) }
}

/** Parse a GitHub PR URL and number from `gh pr create` stdout. */
export function parseGitHubPrUrl(output) {
  const text = String(output ?? '')
  const match = /(https?:\/\/[^\s"'<>()]+?\/pull\/(\d+))/i.exec(text)
  if (!match) return { url: null, number: null }
  return { url: match[1].replace(/[.,;:]+$/, ''), number: Number(match[2]) }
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

async function resolvePrTargetBranch(repo, baseRef, remote) {
  const localRef = await git.resolveBaseBranchRef(repo, baseRef)
  if (localRef) return localRef.replace(/^refs\/heads\//, '')
  const fallback = await git.remoteDefaultBranch(repo, remote)
  if (fallback) return fallback
  return 'main'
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
  const targetBranch = await resolvePrTargetBranch(repo, baseRef, remote)
  const branch = targetRef.replace(/^refs\/heads\//, '')
  const { title, body, singleLineDescription } = buildPrMeta({ runId, specId, tipSha, baseRef: targetBranch, tickets })

  if (provider === 'github') {
    try {
      await git.pushBranch(repo, { remote, ref: targetRef })
    } catch (err) {
      return { ok: false, provider, error: '推送集成分支失败：' + errorText(err) }
    }
    try {
      const existingList = await gh(repo.root, [
        'pr', 'list', '--head', branch, '--state', 'open', '--json', 'url,number,isDraft', '--limit', '1',
      ])
      const existing = Array.isArray(existingList) ? existingList[0] : null
      if (existing?.url) {
        return {
          ok: true,
          provider,
          branch,
          remote,
          targetBranch,
          url: existing.url,
          number: Number.isSafeInteger(existing.number) ? existing.number : null,
          draft: existing.isDraft !== false,
          reused: true,
        }
      }
      const created = await ghText(repo.root, [
        'pr', 'create', '--draft', '--base', targetBranch, '--head', branch, '--title', title, '--body', body,
      ])
      const parsed = parseGitHubPrUrl(created)
      return {
        ok: true,
        provider,
        branch,
        remote,
        targetBranch,
        url: parsed.url,
        number: parsed.number,
        draft: true,
      }
    } catch (err) {
      return { ok: false, provider, error: '创建 GitHub Draft PR 失败：' + errorText(err) }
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
    const out = await git.pushBranch(repo, { remote, ref: targetRef, pushOptions })
    const parsed = parseGitLabMrOutput((out.stderr ?? '') + '\n' + (out.stdout ?? ''))
    return {
      ok: true,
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
      provider,
      error: unsupported
        ? '远端 Git 服务器不支持 Git push options（merge_request.create），请检查 GitLab 服务端配置：' + detail
        : '推送并创建 GitLab Draft MR 失败：' + detail,
    }
  }
}
