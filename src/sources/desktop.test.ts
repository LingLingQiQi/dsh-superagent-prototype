/** Gate-keeper spike (009 §5.3): verifies the BotmuxExecutor reports reach the desktop panel via outbox → channel.send. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BotmuxExecutor, type BotmuxExecutorHost } from '../executor/botmux.ts'
import type { BotmuxRunner } from '../executor/botmux-cli.ts'
import { desktopKind, desktopTrigger, panelMessagesFor } from './desktop.ts'
import type { OutboundMessage, Ticket, Trigger } from '../core/index.ts'

/** Captures OutboundMessages the BotmuxExecutor addresses to the origin Channel via its outbox (009 §5.3). */
interface StubOutbox { send(message: OutboundMessage): void }

/**
 * Assembles a BotmuxExecutor with a capturing stub outbox and a stub BotmuxRunner, wired so that:
 * - `receive` dispatches a desktop-source trigger and awaits launch (the real BotmuxExecutor.report → outbox.send call);
 * - `flushOutbox` delivers captured outbox messages to `desktopKind.channel.send` (substituting for the Effects delivery
 *   mechanism, which is trusted existing code);
 * - `panelSeen` reads the module-level panel buffer that `desktopSend` writes to.
 */
function createDesktopSourceHarness() {
  const outboxQueue: OutboundMessage[] = []
  const tickets = new Map<string, Ticket>()
  const triggers = new Map<string, Trigger>()
  // runSession → publish: both succeed so launch reaches the progress report.
  const responses = [
    JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } }),
    JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc' }),
  ]
  let i = 0
  const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
  const outbox: StubOutbox = { send: m => { outboxQueue.push(m) } }
  const host = {
    engine: { assignmentStarted: vi.fn(), report: vi.fn(), turnEnded: vi.fn(), deliveryFailed: vi.fn(),
      inputsDelivered: vi.fn(), inputsRead: vi.fn(), assignmentInterrupted: vi.fn() },
    store: {
      tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()] },
      triggers: { get: (id: string) => triggers.get(id) },
      atomic: <T>(work: () => T): T => work(), afterCommit: (action: () => void) => action(),
    },
    machine: { stateDir: '/state' },
    lifetime: new AbortController().signal,
    sessions: { relay: vi.fn() },
    sourceLink: async () => ({}),
    runner, bot: 'cli_app', workingDir: '/repo',
    allowedActors: new Set(['me']), confirmedActors: new Set(['me']),
    maxConcurrent: 3,
    execution: (t: Ticket) => t.execution ?? { name: 'w', directory: '/work', assignment: '' },
    outbox,
  } as unknown as BotmuxExecutorHost
  const ex = new BotmuxExecutor(host)
  return {
    executor: ex,
    /** Constructs a desktop Trigger + Ticket and dispatches it through BotmuxExecutor.launch (real report → outbox.send). */
    async receive({ text, actor, thread }: { text: string; actor: string; thread: string }) {
      const trigger = desktopTrigger({ text, actor, thread })
      triggers.set(trigger.id, trigger)
      const ticket: Ticket = {
        id: `spike_${thread}`, title: `Spike ${thread}`, decisionId: 'd1',
        mandate: { strength: 'request', basis: { rules: [] } } as never,
        channels: [], assignments: [{ id: `a_${thread}`, state: 'pending', createdAt: '2026-12-03T00:00:00Z' }],
        inputs: [], undelivered: [],
        origin: { triggerId: trigger.id, triggerIds: [trigger.id] },
        execution: { name: 'w', directory: '/work', assignment: '' },
        createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
      } as unknown as Ticket
      tickets.set(ticket.id, ticket)
      await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch(ticket.id, `a_${thread}`)
    },
    /** Delivers captured outbox messages for `thread` to desktopKind.channel.send (substitutes for Effects delivery). */
    async flushOutbox(thread: string) {
      const key = `desktop:${thread}`
      const pending = outboxQueue.filter(m => m.channel.thread === key)
      for (const msg of pending) {
        await desktopKind.channel!.send({ commands: undefined as never }, msg)
      }
      for (let k = outboxQueue.length - 1; k >= 0; k--) {
        if (outboxQueue[k]!.channel.thread === key) outboxQueue.splice(k, 1)
      }
    },
    /** Reads the panel message buffer for `thread` that desktopSend wrote to. */
    panelSeen(thread: string): string[] {
      return panelMessagesFor(`desktop:${thread}`)
    },
  }
}

describe('desktop Source channel writeback (009 §5.3)', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('a reply the Engine outbox addresses to a desktop thread reaches the panel subscriber', async () => {
    const h = createDesktopSourceHarness()
    await h.receive({ text: 'build the login page', actor: 'me', thread: 'gate1' })
    await h.flushOutbox('gate1')
    expect(h.panelSeen('gate1').join('\n')).toContain('dispatched to botmux')
  })
})

describe('desktopTrigger', () => {
  it('constructs a Trigger addressed to the desktop source with a unique per-submission id and channel', () => {
    const t = desktopTrigger({ text: 'hello', actor: 'me', thread: 't1' })
    expect(t.source).toBe('desktop')
    // Conversation identity stays stable; intake routes each new message before assigning it.
    expect(t.threads).toEqual([{ source: 'desktop', id: 'desktop:t1' }])
    expect(desktopKind.incomingRouting).toBe('router-first')
    expect(t.actor).toEqual({ source: 'desktop', id: 'me' })
    expect(t.human).toBe(true)
    expect(t.addressed).toBe('direct')
    // The channel thread stays stable so the panel buffer key is unchanged across submissions
    expect(t.channel).toEqual({ source: 'desktop', thread: 'desktop:t1', address: { thread: 't1' } })
    expect(t.text).toBe('hello')
    expect(t.meta).toMatchObject({ thread: 't1' })
    // Each submission is a distinct event: repeated identical text gets a fresh id so the Engine does not dedup it
    expect(desktopTrigger({ text: 'hello', actor: 'me', thread: 't1' }).id).not.toBe(t.id)
    // Different text → different id
    expect(desktopTrigger({ text: 'world', actor: 'me', thread: 't1' }).id).not.toBe(t.id)
    // Repeated submissions keep both conversation and delivery addresses stable.
    const again = desktopTrigger({ text: 'hello', actor: 'me', thread: 't1' })
    expect(again.threads).toEqual(t.threads)
    expect(again.channel).toEqual(t.channel)
  })
})
