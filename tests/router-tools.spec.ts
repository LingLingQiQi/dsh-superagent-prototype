/** Regressions for greeting completion, route failures, and atomic direct answers. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })

async function candidate(id: string, text = 'hello') {
  const trigger = feishu(id, text)
  h.runtime.receive(trigger); await h.runtime.idle()
  return trigger
}
function frame(triggerId: string, name = 'orchestrator_route') {
  vi.spyOn(h.agents.get(h.runtime.masterId)!.session, 'snapshotEvents').mockReturnValue([
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'user/message', data: { source: { kind: 'dsh-superagent' }, content: [{ type: 'text', text: JSON.stringify({ kind: 'candidate', trigger_id: triggerId }) }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name }] } } },
  ] as SessionEvent[])
}
it('ignore keeps the model alive so a greeting is not swallowed', async () => {
  const trigger = await candidate('11', 'hi')
  frame(trigger.id)
  const concludeTurn = vi.fn()
  await h.tools.get(h.runtime.masterId)!.get('orchestrator_route')!.execute({ decisions: [{ kind: 'ignore', trigger_id: trigger.id, reason: 'Greeting' }] },
    { signal: new AbortController().signal, concludeTurn })
  expect(concludeTurn).not.toHaveBeenCalled()
})
it.each(['refused', 'continue'])('does not terminate a %s route', async mode => {
  const trigger = await candidate('12', 'Make a PDF')
  frame(trigger.id)
  const concludeTurn = vi.fn()
  await h.tools.get(h.runtime.masterId)!.get('orchestrator_route')!.execute({
    decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'PDF', worktree_name: 'pdf', ...(mode === 'continue' ? { acknowledgement: 'Creating PDF.' } : {}) }],
    continuation: mode === 'continue' ? 'continue' : 'auto',
  }, { signal: new AbortController().signal, concludeTurn })
  expect(concludeTurn).not.toHaveBeenCalled()
})
it('answers a greeting and settles its candidate without terminal control', async () => {
  const trigger = await candidate('13', 'hi')
  const concludeTurn = vi.fn()
  const result = await h.tools.get(h.runtime.masterId)!.get('orchestrator_answer')!.execute({ trigger_id: trigger.id, text: 'Hello!' },
    { signal: new AbortController().signal, concludeTurn })
  expect(result).toMatchObject({ status: 'sent' })
  expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeDefined()
  expect(h.runtime.store.tickets.list()).toEqual([])
  expect(concludeTurn).not.toHaveBeenCalled()
})
it('rejects silent finish while a human candidate requires a reply', async () => {
  const trigger = await candidate('14', 'hi')
  frame(trigger.id, 'orchestrator_finish')
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_finish', {})).rejects.toThrow('still requires')
})
it('rolls back an answer if candidate completion fails', async () => {
  const trigger = await candidate('15', 'hi')
  vi.spyOn(h.runtime.engine, 'decide').mockImplementation(() => { throw new Error('Decision failed') })
  const before = h.runtime.store.db.prepare('SELECT count(*) AS n FROM outbox').get()
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_answer', { trigger_id: trigger.id, text: 'Hello!' })).rejects.toThrow('Decision failed')
  expect(h.runtime.store.db.prepare('SELECT count(*) AS n FROM outbox').get()).toEqual(before)
  expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeUndefined()
})
it('does not settle a batch by answering only one of its questions', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('21', 'What is Remotion?'), second = feishu('22', 'What is Motion?', { root_id: 'om_21' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const before = h.runtime.store.db.prepare('SELECT count(*) AS n FROM outbox').get()
  await expect(h.runTool(h.runtime.masterId, 'orchestrator_answer', { trigger_id: second.id, text: 'One answer' }))
    .rejects.toThrow('Answer every question')
  expect(h.runtime.store.db.prepare('SELECT count(*) AS n FROM outbox').get()).toEqual(before)
  for (const trigger of [first, second]) {
    expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeUndefined()
    await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'answer', trigger_id: trigger.id, text: 'Answer to ' + trigger.text })
  }
  await h.route({ kind: 'ignore', trigger_id: second.id, reason: 'Both questions answered' })
  for (const trigger of [first, second]) expect(h.runtime.store.triggers.disposition(trigger.id)?.decisionId).toBeDefined()
})
