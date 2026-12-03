import { describe, it, expect } from 'vitest'
import { CompositeExecutor, type RoutedExecutor } from '../executor/composite.ts'
import type { Ticket } from '../core/index.ts'

// Smoke test: the composite constructed the way Runtime will construct it routes by source. The real Runtime
// integration (DshExecutor + BotmuxExecutor wiring) is type-checked by `tsc --noEmit` in Step 3.
describe('Runtime routing wiring', () => {
  it('a feishu ticket routes to the botmux backend of the composite', () => {
    const calls: string[] = []
    const dsh: RoutedExecutor = { start: () => calls.push('dsh'), deliver() {}, stop() {}, prepare: (t) => t,
      install() {}, resume() {}, async shutdown() {}, dispose() {}, activeCount: () => 0 }
    const botmux: RoutedExecutor = { start: () => calls.push('botmux'), deliver() {}, stop() {}, prepare: (t) => t,
      install() {}, resume() {}, async shutdown() {}, dispose() {}, activeCount: () => 0 }
    const store = { triggers: { get: () => ({ id: 't', source: 'feishu' }) } }
    const c = new CompositeExecutor(dsh, botmux, store as never)
    c.start({ id: 't1', origin: { triggerId: 't', triggerIds: ['t'] } } as unknown as Ticket, { id: 'a1' } as never)
    expect(calls).toEqual(['botmux'])
  })
})
