/** A handback-only resumed assignment cannot replace an already delivered result with a dropped result. */
import { afterEach, expect, it } from 'vitest'
import { latestAssignment, latestReport } from '../src/core/index.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

async function resumed() {
  h = await startRuntime()
  const accepted = await h.acceptedTicket(feishu('1', '@bot Create a document'))
  await h.runTool(accepted.sessionId, 'orchestrator_report', { state: 'ready', summary: 'Document delivered.' })
  await h.runtime.idle()
  const message = feishu('2', 'An unrelated question', { root_id: 'om_1', mentions: [] })
  h.runtime.receive(message)
  await h.runtime.idle()
  h.step(accepted.sessionId)
  return { ...accepted, message }
}

it('records the no-op receipt separately, retains the successful result and does not relay it as a new delivery', async () => {
  const { ticket, sessionId, message } = await resumed()
  await h!.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'Unrelated question.' })
  h!.deliveries.mockClear()
  const reply = await h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Question handed back.', followup_noop: true })
  await h!.runtime.idle()
  const updated = h!.runtime.store.tickets.get(ticket.id)!
  expect(reply).toMatchObject({ reported: true, notification: 'internal_only' })
  expect(updated.ended).toMatchObject({ outcome: 'completed' })
  expect(latestReport(updated)).toMatchObject({ state: 'ready', summary: 'Document delivered.' })
  expect(latestAssignment(updated)?.followupNoop).toMatchObject({ summary: 'Question handed back.', triggerIds: [message.id] })
  expect(h!.relays(h!.runtime.masterId).filter(item => item.kind === 'worker_report')).toEqual([])
})

it('refuses a no-op while a resumed message has not been handed back', async () => {
  const { ticket, sessionId } = await resumed()
  await expect(h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do.', followup_noop: true }))
    .rejects.toThrow(/no-op follow-up/)
  expect(h!.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
})

it('refuses a no-op after work was acknowledged, even if later handed back', async () => {
  const { sessionId, message } = await resumed()
  await h!.runTool(sessionId, 'orchestrator_ack', { trigger_id: message.id, text: 'I will handle this.' })
  await h!.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'Actually unrelated.' })
  await expect(h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do.', followup_noop: true }))
    .rejects.toThrow(/no-op follow-up/)
})

it('does not let a new assignment hide its failure behind the no-op flag', async () => {
  h = await startRuntime()
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot Create a document'))
  await expect(h.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do.', followup_noop: true }))
    .rejects.toThrow(/no-op follow-up/)
})

it('refuses a no-op after a failure report instead of erasing the failure', async () => {
  const { sessionId, message } = await resumed()
  await h!.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'Unrelated.' })
  await h!.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'An operation failed.' })
  await expect(h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do.', followup_noop: true }))
    .rejects.toThrow(/no-op follow-up/)
})

it('refuses a no-op with an unanswered human question', async () => {
  const { sessionId, message } = await resumed()
  await h!.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'Unrelated.' })
  await expect(h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'Nothing to do.',
    followup_noop: true, human_action: 'Should I continue?' })).rejects.toThrow(/no-op follow-up/)
})

it('does not let a worker answer a message after it handed the message back', async () => {
  const { sessionId, message } = await resumed()
  await h!.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: message.id, reason: 'Unrelated.' })
  await expect(h!.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Answer text.', reply_to_trigger_id: message.id }))
    .rejects.toThrow(/An answer must name/)
})

it('keeps ordinary dropped reports terminal and visible', async () => {
  const { ticket, sessionId } = await resumed()
  const reply = await h!.runTool(sessionId, 'orchestrator_report', { state: 'dropped', summary: 'The assigned work was abandoned.' })
  expect(reply).toMatchObject({ notification: 'orchestrator' })
  expect(h!.runtime.store.tickets.get(ticket.id)?.ended).toMatchObject({ outcome: 'dropped' })
})
