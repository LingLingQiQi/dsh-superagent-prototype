/** CompositeExecutor: routes each ticket to DshExecutor (GitHub) or BotmuxExecutor (Feishu/desktop) by origin Source. */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'
import { BOTMUX_SOURCE_IDS } from './botmux.ts'

/** The Executor surface plus the off-interface lifecycle the Runtime calls; both backends and the composite implement it. */
export interface RoutedExecutor extends Executor {
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket
  install(): void
  resume(): void
  shutdown(): Promise<void>
  dispose(): void
  activeCount(): number
}

/** Sources dispatched to the external botmux runtime; everything else (github, and unknowns) stays on DshExecutor.
 *  Derived from the single source of truth `BOTMUX_SOURCE_IDS` (botmux.ts) so routing and the botmux governance/admission
 *  lists cannot drift apart when a source is added. */
const BOTMUX_SOURCE_SET = new Set<string>(BOTMUX_SOURCE_IDS)

/**
 * Holds a DshExecutor and a BotmuxExecutor and routes each ticket by its origin trigger's `source`. The Runtime treats
 * the composite as its single `executor`; the composite delegates `start`/`deliver`/`stop`/`prepare` to the routed
 * backend and fans the lifecycle (`install`/`resume`/`shutdown`/`dispose`) and `activeCount` out to both.
 */
export class CompositeExecutor implements RoutedExecutor {
  constructor(private readonly dsh: RoutedExecutor, private readonly botmux: RoutedExecutor,
    private readonly store: Pick<Store, 'triggers'>) {}

  private route(ticket: Ticket): RoutedExecutor {
    // Inline `sourceTrigger`'s lookup (dsh.ts:84) so this module does not load the full DshExecutor + Cordis runtime.
    const source = this.store.triggers.get(ticket.origin.triggerId)?.source
    return source && BOTMUX_SOURCE_SET.has(source) ? this.botmux : this.dsh
  }

  start(ticket: Ticket, assignment: Assignment): void { this.route(ticket).start(ticket, assignment) }
  deliver(ticket: Ticket, assignment: Assignment): void { this.route(ticket).deliver(ticket, assignment) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void { this.route(ticket).stop(ticket, assignment, reason) }
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket { return this.route(ticket).prepare(ticket, outcome) }

  install(): void { this.dsh.install(); this.botmux.install() }
  resume(): void { this.dsh.resume(); this.botmux.resume() }
  async shutdown(): Promise<void> { await Promise.allSettled([this.dsh.shutdown(), this.botmux.shutdown()]) }   // concurrent: one backend hanging must not block the other
  dispose(): void { this.dsh.dispose(); this.botmux.dispose() }
  activeCount(): number { return this.dsh.activeCount() + this.botmux.activeCount() }
}
