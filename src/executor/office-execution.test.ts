import { describe, it, expect } from 'vitest'
import { officeExecution } from './office-execution.ts'
import type { AssessmentOutcome, Ticket } from '../core/index.ts'

describe('officeExecution (scratch dir, no worktree)', () => {
  const outcome = { kind: 'accept', title: 'T', scope: 'office', name: 'research-x', reason: '' } as const
  const ticket = { id: 't_42', origin: { triggerId: 'tr', triggerIds: ['tr'] } } as unknown as Ticket

  it('builds a scratch directory under <stateDir>/office, never a git worktree', () => {
    const e = officeExecution(ticket, outcome as unknown as Extract<AssessmentOutcome, { kind: 'accept' }>, '/var/superagent')
    expect(e.directory).toMatch(/^\/var\/superagent\/office\//)
    expect(e.name).toMatch(/^office-/)
  })

  it('names the directory office-<ticket id prefix>', () => {
    const e = officeExecution(ticket, outcome as unknown as Extract<AssessmentOutcome, { kind: 'accept' }>, '/var/superagent')
    expect(e.name).toBe('office-t_42')
    expect(e.directory).toBe('/var/superagent/office/office-t_42')
  })

  it('carries the routing note as the assignment text (no worktree prepare)', () => {
    const noted = { ...outcome, note: 'Summarize the Q4 oncall runbook' } as unknown as Extract<AssessmentOutcome, { kind: 'accept' }>
    const e = officeExecution(ticket, noted, '/s')
    expect(e.assignment).toContain('Q4 oncall runbook')
  })

  it('uses the title as the assignment when there is no note', () => {
    const e = officeExecution(ticket, outcome as unknown as Extract<AssessmentOutcome, { kind: 'accept' }>, '/s')
    expect(e.assignment).toBe('T')
  })
})
