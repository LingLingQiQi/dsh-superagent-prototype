import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotmuxExecutor, type BotmuxExecutorHost } from './botmux.ts'
import type { BotmuxRunner } from './botmux-cli.ts'
import type { Assignment, Ticket, TicketInput } from '../core/index.ts'

const POLL = 5000

function ticket(id: string, _actor = 'ou_owner'): Ticket {
  return {
    id, title: `Ticket ${id}`, decisionId: 'd1',
    mandate: { strength: 'request', basis: { rules: [] } } as never,
    channels: [], assignments: [{ id: `a_${id}`, state: 'pending', createdAt: '2026-12-03T00:00:00Z' }],
    // At launch `ticket.inputs` is empty: the origin Trigger lives in `ticket.origin.triggerId` (mirrors DshExecutor's
    // `sourceTrigger`), so the prompt is built from it, not from `inputs`. Follow-up Inputs arrive later via `deliver`.
    inputs: [], undelivered: [], origin: { triggerId: `t_${id}`, triggerIds: [`t_${id}`] },
    // `assignment` is deliberately empty: the prompt must come from the trigger text, not this field (see launch).
    execution: { name: `w-${id}`, directory: `/work/w-${id}`, assignment: '' },
    createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
  } as unknown as Ticket
}

function makeHost(over: Partial<BotmuxExecutorHost> = {}) {
  const engine = {
    assignmentStarted: vi.fn(), report: vi.fn(), turnEnded: vi.fn(),
    deliveryFailed: vi.fn(), inputsDelivered: vi.fn(), inputsRead: vi.fn(), assignmentInterrupted: vi.fn(),
  }
  const tickets = new Map<string, Ticket>()
  const triggers = new Map<string, { id: string; source: string; actor: { id: string }; text: string }>()
  const store = {
    tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()] },
    triggers: { get: (id: string) => triggers.get(id) },
    atomic: <T>(work: () => T): T => work(), afterCommit: (action: () => void) => action(),
  }
  const sessions = { relay: vi.fn() }
  const host = {
    engine, store, machine: { stateDir: '/state' }, lifetime: new AbortController().signal,
    sessions, runner: async () => ({ stdout: '', exitCode: 0 }),
    sourceLink: async () => ({}),   // default: no source url; tests that need it override via makeHost
    bot: 'cli_app', workingDir: '/repo', allowedActors: new Set(['ou_owner']), confirmedActors: new Set(['ou_owner']),
    maxConcurrent: 3,
    execution: (t: Ticket) => t.execution ?? { name: 'w', directory: '/work', assignment: '' },
    outbox: { send() {} },   // no-op: existing test triggers have no channel, so outbox.send is never called
    ...over,
  } as unknown as BotmuxExecutorHost
  return { host, engine, tickets, triggers, sessions }
}

/** A trigger stored under `t_<id>` with the given actor + request text (the text becomes the botmux prompt). */
const trigger = (id: string, actor: string, text: string) =>
  ({ id: `t_${id}`, source: 'feishu', actor: { id: actor }, text })

