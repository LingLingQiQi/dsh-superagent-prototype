/** Turn completion is based on recorded work, not on the tool's name alone. */
import { expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mayCompleteRouterTurn } from '../src/app/router-turn-policy.ts'

function events(values: unknown[], tools = ['orchestrator_route'], human = false): SessionEvent[] {
  return [
    { type: 'turn/start', data: { turn: 1 } },
    ...human ? [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }] : [],
    ...values.map(value => ({ type: 'user/message', data: { source: { kind: 'dsh-superagent' }, content: [{ type: 'text', text: JSON.stringify(value) }] } })),
    { type: 'assistant/message', data: { message: { content: tools.map(name => ({ type: 'tool-call', name })) } } },
  ] as SessionEvent[]
}
const candidate = { kind: 'candidate', trigger_id: 'a', batch: [{ trigger_id: 'b' }] }
it('requires all candidate batch members and one sole routing call', () => {
  expect(mayCompleteRouterTurn(events([candidate], undefined, true), 'orchestrator_route', { kind: 'routed', triggerIds: ['a', 'b'] })).toBe(true)
  expect(mayCompleteRouterTurn(events([candidate]), 'orchestrator_route', { kind: 'routed', triggerIds: ['a'] })).toBe(false)
  expect(mayCompleteRouterTurn(events([candidate], ['orchestrator_route', 'orchestrator_reply']), 'orchestrator_route', { kind: 'routed', triggerIds: ['a', 'b'] })).toBe(false)
  expect(mayCompleteRouterTurn([], 'orchestrator_route', { kind: 'routed', triggerIds: ['a'] })).toBe(false)
})
it.each(['worker_report', 'worker_attention', 'follow_up', 'unknown'])('keeps %s actionable alongside successful routing', kind => {
  expect(mayCompleteRouterTurn(events([candidate, { kind }]), 'orchestrator_route', { kind: 'routed', triggerIds: ['a', 'b'] })).toBe(false)
})
it('quiet finish is available for known internal receipts, never a greeting or unanswered candidate', () => {
  const finish = (values: unknown[], human = false) => mayCompleteRouterTurn(events(values, ['orchestrator_finish'], human), 'orchestrator_finish', { kind: 'internal' })
  expect(finish([{ ticket_ended: { ticket_id: 't' } }])).toBe(true)
  expect(finish([{ ticket_ended: 't' }], true)).toBe(false)
  expect(finish([candidate])).toBe(false)
  expect(finish([{ kind: 'worker_report', state: 'ready' }])).toBe(false)
  expect(finish([])).toBe(false)
})
it('does not swallow actionable notices from other runtime plugins', () => {
  const history = events([candidate])
  history.splice(1, 0, { type: 'user/message', data: { source: { kind: 'tool-jobs', form: 'notice' },
    content: [{ type: 'text', text: 'Background task completed' }] } } as unknown as SessionEvent)
  expect(mayCompleteRouterTurn(history, 'orchestrator_route', { kind: 'routed', triggerIds: ['a', 'b'] })).toBe(false)
})
