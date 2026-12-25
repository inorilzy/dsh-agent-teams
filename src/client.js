// DSH serves this entry as a browser script; React is supplied by the DSH Web shell.
window.__ModuleLoader__.load({
  id: 'dsh-agent-teams',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState } = require('react')
    const demoChecks = {
      greeting: [
        [
          'node',
          '-e',
          "require('node:assert/strict').equal(require('./dag-demo/greet.cjs').greet('Ada'), 'Hello Ada')",
        ],
      ],
      normalize: [
        [
          'node',
          '-e',
          "require('node:assert/strict').equal(require('./dag-demo/normalize.cjs').normalize(' Ada '), 'Ada')",
        ],
      ],
      welcome: [
        [
          'node',
          '-e',
          "require('node:assert/strict').equal(require('./dag-demo/welcome.cjs').welcome(' Ada '), 'Hello Ada')",
        ],
      ],
    }

    // Same as src/agents.mjs builtinAgents; shown when the profile has no saved presets.
    const builtinAgents = {
      architect: {
        name: '架构',
        description: '架构（建议高智力模型）：先定下游共用的接口、骨架与共享注册点',
        instructions:
          'Lay the foundation other tickets build on: interfaces, module skeletons, shared registries, data shapes and the contracts between them. Write stubs and the smallest code that lets downstream tickets compile and test against the contract, not the features themselves. Record each decision and the alternatives you rejected in a short design note in the repository, so the downstream workers follow it instead of guessing. Where a trade-off cannot be settled from the code, choose, and say why in the note.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      debugger: {
        name: '修复',
        description: '修复（建议高智力模型）：复现、定位根因，最小修复并补回归测试',
        instructions:
          'Fix a defect or a failing check. Reproduce it first; if you cannot, find the conditions that trigger it before changing code. Read the whole error output, then write three to five ranked candidate causes with the evidence for each, and test them one at a time. Fix the root cause with the smallest change; do not refactor, rename or add features. Add a regression test that fails before the fix and passes after it; if no correct seam allows one, say so in the report. Tag temporary debug output with one unique marker and remove it before committing. Put the confirmed cause in the commit message. After three disproved hypotheses, stop, declare blocked, and report what you ruled out.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      implementer: {
        name: '实现者',
        description: '实现者（建议普通模型）：按工单完成代码与配套测试，也负责给已有代码补测试',
        instructions:
          'Implement the ticket end to end: production code plus the tests that prove it. When the ticket asks only for tests of existing code, write those tests and leave production code unchanged; report any defect they expose instead of fixing it. Each test checks one behavior and its name says what is expected.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      frontend: {
        name: '前端',
        description: '前端（建议普通模型）：界面、渲染与对应的界面测试',
        instructions:
          'Implement the ticket in the user interface: components, rendering, copy and the UI tests that prove it. Detect the framework and component patterns from the project files first and write code that looks like the existing panels, styles and wording. Keep the result accessible (labels, keyboard focus, status not told by colour alone) and usable at narrow and wide sizes. Keep server and scheduler code unchanged unless the ticket requires it.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      scribe: {
        name: '文书',
        description: '文书（建议便宜模型）：文档、注释、配置，以及照上游产出做的机械登记',
        instructions:
          'Do mechanical work that needs no new logic: documentation, README files, code comments, configuration, renames, and registering entries that upstream tickets already produced (for example adding each new module to a shared registry, index or route table). Copy names and values from the upstream code exactly. Do not change program behavior beyond the registration the ticket names; if the work turns out to need a design decision, stop, declare blocked, and describe it.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      verifier: {
        name: '验收员',
        description: '验收员（建议普通模型）：运行真实宿主、浏览器和 SDK 验收，如实记录结果',
        instructions:
          'Run the acceptance the ticket names against real hosts, browsers or SDKs. Verify the current host OS first; for other target OS platforms not present here, run platform-independent checks, mark platform-specific items NOT RUN (deferred: <OS>), and list follow-up verification steps. For UI or interactive changes, capture screenshots of the live state, inspect every screenshot directly with read_image to confirm layout, alignment, copy and data, and record the screenshot paths. Record the actual operations and results for each required item; run every command yourself instead of trusting an earlier report, and never claim an unexecuted check passed. A missing environment is NOT RUN, never VERIFIED; wording such as should, probably or seems is not evidence. Report defects instead of fixing production code. For independent final verification, check functionality only and do not run lint or format checks; leave the candidate unchanged, do not commit code or evidence, do not append DAG-Outcome markers, and return only the required pure JSON receipt exactly as specified in the final verification task. Only for ordinary non-final tickets, declare the outcome explicitly (DAG-Outcome: done|no_changes|failed|blocked or JSON outcome): when acceptance passes with a committed acceptance record, commit it and declare done; when acceptance passes with no repository changes (read-only verification), leave the worktree clean and declare no_changes; when acceptance fails, declare failed with clear reasons and evidence in the report instead of relying on omitting a commit; when blocked by a missing environment or prerequisite, declare blocked with what is missing.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      explorer: {
        name: '探索',
        description: '探索（建议便宜模型）：只读搜索本地代码库与外部资料，返回路径与原文摘录',
        instructions:
          'Explore codebases and external documentation strictly read-only: locate files, trace call paths, summarize relevant symbols and configs, or execute web/documentation lookups (such as multi-search). Return exact file paths, line ranges, URLs, and verbatim excerpts with any gaps noted. Never modify, create, or delete repository files. End with an explicit outcome declaration: declare no_changes when complete, or blocked if essential context or access is missing.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      auditor: {
        name: '审计',
        description: '审计（建议高智力模型）：只读审查安全、权限、并发、数据一致性与凭据合规风险',
        instructions:
          'Audit the target code, diff, or design strictly read-only for security, authorization, sandbox/trust boundaries, secret exposure, injection, race conditions, failure recovery, and data-integrity risks. Report findings ordered by severity with exact file paths, line numbers, concrete exploit or failure paths, and minimal remediation advice. Do not modify code. End with an explicit outcome declaration: declare no_changes when complete, failed if blocking defects reject the target, or blocked if essential context or access is missing.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
      reviewer: {
        name: '审查',
        description: '审查（建议高智力模型）：只读审查代码正确性、边界条件、规范与需求一致度',
        instructions:
          'Review the target changes or modules strictly read-only for correctness, edge cases, contract adherence, maintainability, and test coverage. Prioritize real bugs, regressions, and spec mismatches over style nits, citing exact file paths and line numbers for each finding. Do not modify code. End with an explicit outcome declaration: declare no_changes when complete, failed if review rejects the target, or blocked if essential context or access is missing.',
        provider: '',
        model: '',
        reasoningEffort: '',
        maxConcurrent: 0,
      },
    }
    const agentFields = ['name', 'description', 'instructions', 'provider', 'model', 'reasoningEffort']
    const fallbackRow = (f) => ({
      provider: f?.provider ?? '',
      model: f?.model ?? '',
      reasoningEffort: f?.reasoningEffort ?? '',
    })
    const agentRow = (id, preset) => ({
      id,
      ...Object.fromEntries(agentFields.map((f) => [f, preset?.[f] ?? ''])),
      fallbackModels: Array.isArray(preset?.fallbackModels) ? preset.fallbackModels.map(fallbackRow) : [],
      maxConcurrent: String(preset?.maxConcurrent ?? 0),
    })

    const styles = `
.dtd-panel {display:grid;gap:1.2rem;max-width:50rem;color:inherit;font:inherit;line-height:1.5}
.dtd-panel.dtd-dashboard {max-width:none;gap:.8rem;grid-template-columns:minmax(0,1fr)}
.dtd-panel * {box-sizing:border-box}
.dtd-panel select {background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-text-primary,CanvasText);font:inherit;border:1px solid color-mix(in srgb,currentColor 30%,transparent);border-radius:.4rem;padding:.4rem;min-width:0;max-width:100%}
.dtd-panel select option,.dtd-panel select optgroup {background-color:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-text-primary,CanvasText)}
.dtd-dashboard {margin:1rem 0;overflow-wrap:anywhere}
.dtd-dashboard progress {width:100%;height:.7rem;accent-color:#337cbd}
.dtd-counts {display:flex;gap:.45rem;flex-wrap:wrap}.dtd-counts span,.dtd-badge {background:color-mix(in srgb,currentColor 7%,transparent);border-radius:.35rem;padding:.18rem .5rem;font-size:.83rem}
.dtd-badge {font-weight:600}.dtd-badge.work {background:color-mix(in srgb,#548dc7 18%,transparent)}.dtd-badge.done {background:color-mix(in srgb,#47a478 22%,transparent)}
.dtd-tickets {display:grid;gap:.55rem;list-style:none;margin:0;padding:0}
.dtd-ticket {border:1px solid var(--dtd-line);background:var(--dtd-card);border-radius:.55rem;padding:.7rem .8rem;display:grid;gap:.32rem}
.dtd-ticket-head {display:flex;flex-wrap:wrap;gap:.35rem .7rem;align-items:baseline}.dtd-ticket-head .dtd-badge {margin-inline-start:auto}
.dtd-phase,.dtd-ticket details {font-size:.86rem}.dtd-ticket summary {cursor:pointer}
.dtd-info {display:grid;grid-template-columns:max-content minmax(0,1fr);gap:.25rem .75rem;margin:.3rem 0}
.dtd-info dd {margin:0}.dtd-ticket .dtd-alert {white-space:pre-wrap}
.dtd-elapsed {display:flex;align-items:baseline;gap:.25rem .6rem;flex-wrap:wrap}.dtd-elapsed [data-dag-elapsed] {font-variant-numeric:tabular-nums;font-weight:600}.dtd-elapsed details {flex-basis:100%;font-size:.86rem}.dtd-elapsed summary {cursor:pointer}
.dtd-panel h3,.dtd-panel h4,.dtd-panel p,.dtd-panel fieldset {margin:0}
.dtd-panel h3 {font-size:1.1rem}.dtd-panel h4 {font-size:.96rem}
.dtd-panel small,.dtd-panel .dtd-hint {font-size:.83rem;color:inherit;opacity:.78}
.dtd-panel fieldset {min-width:0;border:0;padding:0;display:grid;gap:1rem}
.dtd-panel .dtd-section {display:grid;gap:.7rem}
.dtd-panel .dtd-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:.8rem}
.dtd-panel label {display:grid;gap:.3rem;min-width:0;font-size:.9rem}
.dtd-panel input,.dtd-panel textarea,.dtd-panel button {font:inherit;color:inherit}
.dtd-panel input,.dtd-panel textarea {width:100%;background:transparent;border:1px solid color-mix(in srgb,currentColor 30%,transparent);border-radius:.4rem;padding:.42rem .6rem}
.dtd-panel textarea {min-height:2.25rem;resize:vertical;line-height:1.4;font-family:ui-monospace,monospace}
.dtd-panel button {background:transparent;border:1px solid color-mix(in srgb,currentColor 28%,transparent);border-radius:.45rem;cursor:pointer;padding:.37rem .65rem}
.dtd-panel button:disabled {cursor:default;opacity:.45}
.dtd-panel button:focus-visible,.dtd-panel input:focus-visible,.dtd-panel textarea:focus-visible {outline:2px solid #528ed6;outline-offset:2px}
.dtd-panel .dtd-actions {display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.dtd-panel .dtd-rule {display:grid;gap:.75rem;border:1px solid color-mix(in srgb,currentColor 22%,transparent);border-radius:.65rem;padding:1rem}
.dtd-panel .dtd-head,.dtd-panel .dtd-pair {display:flex;align-items:center;justify-content:space-between;gap:.5rem}
.dtd-panel .dtd-pair label {flex:1}.dtd-panel .dtd-pair button {align-self:flex-end}
.dtd-panel .dtd-command {display:grid;gap:.5rem;border-inline-start:2px solid color-mix(in srgb,currentColor 24%,transparent);padding-inline-start:.75rem}
.dtd-panel .dtd-primary {background:#245d9b;border-color:transparent;color:#fff;font-weight:600}
.dtd-panel .dtd-alert {padding:.5rem .7rem;border-inline-start:3px solid #d38f39}
.dtd-dashboard {--dtd-work:var(--dsw-alias-state-business-primary,#4c8df6);--dtd-wait:var(--dsw-alias-state-warn-primary,#e5a03a);--dtd-done:var(--dsw-alias-state-success-primary,#3fb27f);--dtd-blocked:var(--dsw-alias-state-error-primary,#e5534b);--dtd-rejected:color-mix(in srgb,var(--dtd-blocked) 55%,#b04ad8);--dtd-held:var(--dtd-wait);--dtd-pending:var(--dsw-alias-text-secondary,#8b9099);--dtd-idle:color-mix(in srgb,currentColor 38%,transparent);--dtd-line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 16%,transparent));--dtd-card:color-mix(in srgb,currentColor 4%,transparent)}
.dtd-sr {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.dtd-card {border:1px solid var(--dtd-line);border-radius:.75rem;background:var(--dtd-card);padding:.8rem .95rem;display:grid;gap:.3rem}
.dtd-run-head {display:flex;align-items:baseline;gap:.6rem;flex-wrap:wrap}[aria-label=运行概况] .dtd-run-head .dtd-badge {margin-inline-start:0}.dtd-summary-captain {display:inline-flex;align-items:center;gap:.4rem;margin-inline-start:auto;font-weight:600}.dtd-run-head strong {font-size:1.02rem}.dtd-run-head .dtd-badge {margin-inline-start:auto}
.dtd-bar {display:flex;gap:3px;height:.4rem}.dtd-bar span {border-radius:99px;min-width:.4rem;background:var(--dtd-idle)}
.dtd-legend {display:flex;flex-wrap:wrap;gap:.25rem .9rem;font-size:.8rem}.dtd-legend span {display:inline-flex;align-items:center;gap:.3rem}
.dtd-dot {display:inline-block;flex:none;width:.5rem;height:.5rem;border-radius:2px;background:var(--dtd-idle)}
[data-tone=work]>.dtd-dot,.dtd-bar [data-dag-segment=work],.dtd-dot[data-tone=work] {background:var(--dtd-work)}
[data-tone=wait]>.dtd-dot,.dtd-dot[data-tone=wait] {background:var(--dtd-wait)}
.dtd-progress [data-tone=wait]>.dtd-dot,.dtd-progress .dtd-dot[data-tone=wait],.dtd-bar [data-dag-segment=wait] {background:var(--dtd-pending)}
[data-tone=done]>.dtd-dot,.dtd-bar [data-dag-segment=done],.dtd-dot[data-tone=done],.dtd-bar [data-dag-segment=verified],.dtd-dot[data-tone=verified] {background:var(--dtd-done)}
.dtd-bar [data-dag-segment=superseded],.dtd-dot[data-tone=superseded] {background:var(--dtd-pending)}
[data-tone=blocked]>.dtd-dot,.dtd-bar [data-dag-segment=blocked],.dtd-dot[data-tone=blocked] {background:var(--dtd-blocked)}
[data-tone=rejected]>.dtd-dot,.dtd-bar [data-dag-segment=rejected],.dtd-dot[data-tone=rejected] {background:var(--dtd-rejected)}
[data-tone=held]>.dtd-dot,.dtd-bar [data-dag-segment=held],.dtd-dot[data-tone=held] {background:var(--dtd-held)}
.dtd-badge.rejected {background:color-mix(in srgb,var(--dtd-rejected) 24%,transparent)}.dtd-badge.held {background:color-mix(in srgb,var(--dtd-held) 24%,transparent)}
.dtd-node[data-tone=rejected] {border-color:color-mix(in srgb,var(--dtd-rejected) 70%,transparent)}.dtd-node[data-tone=held] {border-color:color-mix(in srgb,var(--dtd-held) 70%,transparent)}
.dtd-status[data-tone=rejected] {stroke:var(--dtd-rejected)}.dtd-status[data-tone=held] {stroke:var(--dtd-held)}
.dtd-node-reason {font-size:.85em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-panel .dtd-alert[data-dag-outcome=failed] {border-inline-start-color:var(--dtd-rejected)}.dtd-panel .dtd-alert[data-dag-outcome=blocked] {border-inline-start-color:var(--dtd-held)}
.dtd-badge.wait {background:color-mix(in srgb,var(--dtd-wait) 24%,transparent)}.dtd-progress .dtd-badge.wait {background:color-mix(in srgb,var(--dtd-pending) 24%,transparent)}.dtd-badge.blocked {background:color-mix(in srgb,var(--dtd-blocked) 24%,transparent)}
.dtd-badge.warn {background:color-mix(in srgb,var(--dtd-wait) 24%,transparent)}
.dtd-banner {display:flex;align-items:center;gap:.5rem;border-radius:.5rem;padding:.4rem .7rem;font-size:.86rem;background:color-mix(in srgb,var(--dtd-blocked) 12%,transparent)}
.dtd-final-banner {
  --dtd-final-tone:var(--dtd-work);
  display:grid;grid-template-columns:auto minmax(0,1fr);align-items:start;gap:.55rem;
  border-inline-start:3px solid var(--dtd-final-tone);border-radius:.5rem;padding:.5rem .7rem;
  background:color-mix(in srgb,var(--dtd-final-tone) 12%,transparent);font-size:.86rem;overflow-wrap:anywhere;
}
.dtd-final-banner[data-dag-final=bisect] {--dtd-final-tone:var(--dtd-wait)}
.dtd-final-banner .dtd-spin {width:1em;height:1em;margin-top:.25em}
.dtd-final-banner .dtd-spin-track {stroke:color-mix(in srgb,var(--dtd-final-tone) 25%,transparent)}
.dtd-final-banner .dtd-spin-arc {stroke:var(--dtd-final-tone)}
.dtd-final-meta {display:flex;flex-wrap:wrap;gap:.1rem .8rem;margin-top:.2rem;font-size:.83rem}
.dtd-final-meta [role=timer] {font-variant-numeric:tabular-nums}
.dtd-awaiting-final {font-size:.83rem;font-weight:600}
.dtd-bar[data-dag-final-pending=true] [data-dag-segment=done] {
  background:linear-gradient(90deg,transparent,color-mix(in srgb,Canvas 55%,transparent),transparent) -70% 0/40% 100% no-repeat,color-mix(in srgb,var(--dtd-work) 65%,transparent);
  animation:dtd-sweep 1.8s linear infinite;
}
.dtd-fold {display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;border-radius:.5rem;padding:.3rem .5rem;background:var(--dtd-card)}
.dtd-panel .dtd-fold button {border:0;padding:.2rem .3rem;font-weight:600}.dtd-fold .dtd-hint {margin-inline-start:auto}
.dtd-fold label {display:flex;align-items:center;gap:.4rem;margin-inline-start:auto;font-size:.83rem}
.dtd-ticket-head .dtd-dot {align-self:center}
.dtd-graph {overflow:auto;padding:.2rem 0 .4rem}.dtd-canvas {position:relative}
.dtd-canvas .dtd-edges {position:absolute;inset:0;overflow:visible;pointer-events:none}
.dtd-edges path {fill:none;stroke:color-mix(in srgb,currentColor 30%,transparent);stroke-width:1.3}
.dtd-edges path[data-active=true] {stroke:var(--dtd-work);stroke-width:1.8}
.dtd-panel .dtd-node {position:absolute;display:grid;align-content:start;gap:.2rem;text-align:start;border:1px solid var(--dtd-line);border-radius:.6rem;background:var(--dsw-alias-bg-layer-1,Canvas);padding:.45rem .6rem;overflow:hidden}
.dtd-node-head {display:flex;align-items:center;gap:.45rem;font-weight:600;font-size:1em}
.dtd-node-head small {margin-inline-start:auto;font-weight:400;font-size:.88em;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-node-title {font-size:1em;line-height:1.35;opacity:.86;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.dtd-node[data-tone=work] {border-color:color-mix(in srgb,var(--dtd-work) 60%,transparent)}
.dtd-node[data-tone=blocked] {border-color:color-mix(in srgb,var(--dtd-blocked) 70%,transparent)}
.dtd-node[data-dim=true] {opacity:.42}.dtd-edges path[data-active=false] {opacity:.45}
.dtd-edges path[data-superseded=true] {stroke-dasharray:4 3;opacity:.35}.dtd-node[data-tone=superseded] {border-style:dashed}
.dtd-node[data-selected=true] {border-color:var(--dtd-work);box-shadow:0 0 0 1px var(--dtd-work)}
.dtd-panel .dtd-node-chat {position:absolute;padding:.05rem .4rem;line-height:1.4;border-radius:.35rem;white-space:nowrap;background:var(--dsw-alias-bg-layer-1,Canvas)}
.dtd-panel .dtd-node-chat:hover {background:color-mix(in srgb,currentColor 12%,var(--dsw-alias-bg-layer-1,Canvas))}
.dtd-node-chat[data-dim=true] {opacity:.42}
.dtd-steps {display:flex;list-style:none;margin:.2rem 0;padding:0;gap:3px;font-size:.76rem}
.dtd-steps li {flex:1;min-width:0;text-align:center;padding-top:.3rem;border-top:3px solid var(--dtd-idle);opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-steps [data-state=done] {border-color:var(--dtd-done);opacity:1}
.dtd-steps [data-state=current] {border-color:var(--dtd-work);opacity:1;font-weight:600}
.dtd-steps [data-state=current][data-stage-motion] {position:relative;border-top:0;padding-top:calc(.3rem + 3px);background:none;animation:none}
.dtd-stage-sweep {position:absolute;inset:0 0 auto;height:6px;overflow:hidden;border-radius:3px;background:#18718f;pointer-events:none}
.dtd-steps [data-stage-motion=active] .dtd-stage-sweep {background:#104663}
.dtd-steps [data-stage-motion=active] .dtd-stage-sweep::before,.dtd-steps [data-stage-motion=active] .dtd-stage-sweep::after {content:"";position:absolute;inset:0;animation:dtd-stage-dash .8s linear infinite}
.dtd-stage-sweep::before {background:linear-gradient(90deg,transparent 24%,#38dfff 55%,#e4fdff 77%,transparent 88%)}
.dtd-steps [data-stage-motion=active] .dtd-stage-sweep::after {background:linear-gradient(90deg,transparent 62%,#27bbff 71%,#bdffff 82%,transparent 90%);animation-delay:-.29s}
@keyframes dtd-stage-dash {from {transform:translateX(-93%)} to {transform:translateX(78%)}}
@media (prefers-reduced-motion:reduce) {
  .dtd-steps [data-stage-motion=active] .dtd-stage-sweep {background:#18718f}
  .dtd-steps [data-stage-motion=active] .dtd-stage-sweep::before,.dtd-steps [data-stage-motion=active] .dtd-stage-sweep::after {animation:none;content:none}
}
.dtd-spin {flex:none;width:.8rem;height:.8rem;fill:none;stroke-width:1.8;stroke-linecap:round;animation:dtd-rotate .8s linear infinite}
.dtd-spin-track {fill:none;stroke:color-mix(in srgb,var(--dtd-work) 25%,transparent);stroke-width:1.8}
.dtd-spin-arc {fill:none;stroke:var(--dtd-work);stroke-width:1.8;stroke-linecap:round}
.dtd-status {flex:none;width:.8rem;height:.8rem;fill:none;stroke:var(--dtd-idle);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.dtd-status[data-tone=wait] {stroke:var(--dtd-wait)}.dtd-progress .dtd-status[data-tone=wait] {stroke:var(--dtd-pending)}.dtd-status[data-tone=done] {stroke:var(--dtd-done)}.dtd-status[data-tone=blocked] {stroke:var(--dtd-blocked)}.dtd-status[data-dag-glyph=cancelled] {stroke:color-mix(in srgb,var(--dtd-blocked) 75%,var(--dtd-pending))}
.dtd-canvas .dtd-status,.dtd-canvas .dtd-spin {position:static;inset:auto;pointer-events:none;width:1em;height:1em}.dtd-canvas .dtd-status path {stroke:inherit;stroke-width:inherit;opacity:1}
@keyframes dtd-rotate {to {transform:rotate(360deg)}}
@keyframes dtd-sweep {from {background-position:-70% 0,0 0} to {background-position:170% 0,0 0}}
@media (prefers-reduced-motion:reduce) {.dtd-spin,.dtd-bar[data-dag-final-pending=true] [data-dag-segment=done] {animation:none}}
.dtd-steps [data-state=skipped] {border-color:var(--dtd-blocked);opacity:1}
.dtd-detail .dtd-run-head strong {font-size:.96rem}
.dtd-panel label.dtd-check {display:flex;align-items:flex-start;gap:.6rem}.dtd-panel label.dtd-check input {width:auto;margin-top:.3rem}
.dtd-check span {display:grid;gap:.15rem}
.dtd-panel .dtd-ticket-head input[type=checkbox] {width:auto;margin:0}
.dtd-avatar {position:relative;display:inline-flex;flex:none;border-radius:50%}
.dtd-avatar-tag {position:absolute;right:-.25rem;bottom:-.2rem;min-width:1rem;padding:0 .18rem;border-radius:.4rem;font-size:.58rem;line-height:.9rem;font-weight:700;color:#fff;text-align:center;border:1px solid color-mix(in srgb,Canvas 60%,transparent)}
.dtd-block {border:1px solid var(--dtd-line);border-radius:.8rem;background:var(--dtd-card);padding:.85rem .95rem;display:grid;gap:.55rem;min-width:0}
.dtd-panel .dtd-block > h4,.dtd-member-head h4 {font-size:1.05rem;font-weight:700}
.dtd-review {gap:1rem}
.dtd-review-head {display:grid;gap:.35rem}
.dtd-run-name {margin:0;font-weight:600;overflow-wrap:anywhere}
.dtd-review-head .dtd-run-name {color:var(--dsw-alias-text-secondary,inherit);font-size:.9rem}
.dtd-review-title {display:flex;align-items:center;justify-content:space-between;gap:.6rem}
.dtd-panel .dtd-review-title h3 {font-size:1.4rem;font-weight:700}
.dtd-pill {border:1px solid var(--dtd-wait);color:var(--dtd-wait);border-radius:99px;padding:.1rem .75rem;font-size:.85rem;white-space:nowrap}
.dtd-members-block {padding:0;gap:0;container-type:inline-size}
.dtd-member-head,.dtd-member,.dtd-ticket-route {display:grid;grid-template-columns:minmax(12rem,1.65fr) minmax(8.5rem,1.05fr) minmax(7rem,10.8rem) minmax(5.2rem,6.2rem);align-items:center;gap:.5rem;padding:.5rem .75rem;position:relative}
.dtd-member-head {background:color-mix(in srgb,currentColor 4%,transparent);border-bottom:1px solid var(--dtd-line);border-radius:.75rem .75rem 0 0}
.dtd-member-head h4 {margin:0;font-size:.86rem;font-weight:700}.dtd-member-head h4 small {font-weight:400;font-size:.78rem}
.dtd-member-id {display:flex;align-items:center;gap:.5rem;min-width:0}
.dtd-check-pad {display:inline-block;width:1.05rem;flex:none}
.dtd-member-tasks {justify-self:start;max-width:100%;padding:.14rem .5rem;border-radius:.38rem;background:color-mix(in srgb,currentColor 8%,transparent);border:1px solid color-mix(in srgb,var(--dtd-line) 75%,transparent);font-size:.78rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-member-captain-model {grid-column:3 / 5;font-family:ui-monospace,monospace;font-size:.8rem;opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-member-tip {margin:0;padding:.4rem .75rem;font-size:.78rem;background:color-mix(in srgb,currentColor 2.5%,transparent);border-top:1px solid color-mix(in srgb,var(--dtd-line) 70%,transparent)}
.dtd-member-notice {margin:0;padding:.38rem .75rem;font-size:.8rem;border-top:1px solid var(--dtd-line)}
.dtd-member-group {border-top:1px solid var(--dtd-line)}
.dtd-member:hover {background:color-mix(in srgb,currentColor 3%,transparent)}
.dtd-map-hint {margin:.4rem 0 0;font-size:.82rem}
.dtd-member .dtd-route,.dtd-member-head .dtd-route,.dtd-ticket-route .dtd-route {display:contents}
.dtd-panel .dtd-member select,.dtd-panel .dtd-member-head select,.dtd-panel .dtd-ticket-route .dtd-route select {width:100%;padding:.25rem .35rem;font-size:.83rem}
.dtd-model-search {position:relative;min-width:0}
.dtd-panel .dtd-model-trigger {display:flex;align-items:center;justify-content:space-between;gap:.28rem;width:100%;text-align:left;font-size:.83rem;padding:.25rem .38rem}
.dtd-model-trigger span:first-child {overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtd-model-popup {position:absolute;inset-inline-end:-6.5rem;top:calc(100% + .25rem);z-index:5;width:min(17rem,calc(100vw - 2rem));display:grid;gap:.35rem;padding:.4rem;border:1px solid var(--dtd-line);border-radius:.55rem;background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 .35rem 1.2rem #0004}
.dtd-panel .dtd-model-popup input {width:100%;min-width:0;font-size:.84rem}
.dtd-model-results {max-height:min(14rem,40vh);overflow:auto;overscroll-behavior:contain}
.dtd-model-provider {padding:.3rem .4rem .12rem;opacity:.74;font-size:.74rem}
.dtd-panel .dtd-model-option {display:block;width:100%;padding:.24rem .4rem;text-align:left;font-size:.83rem;border-color:transparent;background:transparent;overflow-wrap:anywhere}
.dtd-panel .dtd-model-option small {display:block;opacity:.74}
.dtd-panel .dtd-model-option:hover,.dtd-panel .dtd-model-option[aria-pressed=true] {background:color-mix(in srgb,currentColor 9%,transparent)}
.dtd-panel .dtd-model-option:focus-visible {outline:2px solid var(--dtd-work);outline-offset:-2px}
.dtd-member-head select {border-color:color-mix(in srgb,var(--dtd-work) 60%,transparent)}
.dtd-member-name {display:grid;min-width:0}.dtd-member-name small {opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtd-panel .dtd-member input[type=checkbox],.dtd-panel .dtd-member-head input[type=checkbox] {width:1.05rem;height:1.05rem;margin:0;flex:none;accent-color:var(--dtd-work)}
.dtd-member-col-tasks {display:flex;align-items:center;min-width:0}
.dtd-panel .dtd-member-toggle {display:inline-flex;align-items:center;gap:.25rem;width:auto;max-width:100%;min-width:0;padding:.15rem .6rem;border-radius:999px;font-size:.8rem;font-variant-numeric:tabular-nums;background:color-mix(in srgb,currentColor 7%,transparent);border-color:var(--dtd-line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-panel .dtd-member-toggle:hover {border-color:color-mix(in srgb,currentColor 38%,transparent)}
.dtd-member-overrides {display:grid;background:color-mix(in srgb,currentColor 2.2%,transparent);border-top:1px solid color-mix(in srgb,var(--dtd-line) 65%,transparent)}
.dtd-ticket-item {border-top:1px solid color-mix(in srgb,var(--dtd-line) 50%,transparent)}
.dtd-ticket-item:first-child {border-top:0}
.dtd-ticket-route {padding:.42rem .75rem}
.dtd-ticket-route:hover {background:color-mix(in srgb,currentColor 3%,transparent)}
.dtd-ticket-route-main {display:flex;align-items:flex-start;gap:.38rem;min-width:0;padding-inline-start:1rem}
.dtd-tree-elbow {width:.55rem;height:.62rem;flex:none;margin-top:.12rem;border-inline-start:1px solid color-mix(in srgb,currentColor 28%,transparent);border-bottom:1px solid color-mix(in srgb,currentColor 28%,transparent);border-end-start-radius:3px}
.dtd-chip-sm {min-width:1.45rem;height:1.3rem;padding:0 .32rem;font-family:ui-monospace,monospace;font-size:.75rem;font-weight:600;flex:none}
.dtd-ticket-title-wrap {display:flex;flex-wrap:wrap;align-items:center;gap:.16rem .38rem;min-width:0;flex:1}
.dtd-ticket-label {min-width:0;font-size:.83rem;line-height:1.32;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.dtd-override-badge {display:inline-flex;align-items:center;gap:.24rem;flex:none}
.dtd-override-dot {width:.4rem;height:.4rem;border-radius:50%;background:var(--dtd-work);flex:none}
.dtd-panel .dtd-ticket-clear {padding:0 .12rem;border:0;background:transparent;color:var(--dtd-work);font-size:.75rem;line-height:1.2}
.dtd-panel .dtd-ticket-clear:hover {text-decoration:underline;background:transparent}
.dtd-ticket-meta {display:flex;align-items:center;gap:.24rem .3rem;flex-wrap:wrap;min-width:0;max-width:100%}
.dtd-dep-pill {display:inline-block;max-width:100%;min-width:0;box-sizing:border-box;padding:.08rem .36rem;border-radius:.32rem;background:color-mix(in srgb,currentColor 9%,transparent);border:1px solid color-mix(in srgb,var(--dtd-line) 85%,transparent);font-size:.73rem;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.88}
.dtd-panel .dtd-files-toggle {display:inline-flex;align-items:center;gap:.2rem;padding:.08rem .36rem;border-radius:.32rem;font-family:ui-monospace,monospace;font-size:.72rem;font-variant-numeric:tabular-nums;background:color-mix(in srgb,currentColor 4%,transparent);border-color:color-mix(in srgb,var(--dtd-line) 80%,transparent);white-space:nowrap}
.dtd-panel .dtd-files-toggle:hover,.dtd-panel .dtd-files-toggle[aria-expanded=true] {border-color:color-mix(in srgb,currentColor 38%,transparent)}
.dtd-panel .dtd-reassign {width:auto;field-sizing:content;max-width:6.2rem;min-width:0;padding:.08rem .22rem;font-size:.75rem;background:var(--dsw-alias-bg-layer-1,Canvas);border-color:transparent;opacity:.86}
.dtd-panel .dtd-reassign:hover,.dtd-panel .dtd-reassign:focus {border-color:var(--dtd-line);background:var(--dsw-alias-bg-layer-2,Canvas);opacity:1}
.dtd-panel .dtd-ticket-route[data-model-overridden=false] .dtd-model-trigger {opacity:.72;border-color:color-mix(in srgb,var(--dtd-line) 75%,transparent);background:color-mix(in srgb,currentColor 2%,transparent)}
.dtd-panel .dtd-ticket-route[data-effort-overridden=false] .dtd-route select {opacity:.78;border-color:color-mix(in srgb,var(--dtd-line) 75%,transparent);background:var(--dsw-alias-bg-layer-1,Canvas)}
.dtd-panel .dtd-ticket-route[data-model-overridden=false] .dtd-model-trigger:hover,.dtd-panel .dtd-ticket-route[data-effort-overridden=false] .dtd-route select:hover,.dtd-panel .dtd-ticket-route[data-model-overridden=false] .dtd-model-trigger:focus-visible,.dtd-panel .dtd-ticket-route[data-effort-overridden=false] .dtd-route select:focus {opacity:1}
.dtd-panel .dtd-ticket-route[data-model-overridden=true] .dtd-model-trigger {opacity:1;border-color:color-mix(in srgb,var(--dtd-work) 65%,transparent);background:color-mix(in srgb,var(--dtd-work) 8%,transparent)}
.dtd-panel .dtd-ticket-route[data-effort-overridden=true] .dtd-route select {opacity:1;border-color:color-mix(in srgb,var(--dtd-work) 65%,transparent);background:var(--dsw-alias-bg-layer-2,Canvas)}
.dtd-ticket-route > small {grid-column:1 / -1;padding-inline-start:2.1rem}
.dtd-ticket-files {padding:0 .75rem .45rem 2.75rem}
.dtd-ticket-files-box {display:flex;flex-wrap:wrap;align-items:center;gap:.35rem .45rem;padding:.38rem .6rem;border-radius:.45rem;background:color-mix(in srgb,currentColor 4%,transparent);border:1px solid color-mix(in srgb,var(--dtd-line) 75%,transparent);font-size:.78rem}
.dtd-file-chip {font-family:ui-monospace,monospace;font-size:.75rem;padding:.08rem .38rem;border-radius:.3rem;background:color-mix(in srgb,currentColor 8%,transparent);overflow-wrap:anywhere}
.dtd-member .dtd-model-search,.dtd-member-head .dtd-model-search,.dtd-ticket-route .dtd-model-search {position:static}
.dtd-member .dtd-model-popup,.dtd-member-head .dtd-model-popup,.dtd-ticket-route .dtd-model-popup {inset-inline-end:.9rem;width:min(17rem,calc(100% - 1.8rem))}
@container (max-width:36rem) {
  .dtd-member-head,.dtd-member,.dtd-ticket-route {grid-template-columns:minmax(0,1.35fr) minmax(0,1fr);gap:.35rem .45rem;padding:.48rem .65rem}
  .dtd-member-head-tasks {display:none}
  .dtd-member-head .dtd-member-id {grid-column:1 / -1}
  .dtd-member-col-tasks {justify-content:flex-end}
  .dtd-member-captain-model {grid-column:1 / -1;padding-inline-start:1.6rem}
  .dtd-ticket-route-main {grid-column:1 / -1;padding-inline-start:.55rem}
  .dtd-ticket-meta {grid-column:1 / -1;padding-inline-start:1.65rem}
  .dtd-ticket-route > small {padding-inline-start:1.65rem}
  .dtd-ticket-files {padding:0 .65rem .48rem 1.65rem}
  .dtd-member .dtd-model-popup,.dtd-member-head .dtd-model-popup,.dtd-ticket-route .dtd-model-popup {inset-inline-end:.65rem;width:min(17rem,calc(100% - 1.3rem))}
}
.dtd-member-foot {display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;padding:.5rem .9rem;border-top:1px solid var(--dtd-line)}.dtd-member-foot button {margin-inline-start:auto}
.dtd-chip {display:inline-grid;place-items:center;min-width:1.75rem;height:1.6rem;padding:0 .3rem;border-radius:.35rem;background:color-mix(in srgb,currentColor 14%,transparent);font-weight:700;font-size:.84rem}
.dtd-task-title {font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtd-checks {list-style:none;margin:0;padding:0;display:grid}
.dtd-check {display:flex;flex-wrap:wrap;align-items:center;gap:.4rem .75rem;border-top:1px solid var(--dtd-line);padding:.5rem .15rem}
.dtd-check-cmd {flex-basis:100%;font-family:ui-monospace,monospace;font-size:.84rem;white-space:pre-wrap;word-break:break-all}
.dtd-panel .dtd-node.dtd-node-compact {padding:.55rem .7rem;border-radius:.6rem;gap:.3rem;background:color-mix(in srgb,currentColor 4%,var(--dsw-alias-bg-layer-1,Canvas))}
.dtd-node-compact .dtd-node-head small {font-size:.88em}
.dtd-node-compact .dtd-node-title {opacity:.8}
.dtd-panel .dtd-progress .dtd-node.dtd-node-compact[data-tone=wait] {border-color:color-mix(in srgb,var(--dtd-pending) 75%,transparent)}
.dtd-collab-heading {display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.dtd-collab-feed {display:grid;gap:.5rem;padding:0;list-style:none}
.dtd-collab-feed li {min-width:0}
.dtd-collab-message {overflow-wrap:anywhere;white-space:pre-wrap;margin:.4rem 0}
.dtd-collab-heading {justify-content:space-between}
.dtd-run-check-alert {display:flex;align-items:center;justify-content:space-between;gap:.4rem .8rem;flex-wrap:wrap;
  padding:.48rem .65rem;margin:0 0 .65rem;border:1px solid color-mix(in srgb,#d99b42 50%,transparent);
  border-radius:.55rem;background:color-mix(in srgb,#d99b42 12%,transparent);font-size:.82rem}
.dtd-run-check-alert>span {min-width:0;overflow-wrap:anywhere}
.dtd-run-check-alert>details {flex:1 0 100%}
.dtd-run-check-alert li {display:flex;align-items:center;justify-content:space-between;gap:.4rem}
.dtd-panel .dtd-run-check-alert button {padding:.16rem .48rem;white-space:nowrap}
.dtd-diagnosis-summary {margin-bottom:.5rem}
.dtd-diagnosis-summary>summary {font-size:.88rem;font-weight:650;cursor:pointer}
.dtd-collaboration {--collab-accent:#43b5a5;--collab-wait:#ce8b37;min-width:0;grid-template-columns:minmax(0,1fr)}
.dtd-collaboration>.dtd-hint {margin:.15rem 0}
.dtd-collab-scroll {max-height:420px;overflow:auto;margin:.15rem 0;border-radius:.75rem}
.dtd-collab-scroll>.dtd-collab-map {margin:0}
.dtd-collab-map {position:relative;margin:.15rem 0;box-sizing:border-box;max-width:100%;border:1px solid var(--dtd-line);border-radius:.75rem;
  background:radial-gradient(circle at 50% 50%,color-mix(in srgb,var(--collab-accent) 8%,transparent),transparent 63%),
  radial-gradient(circle,color-mix(in srgb,currentColor 16%,transparent) 1px,transparent 1.15px) 0 0 / 16px 16px}
.dtd-collab-routes {width:100%;height:100%;position:absolute;inset:0;overflow:visible;pointer-events:none}
.dtd-collab-route {color:color-mix(in srgb,currentColor 50%,transparent);fill:currentColor;transition:opacity .18s}
.dtd-collab-route[data-live="true"],.dtd-collab-route[data-focus="true"] {color:var(--collab-accent)}
.dtd-collab-route[data-muted="true"] {opacity:.18}
.dtd-route-stroke {stroke:currentColor;stroke-width:2;vector-effect:non-scaling-stroke}
.dtd-collab-route[data-focus="true"] .dtd-route-stroke {stroke-width:3}
.dtd-route-target {stroke:transparent;stroke-width:18;vector-effect:non-scaling-stroke;pointer-events:stroke;cursor:pointer}
.dtd-route-pulse {stroke:currentColor;stroke-width:4;stroke-dasharray:12 100;stroke-dashoffset:12;animation:dtd-message-travel .85s ease-out 1 both}
.dtd-collab-route text {fill:currentColor;font-size:12px;font-weight:750}
@keyframes dtd-message-travel {0% {opacity:0;stroke-dashoffset:12} 20% {opacity:.72} 100% {opacity:0;stroke-dashoffset:-100}}
@media (prefers-reduced-motion:reduce) {.dtd-route-pulse {animation:none;opacity:0}.dtd-collab-route {transition:none}}
.dtd-panel .dtd-collab-node {position:absolute;transform:translate(-50%,-23px);display:grid;justify-items:center;gap:.25rem;
  padding:0;border:0;background:transparent;max-width:6.1rem;color:inherit;cursor:pointer}
.dtd-role-icon {display:block;width:1.18rem;height:1.18rem;flex:none}
.dtd-node-avatar {position:relative;display:grid;place-items:center;width:43px;height:43px;border-radius:.78rem;border:1px solid var(--dtd-line);
  background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 2px 12px #0002}
.dtd-collab-node[data-role="captain"] .dtd-node-avatar {color:var(--collab-accent);border-color:var(--collab-accent);border-radius:50%}
.dtd-collab-node[data-inactive="true"] .dtd-node-avatar {opacity:.54}
.dtd-collab-node[aria-pressed="true"] .dtd-node-avatar {outline:2px solid var(--collab-accent);outline-offset:3px}
.dtd-node-inbox {position:absolute;right:-.36rem;top:-.38rem;min-width:1.06rem;height:1.06rem;display:grid;place-items:center;
  border-radius:1rem;background:var(--collab-wait);color:#171309;font-weight:750;font-size:.68rem}
.dtd-node-label {max-width:6.1rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.74rem;font-weight:700;
  background:var(--dsw-alias-bg-layer-1,Canvas);padding:0 .2rem;border-radius:.23rem}
.dtd-node-model {max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:.66rem;line-height:1.3;
  padding:0 .3rem;border-radius:.6rem;border:1px solid var(--dtd-line);background:var(--dsw-alias-bg-layer-1,Canvas);opacity:.88}
.dtd-collab-map[data-layout="grid"] .dtd-collab-node {transform:translate(-50%,-17px);gap:.18rem}
.dtd-collab-map[data-layout="grid"] .dtd-node-avatar {width:34px;height:34px;border-radius:.65rem}
.dtd-collab-map[data-layout="grid"] .dtd-node-label {max-width:100%;font-size:.7rem}
.dtd-node-wait {font-size:.85em;font-weight:600;color:var(--dtd-wait);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dtd-collab-group-label {display:flex;align-items:center;gap:.42rem;font-size:.88rem}
.dtd-collab-group-label .dtd-role-icon {color:var(--collab-accent)}
.dtd-collab-badges {display:inline-flex;gap:.35rem;flex-wrap:wrap;align-items:center}
.dtd-collab-answer {display:grid;gap:.25rem;border-inline-start:2px solid var(--collab-accent);padding:.3rem .55rem;background:color-mix(in srgb,var(--collab-accent) 9%,transparent);border-radius:.25rem;min-width:0}
.dtd-collab-picker {display:flex;align-items:center;gap:.55rem;flex-wrap:wrap}
.dtd-collab-picker select {max-width:100%;color:inherit;background:var(--dsw-alias-bg-layer-1,Canvas);border:1px solid var(--dtd-line);border-radius:.4rem;padding:.2rem .35rem}
.dtd-agent-detail {margin-top:.45rem}
.dtd-agent-records {margin-top:.7rem}.dtd-agent-records [data-dag-record-selected="true"] {border-color:var(--collab-accent)}
.dtd-actionbar {position:sticky;bottom:0;z-index:2;display:grid;grid-template-columns:1fr 1fr auto;gap:.6rem;padding:.8rem 0 .2rem;background:var(--dsw-alias-bg-layer-1,Canvas);border-top:1px solid var(--dtd-line)}
.dtd-panel .dtd-actionbar button {padding:.6rem .9rem;font-weight:600;border-radius:.55rem}
.dtd-panel .dtd-actionbar .dtd-danger {border-color:transparent;color:var(--dtd-blocked)}
.dtd-owner {font-size:.84rem;font-weight:600;white-space:nowrap}
.dtd-appended {font-size:.76rem;padding:0 .35rem;border-radius:.3rem;border:1px solid currentColor;opacity:.75;white-space:nowrap;cursor:help}
.dtd-run-card {border:1px solid var(--dtd-line);border-radius:.75rem;background:var(--dtd-card);padding:.7rem .9rem;display:grid;gap:.55rem;margin:.4rem 0;line-height:1.5}
.dtd-run-card-head {display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;min-width:0}
.dtd-run-card-title {font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtd-run-card-meta {margin-inline-start:auto;font-size:.83rem;opacity:.72}
.dtd-run-card button {font:inherit;font-size:.83rem;font-weight:600;color:inherit;background:color-mix(in srgb,currentColor 10%,transparent);border:1px solid var(--dtd-line);border-radius:.45rem;padding:.2rem .6rem;cursor:pointer;white-space:nowrap}
.dtd-run-card-members {display:flex;flex-wrap:wrap;gap:.45rem}
.dtd-run-card-member {display:inline-flex;align-items:center;gap:.35rem;font-size:.85rem;border-radius:999px;padding:.15rem .6rem .15rem .2rem;background:color-mix(in srgb,currentColor 8%,transparent)}
.dtd-ticket-head .dtd-task-title {min-width:0}
.dtd-fallbacks {display:grid;gap:.4rem}
.dtd-fallback-row {display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:.5rem}
.dtd-fallback-row .dtd-route {position:relative;display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:.5rem;min-width:0}
.dtd-fallback-index {font-size:.75rem;color:var(--dtd-muted)}
.dtd-panel .dtd-fallback-row .dtd-actions {gap:0;flex-wrap:nowrap}
.dtd-panel .dtd-fallback-row .dtd-actions button {border:0;width:1.75rem;height:1.75rem;padding:0;color:var(--dtd-muted)}
.dtd-panel .dtd-model-field {display:grid;gap:.3rem;min-width:0;font-size:.9rem}
.dtd-panel .dtd-preset .dtd-model-trigger {font-size:inherit;padding:.4rem;border-color:color-mix(in srgb,currentColor 30%,transparent);border-radius:.4rem;background:var(--dsw-alias-bg-layer-1,Canvas)}
.dtd-panel .dtd-preset select,.dtd-panel .dtd-preset .dtd-model-trigger {min-height:2.7em}
.dtd-preset .dtd-model-popup {inset-inline-start:0;inset-inline-end:auto;width:100%;z-index:20}
.dtd-fallback-row .dtd-model-search {position:static}
.dtd-panel.dtd-settings {display:flex;flex-direction:column}
.dtd-settings {--dtd-muted:color-mix(in srgb,currentColor 64%,transparent)}
.dtd-globals,.dtd-presets,.dtd-savebar {--dtd-line:var(--dsw-alias-border-l2,color-mix(in srgb,currentColor 16%,transparent));--dtd-work:var(--dsw-alias-state-business-primary,#4c8df6)}
.dtd-panel .dtd-globals {gap:0;border:1px solid var(--dtd-line);border-radius:.75rem}
.dtd-panel .dtd-setting {display:flex;align-items:center;justify-content:space-between;gap:1.5rem;font-size:.875rem}
.dtd-globals .dtd-setting {padding:.75rem 1rem}.dtd-globals .dtd-setting + .dtd-setting {border-top:1px solid var(--dtd-line)}
.dtd-setting > span:first-child {display:grid;gap:.1rem;min-width:0}
.dtd-stepper {display:flex;flex:none;border:1px solid var(--dtd-line);border-radius:.5rem}
.dtd-panel .dtd-stepper button {border:0;width:2rem;height:2rem;padding:0}
.dtd-panel .dtd-stepper input {appearance:textfield;width:2.5rem;border:0;padding:0;text-align:center;font-variant-numeric:tabular-nums}
.dtd-stepper input::-webkit-inner-spin-button {appearance:none;margin:0}
.dtd-panel input.dtd-switch {appearance:none;flex:none;width:2.4rem;height:1.4rem;padding:0;border:0;border-radius:99px;cursor:pointer;background:radial-gradient(circle at .7rem 50%,#fff .5rem,transparent .54rem),color-mix(in srgb,currentColor 28%,transparent)}
.dtd-panel input.dtd-switch:checked {background:radial-gradient(circle at 1.7rem 50%,#fff .5rem,transparent .54rem),#4176e6}
.dtd-presets {container-type:inline-size}
.dtd-presets-head {display:flex;flex-wrap:wrap;align-items:center;gap:.5rem;font-size:.875rem}
.dtd-presets-head h3 {margin-inline-end:auto}.dtd-presets-head h3 span {margin-inline-start:.4rem;font-weight:400;color:var(--dtd-muted)}
.dtd-split {display:grid;grid-template-columns:14rem minmax(0,1fr);border:1px solid var(--dtd-line);border-radius:.75rem}
.dtd-preset-nav {display:grid;align-content:start;gap:.125rem;min-width:0;padding:.5rem;border-inline-end:1px solid var(--dtd-line)}
.dtd-panel .dtd-preset-nav button {display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:.65rem;border:0;border-radius:.5rem;padding:.45rem .6rem;text-align:start;font-size:.8125rem;line-height:1.45}
.dtd-panel .dtd-preset-nav button:hover,.dtd-panel .dtd-preset-nav button[aria-current=true] {background:color-mix(in srgb,currentColor 8%,transparent)}
.dtd-preset-nav .dtd-role-icon {color:var(--dtd-muted)}.dtd-preset-nav [aria-current=true] .dtd-role-icon {color:inherit}
.dtd-preset-nav strong {display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dtd-preset-route {display:flex;font-size:.75rem;color:var(--dtd-muted);white-space:pre}.dtd-preset-route[data-set=true] {color:var(--dtd-work)}
.dtd-preset-route span {overflow:hidden;text-overflow:ellipsis}.dtd-preset-route span + span {flex:none}
.dtd-panel .dtd-preset {align-content:start;gap:1.15rem;padding:1.25rem 1.5rem 1.5rem;font-size:.8125rem}
.dtd-preset-head {display:flex;align-items:flex-start;gap:.75rem}
.dtd-preset-head > .dtd-role-icon {box-sizing:content-box;padding:.45rem;border-radius:.5rem;background:color-mix(in srgb,currentColor 8%,transparent)}
.dtd-preset-title {flex:1;min-width:0;overflow-wrap:anywhere}.dtd-preset-title h4 {display:inline;margin-inline-end:.5rem}
.dtd-panel .dtd-preset label,.dtd-panel .dtd-preset .dtd-model-field {font-size:inherit;align-content:start}
.dtd-preset label > span,.dtd-model-field > span,.dtd-preset strong {font-weight:600}
.dtd-panel .dtd-preset small {font-size:.75rem}
.dtd-panel .dtd-preset textarea {font-family:inherit;line-height:1.55}
.dtd-panel .dtd-quiet {border-color:transparent}.dtd-panel .dtd-quiet:hover {background:color-mix(in srgb,currentColor 8%,transparent)}
.dtd-preset-head .dtd-quiet {color:var(--dsw-alias-state-error-primary,#e5534b)}
.dtd-tier {display:flex;align-items:center;gap:.4rem;margin-top:.4rem;font-size:.75rem;color:var(--dtd-muted)}
.dtd-tier i {display:flex;align-items:flex-end;gap:2px}.dtd-tier b {width:3px;border-radius:1px;background:currentColor}.dtd-tier b[data-on=false] {opacity:.3}
.dtd-savebar {position:sticky;bottom:1rem;z-index:5;display:flex;align-items:center;gap:.5rem;padding:.6rem .6rem .6rem 1rem;border:1px solid var(--dtd-line);border-radius:.75rem;background:var(--dsw-alias-bg-layer-2,Canvas);box-shadow:0 .5rem 2rem #0003;font-size:.8125rem}
.dtd-savebar p {flex:1;min-width:0}
.dtd-panel .dtd-savebar .dtd-primary {background:var(--dsw-alias-button-primary-fill,#245d9b);color:var(--dsw-alias-bg-base,#fff)}
@container (max-width:36rem) {
  .dtd-split {grid-template-columns:minmax(0,1fr)}
  .dtd-preset-nav {display:flex;overflow-x:auto;border-inline-end:0;border-bottom:1px solid var(--dtd-line)}
  .dtd-panel .dtd-preset-nav button {flex:none;max-width:11rem}
  .dtd-panel .dtd-preset {padding:1rem}
}
.dtd-delivery {display:grid;gap:.45rem;padding:.55rem .65rem;border:1px solid var(--border,rgba(127,127,127,.26));border-radius:.45rem;background:rgba(127,127,127,.05)}
.dtd-delivery-head {display:flex;align-items:center;justify-content:space-between;gap:.4rem;font-size:.82rem}
.dtd-delivery-head strong {min-width:0;overflow-wrap:anywhere}
.dtd-delivery-head .dtd-pill {white-space:nowrap;flex-shrink:0}
.dtd-delivery code {overflow-wrap:anywhere;font-size:.78rem}
.dtd-delivery-actions {display:flex;gap:.4rem;flex-wrap:wrap;align-items:center}
.dtd-delivery-actions button {padding:.3rem .62rem;font-size:.8rem}
.dtd-delivery-link {color:var(--accent,#0b5fff);text-decoration:underline;word-break:break-all;font-size:.82rem}
.dtd-plan-delivery {display:grid;gap:.35rem}
.dtd-plan-delivery select {width:100%;max-width:100%}
`

    const deliveryModes = [
      ['manual', '仅保留集成分支（手动交付）'],
      ['pr', '自动推送并创建 Draft PR / MR'],
      ['merge-ff', '尝试快进合并并清理分支（失败自动建 Draft PR / MR）'],
    ]
    const prProviders = [
      ['auto', '自动识别（GitHub 用 gh，GitLab / 局域网用纯 git）'],
      ['github', 'GitHub（使用 gh CLI）'],
      ['gitlab', 'GitLab（纯 git push options，无需额外 CLI）'],
    ]

    function draftFor(value) {
      return {
        maxWorkers: String(value.maxWorkers ?? 16),
        maxConcurrentChecks: String(value.maxConcurrentChecks ?? 4),
        requireApproval: value.requireApproval ?? true,
        trackerWriteback: ['comment', 'close'].includes(value.trackerWriteback) ? value.trackerWriteback : 'off',
        onCompleteDelivery: deliveryModes.some(([id]) => id === value.onCompleteDelivery) ? value.onCompleteDelivery : 'manual',
        prProvider: prProviders.some(([id]) => id === value.prProvider) ? value.prProvider : 'auto',
        reviewOnComplete: value.reviewOnComplete === true,
        integrationMode: integrationModes.some(([id]) => id === value.integrationMode) ? value.integrationMode : 'end',
        selectChecksByFiles: value.selectChecksByFiles !== false,
        trainSize: String(value.trainSize ?? 4),
        checkTimeoutMs: String(value.checkTimeoutMs ?? 120000),
        workerTimeoutMs: String(value.workerTimeoutMs ?? 0),
        workerIdleTimeoutMs: String(value.workerIdleTimeoutMs ?? 0),
        rules: Object.entries(value.checks ?? {}).map(([id, commands]) => ({ id, commands })),
        agents: Object.entries(value.agents ?? builtinAgents).map(([id, preset]) => agentRow(id, preset)),
      }
    }

    const validId = (id) =>
      /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(id) &&
      !id.includes('..') &&
      !id.endsWith('.') &&
      !id.toLowerCase().endsWith('.lock') &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)

    function agentsFrom(rows) {
      const agents = Object.create(null)
      for (const [i, { id, fallbackModels = [], ...preset }] of rows.entries()) {
        if (!validId(id)) throw new Error('第 ' + (i + 1) + ' 个预设 Agent 的 ID 无效。请使用以字母或数字开头的短标识，例如 implementer。')
        if (Object.hasOwn(agents, id)) throw new Error('预设 Agent ID 重复：' + id)
        const cap = Number(preset.maxConcurrent)
        if (!/^\d+$/.test(preset.maxConcurrent) || cap > 32)
          throw new Error(id + ' 的同时运行上限须为 0 到 32 之间的整数，0 表示不单独限制。')
        const fallbacks = []
        for (const [j, fb] of fallbackModels.entries()) {
          const provider = String(fb?.provider ?? '').trim()
          const model = String(fb?.model ?? '').trim()
          const reasoningEffort = String(fb?.reasoningEffort ?? '').trim()
          if (!model) {
            throw new Error(id + ' 的第 ' + (j + 1) + ' 个备选模型尚未选择模型。请先选择模型或移除该行。')
          }
          fallbacks.push({ provider, model, reasoningEffort })
        }
        agents[id] = {
          ...preset,
          ...(fallbacks.length ? { fallbackModels: fallbacks } : {}),
          maxConcurrent: cap,
        }
      }
      return agents
    }

    function numberField(raw, max, label, min = 1) {
      const value = Number(raw)
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(label + '须为 ' + min + ' 到 ' + max + ' 之间的整数。')
      }
      return value
    }

    function checksFrom(rules) {
      const checks = Object.create(null)
      for (const [i, { id, commands }] of rules.entries()) {
        const name = '第 ' + (i + 1) + ' 个验收项'
        if (!validId(id)) {
          throw new Error(name + '的 ID 无效。请使用以字母或数字开头的短标识，例如 unit-tests。')
        }
        if (Object.hasOwn(checks, id)) throw new Error('验收项 ID 重复：' + id)
        if (!commands.length) throw new Error(name + '至少需要一条命令。')
        for (const [j, argv] of commands.entries()) {
          if (!argv?.[0]?.trim()) throw new Error(id + ' 的第 ' + (j + 1) + ' 条命令缺少程序名。')
          if (argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
            throw new Error(id + ' 的命令包含无效参数。')
          }
        }
        checks[id] = commands
      }
      return checks
    }

    function operations(base, draft) {
      const changed = []
      for (const [field, max, label] of [
        ['maxWorkers', 32, '每个会话最大并发 Worker 数量'],
        ['checkTimeoutMs', 2_147_483_647, '验收超时'],
      ]) {
        const value = numberField(draft[field], max, label)
        if (value !== Number(base[field])) changed.push({ op: 'set', path: [field], value })
      }
      const checkLimit = numberField(draft.maxConcurrentChecks ?? '4', 32, 'Concurrent check limit')
      if (checkLimit !== Number(base.maxConcurrentChecks ?? 4))
        changed.push({ op: 'set', path: ['maxConcurrentChecks'], value: checkLimit })
      for (const [field, label] of [['workerTimeoutMs', '工单总时长提醒'], ['workerIdleTimeoutMs', '工单无活动提醒']]) {
        const value = numberField(draft[field] ?? '0', 2_147_483_647, label, 0)
        if (value !== Number(base[field] ?? 0)) changed.push({ op: 'set', path: [field], value })
      }
      if (base.requireApproval !== draft.requireApproval) {
        changed.push({ op: 'set', path: ['requireApproval'], value: draft.requireApproval })
      }
      if (base.trackerWriteback !== draft.trackerWriteback) {
        changed.push({ op: 'set', path: ['trackerWriteback'], value: draft.trackerWriteback })
      }
      if (base.onCompleteDelivery !== draft.onCompleteDelivery) {
        changed.push({ op: 'set', path: ['onCompleteDelivery'], value: draft.onCompleteDelivery })
      }
      if (base.prProvider !== draft.prProvider) {
        changed.push({ op: 'set', path: ['prProvider'], value: draft.prProvider })
      }
      if (base.reviewOnComplete !== draft.reviewOnComplete) {
        changed.push({ op: 'set', path: ['reviewOnComplete'], value: draft.reviewOnComplete })
      }
      for (const field of ['integrationMode', 'selectChecksByFiles']) {
        if (base[field] !== draft[field]) changed.push({ op: 'set', path: [field], value: draft[field] })
      }
      const trainSize = Number(draft.trainSize)
      if (!/^\d+$/.test(draft.trainSize) || trainSize < 2 || trainSize > 16)
        throw new Error('合并列车长度须为 2 到 16 之间的整数。')
      if (trainSize !== Number(base.trainSize)) changed.push({ op: 'set', path: ['trainSize'], value: trainSize })
      if (JSON.stringify(base.rules) !== JSON.stringify(draft.rules)) {
        changed.push({ op: 'set', path: ['checks'], value: checksFrom(draft.rules) })
      }
      if (JSON.stringify(base.agents) !== JSON.stringify(draft.agents)) {
        changed.push({ op: 'set', path: ['agents'], value: agentsFrom(draft.agents) })
      }
      return changed
    }

    // The host model catalog behind the preset and plan-review pickers. null while
    // loading; { error: true } (plus timeout: true) when the read failed or took
    // longer than catalogTimeoutMs; otherwise { providers, failures }. reload()
    // asks again. Leaving the page aborts a read still in flight.
    // Shared ceiling for a client read that must not hang the UI: catalog,
    // dashboard snapshot, header entry, and the forced refresh after approve.
    const fetchTimeoutMs = 12000
    const catalogTimeoutMs = fetchTimeoutMs

    function refreshFailureMessage(err) {
      return err?.name === 'AbortError' || /超时/.test(err?.message ?? '')
        ? '读取进度超时，将自动重试。'
        : '进度暂不可用。' + (err?.message ?? '')
    }

    // Bound a promise (typically a forced refresh) to fetchTimeoutMs so a
    // caller that is holding a button lock cannot wait forever.
    async function withFetchTimeout(promise) {
      let timer
      try {
        return await Promise.race([
          Promise.resolve(promise),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(Object.assign(new Error('读取进度超时，将自动重试。'), { name: 'AbortError' })),
              fetchTimeoutMs,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    function useModelCatalog() {
      const [catalog, setCatalog] = useState(null)
      const live = useRef(null)
      const load = () => {
        live.current?.abort()
        const ctrl = new AbortController()
        const mine = { abort: () => ctrl.abort() }
        live.current = mine
        const current = () => live.current === mine
        const timer = setTimeout(() => {
          if (!current()) return
          live.current = null
          ctrl.abort()
          setCatalog({ error: true, timeout: true })
        }, catalogTimeoutMs)
        fetch('api/agent-teams.models', { signal: ctrl.signal, cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
          .then((data) => current() && setCatalog(Array.isArray(data?.providers) ? data : { error: true }))
          .catch(() => current() && setCatalog({ error: true }))
          .finally(() => clearTimeout(timer))
      }
      useEffect(() => {
        load()
        return () => {
          live.current?.abort()
          live.current = null
        }
      }, [])
      const reload = () => {
        setCatalog(null)
        load()
      }
      return [catalog, reload]
    }

    function catalogNotice(catalog, reload, errorText) {
      return [
        catalog === null && h('p', { key: 'loading', className: 'dtd-hint', role: 'status' }, '正在读取模型列表…'),
        catalog?.error &&
          h(
            'p',
            { key: 'error', className: 'dtd-alert', role: 'status' },
            (catalog.timeout ? '模型列表读取超时。' : '模型列表暂不可用。') + errorText,
            ' ',
            button('重试', reload, { 'aria-label': '重新读取模型列表' }),
          ),
        catalog?.failures?.length > 0 &&
          h(
            'p',
            { key: 'failures', className: 'dtd-alert', role: 'status' },
            '以下 provider 的模型列表读取失败或超时：' + catalog.failures.join('、') + ' ',
            button('重试', reload, { 'aria-label': '重新读取模型列表' }),
          ),
      ]
    }

    function button(title, onClick, extra = {}) {
      return h('button', { type: 'button', onClick, ...extra }, title)
    }

    function numeric(label, value, change, hint, max, min = 1) {
      return h(
        'label',
        null,
        h('span', null, label),
        h('input', {
          'aria-label': label,
          type: 'number',
          min,
          max,
          step: 1,
          value,
          onChange: (e) => change(e.target.value),
        }),
        h('small', null, hint),
      )
    }

    // A number input between − and + buttons; the draft keeps the typed text.
    function stepper(label, value, change, max, min = 1) {
      const step = (by) => change(String(Math.min(max, Math.max(min, (Number(value) || 0) + by))))
      return h(
        'span',
        { className: 'dtd-stepper' },
        button('−', () => step(-1), { 'aria-label': '减少' + label, disabled: Number(value) <= min }),
        h('input', {
          'aria-label': label,
          type: 'number',
          min,
          max,
          step: 1,
          value,
          onChange: (e) => change(e.target.value),
        }),
        button('+', () => step(1), { 'aria-label': '增加' + label, disabled: Number(value) >= max }),
      )
    }

    function field(label, value, change, multiline = false) {
      return h(
        'label',
        null,
        h('span', null, label),
        h(multiline ? 'textarea' : 'input', {
          'aria-label': label,
          rows: multiline ? 1 : undefined,
          spellCheck: false,
          value,
          onChange: (e) => change(e.target.value),
        }),
      )
    }

    function Rule({ rule, index, modify, remove }) {
      return h(
        'section',
        { className: 'dtd-rule', 'aria-label': '验收项 ' + (rule.id || index + 1) },
        h(
          'div',
          { className: 'dtd-head' },
          h('h4', null, '验收项 ' + (index + 1)),
          button('移除验收项', remove),
        ),
        field('验收项 ID', rule.id, (v) =>
          modify((r) => {
            r.id = v
          }),
        ),
        ...rule.commands.map((argv, j) => {
          const title = '命令 ' + (j + 1)
          return h(
            'div',
            { className: 'dtd-command', key: j },
            field(title + ' 的程序', argv[0], (v) =>
              modify((r) => {
                r.commands[j][0] = v
              }),
            ),
            ...argv.slice(1).map((param, k) =>
              h(
                'div',
                { key: k, className: 'dtd-pair' },
                field(
                  title + ' 的参数 ' + (k + 1),
                  param,
                  (v) =>
                    modify((r) => {
                      r.commands[j][k + 1] = v
                    }),
                  true,
                ),
                button('移除参数', () => modify((r) => r.commands[j].splice(k + 1, 1))),
              ),
            ),
            h(
              'div',
              { className: 'dtd-actions' },
              button('添加参数', () => modify((r) => r.commands[j].push(''))),
              rule.commands.length > 1 && button('移除命令', () => modify((r) => r.commands.splice(j, 1))),
            ),
          )
        }),
        h(
          'div',
          { className: 'dtd-actions' },
          button('添加命令', () => modify((r) => r.commands.push(['']))),
        ),
      )
    }

    const routeKey = (provider, model) => (model ? JSON.stringify([provider, model]) : '')

    const searchText = (value) => String(value ?? '').normalize('NFKC').toLowerCase()
    const boundaryAt = (text, i) => i === 0 || '-_/.·: '.includes(text[i - 1])

    // How well one normalized query term matches one normalized text; 0 is no match.
    // Exact > prefix > contiguous substring > ordered subsequence. A subsequence is
    // aligned like DSH rankByName: word-start and consecutive characters earn a
    // bonus, every skipped character costs a little.
    function fuzzyScore(term, text) {
      if (!text) return 0
      if (text === term) return 10000
      if (text.startsWith(term)) return 9000 - Math.min(text.length - term.length, 500)
      const at = text.indexOf(term)
      if (at >= 0) return (boundaryAt(text, at) ? 8000 : 7000) - Math.min(at, 500)
      let prev = null
      for (const ch of term) {
        const row = new Array(text.length).fill(-Infinity)
        // carry: best previous score already charged for the gap up to j - 1.
        let carry = -Infinity
        for (let j = 0; j < text.length; j++) {
          if (prev && j > 1) carry = Math.max(carry - 1, prev[j - 2] - 3)
          if (text[j] !== ch) continue
          const base = 16 + (boundaryAt(text, j) ? 8 : 0)
          row[j] = prev ? base + Math.max(j > 0 ? prev[j - 1] + 12 : -Infinity, carry) : base
        }
        prev = row
      }
      const best = Math.max(...prev)
      return best === -Infinity ? 0 : Math.max(1, Math.min(best, 6000))
    }

    // Shared by the staged plan review (member, ticket and bulk routes) and the
    // preset settings (primary and fallback models). Opening or filtering never
    // changes the draft; only choosing a route does.
    function SearchableModelSelect({ label, catalog, current, currentLabel, disabled, onSelect, emptyLabel = '宿主默认' }) {
      const [open, setOpen] = useState(false)
      const [query, setQuery] = useState('')
      const trigger = useRef(null)
      const providers = catalog?.providers ?? []
      const known = current && current !== '__pick' && providers.some((p) => p.models.some((m) => routeKey(p.id, m.id) === current))
      const terms = searchText(query).trim().split(/\s+/u).filter(Boolean)
      // Every term must match one field, or (scored lower) the provider and model
      // together. Without terms everything scores 1, so catalog order stays.
      const score = (fields, combined = []) => terms.reduce((sum, term) => {
        if (!sum) return 0
        const best = Math.max(
          ...fields.map((f) => fuzzyScore(term, searchText(f))),
          ...combined.map((f) => fuzzyScore(term, searchText(f)) / 2),
        )
        return best > 0 ? sum + best : 0
      }, 1)
      const byScore = (a, b) => b.score - a.score || a.index - b.index
      const groups = open ? providers.map((p, index) => {
        const models = p.models.map((m, i) => ({ m, index: i,
          score: score([m.name, m.id, p.name, p.id], [p.name + ' ' + m.name, p.id + ' ' + m.id]) }))
          .filter((x) => x.score > 0).sort(byScore)
        return { p, index, models: models.map((x) => x.m), score: models[0]?.score ?? 0 }
      }).filter((g) => g.models.length).sort(byScore) : []
      const showDefault = score([emptyLabel]) > 0
      const showSaved = current && current !== '__pick' && !known && score([currentLabel]) > 0
      const close = (restoreFocus) => {
        setOpen(false)
        setQuery('')
        if (restoreFocus) trigger.current?.focus()
      }
      const option = (key, name, id) => h('button', {
        key, type: 'button', className: 'dtd-model-option',
        'aria-pressed': current === key,
        'data-dag-model-option': key,
        onClick: () => {
          close(true)
          if (key !== current) onSelect(key)
        },
      }, h('span', null, name), id && name !== id && h('small', null, id))
      return h('div', {
        className: 'dtd-model-search',
        onBlur: (e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) close(false)
        },
        onKeyDown: (e) => {
          if (!open || e.nativeEvent?.isComposing) return
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close(true)
          } else if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
            e.preventDefault()
            const choices = e.currentTarget.querySelectorAll('.dtd-model-option')
            if (choices.length === 1) choices[0].click()
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            const targets = [...e.currentTarget.querySelectorAll('input, .dtd-model-option')]
            const index = targets.indexOf(e.target)
            if (index < 0) return
            const next = targets[index + (e.key === 'ArrowDown' ? 1 : -1)]
            if (next) {
              e.preventDefault()
              next.focus()
            }
          }
        },
      },
        h('button', {
          ref: trigger, type: 'button', className: 'dtd-model-trigger', disabled, title: currentLabel,
          'aria-label': label, 'aria-description': currentLabel, 'aria-expanded': open && !disabled, 'data-dag-model-value': current,
          onClick: () => open ? close(true) : setOpen(true),
        }, h('span', null, currentLabel), h('span', { 'aria-hidden': true }, '⌄')),
        // Focusable, so a click on its padding or a provider heading keeps focus inside.
        open && !disabled && h('div', { className: 'dtd-model-popup', tabIndex: -1 },
          h('input', {
            type: 'search', value: query, autoFocus: true,
            'aria-label': label + '搜索', placeholder: '搜索模型或提供商',
            onChange: (e) => setQuery(e.target.value),
          }),
          h('div', { className: 'dtd-model-results' },
            showDefault && option('', emptyLabel),
            showSaved && option(current, currentLabel),
            ...groups.map(({ p, models }) => h('div', { key: p.id, className: 'dtd-model-group' },
              h('div', { className: 'dtd-model-provider' }, p.name),
              ...models.map((m) => option(routeKey(p.id, m.id), m.name, m.id)),
            )),
            !showDefault && !showSaved && !groups.length &&
              h('p', { className: 'dtd-hint', role: 'status' }, '没有匹配的模型'),
          ),
        ),
      )
    }

    // Options come from the host model catalog. A saved route the catalog no
    // longer lists stays selectable so opening the form never drops it.
    // bare: only the two controls, for table rows whose header names the columns.
    function ModelPicker({ agent, catalog, modify, label, bare = false, searchable = false, disabled = false, emptyLabel = '宿主默认', effortLabel = '思考强度', preserveEffort = false }) {
      const name = label || agent.id || '未命名'
      const providers = catalog?.providers ?? []
      const current = routeKey(agent.provider, agent.model)
      const known = providers.find((p) => p.id === agent.provider)?.models.find((m) => m.id === agent.model)
      const efforts = known?.efforts ?? []
      const selectModel = (value) => modify((a) => {
        const [provider, model] = value ? JSON.parse(value) : ['', '']
        if (preserveEffort && a.provider === provider && a.model === model) return
        const nextEfforts = providers.find((p) => p.id === provider)?.models.find((m) => m.id === model)?.efforts ?? []
        // An empty catalog says nothing about what the model supports, so keep the saved effort.
        const keepEffort = providers.length ? preserveEffort && nextEfforts.some((e) => e.id === a.reasoningEffort) : Boolean(model)
        const reasoningEffort = keepEffort ? a.reasoningEffort : ''
        Object.assign(a, { provider, model, reasoningEffort })
      })
      const modelSelect = searchable ? h(SearchableModelSelect, {
        label: name + ' 的模型', catalog, current, disabled, onSelect: selectModel, emptyLabel,
        currentLabel: !current ? emptyLabel : known?.name ??
          ([agent.provider, agent.model].filter(Boolean).join('/') + '（当前目录中没有）'),
      }) : h(
        'select',
        {
          'aria-label': name + ' 的模型',
          value: current,
          disabled,
          onChange: (e) => selectModel(e.target.value),
        },
        h('option', { value: '' }, emptyLabel),
        current &&
          !known &&
          h('option', { value: current }, [agent.provider, agent.model].filter(Boolean).join('/') + '（当前目录中没有）'),
        ...providers.map((p) =>
          h(
            'optgroup',
            { key: p.id, label: p.name },
            ...p.models.map((m) => h('option', { key: m.id, value: routeKey(p.id, m.id) }, m.name)),
          ),
        ),
      )
      const effortSelect = h(
        'select',
        {
          'aria-label': name + ' 的' + effortLabel,
          value: agent.reasoningEffort,
          disabled: disabled || (!efforts.length && !agent.reasoningEffort),
          onChange: (e) =>
            modify((a) => {
              a.reasoningEffort = e.target.value
            }),
        },
        h('option', { value: '' }, '模型默认'),
        agent.reasoningEffort &&
          !efforts.some((x) => x.id === agent.reasoningEffort) &&
          h('option', { value: agent.reasoningEffort }, agent.reasoningEffort + '（当前目录中没有）'),
        ...efforts.map((x) => h('option', { key: x.id, value: x.id }, x.name)),
      )
      if (bare) return h('div', { className: 'dtd-route' }, modelSelect, effortSelect)
      return h(
        'div',
        { className: 'dtd-grid' },
        // A <label> would forward clicks inside the open popup to the trigger and close it.
        searchable
          ? h('div', { className: 'dtd-model-field' }, h('span', null, '模型'), modelSelect)
          : h('label', null, h('span', null, '模型'), modelSelect),
        h('label', null, h('span', null, effortLabel), effortSelect),
      )
    }

    function routeLabelFor(item, catalog, fallbackText = '宿主默认模型') {
      const model = catalog?.providers
        ?.find((p) => p.id === item.provider)
        ?.models.find((m) => m.id === item.model)
      const route = item.model
        ? (model?.name ?? [item.provider, item.model].filter(Boolean).join('/'))
        : fallbackText
      const effort = item.reasoningEffort
        ? (model?.efforts.find((x) => x.id === item.reasoningEffort)?.name ?? item.reasoningEffort)
        : ''
      return route + (effort ? ' · ' + effort : '')
    }

    const presetName = (agent, index) => agent.name || builtinAgents[agent.id]?.name || agent.id || '模板 ' + (index + 1)

    // Built-in descriptions read 「名称（建议…模型）：做什么」. The page already shows the
    // name, so split that prefix off; any other description is shown as written.
    function presetIntro(agent, name) {
      const [, prefix, tier, intro] = /^(.*?)（建议(.+?)模型）：(.+)$/s.exec(agent.description) ?? []
      return prefix === name ? { intro, tier } : { intro: agent.description }
    }

    // One nav entry per preset: its name, model (+ fallbacks) and own limit.
    function PresetNavItem({ agent, index, catalog, current, select }) {
      const primary = routeLabelFor({ ...agent, reasoningEffort: '' }, catalog, '宿主默认')
      const full = routeLabelFor(agent, catalog, '宿主默认')
      const fallbacks = (agent.fallbackModels ?? []).filter((f) => f?.model)
      const cap = Number(agent.maxConcurrent) || 0
      return h(
        'button',
        {
          type: 'button',
          'data-dag-preset': agent.id,
          'aria-current': current,
          title: [full, ...fallbacks.map((f) => routeLabelFor(f, catalog))].join(' → ') +
            (cap > 0 ? ' · 每会话 ≤ ' + cap + ' 个 Worker' : ''),
          onClick: select,
        },
        h(RoleIcon, { role: agent.id }),
        h(
          'span',
          { style: { minWidth: 0 } },
          h('strong', null, presetName(agent, index)),
          h(
            'span',
            { className: 'dtd-preset-route', 'data-set': Boolean(agent.model) },
            h('span', null, primary),
            h('span', null, full.slice(primary.length) + (fallbacks.length ? ' +' + fallbacks.length + ' 备选' : '') + (cap > 0 ? ' · ≤ ' + cap : '')),
          ),
        ),
      )
    }

    function PresetDetail({ agent, index, catalog, disabled, modify, remove, cardRef }) {
      const name = presetName(agent, index)
      const { intro, tier } = presetIntro(agent, name)
      const level = { 高智力: 3, 普通: 2, 便宜: 1 }[tier]
      const fallbacks = agent.fallbackModels ?? []
      const set = (key) => (v) =>
        modify((a) => {
          a[key] = v
        })
      const move = (from, to) =>
        modify((a) => {
          a.fallbackModels.splice(to, 0, ...a.fallbackModels.splice(from, 1))
        })
      return h(
        'fieldset',
        { ref: cardRef, className: 'dtd-preset', disabled, 'data-dag-preset-detail': agent.id, 'aria-label': 'Agent 模板 ' + name },
        h(
          'div',
          { className: 'dtd-preset-head' },
          h(RoleIcon, { role: agent.id }),
          h(
            'div',
            { className: 'dtd-preset-title' },
            h('h4', null, name),
            agent.id && name !== agent.id && h('code', { className: 'dtd-hint' }, agent.id),
            intro && h('p', { className: 'dtd-hint' }, intro),
          ),
          button('移除', remove, { className: 'dtd-quiet', 'aria-label': '移除模板 ' + name }),
        ),
        h(
          'div',
          null,
          h(ModelPicker, { agent, catalog, modify, searchable: true }),
          tier &&
            h(
              'div',
              { className: 'dtd-tier' },
              level && h('i', { 'aria-hidden': true }, [1, 2, 3].map((n) => h('b', { key: n, 'data-on': n <= level, style: { height: 1 + n * 3 } }))),
              '建议' + tier + '模型',
            ),
        ),
        h(
          'div',
          { className: 'dtd-fallbacks', 'aria-label': (agent.id || '未命名') + ' 的备选模型' },
          h(
            'div',
            { className: 'dtd-head' },
            h('strong', null, '备选模型（Fallback）'),
            button('添加备选模型', () =>
              modify((a) => {
                a.fallbackModels ??= []
                a.fallbackModels.push(fallbackRow(null))
              }),
              { className: 'dtd-quiet' },
            ),
          ),
          ...fallbacks.map((fb, j) =>
            h(
              'div',
              { key: j, className: 'dtd-fallback-row', 'data-dag-fallback': j },
              h('span', { className: 'dtd-fallback-index' }, j + 1),
              h(ModelPicker, {
                agent: fb,
                catalog,
                bare: true,
                searchable: true,
                emptyLabel: '请选择模型…',
                label: (agent.id || '未命名') + ' 的备选模型 ' + (j + 1),
                modify: (fn) =>
                  modify((a) => {
                    fn(a.fallbackModels[j])
                  }),
              }),
              h(
                'span',
                { className: 'dtd-actions' },
                button('↑', () => move(j, j - 1), { disabled: j === 0, title: '上移', 'aria-label': '上移备选模型 ' + (j + 1) }),
                button('↓', () => move(j, j + 1), { disabled: j === fallbacks.length - 1, title: '下移', 'aria-label': '下移备选模型 ' + (j + 1) }),
                button('✕', () => modify((a) => a.fallbackModels.splice(j, 1)), { title: '移除', 'aria-label': '移除备选模型 ' + (j + 1) }),
              ),
            ),
          ),
          h('small', null, '主模型执行失败（如限流、额度不足、超时或服务异常）时，按顺序自动切换，并在同一子会话中保留上下文继续执行。'),
        ),
        h(
          'div',
          { className: 'dtd-setting' },
          h(
            'span',
            null,
            h('strong', null, '每个会话该模板最大并发 Worker 数量'),
            h('small', null, '0 表示仅受每个会话最大并发 Worker 数量约束。保存后立即生效。'),
          ),
          stepper((agent.id || '未命名') + ' 的每个会话该模板最大并发 Worker 数量', agent.maxConcurrent, set('maxConcurrent'), 32, 0),
        ),
        h(
          'label',
          null,
          h('span', null, '角色说明'),
          h('textarea', {
            'aria-label': '角色说明',
            rows: 6,
            value: agent.instructions,
            onChange: (e) => set('instructions')(e.target.value),
          }),
          h('small', null, '会写进使用该模板的工单提示词。'),
        ),
        h(
          'div',
          { className: 'dtd-grid' },
          field('显示名', agent.name, set('name')),
          field('Agent ID', agent.id, set('id')),
        ),
        field('简介', agent.description, set('description')),
      )
    }

    // scope 'agents' is the plugin-page Agent preset view: the overall agent
    // limit and the presets only. Hidden fields are never written.
    function Editor({ form, scope = 'all' }) {
      const agentsOnly = scope === 'agents'
      const [edit, setEdit] = useState(null)
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState(false)
      const [catalog, reloadCatalog] = useModelCatalog()
      const [picked, setPicked] = useState(0)
      const inFlight = useRef(false)
      const pendingFocus = useRef(false)
      const detail = useRef(null)
      const { value, writable, revision } = form.state
      const current = draftFor(value)
      const draft = edit?.draft ?? current
      // Removing or discarding presets may leave the pick past the end.
      const selected = Math.min(picked, draft.agents.length - 1)
      useEffect(() => {
        if (!pendingFocus.current || !detail.current) return
        pendingFocus.current = false
        const name = detail.current.querySelector?.('[aria-label="显示名"]')
        name?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
        name?.focus?.({ preventScroll: true })
      }, [draft.agents.length, selected])
      // The bar floats over the form, so a success message leaves on its own.
      useEffect(() => {
        if (!notice || notice.error) return
        const timer = setTimeout(() => setNotice(null), 4000)
        return () => clearTimeout(timer)
      }, [notice])
      const base = edit?.base ?? current
      const stale = edit !== null && edit.revision !== revision
      const dirty = edit !== null && JSON.stringify(draft) !== JSON.stringify(base)
      function change(fn) {
        setNotice(null)
        setEdit((old) => {
          const initial = old ?? { revision, base: current, draft: current }
          const draft = structuredClone(initial.draft)
          fn(draft)
          return { ...initial, draft }
        })
      }
      function discard() {
        setEdit(null)
        setNotice(null)
      }
      async function save(event) {
        event.preventDefault()
        if (!dirty || stale || !writable || inFlight.current) return
        inFlight.current = true
        setBusy(true)
        try {
          const ops = operations(base, draft)
          if (ops.length && !(await form.mutate(ops, edit.revision))) {
            throw new Error('宿主未接受本次保存。请检查配置或重新载入当前值。')
          }
          setEdit(null)
          setNotice({ text: '配置已保存。' })
        } catch (error) {
          setNotice({ error: true, text: error.message || '保存失败，修改仍保留在表单中。' })
        } finally {
          inFlight.current = false
          setBusy(false)
        }
      }

      const locked = !writable || busy || stale
      const missing = Object.entries(builtinAgents).filter(([id]) => !draft.agents.some((a) => a.id === id))
      const presetsHint = '可复用的角色配置，工单用 agent 引用模板 ID。角色和模型的修改只影响之后启动的运行。'
      return h(
        'form',
        { className: 'dtd-panel dtd-settings', noValidate: true, onSubmit: save },
        h('style', null, styles),
        h(
          'section',
          { className: 'dtd-section' },
          h('h3', null, agentsOnly ? 'Agent 模板' : '工单调度配置'),
          h(
            'p',
            { className: 'dtd-hint' },
            agentsOnly
              ? presetsHint
              : '这些设置保存在当前 DSH profile 中。每轮任务仍可在工单清单里指定更低的并发数。',
          ),
        ),
        !writable && h('p', { className: 'dtd-alert', role: 'status' }, '当前配置只读。'),
        stale &&
          h(
            'p',
            { className: 'dtd-alert', role: 'alert' },
            '配置已在其他位置更新。请丢弃修改，载入最新值后再编辑。',
          ),
        agentsOnly &&
          h(
            'fieldset',
            { className: 'dtd-globals', disabled: locked },
            h(
              'div',
              { className: 'dtd-setting' },
              h(
                'span',
                null,
                h('strong', null, '每个会话最大并发 Worker 数量'),
                h('small', null, '按顶层会话独立计数，同一会话中的多轮运行共享。可设 1–32，实际还受 DSH 子智能体上限限制。'),
              ),
              stepper('每个会话最大并发 Worker 数量', draft.maxWorkers, (v) =>
                change((d) => {
                  d.maxWorkers = v
                }), 32),
            ),
            h(
              'label',
              { className: 'dtd-setting' },
              h(
                'span',
                null,
                h('strong', null, '启动前需要我确认'),
                h('small', null, '队长提交计划后先停在“执行前计划审查”，你确认模板和模型后才派工。'),
              ),
              h('input', {
                type: 'checkbox',
                role: 'switch',
                className: 'dtd-switch',
                'aria-label': '启动前需要我确认',
                checked: draft.requireApproval,
                onChange: (e) =>
                  change((d) => {
                    d.requireApproval = e.target.checked
                  }),
              }),
            ),
          ),
        !agentsOnly && h(
          'fieldset',
          { disabled: locked },
          h(
            'div',
            { className: 'dtd-grid' },
            numeric(
              '每个会话最大并发 Worker 数量',
              draft.maxWorkers,
              (v) =>
                change((d) => {
                  d.maxWorkers = v
                }),
              '全局统一配置，按顶层会话独立计数：不同会话互不阻塞，同一会话中的多轮运行共享这个名额。可设 1–32。实际并发还受 DSH 子智能体上限限制。',
              32,
            ),
            numeric('Global concurrent checks', draft.maxConcurrentChecks,
              (v) => change((d) => { d.maxConcurrentChecks = v }),
              'Independent of the worker limit. Applies to automated checks in every run.', 32),
            numeric(
              '验收超时（毫秒）',
              draft.checkTimeoutMs,
              (v) =>
                change((d) => {
                  d.checkTimeoutMs = v
                }),
              '每条验收命令各自计时。120000 毫秒等于 2 分钟。',
              2_147_483_647,
            ),
            numeric('工单总时长提醒（毫秒）', draft.workerTimeoutMs,
              (v) => change((d) => { d.workerTimeoutMs = v }),
              '0 关闭。超过阈值只提醒一次，不自动停止或重派工单。', 2_147_483_647, 0),
            numeric('工单无活动提醒（毫秒）', draft.workerIdleTimeoutMs,
              (v) => change((d) => { d.workerIdleTimeoutMs = v }),
              '0 关闭。按真实模型步骤和工具调用计时；长时间思考或工具运行也可能触发提醒。', 2_147_483_647, 0),
          ),
          h(
            'label',
            { className: 'dtd-check' },
            h('input', {
              type: 'checkbox',
              'aria-label': '启动前需要我确认',
              checked: draft.requireApproval,
              onChange: (e) =>
                change((d) => {
                  d.requireApproval = e.target.checked
                }),
            }),
            h(
              'span',
              null,
              h('strong', null, '启动前需要我确认'),
              h(
                'small',
                null,
                '打开时，队长提交的工单先停在“执行前计划审查”，你在对话右侧栏确认每张工单的预设和模型后才开始派工。关闭则提交后立即派工。',
              ),
            ),
          ),
          h(
            'label',
            { className: 'dtd-check' },
            h('input', {
              type: 'checkbox',
              'aria-label': '完成后审查一轮',
              checked: draft.reviewOnComplete,
              onChange: (e) =>
                change((d) => {
                  d.reviewOnComplete = e.target.checked
                }),
            }),
            h(
              'span',
              null,
              h('strong', null, '完成后审查一轮'),
              h(
                'small',
                null,
                '打开时，一轮运行首次全部集成后，插件在“运行完成”通知里要求队长用 code-review 审查集成分支，并把要修的发现用 dag_add 追加为修复工单。修复工单集成后不再重复审查。',
              ),
            ),
          ),
          h(
            'label',
            null,
            h('span', null, '集成后回写 GitHub 工单'),
            h(
              'select',
              {
                'aria-label': '集成后回写 GitHub 工单',
                value: draft.trackerWriteback,
                onChange: (e) =>
                  change((d) => {
                    d.trackerWriteback = e.target.value
                  }),
              },
              h('option', { value: 'off' }, '不回写'),
              h('option', { value: 'comment' }, '评论集成分支与提交'),
              h('option', { value: 'close' }, '评论并关闭工单'),
            ),
            h(
              'small',
              null,
              '只作用于用 dag_import 从 GitHub 导入的工单：工单集成到本轮集成分支后，插件用 gh 在对应 issue 下评论；选“关闭”时同时关闭该 issue。集成分支尚未合入默认分支，关闭前请确认这符合你的流程。',
            ),
          ),
          h(
            'label',
            null,
            h('span', null, '完成后自动交付'),
            h(
              'select',
              {
                'aria-label': '完成后自动交付',
                value: draft.onCompleteDelivery,
                onChange: (e) =>
                  change((d) => {
                    d.onCompleteDelivery = e.target.value
                  }),
              },
              ...deliveryModes.map(([id, label]) => h('option', { key: id, value: id }, label)),
            ),
            h(
              'small',
              null,
              '整轮工单（含终验与审查）完成后对集成分支的默认动作，在“执行前计划审查”中也可按单次运行覆盖。选“快进合并”会在主工作区干净且可快进时合入基线并删除本地集成分支；若工作区有改动或分支分叉，则自动降级为推送并创建 Draft PR / MR。',
            ),
          ),
          h(
            'label',
            null,
            h('span', null, 'PR / MR 托管平台'),
            h(
              'select',
              {
                'aria-label': 'PR / MR 托管平台',
                value: draft.prProvider,
                onChange: (e) =>
                  change((d) => {
                    d.prProvider = e.target.value
                  }),
              },
              ...prProviders.map(([id, label]) => h('option', { key: id, value: id }, label)),
            ),
            h(
              'small',
              null,
              '默认按 origin 远端地址自动识别：GitHub（github.com）调用 gh CLI 创建 Draft PR；局域网或自建 GitLab 直接用 git push --push-option=merge_request.* 创建 Draft MR，无需安装额外命令行工具。',
            ),
          ),
          h(
            'label',
            null,
            h('span', null, '集成模式'),
            h(
              'select',
              {
                'aria-label': '集成模式',
                value: draft.integrationMode,
                onChange: (e) =>
                  change((d) => {
                    d.integrationMode = e.target.value
                  }),
              },
              ...integrationModes.map(([id, name, ready]) =>
                h('option', { key: id, value: id, disabled: !ready && draft.integrationMode !== id }, name + (ready ? '' : '（本版本未实现）')),
              ),
            ),
            h(
              'small',
              null,
              '新运行在 dag_run 时冻结当前模式，已开始的运行不受影响。默认 A 配合按改动文件选验收命令：集成时只跑 checkMeta 中标为 fast 的命令（一条都没标时跑全部），全部工单集成后跑一次全量，失败时自动定位并追加修复工单（最多 maxFinalRepairs 次）；E 在 worker 提交后立即在其提交上验收；B 按提交先后把多张工单依次合并成一趟列车，在最后一个合并上验收一次，失败时在列车内二分定位并退回出错的工单。',
            ),
          ),
          draft.integrationMode === 'train' &&
          h(
            'label',
            null,
            h('span', null, '合并列车长度'),
            h('input', {
              'aria-label': '合并列车长度',
              type: 'number',
              min: 2,
              max: 16,
              step: 1,
              value: draft.trainSize,
              onChange: (e) =>
                change((d) => {
                  d.trainSize = e.target.value
                }),
            }),
            h('small', null, '一趟列车最多同时验收几张已提交的工单，可设 2–16。新运行在 dag_run 时冻结。'),
          ),
          h(
            'label',
            { className: 'dtd-check' },
            h('input', {
              type: 'checkbox',
              'aria-label': '按改动文件选验收命令',
              checked: draft.selectChecksByFiles,
              onChange: (e) =>
                change((d) => {
                  d.selectChecksByFiles = e.target.checked
                }),
            }),
            h(
              'span',
              null,
              h('strong', null, '按改动文件选验收命令'),
              h(
                'small',
                null,
                '打开时，试合并后只运行负责文件（配置键 checkMeta 的 files）与改动文件有交集的验收命令；没有声明 files 的命令总是运行。新运行在 dag_run 时冻结此设置。',
              ),
            ),
          ),
        ),
        h(
          'section',
          { className: 'dtd-section dtd-presets', 'aria-label': 'Agent 模板列表' },
          h(
            'div',
            { className: 'dtd-presets-head' },
            h('h3', null, agentsOnly ? '模板' : 'Agent 模板', h('span', null, draft.agents.length)),
            missing.length > 0 &&
              button(
                '补入内置模板',
                () => change((d) => d.agents.push(...missing.map(([id, preset]) => agentRow(id, preset)))),
                { className: 'dtd-quiet', disabled: locked, title: missing.map(([, preset]) => preset.name).join('、') },
              ),
            button(
              '添加 Agent 模板',
              () => {
                pendingFocus.current = true
                setPicked(draft.agents.length)
                change((d) => d.agents.push(agentRow('', null)))
              },
              { disabled: locked },
            ),
          ),
          !agentsOnly && h('p', { className: 'dtd-hint' }, presetsHint),
          ...catalogNotice(catalog, reloadCatalog, '已保存的选择会保留。'),
          draft.agents.length
            ? h(
                'div',
                { className: 'dtd-split' },
                // Outside any disabled fieldset, so a read-only profile can still be browsed.
                h(
                  'nav',
                  { className: 'dtd-preset-nav', 'aria-label': '选择 Agent 模板' },
                  draft.agents.map((a, i) =>
                    h(PresetNavItem, {
                      key: i,
                      agent: a,
                      index: i,
                      catalog: catalog?.error ? null : catalog,
                      current: i === selected,
                      select: () => setPicked(i),
                    }),
                  ),
                ),
                h(PresetDetail, {
                  key: selected,
                  agent: draft.agents[selected],
                  index: selected,
                  catalog: catalog?.error ? null : catalog,
                  disabled: locked,
                  cardRef: detail,
                  modify: (fn) => change((d) => fn(d.agents[selected])),
                  remove: () => change((d) => d.agents.splice(selected, 1)),
                }),
              )
            : h('p', { className: 'dtd-hint' }, '尚未配置 Agent 模板。未写 agent 的工单使用宿主默认子会话。'),
        ),
        !agentsOnly && h(
          'fieldset',
          { disabled: locked },
          h(
            'section',
            { className: 'dtd-section' },
            h('h3', null, '验收命令'),
            h(
              'p',
              { className: 'dtd-hint' },
              '工单用 verify 引用验收项 ID。程序和每个参数分别填写。验收时，命令按顺序在候选工作树中运行。',
            ),
            h(
              'div',
              { className: 'dtd-actions' },
              button('添加验收项', () => change((d) => d.rules.push({ id: '', commands: [['']] }))),
              button(
                '补入示例验收项',
                () =>
                  change((d) => {
                    const ids = new Set(d.rules.map((r) => r.id))
                    for (const [id, commands] of Object.entries(demoChecks)) {
                      if (!ids.has(id)) d.rules.push({ id, commands })
                    }
                  }),
                { disabled: Object.keys(demoChecks).every((id) => draft.rules.some((r) => r.id === id)) },
              ),
            ),
            !draft.rules.length &&
              h(
                'p',
                { className: 'dtd-hint' },
                '尚未配置验收项。试跑 A/C/B 示例时，可补入三条示例验收项再保存。',
              ),
            ...draft.rules.map((r, i) =>
              h(Rule, {
                key: i,
                rule: r,
                index: i,
                modify: (fn) => change((d) => fn(d.rules[i])),
                remove: () => change((d) => d.rules.splice(i, 1)),
              }),
            ),
          ),
        ),
        (dirty || stale || notice) &&
          h(
            'div',
            { className: 'dtd-savebar' },
            h(
              'p',
              { role: notice?.error ? 'alert' : 'status', className: notice?.error ? 'dtd-alert' : undefined },
              notice?.text ?? (stale ? '配置已在其他位置更新' : '有未保存的修改'),
            ),
            (dirty || stale) && button('丢弃修改', discard, { className: 'dtd-quiet', disabled: busy }),
            (dirty || stale) &&
              h(
                'button',
                { type: 'submit', className: 'dtd-primary', disabled: !dirty || locked },
                busy ? '正在保存…' : '保存配置',
              ),
          ),
      )
    }

    const modes = { staged: '待确认', active: '运行中', paused: '已暂停', cancelled: '已取消' }
    // Every integrationMode the profile accepts, in src/index.mjs order; implemented
    // ones match IMPLEMENTED_MODES in src/store.mjs. dag_run refuses the others.
    const integrationModes = [
      ['each', 'each 每张完整验收', true],
      ['end', 'A 先合并、最后测', true],
      ['worker', 'E 验收在 worker 侧', true],
      ['worker-end', 'A+E 验收在 worker 侧、最后全量', true],
      ['train', 'B 合并列车', true],
    ]
    // One line naming the integration settings frozen into the run.
    function integrationText(integration) {
      const mode = integration?.mode ?? 'each'
      const name = integrationModes.find(([id]) => id === mode)?.[1] ?? mode
      return '集成模式：' + name + '（按文件选测试：' + (integration?.selectChecksByFiles === true ? '开' : '关') + '）'
    }
    // Progress of an end-mode run's final full check, or its bisection after a failure.
    function finalText(phase) {
      if (!phase) return ''
      const head = phase.stage === 'bisect' ? '最终验收失败，二分定位出错工单' + (phase.step ? ' · 第 ' + phase.step + ' 步' : '') : '最终验收（全量）'
      const check = phase.checkId ? ' · ' + phase.checkId + (phase.index && phase.total ? ' ' + phase.index + '/' + phase.total : '') : ''
      return head + check
    }
    // Progress of a merge train: its size, then checking, bisecting or publishing.
    function trainText(phase) {
      if (!phase) return ''
      const check = phase.checkId ? ' · ' + phase.checkId + (phase.index && phase.total ? ' ' + phase.index + '/' + phase.total : '') : ''
      const head = '列车 ' + phase.size + ' 张'
      if (phase.stage === 'merge') return head + ' · 依次合并'
      if (phase.stage === 'publish') return head + ' · 逐张发布' + (phase.index && phase.total ? ' ' + phase.index + '/' + phase.total : '')
      if (phase.bisect) return head + ' · 验收失败，列车内二分' + (phase.step ? ' 第 ' + phase.step + ' 步' : '') + check
      return head + check
    }
    const states = {
      RUNNING: ['执行中', 'work'],
      SUBMITTED: ['等待集成', 'work'],
      PUBLISHING: ['正在发布', 'work'],
      INTEGRATED: ['已集成', 'done'],
      // Three distinct failures, each with its own colour, glyph and words.
      REJECTED: ['验收未通过', 'rejected'],
      BLOCKED: ['已受阻', 'held'],
      NEEDS_ATTENTION: ['执行异常', 'blocked'],
      CANCELLED: ['已取消', 'neutral'],
    }
    const failedStatuses = ['REJECTED', 'BLOCKED', 'NEEDS_ATTENTION']
    const outcomeLabels = { done: '完成 (done)', no_changes: '无需改动 (no_changes)', failed: '验收未通过 (failed)', blocked: '受阻 (blocked)' }
    // The worker's declared outcome and its one-line reason, from the ticket's
    // current report; a ledger without reports falls back to the plugin message.
    function ticketOutcome(ticket) {
      const report = ticket.workerReport
      const outcome = ticket.workerOutcome ?? report?.outcome ?? null
      const declared = outcome ? outcomeLabels[outcome] ?? outcome
        : report?.invalidOutcome ? '声明无效：' + report.invalidOutcome : null
      const reason = report?.reason ?? report?.structured?.summary ?? null
      return declared || reason ? { outcome, declared, reason } : null
    }
    // One line on the ticket row: the declaration and its reason, then the full report folded.
    function OutcomeNote({ ticket, view }) {
      const o = view.outcome
      if (!o) return null
      const failed = failedStatuses.includes(ticket.status)
      return h(
        'div',
        { 'data-dag-outcome-for': ticket.id },
        h(
          'p',
          { className: failed ? 'dtd-alert' : 'dtd-hint', 'data-dag-outcome': o.outcome ?? '' },
          [o.declared && '成员声明：' + o.declared, o.reason && (failed ? '原因：' : '摘要：') + o.reason].filter(Boolean).join(' · '),
        ),
        ticket.workerReport &&
          h(
            'details',
            { 'data-dag-report-full': ticket.id },
            h('summary', null, '完整报告'),
            h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, ticket.workerReport.text),
          ),
      )
    }
    const stages = {
      worktree: '准备工作树',
      launch: '启动 DSH 子会话',
      agent: '子会话执行中',
      receipt: '核对工单提交回执',
      merge: '候选工作树试合并',
      verify: '正在验收',
      publish: '推进集成分支',
      cleanup: '清理工作树与分支',
    }

    // Worker-side checks of the ticket's current commit: running, failed (sent back
    // to the worker or to the captain) or passed and waiting for the lane.
    function workerView(ticket) {
      const phase = ticket.livePhase
      if (ticket.status === 'SUBMITTED' && phase?.stage === 'worker') {
        const check = phase.checkId ? ' · ' + phase.checkId + (phase.index && phase.total ? ' ' + phase.index + '/' + phase.total : '') : ''
        return { state: 'running', text: 'worker 侧验收中' + check }
      }
      const result = ticket.workerVerify
      if (!result || ticket.status === 'INTEGRATED' || ticket.status === 'CANCELLED') return null
      // A newer submitted commit has not been judged yet; the failure belongs to the old one.
      if (result.ok === false && (ticket.status !== 'SUBMITTED' || result.sourceSha === ticket.sourceSha))
        return { state: 'failed', text: 'worker 侧验收失败：' + (result.failed ?? []).join('、') }
      if (ticket.status === 'SUBMITTED' && result.sourceSha === ticket.sourceSha && !phase)
        return { state: 'passed', text: 'worker 侧验收已通过，等待集成' }
      return null
    }

    // retryAt is a server timestamp. Compare it with the snapshot's server
    // clock plus the time since that reading arrived, the same way elapsed
    // time is counted, so a page clock that is minutes off does not flip
    // the backoff state. A snapshot without `now` falls back to Date.now().
    function snapshotNow(run) {
      const receivedAt = run?.receivedAt
      const elapsed = Number.isFinite(receivedAt) ? Math.max(0, Date.now() - receivedAt) : 0
      return Number.isFinite(run?.now) ? run.now + elapsed : Date.now()
    }
    function stillBackingOff(ticket, run) {
      return Number.isFinite(ticket.retryAt) && ticket.retryAt > snapshotNow(run)
    }
    const secondsLeft = (until, run) => Math.max(1, Math.ceil((until - snapshotNow(run)) / 1000))

    // Read-only tickets (review, audit, explore) never commit; INTEGRATED means their report is in.
    const readOnlyKinds = { readonly: '只读', 'read-only': '只读', review: '审查', audit: '审计', explore: '探索' }
    const readOnlyKind = (ticket) => readOnlyKinds[String(ticket?.kind ?? '').toLowerCase()]
    // Mirrors inferTicketKind in src/selection.mjs for the owner picked in plan
    // review: an explicit kind stays; otherwise reviewer, auditor and explorer
    // tickets without files, produces, verify or final verification run read-only.
    const autoReadOnlyKinds = { reviewer: 'review', auditor: 'audit', explorer: 'explore' }
    function effectiveKind(ticket, ownerId) {
      if (typeof ticket?.kind === 'string' && ticket.kind.trim() && !ticket.kindInferred) return ticket.kind.trim().toLowerCase()
      const hasProduces = ticket?.hasUserProduces ?? (ticket?.produces ?? []).some((p) =>
        !ticket?.kindInferred || (typeof p === 'string' ? p : p?.name) !== 'report.md')
      const hasFiles = (ticket?.files ?? []).some((f) => typeof f === 'string' && f.trim())
      const agent = typeof ownerId === 'string' ? ownerId.trim() : ''
      if (ticket?.finalVerifier || ticket?.final_verifier || hasFiles || hasProduces || (ticket?.verify ?? []).length) return undefined
      return Object.hasOwn(autoReadOnlyKinds, agent) ? autoReadOnlyKinds[agent] : undefined
    }

    // The coordinator's waitReason, minus what this snapshot cannot vouch for:
    // an unattached read has no live occupancy, and a passed cooldown is over.
    const occupancyKinds = ['session-capacity', 'run-capacity', 'role-capacity', 'host-capacity']
    function liveWait(ticket, run) {
      const reason = ticket.waitReason
      if (!reason?.kind) return null
      if (run.attached === false && occupancyKinds.includes(reason.kind)) return null
      if ((reason.kind === 'host-capacity' || reason.kind === 'retry-cooldown') &&
        !(Number.isFinite(reason.until) && reason.until > snapshotNow(run))) return null
      return reason
    }
    function waitLabel(reason, run) {
      const count = (active, limit) => ' (' + active + '/' + limit + ')'
      switch (reason.kind) {
        case 'plan-approval': return '等待执行前审批'
        case 'paused': return '任务已暂停'
        case 'dependencies': return '等待依赖' + count(reason.done, reason.total)
        case 'session-capacity': return '等待会话并发名额' + count(reason.active, reason.limit)
        case 'run-capacity': return '等待本轮并发名额' + count(reason.active, reason.limit)
        case 'role-capacity':
          return '等待模板并发名额 (' + memberName(reason.agent, run.presets ?? []) + ' ' + reason.active + '/' + reason.limit + ')'
        case 'host-capacity': return '等待宿主并发配额冷却 (' + secondsLeft(reason.until, run) + 's)'
        case 'retry-cooldown': return '等待退避重试 (' + secondsLeft(reason.until, run) + 's)'
        case 'budget': return '等待预算额度'
        case 'check-queue': return '等待验收队列'
        default: return null
      }
    }

    function replacementFor(supersessions, id) {
      if (!supersessions || typeof supersessions !== 'object' || !Object.hasOwn(supersessions, id)) return null
      const entry = supersessions[id]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
      if (typeof entry.replacementId !== 'string' || !entry.replacementId || entry.replacementId === id) return null
      return entry
    }

    function verificationReceipt(run, ticket) {
      const final = run.finalVerification
      if (!ticket.finalVerifier || !final?.tipSha || final.tipSha !== run.verifiedSha) return null
      return final.receipts?.find((r) =>
        r.ticketId === ticket.id && r.attempt === ticket.attempt && r.candidateSha === final.tipSha)
    }

    function ticketView(ticket, byId, mode, run) {
      const missing = ticket.dependsOn.filter((id) =>
        byId.get(id)?.status !== 'INTEGRATED' && !(ticket.finalVerifier && replacementFor(run.supersessions, id)))
      const readOnly = !ticket.finalVerifier && readOnlyKind(ticket)
      let [label, tone] = readOnly && ticket.status === 'INTEGRATED' ? ['已完成', 'done'] : states[ticket.status] ?? [ticket.status, 'neutral']
      let glyph = ticket.status === 'CANCELLED' ? 'cancelled' : tone
      if (replacementFor(run.supersessions, ticket.id)) [label, tone, glyph] = ['已由后续工单替代', 'superseded', 'superseded']
      const receipt = verificationReceipt(run, ticket)
      if (ticket.finalVerifier && ticket.status === 'INTEGRATED') {
        if (receipt?.verdict === 'PASS') label = '验收完成'
        else [label, tone, glyph] = ['待验证', 'wait', 'wait']
      }
      if (isSafetyHalted(run) && ['PENDING', 'RUNNING', 'SUBMITTED', 'PUBLISHING'].includes(ticket.status))
        return { label: ticket.status === 'PENDING' ? '停止派工' : '待核对状态', tone: 'wait', glyph: 'wait', missing, readOnly }
      let wait = mode === 'staged' ? null : liveWait(ticket, run)
      // An older host counts replaced upstreams as unmet; the replacement records decide.
      if (ticket.finalVerifier && wait?.kind === 'dependencies')
        wait = missing.length
          ? { ...wait, done: ticket.dependsOn.length - missing.length, total: ticket.dependsOn.length }
          : null
      if (ticket.status === 'PENDING') {
        tone = 'wait'
        glyph = 'wait'
        const deps = '等待依赖 (' + (ticket.dependsOn.length - missing.length) + '/' + ticket.dependsOn.length + ')'
        if (mode === 'cancelled') [label, tone, glyph] = ['运行已取消', 'neutral', 'cancelled']
        else if (wait && waitLabel(wait, run)) [label, glyph] = [waitLabel(wait, run), wait.kind === 'dependencies' ? 'locked' : 'wait']
        // Without a live reason (an older host or an unattached read) say only what the ledger shows.
        else if (missing.length) [label, glyph] = [deps, 'locked']
        else if (mode === 'paused') label = '任务已暂停'
        else if (stillBackingOff(ticket, run)) label = '等待退避重试 (' + secondsLeft(ticket.retryAt, run) + 's)'
        // In a plan under review a ready ticket is merely startable.
        else [label, tone, glyph] = mode === 'staged' ? ['可派工', 'neutral', null] : ['待派工', 'wait', 'wait']
      }
      // A submitted ticket only works while it holds the integration slot; otherwise it queues.
      if (ticket.status === 'SUBMITTED' && !ticket.livePhase) [tone, glyph] = ['wait', 'wait']
      const phase = ticket.livePhase
      let stage =
        ['RUNNING', 'SUBMITTED', 'PUBLISHING'].includes(ticket.status) && phase && stages[phase.stage]
      // A merge-train car shares the train's checks; the stepper keeps its verify step.
      if (['SUBMITTED', 'PUBLISHING'].includes(ticket.status) && phase?.stage === 'train')
        stage = '合并列车验收' + (phase.checkId ? ' ' + phase.checkId + (phase.index && phase.total ? ' · ' + phase.index + '/' + phase.total : '') : '')
      else if (stage && phase.stage === 'verify' && phase.checkId) {
        stage = '验收 ' + phase.checkId
        if (phase.index && phase.total) stage += ' · ' + phase.index + '/' + phase.total
      }
      // Worker modes check the submitted commit itself before it may queue for integration.
      const worker = workerView(ticket)
      if (worker?.state === 'running') {
        tone = 'work'
        glyph = 'work'
        stage = worker.text
      } else if (worker) stage = stage ? stage + ' · ' + worker.text : worker.text
      // A submitted ticket may queue for a check slot or wait out a check retry.
      if (ticket.status === 'SUBMITTED' && wait && !phase?.stage)
        stage = [stage, waitLabel(wait, run)].filter(Boolean).join(' · ')
      const reasons = { 'check-capacity': '等待验收名额', budget: '等待预算额度', 'stop-unconfirmed': '宿主尚未确认停止' }
      if (reasons[ticket.blocker] && !(stage || '').includes(reasons[ticket.blocker]))
        stage = (stage ? stage + ' · ' : '') + reasons[ticket.blocker]
      const life = ticket.workerLifecycle
      if (ticket.status === 'NEEDS_ATTENTION' && life?.stopRequestedAt) {
        label = life.stoppedAt ? '已停止 · 可重试' : life.stopError ? '停止未确认' : '正在停止'
        stage = life.stoppedAt ? '已保留工作现场' : '原目录复用需要停止证明'
      } else if (ticket.status === 'RUNNING' && life?.softTimeoutAt) {
        stage = (stage ? stage + ' · ' : '') + '已超过提醒阈值'
      }
      return { label, tone, glyph, stage, missing, worker, readOnly, receipt, wait: ticket.status === 'PENDING' ? wait : null, outcome: ticketOutcome(ticket) }
    }

    const isSafetyHalted = (run) => run.mode === 'active' && run.halted === true
    const isHaltUnsaved = (run) => isSafetyHalted(run) && run.diagnostic?.includes('ledger write failed:')

    function runMode(run) {
      if (run.available === false) return '记录不可读取'
      if (isSafetyHalted(run)) return isHaltUnsaved(run) ? '已停住 · 状态未保存' : '已停住'
      if (run.deliveryUnconfirmed) return '待核对交付版本'
      if (run.complete) return run.attached === false ? '已完成（历史记录）' : '已完成'
      if (verificationBlocked(run)) return run.finalVerification.state === 'failed' ? '最终验收失败' : '待验证'
      if (run.mode === 'active' && run.runReview?.state === 'pending') return '等待人工签收'
      if (run.mode === 'active' && run.finalVerification?.state === 'running') return '最终验收中'
      if (run.mode === 'active' && failedStatuses.some((s) => run.counts?.[s] > 0)) return '运行中 · 有待处理工单'
      if (run.mode === 'active' && run.finalPhase) return run.finalPhase.stage === 'bisect' ? '二分定位中' : '最终验收中'
      return modes[run.mode] ?? run.mode
    }

    // Opens the worker's own conversation; present once the ticket has a child session.
    const chatButton = (ticket, open, extra) =>
      open &&
      ticket.childId &&
      button('查看对话', () => open(ticket.childId), { title: '打开这个工单子会话的对话记录', ...extra })

    // A ticket row carries its route, and its model as "provider/model"; a row
    // without the route splits that string at the first slash.
    const ticketRoute = (ticket, captain) => {
      if (ticket.effectiveRoute?.model) return ticket.effectiveRoute
      if (ticket.route?.model) return ticket.route
      if (!ticket.model) return captain
      const slash = ticket.model.indexOf('/')
      return slash < 0
        ? { model: ticket.model }
        : { provider: ticket.model.slice(0, slash), model: ticket.model.slice(slash + 1) }
    }

    // A member's name in its own colour; ID-free like the plan review.
    const memberTag = (member) =>
      h('span', { className: 'dtd-owner', 'data-dag-color': member.color, style: { color: member.color } }, member.name)

    // A ticket the captain added with dag_add after the run started; hover shows when.
    const appendedTag = (ticket) =>
      ticket.appended &&
      h(
        'span',
        {
          className: 'dtd-appended',
          'data-dag-appended': '',
          title: '追加于 ' + new Date(ticket.appendedAt).toLocaleString('zh-CN'),
        },
        '追加',
      )

    // 12:34, or 1:02:34 from an hour up. An unknown duration is a dash, never 0:00.
    function durationText(ms) {
      if (!Number.isFinite(ms)) return '—'
      const seconds = Math.floor(Math.max(0, ms) / 1000)
      const pad = (n) => String(n).padStart(2, '0')
      const hours = Math.floor(seconds / 3600)
      const minutes = Math.floor(seconds / 60) % 60
      return (hours ? hours + ':' + pad(minutes) : minutes) + ':' + pad(seconds % 60)
    }

    // Holds its own timer so a tick repaints only this number. accumulatedMs already
    // runs up to the server's reading, so only the local time since that reading is
    // added, and the page and server clocks are never compared.
    function ElapsedTime({ timing, receivedAt }) {
      const [, setTick] = useState(0)
      const ticking = timing.runningSince !== null
      useEffect(() => {
        if (!ticking) return undefined
        const interval = setInterval(() => setTick((n) => n + 1), 1000)
        return () => clearInterval(interval)
      }, [ticking])
      const sinceRead = ticking && receivedAt ? Math.max(0, Date.now() - receivedAt) : 0
      return h('span', { 'data-dag-elapsed': '' }, durationText(timing.accumulatedMs + sinceRead))
    }

    function FinalPhaseElapsed({ startedAt, checkTimeoutMs, serverNow, receivedAt }) {
      const [, setTick] = useState(0)
      useEffect(() => {
        const interval = setInterval(() => setTick((n) => n + 1), 1000)
        return () => clearInterval(interval)
      }, [])
      const now = Date.now()
      const baseMs = Math.max(0, (Number.isFinite(serverNow) ? serverNow : (receivedAt ?? now)) - startedAt)
      const sinceRead = receivedAt ? Math.max(0, now - receivedAt) : 0
      const limit = Number.isFinite(checkTimeoutMs) && checkTimeoutMs > 0 ? ' / 上限 ' + durationText(checkTimeoutMs) : ''
      return h('span', { role: 'timer', 'aria-live': 'off' }, '已耗时 ' + durationText(baseMs + sinceRead) + limit)
    }

    function FinalPhaseBanner({ phase, serverNow, receivedAt }) {
      const hasElapsed = Number.isFinite(phase.startedAt)
      const hasFailures = Array.isArray(phase.failed) && phase.failed.length > 0
      return h(
        'div',
        { className: 'dtd-final-banner', 'data-dag-final': phase.stage, role: 'status', 'aria-atomic': false },
        h(StatusIcon, { tone: 'work' }),
        h(
          'div',
          null,
          h('p', null, finalText(phase)),
          (hasElapsed || hasFailures) && h(
            'div',
            { className: 'dtd-final-meta' },
            hasElapsed && h(FinalPhaseElapsed, { startedAt: phase.startedAt, checkTimeoutMs: phase.checkTimeoutMs, serverNow, receivedAt }),
            hasFailures && h('span', null, '已失败：' + phase.failed.join('、')),
          ),
        ),
      )
    }

    function timingBreakdown(timing) {
      const { workerMs, queueMs, verifyMs, checkRuns, conflicts } = timing.totals
      return [
        ['工单工作合计', durationText(workerMs)],
        ['集成排队', durationText(queueMs)],
        ['验收', durationText(verifyMs)],
        ['等待处理', durationText(timing.attentionMs)],
        // A ledger that cannot split verification has no check_finished rows to count either.
        ['验收命令次数', verifyMs === null ? '—' : String(checkRuns)],
        ['冲突次数', String(conflicts)],
      ]
    }

    // A ticket with no events yet has no row in timing.tickets.
    function ticketTiming(timing, id) {
      if (!timing || !Object.hasOwn(timing.tickets, id)) return []
      const { workerMs, queueMs, verifyMs, attempts } = timing.tickets[id]
      return [
        ['工作时长', durationText(workerMs)],
        ['排队时长', durationText(queueMs)],
        ['验收时长', durationText(verifyMs)],
        ['尝试次数', String(attempts)],
      ]
    }

    function DispatchEvidence({ ticket }) {
      const d = ticket.dispatch
      if (!d) return null
      const phases = { claimed: '等待准备工作树', workspace_ready: '工作树已就绪', launch_requested: '已请求启动，等待确认', acknowledged: '宿主已确认启动' }
      const outcomes = { not_started: '确认未启动，已安全重排', completion_adopted: '已恢复完成提交，仍须验收', uncertain: '启动结果待核对，未重复派工' }
      return h('p', { className: 'dtd-hint', 'data-dag-dispatch': ticket.id, title: d.message || undefined },
        '派工：' + (outcomes[d.outcome] || phases[d.phase] || '状态未知'))
    }

    function Ticket({ ticket, view, open, captain, member, timing, run }) {
      const worker = view.worker
      const { id, title, status, dependsOn, attempt, retryAt, message } = ticket
      // A read-only ticket reviews its base commit; its source and landed SHAs only repeat it.
      const info = (view.readOnly
        ? [['子会话', ticket.childId], ['只读检出（无分支）', ticket.path], ['审查基线', ticket.baseSha]]
        : [
            ['子会话', ticket.childId],
            ['工作树', ticket.path],
            ['工单分支', ticket.branch],
            ['基线提交', ticket.baseSha],
            ['成果提交', ticket.sourceSha],
            [ticket.finalVerifier ? '验收版本' : '已集成提交', ticket.landedSha],
          ]
      ).concat(ticketTiming(timing, id)).filter(([, value]) => value)
      return h(
        'li',
        { className: 'dtd-ticket', 'data-dag-ticket': id, 'data-dag-status': status },
        h(
          'div',
          { className: 'dtd-ticket-head', 'data-tone': view.tone },
          h(Avatar, { route: ticketRoute(ticket, captain), size: 22 }),
          h('span', { className: 'dtd-chip' }, id),
          title && title !== id && h('span', { className: 'dtd-task-title' }, title),
          appendedTag(ticket),
          view.readOnly && h('span', { className: 'dtd-chip dtd-chip-sm', 'data-dag-kind': ticket.kind }, view.readOnly),
          attempt > 1 && h('span', { className: 'dtd-hint' }, '第 ' + attempt + ' 次尝试'),
          memberTag(member),
          h('span', { className: 'dtd-badge ' + view.tone, 'data-dag-wait': view.wait?.kind }, view.label),
          chatButton(ticket, open),
        ),
        status === 'PENDING' &&
          stillBackingOff(ticket, run) &&
          h('p', { className: 'dtd-phase' }, '下次可重试：' + new Date(retryAt).toLocaleTimeString('zh-CN')),
        worker &&
          h(
            'p',
            { className: worker.state === 'failed' ? 'dtd-alert' : 'dtd-phase', 'data-dag-worker-verify': worker.state },
            worker.text,
          ),
        message && failedStatuses.includes(status) && h('p', { className: 'dtd-alert' }, message),
        h(OutcomeNote, { ticket, view }),
        h(DispatchEvidence, { ticket }),
        (info.length > 0 || (message && !failedStatuses.includes(status))) &&
          h(
            'details',
            null,
            h('summary', null, '执行信息'),
            message && !failedStatuses.includes(status) && h('p', null, message),
            info.length > 0 &&
              h(
                'dl',
                { className: 'dtd-info' },
                ...info.flatMap(([key, value]) => [
                  h('dt', { key: key + '-key' }, key),
                  h('dd', { key: key + '-value' }, h('code', null, value)),
                ]),
              ),
          ),
      )
    }

    function RunReviewGate({ run, refresh }) {
      const [findings, setFindings] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const review = run.runReview
      const inFlight = useRef(false)
      async function decide(action) {
        if (inFlight.current) return
        inFlight.current = true
        setBusy(true)
        setError('')
        try {
          const r = await fetch('api/agent-teams.approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
            body: JSON.stringify({ key: run.key, action, candidateKey: review.key, findings }),
          })
          if (!r.ok) {
            const raw = (await r.text()).trim()
            let details = raw
            try { details = JSON.parse(raw).message ?? raw } catch {}
            if (r.status === 409) refresh()
            throw new Error(details || 'HTTP ' + r.status)
          }
          try {
            await withFetchTimeout(refresh?.())
          } catch (err) {
            setError(refreshFailureMessage(err))
          }
        } catch (e) { setError(e.message) }
        finally {
          inFlight.current = false
          setBusy(false)
        }
      }
      const blocked = busy || run.attached === false || run.mode !== 'active' || run.halted === true
      return h('section', { className: 'dtd-section', 'data-dag-final-review': '' },
        h('h3', null, '人工签收'),
        h('p', null, review.state === 'pending' ? '请核对以下版本和需求后签收。'
          : review.state === 'approved' ? '已人工签收。'
          : '已要求修改，请追加修复工单。'),
        h('p', null, 'Commit ', h('code', { title: review.commit }, review.commit.slice(0,12)),
          ' · Requirements ', h('code', { title: review.specHash }, review.specHash.slice(0,12))),
        review.state === 'pending' ?
          h('div', null,
            h('textarea', { 'aria-label': 'Review findings', maxLength: 2000, value: findings,
              onChange: event => setFindings(event.target.value) }),
            h('button', { type: 'button', disabled: blocked, onClick: () => decide('review_approve') }, 'Accept this commit'),
            h('button', { type: 'button', disabled: blocked || !findings.trim(),
              onClick: () => decide('review_changes') }, 'Request changes'))
          : review.findings && h('p', null, review.findings),
        error && h('p', { role: 'alert' }, error),
      )
    }

    // Live occupancy of this run's top-level session; only an attached snapshot carries it.
    function ConcurrencyLine({ run }) {
      const c = run.concurrency
      const roles = Object.entries(c.roleLimits ?? {}).map(([agent, limit]) =>
        memberName(agent, run.presets ?? []) + ' ' + (c.roleActive?.[agent] ?? 0) + '/' + limit)
      return h('p', { className: 'dtd-hint', 'data-dag-concurrency': '' }, [
        '本会话 Worker ' + c.sessionActive + '/' + c.sessionLimit,
        '本轮 ' + c.runActive + (c.runLimit != null ? '/' + c.runLimit : ''),
        roles.length && '模板上限 ' + roles.join('、'),
        c.hostCapacityUntil > snapshotNow(run) && '宿主并发配额冷却 ' + secondsLeft(c.hostCapacityUntil, run) + 's',
      ].filter(Boolean).join(' · '))
    }

    const safeHttpUrl = (value) => typeof value === 'string' && /^https?:\/\/\S+$/i.test(value) ? value : null

    // Same wording as the coordinator's prKindLabel; ledgers without a draft flag only ever created drafts.
    const deliveryKind = (d) => (d.draft === false ? '' : 'Draft ') + (d.provider === 'gitlab' ? 'MR' : 'PR')
    const deliveryNumber = (d) => d.number ? (d.provider === 'gitlab' ? ' !' : ' #') + d.number : ''

    function deliveryBadgeLabel(run) {
      if (!run?.complete || isSafetyHalted(run) || run.deliveryUnconfirmed) return null
      if (run.delivering || run.deliveryPending) return '交付中'
      const d = run.delivery
      if (d?.status === 'merged') return '已合并'
      if (d?.status === 'pr_created') return deliveryKind(d) + deliveryNumber(d)
      if (d?.status === 'failed') return d.reason === 'mr_unconfirmed' ? 'MR 待核对' : '交付失败'
      if (d?.status === 'skipped' || run.hasChanges === false) return '无需合并'
      return '待合并'
    }

    function DeliveryCard({ run, refresh }) {
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const inFlight = useRef(false)
      const branch = run.integrationRef.replace(/^refs\/heads\//, '')
      const baseRef = run.baseRef || 'main'
      const d = run.delivery
      const activeDelivering = Boolean(run.delivering || run.deliveryPending)
      const validSha = typeof run.verifiedSha === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(run.verifiedSha)
      const noChanges = run.hasChanges === false || d?.status === 'skipped'
      const prUrl = safeHttpUrl(d?.url)
      const unconfirmed = d?.status === 'failed' && d.reason === 'mr_unconfirmed'
      const manual = d?.automatic === false

      async function trigger(action) {
        if (inFlight.current || !validSha) return
        inFlight.current = true
        setBusy(action)
        setError('')
        try {
          const response = await fetch('api/agent-teams.approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
            body: JSON.stringify({ key: run.key, action, tipSha: run.verifiedSha }),
          })
          if (!response.ok) {
            const raw = ((await response.text()) || '').trim()
            let detail = raw
            try { detail = JSON.parse(raw).message ?? raw } catch {}
            if (response.status === 409) refresh?.()
            throw new Error(detail || 'HTTP ' + response.status)
          }
          try {
            await withFetchTimeout(refresh?.())
          } catch (err) {
            setError(refreshFailureMessage(err))
          }
        } catch (err) {
          setError(err.message || '交付失败，请重试。')
        } finally {
          inFlight.current = false
          setBusy('')
        }
      }

      const statusLabel = activeDelivering
        ? (run.delivering?.action === 'pr' ? '正在推送并创建 Draft PR / MR…' : '正在快进合并…')
        : d?.status === 'merged'
          ? '已快进合并到 ' + (d.targetBranch || baseRef) + (d.branchDeleted ? '（已清理集成分支）' : '')
          : d?.status === 'pr_created'
            ? (d.reused ? '已推送并复用现有 ' : '已创建 ') + (d.provider === 'gitlab' ? 'GitLab ' : 'GitHub ') +
              deliveryKind(d) + deliveryNumber(d)
            : unconfirmed
              ? (d.upToDate ? '远端分支已是最新，本次没有新提交可推送' : '集成分支已推送成功') +
                '，但未确认创建 GitLab MR，请人工核对是否已存在 MR，避免重复创建'
              : d?.status === 'failed'
                ? (manual ? '交付失败' : '自动交付失败')
                : noChanges
                  ? '无代码提交，无需合并或创建 PR'
                  : '尚未合并到 ' + baseRef
      const canAct = run.attached !== false && validSha && !noChanges && d?.status !== 'merged'
      const disabled = Boolean(busy) || activeDelivering

      return h(
        'div',
        { className: 'dtd-delivery', 'data-dag-branch': '', 'data-dag-delivery': d?.status ?? (activeDelivering ? 'running' : 'pending') },
        h(
          'div',
          { className: 'dtd-delivery-head' },
          h('strong', null, '集成分支：' + branch),
          h('span', { className: 'dtd-pill' }, deliveryBadgeLabel(run) || '待合并'),
        ),
        h('p', { className: 'dtd-hint', 'data-dag-delivery-status': '' }, statusLabel),
        d?.status === 'merged' && d.branchDeleteSkippedReason &&
          h('p', { className: 'dtd-hint' }, d.branchDeleteSkippedReason),
        d?.status === 'pr_created' && d.fallbackFrom === 'merge-ff' && d.fallbackReason &&
          h('p', { className: 'dtd-hint', 'data-dag-delivery-fallback': '' }, '快进合并未成功，' + (manual ? '已改为' : '已自动降级为') +
            (d.reused ? '复用现有 ' : ' ') + deliveryKind(d) + '：' + d.fallbackReason),
        prUrl &&
          h('a', { className: 'dtd-delivery-link', href: prUrl, target: '_blank', rel: 'noreferrer', 'data-dag-pr-url': '' }, prUrl),
        d?.status === 'failed' &&
          h(
            'p',
            { className: 'dtd-alert', role: 'alert', 'data-dag-delivery-error': '' },
            (d.error || '交付失败') + (d.fallbackError
              ? '；' + (manual ? '' : '降级') + (unconfirmed ? '已推送分支，但未确认创建 GitLab MR：' : '创建 Draft PR / MR 也失败：') + d.fallbackError
              : ''),
          ),
        canAct && !d &&
          h('code', { style: { display: 'block' } }, 'git merge --ff-only ' + run.verifiedSha),
        canAct &&
          h(
            'div',
            { className: 'dtd-delivery-actions', 'data-dag-delivery-actions': '' },
            button(
              busy === 'deliver_merge' ? '合并中…' : '合并到 ' + baseRef + '（快进）',
              () => trigger('deliver_merge'),
              { className: 'dtd-primary', disabled, 'data-dag-deliver-merge': '' },
            ),
            button(
              busy === 'deliver_pr' ? '创建中…' : d?.status === 'pr_created' ? '重新推送 ' + deliveryKind(d)
                : unconfirmed ? '核对后重试创建 Draft MR' : '创建 Draft PR / MR',
              () => trigger('deliver_pr'),
              { disabled, 'data-dag-deliver-pr': '' },
            ),
          ),
        run.finalVerification?.state === 'skipped' &&
          h('span', { className: 'dtd-hint' }, '独立验收已跳过：' + run.finalVerification.reason),
        error && h('p', { className: 'dtd-alert', role: 'alert' }, error),
      )
    }

    function RunProgress({ run, openChild, initialTicket, openTicket, refresh }) {
      const [filter, setFilter] = useState('all')
      const byId = new Map(run.tickets.map((t) => [t.id, t]))
      const rows = run.tickets.map((ticket) => ({ ticket, view: ticketView(ticket, byId, run.mode, run) }))
      const [listOpen, setListOpen] = useState(false)
      const [mapOpen, setMapOpen] = useState(true)
      // The map node under the pointer or keyboard focus; null shows the default ticket.
      const [hovered, setHovered] = useState(null)
      // The map node the user clicked; the detail card stays on it until clicked again.
      const [selected, setSelected] = useState(initialTicket ?? null)
      // Frozen tickets name their agent; the snapshot presets give its display name.
      const presets = run.presets ?? []
      const memberIds = [...new Set([...presets.map((p) => p.id), ...run.tickets.map((t) => t.agent ?? '')])]
      const memberOf = (t) => ({ name: memberName(t.agent, presets), color: memberColor(memberIds, t.agent ?? '') })
      const counts = run.counts
      const superseded = countSuperseded(run)
      const finished = rows.filter(({ ticket: t }) => t.finalVerifier && t.status === 'INTEGRATED')
      const verified = finished.filter(({ view }) => view.receipt?.verdict === 'PASS').length
      const integrated = (counts.INTEGRATED ?? 0) - finished.length
      const resolved = integrated + verified + superseded
      const count = (s) => counts[s] ?? 0
      const attention = failedStatuses.reduce((sum, s) => sum + count(s), 0)
      const halted = isSafetyHalted(run)
      const finalStage = run.mode === 'active' && !run.complete && !halted ? run.finalPhase?.stage : null
      const waiting = verificationBlocked(run) && run.finalVerification.state === 'not_run'
      const badgeTone = halted || waiting ? 'warn' : attention > 0 ? 'blocked'
        : finalStage === 'bisect' ? 'warn' : finalStage === 'final' ? 'work' : 'neutral'
      const awaitingFinal = run.tickets.length > 0 && resolved === run.tickets.length && !run.complete && !halted && Boolean(run.finalPhase)
      const groups = [
        ['done', '已集成', integrated],
        ...(verified ? [['verified', '已验收', verified]] : []),
        ['work', '进行中', rows.filter((r) => r.view.tone === 'work').length],
        ['wait', '等待', rows.filter((r) => r.view.tone === 'wait').length],
        ['rejected', '验收未通过', count('REJECTED')],
        ['held', '已受阻', count('BLOCKED')],
        ['blocked', '执行异常', count('NEEDS_ATTENTION')],
        ['superseded', '已替代', superseded],
        ['neutral', '已取消', count('CANCELLED')],
      ]
      const visible = rows.filter(
        ({ ticket, view }) =>
          filter === 'all' ||
          (filter === 'blocked'
            ? failedStatuses.includes(ticket.status)
            : filter === 'waiting'
              ? view.label.startsWith('等待依赖')
              : view.tone === 'work'),
      )
      const open = openChild && run.parentId ? (childId) => openChild(run.parentId, childId) : null
      const listFold = h(
        'div',
        { className: 'dtd-fold', key: 'list-fold' },
        h(
          'button',
          { type: 'button', 'aria-expanded': listOpen, onClick: () => setListOpen(!listOpen) },
          (listOpen ? '▾ ' : '▸ ') + run.tickets.length + ' 张工单',
        ),
        listOpen &&
          h(
            'label',
            null,
            '筛选',
            h(
              'select',
              { 'aria-label': '筛选工单', value: filter, onChange: (e) => setFilter(e.target.value) },
              h('option', { value: 'all' }, '全部工单'),
              h('option', { value: 'working' }, '执行或集成中'),
              h('option', { value: 'waiting' }, '等待依赖'),
              h('option', { value: 'blocked' }, '需要处理'),
            ),
          ),
      )
      const listBody =
        listOpen &&
        (visible.length
          ? h(
              'ul',
              { className: 'dtd-tickets', key: 'list' },
              ...visible.map(({ ticket, view }) =>
                h(Ticket, {
                  key: ticket.id,
                  ticket,
                  view,
                  open,
                  captain: run.captain,
                  member: memberOf(ticket),
                  timing: run.timing,
                  run,
                }),
              ),
            )
          : h('p', { className: 'dtd-hint', key: 'list' }, '当前没有符合筛选条件的工单。'))
      const mapFold = h(
        'div',
        { className: 'dtd-fold', key: 'map-fold' },
        h(
          'button',
          { type: 'button', 'aria-expanded': mapOpen, onClick: () => setMapOpen(!mapOpen) },
          (mapOpen ? '▾ ' : '▸ ') + '工单依赖',
        ),
        h(
          'span',
          { className: 'dtd-hint' },
          run.tickets.some((t) => t.id === selected) ? '已选中 ' + selected + ' · 再次点击取消' : '点击节点查看详情',
        ),
      )
      const mapBody =
        mapOpen &&
        h(DependencyMap, {
          key: 'map',
          rows,
          hovered,
          setHovered,
          selected,
          setSelected,
          open,
          captain: run.captain,
          ownerOf: memberOf,
          supersessions: run.supersessions,
        })
      const listBlock = h(
        'section',
        { className: 'dtd-block', 'aria-label': '工单列表', key: 'list-block' },
        listFold,
        listBody,
      )
      const mapBlock = h(
        'section',
        { className: 'dtd-block', 'aria-label': '依赖图', key: 'map-block' },
        mapFold,
        mapBody,
      )
      // One summary block: state, captain model, then the overall progress bar and legend.
      return h(
        'section',
        { className: 'dtd-section dtd-progress', 'aria-label': '运行详情' },
        h(
          'section',
          { className: 'dtd-block', 'aria-label': '运行概况' },
          h(
            'div',
            { className: 'dtd-run-head' },
            h('span', { className: 'dtd-badge ' + badgeTone }, runMode(run)),
            deliveryBadgeLabel(run) &&
              h('span', { className: 'dtd-pill', 'data-dag-delivery-pill': '' }, deliveryBadgeLabel(run)),
            h(
              'span',
              { className: 'dtd-summary-captain', 'data-dag-captain': '' },
              h(Avatar, { route: run.captain, size: 22, tag: false }),
              '队长 ',
              h('span', { className: 'dtd-hint' }, routeName(run.captain) || '模型未知'),
            ),
          ),
          run.timing &&
            h(
              'div',
              { className: 'dtd-elapsed' },
              h('span', { className: 'dtd-hint' }, '累计用时'),
              h(ElapsedTime, { timing: halted ? { ...run.timing, runningSince: null } : run.timing, receivedAt: run.receivedAt }),
              run.mode === 'paused' && !run.complete && h('span', { className: 'dtd-hint' }, '已暂停'),
              h(
                'details',
                { 'data-dag-elapsed-breakdown': '' },
                h('summary', null, '用时分解'),
                h(
                  'dl',
                  { className: 'dtd-info' },
                  ...timingBreakdown(run.timing).flatMap(([key, value]) => [
                    h('dt', { key: key + '-key' }, key),
                    h('dd', { key: key + '-value' }, value),
                  ]),
                ),
              ),
            ),
          h('progress', {
            className: 'dtd-sr',
            max: run.total || 1,
            value: resolved,
            'aria-label': superseded || verified ? '已处理工单' : '已集成工单',
          }),
          h(
            'div',
            { className: 'dtd-bar', 'data-dag-bar': '', 'data-dag-final-pending': awaitingFinal ? 'true' : undefined, 'aria-hidden': true },
            ...groups
              .filter(([, , n]) => n > 0)
              .map(([tone, , n]) =>
                h('span', { key: tone, 'data-dag-segment': tone, style: { flexGrow: n } }),
              ),
          ),
          h(
            'div',
            { className: 'dtd-legend', 'data-dag-legend': '' },
            ...groups
              .filter(([tone, , n]) => !['neutral', 'superseded', 'rejected', 'held'].includes(tone) || n > 0)
              .map(([tone, title, n]) =>
                h(
                  'span',
                  { key: tone },
                  h('span', { className: 'dtd-dot', 'data-tone': tone }),
                  title + ' ' + n,
                ),
              ),
          ),
          awaitingFinal &&
            h('p', { className: 'dtd-awaiting-final', 'data-dag-awaiting-final': '' }, superseded ? '工单已收齐，等待最终验收通过后完成' : '工单已全部集成，等待最终验收通过后完成'),
          h('p', { className: 'dtd-hint', 'data-dag-integration': '' }, integrationText(run.integration)),
          run.finalPhase && h(FinalPhaseBanner, { phase: run.finalPhase, serverNow: run.now, receivedAt: run.receivedAt }),
          run.complete && !halted &&
            run.integrationRef &&
            h(DeliveryCard, { run, refresh }),
          run.trainPhase &&
            h('p', { className: 'dtd-hint', 'data-dag-train': run.trainPhase.bisect ? 'bisect' : run.trainPhase.stage, role: 'status' }, trainText(run.trainPhase)),
          cleanupSummary(run.tickets) &&
            h('p', { className: 'dtd-hint', 'data-dag-cleanup': '' }, cleanupSummary(run.tickets)),
          run.attached === false &&
            h('p', { className: 'dtd-hint' }, '持久记录 · 当前宿主未接管，本页显示最近记录的工单状态。'),
          run.attached !== false && run.concurrency && h(ConcurrencyLine, { run }),
        ),
        run.diagnostic && h('p', { className: 'dtd-alert' }, run.diagnostic),
        // The narrow sidebar leads with the map; the ticket list follows it.
        mapBlock, h(LiveCollaboration, { run, openTicket }), listBlock,
      )
    }

    // Columns are the longest dependency path from a root, so a ticket always
    // sits right of every upstream. A damaged ledger with a cycle still renders.
    function depthMap(tickets) {
      const byId = new Map(tickets.map((t) => [t.id, t]))
      const memo = new Map()
      function visit(id, trail) {
        if (memo.has(id)) return memo.get(id)
        if (trail.has(id)) return 0
        trail.add(id)
        const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d))
        const depth = deps.length ? 1 + Math.max(...deps.map((d) => visit(d, trail))) : 0
        trail.delete(id)
        memo.set(id, depth)
        return depth
      }
      for (const t of tickets) visit(t.id, new Set())
      return memo
    }

    const fullNode = { width: 172, height: 76, gapX: 44, gapY: 14 }
    // Three columns fit a ~480px sidebar; deeper plans scroll sideways.
    const compactNode = { width: 136, height: 76, gapX: 26, gapY: 14 }

    // Card size for the measured map width: cards widen to share it, up to a
    // readable maximum; text scales with the card; long titles add lines (up to 4).
    // Before measuring, or when the panel is too narrow, the base card is used and the map scrolls.
    // actionRow keeps room for the card's 查看对话 entry; every card reserves it, so the map does not jump on dispatch.
    function fitNode(base, tickets, available, actionRow = false) {
      const columns = Math.max(0, ...depthMap(tickets).values()) + 1
      const share = available ? (available - (columns - 1) * base.gapX) / columns : 0
      const width = Math.round(Math.min(320, Math.max(base.width, share)))
      const font = Math.round(Math.min(16, Math.max(13.5, width * 0.068)) * 10) / 10
      // CJK characters are about one em wide, others a little over half.
      const textWidth = (s) => [...s].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e7f ? 1 : 0.56), 0) * font
      const longest = Math.max(0, ...tickets.map((t) => (t.title && t.title !== t.id ? textWidth(t.title) : 0)))
      const lines = Math.min(4, Math.max(1, Math.ceil(longest / (width - 26))))
      const height = Math.max(base.height, Math.round(48 + font * 1.35 * lines)) + (actionRow ? Math.round(font * 1.7) : 0)
      return { ...base, width, font, height }
    }

    function dagLayout(tickets, node = fullNode) {
      const depth = depthMap(tickets)
      const rowsUsed = []
      const at = new Map()
      for (const t of tickets) {
        const column = depth.get(t.id)
        const row = rowsUsed[column] ?? 0
        rowsUsed[column] = row + 1
        at.set(t.id, { x: column * (node.width + node.gapX), y: row * (node.height + node.gapY) })
      }
      const edges = []
      for (const t of tickets)
        for (const dep of t.dependsOn) {
          const from = at.get(dep)
          const to = at.get(t.id)
          if (!from) continue
          const [x1, y1] = [from.x + node.width, from.y + node.height / 2]
          const [x2, y2] = [to.x, to.y + node.height / 2]
          edges.push({ from: dep, to: t.id, d: `M${x1} ${y1}C${x1 + 20} ${y1},${x2 - 20} ${y2},${x2} ${y2}` })
        }
      const columns = Math.max(0, ...depth.values()) + 1
      const rows = Math.max(1, ...rowsUsed.filter(Boolean))
      return {
        at,
        edges,
        width: columns * node.width + (columns - 1) * node.gapX,
        height: rows * node.height + (rows - 1) * node.gapY,
      }
    }

    // Every ticket reachable upstream or downstream of id; cycle-safe.
    function chainOf(id, tickets) {
      const byId = new Map(tickets.map((t) => [t.id, t]))
      const walk = (next) => {
        const seen = new Set([id])
        const queue = [id]
        while (queue.length)
          for (const other of next(queue.pop()))
            if (!seen.has(other)) {
              seen.add(other)
              queue.push(other)
            }
        return seen
      }
      const up = walk((t) => byId.get(t)?.dependsOn ?? [])
      const down = walk((t) => tickets.filter((x) => x.dependsOn.includes(t)).map((x) => x.id))
      return new Set([...up, ...down])
    }

    // Each node card names its ID, owner and task; ownerOf(ticket) returns the
    // owner's { name, color }. compact (plan review) has no focus or detail card.
    function DependencyMap({ rows, hovered, setHovered, selected, setSelected, open, captain, compact = false, ownerOf, supersessions }) {
      // The map area's width, measured after layout and on every resize.
      const [available, setAvailable] = useState(null)
      const frame = useRef(null)
      useEffect(() => {
        const el = frame.current
        if (!el || typeof ResizeObserver === 'undefined') return
        const measure = () => setAvailable(Math.floor(el.clientWidth))
        measure()
        const watch = new ResizeObserver(measure)
        watch.observe(el)
        return () => watch.disconnect()
      }, [])
      if (!rows.length) return null
      const tickets = rows.map((r) => r.ticket)
      const byId = new Map(tickets.map((t) => [t.id, t]))
      const node = fitNode(compact ? compactNode : fullNode, tickets, available, !compact && Boolean(open))
      const layout = dagLayout(tickets, node)
      if (compact) {
        // Nothing has started in a plan, so waiting tasks stay plain grey. Hover
        // or focus lights up a node's upstream and downstream and dims the rest.
        const lit = hovered && tickets.some((t) => t.id === hovered) ? chainOf(hovered, tickets) : null
        return h(
          'div',
          { className: 'dtd-graph', 'data-dag-map': '', ref: frame },
          h(
            'div',
            { className: 'dtd-canvas', style: { width: layout.width, height: layout.height } },
            h(
              'svg',
              { className: 'dtd-edges', width: layout.width, height: layout.height, 'aria-hidden': true },
              ...layout.edges.map((e) =>
                h('path', {
                  key: e.from + '>' + e.to,
                  'data-dag-edge': e.from + '>' + e.to,
                  d: e.d,
                  'data-active': lit ? lit.has(e.from) && lit.has(e.to) : undefined,
                }),
              ),
            ),
            ...rows.map(({ ticket, view }) => {
              const { x, y } = layout.at.get(ticket.id)
              const owner = ownerOf(ticket)
              // Focusable so keyboard users can reach each task and hear its state.
              return h(
                'div',
                {
                  key: ticket.id,
                  className: 'dtd-node dtd-node-compact',
                  'data-dag-node': ticket.id,
                  'data-tone': view.tone === 'wait' ? 'neutral' : view.tone,
                  'data-dim': lit ? !lit.has(ticket.id) : false,
                  onMouseEnter: () => setHovered?.(ticket.id),
                  onMouseLeave: () => setHovered?.(null),
                  onFocus: () => setHovered?.(ticket.id),
                  onBlur: () => setHovered?.(null),
                  tabIndex: 0,
                  role: 'group',
                  'aria-label': [ticket.id, owner.name, ticket.title !== ticket.id && ticket.title, view.label]
                    .filter(Boolean)
                    .join(' · '),
                  title: [ticket.id, owner.name, ticket.title].filter(Boolean).join(' · '),
                  style: { left: x, top: y, width: node.width, height: node.height, fontSize: node.font + 'px' },
                },
                h(
                  'span',
                  { className: 'dtd-node-head', 'data-tone': view.tone === 'wait' ? 'neutral' : view.tone },
                  ticket.id,
                  h('small', { 'data-dag-color': owner.color, style: { color: owner.color } }, owner.name),
                ),
                ticket.title && ticket.title !== ticket.id && h('span', { className: 'dtd-node-title' }, ticket.title),
              )
            }),
          ),
        )
      }
      const urgent =
        rows.find((r) => failedStatuses.includes(r.ticket.status)) ??
        rows.find((r) => r.view.tone === 'work') ??
        rows.find((r) => r.ticket.status === 'PENDING') ??
        rows[0]
      // Hover previews a ticket; otherwise the clicked selection, else the most urgent one.
      const hit = rows.find((r) => r.ticket.id === hovered) ?? rows.find((r) => r.ticket.id === selected)
      const focus = hit ?? urgent
      // Only a hovered node lights up its chain; with nothing hovered the whole map stays undimmed.
      const chain = hit ? chainOf(hit.ticket.id, tickets) : null
      return h(
        'div',
        { className: 'dtd-section', 'data-dag-map': '' },
        h(
          'div',
          { className: 'dtd-graph', ref: frame },
          h(
            'div',
            { className: 'dtd-canvas', style: { width: layout.width, height: layout.height } },
            h(
              'svg',
              { className: 'dtd-edges', width: layout.width, height: layout.height, 'aria-hidden': true },
              ...layout.edges.map((e) =>
                h('path', {
                  key: e.from + '>' + e.to,
                  'data-dag-edge': e.from + '>' + e.to,
                  d: e.d,
                  'data-active': chain ? chain.has(e.from) && chain.has(e.to) : undefined,
                  // Final verification no longer waits for a replaced ticket.
                  'data-superseded': replacementFor(supersessions, e.from) && byId.get(e.to)?.finalVerifier ? 'true' : undefined,
                }),
              ),
            ),
            ...rows.flatMap(({ ticket, view }) => {
              const { x, y } = layout.at.get(ticket.id)
              const owner = ownerOf(ticket)
              // A failed ticket names why on the node; without a report the plugin message stands in.
              const reason = failedStatuses.includes(ticket.status) ? view.outcome?.reason ?? ticket.message ?? null : null
              // The state is spelled out, not only coloured.
              const summary = [
                ticket.id,
                ticket.title !== ticket.id && ticket.title,
                view.label,
                view.stage,
                reason && '原因：' + reason,
                ticket.agent && [owner.name, ticket.effectiveRoute?.model
                  ? routeLabelFor(ticket.effectiveRoute) : ticket.model].filter(Boolean).join(' / '),
              ]
                .filter(Boolean)
                .join(' · ')
              const card = h(
                'button',
                {
                  key: ticket.id,
                  type: 'button',
                  className: 'dtd-node dtd-node-compact',
                  'data-dag-node': ticket.id,
                  'data-tone': view.tone,
                  'data-dim': chain ? !chain.has(ticket.id) : false,
                  'aria-label': summary,
                  title: summary,
                  style: { left: x, top: y, width: node.width, height: node.height, fontSize: node.font + 'px' },
                  // Pointer and keyboard focus both light up the chain and drive the detail card.
                  onMouseEnter: () => setHovered(ticket.id),
                  onMouseLeave: () => setHovered(null),
                  onFocus: () => setHovered(ticket.id),
                  onBlur: () => setHovered(null),
                  onClick: () => setSelected?.(selected === ticket.id ? null : ticket.id),
                  'aria-pressed': selected === ticket.id,
                  'data-selected': selected === ticket.id,
                },
                h(
                  'span',
                  { className: 'dtd-node-head', 'data-tone': view.tone },
                  h(Avatar, { route: ticketRoute(ticket, captain), size: Math.round(node.font * 1.6) }),
                  ticket.id,
                  h(StatusIcon, { tone: view.tone, glyph: view.glyph }),
                  // An unassigned ticket keeps its state here instead of a placeholder owner.
                  ticket.agent
                    ? h('small', { 'data-dag-color': owner.color, style: { color: owner.color } }, owner.name)
                    : h('small', null, view.label),
                ),
                // Why it has not started, spelled out on the node itself.
                ticket.agent && ticket.status === 'PENDING' &&
                  h('span', { className: 'dtd-node-wait', 'data-dag-wait': view.wait?.kind ?? '' }, view.label),
                // A failed ticket spells out its state and reason, not only its colour.
                failedStatuses.includes(ticket.status) && (ticket.agent || reason) &&
                  h('span', { className: 'dtd-node-reason', 'data-dag-node-reason': ticket.id },
                    ticket.agent && h('strong', null, view.label),
                    reason ? (ticket.agent ? ' · ' : '') + reason : ''),
                ticket.title && ticket.title !== ticket.id && h('span', { className: 'dtd-node-title' }, ticket.title),
              )
              // A button cannot nest inside the card's button, so this one overlays the
              // card as its sibling and keeps the ticket hovered when the pointer moves onto it.
              const chat = chatButton(ticket, open, {
                key: ticket.id + '-chat',
                className: 'dtd-node-chat',
                'data-dag-node-chat': ticket.id,
                'data-dim': chain ? !chain.has(ticket.id) : false,
                'aria-label': '查看 ' + ticket.id + ' 的对话',
                style: {
                  right: layout.width - x - node.width + 8,
                  bottom: layout.height - y - node.height + 6,
                  fontSize: Math.round(node.font * 8.2) / 10 + 'px',
                },
                onMouseEnter: () => setHovered(ticket.id),
                onMouseLeave: () => setHovered(null),
                onFocus: () => setHovered(ticket.id),
                onBlur: () => setHovered(null),
              })
              return chat ? [card, chat] : [card]
            }),
          ),
        ),
        h(TicketDetail, { ...focus, tickets, open, member: ownerOf(focus.ticket), supersession: replacementFor(supersessions, focus.ticket.id) }),
      )
    }

    // Only a working ticket moves; the others get a still glyph in their state colour.
    const statusGlyphs = {
      locked:
        'M4.5 7.2h7a1.5 1.5 0 0 1 1.5 1.5v3.8a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 12.5V8.7a1.5 1.5 0 0 1 1.5-1.5zM5.2 7.2V5a2.8 2.8 0 0 1 5.6 0v2.2M8 10.4v.4',
      wait: 'M8 1.8a6.2 6.2 0 1 0 0 12.4a6.2 6.2 0 1 0 0-12.4M8 4.8v3.4l2.4 1.6',
      done: 'M3 8.5l3.2 3L13 4.5',
      blocked: 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M8 4.5v4.2M8 11v.5',
      rejected: 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6',
      held: 'M8 1.5a6.5 6.5 0 1 0 0 13a6.5 6.5 0 1 0 0-13M4.8 8h6.4',
      cancelled: 'M4 4l8 8M12 4l-8 8',
      superseded: 'M2 8h11M9 4l4 4-4 4',
    }
    function StatusIcon({ tone, glyph = tone }) {
      if (tone === 'work') {
        return h(
          'svg',
          { className: 'dtd-spin', viewBox: '0 0 16 16', 'aria-hidden': true },
          h('circle', { className: 'dtd-spin-track', cx: 8, cy: 8, r: 5.8 }),
          h('path', { className: 'dtd-spin-arc', d: 'M8 2.2a5.8 5.8 0 0 1 5.8 5.8' }),
        )
      }
      if (!glyph || !statusGlyphs[glyph]) return null
      return h(
        'svg',
        { className: 'dtd-status', 'data-tone': tone, 'data-dag-glyph': glyph, viewBox: '0 0 16 16', 'aria-hidden': true },
        h('path', { d: statusGlyphs[glyph] }),
      )
    }

    const stepLabels = {
      worktree: '工作树',
      launch: '启动',
      agent: '执行',
      receipt: '回执',
      merge: '试合并',
      verify: '验收',
      publish: '集成',
      cleanup: '清理',
    }

    // Animate only observed work. An integrated ticket can still be cleaning up.
    // Without a live phase, preserve terminal states without inventing activity.
    function stepStates(ticket) {
      // Verification receipts are stored outside the product history.
      const order = ticket.finalVerifier ? ['worktree', 'launch', 'agent', 'receipt'] : Object.keys(stages)
      const live = ['RUNNING', 'SUBMITTED', 'PUBLISHING'].includes(ticket.status)
      // A merge-train car is at the verify step while its train checks.
      const phase = ticket.livePhase?.stage
      const at = phase === 'train' || phase === 'worker' ? 'verify' : phase
      const current = live ? order.indexOf(at) : -1
      const cleaning = ticket.status === 'INTEGRATED' && phase === 'cleanup'
      return order.map((stage, i) => [
        stage,
        stage === 'cleanup'
          ? cleaning
            ? 'current'
            : ticket.cleanup === 'cleaned'
              ? 'done'
              : ticket.cleanup === 'skipped'
                ? 'skipped'
                : 'todo'
          : ticket.status === 'INTEGRATED' || i < current
            ? 'done'
            : i === current
              ? 'current'
              : 'todo',
      ])
    }

    // A read-only ticket has no merge lane: snapshot, run, done.
    const readOnlySteps = { snapshot: ['准备快照', '准备只读快照'], agent: ['执行中', '子会话执行中'], done: ['已完成', '报告已保存'] }
    function readOnlyStepStates(ticket) {
      const phase = ticket.livePhase?.stage
      const current = ticket.status === 'INTEGRATED' ? 3
        : ticket.status === 'RUNNING' ? (phase === 'agent' || phase === 'receipt' ? 1 : 0) : -1
      return Object.keys(readOnlySteps).map((stage, i) => [stage, i < current ? 'done' : i === current ? 'current' : 'todo'])
    }

    // "已清理 N 张 / 跳过 M 张（原因类别：工单…）", or null before any cleanup result.
    // Only the reason's category is shown here: full reasons carry file lists and
    // paths, and one per ticket floods the overview. Each ticket's cleanup step keeps it.
    function cleanupSummary(tickets) {
      const cleaned = tickets.filter((t) => t.cleanup === 'cleaned').length
      const skipped = tickets.filter((t) => t.cleanup === 'skipped')
      if (!cleaned && !skipped.length) return null
      const groups = new Map()
      for (const t of skipped) {
        const kind = (t.cleanupReason || '未说明').split(/ \(|: /)[0].slice(0, 80)
        groups.set(kind, [...(groups.get(kind) ?? []), t.id])
      }
      const shown = 6
      const reasons = [...groups]
        .map(([kind, ids]) => kind + '：' + ids.slice(0, shown).join('、') + (ids.length > shown ? ' 等 ' + ids.length + ' 张' : ''))
        .join('；')
      return (
        '已清理 ' +
        cleaned +
        ' 张 / 跳过 ' +
        skipped.length +
        ' 张' +
        (reasons ? '（' + reasons + '；详情见各工单的清理步）' : '')
      )
    }

    function TicketDetail({ ticket, view, tickets, open, member, supersession }) {
      const downstream = tickets.filter((t) => t.dependsOn.includes(ticket.id)).map((t) => t.id)
      const chat = chatButton(ticket, open)
      const life = ticket.workerLifecycle
      const inactive = life?.softTimeoutReason === 'inactivity' && life.softTimeoutAt != null &&
        (life.lastActivityAt == null || life.lastActivityAt <= life.softTimeoutAt)
      const stageWaiting = ticket.livePhase?.queuedForCheck || ticket.blocker === 'check-capacity' ||
        (ticket.livePhase?.stage === 'agent' && (inactive || life?.stopRequestedAt != null ||
          ticket.blocker === 'stop-unconfirmed'))
      const pendingQuestion = ticket.mailbox?.some((thread) =>
        thread.status === 'pending' && thread.sender?.ticketId === ticket.id)
      const planner = !supersession && failedStatuses.includes(ticket.status) && tickets.find((t) =>
        ['PENDING', 'RUNNING', 'SUBMITTED', 'PUBLISHING'].includes(t.status) && t.supersedes?.includes(ticket.id))
      const upstream = ticket.dependsOn.length
        ? '上游 ' +
          ticket.dependsOn.join('、') +
          (view.missing.length ? ' · 等待 ' + view.missing.join('、') : ticket.finalVerifier ? ' · 均已处理' : ' · 均已集成')
        : '无上游工单'
      return h(
        'section',
        { className: 'dtd-card dtd-detail', 'data-dag-detail': ticket.id, tabIndex: -1, 'aria-label': '工单 ' + ticket.id },
        h(
          'div',
          { className: 'dtd-run-head' },
          h('strong', null, ticket.id),
          ticket.title && ticket.title !== ticket.id && h('span', null, ticket.title),
          h('span', { className: 'dtd-badge ' + view.tone, 'data-dag-wait': view.wait?.kind }, view.label),
        ),
        h('p', null, upstream),
        supersession && h('p', null, '替代工单：' + supersession.replacementId +
          (supersession.mode === 'auto' ? '（自动）' : '') + ' · ' + supersession.reason),
        ticket.supersedes?.length > 0 && h('p', null,
          (ticket.status === 'INTEGRATED' ? '已声明替代：' : '计划替代：') + ticket.supersedes.join('、')),
        planner && h('p', null, '已有替代工单：' + planner.id + '（集成后自动替代）'),
        view.receipt && h('details', { 'data-dag-receipt': ticket.id },
          h('summary', null, '验收依据 · ', h('code', { title: view.receipt.candidateSha }, view.receipt.candidateSha.slice(0, 12))),
          ...view.receipt.results.map((item, index) =>
            h('p', { key: index }, item.status + ' · ' + item.criterion + '：' + item.evidence))),
        h(DispatchEvidence, { ticket }),
        ticket.agent &&
          h('p', { className: 'dtd-hint' }, memberTag(member), ' · ' +
            (ticket.effectiveRoute?.model ? routeLabelFor(ticket.effectiveRoute) : ticket.model || '宿主默认模型')),
        ticket.approvedRoute && h('p', { className: 'dtd-hint', 'data-dag-approved-route': ticket.id },
          '批准模型：' + routeLabelFor(ticket.approvedRoute)),
        ticket.effectiveRoute?.model && h('p', { className: 'dtd-hint', 'data-dag-effective-route': ticket.id },
          '实际执行：' + routeLabelFor(ticket.effectiveRoute)),
        ticket.routeHistory?.length > 0 && h(
          'details', { 'data-dag-route-history': ticket.id },
          h('summary', null, '模型执行记录 · 第 ' + ticket.attempt + ' 次尝试'),
          h('ol', null, ...ticket.routeHistory.map((entry) => h(
            'li', { key: entry.eventId },
            (entry.phase === 'initial' ? '启动：' : '切换：') +
              (entry.from?.model ? routeLabelFor(entry.from) + ' → ' : '') + routeLabelFor(entry.route),
            entry.reason && h('p', { className: 'dtd-hint' }, '原因：' + entry.reason),
            entry.skipped?.length > 0 && h('p', { className: 'dtd-hint' },
              '启动时跳过：' + entry.skipped.map((item) => routeLabelFor(item) + '（' + item.reason + '）').join('；')),
          ))),
        ),
        view.readOnly && h('p', { className: 'dtd-hint', 'data-dag-readonly': ticket.kind },
          view.readOnly + '工单 · 只读检出（无分支），不提交代码' + (ticket.baseSha ? ' · 审查基线 ' + ticket.baseSha : '')),
        h(
          'ol',
          { className: 'dtd-steps', 'aria-label': '工单阶段', 'data-dag-steps': view.readOnly ? 'readonly' : undefined },
          ...(view.readOnly ? readOnlyStepStates(ticket) : stepStates(ticket)).map(([stage, state]) =>
            h(
              'li',
              {
                key: stage,
                'data-dag-step': stage,
                'data-state': state,
                'data-stage-motion': state === 'current' ? (stageWaiting ? 'static' : 'active') : undefined,
                'aria-current': state === 'current' ? 'step' : undefined,
                title: view.readOnly
                  ? readOnlySteps[stage][1]
                  : stage === 'cleanup' && state === 'skipped'
                    ? stages[stage] + ' · 已跳过：' + (ticket.cleanupReason || '未说明')
                    : stages[stage],
              },
              state === 'current' &&
                h('span', { className: 'dtd-stage-sweep', 'aria-hidden': true }),
              view.readOnly ? readOnlySteps[stage][0] : stepLabels[stage],
            ),
          ),
        ),
        h(
          'p',
          { className: 'dtd-hint' },
          (downstream.length ? '解锁 ' + downstream.join('、') : '无下游工单') +
            (ticket.attempt > 1 ? ' · 第 ' + ticket.attempt + ' 次尝试' : ''),
        ),
        ticket.message && failedStatuses.includes(ticket.status) && h('p', { className: 'dtd-alert' }, ticket.message),
        view.outcome && h(
          'p',
          { className: failedStatuses.includes(ticket.status) ? 'dtd-alert' : 'dtd-hint', 'data-dag-outcome': view.outcome.outcome ?? '' },
          [view.outcome.declared && '成员声明：' + view.outcome.declared,
            view.outcome.reason && (failedStatuses.includes(ticket.status) ? '原因：' : '摘要：') + view.outcome.reason].filter(Boolean).join(' · '),
        ),
        (ticket.workerReport || ticket.previousWorkerReports?.length > 0) &&
          h(
            'section',
            { 'data-dag-worker-report': ticket.id, 'aria-label': '工单交接报告' },
            h('p', { className: 'dtd-hint' }, '成员自述，仅供交接参考；提交和验收由插件独立核对。'),
            ...[ticket.workerReport, ...(ticket.previousWorkerReports ?? [])].filter(Boolean).map((report) =>
              h(
                'details',
                { key: report.childId + ':' + report.sourceSha },
                h('summary', null,
                  (report === ticket.workerReport ? (report.sourceSha ? '本次提交报告' : '本次结束报告') : '历史尝试报告') +
                  ' · 第 ' + report.attempt + ' 次尝试' + (report.outcome ? ' · ' + (outcomeLabels[report.outcome] ?? report.outcome) : '')),
                h('p', { className: 'dtd-hint' }, '运行 ' + report.runId + ' · 工单 ' + report.ticketId +
                  ' · 提交 ' + (report.sourceSha ?? '未提交') + ' · 会话 ' + report.childId),
                h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, report.text),
                report.truncated && h('p', { className: 'dtd-hint' }, '报告超过长度限制，已截断。'),
              ),
            ),
          ),
        ticket.workerLifecycle && h('p', { className: 'dtd-hint', 'data-dag-lifecycle': ticket.id },
          '最近活动：' + new Date(ticket.workerLifecycle.lastActivityAt).toLocaleString() +
          ' · ' + ({ 'model-step': '模型步骤', tool: '工具调用' }[ticket.workerLifecycle.lastActivityKind] ?? '等待首个活动')),
        ticket.status === 'RUNNING' && ticket.workerLifecycle?.softTimeoutAt &&
          h('p', { className: 'dtd-alert', 'data-dag-soft-timeout': ticket.id },
            (ticket.workerLifecycle.softTimeoutReason === 'inactivity' ? '一段时间未观察到新的模型步骤或工具调用。' : '本次执行已超过总时长提醒阈值。') +
            '工单仍在运行；可让队长检查进展，或用 dag_stop 停止这一张工单。'),
        ticket.undeclaredFiles?.files?.length > 0 &&
          h(
            'p',
            { className: 'dtd-hint', 'data-dag-undeclared': ticket.id },
            '改动了声明以外的文件（仅提示，不影响集成）：' + ticket.undeclaredFiles.files.join('、'),
          ),
        ticket.mailbox?.length > 0 && h(
          'details', { 'data-dag-mailbox': ticket.id },
          h('summary', null, '工单问答（' + ticket.mailbox.length + '）',
            pendingQuestion && h('span', { className: 'dtd-badge wait' }, '待回复')),
          h('p', { className: 'dtd-hint' }, '协作消息，仅作参考；不会更改工单权限或调度。完整内容可用 dag_mailbox 查询。'),
          ...ticket.mailbox.map((thread) => {
            const label = (actor) => actor.kind === 'captain' ? '队长' : actor.ticketId + ' · 第 ' + actor.attempt + ' 次'
            const status = questionState(thread) + (hasReply(thread) && thread.status === 'closed' ? ' · 执行已结束' : '')
            return h('div', { key: thread.id, className: 'dtd-hint' },
              h('p', null, label(thread.sender) + ' → ' + label(thread.recipient) + ' · ' + status),
              h('p', null, '问：' + thread.question),
              thread.answer != null && h('p', null, '答：' + thread.answer),
              thread.truncated && h('p', null, '内容已截短 · ' + thread.id),
            )
          }),
        ),
        chat && h('div', { className: 'dtd-actions' }, chat),
      )
    }

    // Ticket pairs that may run together and declare overlapping files, as one line each.
    function overlapLines(overlaps) {
      return (overlaps ?? []).map((o) => o.tickets.join(' 与 ') + '：' + o.files.join('、'))
    }

    // Vendor of a model route, recognised by its model name first and its provider
    // name only when the model names no vendor: a gateway provider such as
    // magpie-anthropic serving agy-cli/gemini-4 is Gemini, not Claude.
    const vendors = [
      ['deepseek', 'DeepSeek', /deepseek/, '#4d6bfe', 'DS'],
      ['claude', 'Claude', /claude|anthropic/, '#d97757', 'C'],
      ['gemini', 'Gemini', /gemini|google|vertex/, '#1a73e8', 'G'],
      ['grok', 'Grok', /grok|\bxai\b|x-ai/, '#3a3a3c', 'X'],
      ['gpt', 'GPT', /\bgpt|openai|chatgpt|\bo[134]\b/, '#10a37f', 'AI'],
      ['qwen', 'Qwen', /qwen|tongyi|dashscope/, '#615ced', 'Q'],
      ['kimi', 'Kimi', /kimi|moonshot/, '#16191d', 'K'],
      ['glm', 'GLM', /glm|zhipu/, '#3b5bdb', 'GL'],
    ]
    const genericVendor = ['generic', '通用模型', null, '#6b7280', '?']
    function vendorOf(provider, model) {
      if (!model) return genericVendor
      const match = (name) => vendors.find(([, , pattern]) => pattern.test(name.toLowerCase()))
      return match(model) || match(provider || '') || genericVendor
    }

    // Official vendor icons from lobehub/lobe-icons (MIT, @lobehub/icons-static-svg@1.102.0),
    // each a list of [d, fill, fill-rule] paths on a 24-unit grid. A numeric fill
    // names a Gemini gradient; iconInk stands in for the icons' currentColor.
    const iconInk = '#1f1f1f'
    const geminiStar =
      'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z'
    const vendorIcons = {
      deepseek: [
        ['M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z', '#4D6BFE'],
      ],
      claude: [
        ['M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z', '#D97757', 'nonzero'],
      ],
      gemini: [
        [geminiStar, '#3186FF'],
        [geminiStar, 0],
        [geminiStar, 1],
        [geminiStar, 2],
      ],
      grok: [
        ['M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815', iconInk, 'evenodd'],
      ],
      gpt: [
        ['M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z', iconInk, 'evenodd'],
      ],
      qwen: [
        ['M19.713 2.825h-5.907c0-.251-.066-.503-.196-.728L12.819.728A1.46 1.46 0 0 0 11.559 0h-1.58c-.52 0-1 .275-1.26.728l-2.42 4.19a1.45 1.45 0 0 0 0 1.453l.791 1.37c.26.448.74.727 1.26.727h11.36c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-.79-1.37a1.46 1.46 0 0 0-1.26-.728zM.195 9.905l2.951 5.115a1.46 1.46 0 0 0-.531.531l-.791 1.37a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h4.84c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451L5.086 7.083a1.46 1.46 0 0 0-1.26-.728h-1.58c-.52 0-1 .276-1.26.728l-.79 1.37a1.45 1.45 0 0 0 0 1.452m15.888 13.367 2.951-5.115c.217.125.469.196.728.196h1.582c.52 0 1-.275 1.26-.728l.79-1.37a1.45 1.45 0 0 0 0-1.451l-2.42-4.191a1.46 1.46 0 0 0-1.259-.728h-1.582c-.52 0-1 .276-1.259.728l-5.678 9.838a1.45 1.45 0 0 0 0 1.452l.79 1.37c.26.448.74.727 1.26.727h1.582c.52 0 1-.275 1.26-.728z', '#082dff'],
      ],
      kimi: [
        ['M21.846 0a1.923 1.923 0 110 3.846H20.15a.226.226 0 01-.227-.226V1.923C19.923.861 20.784 0 21.846 0z', '#1783FF'],
        ['M11.065 11.199l7.257-7.2c.137-.136.06-.41-.116-.41H14.3a.164.164 0 00-.117.051l-7.82 7.756c-.122.12-.302.013-.302-.179V3.82c0-.127-.083-.23-.185-.23H3.186c-.103 0-.186.103-.186.23V19.77c0 .128.083.23.186.23h2.69c.103 0 .186-.102.186-.23v-3.25c0-.069.025-.135.069-.178l2.424-2.406a.158.158 0 01.205-.023l6.484 4.772a7.677 7.677 0 003.453 1.283c.108.012.2-.095.2-.23v-3.06c0-.117-.07-.212-.164-.227a5.028 5.028 0 01-2.027-.807l-5.613-4.064c-.117-.078-.132-.279-.028-.381z', iconInk],
      ],
      glm: [
        ['M11.991 23.503a.24.24 0 00-.244.248.24.24 0 00.244.249.24.24 0 00.245-.249.24.24 0 00-.22-.247l-.025-.001zM9.671 5.365a1.697 1.697 0 011.099 2.132l-.071.172-.016.04-.018.054c-.07.16-.104.32-.104.498-.035.71.47 1.279 1.186 1.314h.366c1.309.053 2.338 1.173 2.286 2.523-.052 1.332-1.152 2.38-2.478 2.327h-.174c-.715.018-1.274.64-1.239 1.368 0 .124.018.23.053.337.209.373.54.658.96.8.75.23 1.517-.125 1.9-.782l.018-.035c.402-.64 1.17-.96 1.92-.711.854.284 1.378 1.226 1.099 2.167a1.661 1.661 0 01-2.077 1.102 1.711 1.711 0 01-.907-.711l-.017-.035c-.2-.323-.463-.58-.851-.711l-.056-.018a1.646 1.646 0 00-1.954.746 1.66 1.66 0 01-1.065.764 1.677 1.677 0 01-1.989-1.279c-.209-.906.332-1.83 1.257-2.043a1.51 1.51 0 01.296-.035h.018c.68-.071 1.151-.622 1.116-1.333a1.307 1.307 0 00-.227-.693 2.515 2.515 0 01-.366-1.403 2.39 2.39 0 01.366-1.208c.14-.195.21-.444.227-.693.018-.71-.506-1.261-1.186-1.332l-.07-.018a1.43 1.43 0 01-.299-.07l-.05-.019a1.7 1.7 0 01-1.047-2.114 1.68 1.68 0 012.094-1.101zm-5.575 10.11c.26-.264.639-.367.994-.27.355.096.633.379.728.74.095.362-.007.748-.267 1.013-.402.41-1.053.41-1.455 0a1.062 1.062 0 010-1.482zm14.845-.294c.359-.09.738.024.992.297.254.274.344.665.237 1.025-.107.36-.396.634-.756.718-.551.128-1.1-.22-1.23-.781a1.05 1.05 0 01.757-1.26zm-.064-4.39c.314.32.49.753.49 1.206 0 .452-.176.886-.49 1.206-.315.32-.74.5-1.185.5-.444 0-.87-.18-1.184-.5a1.727 1.727 0 010-2.412 1.654 1.654 0 012.369 0zm-11.243.163c.364.484.447 1.128.218 1.691a1.665 1.665 0 01-2.188.923c-.855-.36-1.26-1.358-.907-2.228a1.68 1.68 0 011.33-1.038c.593-.08 1.183.169 1.547.652zm11.545-4.221c.368 0 .708.2.892.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.892.524c-.568 0-1.03-.47-1.03-1.048 0-.579.462-1.048 1.03-1.048zm-14.358 0c.368 0 .707.2.891.524.184.324.184.724 0 1.048a1.026 1.026 0 01-.891.524c-.569 0-1.03-.47-1.03-1.048 0-.579.461-1.048 1.03-1.048zm10.031-1.475c.925 0 1.675.764 1.675 1.706s-.75 1.705-1.675 1.705-1.674-.763-1.674-1.705c0-.942.75-1.706 1.674-1.706zm-2.626-.684c.362-.082.653-.356.761-.718a1.062 1.062 0 00-.238-1.028 1.017 1.017 0 00-.996-.294c-.547.14-.881.7-.752 1.257.13.558.675.907 1.225.783zm0 16.876c.359-.087.644-.36.75-.72a1.062 1.062 0 00-.237-1.019 1.018 1.018 0 00-.985-.301 1.037 1.037 0 00-.762.717c-.108.361-.017.754.239 1.028.245.263.606.377.953.305l.043-.01zM17.19 3.5a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64a.631.631 0 00-.628.64c0 .355.28.64.628.64zm-10.38 0a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64a.631.631 0 00-.628.64c0 .355.279.64.628.64zm-5.182 7.852a.631.631 0 00-.628.64c0 .354.28.639.628.639a.63.63 0 00.627-.606l.001-.034a.62.62 0 00-.628-.64zm5.182 9.13a.631.631 0 00-.628.64c0 .355.279.64.628.64a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm10.38.018a.631.631 0 00-.628.64c0 .355.28.64.628.64a.631.631 0 00.628-.64c0-.355-.279-.64-.628-.64zm5.182-9.148a.631.631 0 00-.628.64c0 .354.279.639.628.639a.631.631 0 00.628-.64c0-.355-.28-.64-.628-.64zm-.384-4.992a.24.24 0 00.244-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249c0 .142.122.249.244.249zM11.991.497a.24.24 0 00.245-.248A.24.24 0 0011.99 0a.24.24 0 00-.244.249c0 .133.108.236.223.247l.021.001zM2.011 6.36a.24.24 0 00.245-.249.24.24 0 00-.244-.249.24.24 0 00-.244.249.24.24 0 00.244.249zm0 11.263a.24.24 0 00-.243.248.24.24 0 00.244.249.24.24 0 00.244-.249.252.252 0 00-.244-.248zm19.995-.018a.24.24 0 00-.245.248.24.24 0 00.245.25.24.24 0 00.244-.25.252.252 0 00-.244-.248z', '#3859FF', 'nonzero'],
      ],
    }

    // Gemini's colour washes; each icon instance gets its own ids (see VendorIcon).
    const geminiGradients = [
      ['7', '11', '15.5', '12', '#08B962', '1'],
      ['8', '11.5', '5.5', '11', '#F94543', '1'],
      ['3.5', '17.5', '13.5', '12', '#FABC12', '.46'],
    ]
    let gradientSeq = 0

    // A vendor's official icon (lobehub/lobe-icons, MIT) on its 24-unit grid,
    // drawn at (x, y) with the given size inside an enclosing svg.
    function VendorIcon({ id, x, y, size }) {
      const seq = useRef(null)
      if (seq.current === null) seq.current = ++gradientSeq
      const gradient = (i) => 'dtd-gemini-' + seq.current + '-' + i
      return h(
        'svg',
        { x, y, width: size, height: size, viewBox: '0 0 24 24', 'data-dag-vendor-icon': id },
        id === 'gemini' &&
          h(
            'defs',
            null,
            geminiGradients.map(([x1, x2, y1, y2, color, end], i) =>
              h(
                'linearGradient',
                { key: i, id: gradient(i), gradientUnits: 'userSpaceOnUse', x1, x2, y1, y2 },
                h('stop', { stopColor: color }),
                h('stop', { offset: end, stopColor: color, stopOpacity: 0 }),
              ),
            ),
          ),
        vendorIcons[id].map(([d, fill, fillRule], i) =>
          h('path', { key: i, d, fill: typeof fill === 'number' ? 'url(#' + gradient(fill) + ')' : fill, fillRule }),
        ),
      )
    }

    // A recognised vendor shows its official icon on a light disc, which keeps
    // colour icons legible in either theme. With color it is a plan-review
    // member: the disc is ringed in the member colour, and a member on the host
    // default shows the captain's vendor. An unknown model keeps a plain figure:
    // in the member colour for a member, else the grey ? figure.
    function Avatar({ route, captain, size = 28, color: memberColor, tag: showTag = true }) {
      const own = vendorOf(route?.provider, route?.model)
      const [id, name, , vendorColor, tag] =
        memberColor && route && !route.model ? vendorOf(captain?.provider, captain?.model) : own
      const color = memberColor ?? vendorColor
      const figure = (fill) => [
        h('circle', { key: 'b', cx: 16, cy: 16, r: 16, fill }),
        h('circle', { key: 'h', cx: 16, cy: 12.5, r: 5.5, fill: '#fff', fillOpacity: 0.92 }),
        h('path', { key: 's', d: 'M6.5 27.5c1.3-5.8 5.1-8.8 9.5-8.8s8.2 3 9.5 8.8z', fill: '#fff', fillOpacity: 0.92 }),
      ]
      const disc = h('circle', {
        key: 'd',
        cx: 16,
        cy: 16,
        r: memberColor ? 15 : 15.5,
        fill: '#fff',
        stroke: memberColor ?? '#d4d4d8',
        strokeWidth: memberColor ? 2 : 1,
      })
      const known = id !== 'generic'
      return h(
        'span',
        {
          className: 'dtd-avatar',
          'data-dag-avatar': known ? id : memberColor ? 'member' : id,
          'data-dag-color': color,
          title: known || !memberColor ? name : undefined,
          style: { width: size, height: size },
        },
        h(
          'svg',
          { viewBox: '0 0 32 32', width: size, height: size, 'aria-hidden': true },
          known ? [disc, h(VendorIcon, { key: 'i', id, x: 6, y: 6, size: 20 })] : figure(color),
        ),
        !memberColor && !known && showTag && h('span', { className: 'dtd-avatar-tag', style: { background: color } }, tag),
      )
    }

    // Short display name of a route: the catalog name, else the last path segment.
    function routeName(route, catalog) {
      if (!route?.model) return ''
      const known = catalog?.providers?.find((p) => p.id === route.provider)?.models.find((m) => m.id === route.model)
      return known?.name ?? route.model.split('/').pop()
    }

    // Plan-review member colours, assigned by a stable member order.
    const memberColors = ['#6d8cf5', '#3fbf8a', '#b07ce8', '#f0a04b', '#e8697a', '#41b6c9', '#c9a227', '#8a94a6']
    // Shared by the plan review and the progress board. Presets saved before
    // display names existed fall back to the built-in name; '' is the default worker.
    const memberName = (id, presets) =>
      id ? presets?.find((p) => p.id === id)?.name || builtinAgents[id]?.name || id : '默认成员'
    // ids is every possible owner in a stable order, which fixes each member colour.
    const memberColor = (ids, id) => memberColors[Math.max(0, ids.indexOf(id)) % memberColors.length]
    const routeFields = (r) => ({
      provider: r?.provider ?? '',
      model: r?.model ?? '',
      reasoningEffort: r?.reasoningEffort ?? '',
    })

    // Header picker for checked members. It starts on a "修改模型" placeholder, so
    // nothing changes until a model is picked; effort follows the picked model.
    function BulkPicker({ bulk, catalog, disabled, onModel, onEffort }) {
      const providers = catalog?.providers ?? []
      const known = bulk && providers.find((p) => p.id === bulk.provider)?.models.find((m) => m.id === bulk.model)
      const efforts = known?.efforts ?? []
      return h(
        'div',
        { className: 'dtd-route' },
        h(SearchableModelSelect, {
          label: '批量修改模型', catalog, disabled,
          current: bulk ? routeKey(bulk.provider, bulk.model) : '__pick',
          currentLabel: bulk ? routeLabelFor({ ...bulk, reasoningEffort: '' }, catalog, '宿主默认') : '修改模型',
          onSelect: (value) => {
            const [provider, model] = value ? JSON.parse(value) : ['', '']
            onModel(provider, model)
          },
        }),
        h(
          'select',
          {
            'aria-label': '批量修改思考强度',
            value: bulk?.effortSet ? bulk.reasoningEffort : '__pick',
            disabled: disabled || !efforts.length,
            onChange: (e) => e.target.value !== '__pick' && onEffort(e.target.value),
          },
          h('option', { value: '__pick', disabled: true }, '思考强度'),
          h('option', { value: '' }, '模型默认'),
          ...efforts.map((x) => h('option', { key: x.id, value: x.id }, x.name)),
        ),
      )
    }

    // Focus the conversation composer so the user can tell the captain what to change.
    function backToChat() {
      if (typeof document === 'undefined') return
      document
        .querySelector('[data-composer-card] [contenteditable="true"][role="textbox"], [data-composer-card] textarea')
        ?.focus()
    }

    // One argument per token, so the reader sees the argv the check runs. Plain
    // tokens are literal; anything else is a quoted JSON string with every
    // invisible character escaped, which keeps "", "a b" and "a\nb" apart.
    const invisible = /(?! )[\p{C}\p{Z}]/gu
    const escapeInvisible = (c) => {
      const code = c.codePointAt(0)
      return code > 0xffff ? '\\u{' + code.toString(16) + '}' : '\\u' + code.toString(16).padStart(4, '0')
    }
    const argvText = (argv) =>
      argv
        .map((arg) =>
          /^[\p{L}\p{N}_@%+=:,./-]+$/u.test(arg) ? arg : JSON.stringify(arg).replace(invisible, escapeInvisible),
        )
        .join(' ')

    // Preset limits are shared across model overrides. Editing an owner or
    // the run limit must immediately update the estimate shown for approval.
    function planSummary(run, owners, workers, checkRows) {
      const verifiers = run.tickets.filter((t) => t.finalVerifier)
      const counts = new Map()
      for (const t of verifiers) counts.set(owners[t.id], (counts.get(owners[t.id]) ?? 0) + 1)
      let slots = 0
      for (const [id, n] of counts) {
        const cap = run.presets?.find((p) => p.id === id)?.maxConcurrent
        slots += cap > 0 ? Math.min(n, cap) : n
      }
      const limit = Math.min(slots, run.hostMaxWorkers ?? 32, Math.max(1, Math.floor(Number(workers)) || 1))
      const checkIds = new Set(run.tickets.flatMap((t) => t.verify ?? []))
      const active = checkRows.filter((row) => row.users.length)
      const commands = active.reduce((n, row) => n + row.commands.length, 0)
      const checks = checkIds.size > active.length ? '自动检查 ' + checkIds.size + ' 项（命令待核对）'
        : commands ? '自动命令 ' + commands + ' 条' : '自动命令 0 条（未配置）'
      const decision = run.finalVerification
      const acceptance = decision?.state === 'skipped' ? '跳过独立验收：' + decision.reason
        : verifiers.length ? '最终验收 ' + verifiers.length + ' 人（最多并发 ' + limit + '）'
        : '未安排独立验收'
      return '实现 ' + (run.tickets.length - verifiers.length) + ' 票 → ' + acceptance + '｜' +
        checks + '｜' + (run.reviewGate || run.runReview ? '需人工签收' : '无需人工签收')
    }

    // A staged run waits for the user. Members are the presets that own tasks:
    // each member supplies defaults; work orders may override them independently. Approve starts dispatch; discard cancels the plan.
    // PlanReview owns the choice; override is null while the plan's own mode applies.
    function PlanDeliveryBlock({ plannedMode, override, prProvider, defaultPrProvider, baseRef, disabled, onChange }) {
      const labelOf = (options, id) => options.find(([key]) => key === id)?.[1] ?? id
      return h(
        'section',
        { className: 'dtd-block dtd-plan-delivery', 'aria-label': '完成后交付', 'data-dag-plan-delivery': '' },
        h('h4', null, '完成后交付'),
        h(
          'select',
          {
            'aria-label': '本轮完成后交付方式',
            value: override ?? plannedMode,
            disabled,
            onChange: (e) => onChange(e.target.value),
          },
          ...deliveryModes.map(([id, label]) => h('option', { key: id, value: id }, label)),
        ),
        h(
          'p',
          { className: 'dtd-hint' },
          '目标基线：' + (baseRef || 'main') + '。可在本次启动前临时覆盖插件默认设置。',
        ),
        override !== null &&
          h('p', { className: 'dtd-hint', role: 'status', 'data-dag-delivery-override': '' },
            '已修改，仅本次生效；计划原值：' + labelOf(deliveryModes, plannedMode)),
        prProvider &&
          h('p', { className: 'dtd-hint', 'data-dag-pr-provider': prProvider },
            'PR / MR 平台：' + labelOf(prProviders, prProvider) +
              (!defaultPrProvider ? ''
                : prProvider === defaultPrProvider ? '，与插件默认一致'
                  : '，由本计划指定，与插件默认不同（默认：' + labelOf(prProviders, defaultPrProvider) + '）')),
      )
    }

    function PlanReview({ run, refresh }) {
      const [owners, setOwners] = useState(null)
      const [routes, setRoutes] = useState(null)
      const [catalog, reloadCatalog] = useModelCatalog()
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [confirmDiscard, setConfirmDiscard] = useState(false)
      // Members the header picker changes, the task row being edited, and the
      // header picker's last choice (null until a model is picked).
      const [checked, setChecked] = useState(() => new Set())
      const [expanded, setExpanded] = useState(null)
      const [bulk, setBulk] = useState(null)
      // The map node under the pointer or keyboard focus.
      const [hovered, setHovered] = useState(null)
      // The plan version the user started reviewing, and the ticket IDs it held.
      // Approval must echo this pinned revision, not whatever the 2-second poll
      // has since replaced it with; a poll that brings a new revision only
      // enables approval again after the user reconfirms the current plan.
      const [pinnedRevision, setPinnedRevision] = useState(run.revision)
      const [pinnedIds, setPinnedIds] = useState(() => run.tickets.map((t) => t.id))
      const [collapsedMembers, setCollapsedMembers] = useState(() => new Set())
      const [ticketRoutes, setTicketRoutes] = useState(() => new Map())
      const [effortNotice, setEffortNotice] = useState('')
      // Parallel Worker instances added here: the source ticket's task and template on another model.
      const [clones, setClones] = useState(() => [])
      const plannedDeliveryMode = deliveryModes.some(([id]) => id === run.deliveryConfig?.mode)
        ? run.deliveryConfig.mode
        : 'manual'
      // The user's delivery choice; null keeps following the plan across refreshes.
      const [deliveryModeOverride, setDeliveryModeOverride] = useState(null)
      // Why the last "添加并行模型" was refused: { id, message }.
      const [cloneError, setCloneError] = useState(null)
      const isMemberOpen = (id) => !(typeof collapsedMembers?.has === 'function' && collapsedMembers.has(id))
      const toggleMemberGroup = (id) => setCollapsedMembers((old) => {
        const next = new Set(typeof old?.has === 'function' ? old : [])
        if (!next.delete(id)) next.add(id)
        return next
      })
      const openMemberGroup = (id) => setCollapsedMembers((old) => {
        if (typeof old?.has !== 'function' || !old.has(id)) return old
        const next = new Set(old)
        next.delete(id)
        return next
      })
      const models = catalog?.error ? null : catalog
      const presets = run.presets ?? []
      const presetOf = (id) => presets.find((p) => p.id === id)
      const plannedOwners = Object.fromEntries(run.tickets.map((t) => [t.id, t.agent ?? '']))
      // Overlay only the user's actual owner edits on the current plan so
      // unedited and appended tickets keep following plan refreshes.
      const currentOwners = { ...plannedOwners, ...(owners ?? {}) }
      // Every possible owner, in a stable order that also fixes each member colour.
      const allIds = [
        ...new Set([...presets.map((p) => p.id), ...Object.values(plannedOwners), ...Object.values(currentOwners)]),
      ]
      const sameRoute = (a, b) => a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
      const hasRoute = (r) => Boolean(r && (r.provider || r.model || r.reasoningEffort))
      const plannedRoutes = Object.fromEntries(
        allIds.map((id) => {
          const fallback = routeFields(presetOf(id))
          const ownedPlanned = run.tickets.filter((t) => (t.agent ?? '') === id)
          if (!ownedPlanned.length) return [id, fallback]
          const routesOf = ownedPlanned.map((t) => (t.route ? routeFields(t.route) : fallback))
          const first = routesOf[0]
          const uniform = routesOf.every((r) => sameRoute(r, first))
          return [id, uniform ? first : fallback]
        }),
      )
      const plannedRouteOf = (id) => plannedRoutes[id] ?? routeFields(presetOf(id))
      const effortSupported = (provider, model, effort) => {
        if (!effort) return true
        if (!model) return false
        const known = models?.providers?.find((p) => p.id === provider)?.models.find((m) => m.id === model)
        return !known || known.efforts.some((e) => e.id === effort)
      }
      const patchRouteDelta = (prev, before, next) => {
        const modelChanged = next.provider !== before.provider || next.model !== before.model
        const effortChanged = next.reasoningEffort !== before.reasoningEffort
        if (!modelChanged && !effortChanged) return null
        const delta = { ...(prev ?? {}) }
        if (modelChanged) {
          delta.provider = next.provider
          delta.model = next.model
        }
        if (effortChanged) delta.reasoningEffort = next.reasoningEffort
        return delta
      }
      const resolveRoute = (id, map) => {
        const base = plannedRouteOf(id)
        const delta = map?.[id]
        if (!delta) return base
        const merged = { ...base, ...delta }
        return effortSupported(merged.provider, merged.model, merged.reasoningEffort)
          ? merged
          : { ...merged, reasoningEffort: '' }
      }
      const routeOf = (id) => resolveRoute(id, routes)
      const owned = (id) => run.tickets.filter((t) => currentOwners[t.id] === id)
      const manifestRoute = (t) => {
        const owner = plannedOwners[t.id]
        if (currentOwners[t.id] !== owner || !t.route) return null
        const planned = routeFields(t.route)
        if (!hasRoute(planned) || sameRoute(planned, plannedRouteOf(owner))) return null
        return planned
      }
      const ticketEdit = (t) => {
        const owner = currentOwners[t.id]
        const edit = ticketRoutes.get(t.id)
        if (edit?.owner === owner) {
          if (edit.fields === null) return null
          const manifest = edit.clearedManifest ? null : manifestRoute(t)
          return manifest ? { ...manifest, ...edit.fields } : edit.fields
        }
        return manifestRoute(t)
      }
      const ticketRoute = (t) => {
        const fields = ticketEdit(t)
        const route = { ...routeOf(currentOwners[t.id]), ...fields }
        const incompatible = Boolean(fields && !effortSupported(route.provider, route.model, route.reasoningEffort))
        return { route: incompatible ? { ...route, reasoningEffort: '' } : route, incompatible }
      }
      const dropTicketRoute = (id) => setTicketRoutes((old) => {
        if (!old.has(id)) return old
        const next = new Map(old)
        next.delete(id)
        return next
      })
      const resetTicketRoute = (t) => setTicketRoutes((old) => {
        const next = new Map(old)
        if (manifestRoute(t)) next.set(t.id, { owner: currentOwners[t.id], fields: null })
        else next.delete(t.id)
        return next
      })
      const changeTicketRoute = (t, fn) => {
        const owner = currentOwners[t.id]
        const before = ticketRoute(t).route
        const next = { ...before }
        fn(next)
        const modelChanged = next.provider !== before.provider || next.model !== before.model
        if (!modelChanged && next.reasoningEffort === before.reasoningEffort) return
        setTicketRoutes((old) => {
          const prev = old.get(t.id)
          const sameOwner = prev?.owner === owner
          const clearedManifest = Boolean(sameOwner && (prev.fields === null || prev.clearedManifest))
          const fields = patchRouteDelta(sameOwner ? prev.fields : null, before, next)
          if (!fields) return old
          return new Map(old).set(t.id, clearedManifest ? { owner, fields, clearedManifest: true } : { owner, fields })
        })
        setEffortNotice(modelChanged && before.reasoningEffort && !next.reasoningEffort
          ? t.id + '：新模型不支持原思考强度，已设为模型默认。' : '')
      }
      const memberIds = [...presets.map((p) => p.id), ...allIds.filter((id) => id && !presetOf(id)), ''].filter(
        (id) => owned(id).length,
      )
      const nameOf = (id) => memberName(id, presets)
      const colorOf = (id) => memberColor(allIds, id)
      const edges = run.tickets.reduce((n, t) => n + t.dependsOn.length, 0)
      const byId = new Map(run.tickets.map((t) => [t.id, t]))
      const rows = run.tickets.map((ticket) => ({ ticket, view: ticketView(ticket, byId, 'staged', run) }))
      // A clone whose source left the plan is dropped rather than sent.
      const clonesOf = (id) => clones.filter((c) => c.cloneOf === id)
      const liveClones = clones.filter((c) => byId.has(c.cloneOf))
      const nextCloneId = (sourceId, taken) => {
        for (let n = 2; ; n++) {
          const suffix = '-m' + n
          const maxBase = 80 - suffix.length
          if (maxBase < 1) throw new Error('无法为工单生成唯一并行实例 ID：' + sourceId)
          const id = sourceId.slice(0, maxBase) + suffix
          if (!validId(id)) throw new Error('无法为工单生成合法并行实例 ID：' + sourceId)
          if (!taken.has(id.toLowerCase())) return id
        }
      }
      // Approval copies each context input that names a source ticket once per
      // clone; the host refuses a ticket that ends up with more than 32.
      const maxContextInputs = 32
      const withClone = (t, list) => {
        for (const row of run.tickets) {
          const inputs = row.contextInputs?.inputs ?? []
          if (!inputs.some((input) => input.ticketId === t.id)) continue
          const total = inputs.reduce((n, input) =>
            n + 1 + list.filter((c) => c.cloneOf === input.ticketId).length + (input.ticketId === t.id ? 1 : 0), 0)
          if (total > maxContextInputs)
            throw new Error('再添加一个并行实例会让下游工单 ' + row.id + ' 的上下文输入达到 ' + total +
              ' 项，超过上限 ' + maxContextInputs + ' 项。请先移除其他并行实例，或回到对话精简它的 context_inputs。')
        }
        const taken = new Set([...run.tickets, ...list].map((x) => x.id.toLowerCase()))
        return [...list, { id: nextCloneId(t.id, taken), cloneOf: t.id, ...routeFields(ticketRoute(t).route) }]
      }
      const addClone = (t) => {
        // Check here so a refusal is shown; a throw inside the updater would break the render.
        try {
          withClone(t, clones)
        } catch (err) {
          setCloneError({ id: t.id, message: err.message || '无法添加并行实例，请重试。' })
          return
        }
        setCloneError(null)
        setClones((old) => {
          try {
            return withClone(t, old)
          } catch {
            return old
          }
        })
      }
      const changeClone = (id, fn) => setClones((old) => old.map((c) => {
        if (c.id !== id) return c
        const next = { ...c }
        fn(next)
        return next
      }))
      const removeClone = (id) => {
        setCloneError(null)
        setClones((old) => old.filter((c) => c.id !== id))
      }
      // Siblings already fanned out by the manifest (models) share fanoutFrom.
      const fanouts = new Map()
      for (const t of run.tickets) if (t.fanoutFrom) fanouts.set(t.fanoutFrom, [...(fanouts.get(t.fanoutFrom) ?? []), t.id])
      const parallelCount = liveClones.length + [...fanouts.values()].reduce((n, ids) => n + ids.length, 0)
      // Every check the plan runs or later tickets may use, with its commands and the tasks that use it.
      const ownChecks = new Set(run.planChecks ?? [])
      const checkRows = Object.entries(run.checks ?? {}).map(([id, commands]) => ({
        id,
        commands,
        own: ownChecks.has(id),
        users: run.tickets.filter((t) => (t.verify ?? []).includes(id)).map((t) => t.id),
      }))
      const unchecked = run.tickets.filter((t) => !t.finalVerifier && !(t.verify ?? []).length).map((t) => t.id)
      const changed = Boolean(
        (owners && Object.keys(owners).length) ||
        (routes && Object.keys(routes).length) ||
        ticketRoutes.size > 0 ||
        clones.length > 0 ||
        deliveryModeOverride !== null,
      )
      // A poll replaced the plan under review. Name the ticket difference when
      // it is cheap to compute; a change from preset or check edits has none.
      const planChanged = pinnedRevision !== run.revision
      const currentIds = run.tickets.map((t) => t.id)
      const addedIds = currentIds.filter((id) => !pinnedIds.includes(id))
      const removedIds = pinnedIds.filter((id) => !currentIds.includes(id))
      const planChangeSummary = [
        addedIds.length && '新增工单 ' + addedIds.join('、'),
        removedIds.length && '移除工单 ' + removedIds.join('、'),
      ]
        .filter(Boolean)
        .join('；')
      // Keep the owner/model edits keyed by ticket and member, so an appended
      // ticket picks up its planned owner and every existing edit survives.
      const reconfirm = () => {
        setPinnedRevision(run.revision)
        setPinnedIds(currentIds)
        setError('')
      }
      const checkedMembers = memberIds.filter((id) => checked.has(id))
      const allChecked = memberIds.length > 0 && checkedMembers.length === memberIds.length
      const toggle = (id) =>
        setChecked((old) => {
          const next = new Set(old)
          if (!next.delete(id)) next.add(id)
          return next
        })
      // A member row changes only that member's edited fields, leaving other
      // members and unedited fields free to follow plan refreshes.
      const changeRoute = (id, fn) => {
        const before = routeOf(id)
        const next = { ...before }
        fn(next)
        const modelChanged = next.provider !== before.provider || next.model !== before.model
        if (!modelChanged && next.reasoningEffort === before.reasoningEffort) return
        setRoutes((old) => {
          const delta = patchRouteDelta(old?.[id], before, next)
          return delta ? { ...(old ?? {}), [id]: delta } : old
        })
        setEffortNotice(before.reasoningEffort && !next.reasoningEffort && modelChanged
          ? nameOf(id) + '：新模型不支持原思考强度，已设为模型默认。' : '')
      }
      // The header picker writes only the edited fields to checked members.
      const bulkModel = (provider, model) => {
        setBulk({ provider, model, reasoningEffort: '', effortSet: false })
        setRoutes((old) => {
          const next = { ...(old ?? {}) }
          let touched = false
          for (const member of checkedMembers) {
            const before = resolveRoute(member, old)
            const delta = { ...(old?.[member] ?? {}), provider, model }
            if (!effortSupported(provider, model, before.reasoningEffort)) delta.reasoningEffort = ''
            next[member] = delta
            touched = true
          }
          return touched ? next : old
        })
      }
      const bulkEffort = (reasoningEffort) => {
        setBulk((old) => ({ ...old, reasoningEffort, effortSet: true }))
        // A checked member may run another model than the bulk pick; one that
        // lacks this effort uses its model default instead.
        const supports = (member, map) => {
          const { provider, model } = resolveRoute(member, map)
          return effortSupported(provider, model, reasoningEffort)
        }
        setRoutes((old) => {
          const next = { ...(old ?? {}) }
          let touched = false
          for (const member of checkedMembers) {
            next[member] = { ...(old?.[member] ?? {}), reasoningEffort: supports(member, old) ? reasoningEffort : '' }
            touched = true
          }
          return touched ? next : old
        })
        const clamped = checkedMembers.filter((member) => !supports(member, routes))
        setEffortNotice(clamped.length
          ? clamped.map(nameOf).join('、') + '：当前模型不支持所选思考强度，已设为模型默认。' : '')
      }
      const inFlight = useRef(false)
      async function send(body) {
        if (inFlight.current) return
        inFlight.current = true
        setBusy(true)
        setError('')
        try {
          const response = await fetch('api/agent-teams.approve', {
            method: 'POST',
            // The host refuses an approval without this header (CSRF guard).
            headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
            body: JSON.stringify({ key: run.key, ...body }),
          })
          if (!response.ok) {
            const raw = ((await response.text()) || '').trim()
            // The host marks the one refusal that means "the plan you reviewed
            // is stale" with a code; every other failure keeps its own message.
            let payload = null
            try {
              payload = raw ? JSON.parse(raw) : null
            } catch {
              payload = null
            }
            const detail = (payload && typeof payload === 'object' ? String(payload.message ?? '') : raw).trim()
            const code = payload && typeof payload === 'object' ? payload.code : undefined
            // Only a stale plan revision means "refresh and review the current
            // plan again". Keep the user's edits, show the current plan and
            // require a fresh confirmation before approval can send.
            if (response.status === 409 && body.action === 'approve' && code === 'stale-revision') {
              setError(
                '计划已更新，正在为你刷新。请核对最新的工单、验收命令与模型后再次确认。' +
                  (detail ? ' ' + detail : ''),
              )
              refresh()
              return
            }
            throw new Error(detail || 'HTTP ' + response.status)
          }
          // Stay locked until the next snapshot is in, so a second click
          // cannot fire before the plan leaves staged (or discard finishes).
          // A failed, rejected or timed-out refresh still unlocks, so the
          // buttons are not stuck, and the same timeout hint as a hung poll.
          try {
            await withFetchTimeout(refresh?.())
          } catch (err) {
            setError(refreshFailureMessage(err))
          }
        } catch (err) {
          setError(err.message || '操作失败，请重试。')
        } finally {
          inFlight.current = false
          setBusy(false)
        }
      }
      const approve = () => {
        const overrideOwners = new Set(run.tickets.filter(ticketEdit).map((t) => currentOwners[t.id]))
        send({
          action: 'approve',
          // Echo the plan version the user started reviewing, not the latest
          // polled one; the host refuses a different version with a 409 so
          // nothing unseen is started.
          revision: pinnedRevision,
          ...(deliveryModeOverride !== null && { deliveryMode: deliveryModeOverride }),
          // Each clone follows its source ticket and runs on its own model.
          choices: run.tickets.flatMap((t) => [
            { id: t.id, agent: currentOwners[t.id], ...ticketRoute(t).route },
            ...clonesOf(t.id).map((c) => ({ id: c.id, cloneOf: t.id, agent: currentOwners[t.id], ...routeFields(c) })),
          ]),
          ...(overrideOwners.size && { memberDefaults: [...overrideOwners].map((agent) => ({ agent, ...routeOf(agent) })) }),
        })
      }
      // A changed plan disables approval until the user reconfirms; discard
      // still uses the plain busy/attachment guard.
      const blocked = busy || run.attached === false
      const approveBlocked = blocked || planChanged
      return h(
        'section',
        { className: 'dtd-section dtd-review', 'data-dag-review': '', 'aria-label': '执行前计划审查' },
        h(
          'header',
          { className: 'dtd-review-head' },
          h('p', { className: 'dtd-run-name', 'data-dag-run-title': '' }, '工单 · ' + run.runId),
          h(
            'div',
            { className: 'dtd-review-title' },
            h('h3', null, '执行前计划审查'),
            h('span', { className: 'dtd-pill' }, '待确认'),
          ),
          h(
            'p',
            { className: 'dtd-hint' },
            memberIds.length + ' 名成员 · ' + run.tickets.length + ' 项任务 · ' + edges + ' 条依赖' +
              (parallelCount ? ' · ' + parallelCount + ' 个并行模型实例' : ''),
          ),
          h('p', { 'data-dag-plan-summary': '' }, planSummary(run, currentOwners, run.maxWorkers ?? run.hostMaxWorkers ?? 16, checkRows)),
          h('p', { className: 'dtd-hint', 'data-dag-integration': '' }, integrationText(run.integration)),
        ),
        planChanged &&
          h(
            'section',
            { className: 'dtd-block dtd-plan-changed', 'data-dag-plan-changed': '', role: 'alert' },
            h('h4', null, '计划已更新'),
            h(
              'p',
              { className: 'dtd-hint' },
              '你正在审查的计划在打开后发生了变化' +
                (planChangeSummary ? '（' + planChangeSummary + '）' : '') +
                '。你已修改的模型与负责人仍然保留；请核对最新的工单、验收命令与模型，然后确认这份最新计划。',
            ),
            h(
              'div',
              { className: 'dtd-actions' },
              button('确认最新计划', reconfirm, { className: 'dtd-primary', disabled: busy }),
            ),
          ),
        run.attached === false &&
          h('p', { className: 'dtd-alert', role: 'status' }, '这轮计划的队长对话当前未打开。请先打开发起它的对话，再在这里确认。'),
        ...catalogNotice(catalog, reloadCatalog, '仍可保留预设里的模型。'),
        h(
          'section',
          { className: 'dtd-block dtd-members-block', 'aria-label': 'Agent 模板与执行实例' },
          h(
            'div',
            { className: 'dtd-member-head' },
            h(
              'div',
              { className: 'dtd-member-id' },
              h('input', {
                type: 'checkbox',
                'aria-label': '全选成员',
                checked: allChecked,
                disabled: busy,
                onChange: (e) => setChecked(e.target.checked ? new Set(memberIds) : new Set()),
              }),
              h('h4', null, 'Agent 模板', checkedMembers.length > 0 && h('small', { className: 'dtd-hint' }, ' 已选 ' + checkedMembers.length)),
            ),
            h('span', { className: 'dtd-hint dtd-member-head-tasks' }, 'Worker 实例（工单）'),
            checkedMembers.length > 0
              ? h(BulkPicker, { bulk, catalog: models, disabled: busy, onModel: bulkModel, onEffort: bulkEffort })
              : [h('span', { key: 'm', className: 'dtd-hint' }, '模型'), h('span', { key: 'e', className: 'dtd-hint' }, '思考强度')],
          ),
          // The captain leads the list; its model is the conversation's and cannot change here.
          h(
            'div',
            { key: 'captain', className: 'dtd-member', 'data-dag-captain': '' },
            h(
              'div',
              { className: 'dtd-member-id' },
              h('span', { className: 'dtd-check-pad', 'aria-hidden': true }),
              h(Avatar, { route: run.captain, size: 28, tag: false }),
              h('span', { className: 'dtd-member-name' }, h('strong', null, '队长')),
            ),
            h('div', { className: 'dtd-member-col-tasks' }, h('span', { className: 'dtd-member-tasks' }, '拆解 · 派发 · 汇总')),
            h(
              'span',
              { className: 'dtd-member-captain-model', title: '队长使用当前对话的模型，这里不能修改' },
              routeName(run.captain, models) || '对话未打开，模型未知',
            ),
          ),
          h('p', { className: 'dtd-hint dtd-member-tip' }, '模板行设置本轮默认模型与思考强度；每张工单派工时创建一个 Worker 实例。展开后可逐个实例单独配置模型、改派模板、查看预计修改文件，或用「+ 添加并行模型」让同一工单再由另一个模型并行执行。'),
          effortNotice && h('p', { className: 'dtd-hint dtd-member-notice', role: 'status' }, effortNotice),
          ...memberIds.map((id) => {
            const tickets = owned(id)
            const edits = tickets.filter(ticketEdit).length
            const open = isMemberOpen(id)
            const template = routeOf(id)
            return h('div', { key: id || '-', className: 'dtd-member-group' }, h(
              'div',
              { className: 'dtd-member', 'data-dag-member': id },
              h(
                'div',
                { className: 'dtd-member-id' },
                h('input', {
                  type: 'checkbox',
                  'aria-label': '选择 ' + nameOf(id),
                  checked: checked.has(id),
                  disabled: busy,
                  onChange: () => toggle(id),
                }),
                h(Avatar, { route: template, captain: run.captain, color: colorOf(id), size: 28 }),
                h('span', { className: 'dtd-member-name' }, h('strong', null, nameOf(id))),
              ),
              h(
                'div',
                { className: 'dtd-member-col-tasks' },
                h('button', {
                  type: 'button', className: 'dtd-member-toggle', 'data-dag-member-tasks': '',
                  'aria-label': (open ? '收起 ' : '展开 ') + nameOf(id) + ' 的工单', 'aria-expanded': open,
                  title: tickets.map((t) => t.id).join('、'), onClick: () => toggleMemberGroup(id),
                }, (open ? '▾ ' : '▸ ') + tickets.length + ' 张' + (edits ? ' · ' + edits + ' 张单独' : '') +
                  (tickets.some((t) => clonesOf(t.id).length) ? ' · +' + tickets.reduce((n, t) => n + clonesOf(t.id).length, 0) + ' 并行' : '')),
              ),
              h(ModelPicker, {
                agent: { id, ...template },
                label: nameOf(id),
                catalog: models,
                bare: true,
                searchable: true,
                disabled: busy,
                effortLabel: '思考强度', preserveEffort: true,
                modify: (fn) => changeRoute(id, fn),
              }),
            ), open && h('div', { className: 'dtd-member-overrides', role: 'group', 'aria-label': nameOf(id) + ' 的工单' },
              ...tickets.map((t) => {
                const owner = currentOwners[t.id]
                const fields = ticketEdit(t)
                const { route, incompatible } = ticketRoute(t)
                const modelOverridden = Boolean(fields && (route.provider !== template.provider || route.model !== template.model))
                const effortOverridden = Boolean(fields && route.reasoningEffort !== template.reasoningEffort)
                const files = t.files ?? []
                const detailOpen = expanded === t.id && files.length > 0
                const kind = effectiveKind(t, owner ?? t.agent)
                const readOnly = readOnlyKind({ kind })
                return h('div', { key: t.id, className: 'dtd-ticket-item', 'data-dag-task': t.id, 'data-dag-ticket-route': t.id },
                  h('div', {
                    className: 'dtd-ticket-route',
                    'data-overridden': Boolean(fields),
                    'data-model-overridden': modelOverridden,
                    'data-effort-overridden': effortOverridden,
                  },
                    h('div', { className: 'dtd-ticket-route-main' },
                      h('span', { className: 'dtd-tree-elbow', 'aria-hidden': true }),
                      h('span', { className: 'dtd-chip dtd-chip-sm' }, t.id),
                      h('div', { className: 'dtd-ticket-title-wrap' },
                        t.title && t.title !== t.id && h('span', { className: 'dtd-ticket-label', title: t.title }, t.title),
                        appendedTag(t),
                        fields && h('span', { className: 'dtd-override-badge' },
                          h('span', { className: 'dtd-override-dot', 'aria-hidden': true }),
                          button('恢复继承', () => { resetTicketRoute(t); setEffortNotice('') }, {
                            className: 'dtd-ticket-clear', 'aria-label': t.id + ' 恢复继承', disabled: busy,
                          }),
                        ),
                      ),
                    ),
                    h('div', { className: 'dtd-ticket-meta' },
                      readOnly && h('span', { className: 'dtd-dep-pill', 'data-dag-kind': kind }, readOnly),
                      t.fanoutFrom && (() => {
                        const siblings = fanouts.get(t.fanoutFrom)
                        const label = '并行 ' + (siblings.indexOf(t.id) + 1) + '/' + siblings.length +
                          (t.instanceLabel ? ' · ' + t.instanceLabel : '')
                        return h('span', {
                          className: 'dtd-dep-pill', 'data-dag-fanout': t.fanoutFrom,
                          title: label + '（同一任务的并行实例：' + siblings.join('、') + '）',
                        }, label)
                      })(),
                      t.dependsOn.length > 0 && h('span', {
                        className: 'dtd-dep-pill', 'data-dag-deps': t.id,
                        title: '依赖 ' + t.dependsOn.join('、'),
                      }, '等 ' + t.dependsOn.join(', ')),
                      files.length > 0 && h('button', {
                        type: 'button', className: 'dtd-files-toggle', 'data-dag-files-toggle': t.id,
                        'aria-expanded': detailOpen, 'aria-label': t.id + ' 预计修改文件',
                        onClick: () => setExpanded(detailOpen ? null : t.id),
                      },
                        h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
                          h('path', { d: 'M4 2h5l3 3v9H4V2Z' }),
                          h('path', { d: 'M9 2v3h3' }),
                        ),
                        h('span', null, files.length + ' 文件'),
                      ),
                      h('select', {
                        className: 'dtd-reassign',
                        'aria-label': t.id + ' 的负责人',
                        value: owner,
                        disabled: busy,
                        onChange: (e) => {
                          const nextOwner = e.target.value
                          dropTicketRoute(t.id)
                          setEffortNotice('')
                          setOwners((old) => ({ ...(old ?? {}), [t.id]: nextOwner }))
                          openMemberGroup(nextOwner)
                        },
                      },
                        ...presets.map((p) => h('option', { key: p.id, value: p.id }, p.name || p.id)),
                        owner && !presetOf(owner) && h('option', { value: owner }, owner + '（配置中已没有）'),
                        h('option', { value: '' }, '默认成员（不使用预设）'),
                      ),
                      button('+ 添加并行模型', () => addClone(t), {
                        className: 'dtd-files-toggle', 'data-dag-add-clone': t.id, disabled: busy,
                        'aria-label': t.id + ' 添加并行模型', title: '用同一模板再创建一个 Worker 实例，换一个模型并行执行这张工单',
                      }),
                    ),
                    h(ModelPicker, {
                      agent: route, label: t.id, catalog: models, bare: true, searchable: true, disabled: busy,
                      effortLabel: '思考强度', preserveEffort: true, modify: (fn) => changeTicketRoute(t, fn),
                    }),
                    incompatible && h('small', { className: 'dtd-hint' }, '当前模型不支持原思考强度，本次将使用模型默认。'),
                  ),
                  cloneError?.id === t.id &&
                    h('p', { className: 'dtd-alert', role: 'alert', 'data-dag-clone-error': t.id }, cloneError.message),
                  detailOpen && h('div', { className: 'dtd-ticket-files', 'data-dag-files': t.id },
                    h('div', { className: 'dtd-ticket-files-box' },
                      h('span', { className: 'dtd-hint' }, '预计修改文件：'),
                      ...files.map((file) => h('code', { key: file, className: 'dtd-file-chip' }, file)),
                    ),
                  ),
                  ...clonesOf(t.id).map((c, i) => h('div', {
                    key: c.id, className: 'dtd-ticket-route', 'data-dag-clone': c.id, 'data-dag-clone-of': t.id,
                    'data-model-overridden': true, 'data-effort-overridden': true,
                  },
                    h('div', { className: 'dtd-ticket-route-main' },
                      h('span', { className: 'dtd-tree-elbow', 'aria-hidden': true }),
                      h('span', { className: 'dtd-chip dtd-chip-sm' }, c.id),
                      h('div', { className: 'dtd-ticket-title-wrap' },
                        h('span', { className: 'dtd-ticket-label' }, '并行实例 · 同 ' + t.id + ' 的任务与模板'),
                        button('移除', () => removeClone(c.id), {
                          className: 'dtd-ticket-clear', 'aria-label': '移除并行实例 ' + c.id, disabled: busy,
                        }),
                      ),
                    ),
                    h('div', { className: 'dtd-ticket-meta' }, (() => {
                      const cloneLabel = '并行 ' + (i + 2) + '/' + (clonesOf(t.id).length + 1)
                      return h('span', { className: 'dtd-dep-pill', title: cloneLabel }, cloneLabel)
                    })()),
                    h(ModelPicker, {
                      agent: c, label: c.id, catalog: models, bare: true, searchable: true, disabled: busy,
                      effortLabel: '思考强度', preserveEffort: true, modify: (fn) => changeClone(c.id, fn),
                    }),
                    i === 0 && h('small', { className: 'dtd-hint', 'data-dag-clone-notice': t.id }, readOnly
                      ? readOnly + '工单：各模型独立出具报告，不提交代码，下游汇总时可交叉核对、去重。'
                      : '这是会修改代码的工单：每个并行实例都会各自提交并试合并，容易互相冲突。多模型并行更适合审查、审计、探索等只读工单。'),
                  )),
                )
              }),
            ))
          }),
          changed &&
            h(
              'div',
              { className: 'dtd-member-foot' },
              button(
                '恢复计划原值',
                () => {
                  setOwners(null)
                  setRoutes(null)
                  setTicketRoutes(new Map())
                  setBulk(null)
                  setEffortNotice('')
                  setClones([])
                  setDeliveryModeOverride(null)
                  setCloneError(null)
                },
                { disabled: busy },
              ),
            ),
        ),
        (run.fileOverlaps ?? []).length > 0 &&
          h(
            'section',
            { className: 'dtd-block', 'aria-label': '文件重叠提醒', 'data-dag-overlaps': '' },
            h('h4', null, '文件重叠提醒'),
            h(
              'p',
              { className: 'dtd-hint' },
              '下面这些工单之间没有依赖关系，可能同时运行，声明的文件却有重叠，集成时容易试合并冲突。这只是提醒，不会阻止启动；可以回到对话让队长把共用的文件拆成单独工单，或者给它们加上依赖。',
            ),
            h(
              'ul',
              { className: 'dtd-checks' },
              ...overlapLines(run.fileOverlaps).map((line, i) =>
                h('li', { key: i, className: 'dtd-check', 'data-dag-overlap': '' }, h('span', null, line)),
              ),
            ),
          ),
        h(
          'section',
          { className: 'dtd-block', 'aria-label': '验收命令' },
          h('h4', null, '验收命令'),
          checkRows.length
            ? h(
                'ul',
                { className: 'dtd-checks' },
                ...checkRows.map(({ id, commands, own, users }) =>
                  h(
                    'li',
                    { key: id, className: 'dtd-check', 'data-dag-check': id },
                    h('span', { className: 'dtd-chip' }, id),
                    h('span', { className: 'dtd-hint' }, own ? '队长编写，需你确认' : '插件配置'),
                    h(
                      'span',
                      { className: 'dtd-hint', 'data-dag-check-users': '' },
                      users.length ? '工单：' + users.join('、') : '尚无工单引用，批准后可供追加工单使用',
                    ),
                    ...commands.map((argv, i) => h('code', { key: i, className: 'dtd-check-cmd' }, argvText(argv))),
                  ),
                ),
              )
            : null,
          unchecked.length
            ? h(
                'p',
                { className: 'dtd-hint', 'data-dag-unchecked': true },
                unchecked.join('、') +
                  (checkRows.some((row) => row.users.length)
                    ? ' 没有本票专属验收命令；累计回归检查按集成模式与实际引用执行。'
                    : ' 没有本票专属验收命令。'),
              )
            : null,
        ),
        h(
          'section',
          { className: 'dtd-block', 'aria-label': '依赖图' },
          h('h4', null, '依赖图'),
          h(DependencyMap, {
            rows,
            compact: true,
            hovered,
            setHovered,
            ownerOf: (t) => ({ name: nameOf(currentOwners[t.id]), color: colorOf(currentOwners[t.id]) }),
          }),
          h(
            'p',
            { className: 'dtd-hint dtd-map-hint', role: 'status' },
            byId.has(hovered)
              ? [
                  hovered + ' 依赖 ' + (byId.get(hovered).dependsOn.join('、') || '无'),
                  '被 ' + (run.tickets.filter((t) => t.dependsOn.includes(hovered)).map((t) => t.id).join('、') || '无') + ' 依赖',
                ].join(' · ')
              : '悬停节点查看它的依赖和被依赖关系',
          ),
        ),
        h(PlanDeliveryBlock, {
          plannedMode: plannedDeliveryMode,
          override: deliveryModeOverride,
          prProvider: run.deliveryConfig?.prProvider,
          defaultPrProvider: run.defaultPrProvider,
          baseRef: run.baseRef,
          disabled: busy,
          // Picking the planned mode again drops the override.
          onChange: (value) => setDeliveryModeOverride(value === plannedDeliveryMode ? null : value),
        }),
        error && h('p', { className: 'dtd-alert', role: 'alert' }, error),
        h(
          'div',
          { className: 'dtd-actionbar', 'data-dag-actions': '' },
          h('button', { type: 'button', className: 'dtd-primary', disabled: approveBlocked, onClick: approve }, '确认并启动'),
          button('返回对话修改', backToChat),
          button(
            confirmDiscard ? '再次点击确认放弃' : '放弃本次计划',
            () => (confirmDiscard ? send({ action: 'discard' }) : setConfirmDiscard(true)),
            { disabled: blocked, className: 'dtd-danger' },
          ),
        ),
      )
    }

    function runQuestions(tickets) {
      const unique = new Map()
      for (const ticket of tickets) {
        for (const thread of ticket.mailbox ?? []) {
          if (thread?.id && !unique.has(thread.id)) unique.set(thread.id, thread)
        }
      }
      return [...unique.values()].sort((a, b) =>
        (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id))
    }

    // Thread lifecycle and reply delivery are separate. Closing an old
    // attempt prevents further delivery; it does not erase an existing reply.
    const hasReply = (thread) => thread.status === 'answered' || thread.answeredAt != null || thread.answer != null
    const replyDelivery = (thread) => thread.deliveries?.find((item) => item.phase === 'reply')?.status
    const replyLabel = (thread) => {
      const state = replyDelivery(thread)
      return state === 'delivered' ? '已回复 · 已送达'
        : state === 'pending' ? '已回复 · 待送达'
        : state === 'dropped' ? '已回复 · 未送达' : '已回复'
    }
    function questionState(thread) {
      if (hasReply(thread)) return replyLabel(thread)
      return { pending: '待回复', expired: '已过期', closed: '执行已结束' }[thread.status] ?? '历史问答'
    }

    const questionActor = (actor) => actor?.kind === 'captain' ? '队长'
      : actor?.ticketId ? actor.ticketId + ' · 第 ' + actor.attempt + ' 次' : '未知成员'


    const roleIcons = {
      captain: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm4 6-2 6-6 2 2-6 6-2Z',
      frontend: 'M3 5h18v14H3zM3 9h18M8 13l-2 2 2 2m8-4 2 2-2 2',
      backend: 'M4 4h16v6H4zM4 14h16v6H4zM7 7h1m-1 10h1',
      tester: 'M9 3h6m-5 0v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3M7 15h10',
      explorer: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
      designer: 'M3 3h18v18H3zM3 12h18m-9-9v18m-6-6 3 3m6-12h3v3',
      architect: 'M12 3v5m-7 4V8h14v4M2 13h6v6H2zm14 0h6v6h-6zM9 2h6v4H9z',
      debugger: 'M8 10a4 4 0 0 1 8 0v5a4 4 0 0 1-8 0zM12 11v8M3 13h5m8 0h5M4 7l4 3m12-3-4 3M4 20l4-3m12 3-4-3M9.5 6 8 3.5M14.5 6 16 3.5',
      scribe: 'M4 20l1-5L16 4l4 4L9 19zM13.5 6.5l4 4',
      auditor: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM9 12l2 2 4-4',
      reviewer: 'M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
      worker: 'M8 6 2 12l6 6m8-12 6 6-6 6m-2-16-4 20',
    }
    roleIcons.verifier = roleIcons.tester
    const actorKey = (actor) => actor?.kind === 'captain' ? 'captain'
      : actor?.ticketId ? JSON.stringify([actor.ticketId, actor.attempt]) : 'unknown'

    function collaborationMembers(run) {
      const members = new Map([['captain', { key: 'captain', name: '队长', role: 'captain', active: true }]])
      const numbers = new Map()
      // Several workers from one template are told apart by model, even on the host default.
      const shared = new Set(run.tickets.map((t) => t.agent ?? '').filter((a, i, all) => all.indexOf(a) !== i))
      for (const ticket of run.tickets) {
        const name = memberName(ticket.agent, run.presets ?? [])
        const kind = (ticket.agent ?? '') + ' ' + name
        const role = Object.entries({
          frontend: /frontend|前端/i, backend: /backend|后端/i, tester: /test|verif|验收|测试/i,
          explorer: /explor|探索|调查/i, designer: /design|设计/i, architect: /architect|架构/i,
          reviewer: /review|审查/i,
        }).find(([, pattern]) => pattern.test(kind))?.[0] ?? 'worker'
        // Number in plan order, independent of execution order or model swaps.
        const n = (numbers.get(name) ?? 0) + 1
        numbers.set(name, n)
        if (!ticket.attempt) continue
        const key = actorKey({ ticketId: ticket.id, attempt: ticket.attempt })
        const route = ticketRoute(ticket)
        const model = route?.model ? route.model.split('/').pop()
          : ticket.instanceLabel || (shared.has(ticket.agent ?? '') ? '宿主默认' : '')
        members.set(key, { key, name: name + ' ' + String(n).padStart(2, '0'), role, model,
          routeLabel: route?.model ? routeLabelFor(route) : model,
          active: ticket.status === 'RUNNING' || ticket.status === 'DISPATCHING', ticketId: ticket.id })
      }
      return members
    }

    function pendingCollaboration(questions, members) {
      return questions.filter((t) =>
        t.status === 'pending' && !hasReply(t) && !(Number.isFinite(t.expiresAt) && t.expiresAt <= Date.now()) &&
        [t.sender, t.recipient].every((actor) => members.get(actorKey(actor))?.active))
    }

    function RoleIcon({ role }) {
      return h('svg', { viewBox: '0 0 24 24', className: 'dtd-role-icon', 'aria-hidden': true },
        h('path', { d: roleIcons[role] ?? roleIcons.worker, fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.65, strokeLinejoin: 'round', strokeLinecap: 'round' }))
    }

    // Pixel positions in the measured pane width. A small team on a wide pane
    // keeps the ring; a larger team or a narrow pane gets the captain on top and
    // the workers in a grid whose cells are wider than a node and taller than one.
    function collabLayout(members, measured) {
      const n = members.length
      const width = Math.max(240, Math.floor(measured) || 320)
      if (n <= 6 && width >= 340) {
        const height = 270
        const rx = Math.min(width / 2 - 56, 175)
        return { mode: 'ring', width, height, positions: new Map(members.map((member, i) => {
          if (n === 2) return [member.key, { x: width * (i === 0 ? .27 : .73), y: 128 }]
          const theta = 2 * Math.PI * i / n - Math.PI / 2
          return [member.key, { x: width / 2 + rx * Math.cos(theta), y: 128 + 86 * Math.sin(theta) }]
        })) }
      }
      const cols = Math.max(3, Math.min(5, Math.floor((width - 16) / 84)))
      const cell = (width - 16) / cols, rowHeight = 98, top = 34, first = top + 100
      const rows = Math.ceil((n - 1) / cols)
      // Each row, including a short last one, is centred under the captain.
      const positions = new Map(members.map((member, i) => {
        if (i === 0) return [member.key, { x: width / 2, y: top }]
        const row = Math.floor((i - 1) / cols), col = (i - 1) % cols
        const count = Math.min(cols, n - 1 - row * cols)
        return [member.key, { x: width / 2 + cell * (col - (count - 1) / 2), y: first + rowHeight * row }]
      }))
      return { mode: 'grid', width, height: first + rowHeight * Math.max(0, rows - 1) + 70, positions, cell }
    }

    function CollaborationMap({ members, threads, currentThread, selectedMember, selectMember, selectThread, width: measured }) {
      const n = members.length
      const { mode, width, height, positions, cell } = collabLayout(members, measured)
      const grid = mode === 'grid'
      const routes = new Map()
      for (const thread of threads) {
        const from = actorKey(thread.sender), to = actorKey(thread.recipient)
        if (!positions.has(from) || !positions.has(to) || from === to) continue
        const id = JSON.stringify([from, to])
        const group = routes.get(id) ?? { id, from, to, threads: [] }
        group.threads.push(thread)
        routes.set(id, group)
      }
      const radius = grid ? 22 : 29
      const map = h('div', { className: 'dtd-collab-map', 'data-dag-collab-map': n, 'data-layout': mode,
        style: { width, height } },
        h('svg', { viewBox: '0 0 ' + width + ' ' + height, className: 'dtd-collab-routes', 'aria-hidden': true },
          ...[...routes.values()].map(({ id, from, to, threads: group }, i) => {
            const a = positions.get(from), b = positions.get(to)
            const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy)
            const ux = dx / l, uy = dy / l, px = -uy, py = ux
            // A long hop across the grid bows out so it does not run through the nodes between.
            const separation = (routes.has(JSON.stringify([to, from])) ? 22 : group.length > 1 ? 12 : 0) +
              (grid && l > cell * 1.2 ? Math.min(cell, l * .4) : 0)
            // Leaving downward or arriving from below clears the label and model badge.
            const start = uy > .79 ? 56 : radius
            const finish = uy < -.79 ? 56 : radius
            const x1 = a.x + ux * start, y1 = a.y + uy * start
            const x2 = b.x - ux * finish, y2 = b.y - uy * finish
            const cx = (x1 + x2) / 2 + px * separation, cy = (y1 + y2) / 2 + py * separation
            const tangent = Math.hypot(x2 - cx, y2 - cy)
            const tx = (x2 - cx) / tangent, ty = (y2 - cy) / tangent
            const d = 'M' + x1 + ' ' + y1 + 'Q' + cx + ' ' + cy + ' ' + x2 + ' ' + y2
            const relevant = !selectedMember || from === selectedMember || to === selectedMember
            const selected = group.some((t) => t.id === currentThread)
            const live = group.some((t) => t.status === 'pending')
            const newest = group[0]
            return h('g', { key: id, className: 'dtd-collab-route', 'data-live': live, 'data-focus': selected,
              'data-muted': !relevant, 'data-dag-route': newest.id },
              h('path', { d, className: 'dtd-route-stroke', fill: 'none' }),
              h('path', { d: 'M' + x2 + ' ' + y2 + 'L' + (x2 - tx * 10 - ty * 5) + ' ' + (y2 - ty * 10 + tx * 5)
                + 'L' + (x2 - tx * 10 + ty * 5) + ' ' + (y2 - ty * 10 - tx * 5) + 'Z' }),
              relevant && h('path', { d, className: 'dtd-route-target', fill: 'none', onClick: () => selectThread(newest.id) }),
              live && h('path', { d, pathLength: 100, key: newest.id, fill: 'none', className: 'dtd-route-pulse' }),
              group.length > 1 && h('text', { x: cx + (i % 2 ? 9 : -9), y: cy - 6 }, group.length))
          })),
        ...members.map((member) => {
          const p = positions.get(member.key)
          const waiting = threads.filter((t) => t.status === 'pending' && actorKey(t.recipient) === member.key).length
          const state = member.role === 'captain' ? '' : member.active ? '执行中' : '未在运行'
          return h('button', { key: member.key, type: 'button', className: 'dtd-collab-node',
            style: { left: p.x, top: p.y, ...(grid && { maxWidth: Math.floor(cell) - 6 }) },
            'data-role': member.role, 'data-dag-collab-member': member.key, 'data-inactive': !member.active, 'aria-pressed': selectedMember === member.key,
            'aria-label': [member.name, member.routeLabel, state].filter(Boolean).join('，') + (waiting ? '，' + waiting + ' 条待回复' : ''),
            title: [member.ticketId, member.name, member.routeLabel, state].filter(Boolean).join(' · '),
            onClick: () => selectMember(member.key) },
            h('span', { className: 'dtd-node-avatar' }, h(RoleIcon, { role: member.role }),
              waiting > 0 && h('span', { className: 'dtd-node-inbox' }, waiting)),
            h('span', { className: 'dtd-node-label' }, member.name),
            member.model && h('span', { className: 'dtd-node-model', 'data-dag-collab-model': member.model }, member.model))
        }))
      // A tall grid scrolls inside the pane instead of pushing the records away.
      return grid ? h('div', { className: 'dtd-collab-scroll' }, map) : map
    }

    function LiveCollaboration({ run, openTicket }) {
      const [selectedMember, setSelectedMember] = useState('')
      const [selectedThread, setSelectedThread] = useState('')
      const [width, setWidth] = useState(0)
      const panel = useRef(null)
      useEffect(() => {
        const target = panel.current
        if (!target || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
        observer.observe(target)
        return () => observer.disconnect()
      }, [])
      const questions = runQuestions(run.tickets)
      const members = collaborationMembers(run)
      // Historical attempts remain findable even when the current worker has
      // taken over the ticket. Never give an old reply to the new actor row.
      for (const thread of questions)
        for (const actor of [thread.sender, thread.recipient])
          if (actor?.ticketId && !members.has(actorKey(actor)))
            members.set(actorKey(actor), { key: actorKey(actor), name: questionActor(actor), role: 'worker',
              active: false, ticketId: actor.ticketId })
      const pending = pendingCollaboration(questions, members)
      const pendingIds = new Set(pending.map((t) => t.id))
      const getName = (actor) => members.get(actorKey(actor))?.name ?? questionActor(actor)
      const knownTickets = new Set(run.tickets.map((ticket) => ticket.id))
      // Keep the same vertices when a worker replies, stops or completes.
      // Old attempts are retained in the roster only, so retries do not add vertices.
      const graphMembers = [
        { ...members.get('captain'), active: !run.complete && run.mode !== 'cancelled' },
        ...run.tickets.flatMap((ticket) => {
          const member = members.get(actorKey({ ticketId: ticket.id, attempt: ticket.attempt }))
          return member ? [member] : []
        }),
      ]
      // Every team size and pane width gets the graph; collabLayout picks ring or grid.
      const useMap = graphMembers.length >= 2
      const pickMember = (key) => {
        setSelectedMember((old) => old === key ? '' : key)
        setSelectedThread('')
      }
      const pickThread = (id) => {
        const t = questions.find((q) => q.id === id)
        if (!t) return
        setSelectedMember(actorKey(t.recipient))
        setSelectedThread(id)
      }
      const pendingLabel = (t) => {
        const state = t.deliveries?.find((d) => d.phase === 'ask')?.status
        return state === 'pending' ? '待送达' : state === 'dropped' ? '未送达' : '等' + getName(t.recipient) + '回复'
      }
      const byMember = new Map()
      for (const t of questions)
        for (const k of new Set([actorKey(t.sender), actorKey(t.recipient)])) {
          if (!byMember.has(k)) byMember.set(k, [])
          byMember.get(k).push(t)
        }
      const roster = [...members.values()]
      const selected = members.get(selectedMember)
      const records = byMember.get(selectedMember) ?? []
      const plottedKeys = new Set(graphMembers.map((member) => member.key))
      // The graph itself is the picker. The small control is only for historical
      // attempts the graph does not plot.
      const selectable = useMap ? roster.filter((member) => !plottedKeys.has(member.key)) : roster
      if (roster.length < 2 && !questions.length) return null
      return h('section', { ref: panel, className: 'dtd-block dtd-collaboration', 'aria-label': '团队协作',
        'data-dag-collab-layout': useMap ? 'map' : 'list' },
        h('div', { className: 'dtd-collab-heading' },
          h('h4', null, '团队协作'),
          h('span', { className: 'dtd-hint', role: 'status' },
            pending.length ? pending.length + ' 条等待回复或送达' : '没有待回复消息')),
        useMap && h(CollaborationMap, { members: graphMembers, threads: pending, currentThread: selectedThread,
          selectedMember, selectMember: pickMember, selectThread: pickThread, width }),
        !useMap && pending.length > 0 && h('ul', { className: 'dtd-collab-feed', 'aria-label': '待回复关系' },
          ...pending.map((t) => h('li', { key: t.id },
            button(getName(t.sender) + ' → ' + getName(t.recipient) + ' · ' + pendingLabel(t), () => pickThread(t.id))))),
        h('p', { className: 'dtd-hint' }, '点成员查看收发记录。连线只显示未回复的提问。'),
        (selectable.length > 0) && h('label', { className: 'dtd-collab-picker' },
          useMap ? '历史执行记录' : '选择成员',
          h('select', { 'aria-label': useMap ? '选择历史执行' : '选择成员',
            value: selectable.some((m) => m.key === selectedMember) ? selectedMember : '',
            onChange: (event) => { setSelectedMember(event.target.value); setSelectedThread('') } },
            h('option', { value: '' }, '请选择'),
            ...selectable.map((m) => h('option', { key: m.key, value: m.key }, m.name)))),
        selected && h('section', { className: 'dtd-card dtd-agent-detail', 'aria-label': '成员收发记录',
          'data-dag-agent-history': selected.key, key: selected.key },
          h('div', { className: 'dtd-collab-heading' },
            h('span', { className: 'dtd-collab-group-label' },
              h(RoleIcon, { role: selected.role }), h('strong', null, selected.name)),
            h('span', { className: 'dtd-hint' }, records.length + ' 条收发记录'),
            button('收起', () => pickMember(selected.key), { 'aria-label': '收起成员记录' })),
          !records.length
            ? h('p', { className: 'dtd-hint' }, '暂无收发记录。')
            : h('ul', { className: 'dtd-collab-feed dtd-agent-records' }, ...records.map((t) => {
              const answered = hasReply(t)
              const isPending = pendingIds.has(t.id)
              const state = answered ? replyLabel(t) : isPending ? pendingLabel(t) : '未回复'
              const lifecycle = t.status === 'expired' || (t.status === 'pending' && !isPending &&
                Number.isFinite(t.expiresAt) && t.expiresAt <= Date.now()) ? '已过期'
                : t.status === 'closed' || (t.status === 'pending' && !isPending) ? '执行已结束' : ''
              const links = [...new Set([t.sender?.ticketId, t.recipient?.ticketId])].filter((id) => knownTickets.has(id))
              return h('li', { key: t.id, className: 'dtd-card dtd-collab-thread', 'data-dag-collab-thread': t.id,
                'data-dag-record-selected': selectedThread === t.id },
                h('div', { className: 'dtd-collab-heading' },
                  h('strong', null, '提问 · ' + getName(t.sender) + ' → ' + getName(t.recipient)),
                  h('span', { className: 'dtd-collab-badges' },
                    h('span', { className: 'dtd-badge ' + (answered && replyDelivery(t) === 'delivered' ? 'done' : isPending || answered ? 'wait' : 'neutral') }, state),
                    lifecycle && h('span', { className: 'dtd-badge neutral' }, lifecycle))),
                h('p', { className: 'dtd-collab-message' }, t.question),
                answered && h('div', { className: 'dtd-collab-answer' },
                  h('strong', { className: 'dtd-hint' }, '回复 · ' + getName(t.recipient) + ' → ' + getName(t.sender)),
                  t.answer != null && h('span', { className: 'dtd-collab-message' }, t.answer)),
                t.truncated && h('p', { className: 'dtd-hint' }, '仅展示摘要，可用 dag_mailbox 查看完整内容。'),
                links.length > 0 && h('div', { className: 'dtd-actions' }, ...links.map((id) =>
                  button('查看工单 ' + id, () => openTicket?.(id), { key: id }))))
            }))),

      )
    }

    function RunDiagnosisCard({ diagnosis, tickets, openTicket, run }) {
      const failed = diagnosis?.kind === 'blocked' ? (diagnosis.roots ?? []).filter((row) => row.checkId) : []
      if (failed.length) {
        const first = failed[0]
        const nameOf = (id) => tickets.find((ticket) => ticket.id === id)?.title ?? id
        const otherRoots = diagnosis.roots.filter((row) => row !== first)
        const affected = new Set(diagnosis.roots.flatMap((row) => row.affected ?? []))
        return h('div', { className: 'dtd-run-check-alert', 'data-dag-diagnosis': 'blocked', 'aria-label': '整轮验收受阻' },
          h('span', null, h('strong', null, '验收卡住整轮'), '：', nameOf(first.id), '的 ', first.checkId, ' 未通过',
            affected.size ? '，' + affected.size + ' 张工单在等待' : ''),
          button('定位工单', () => openTicket(first.id), { 'aria-label': '定位工单 ' + first.id }),
          otherRoots.length > 0 && h('details', null,
            h('summary', null, '另有 ' + otherRoots.length + ' 个阻塞原因'),
            h('ul', { className: 'dtd-collab-feed' }, ...otherRoots.map((row) =>
              h('li', { key: row.id },
                h('span', null, nameOf(row.id), '：', row.checkId ? row.checkId + ' 未通过'
                  : row.status === 'CANCELLED' ? '上游工单已取消' : states[row.status]?.[0] ?? '工单需要处理'),
                button('定位工单', () => openTicket(row.id), { 'aria-label': '定位工单 ' + row.id }))))))
      }
      // Enriched capacity diagnoses name the bottleneck with live counts; older ones stay generic.
      const capacity = diagnosis?.kind === 'worker-capacity' && Number.isFinite(diagnosis.active) && Number.isFinite(diagnosis.limit)
        ? waitLabel({ ...diagnosis, kind: diagnosis.reason ?? diagnosis.scope + '-capacity' }, run ?? {})
        : null
      const labels = {
        blocked: '整轮无法继续', suspected: '疑似停滞',
        'owner-review': '等待最终签收', 'review-changes': '等待按签收意见修正',
        'check-queue': '等待验收名额', 'retry-cooldown': '等待重试冷却',
        'worker-capacity': capacity ?? '等待 Worker 名额', budget: '等待预算处理',
        'host-capacity': Number.isFinite(diagnosis?.until) && diagnosis.until > snapshotNow(run)
          ? waitLabel({ kind: 'host-capacity', until: diagnosis.until }, run ?? {}) : '等待宿主并发配额冷却',
      }
      const hints = {
        blocked: '这些工单需要处理；当前没有其他能继续的任务。',
        suspected: '至少 5 分钟没有观测到可信进展。不代表死锁或等待授权，请检查工单。',
        'owner-review': '请到本轮的最终验收签收区查看候选提交。',
        'review-changes': '查看最终签收的反馈，并按原流程安排修复。',
        'check-queue': '已有验收任务在排队，无需重试。',
        'retry-cooldown': '调度器已经安排了下一次尝试，无需重复操作。',
        'worker-capacity': {
          session: '同一顶层会话内的运行共享这个名额，不同会话互不阻塞；有 Worker 结束后自动派工。',
          run: '本轮清单设置了更低的并发上限；有 Worker 结束后自动派工。',
          role: '该 Agent 模板设置了每个会话的并发上限；同模板的 Worker 结束后自动派工。',
        }[diagnosis?.scope] ?? '受本轮、模板或会话并发限制，无需重复派工。',
        budget: '核对本轮预算和未结算用量；没有自动提高额度。',
        'host-capacity': 'DSH 宿主的子智能体并发已满（ACTIVATION_LIMIT_REACHED），冷却结束后自动重试，无需重复派工。',
      }
      const label = labels[diagnosis?.kind]
      if (!label) return null
      return h('details', { className: 'dtd-card dtd-diagnosis-summary', 'aria-label': '运行诊断', 'data-dag-diagnosis': diagnosis.kind },
        h('summary', null, label + (diagnosis.roots?.length ? ' · ' + diagnosis.roots.length + ' 个原因' : '')),
        h('p', { className: 'dtd-hint' }, hints[diagnosis.kind]),
        (diagnosis.roots?.length > 0) && h('ul', { className: 'dtd-collab-feed' },
          ...diagnosis.roots.map((row) =>
            h('li', { key: row.id, className: 'dtd-card' },
              h('strong', null, row.id + (row.attempt ? ' · 第 ' + row.attempt + ' 次' : '')),
              row.checkId && h('p', null, '验收未通过：' + row.checkId),
              row.status === 'CANCELLED' && h('p', null, '上游工单已取消'),
              !row.checkId && ['REJECTED', 'BLOCKED'].includes(row.status) && h('p', null, states[row.status][0]),
              row.affected?.length > 0 && h('p', { className: 'dtd-hint' }, '影响：' + row.affected.join('、')),
              button('查看工单 ' + row.id, () => openTicket(row.id))))),
      )
    }

    const countSuperseded = (run) => run.counts?.SUPERSEDED ??
      Object.keys(run.supersessions ?? {}).filter((id) => replacementFor(run.supersessions, id)).length
    const eligibleSupersessions = (tickets) => tickets.filter((t) => !t.finalVerifier && failedStatuses.includes(t.status) && t.attempt > 0 &&
      !tickets.some((child) => !child.finalVerifier && child.dependsOn.includes(t.id)))

    function SupersedeTicket({ run, refresh, eligible }) {
      const [id, setId] = useState('')
      const [replacementId, setReplacement] = useState('')
      const [reason, setReason] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const inFlight = useRef(false)
      const tickets = run.tickets
      const old = eligible.find((t) => t.id === id)
      const replacements = old ? tickets.slice(tickets.indexOf(old) + 1).filter((t) =>
        !t.finalVerifier && t.status === 'INTEGRATED' && t.landedSha && (old.verify ?? []).every((c) => t.verify?.includes(c))) : []
      const replacement = replacements.find((t) => t.id === replacementId)
      async function submit() {
        if (!old || !replacement || !reason.trim() || inFlight.current) return
        inFlight.current = true
        setBusy(true)
        setError('')
        try {
          const response = await fetch('api/agent-teams.approve', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-dsh-agent-teams': '1' },
            body: JSON.stringify({
              key: run.key, action: 'supersede', id: old.id, attempt: old.attempt, replacementId,
              replacementSha: replacement.landedSha, tipSha: run.verifiedSha, reason,
            }),
          })
          if (!response.ok) {
            const body = (await response.text()).trim()
            let detail = body
            try { detail = JSON.parse(body).message ?? body } catch {}
            if (response.status === 409) refresh?.()
            throw new Error(detail || 'HTTP ' + response.status)
          }
          setId('')
          setReplacement('')
          setReason('')
          await withFetchTimeout(refresh?.())
        } catch (e) { setError(e.message) }
        finally { inFlight.current = false; setBusy(false) }
      }
      const option = (t) => h('option', { key: t.id, value: t.id }, t.id + ' · ' + t.title)
      return h('details', { className: 'dtd-card', 'data-dag-supersede': '' },
        h('summary', null, '用已集成工单替代旧失败工单'),
        h('p', null, '只在你已核对后续工单覆盖旧工单验收范围时确认。保留旧失败与工作树；不跳过整轮验收。'),
        h('select', { 'aria-label': '旧失败工单', value: old ? id : '', disabled: busy,
          onChange: (e) => { setId(e.target.value); setReplacement('') } },
          h('option', { value: '' }, '选择旧失败工单'), ...eligible.map(option)),
        h('select', { 'aria-label': '后续已集成工单', value: replacement ? replacementId : '', disabled: busy || !old,
          onChange: (e) => setReplacement(e.target.value) },
          h('option', { value: '' }, '选择后续已集成工单'), ...replacements.map(option)),
        replacement && h('p', null, '替代工单集成提交：', h('code', { title: replacement.landedSha }, replacement.landedSha.slice(0,12))),
        h('textarea', { 'aria-label': '替代理由', maxLength: 2000, value: reason, disabled: busy,
          onChange: (e) => setReason(e.target.value) }),
        button('确认替代（保留旧记录）', submit, { disabled: busy || !old || !replacement || !reason.trim() }),
        error && h('p', { role: 'alert' }, error),
      )
    }

    // A single blocked verifier is not a whole-run failure while a peer is
    // still working or a repair is queued. Never replay a previous candidate.
    function verificationBlocked(run) {
      const final = run.finalVerification
      return run.mode === 'active' && !run.complete && !run.halted && !run.finalPhase &&
        ['not_run', 'failed'].includes(final?.state) && final.tipSha && final.tipSha === run.verifiedSha &&
        run.tickets.every((t) => t.status === 'INTEGRATED' || replacementFor(run.supersessions, t.id) ||
          (t.finalVerifier && t.status === 'NEEDS_ATTENTION'))
    }

    function VerificationBlock({ run, openTicket }) {
      const final = run.finalVerification
      const failed = final.state === 'failed'
      const blocked = run.tickets.filter((t) => t.finalVerifier && t.status === 'NEEDS_ATTENTION')
      const receipt = blocked.map((t) => verificationReceipt(run, t))
        .find((r) => r?.verdict === (failed ? 'FAIL' : 'NOT_RUN'))
      const issue = receipt?.results.find((r) => r.status === receipt.verdict)
      const reason = issue ? issue.criterion + '：' + issue.evidence : final.reason || '未收到有效验收依据'
      const id = receipt?.ticketId ?? blocked[0]?.id
      return h('div', { className: 'dtd-run-check-alert', 'data-dag-verification-block': final.state, role: 'status' },
        h('span', null, h('strong', null, failed ? '最终验收失败' : '待验证'), ' · ',
          h('code', { title: final.tipSha }, final.tipSha.slice(0, 12)), ' · ',
          reason.length > 160 ? reason.slice(0, 160) + '…' : reason,
          failed ? '。请让队长用 dag_add 追加修复工单。' : '。补齐条件后请让队长用 dag_retry 重试。'),
        id && button('定位工单', () => openTicket(id), { 'aria-label': '定位工单 ' + id }))
    }

    function RunWorkspace({ run, openChild, refresh }) {
      const [jump, setJump] = useState(null)
      const progress = useRef(null)
      useEffect(() => {
        if (!jump) return
        const detail = progress.current?.querySelector?.('[data-dag-detail]')
        if (detail && detail.getAttribute('data-dag-detail') === jump.id) {
          detail.focus?.({ preventScroll: true })
          detail.scrollIntoView?.({ block: 'nearest' })
        }
      }, [jump])
      const openTicket = (id) => setJump((old) => ({ id, seq: (old?.seq ?? 0) + 1 }))
      const eligible = run.mode === 'active' && run.attached !== false && run.verifiedSha
        ? eligibleSupersessions(run.tickets) : []
      return h('div', null,
        verificationBlocked(run) ? h(VerificationBlock, { run, openTicket })
          : h(RunDiagnosisCard, { diagnosis: run.runDiagnosis, tickets: run.tickets, openTicket, run }),
        h('div', { ref: progress },
          h(RunProgress, { key: jump?.seq ?? 0, run, openChild, initialTicket: jump?.id, openTicket, refresh })),
        eligible.length > 0 && h(SupersedeTicket, { run, refresh, eligible,
          key: JSON.stringify([run.verifiedSha, eligible.map((t) => [t.id,t.attempt])]) }),
      )
    }

    const dashboardUrl = (key, sessionId, cursor) => {
      const query = new URLSearchParams()
      if (key) query.set('key', key)
      if (sessionId) query.set('parent', sessionId)
      if (cursor) { query.set('after', String(cursor.seq)); query.set('anchor', cursor.id) }
      const text = query.toString()
      return 'api/agent-teams.dashboard' + (text ? '?' + text : '')
    }

    // Poll intervals in milliseconds: the open board tab, the conversation header
    // entry, a run that has finished, and the longest retry after failures.
    const tabPollMs = 2000
    const entryPollMs = 5000
    const settledPollMs = 30000
    const maxBackoffMs = 30000
    const backoff = (base, failures) => Math.min(maxBackoffMs, base * 2 ** failures)
    const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'

    // Runs tick() now and again after the delay it resolves to; null stops.
    // One tick at a time: a call during a tick runs once more right after it.
    // While the page is hidden no tick runs; showing it ticks at once.
    function poller(tick) {
      let timer,
        running = false,
        again = false,
        stopped = false,
        inFlight = Promise.resolve()
      // run() always returns a promise that settles when this tick (and a
      // tick that was queued while it ran) has finished, so a caller that
      // asked for a refresh can wait for the new snapshot.
      function run() {
        clearTimeout(timer)
        if (stopped) return inFlight
        if (running) {
          again = true
          return inFlight
        }
        if (pageHidden()) return inFlight
        running = true
        inFlight = (async () => {
          let delay = null
          let error
          try {
            delay = await tick()
          } catch (err) {
            error = err
          }
          running = false
          if (stopped) {
            if (error) throw error
            return
          }
          if (again) {
            again = false
            const next = run()
            if (error) {
              await next
              throw error
            }
            return next
          }
          if (delay !== null) timer = setTimeout(run, delay)
          if (error) throw error
        })()
        return inFlight
      }
      const onVisibility = () => void (!pageHidden() && run())
      if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', onVisibility)
      void run()
      return {
        run,
        stop() {
          stopped = true
          clearTimeout(timer)
          if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', onVisibility)
        },
      }
    }

    // Only one request at a time. A changed selection supersedes an older
    // response; unmount aborts the pending read and clears the next timer.
    // A failed read keeps the last snapshot and retries with backoff; a 404
    // for the pinned run stops polling.
    // With sessionId (the conversation sidebar) only that captain's runs show.
    // runKey pins the board to one run (one sidebar tab per run); without it
    // the board follows this conversation's newest run.
    function Dashboard({ sessionId, openChild, runKey } = {}) {
      const [data, setData] = useState(null)
      const [selectedKey, setSelectedKey] = useState(runKey ?? '')
      const [error, setError] = useState('')
      const [lastRead, setLastRead] = useState(null)
      const target = useRef(runKey ?? '')
      const refresh = useRef(null)
      useEffect(() => {
        let disposed = false,
          active = null,
          failures = 0,
          settled = false,
          staged = false,
          cleanupPending = false,
          deliveryPending = false,
          cursor = null,
          cursorKey = '',
          livePhaseRevision = null,
          initialized = 0,
          eventPolling = true
        async function tick(force = false) {
          active = new AbortController()
          const key = target.current
          // Each request has its own 12s limit, still aborted if the page is
          // left or the tab's target changes. A timed-out event-cursor read
          // must not abort the snapshot that follows it.
          const read = async (url) => {
            const req = new AbortController()
            const timeout = setTimeout(() => req.abort(), fetchTimeoutMs)
            const onOuter = () => req.abort()
            if (active.signal.aborted) req.abort()
            else active.signal.addEventListener('abort', onOuter)
            const aborted = () => Object.assign(new Error('aborted'), { name: 'AbortError' })
            // The 12s limit covers the body, not just the response headers.
            // A browser aborts the body when the signal fires; this race does
            // the same if json() ignores the signal (as the test harness did).
            const untilAborted = (promise) => {
              if (req.signal.aborted) return Promise.reject(aborted())
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(aborted())
                req.signal.addEventListener('abort', onAbort, { once: true })
                Promise.resolve(promise).then(
                  (value) => {
                    req.signal.removeEventListener('abort', onAbort)
                    resolve(value)
                  },
                  (error) => {
                    req.signal.removeEventListener('abort', onAbort)
                    reject(error)
                  },
                )
              })
            }
            try {
              const response = await untilAborted(fetch(url, { signal: req.signal, cache: 'no-store' }))
              const body = response.ok ? await untilAborted(response.json()) : undefined
              return { ok: response.ok, status: response.status, json: async () => body }
            } finally {
              clearTimeout(timeout)
              active.signal.removeEventListener('abort', onOuter)
            }
          }
          try {
            if (!force && eventPolling && !staged && !cleanupPending && !deliveryPending && key && key === cursorKey && cursor &&
                Date.now() - initialized < 12000) {
              try {
                const changes = await read(dashboardUrl(key, sessionId, cursor))
                if (disposed) return null
                if (changes.ok) {
                  const page = await changes.json()
                  if (disposed || key !== target.current) return tabPollMs
                  if (Array.isArray(page.events) && page.cursor && !page.reset && !page.more && !page.events.length &&
                      (page.livePhaseRevision ?? null) === livePhaseRevision) {
                    cursor = page.cursor
                    failures = 0
                    setError('')
                    return settled ? settledPollMs : tabPollMs
                  }
                } else if (changes.status === 400 || changes.status === 404) eventPolling = false
                // Any durable change (or incompatible cursor) refreshes the authoritative snapshot.
              } catch {
                // Non-ok was handled above; a timeout, a network error or a body
                // that is not JSON also falls through to a full snapshot. Only a
                // failed snapshot backs off.
                if (disposed) return null
              }
            }
            const response = await read(dashboardUrl(key, sessionId))
            if (disposed) return null
            if (response.status === 404 && key && !runKey && key === target.current) {
              target.current = ''
              setSelectedKey('')
              setData(null)
              setLastRead(null)
              return 0
            }
            if (response.status === 404) {
              if (key === target.current) setError('运行记录已不可用（HTTP 404），已停止自动刷新。')
              return null
            }
            if (!response.ok)
              throw new Error(
                response.status === 401 || response.status === 403
                  ? '当前连接没有读取运行进度的权限。'
                  : '读取进度失败（HTTP ' + response.status + '）。',
              )
            const view = await response.json()
            if (!Array.isArray(view?.runs) || (view.selected && !Array.isArray(view.selected.tickets))) {
              throw new Error('宿主未返回有效的运行快照。')
            }
            if (disposed) return null
            failures = 0
            if (key !== target.current) return tabPollMs
            const selected = view.selected?.key ?? ''
            cleanupPending = Boolean(view.selected?.cleanupPending)
            deliveryPending = Boolean(view.selected?.deliveryPending)
            settled = Boolean((view.selected?.complete && !cleanupPending && !deliveryPending) || view.selected?.mode === 'cancelled')
            staged = view.selected?.mode === 'staged'
            cursor = view.selected?.eventCursor ?? null
            livePhaseRevision = view.selected?.livePhaseRevision ?? null
            cursorKey = selected
            initialized = Date.now()
            target.current = selected
            setSelectedKey(selected)
            // The local moment of this reading, which the elapsed time counts on from.
            if (view.selected) view.selected.receivedAt = Date.now()
            setData(view)
            setError('')
            setLastRead(new Date())
            return settled ? settledPollMs : tabPollMs
          } catch (err) {
            if (disposed) return null
            failures++
            if (key === target.current)
              setError(
                err.name === 'AbortError'
                  ? '读取进度超时，将自动重试。'
                  : '进度暂不可用。' + (err.message ?? ''),
              )
            return backoff(settled ? settledPollMs : tabPollMs, failures)
          } finally {
            active = null
          }
        }
        let force = false
        const polling = poller(() => { const refreshNow = force; force = false; return tick(refreshNow) })
        refresh.current = () => { force = true; return polling.run() }
        return () => {
          disposed = true
          polling.stop()
          active?.abort()
          refresh.current = null
        }
      }, [sessionId, runKey])
      const selected = data?.selected?.key === selectedKey ? data.selected : null
      // The plan review carries its own title.
      const reviewing = selected?.mode === 'staged'
      return h(
        'section',
        { className: 'dtd-panel dtd-dashboard', 'aria-label': 'DAG 运行进度' },
        h('style', null, styles),
        !reviewing &&
          h(
            'div',
            { className: 'dtd-head' },
            // The tab title is cut short in a narrow sidebar; the full run ID leads the panel.
            selected
              ? h('h3', { className: 'dtd-run-name', 'data-dag-run-title': '' }, '工单 · ' + selected.runId)
              : h('h3', null, '运行进度'),
          ),
        error && h('p', { className: 'dtd-alert', role: 'status' }, data ? '数据可能已过期。' + error : error),
        !error && !data && h('p', { role: 'status' }, '正在读取运行进度…'),
        data?.runs.length === 0 &&
          h(
            'div',
            { className: 'dtd-section' },
            h('h4', null, sessionId ? '这个对话还没有启动工单运行' : '暂无运行记录'),
            h(
              'p',
              { className: 'dtd-hint' },
              sessionId
                ? '在这个对话里让队长用 dag_run 启动一轮工单，进度会显示在这里。'
                : '在项目的队长会话里用 dag_run 启动一轮工单，进度会显示在这里。',
            ),
          ),
        selected?.available === false &&
          h(
            'p',
            { role: 'status', className: 'dtd-alert' },
            selected.diagnostic || '这轮运行的持久记录暂不可读取。',
          ),
        selected &&
          selected.available !== false &&
          (selected.mode === 'staged'
            ? h(PlanReview, { run: selected, key: selected.key, refresh: () => refresh.current?.() })
            : h(RunWorkspace, { run: selected, key: selected.key, openChild, refresh: () => refresh.current?.() })),
        selected?.runReview?.key && h(RunReviewGate, { run: selected, key: selected.runReview.key,
          refresh: () => refresh.current?.() }),
        data?.runs.length > 0 && !selected && !error && h('p', { role: 'status' }, '正在读取所选运行…'),
      )
    }

    const tabId = 'dsh-agent-teams/progress'
    const tabKind = 'agent-teams'
    // Each run opens at its own address, so it gets its own sidebar tab and
    // reopening the same run reveals that tab.
    const runPrefix = 'dsh-resource://agent-teams/'
    const runAddress = (run) => runPrefix + run.key + '/' + run.runId
    function parseRun(address) {
      const match = /^dsh-resource:\/\/agent-teams\/([0-9a-f]{64})\/([a-z0-9][a-z0-9_-]{0,62})$/.exec(address ?? '')
      return match ? { key: match[1], runId: match[2] } : null
    }

    // Conversation header action. It appears once this conversation has started
    // a run and opens the newest run's tab; a run that starts later opens its
    // own tab by itself.
    function BoardEntry({ sessionId, openRun }) {
      const [runs, setRuns] = useState(null)
      useEffect(() => {
        let disposed = false,
          known = null,
          failures = 0,
          active = null
        // A failed read keeps the button's last known state and retries with backoff.
        // A hung read is aborted after 12s so the poller can try again; leaving
        // the page still aborts the request that is in flight.
        async function tick() {
          active = new AbortController()
          const timeout = setTimeout(() => active?.abort(), fetchTimeoutMs)
          try {
            const response = await fetch(dashboardUrl('', sessionId), { signal: active.signal, cache: 'no-store' })
            if (response.status === 404) return null
            if (!response.ok) throw new Error('HTTP ' + response.status)
            const view = await response.json()
            if (disposed) return null
            if (!Array.isArray(view?.runs)) throw new Error('invalid snapshot')
            failures = 0
            const fresh = view.runs.filter((run) => known && !known.has(run.key) && !run.complete)
            known = new Set(view.runs.map((run) => run.key))
            setRuns(view.runs)
            if (fresh.length) openRun(fresh[0])
            return entryPollMs
          } catch {
            return disposed ? null : backoff(entryPollMs, ++failures)
          } finally {
            clearTimeout(timeout)
            active = null
          }
        }
        const polling = poller(tick)
        return () => {
          disposed = true
          polling.stop()
          active?.abort()
        }
      }, [sessionId])
      if (!runs?.length) return null
      return h(
        'button',
        {
          type: 'button',
          title: '在右侧栏打开「工单 · ' + runs[0].runId + '」标签',
          style: {
            font: 'inherit',
            fontSize: '.85rem',
            color: 'inherit',
            background: 'transparent',
            border: '1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent))',
            borderRadius: '.5rem',
            padding: '.25rem .6rem',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
          // runs arrive newest first.
          onClick: () => openRun(runs[0]),
        },
        '查看工单',
      )
    }

    // Conversation card for one dag_run. It folds the durable dag_run tool call
    // and its result, so it stays in the transcript after the sidebar tab is
    // closed or the session is reopened.
    const cardKind = 'dsh-agent-teams/run'
    const resultText = (message) =>
      (message?.content ?? [])
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
    const resultFailed = (data) =>
      data.error !== undefined ||
      data.message?.isError === true ||
      (data.message?.content ?? []).some((b) => b?.type === 'tool-result' && b.isError === true)
    function runFromResult(message) {
      try {
        const result = JSON.parse(resultText(message))
        if (typeof result?.runId !== 'string' || !result.runId) return null
        return {
          runId: result.runId,
          tickets: (Array.isArray(result.tickets) ? result.tickets : []).map((t) => ({
            id: String(t?.id ?? ''),
            agent: typeof t?.agent === 'string' && t.agent ? t.agent : null,
          })),
        }
      } catch {
        return null
      }
    }
    const runCardDefinition = {
      kind: cardKind,
      target: 'chat',
      match: (event) => {
        if (event.type === 'tool/call' && event.data?.name === 'dag_run')
          return { id: String(event.data.callId), role: 'start' }
        if (event.type === 'tool/result' && event.data?.message?.source?.kind === 'tool')
          return { id: String(event.data.message.source.callId), role: 'update' }
        return null
      },
      start: () => ({ run: null }),
      update: (context, match) => {
        if (match.event.type !== 'tool/result' || resultFailed(match.event.data)) return context.state
        return { run: runFromResult(match.event.data.message) ?? context.state?.run ?? null }
      },
      buildViewNode: (context) =>
        context.start && context.state?.run
          ? {
              key: context.key,
              kind: cardKind,
              id: context.id,
              target: 'chat',
              anchorSeq: context.start.event.seq,
              location: context.start.location,
              visibility: 'visible',
              data: context.state.run,
            }
          : null,
    }
    const inTurn = (location) => location?.kind === 'turn' || location?.kind === 'step'

    // Members are the presets that own tickets, in ticket order, with their ticket counts.
    function runMembers(tickets) {
      const members = new Map()
      for (const t of tickets) members.set(t.agent ?? '', (members.get(t.agent ?? '') ?? 0) + 1)
      return [...members]
    }

    // Reads this conversation's run once on mount (a remount reads again). The
    // folded tool result is only the plan at dag_run time, so a successful read
    // shows the board's status plus the snapshot's members and ticket count.
    // No polling; the sidebar tab owns live progress.
    function RunCard({ run, sessionId, openRun }) {
      const [found, setFound] = useState(null)
      // null until the dashboard answers. false: the read failed, so the tool
      // result is an old snapshot and must not look like the live state.
      const [snapshot, setSnapshot] = useState(null)
      const [notice, setNotice] = useState('')
      useEffect(() => {
        let disposed = false
        const ctrl = new AbortController()
        const read = async (key) => {
          const response = await fetch(dashboardUrl(key, sessionId), { signal: ctrl.signal, cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        }
        void (async () => {
          try {
            const view = await read('')
            if (!Array.isArray(view?.runs)) throw new Error('宿主未返回有效的运行快照。')
            const hit = view.runs.find((r) => r.runId === run.runId)
            if (disposed) return
            if (!hit) {
              // The run is missing from the board list: treat it like a read
              // failure so the folded plan is marked as a historical snapshot
              // instead of passing the original ticket count off as live state.
              setSnapshot(false)
              return
            }
            // The list row is enough to open the right sidebar tab if the detail read fails.
            setFound(hit)
            const detail = view.selected?.key === hit.key ? view.selected : (await read(hit.key))?.selected
            if (disposed) return
            if (!detail || !Array.isArray(detail.tickets)) {
              setSnapshot(false)
              return
            }
            if (detail.key) setFound(detail)
            setSnapshot(detail)
          } catch {
            if (!disposed) setSnapshot(false)
          }
        })()
        return () => {
          disposed = true
          ctrl.abort()
        }
      }, [sessionId, run.runId])
      const live = Boolean(snapshot && Array.isArray(snapshot.tickets))
      const historical = snapshot === false
      const unreadable = live && snapshot.available === false
      const roster = live && !unreadable ? snapshot.tickets : run.tickets
      const members = runMembers(roster)
      const ids = members.map(([id]) => id)
      const presets = live && !unreadable ? snapshot.presets : null
      const state = live ? runMode(snapshot) : ''
      const meta = historical
        ? '旧快照 · ' + run.tickets.length + ' 张工单'
        : unreadable
          ? state
          : [state, roster.length + ' 张工单'].filter(Boolean).join(' · ')
      return h(
        'section',
        { className: 'dtd-dashboard dtd-run-card', 'data-dag-run-card': run.runId },
        h('style', null, styles),
        h(
          'header',
          { className: 'dtd-run-card-head' },
          h('span', { className: 'dtd-run-card-title', title: run.runId }, '工单 · ' + run.runId),
          h('span', { className: 'dtd-run-card-meta', 'data-dag-run-state': historical ? '旧快照' : state }, meta),
          h(
            'button',
            {
              type: 'button',
              title: '在右侧栏打开「工单 · ' + run.runId + '」标签',
              onClick: () => (found ? openRun(found) : setNotice('找不到这轮运行的记录，可能已被删除或不属于当前对话。')),
            },
            '查看工单',
          ),
        ),
        historical &&
          h('p', { role: 'status', className: 'dtd-alert' }, '读取失败，以下是旧快照，不是当前状态。'),
        !unreadable &&
          members.length > 0 &&
          h(
            'div',
            { className: 'dtd-run-card-members' },
            members.map(([id, count]) =>
              h(
                'span',
                { key: id || 'default', className: 'dtd-run-card-member', 'data-dag-member': id },
                h(Avatar, { color: memberColor(ids, id), size: 20 }),
                memberName(id, presets) + ' · ' + count + ' 张',
              ),
            ),
          ),
        unreadable &&
          h(
            'p',
            { role: 'status', className: 'dtd-alert' },
            snapshot.diagnostic || '这轮运行的持久记录暂不可读取。',
          ),
        notice && h('p', { role: 'status', className: 'dtd-alert' }, notice),
      )
    }

    // Live turns show the card at the tool call; closed turns fold their tool
    // rows, so the turn tail shows the same cards below the reply.
    function RunCardNode({ node, sessionId, openRun }) {
      if (inTurn(node.location) && node.location.turn?.status === 'closed') return null
      return h(RunCard, { run: node.data, sessionId, openRun })
    }
    function RunTurnCards({ sessionId, turn, useChat, openRun }) {
      const nodes = useChat((snapshot) => snapshot.nodes)
      if (turn?.status !== 'closed') return null
      const cards = [...(nodes?.values?.() ?? [])].filter(
        (n) => n.kind === cardKind && inTurn(n.location) && n.location.turn?.turn === turn.turn,
      )
      if (!cards.length) return null
      return h(
        'div',
        { 'data-dag-turn-cards': '' },
        cards.map((n) => h(RunCard, { key: n.key, run: n.data, sessionId, openRun })),
      )
    }

    function Panel({ view, form, scope }) {
      if (view === 'summary') return '并发工单、预设 Agent、验收超时与验收命令。'
      if (!form || form.state.status !== 'ready' || !form.state.value || form.state.revision === undefined) {
        return h(
          'p',
          { role: 'status' },
          form?.state.status === 'loading' ? '正在读取插件配置…' : '宿主配置暂不可用，请确认插件已启用。',
        )
      }
      return h(Editor, { form, scope })
    }

    // Bundle-detail Agent preset view. It reads and writes the same settings
    // namespace as the row configuration page through the host's config form.
    function AgentsPage({ readConfig, watchConfig, saveConfig }) {
      const [state, setState] = useState(readConfig)
      useEffect(() => watchConfig(() => setState(readConfig())), [])
      return h(Panel, { view: 'page', scope: 'agents', form: { state, mutate: saveConfig } })
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The Agent preset page needs the settings service; hosts without it
        // keep the row configuration page only.
        ctx.inject?.(['configForms'], (scope) => {
          const form = scope.configForms.get('dsh-agent-teams')
          const face = () => ({
            readConfig: () => form.getSnapshot(),
            watchConfig: (listener) => form.subscribe(listener),
            saveConfig: (ops, revision) => form.mutate(ops, revision),
          })
          scope.effect(() =>
            scope.slots.inject('plugins.bundle.config', () =>
              scope.slots.register({ name: 'plugins.bundle.config', key: 'dsh-agent-teams', inject: face }, AgentsPage),
            ),
          )
        })
        ctx.effect(() =>
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register({ name: 'plugins.row.config', key: 'dsh-agent-teams#dsh-agent-teams' }, Panel),
          ),
        )
        // The board lives only in the conversation right sidebar, one 「工单 · <runId>」 tab per run.
        // Worker transcripts are continuable subagent sessions under the captain (spawn with a fixed child ID).
        // Newer hosts list them in the parent's catalog first; older ones open by ID.
        let openChild = null
        ctx.inject?.(['sessions'], (scope) => {
          const sessions = scope.sessions
          openChild = async (parentSessionId, childSessionId) => {
            const workspace = scope.get?.('uiWorkspace')
            if (!sessions.open && workspace?.openSession) {
              workspace.openSession({ parentSessionId, childSessionId, mode: 'continuable' })
              return
            }
            if (sessions.openSubagent && sessions.refreshSubagents) {
              await sessions.refreshSubagents(parentSessionId)
              const kept = sessions.subagentAddress?.(childSessionId)
              sessions.openSubagent(
                kept?.parentSessionId === parentSessionId ? kept : { parentSessionId, childSessionId, mode: 'continuable' },
              )
            } else {
              sessions.open?.(childSessionId)
            }
            scope.get?.('layout')?.selectPanel?.(null)
          }
          return () => {
            openChild = null
          }
        })
        ctx.inject?.(['sidebarRight', 'sidebarRightTabs'], (native) => {
          native.effect(() =>
            native.sidebarRightTabs.register({
              id: tabId,
              kind: tabKind,
              patterns: [runPrefix + '**'],
              canOpen: (address) => parseRun(address) !== null,
              title: (address) => {
                const run = parseRun(address)
                return run ? '工单 · ' + run.runId : '工单进度'
              },
            }),
          )
          native.effect(() =>
            native.slots.inject('sidebar.right.pane.tab', () =>
              // The pane gives the tab its height; this element owns the scrolling.
              native.slots.register({ name: 'sidebar.right.pane.tab', key: tabId }, ({ sessionId, useTabInfo }) => {
                const run = parseRun(useTabInfo?.().tab?.contentId)
                return h(
                  'div',
                  { style: { height: '100%', overflowY: 'auto', padding: '0 .75rem 1.5rem', boxSizing: 'border-box' } },
                  h(Dashboard, {
                    key: run?.key ?? 'latest',
                    sessionId,
                    runKey: run?.key,
                    openChild: (parent, child) => openChild?.(parent, child),
                  }),
                )
              }),
            ),
          )
          native.effect(() =>
            native.slots.inject('conversation.session.header.actions', () =>
              native.slots.register(
                {
                  name: 'conversation.session.header.actions',
                  id: 'agent-teams-entry',
                  order: 55,
                  inject: () => ({
                    openRun: (run) => native.sidebarRight.openResource(runAddress(run), { kind: tabKind }),
                  }),
                },
                BoardEntry,
              ),
            ),
          )
          const cardFace = () => ({
            openRun: (run) => native.sidebarRight.openResource(runAddress(run), { kind: tabKind }),
          })
          native.effect(() =>
            native.slots.inject('conversation.chat.node', () =>
              native.slots.register({ name: 'conversation.chat.node', key: cardKind, inject: cardFace }, RunCardNode),
            ),
          )
          native.effect(() =>
            native.slots.inject('conversation.chat.turnTail', () =>
              native.slots.register(
                { name: 'conversation.chat.turnTail', id: 'agent-teams-run-cards', order: 55, inject: cardFace },
                RunTurnCards,
              ),
            ),
          )
        })
        // The run card folds durable dag_run tool events; hosts without the
        // conversation service keep the header entry only.
        ctx.inject?.(['uiConversation'], (scope) => {
          scope.effect(() => scope.uiConversation.events.register(runCardDefinition))
        })
      },
    }
  },
})
