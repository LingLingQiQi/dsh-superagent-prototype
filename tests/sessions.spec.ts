/** Tests for the `agent/pre-step` listener that relays a master Session's native composer message to echo + dispatch. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Sessions } from '../src/app/sessions.ts'

interface MockContentPart { type: string; text?: string; attachment?: unknown }
interface MockMessage { id: string; content: MockContentPart[]; source: { kind: string } }
interface MockAgent {
  id: string
  session: { append: ReturnType<typeof vi.fn> }
  inject: ReturnType<typeof vi.fn>
  send: ReturnType<typeof vi.fn>
  /** Resolves when the test says the driver is idle; the echo is queued only after that. */
  whenIdle: () => Promise<void>
  /** The pending lists, as DSH exposes them; `send` appends to the one it names. */
  inbox: { nextTurn: MockMessage[]; nextStep: MockMessage[] }
}
interface MockEvent { agent: MockAgent; messages: MockMessage[] }
type Decision = { kind: 'reject' } | { kind: 'enter'; messages: MockMessage[] }

let nextMessageId = 0

function harness(masterId: string) {
  const ctx = new Context()
  // Capture every handler registered via ctx.on. The real Context registration is not needed here:
  // each handler is invoked directly in the test, and no ctx.emit is used.
  const handlers = new Map<string, (...args: never[]) => unknown>()
  vi.spyOn(ctx, 'on').mockImplementation(((name: string, fn: (...args: never[]) => unknown) => {
    handlers.set(name, fn)
    return () => {}
  }) as never)
  const warnSpy = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  const dispatch = vi.fn()
  const host = {
    context: ctx, masterId, dispatch,
    store: { tickets: new Map(), settings: () => ({}), get: () => undefined, set: () => {}, keys: () => [] },
    prompts: { current: () => ({ revision: 0, config: {} }), version: () => ({ revision: 0, config: {} }), compose: () => '', skills: () => [] },
    effects: { enqueue: vi.fn(), handle: vi.fn(), idle: () => Promise.resolve(), pending: () => false },
    health: { set: vi.fn(), clear: vi.fn(), value: () => undefined },
    lifetime: new AbortController().signal,
    closing: () => false,
    environment: () => [],
    tools: () => [],
  } as unknown as ConstructorParameters<typeof Sessions>[0]
  const sessions = new Sessions(host)
  sessions.install()
  return { handlers, dispatch, warnSpy }
}

/** Agents made by `makeEvent`, each with a deferred `whenIdle` the test settles through `goIdle`. */
const idle = new Map<MockAgent, () => void>()

function makeAgent(agentId: string): MockAgent {
  let settle: () => void = () => {}
  const inbox = { nextTurn: [] as MockMessage[], nextStep: [] as MockMessage[] }
  const send = vi.fn((message: MockMessage, target: 'next-turn' | 'next-step') => {
    (target === 'next-turn' ? inbox.nextTurn : inbox.nextStep).push(message)
  })
  const agent: MockAgent = { id: agentId, session: { append: vi.fn() }, inject: vi.fn(), send, inbox,
    whenIdle: () => new Promise<void>(resolve => { settle = resolve }) }
  idle.set(agent, () => settle())
  return agent
}

/** Let every agent's pending `whenIdle` resolve, as the driver going idle does, and wait for the echoes that follow. */
async function goIdle(): Promise<void> {
  for (const settle of idle.values()) settle()
  idle.clear()
  await new Promise(resolve => setTimeout(resolve, 0))
}

/** A card the relay delivered to the master Session, as DSH's `steer` queues it. */
function relayCard(): MockMessage {
  return { id: `card-${++nextMessageId}`, content: [{ type: 'text', text: '{"kind":"candidate"}' }], source: { kind: 'dsh-superagent' } }
}

function makeMessage(content: MockContentPart[], kind = 'user'): MockMessage {
  // A message keeps its id when it is queued back as an echo, which is how the listener tells an echo from new input.
  return { id: `message-${++nextMessageId}`, content, source: { kind } }
}

function makeEvent(agentId: string, messages: MockMessage[]): MockEvent {
  return { agent: makeAgent(agentId), messages }
}

