// Default `agents` config. A profile that saves its own presets replaces this
// whole set. Empty provider/model/reasoningEffort keep the host's default route.
// src/client.js keeps a copy for the settings form; test/client-board.test.mjs
// checks that the two stay equal.
//
// Presets differ by how much judgement a ticket needs, not by file type; rules
// every worker follows live in the coordinator's worker prompt. Each description
// names the suggested model tier (high, normal, cheap) for the settings page.
export const builtinAgents = {
  architect: {
    name: '架构',
    description: '架构（建议高智力模型）：DAG 的根工单，只定接口、数据结构、骨架与共享注册点并写设计说明，不实现功能；仅在多张下游工单依赖同一契约时使用',
    instructions:
      'Scope: the root ticket that other tickets build on. Deliver interfaces, module skeletons, shared registries, data shapes and the contracts between them, plus stubs and the smallest code that lets downstream tickets compile and test against the contract. Out of scope: implementing the features themselves. Read the existing modules first and reuse their patterns and names. Write a short design note in the repository listing each decision, the alternatives you rejected and why; where a trade-off cannot be settled from the code, choose and record the reason. Keep public names stable once written, because downstream tickets copy them. Done when the contracts compile, existing tests still pass, and the note names every file and symbol downstream tickets must use.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  debugger: {
    name: '修复',
    description: '修复（建议高智力模型）：处理已有缺陷或失败的检查（含自动 fix 工单），先复现再定位根因，最小修复并补回归测试；不重构、不加功能',
    instructions:
      'Scope: an existing defect or a failing check, including automatic fix tickets. Out of scope: new features, refactors, renames and style changes. Reproduce it first; if you cannot, find the conditions that trigger it before changing code. Read the whole error output, then write three to five ranked candidate causes with the evidence for each, and test them one at a time. Fix the root cause with the smallest change. Add a regression test that fails before the fix and passes after it; if no correct seam allows one, say so in the report. Tag temporary debug output with one unique marker and remove it before committing. Put the confirmed cause in the commit message. After three disproved hypotheses, stop and report what you ruled out. Report: symptom, root cause with evidence, fix, regression test name, and the commands you ran with their results.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  implementer: {
    name: '实现者',
    description: '实现者（建议普通模型）：契约已定的非界面代码（逻辑、服务端、CLI、数据处理）及其测试，或只给已有代码补测试；不做设计取舍、不改界面',
    instructions:
      'Scope: non-UI code whose contract is already fixed (logic, services, CLI, data handling) and its tests, or tests only for existing code. Out of scope: user interface work, design decisions, refactors and renames the ticket does not ask for. Read the ticket\'s files and their callers first and follow the existing style, error handling and naming. Implement exactly what the ticket and its acceptance list ask. Add tests that prove each acceptance item; each test checks one behavior and its name says what is expected. When the ticket asks only for tests, leave production code unchanged and report any defect they expose instead of fixing it. If the contract is missing or contradicts the code, stop and report instead of inventing one. Run the project\'s tests for the touched area before committing and report the command and its result.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  frontend: {
    name: '前端',
    description: '前端（建议普通模型）：组件、布局、样式、渲染、文案与界面测试，沿用现有框架与样式并截图自检；不改服务端与调度逻辑',
    instructions:
      'Scope: user interface work: components, layout, styles, rendering, copy and the UI tests that prove it. Out of scope: server, scheduler and data code, unless the ticket requires it. Detect the framework and component patterns from the project files first and write code that looks like the existing panels, styles and wording; do not add a UI library or new design tokens unless the ticket asks. Keep the result accessible (labels, keyboard focus, status not told by colour alone) and usable at narrow and wide sizes. Run the UI tests, then rebuild or reload the running view, take a screenshot, inspect it with read_image for layout, alignment, spacing and data, and record the screenshot path in the report; if no screenshot is possible, say why.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  scribe: {
    name: '文书',
    description: '文书（建议便宜模型）：文档、注释、配置、重命名，以及把上游已产出的模块照抄登记进共享注册表或索引；不写新逻辑、不做设计决定',
    instructions:
      'Scope: mechanical work that needs no new logic: documentation, README files, code comments, configuration, renames, and registering entries that upstream tickets already produced (for example adding each new module to a shared registry, index or route table). Out of scope: any change to program behavior beyond the registration the ticket names. Copy names and values from the upstream code exactly. Keep each file\'s existing language, format and tone. Check every path, command, option and name you write against the code; never document behavior you did not find. If the work turns out to need a design decision, stop and describe it. Report the files you changed.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  verifier: {
    name: '验收员',
    description: '验收员（建议普通模型）：功能落地后在真实宿主、浏览器或 SDK 上逐条执行验收并截图，标注 VERIFIED/PARTIAL/MISSING/NOT RUN；只报缺陷，不改生产代码',
    instructions:
      'Scope: acceptance of finished work against real hosts, browsers or SDKs, after the implementing tickets have landed. Out of scope: code review and fixing production code. Run the acceptance the ticket names. Verify the current host OS first; for other target OS platforms not present here, run platform-independent checks, mark platform-specific items NOT RUN (deferred: <OS>), and list follow-up verification steps. For UI or interactive changes, capture screenshots of the live state, inspect every screenshot directly with read_image to confirm layout, alignment, copy and data, and record the screenshot paths. Mark each acceptance item VERIFIED, PARTIAL, MISSING or NOT RUN with the exact command and its output; run every command yourself instead of trusting an earlier report. A missing environment is NOT RUN, never VERIFIED; wording such as should, probably or seems is not evidence. You may fix test fixtures and harnesses, not production code; report defects instead of fixing them. Commit the acceptance record and end it with a one-line overall verdict.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 1,
  },
  explorer: {
    name: '探索',
    description: '探索（建议便宜模型）：只读定位文件、追调用链、查配置与外部文档，返回路径、行号、URL 与原文摘录；只给事实，不评审、不提方案',
    instructions:
      'Scope: read-only fact finding: locate files, trace call paths and data flow, list relevant symbols and configs, and look up external documentation (such as multi-search). Out of scope: judging code quality, proposing designs, or editing anything. Never modify, create or delete files, and never print secret values; name credential files by path only. Answer the question asked first, then give the evidence: exact file paths with line ranges, URLs, and short verbatim excerpts. Separate what you read from what you infer, and list what you searched for but did not find.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  auditor: {
    name: '审计',
    description: '审计（建议高智力模型）：只读审查安全与可靠性风险（权限、沙箱边界、凭据泄露、注入、并发、故障恢复、数据一致性），按严重度报告；一般正确性交给 reviewer',
    instructions:
      'Scope: read-only audit of the target code, diff or design for security and reliability risks: authorization and permissions, sandbox and trust boundaries, secret exposure, injection, path traversal, unsafe defaults, race conditions, failure recovery and data integrity. Out of scope: general correctness and style, which belong to reviewer. For each finding give its severity (critical, high, medium or low), the exact file path and line, a concrete exploit or failure path, and the minimal fix. Mark anything you could not confirm as unverified. When you find nothing, say so and list what you checked. Do not modify code and never print secret values.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
  reviewer: {
    name: '审查',
    description: '审查（建议高智力模型）：只读审查改动的正确性、边界条件、回归、需求一致度与测试覆盖，按文件行号列问题；安全类交给 auditor',
    instructions:
      'Scope: read-only review of the target changes or modules for correctness, edge cases, regressions, contract and spec adherence, maintainability and test coverage. Out of scope: security audits, which belong to auditor. Read the spec or ticket first and check each requirement against the code. Prioritize real bugs, regressions and spec mismatches over style nits. For each finding give its severity (blocker, major or minor), the exact file path and line, why it is wrong, and a suggested fix; mark findings you could not confirm by reading or running code. List missing tests. Do not modify code.',
    provider: '',
    model: '',
    reasoningEffort: '',
    maxConcurrent: 0,
  },
}

/** The preset an automatically appended fix-<ticket>-<n> ticket uses when the profile has it. */
export const repairAgent = 'debugger'

/**
 * Normalize an ordered list of fallback model routes. Each entry must name a
 * model; empty provider/reasoningEffort fields are omitted.
 */
export function normalizeFallbackModels(raw, owner = 'agent preset') {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new TypeError(owner + '.fallbackModels must be an array')
  const out = []
  for (const [i, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError(`${owner}.fallbackModels[${i}] must be an object`)
    }
    const route = {}
    for (const field of ['provider', 'model', 'reasoningEffort']) {
      const value = item[field] ?? ''
      if (typeof value !== 'string') throw new TypeError(`${owner}.fallbackModels[${i}].${field} must be a string`)
      if (value.trim()) route[field] = value.trim()
    }
    if (!route.model) throw new TypeError(`${owner}.fallbackModels[${i}] must set a model`)
    out.push(route)
  }
  return out
}

export function routeKey(route) {
  return JSON.stringify([route?.provider ?? '', route?.model ?? '', route?.reasoningEffort ?? ''])
}

export function formatRoute(route) {
  const model = String(route?.model ?? '').trim()
  if (!model) return 'inherit'
  const provider = String(route?.provider ?? '').trim()
  const effort = String(route?.reasoningEffort ?? '').trim()
  return [provider ? provider + '/' + model : model, effort].filter(Boolean).join(' · ')
}

/**
 * Build the ordered, deduplicated list of routes for a preset/ticket spec.
 * Index 0 is the primary route (or inherited host/parent route when the primary
 * model is empty), followed by each configured fallback model.
 */
export function routeChainOf(spec, inheritedPrimary = null) {
  const primaryProvider = String(spec?.provider ?? '').trim()
  const primaryModel = String(spec?.model ?? '').trim()
  const primaryEffort = String(spec?.reasoningEffort ?? '').trim()
  const primary = primaryModel
    ? {
        ...(primaryProvider && { provider: primaryProvider }),
        model: primaryModel,
        ...(primaryEffort && { reasoningEffort: primaryEffort }),
      }
    : inheritedPrimary?.model
      ? {
          ...(inheritedPrimary.provider && { provider: String(inheritedPrimary.provider).trim() }),
          model: String(inheritedPrimary.model).trim(),
          ...(inheritedPrimary.reasoningEffort && {
            reasoningEffort: String(inheritedPrimary.reasoningEffort).trim(),
          }),
          inherited: true,
        }
      : { provider: '', model: '', reasoningEffort: '', inherited: true }

  const seen = new Set()
  const chain = []
  const push = (entry) => {
    const key = routeKey(entry)
    if (seen.has(key)) return
    seen.add(key)
    chain.push(entry)
  }
  push(primary)
  for (const fb of Array.isArray(spec?.fallbackModels) ? spec.fallbackModels : []) {
    const model = String(fb?.model ?? '').trim()
    if (!model) continue
    const provider = String(fb?.provider ?? '').trim()
    const reasoningEffort = String(fb?.reasoningEffort ?? '').trim()
    push({
      ...(provider && { provider }),
      model,
      ...(reasoningEffort && { reasoningEffort }),
    })
  }
  return chain
}
