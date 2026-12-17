/** Stable desktop conversations route first; answer authorization follows actual ownership, not subscriptions. */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, answerOwners, type OutboundMessage, type Policy, type Trigger } from '../src/core/index.ts'
import { desktopKind, desktopTrigger } from '../src/sources/desktop.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { SettingsSchema } from '../src/policy.ts'

function fixture() {
  const repo = new MemoryRepositories()
  const sources = new SourceRegistry(() => SettingsSchema.parse({}))
  sources.register(desktopKind)
  const messages = new Map<string, OutboundMessage>()
  const executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const policy: Policy = { version: 'test', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => false, confirmDispatch: () => 'off' }
  const engine = new Engine({ repo, scope: sources, policy: () => policy, executor,
    assessor: { request: vi.fn() }, outbox: { send: message => { messages.set(message.id, message) },
      status: id => messages.has(id) ? 'pending' : undefined, withdraw: id => { messages.delete(id) } } })
  const desktop = (text: string) => desktopTrigger({ text, actor: 'person', thread: 'conversation' })
  const receive = (trigger: Trigger) => { engine.receive(trigger); engine.evaluateDue(); return trigger }
  const accept = (trigger: Trigger) => {
    receive(trigger)
    const result = engine.decide(trigger.id, { kind: 'accept', title: trigger.text, scope: trigger.text, reason: 'explicit request' })
    const ticket = repo.tickets.get(result.ticketId!)!
    engine.assignmentStarted(ticket.id, ticket.assignments.at(-1)!.id)
    return ticket.id
  }
  const settle = (trigger: Trigger) => engine.decide(trigger.id, { kind: 'ignore', reason: 'Direct conversation, no new task.' })
  return { repo, sources, engine, executor, messages, desktop, receive, accept, settle }
}

describe('desktop router-first intake', () => {
  it('preserves one conversation and old subscriptions without waking completed or running workers for chat', () => {
    const h = fixture()
    const origin = h.desktop('Create hello PDF')
    const ticketId = h.accept(origin)
    const thread = h.repo.threads.get('desktop:desktop:conversation')!
    expect(thread.subscriptions).toEqual([ticketId])
    h.engine.report(ticketId, { state: 'ready', summary: 'PDF is ready' })
    h.executor.start.mockClear()
    for (const text of ['Remotion?', 'Motion?', 'hi']) {
      const question = h.receive(h.desktop(text))
      expect(question.threads).toEqual(origin.threads)
      expect(h.repo.triggers.disposition(question.id)?.fanout).toEqual([])
      expect(answerOwners(question, h.repo)).toEqual([])
      h.engine.reply({ purpose: 'answer', triggerId: question.id, text: 'An answer' })
      expect([...h.messages.values()].at(-1)).not.toHaveProperty('ticketId')
      h.settle(question)
    }
    expect(h.executor.start).not.toHaveBeenCalled()
    expect(h.repo.tickets.get(ticketId)).toMatchObject({ ended: { outcome: 'completed' },
      assignments: [{ report: { state: 'ready', summary: 'PDF is ready' } }] })
    const change = h.receive(h.desktop('Make that PDF larger'))
    h.engine.attach(ticketId, change.id)
    expect(h.executor.start).toHaveBeenCalledTimes(1)
    expect(answerOwners(change, h.repo).map(ticket => ticket.id)).toEqual([ticketId])
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: change.id, text: 'Unverified' })).toThrow(new UserError('noAnswer'))
    const question = h.receive(h.desktop('What is React?'))
    expect(h.repo.triggers.disposition(question.id)?.fanout).toEqual([])
    expect(h.repo.tickets.get(ticketId)?.assignments).toHaveLength(2)
    expect(h.repo.tickets.get(ticketId)?.inputs.some(input => input.kind === 'trigger' && input.triggerId === question.id)).toBe(false)
    expect(() => h.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: question.id, text: 'Taking it' }))
      .toThrow(new UserError('notReached'))
  })

  it('does not fan out to any subscribed worker when several tasks share a desktop conversation', () => {
    const h = fixture()
    const first = h.accept(h.desktop('PDF'))
    const second = h.accept(h.desktop('Video'))
    const input = h.receive(h.desktop('hi'))
    expect(h.repo.threads.get('desktop:desktop:conversation')?.subscriptions).toEqual([first, second])
    expect(h.repo.triggers.disposition(input.id)?.fanout).toEqual([])
    expect(answerOwners(input, h.repo)).toEqual([])
    h.engine.reply({ purpose: 'answer', triggerId: input.id, text: 'Hello!' })
  })
})