function preStepHandler(handlers: Map<string, (...args: never[]) => unknown>) {
  return handlers.get('agent/pre-step') as
    | ((event: MockEvent, next: () => Promise<Decision>) => Promise<Decision>)
    | undefined
}

const enter = (messages: MockMessage[]): Decision => ({ kind: 'enter', messages })

it('relays a master composer message: dispatches joined text, echoes once idle, and rejects the step', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const message = makeMessage([{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }])
  const event = makeEvent('master-1', [message])
  const next = vi.fn(async () => enter([message]))
  const result = await handler!(event, next)
  const agent = event.agent
  // Nothing is queued while the step is still proposed: a wake is ignored while the driver runs, and DSH leaves what a
  // rejected step parked in the inbox until the next wake.
  expect(agent.send).not.toHaveBeenCalled()
  expect(dispatch).toHaveBeenCalledOnce()
  expect(dispatch).toHaveBeenCalledWith('hello\nworld')
  expect(next).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'reject' })
  await goIdle()
  // The echo is queued in the inbox rather than written straight to the session, so the relay turn surfaces it after
  // writing the protected head — a direct `session.append(surfaceOp:'append')` would make it the first surface entry on a
  // fresh session and break the head. Guard against that regression.
  expect(agent.send).toHaveBeenCalledOnce()
  expect(agent.inject).not.toHaveBeenCalled()
  expect(agent.session.append).not.toHaveBeenCalled()
})

it('queues the echo without a wake when the relay card has not arrived yet', async () => {
  // The card then arrives while the master is idle, and its own `steer` wakes the master. A wake from the echo would open
  // a turn ahead of the card, and the model answered the bare text first and the card after: the same reply twice.
  const { handlers } = harness('master-1')
  const handler = preStepHandler(handlers)!
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('master-1', [message])
  await handler(event, vi.fn(async () => enter([message])))
  await goIdle()
  expect(event.agent.send).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledWith(message, 'next-step', false)
})

it('queues the echo with a wake when the relay card arrived during the relayed turn', async () => {
  // `steer` only parks a card that arrives while the master runs, so nothing else would open the turn that reads it.
  const { handlers } = harness('master-1')
  const handler = preStepHandler(handlers)!
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('master-1', [message])
  const running = handler(event, vi.fn(async () => enter([message])))
  // The relay delivers its card before the relayed turn ends.
  event.agent.inbox.nextStep.push(relayCard())
  await running
  await goIdle()
  expect(event.agent.send).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledWith(message, 'next-step', true)
})

it('queues a card claimed together with the person\'s message back, so rejecting the step does not drop it', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)!
  const card = relayCard()
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('master-1', [card, message])
  await handler(event, vi.fn(async () => enter([card, message])))
  expect(dispatch).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledWith(card, 'next-step', false)
})

it('passes through for a non-master agent without echoing or dispatching', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('worker-1', [message])
  const next = vi.fn(async () => enter([message]))
  const result = await handler!(event, next)
  expect(event.agent.send).not.toHaveBeenCalled()
  expect(event.agent.inject).not.toHaveBeenCalled()
  expect(event.agent.session.append).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(result).toEqual(enter([message]))
})

it('short-circuits a master message with no text content', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const message = makeMessage([{ type: 'image', attachment: 'x' }])
  const event = makeEvent('master-1', [message])
  const next = vi.fn(async () => enter([message]))
  const result = await handler!(event, next)
  expect(event.agent.send).not.toHaveBeenCalled()
  expect(event.agent.inject).not.toHaveBeenCalled()
  expect(event.agent.session.append).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
  expect(next).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'reject' })
})

it('still rejects the step and warns when the echo throws after the dispatch', async () => {
  // The message has already reached the orchestrator, so letting the native step run as well would answer it twice.
  const { handlers, dispatch, warnSpy } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('master-1', [message])
  event.agent.send.mockImplementation(() => { throw new Error('send failed') })
  const next = vi.fn(async () => enter([message]))
  const result = await handler!(event, next)
  expect(dispatch).toHaveBeenCalledOnce()
  expect(next).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'reject' })
  await goIdle()
  expect(warnSpy).toHaveBeenCalled()
})

