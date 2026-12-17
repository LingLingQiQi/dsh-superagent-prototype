/** Conservative, replayable checks before requesting quiet router completion. */
import type { SessionEvent } from '@deepseek-ai/dsh-session'

export type RouterCompletion = { kind: 'routed'; triggerIds: readonly string[] } | { kind: 'internal' }

/** Complete only a sole call with fully covered candidates, or internal-only receipts. */
export function mayCompleteRouterTurn(events: readonly SessionEvent[], toolName: string, request: RouterCompletion): boolean {
  const start = events.findLastIndex(event => event.type === 'turn/start')
  if (start < 0) return false
  const turn = events.slice(start + 1)
  const assistant = turn.findLast(event => event.type === 'assistant/message')
  if (assistant?.type !== 'assistant/message') return false
  const calls = assistant.data.message.content.filter(block => block.type === 'tool-call')
  if (calls.length !== 1 || calls[0]?.name !== toolName) return false
  const candidates = new Set<string>()
  let receipts = 0, humans = 0
  for (const event of turn) {
    if (event.type !== 'user/message') continue
    const message = event.data
    if (message.source.kind === 'user') { humans++; continue }
    if (message.source.kind !== 'dsh-superagent') {
      if (['runtime-context', 'time-context', 'skill-catalog', 'agent-instructions'].includes(message.source.kind)) continue
      return false
    }
    for (const block of message.content) {
      if (block.type !== 'text') return false
      let value: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(block.text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
        value = parsed as Record<string, unknown>
      } catch { return false }
      if (value.kind === 'candidate' && typeof value.trigger_id === 'string') {
        candidates.add(value.trigger_id)
        if (Array.isArray(value.batch)) for (const item of value.batch) {
          if (!item || typeof item !== 'object' || !('trigger_id' in item) || typeof item.trigger_id !== 'string') return false
          candidates.add(item.trigger_id)
        }
      } else if ('ticket_ended' in value || 'subscription_changes' in value || 'settings_saved' in value || 'prompt_config_saved' in value) {
        receipts++
      } else return false
    }
  }
  if (request.kind === 'internal') return receipts > 0 && humans === 0 && candidates.size === 0
  return candidates.size > 0 && humans <= candidates.size && [...candidates].every(id => request.triggerIds.includes(id))
}