describe('answer responsibility', () => {
  const chat = (id: string, thread = 'task'): Trigger => ({ id, source: 'chat', actor: { source: 'chat', id: 'person' },
    human: true, addressed: 'direct', at: new Date().toISOString(), text: id, threads: [{ source: 'chat', id: thread }],
    channel: { source: 'chat', thread, address: {} }, meta: {} })

  it('keeps subscription-first behavior and permits direct answers only after hand-back', () => {
    const h = fixture()
    const ticketId = h.accept(chat('original'))
    const followup = h.receive(chat('unrelated question'))
    expect(h.sources.routingMode('chat')).toBe('subscription-first')
    expect(h.repo.triggers.disposition(followup.id)?.fanout).toEqual([ticketId])
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: followup.id, text: 'Premature' })).toThrow(new UserError('noAnswer'))
    expect(h.engine.handback(ticketId, followup.id, 'Unrelated')).toBe(true)
    h.engine.evaluateDue()
    expect(answerOwners(followup, h.repo)).toEqual([])
    expect(() => h.engine.reply({ purpose: 'answer', ticketId, triggerId: followup.id, text: 'Old owner' })).toThrow(new UserError('noAnswer'))
    h.engine.reply({ purpose: 'answer', triggerId: followup.id, text: 'Direct answer' })
    expect([...h.messages.values()].at(-1)).not.toHaveProperty('ticketId')
    // The origin remains worker-owned; a same-thread unrelated query cannot bypass this check.
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: 'original', text: 'Not reported' })).toThrow(new UserError('noAnswer'))
  })

  it('rejects ambiguous ownership and retains a worker-answer grant after it ends, consuming it once', () => {
    const h = fixture()
    const first = h.accept(chat('one', 'a'))
    const second = h.accept(chat('two', 'b'))
    const shared = h.receive({ ...chat('shared', 'a'), threads: [{ source: 'chat', id: 'a' }, { source: 'chat', id: 'b' }] })
    h.engine.report(first, { state: 'progress', summary: 'Answer', answers: shared.id })
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: shared.id, text: 'Ambiguous' })).toThrow(new UserError('noAnswer'))
    h.engine.handback(second, shared.id, 'Not mine')
    h.engine.report(first, { state: 'ready', summary: 'Finished' })
    h.engine.reply({ purpose: 'answer', triggerId: shared.id, text: 'Authorized' })
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: shared.id, text: 'Different answer' })).toThrow(new UserError('noAnswer'))
    expect(h.engine.reply({ purpose: 'answer', triggerId: shared.id, text: 'Authorized' })).toMatchObject({ reused: true })
  })

  it('hands responsibility to an explicitly attached new worker rather than a historic subscription', () => {
    const h = fixture()
    const old = h.accept(chat('old request', 'old'))
    const target = h.accept(chat('new request', 'new'))
    const question = h.receive(chat('new task followup', 'old'))
    h.engine.handback(old, question.id, 'For the new task')
    h.engine.evaluateDue()
    h.engine.attach(target, question.id)
    expect(answerOwners(question, h.repo).map(ticket => ticket.id)).toEqual([target])
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: question.id, ticketId: old, text: 'Stale answer' }))
      .toThrow(new UserError('noAnswer'))
    expect(() => h.engine.reply({ purpose: 'answer', triggerId: question.id, text: 'Before report' }))
      .toThrow(new UserError('noAnswer'))
    h.engine.report(target, { state: 'progress', summary: 'Answer', answers: question.id })
    h.engine.reply({ purpose: 'answer', triggerId: question.id, text: 'After report' })
    expect([...h.messages.values()].at(-1)?.ticketId).toBe(target)
  })

  it('does not treat a context-only worker as the owner of a human question', () => {
    const h = fixture()
    const ticketId = h.accept(chat('request', 'own'))
    h.engine.followForContext(ticketId, { source: 'chat', id: 'context' })
    const question = h.receive(chat('context question', 'context'))
    expect(h.repo.triggers.disposition(question.id)).toMatchObject({ fanout: [ticketId], context: [ticketId] })
    expect(answerOwners(question, h.repo)).toEqual([])
    h.engine.reply({ purpose: 'answer', triggerId: question.id, text: 'Direct answer' })
  })
})