it('routes only the text of user-sourced messages and echoes only those messages', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const user = makeMessage([{ type: 'text', text: 'a task' }])
  const context = makeMessage([{ type: 'text', text: 'runtime context' }], 'runtime-context')
  const event = makeEvent('master-1', [user, context])
  const next = vi.fn(async () => enter([user, context]))
  const result = await handler!(event, next)
  // Runtime context is not a person's request, so it is not dispatched. It is not dropped either: rejecting the step
  // claimed it, so it goes back into the inbox for the step that follows.
  expect(dispatch).toHaveBeenCalledOnce()
  expect(dispatch).toHaveBeenCalledWith('a task')
  expect(event.agent.send).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledWith(context, 'next-step', false)
  expect(result).toEqual({ kind: 'reject' })
  await goIdle()
  // Only the person's message is echoed.
  expect(event.agent.send).toHaveBeenCalledTimes(2)
  expect(event.agent.send).toHaveBeenLastCalledWith(user, 'next-step', false)
})

it('lets the relay candidate card reach the model', async () => {
  // The relay delivers its candidate card to the master Session as a new message that is not a person's. Rejecting that
  // step would leave the card unread: the orchestrator would never be asked to route the request.
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)
  expect(handler).toBeDefined()
  const card = makeMessage([{ type: 'text', text: '{"kind":"candidate","trigger_id":"t1","text":"a task"}' }], 'orchestrator-tool')
  const event = makeEvent('master-1', [card])
  const next = vi.fn(async () => enter([card]))
  const result = await handler!(event, next)
  expect(dispatch).not.toHaveBeenCalled()
  expect(event.agent.send).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(result).toEqual(enter([card]))
})

it('lets an echo pass to the step without dispatching or queueing it again', async () => {
  // The relay turn started by a dispatch claims the echo it queued. It must reach the model, and must not start a second
  // dispatch of the same text, which would relay it without end.
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)!
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  await handler(makeEvent('master-1', [message]), vi.fn(async () => enter([message])))
  dispatch.mockClear()
  const echo = makeEvent('master-1', [message])
  const next = vi.fn(async () => enter([message]))
  const result = await handler(echo, next)
  expect(dispatch).not.toHaveBeenCalled()
  expect(echo.agent.send).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(result).toEqual(enter([message]))
})

it('dispatches only the new message when an echo is claimed together with new input', async () => {
  // A message typed while an echo is still queued is claimed together with it; the echo's text is not sent twice.
  const { handlers, dispatch } = harness('master-1')
  const handler = preStepHandler(handlers)!
  const first = makeMessage([{ type: 'text', text: 'first' }])
  await handler(makeEvent('master-1', [first]), vi.fn(async () => enter([first])))
  await goIdle()
  dispatch.mockClear()
  const second = makeMessage([{ type: 'text', text: 'second' }])
  const event = makeEvent('master-1', [first, second])
  const result = await handler(event, vi.fn(async () => enter([first, second])))
  expect(dispatch).toHaveBeenCalledOnce()
  expect(dispatch).toHaveBeenCalledWith('second')
  expect(result).toEqual({ kind: 'reject' })
  // The earlier echo is claimed with the new message and is not dropped: it goes back for the step that follows.
  expect(event.agent.send).toHaveBeenCalledOnce()
  expect(event.agent.send).toHaveBeenCalledWith(first, 'next-step', false)
  await goIdle()
  expect(event.agent.send).toHaveBeenCalledTimes(2)
  expect(event.agent.send).toHaveBeenLastCalledWith(second, 'next-step', false)
})

it('falls back to the native step when the dispatch itself throws', async () => {
  // Nothing reached the orchestrator, so the native step is what answers the message.
  const { handlers, dispatch, warnSpy } = harness('master-1')
  dispatch.mockImplementation(() => { throw new Error('engine unavailable') })
  const handler = preStepHandler(handlers)!
  const message = makeMessage([{ type: 'text', text: 'hello' }])
  const event = makeEvent('master-1', [message])
  const next = vi.fn(async () => enter([message]))
  const result = await handler(event, next)
  expect(event.agent.send).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(warnSpy).toHaveBeenCalled()
  expect(result).toEqual(enter([message]))
  // The message was not dispatched, so a later claim of it is new input again rather than an echo.
  const again = makeEvent('master-1', [message])
  dispatch.mockImplementation(() => {})
  await handler(again, next)
  expect(dispatch).toHaveBeenCalledTimes(2)
})
