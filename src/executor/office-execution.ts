/** Office ticket execution: a scratch directory under <stateDir>/office (no git worktree), reusing DshExecutor (P3 §9 #3). */
import { join } from 'node:path'
import type { AssessmentOutcome, Execution, Ticket } from '../core/index.ts'

/**
 * Builds an office ticket's Execution metadata: a scratch directory under `<stateDir>/office` (never a git worktree),
 * a stable `office-<id>` name, and an assignment that carries the routing note. Office tickets reuse DshExecutor with
 * no `executor.prepare` command and no worktree, so `prepareDirectory` only mkdir's the scratch directory.
 */
export function officeExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, stateDir: string): Execution {
  const name = `office-${ticket.id.slice(0, 12)}`
  const note = outcome.note ? `\n${outcome.note}` : ''
  return { name, directory: join(stateDir, 'office', name), assignment: `${outcome.title}${note}` }
}
