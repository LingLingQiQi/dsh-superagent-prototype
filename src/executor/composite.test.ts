import { describe, it, expect, vi } from 'vitest'
import { CompositeExecutor, type RoutedExecutor } from './composite.ts'
import type { Assignment, Ticket } from '../core/index.ts'

function stub(): RoutedExecutor {
  return {
    start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), prepare: vi.fn(),
    install: vi.fn(), resume: vi.fn(), shutdown: vi.fn(async () => {}), dispose: vi.fn(), activeCount: vi.fn(() => 0),
  }
}
const assignment = { id: 'a1', state: 'pending', createdAt: '' } as unknown as Assignment
const ticket = (id: string): Ticket => ({ id, origin: { triggerId: `t_${id}`, triggerIds: [`t_${id}`] } } as unknown as Ticket)
const store = (source: string) => ({ triggers: { get: (id: string) => ({ id, source }) } })

describe('CompositeExecutor routing', () => {
  it('routes feishu-source tickets to the botmux backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('feishu') as never)
    c.start(ticket('f1'), assignment)
    expect(botmux.start).toHaveBeenCalledWith(ticket('f1'), assignment)
    expect(dsh.start).not.toHaveBeenCalled()
  })

  it('routes github-source tickets to the dsh backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('github') as never)
    c.start(ticket('g1'), assignment)
    expect(dsh.start).toHaveBeenCalledWith(ticket('g1'), assignment)
    expect(botmux.start).not.toHaveBeenCalled()
  })

  it('routes desktop-source tickets to the botmux backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('desktop') as never)
    c.deliver(ticket('x1'), assignment)
    expect(botmux.deliver).toHaveBeenCalled()
    expect(dsh.deliver).not.toHaveBeenCalled()
  })

  it('defaults unknown sources to the dsh backend (preserves original governance)', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('unknown') as never)
    c.stop(ticket('u1'), assignment, 'done')
    expect(dsh.stop).toHaveBeenCalled()
    expect(botmux.stop).not.toHaveBeenCalled()
  })

  it('delegates lifecycle to both backends', async () => {
    const dsh = stub(), botmux = stub()
    ;(dsh.activeCount as ReturnType<typeof vi.fn>).mockReturnValue(2)
    ;(botmux.activeCount as ReturnType<typeof vi.fn>).mockReturnValue(1)
    const c = new CompositeExecutor(dsh, botmux, store('github') as never)
    c.install(); c.resume(); await c.shutdown(); c.dispose()
    expect(dsh.install).toHaveBeenCalled(); expect(botmux.install).toHaveBeenCalled()
    expect(dsh.resume).toHaveBeenCalled(); expect(botmux.resume).toHaveBeenCalled()
    expect(dsh.shutdown).toHaveBeenCalled(); expect(botmux.shutdown).toHaveBeenCalled()
    expect(dsh.dispose).toHaveBeenCalled(); expect(botmux.dispose).toHaveBeenCalled()
    expect(c.activeCount()).toBe(3)
  })

  it('routes prepare to the matching backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('feishu') as never)
    c.prepare(ticket('f2'), {} as never)
    expect(botmux.prepare).toHaveBeenCalled()
    expect(dsh.prepare).not.toHaveBeenCalled()
  })
})
