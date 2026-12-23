const dimensions = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const atom = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200
const count = (n) => Number.isSafeInteger(n) && n >= 0
const outcomeTypes = ['assistant/message', 'assistant/attempt']

export function normalizePrices(value) {
  if (value === undefined) return undefined
  if (!value || !atom(value.version) || !Array.isArray(value.routes) || value.routes.length > 100)
    throw new TypeError('usage_prices needs a version and at most 100 route prices')
  const seen = new Set()
  const routes = value.routes.map(r => {
    if (!r || !atom(r.provider) || !atom(r.model) ||
        !dimensions.every(k => count(r[k]) && r[k] <= 1_000_000_000_000))
      throw new TypeError('Usage prices require four non-negative USD micros-per-million token rates')
    const key = JSON.stringify([r.provider, r.model])
    if (seen.has(key)) throw new TypeError('Duplicate usage price route')
    seen.add(key)
    return { provider: r.provider, model: r.model, ...Object.fromEntries(dimensions.map(k => [k, r[k]])) }
  })
  return { version: value.version, routes }
}

export function normalizeUsage(value) {
  if (!value || !count(value.inputTokens) || !count(value.outputTokens)) return null
  return Object.fromEntries([...dimensions, 'totalTokens', 'reasoningTokens'].map(k =>
    [k, count(value[k]) ? value[k] : null]))
}

export function estimate(each, prices) {
  const usage = each.usage
  const price = prices?.routes.find(r => r.provider === each.provider && r.model === each.model)
  if (!usage || !price) return null
  const known = dimensions.reduce((n, k) => n + BigInt(usage[k] ?? 0), 0n)
  const complete = usage.totalTokens !== null && known === BigInt(usage.totalTokens)
  if ((!complete && dimensions.some(k => usage[k] === null)) ||
      (usage.totalTokens !== null && known !== BigInt(usage.totalTokens))) return null
  const micros = (dimensions.reduce((n, k) => n + BigInt(usage[k] ?? 0) * BigInt(price[k]), 0n) + 999999n) / 1000000n
  return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? { micros: Number(micros), priceVersion: prices.version } : null
}

export function validCostMicros(cost) {
  return cost !== null && typeof cost === 'object' && count(cost.micros) ? cost.micros : null
}

export function usageSummary(rows) {
  if (!rows.length) return { state: 'unknown', requests: 0, missingUsage: 0, unpriced: 0, pricedMicros: null }
  const missingUsage = rows.filter(r => r?.usage == null).length
  const priced = rows.map(r => validCostMicros(r?.cost)).filter(m => m !== null)
  const subtotal = priced.reduce((n, m) => n + m, 0)
  return { state: missingUsage === rows.length ? 'unknown' : missingUsage ? 'partial' : 'reported',
    requests: rows.length, missingUsage, unpriced: rows.length - priced.length,
    pricedMicros: priced.length && Number.isSafeInteger(subtotal) ? subtotal : null }
}

export class UsageStream {
  #callbacks = new Map()
  #attempts = new WeakMap()
  #routes = new WeakMap()
  select(agent, turn, step, route) {
    if (agent && this.#callbacks.has(agent.id) && route) this.#routes.set(agent, { turn, step, route })
  }
  register(childId, record) { this.#callbacks.set(childId, record) }
  unregister(childId) { this.#callbacks.delete(childId) }
  observe(agent, frame) {
    if (!agent || !frame || !atom(frame.attemptId)) return
    let attempts = this.#attempts.get(agent)
    if (frame.type === 'start') {
      const record = this.#callbacks.get(agent.id)
      if (!record || !count(frame.turn) || !count(frame.step)) return
      if (!attempts) this.#attempts.set(agent, attempts = new Map())
      if (attempts.has(frame.attemptId)) return
      // 宿主若不对中止/出错的流发 end，悬挂条目会占满 32 个槽。淘汰最旧的一条，而不是拒收之后所有用量。
      if (attempts.size >= 32) attempts.delete(attempts.keys().next().value)

      let route
      const selected = this.#routes.get(agent)
      if (selected?.turn === frame.turn && selected?.step === frame.step) route = selected.route
      else { try { route = agent.model?.current?.() } catch {} }
      attempts.set(frame.attemptId, { record, provider: atom(route?.provider) ? route.provider : null,
        model: atom(route?.model) ? route.model : null, turn: frame.turn, step: frame.step, usage: null,
        lastIndex: -1, finish: null })
      return
    }
    const call = attempts?.get(frame.attemptId)
    if (!call) return
    if (frame.type === 'chunk' && count(frame.index) && frame.index > call.lastIndex) {
      call.lastIndex = frame.index
      if (frame.chunk?.type === 'usage') call.usage = normalizeUsage(frame.chunk.usage)
      if (frame.chunk?.type === 'finish') call.finish = frame.chunk.reason?.kind ?? frame.chunk.finish?.kind ?? null
    } else if (frame.type === 'end') {
      attempts.delete(frame.attemptId)
      if (frame.outcome?.kind !== 'committed' || !outcomeTypes.includes(frame.outcome.eventType) ||
          !count(frame.outcome.seq)) return
      const { record, lastIndex, ...details } = call
      record({ ...details, seq: frame.outcome.seq, outcome: frame.outcome.eventType,
        finish: atom(details.finish) ? details.finish : null })
    }
  }
}