describe('BotmuxExecutor.launch', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('dispatches to botmux, reports progress, and reports ready + turnEnded on completion', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl_1', sessionId: 'sess_1' }, trigger: { triggerId: 'trg_1', action: 'queued' } }), // launch runSession
      JSON.stringify({ ok: true, sessionId: 'sess_1', chatId: 'oc_t1' }),                                                                     // launch publish --create-group
      JSON.stringify({ state: 'running' }),                                                                                                    // poll 1: running
      JSON.stringify({ state: 'completed', output: { content: 'shipped PR #4' } }),                                                            // poll 2: completed → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t1', ticket('t1')); triggers.set('t_t1', trigger('t1', 'ou_owner', 'build the login page'))
    const ex = new BotmuxExecutor(host)

    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t1', 'a_t1')
    expect(engine.assignmentStarted).toHaveBeenCalledWith('t1', 'a_t1')
    // publish bound the session to a Feishu group; its chat id is surfaced in the progress report (009 §5.2 step 4).
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'progress', summary: expect.stringContaining('oc_t1') }))

    await vi.advanceTimersByTimeAsync(POLL)   // first poll: running
    expect(engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready' }))
    await vi.advanceTimersByTimeAsync(POLL)   // second poll: completed
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready', summary: 'shipped PR #4' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('t1', 'a_t1')
  })

  it('continues (with a warning) when Feishu group creation fails — best-effort publish', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl_9', sessionId: 'sess_9' }, trigger: { triggerId: 'trg_9' } }), // runSession
      JSON.stringify({ ok: false, error: 'create-group did not return a chat id' }),                                          // publish fails
      JSON.stringify({ state: 'completed', output: { content: 'done' } }),                                                    // poll → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('p9', ticket('p9')); triggers.set('t_p9', trigger('p9', 'ou_owner', 'ship it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('p9', 'a_p9')
    expect(engine.assignmentStarted).toHaveBeenCalledWith('p9', 'a_p9')   // not killed: Claude Code is already running
    expect(engine.report).toHaveBeenCalledWith('p9', expect.objectContaining({ state: 'progress', summary: expect.stringContaining('WARNING') }))
    await vi.advanceTimersByTimeAsync(POLL)
    expect(engine.report).toHaveBeenCalledWith('p9', expect.objectContaining({ state: 'ready' }))   // result still reaches the owner
  })

  it('writes the trigger text (NOT execution.assignment) as the prompt', async () => {
    // Guards against the empty-prompt regression: execution.assignment is '' on this ticket.
    const seen: string[][] = []
    const runner: BotmuxRunner = async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } }), exitCode: 0 } }
    const { host, tickets, triggers } = makeHost({ runner })
    tickets.set('p1', ticket('p1')); triggers.set('t_p1', trigger('p1', 'ou_owner', 'refactor the auth module'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('p1', 'a_p1')
    const promptFile = seen[0]![seen[0]!.indexOf('--prompt-file') + 1]!
    expect(await readFile(promptFile, 'utf8')).toContain('refactor the auth module')
  })

  it('refuses a sender not in allowedActors with a failed report and never dispatches', async () => {
    const runner = vi.fn<BotmuxRunner>()
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t2', ticket('t2')); triggers.set('t_t2', trigger('t2', 'ou_stranger', 'do something'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t2', 'a_t2')
    expect(runner).not.toHaveBeenCalled()
    expect(engine.report).toHaveBeenCalledWith('t2', expect.objectContaining({ state: 'failed' }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('holds (waiting) an allowed-but-unconfirmed sender and never dispatches (first-dispatch gate)', async () => {
    const runner = vi.fn<BotmuxRunner>()
    const { host, engine, tickets, triggers } = makeHost({ runner, confirmedActors: new Set<string>() })
    tickets.set('t4', ticket('t4')); triggers.set('t_t4', trigger('t4', 'ou_owner', 'first dispatch'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t4', 'a_t4')
    expect(runner).not.toHaveBeenCalled()
    expect(engine.assignmentStarted).not.toHaveBeenCalled()   // assignment stays pending; resume() re-launches after confirmation
    expect(engine.report).toHaveBeenCalledWith('t4', expect.objectContaining({ state: 'waiting' }))
  })

  it('reports failed when botmux runSession fails', async () => {
    const runner: BotmuxRunner = async () => ({ stdout: JSON.stringify({ ok: false, error: 'no online botmux daemon; run botmux start first' }), exitCode: 1 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t3', ticket('t3')); triggers.set('t_t3', trigger('t3', 'ou_owner', 'build it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t3', 'a_t3')
    expect(engine.report).toHaveBeenCalledWith('t3', expect.objectContaining({ state: 'failed', summary: expect.stringContaining('no online botmux daemon') }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('defers launch while at the concurrency cap', async () => {
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, maxConcurrent: 1 })
    tickets.set('a', ticket('a')); tickets.set('b', ticket('b'))
    triggers.set('t_a', trigger('a', 'ou_owner', 'task a')); triggers.set('t_b', trigger('b', 'ou_owner', 'task b'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('a', 'a_a')
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('b', 'a_b')
    expect(engine.assignmentStarted).toHaveBeenCalledTimes(1)   // only 'a' dispatched; 'b' deferred
  })
})

describe('BotmuxExecutor.start', () => {
  it('defers launch through store.afterCommit (not synchronously)', () => {
    const afterCommit = vi.fn()   // does NOT fire the action: proves launch is deferred, not called inline
    const { host } = makeHost({ store: {
      tickets: { get: () => undefined, open: () => [] }, triggers: { get: () => undefined },
      atomic: (w: () => void) => w(), afterCommit,
    } as never })
    const ex = new BotmuxExecutor(host)
    ex.start(ticket('s1'), { id: 'a_s1', state: 'pending', createdAt: '' } as unknown as Assignment)
    expect(afterCommit).toHaveBeenCalledTimes(1)   // start deferred launch through store.afterCommit
  })
})

describe('BotmuxExecutor.deliver', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('queues a follow-up behind the running turn and advances to it (no second poll)', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), // launch runSession
      JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_d1' }),                                              // launch publish --create-group
      JSON.stringify({ ok: true, trigger: { triggerId: 't2' } }),                                                 // deliver send
      JSON.stringify({ state: 'completed', output: { content: 'turn1 done' } }),                                  // poll t1 → advance to t2
      JSON.stringify({ state: 'running' }),                                                                        // poll t2
      JSON.stringify({ state: 'completed', output: { content: 'all done' } }),                                    // poll t2 → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    const t = ticket('d1')
    t.inputs = [{ id: 'in1', kind: 'text', text: 'please also add tests', at: '' } as unknown as TicketInput]
    tickets.set('d1', t); triggers.set('t_d1', trigger('d1', 'ou_owner', 'build it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('d1', 'a_d1')   // runSession → [0], publish → [1]; poll registered
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('d1')        // send → [2]; t2 queued; no new poll
    expect(engine.inputsDelivered).toHaveBeenCalledWith('d1', 'a_d1', ['in1'])
    expect(engine.inputsRead).toHaveBeenCalledWith('d1', ['in1'])
    expect(engine.turnEnded).not.toHaveBeenCalled()   // follow-up queued, turn still running

    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t1) → [3] completed, queued=[t2] → advance current=t2
    expect(engine.report).toHaveBeenCalledWith('d1', expect.objectContaining({ state: 'progress' }))
    expect(engine.turnEnded).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t2) → [4] running → return
    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t2) → [5] completed, queued=[] → ready + turnEnded
    expect(engine.report).toHaveBeenCalledWith('d1', expect.objectContaining({ state: 'ready', summary: 'all done' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('d1', 'a_d1')
  })

  it('appends a source link to a trigger follow-up (deliver must not forward bare, 009 §5.2)', async () => {
    const promptFiles: string[] = []
    const runner: BotmuxRunner = async (argv) => {
      if (argv.includes('run')) return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), exitCode: 0 }
      if (argv.includes('publish')) return { stdout: JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_s' }), exitCode: 0 }
      if (argv.includes('send')) { promptFiles.push(argv[argv.indexOf('--prompt-file') + 1]!); return { stdout: JSON.stringify({ ok: true, trigger: { triggerId: 't2' } }), exitCode: 0 } }
      return { stdout: JSON.stringify({ state: 'running' }), exitCode: 0 }
    }
    const { host, engine, tickets, triggers } = makeHost({ runner, sourceLink: async () => ({ source_url: 'https://feishu/example/t_t2' }) })
    const t = ticket('d2')
    t.inputs = [{ id: 'in_t2', kind: 'trigger', triggerId: 't_t2', at: '' } as unknown as TicketInput]
    tickets.set('d2', t); triggers.set('t_d2', trigger('d2', 'ou_owner', 'build it')); triggers.set('t_t2', trigger('t2', 'ou_owner', 'add logging'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('d2', 'a_d2')
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('d2')
    const sent = await Promise.all(promptFiles.map(p => readFile(p, 'utf8')))
    expect(sent.some(s => s.includes('add logging') && s.includes('https://feishu/example/t_t2'))).toBe(true)
    expect(engine.inputsDelivered).toHaveBeenCalledWith('d2', 'a_d2', ['in_t2'])
  })

  it('sends each progress report to the Channel with a DISTINCT outbox id (no silent dedup, 009 §7.1)', async () => {
    // Regression: reportSeq once incremented only on terminal states, so launch's progress report and a queued
    // follow-up's progress report shared one outbox id; the idempotent Outbox dropped the second, hiding the
    // follow-up dispatch confirmation from the user's Channel.
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), // launch runSession
      JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_c1' }),                                              // launch publish
      JSON.stringify({ ok: true, trigger: { triggerId: 't2' } }),                                                 // deliver send
      JSON.stringify({ state: 'completed', output: { content: 'turn1 done' } }),                                  // poll t1 → advance (progress #2)
      JSON.stringify({ state: 'completed', output: { content: 'all done' } }),                                    // poll t2 → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    // The outbox mimics the real Outbox's idempotent dedup (duplicate ids are ignored) so the test observes exactly
    // what reaches the user's Channel.
    const sent: { id: string; kind: string }[] = []
    const seenIds = new Set<string>()
    const outbox = { send: (m: { id: string; kind: string }) => { if (seenIds.has(m.id)) return; seenIds.add(m.id); sent.push(m) } }
    const { host, tickets, triggers } = makeHost({ runner, outbox: outbox as never })
    const t = ticket('c1')
    t.inputs = [{ id: 'in1', kind: 'text', text: 'also add tests', at: '' } as unknown as TicketInput]
    tickets.set('c1', t)
    // The origin trigger carries a Channel: the dispatch confirmation + follow-up notice go there (009 §5.2/§7.1).
    triggers.set('t_c1', { id: 't_c1', source: 'feishu', actor: { id: 'ou_owner' }, text: 'build it',
      channel: { source: 'feishu', thread: 'oc_c1', address: {} } } as never)
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('c1', 'a_c1')   // progress #1 (dispatched)
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('c1')        // send → t2 queued
    await vi.advanceTimersByTimeAsync(POLL)   // tick: t1 completed + queued → advance → progress #2 (Follow-up dispatched)
    await vi.advanceTimersByTimeAsync(POLL)   // tick: t2 completed → ready
    const notices = sent.filter(m => m.kind === 'notice')
    expect(notices).toHaveLength(2)   // both progress reports reached the Channel — the 2nd was NOT deduped away
    expect(new Set(notices.map(m => m.id)).size).toBe(2)   // distinct ids
  })
})

describe('BotmuxExecutor.resume', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('re-launches a pending assignment whose afterCommit did not survive a crash', async () => {
    const stateDir = join(tmpdir(), `bm-resume-${Date.now()}`)
    await mkdir(stateDir, { recursive: true })
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r1'); t.assignments = [{ id: 'a_r1', state: 'pending', createdAt: '' } as never]
    tickets.set('r1', t); triggers.set('t_r1', trigger('r1', 'ou_owner', 'resume me'))
    const ex = new BotmuxExecutor(host)
    ex.resume()                                       // re-launches the pending assignment (afterCommit was lost)
    // writePromptFile's real libuv I/O cannot be flushed by advanceTimersByTimeAsync (it drains microtasks, not the
    // event-loop poll phase); yield via real fs writes until the detached launch fires assignmentStarted.
    for (let k = 0; k < 10 && engine.assignmentStarted.mock.calls.length === 0; k++) {
      await writeFile(join(stateDir, `flush-${k}`), 'x', 'utf8')
    }
    await vi.advanceTimersByTimeAsync(POLL)           // first poll tick (running)
    expect(engine.assignmentStarted).toHaveBeenCalledWith('r1', 'a_r1')
    await rm(stateDir, { recursive: true, force: true })
  })

  it('re-polls a persisted active session without re-firing assignmentStarted', async () => {
    const stateDir = join(tmpdir(), `bm-poll-${Date.now()}`)
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'botmux-sessions.json'), JSON.stringify([
      { ticketId: 'r2', headlessId: 'hl2', sessionId: 's2', assignmentId: 'a_r2', current: 't2', queued: [], delivered: [] },
    ]), 'utf8')
    const responses = [JSON.stringify({ state: 'completed', output: { content: 'done' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r2'); t.assignments = [{ id: 'a_r2', state: 'running', createdAt: '' } as never]
    tickets.set('r2', t); triggers.set('t_r2', trigger('r2', 'ou_owner', 'reload'))
    const ex = new BotmuxExecutor(host)
    ex.resume()
    expect(engine.assignmentStarted).not.toHaveBeenCalled()   // already running — resume must NOT re-start it
    await vi.advanceTimersByTimeAsync(POLL)                   // tick: result(hl2, t2) → completed → ready + turnEnded
    expect(engine.report).toHaveBeenCalledWith('r2', expect.objectContaining({ state: 'ready' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('r2', 'a_r2')
    await rm(stateDir, { recursive: true, force: true })
  })
})

describe('BotmuxExecutor.stop', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('stops polling, frees the slot, and does not double-report', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } }),
      JSON.stringify({ state: 'running' }),
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('s1', ticket('s1')); triggers.set('t_s1', trigger('s1', 'ou_owner', 'stop me'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('s1', 'a_s1')
    expect((ex as unknown as { activeCount: () => number }).activeCount()).toBe(1)
    ex.stop(ticket('s1'), { id: 'a_s1' } as never, 'ended')
    expect((ex as unknown as { activeCount: () => number }).activeCount()).toBe(0)   // slot freed
    await vi.advanceTimersByTimeAsync(POLL)   // no tick fires (interval cleared by stop)
    expect(engine.turnEnded).not.toHaveBeenCalled()   // not double-reported after stop
  })
})
