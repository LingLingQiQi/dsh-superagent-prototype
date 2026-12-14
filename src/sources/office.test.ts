import { describe, it, expect, vi } from 'vitest'
import { officeKind, officeTrigger } from './office.ts'
import { CompositeExecutor, type RoutedExecutor } from '../executor/composite.ts'
import type { Assignment, Ticket } from '../core/index.ts'

describe('office Source', () => {
  it('registers kind "office"', () => {
    expect(officeKind.kind).toBe('office')
  })

  it('declares an allowed-actor policy schema', () => {
    expect(officeKind.policy?.schema).toBeTruthy()
    // The policy schema is a z.object whose `allowed` field holds the actor list (kind.ts:108).
    expect((officeKind.policy!.schema as unknown as { shape: { allowed: unknown } }).shape.allowed).toBeTruthy()
  })

  it('declares the office health entry', () => {
    expect(officeKind.health).toContain('office')
  })

  it('routes to the DshExecutor backend via CompositeExecutor default (office is not a BOTMUX source)', () => {
    // Mirrors composite.test.ts: office must NOT be in the botmux routing set, so it falls through to dsh.
    const dsh: RoutedExecutor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), prepare: vi.fn(),
      install: vi.fn(), resume: vi.fn(), shutdown: vi.fn(async () => {}), dispose: vi.fn(), activeCount: vi.fn(() => 0) }
    const botmux: RoutedExecutor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), prepare: vi.fn(),
      install: vi.fn(), resume: vi.fn(), shutdown: vi.fn(async () => {}), dispose: vi.fn(), activeCount: vi.fn(() => 0) }
    const store = { triggers: { get: () => ({ id: 't', source: 'office' }) } }
    const c = new CompositeExecutor(dsh, botmux, store as never)
    const ticket = { id: 'o1', origin: { triggerId: 't', triggerIds: ['t'] } } as unknown as Ticket
    c.start(ticket, { id: 'a1' } as unknown as Assignment)
    expect(dsh.start).toHaveBeenCalledWith(ticket, expect.anything())
    expect(botmux.start).not.toHaveBeenCalled()
  })
})

describe('officeTrigger', () => {
  it('constructs a Trigger addressed to the office source with a unique per-submission id and channel', () => {
    const t = officeTrigger({ text: 'summarize the runbook', actor: 'me', thread: 'oncall1' })
    expect(t.source).toBe('office')
    expect(t.threads).toEqual([{ source: 'office', id: 'office:oncall1' }])
    expect(t.actor).toEqual({ source: 'office', id: 'me' })
    expect(t.human).toBe(true)
    expect(t.addressed).toBe('direct')
    expect(t.channel).toEqual({ source: 'office', thread: 'office:oncall1', address: { thread: 'oncall1' } })
    expect(t.text).toBe('summarize the runbook')
    expect(t.meta).toMatchObject({ thread: 'oncall1' })
    // Each submission is a distinct event: repeated identical text gets a fresh id so the Engine does not dedup it
    expect(officeTrigger({ text: 'summarize the runbook', actor: 'me', thread: 'oncall1' }).id).not.toBe(t.id)
    // Different text → different id
    expect(officeTrigger({ text: 'draft the doc', actor: 'me', thread: 'oncall1' }).id).not.toBe(t.id)
  })
})
