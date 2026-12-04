import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DshExecutor, type ExecutorHost } from './dsh.ts'
import type { AssessmentOutcome, Ticket, Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'

/** A minimal accept outcome with a valid worktree name for the github path. */
const acceptOutcome = { kind: 'accept', title: 'Fix the bug', scope: 'github', name: 'fix-bug', reason: '' } as unknown as Extract<AssessmentOutcome, { kind: 'accept' }>

/** Builds a Trigger of the given source. */
const trigger = (source: string): Trigger => ({ id: 'tr', source, threads: [], actor: { source, id: 'a' }, human: true, at: '', text: '', meta: {} } as unknown as Trigger)

/** Builds a Ticket whose origin trigger is the given source's trigger, with an explicit-request mandate. */
const ticket = (source: string): Ticket => ({
  id: 't_42', title: 'T',
  mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'addressed', addressed: 'direct' }, actor: { source, id: 'a' }, scope: source },
  origin: { triggerId: 'tr', triggerIds: ['tr'] },
} as unknown as Ticket)

/** Minimal settings: an executor with a prepare command, empty rules, default work directory root. */
const settings = (prepare: string): Settings => ({
  paused: false, sources: {},
  policy: { rules: [], sources: {} },
  eval: { mode: 'auto', timeoutSeconds: 120, model: null },
  executor: { model: null, maxWorkers: 1, directory: '', prepare, blockedCommands: [] },
} as unknown as Settings)

/** Assembles a DshExecutor with a stub host capturing subprocess.spawn calls, rooted at a real temp stateDir. */
function makeExecutor(source: string, prepare: string, stateDir: string) {
  const spawn = vi.fn(() => ({
    done: Promise.resolve({ exitCode: 0 }),
    collected: { stdout: { readFrom: () => ({ text: '' }) }, stderr: { readFrom: () => ({ text: '' }) } },
  }))
  const host = {
    context: { subprocess: { spawn } },
    store: {
      tickets: { open: () => [] },
      triggers: { get: () => trigger(source) },
      settings: () => settings(prepare),
    },
    effects: { handle: vi.fn() },
    machine: { stateDir },
    lifetime: new AbortController().signal,
    environment: () => [],
  }
  const executor = new DshExecutor(host as unknown as ExecutorHost)
  return { executor, spawn }
}

describe('DshExecutor.prepare (source-aware)', () => {
  it('routes office-source tickets to a scratch directory under <stateDir>/office (no worktree)', () => {
    const { executor } = makeExecutor('office', 'git worktree add foo', '/state')
    const prepared = executor.prepare(ticket('office'), acceptOutcome)
    expect(prepared.execution?.directory).toBe('/state/office/office-t_42')
    expect(prepared.execution?.name).toBe('office-t_42')
  })

  it('routes github-source tickets to the worktree execution root (unchanged)', () => {
    const { executor } = makeExecutor('github', 'git worktree add foo', '/state')
    const prepared = executor.prepare(ticket('github'), acceptOutcome)
    // ticketExecution builds <executionRoot>/<worktreeName>-<id>, never an office/ scratch dir.
    expect(prepared.execution?.directory).toMatch(/^\/state\/work\//)
    expect(prepared.execution?.directory).not.toContain('/office/')
  })
})

describe('DshExecutor.prepareDirectory (source-aware)', () => {
  let stateDir: string
  beforeEach(async () => { stateDir = await mkdtemp(join(tmpdir(), 'dsh-office-')) })
  afterEach(async () => { await rm(stateDir, { recursive: true, force: true }) })

  it('skips the executor.prepare shell command for office-source tickets (scratch dir, no spawn)', async () => {
    const { executor, spawn } = makeExecutor('office', 'git worktree add foo', stateDir)
    const dir = join(stateDir, 'office', 'office-t_42')
    const t = { ...ticket('office'), execution: { name: 'office-t_42', directory: dir, assignment: '' } } as unknown as Ticket
    await (executor as unknown as { prepareDirectory: (t: Ticket) => Promise<void> }).prepareDirectory(t)
    expect(spawn).not.toHaveBeenCalled()
  })

  it('still runs executor.prepare for github-source tickets (unchanged)', async () => {
    const { executor, spawn } = makeExecutor('github', 'git worktree add foo', stateDir)
    const dir = join(stateDir, 'work', 'fix-bug-t_42')
    const t = { ...ticket('github'), execution: { name: 'fix-bug-t_42', directory: dir, assignment: '' } } as unknown as Ticket
    await (executor as unknown as { prepareDirectory: (t: Ticket) => Promise<void> }).prepareDirectory(t)
    expect(spawn).toHaveBeenCalled()
  })
})
