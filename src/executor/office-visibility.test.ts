/**
 * Office worker session sidebar visibility (009 §5.4 / §6 #2).
 *
 * Office worker sessions are in-Host dsh sessions, visible in the sidebar in real time. Visibility is AUTOMATIC, not a
 * product-code feature of its own: `DshExecutor.launch` registers each office ticket's worker session via
 * `sessions.ensure('worker-<ticketId>', <office scratch cwd>, title, 'worker')` (dsh.ts:450-451). The deepseek-harness
 * `SessionCorpus`/`sessionController` (external to this bundle) then surfaces the registered session in the sidebar —
 * covered-by-construction there, as is live streaming via `session/follow`.
 *
 * This file asserts the bundle's half of that contract — the launch→`sessions.ensure` call with the worker-<ticketId>
 * id, the office scratch cwd, and the `worker` role — using a stub host, plus a regression re-assert of the kanban
 * dispatch link that points an office ticket's card at its in-Host worker session. No product code is changed: the
 * behavior already exists (Task 12 wired the office source branch); this test pins it as a regression guard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DshExecutor, type ExecutorHost } from './dsh.ts'
import type { Assignment, Ticket, Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'
import { deriveDispatchLink } from '../client/kanban-dispatch.ts'

/** Builds an office-source Trigger (the origin of an office ticket). */
const officeTrigger = (): Trigger => ({
  id: 'tr', source: 'office', threads: [{ source: 'office', id: 'th_1' }],
  actor: { source: 'office', id: 'a' }, human: true, at: '', text: 'Please handle the office task.', meta: {},
} as unknown as Trigger)

/** Minimal settings: an executor with no prepare command and one worker slot. */
const settings = (): Settings => ({
  paused: false, sources: {},
  policy: { rules: [], sources: {} },
  eval: { mode: 'auto', timeoutSeconds: 120, model: null },
  executor: { model: null, maxWorkers: 1, directory: '', prepare: '', blockedCommands: [] },
} as unknown as Settings)

/** Builds an office Ticket with a single running Assignment, ready to launch against `scratchDir`. */
const officeTicket = (scratchDir: string): { ticket: Ticket; assignment: Assignment } => {
  const assignment = { id: 'a_1', state: 'running', createdAt: '' } as unknown as Assignment
  const ticket = {
    id: 't_42', title: 'Office task',
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'office', id: 'a' }, scope: 'office' },
    origin: { triggerId: 'tr', triggerIds: ['tr'] },
    assignments: [assignment],
    inputs: [],
    execution: { name: 'office-t_42', directory: scratchDir, assignment: 'Please handle the office task.' },
    undelivered: [],
  } as unknown as Ticket
  return { ticket, assignment }
}

/**
 * Assembles a DshExecutor with a stub host that lets `launch` run its full happy path, capturing the
 * `sessions.ensure` call. The office scratch dir is a REAL temp dir that already exists, so `launch` skips
 * `prepareDirectory` (an existing directory counts as prepared) and goes straight to `sessions.ensure`.
 */
function makeExecutor(stateDir: string, ticket: Ticket) {
  const ensure = vi.fn(async (_id: string, _cwd: string, _title: string, _role: string) => ({
    inbox: { remove: vi.fn() },
  }))
  const host = {
    context: { subprocess: { spawn: vi.fn() } },
    store: {
      // `store.tickets.get(ticket.id)` returns the live ticket whose latest assignment matches the one being launched.
      tickets: { open: () => [], get: () => ticket },
      triggers: { get: () => officeTrigger() },
      settings: () => settings(),
    },
    effects: { handle: vi.fn() },
    engine: { assignmentStarted: vi.fn() },
    machine: { stateDir },
    lifetime: new AbortController().signal,
    environment: () => [],
    sessions: {
      ensure,
      promptedId: (id: string) => 'm_' + id,
      holds: async () => false,
      prompt: vi.fn(async () => {}),
      relay: vi.fn(),
    },
    closing: () => false,
    paused: () => false,
    sourceLink: async () => ({}),
    repliedTo: () => undefined,
  }
  const executor = new DshExecutor(host as unknown as ExecutorHost)
  return { executor, ensure }
}

describe('office worker session sidebar visibility (009 §5.4 / §6 #2)', () => {
  let stateDir: string
  beforeEach(async () => { stateDir = await mkdtemp(join(tmpdir(), 'dsh-office-vis-')) })
  afterEach(async () => { await rm(stateDir, { recursive: true, force: true }) })

  it("an office ticket's launch registers a worker-<ticketId> session with cwd=office scratch dir and role worker (sidebar visibility)", async () => {
    // Real temp scratch dir acts as the already-prepared office workspace: an existing dir makes `launch` skip prepareDirectory.
    const scratchDir = join(stateDir, 'office', 'office-t_42')
    await mkdir(scratchDir, { recursive: true })
    const { ticket, assignment } = officeTicket(scratchDir)
    const { executor, ensure } = makeExecutor(stateDir, ticket)

    // `launch` is private; reach it via the same cast pattern used for `prepareDirectory` in dsh-office.test.ts.
    await (executor as unknown as { launch: (t: Ticket, a: Assignment) => Promise<void> }).launch(ticket, assignment)

    // The bundle's sidebar-visibility contract: office ticket → worker session registered with id `worker-<ticketId>`,
    // cwd = the office scratch directory, role `worker`. The harness SessionCorpus surfaces this session in the sidebar.
    expect(ensure).toHaveBeenCalledWith('worker-t_42', scratchDir, 'Office task', 'worker')
  })

  it('the kanban card links the office ticket to its in-Host worker session', () => {
    // Regression re-assert (canonical coverage is kanban-dispatch.test.ts): an office ticket's card links to its
    // in-Host worker session by the `worker-<ticketId>` convention, not to a botmux Feishu group.
    expect(deriveDispatchLink({ source: 'office', ticketId: 't_42' }))
      .toEqual({ kind: 'session', sessionId: 'worker-t_42', label: 'Worker session' })
  })
})
