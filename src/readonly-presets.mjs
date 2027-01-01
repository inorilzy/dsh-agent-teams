const ids = {
  worker: 'dsh-agent-teams-readonly-worker',
  investigation: 'dsh-agent-teams-readonly-investigation',
}

function definition(role, allow) {
  return {
    id: ids[role],
    name: role === 'worker' ? 'Agent Teams — Read-only worker' : 'Agent Teams — Investigation',
    description: 'Native read-only tools for Agent Teams; does not inherit the captain tool registry.',
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '' } },
      { id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions', config: { maxBytes: 65536 } },
      { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { read: true, readImage: true, write: false, edit: false, applyPatch: false } },
      { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
      { id: 'tool-web', name: '@deepseek-ai/dsh-tool-web', config: { search: true, fetch: true, searchTimeoutMs: 60000 } },
      { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: [...allow] } },
    ],
  }
}

async function registerPreset(registry, def) {
  let release
  try {
    release = await registry.register(def)
    const resolved = await registry.resolve(def.id)
    if (!resolved || resolved.id !== def.id || resolved.broken !== undefined)
      throw new Error(String(resolved?.broken?.message ?? resolved?.broken ?? 'preset not selectable'))
    return { id: def.id, release }
  } catch (error) {
    if (typeof release === 'function') await Promise.resolve().then(release).catch(() => {})
    return { error: new Error(`Cannot activate native read-only preset ${def.id}: ${error?.message ?? error}`, { cause: error }) }
  }
}

export function createReadOnlyPresets(ctx, allowlists) {
  let entries
  let disposed = false
  function mount(registry) {
    if (entries) return entries
    if (disposed || !registry || typeof registry.register !== 'function' || typeof registry.resolve !== 'function') return undefined
    entries = new Map()
    for (const role of Object.keys(ids)) entries.set(role, registerPreset(registry, definition(role, allowlists[role])))
    return entries
  }

  // Persisted child sessions must resolve these IDs even before another dispatch.
  mount(ctx.get?.('agentPresets'))
  ctx.inject?.(['agentPresets'], scope => {
    mount(scope?.get?.('agentPresets') ?? scope?.agentPresets)
  })

  return {
    async options(role) {
      if (disposed) throw new Error('Native read-only preset manager is disposed')
      const registry = ctx.get?.('agentPresets')
      const mounted = entries ?? mount(registry)
      if (!mounted) {
        if (!registry) return {} // Older preset-free, native hosts.
        throw new Error('Host does not support the native read-only preset registry')
      }
      const entry = await mounted.get(role)
      if (entry.error) throw entry.error
      return { agentPreset: entry.id }
    },
    async dispose() {
      disposed = true
      const registrations = [...(entries?.values() ?? [])]
      entries = undefined
      await Promise.allSettled(registrations.map(async pending => {
        const entry = await pending
        await entry.release?.()
      }))
    },
  }
}
