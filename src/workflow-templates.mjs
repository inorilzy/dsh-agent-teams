import { prepareFinalPlan } from './final-plan.mjs'
const phases = {
  design: ['设计', 'Inspect the existing behavior, settle requirements, interfaces and implementation boundaries. Do not implement the feature.', 'Record decisions, affected paths, and testable acceptance criteria.'],
  implement: ['实现', 'Read the integrated design record before changing code. Implement the feature and targeted tests; do not silently change the design.', 'Deliver the behavior and tests specified in the design.'],
  acceptance: ['验收', 'Exercise the implemented behavior against the design criteria and run the relevant checks. Do not fix production code in this stage.', 'Record commands, results and any environment gaps. Do not declare acceptance if a required check is missing or fails.'],
  review: ['审查', 'Independently review the feature diff against the design and acceptance criteria. Do not change production code.', 'Record reviewed scope, findings and disposition. Report blocking findings instead of marking the ticket complete.'],
  reproduce: ['复现', 'Reproduce the bug on the unmodified baseline. Do not fix it or commit a failing test to the normal test suite.', 'Record the exact steps or command, expected and actual behavior, and a failing trace. If it cannot be reproduced, report a blocker.'],
  fix: ['修复', 'Use the reproduction record to identify the cause. Make the smallest fix and add a regression test that would fail on the baseline.', 'Deliver the root-cause fix and a passing regression test.'],
  regression: ['回归', 'Rerun the reproduction and the relevant regression tests on the fixed version. Do not repair production code in this stage.', 'Record proof that the reproduction no longer fails and that existing relevant behavior still passes.'],
  baseline: ['行为基线', 'Characterize the current public behavior before modifying production code. Capture runnable tests or repeatable observations.', 'Record the preserved behavior and the checks for proving it.'],
  batch: ['分批修改', 'Make only the scoped refactoring for this batch. Re-run the applicable baseline checks; do not introduce a behavior change.', 'Deliver a small internally consistent batch and evidence that the behavior it touches is unchanged.'],
  full: ['全量验证', 'Run the full applicable test suite and compare behavior against the original baseline. Do not repair production code in this stage.', 'Record coverage, exact commands and observed results. Report a blocker if the full applicable suite cannot pass or cannot run.'],
}
const workflows = {
  feature: ['design', 'implement', 'review', 'acceptance'],
  fix: ['reproduce', 'fix', 'regression'],
  refactor: ['baseline', 'batch', 'full'],
}
export const templateNames = Object.keys(workflows).join('|')
export const templateUsage = '/dag template <' + templateNames + '> <goal>'

function boundedText(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
    throw new TypeError(field + ' must be non-empty text of at most ' + limit + ' characters')
  return value.trim()
}

export function parseTemplateCommand(command) {
  if (!/^template(?=$|\s)/u.test(command)) return undefined
  const [, template, goal] = /^template\s+(\S+)(?:\s+([\s\S]*))?$/u.exec(command) ?? []
  if (!Object.hasOwn(workflows, template) || !goal?.trim() || goal.length > 8000 || goal.includes('\0'))
    return { error: 'Usage: ' + templateUsage + ' (goal: 1–8000 characters)' }
  return { template, goal: goal.trim() }
}

export function draftWorkflow({ template, spec_id: specId, goal: rawGoal, batches }, agents = {}) {
  if (typeof template !== 'string' || !Object.hasOwn(workflows, template))
    throw new TypeError('Unknown workflow template; use ' + templateNames)
  if (typeof specId !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/u.test(specId) ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/u.test(specId))
    throw new TypeError('spec_id must be a portable slug: 1–80 lowercase letters, digits, hyphens or underscores, starting with a letter or digit')
  const goal = boundedText(rawGoal, 'goal', 8000)
  if (template === 'refactor') {
    if (!Array.isArray(batches) || batches.length < 1 || batches.length > 8)
      throw new TypeError('refactor requires 1–8 ordered batch scopes')
    batches = Array.from(batches, (scope, i) => boundedText(scope, 'batches[' + i + ']', 2000))
    if (new Set(batches).size !== batches.length) throw new TypeError('refactor batch scopes must be distinct')
  } else if (batches !== undefined) {
    throw new TypeError('batches is only supported by the refactor template')
  }

  // Records are tracked in the assigned worktree, not in shared scratch space:
  // an integrated predecessor's evidence survives handoff, recovery and cleanup.
  const records = '.agent-teams/' + specId + '/'
  const ids = workflows[template].flatMap(id => id === 'batch'
    ? batches.map((scope, i) => ({ id: 'batch-' + (i + 1), phase: id, scope, number: i + 1 }))
    : [{ id, phase: id }])
  const tickets = ids.map(({ id, phase, scope, number }, i) => {
    const [label, instructions, criterion] = phases[phase]
    // The final stage submits a receipt, never another product commit.
    // Review writes a record, so do not assign it the read-only reviewer.
    const finalVerifier = i === ids.length - 1
    const agent = { implement: 'implementer', batch: 'implementer', fix: 'debugger' }[phase]
    const record = records + id + '.md'
    return {
      id,
      ...(agent && Object.hasOwn(agents, agent) ? { agent } : {}),
      ...(finalVerifier ? { finalVerifier } : {}),
      title: number ? label + ' ' + number : label,
      depends_on: i > 0 ? [ids[i - 1].id] : [],
      prompt: [
        'Workflow stage: ' + label + '. ' + instructions,
        scope ? 'Batch scope: ' + scope : '',
        'Overall goal (context; do not take over other stages): ' + goal,
        i > 0 ? 'Read preceding stage records in ' + records + ' from your checkout.' : '',
        finalVerifier
          ? 'Return only the structured verification receipt; do not edit files or commit evidence.'
          : 'Commit a concise stage record at ' + record + '. Never include credentials or sensitive raw output.',
        finalVerifier ? '' : 'If a required condition fails, report the blocker to the captain and do not produce a DAG-Complete receipt. Do not create a repair loop yourself.',
      ].filter(Boolean).join('\n\n'),
      acceptance: finalVerifier ? [criterion] : [criterion, 'Commit the stage record at ' + record + '.'],
      ...(['design', 'review', 'reproduce'].includes(phase)
        ? { files: [record] } : {}),
    }
  })
  return prepareFinalPlan({ spec_id: specId, max_workers: 1, tickets }, agents)
}
