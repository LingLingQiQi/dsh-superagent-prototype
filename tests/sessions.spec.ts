/** Tests for the `session/pre-prompt` listener that relays a master Session's native composer message to echo + dispatch. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { Sessions } from '../src/app/sessions.ts'

interface MockContentPart { type: string; text?: string; attachment?: unknown }
interface MockEvent {
  agent: { id: string; session: { append: ReturnType<typeof vi.fn> }; inject: ReturnType<typeof vi.fn> }
  message: { content: MockContentPart[] }
  request: unknown
  source: unknown
}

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

function makeEvent(agentId: string, content: MockContentPart[]): MockEvent {
  return { agent: { id: agentId, session: { append: vi.fn() }, inject: vi.fn() }, message: { content }, request: {}, source: {} }
}

function prePromptHandler(handlers: Map<string, (...args: never[]) => unknown>) {
  return handlers.get('session/pre-prompt') as
    | ((event: MockEvent, next: () => Promise<unknown>) => Promise<unknown>)
    | undefined
}

it('relays a master composer message: echoes via inject, dispatches joined text, and short-circuits', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = prePromptHandler(handlers)
  expect(handler).toBeDefined()
  const event = makeEvent('master-1', [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }])
  const next = vi.fn(async () => ({ accepted: true }))
  const result = await handler!(event, next)
  // The echo goes through `agent.inject` (inbox, no wake) so the relay turn surfaces it after writing the protected
  // head — a direct `session.append(surfaceOp:'append')` would make it the first surface entry on a fresh session and
  // break the head. Guard against that regression.
  expect(event.agent.inject).toHaveBeenCalledOnce()
  expect(event.agent.inject).toHaveBeenCalledWith(event.message)
  expect(event.agent.session.append).not.toHaveBeenCalled()
  expect(dispatch).toHaveBeenCalledOnce()
  expect(dispatch).toHaveBeenCalledWith('hello\nworld')
  expect(next).not.toHaveBeenCalled()
  expect(result).toEqual({ accepted: true })
})

it('passes through for a non-master agent without echoing or dispatching', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = prePromptHandler(handlers)
  expect(handler).toBeDefined()
  const event = makeEvent('worker-1', [{ type: 'text', text: 'hello' }])
  const next = vi.fn(async () => ({ accepted: true }))
  const result = await handler!(event, next)
  expect(event.agent.inject).not.toHaveBeenCalled()
  expect(event.agent.session.append).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(result).toEqual({ accepted: true })
})

it('short-circuits a master message with no text content', async () => {
  const { handlers, dispatch } = harness('master-1')
  const handler = prePromptHandler(handlers)
  expect(handler).toBeDefined()
  const event = makeEvent('master-1', [{ type: 'image', attachment: 'x' }])
  const next = vi.fn(async () => ({ accepted: true }))
  const result = await handler!(event, next)
  expect(event.agent.inject).not.toHaveBeenCalled()
  expect(event.agent.session.append).not.toHaveBeenCalled()
  expect(dispatch).not.toHaveBeenCalled()
  expect(next).not.toHaveBeenCalled()
  expect(result).toEqual({ accepted: true })
})

it('falls back to next and warns when echo throws', async () => {
  const { handlers, dispatch, warnSpy } = harness('master-1')
  const handler = prePromptHandler(handlers)
  expect(handler).toBeDefined()
  const event = makeEvent('master-1', [{ type: 'text', text: 'hello' }])
  event.agent.inject.mockImplementation(() => { throw new Error('inject failed') })
  const next = vi.fn(async () => ({ accepted: true }))
  const result = await handler!(event, next)
  expect(dispatch).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledOnce()
  expect(warnSpy).toHaveBeenCalled()
  expect(result).toEqual({ accepted: true })
})
