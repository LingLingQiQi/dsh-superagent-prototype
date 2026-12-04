/** BotmuxExecutor: dispatches Feishu/desktop-source tickets to a botmux headless session and reports its results. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { key, latestAssignment, liveTicket, runningAssignment,
  type Assignment, type AssessmentOutcome, type EngineForExecutor, type Execution, type Executor, type OutboundMessage, type ReportState, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { Store } from '../app/store.ts'
import type { Sessions } from '../app/sessions.ts'
import { BotmuxCli, writePromptFile, type BotmuxRunner, type PollResult } from './botmux-cli.ts'
import type { Settings } from '../policy.ts'

const POLL_INTERVAL_MS = 5000
const SLOT_WAIT_MS = 5000

/** Host dependencies for `BotmuxExecutor`; the slice of the Runtime it needs, without the DSH Cordis runtime. */
export interface BotmuxExecutorHost {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'atomic' | 'afterCommit'>
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  readonly sessions: Pick<Sessions, 'relay'>
  /** Resolves a source link for a Trigger (mirrors DshExecutor's `host.sourceLink`) so a follow-up prompt carries its origin link (009 §5.2: deliver must not forward bare). */
  readonly sourceLink: (trigger: Trigger, signal?: AbortSignal) => Promise<{ source_url?: string; source_url_read?: string }>
  /** Shells out to `botmux`; `BotmuxExecutor` adapts `context.subprocess` to this in the Runtime. */
  readonly runner: BotmuxRunner
  /** The botmux bot (Feishu lark app id) to dispatch to. */
  readonly bot: string
  /** botmux's Claude Code working directory — the real repo path (NOT a DshExecutor worktree, which BotmuxExecutor never creates). */
  readonly workingDir: string
  /** Actor ids authorized to submit dev requests (admission gate; corresponds to 009 §5.7 source-auth). */
  readonly allowedActors: ReadonlySet<string>
  /** Actor ids confirmed to drive Claude Code (first-dispatch gate; an allowed-but-unconfirmed actor only reports `waiting`). */
  readonly confirmedActors: ReadonlySet<string>
  /** Maximum concurrent botmux sessions superagent will dispatch. */
  readonly maxConcurrent: number
  /** Sends a reply/notice to the ticket's origin Channel so the user sees dispatch confirmation + result (009 §5.2/§5.3). */
  readonly outbox: { send(message: OutboundMessage): void }
  /** Builds a ticket's Execution metadata; the Runtime wires the shared `ticketExecution`. */
  execution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Execution
}

/** The sources whose tickets the BotmuxExecutor may dispatch. The single source of truth: `CompositeExecutor` imports
 *  this and derives its routing set, so adding a botmux-dispatched source is a one-place change (no route/auth drift). */
export const BOTMUX_SOURCE_IDS = ['feishu', 'desktop'] as const

/**
 * Derive the BotmuxExecutor's governance fields (009 §5.7/§8 P4) from `store.settings()`, replacing the P1 provisional
 * env-var wiring. `bot`/`workingDir`/`maxConcurrent` come from `settings.dispatch.botmux` (defaults: ''/''/3 mirror the old
 * `BOTMUX_*` fallbacks). `allowedActors` reuse the existing `policy.sources[feishu|desktop].allowed` admission list, and
 * `confirmedActors` reuse Task 15's `confirmed` list — but only where that source's `confirmDispatch` is `enforce` (an actor
 * is never confirmed when the gate is off). Reading `store.settings()` on every call hot-reloads without a restart.
 */
export function botmuxHostConfig(store: { settings(): Settings }): {
  bot: string; workingDir: string; maxConcurrent: number; allowedActors: Set<string>; confirmedActors: Set<string>
} {
  const s = store.settings()
  const part = (id: string) => s.policy.sources[id]
  const allowedActors = new Set(BOTMUX_SOURCE_IDS.flatMap(k => (part(k)?.allowed ?? []).map(a => a.id)))
  const confirmedActors = new Set(
    BOTMUX_SOURCE_IDS.filter(k => part(k)?.confirmDispatch === 'enforce').flatMap(k => (part(k)?.confirmed ?? []).map(c => c.id)))
  const d = s.dispatch?.botmux
  return {
    bot: d?.bot ?? '',
    workingDir: d?.workingDir ?? '',
    maxConcurrent: d?.maxConcurrent ?? 3,
    allowedActors,
    confirmedActors,
  }
}

/** One dispatched botmux session. One assignment = one session = N turns: the first trigger is `current`, follow-ups queue
 *  in `queued` and are polled after `current` completes; `turnEnded` fires only when the queue drains. */
interface BotmuxSession {
  headlessId: string
  sessionId: string
  assignmentId: string
  current: string           // triggerId currently being polled
  queued: string[]          // follow-up triggerIds queued via `session send`, polled after `current` completes
  delivered: Set<string>    // input ids already turned into a botmux prompt/send (guards the launch↔deliver race)
  chatId?: string           // the Feishu group (oc_*) the session is bound to via `session publish --create-group` (009 §5.2 step 3)
}

/** `BotmuxSession` serialized for `<stateDir>/botmux-sessions.json` (Sets become arrays). */
interface PersistedSession {
  ticketId: string; headlessId: string; sessionId: string; assignmentId: string
  current: string; queued: string[]; delivered: string[]; chatId?: string
}

/**
 * Executes Feishu/desktop assignments in external botmux headless sessions. Launch and delivery are deferred out of the
 * Engine transaction via `store.afterCommit`; results are polled and pushed back through `EngineForExecutor`. Concurrency
 * is capped; senders are gated by `allowedActors` (admission) and `confirmedActors` (first dispatch). `resume()` reconciles
 * persisted and pending assignments after a restart.
 */
export class BotmuxExecutor implements Executor {
  private readonly cli: BotmuxCli
  private readonly polls = new Map<string, ReturnType<typeof setInterval>>()   // ticketId → poll interval
  private readonly waits = new Set<ReturnType<typeof setTimeout>>()             // deferred (re)launches while capped
  private readonly active = new Map<string, BotmuxSession>()                    // ticketId → session
  private inflight = 0
  private reportSeq = 0

  constructor(private readonly host: BotmuxExecutorHost) {
    this.cli = new BotmuxCli(host.runner)
  }

  /** Reuses the shared `ticketExecution` for `name`/`assignment` but overrides `directory` to `workingDir` (no worktree is created). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const execution = this.host.execution(ticket, outcome)
    return { ...ticket, execution: { ...execution, directory: this.host.workingDir } }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.launch(ticket.id, assignment.id) })
  }

  deliver(ticket: Ticket, _assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.deliverInputs(ticket.id) })
  }

  stop(ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel. Stop polling this ticket and free its slot; the botmux session keeps running
    // (visible to the user) but we no longer report on it.
    if (this.active.has(ticket.id)) {
      this.stopPolling(ticket.id)
      this.inflight--
      this.active.delete(ticket.id)
      this.persist()
    }
  }

  /** The botmux session bound to a ticket, if any (`chatId` = Feishu group, `headlessId` = botmux headless session). Exposed so the ticket view can derive dispatch links (009 §5.5). */
  sessionOf(ticketId: string): { chatId?: string; headlessId?: string } | undefined {
    const session = this.active.get(ticketId)
    return session ? { ...session.chatId ? { chatId: session.chatId } : {}, headlessId: session.headlessId } : undefined
  }

  install(): void { /* no host event subscriptions; polling is per-session */ }
  resume(): void {
    // Reconcile after a host restart: re-poll persisted active sessions (without re-firing assignmentStarted — the
    // assignment is already running), and re-launch pending assignments whose afterCommit launch did not survive the
    // crash (mirrors DshExecutor.resume re-queueing pending launches).
    for (const p of this.loadPersisted()) {
      const ticket = this.host.store.tickets.get(p.ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && liveTicket(ticket) && assignment && assignment.id === p.assignmentId) {
        this.active.set(p.ticketId, {
          headlessId: p.headlessId, sessionId: p.sessionId, assignmentId: p.assignmentId,
          current: p.current, queued: [...p.queued], delivered: new Set(p.delivered), chatId: p.chatId,
        })
        this.inflight++
        this.poll(p.ticketId)   // no assignmentStarted: the assignment is already running
      }
    }
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const assignment = latestAssignment(ticket)
      if (liveTicket(ticket) && assignment && assignment.state === 'pending' && !this.active.has(ticket.id)) {
        void this.launch(ticket.id, assignment.id)
      }
    }
  }
  async shutdown(): Promise<void> { this.clearTimers() }
  dispose(): void { this.clearTimers() }
  activeCount(): number { return this.inflight }

  /** Create a botmux headless session for a pending assignment with the origin trigger as its first prompt, then poll it. */
  private async launch(ticketId: string, assignmentId: string): Promise<void> {
    if (this.host.lifetime.aborted) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return

    // The origin Trigger is the prompt source (mirrors DshExecutor's `sourceTrigger`); `ticket.inputs` is empty at launch.
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    const actor = origin?.actor.id
    // Admission gate: only allowed actors may submit dev requests.
    if (!origin || !actor || !this.host.allowedActors.has(actor)) {
      this.fail(ticketId, `Refused: sender ${actor ?? 'unknown'} is not authorized to dispatch dev work.`)
      return
    }
    // First-dispatch gate: an allowed actor must also be confirmed before it may drive Claude Code.
    if (!this.host.confirmedActors.has(actor)) {
      this.report(ticketId, 'waiting', `Sender ${actor} is allowed but not yet confirmed; awaiting owner confirmation.`)
      return   // assignment stays pending; resume() re-launches after the owner confirms + restarts
    }
    // Concurrency cap: defer until a slot frees.
    if (this.inflight >= this.host.maxConcurrent) {
      this.after(SLOT_WAIT_MS, () => { void this.launch(ticketId, assignmentId) })
      return
    }
    this.inflight++

    const promptFile = await writePromptFile(origin.text)
    if (this.host.lifetime.aborted) { this.inflight--; return }
    const result = await this.cli.runSession({ bot: this.host.bot, workingDir: this.host.workingDir, title: ticket.title, promptFile })
    if (this.host.lifetime.aborted) { this.inflight--; return }
    if (!result.ok) { this.inflight--; this.fail(ticketId, result.error); return }

    // Bind the session to a Feishu group so the user can follow dev live (009 §5.2 step 3-4 / §7.1 step 3-4). Best-effort:
    // a failed publish leaves Claude Code running (already dispatched); we warn rather than kill the ticket, so the owner
    // still gets the result via the ready report — only live Feishu follow-up is lost.
    const published = await this.cli.publish({ sessionId: result.sessionId, name: ticket.title })
    if (this.host.lifetime.aborted) { this.inflight--; return }
    const track = published.ok
      ? `Dev dispatched to botmux. Track in Feishu group "task: ${ticket.title}" (chat ${published.chatId}).`
      : `Dev dispatched to botmux (session ${result.headlessId}). WARNING: Feishu group creation failed (${published.error}); follow in botmux Web Terminal.`
    const session: BotmuxSession = {
      headlessId: result.headlessId, sessionId: result.sessionId, assignmentId,
      current: result.triggerId, queued: [], delivered: new Set(),
      chatId: published.ok ? published.chatId : undefined,
    }
    this.active.set(ticketId, session)
    this.persist()
    // assignmentStarted may re-deliver any follow-up Inputs that arrived meanwhile (the Engine calls deliver() for them);
    // deliverInputs sends them as queued turns without starting a second poll.
    this.host.engine.assignmentStarted(ticketId, assignmentId)
    this.report(ticketId, 'progress', track)
    this.poll(ticketId)
  }

  /** Start (or keep) a single poll interval for `ticketId`; reads `result(headlessId, session.current)` each tick. */
  private poll(ticketId: string): void {
    if (this.polls.has(ticketId)) return   // one poll per ticket, regardless of queued follow-ups
    const timer = setInterval(() => { void this.tick(ticketId) }, POLL_INTERVAL_MS)
    this.polls.set(ticketId, timer)
  }

  /** One poll tick: advance the queued turns, or tear down and report when the session reaches a terminal state. */
  private async tick(ticketId: string): Promise<void> {
    if (this.host.lifetime.aborted) { this.stopPolling(ticketId); return }
    const session = this.active.get(ticketId)
    if (!session) return   // stopped
    let result: PollResult
    try { result = await this.cli.result(session.headlessId, session.current) }
    catch (error) { result = { state: 'failed', error: String(error) } }
    if (!this.active.has(ticketId)) return   // stopped while awaiting result — do not double-decrement
    if (result.state === 'running') return
    // A completed turn with queued follow-ups advances to the next turn (one assignment = N turns); keep polling.
    if (result.state === 'completed' && session.queued.length > 0) {
      session.current = session.queued.shift()!
      this.persist()
      this.report(ticketId, 'progress', 'Follow-up dispatched to botmux.')
      return
    }
    // All turns drained, or a failed/interrupted turn: tear down exactly once. The terminal callbacks
    // (turnEnded/assignmentInterrupted/fail) fire BEFORE the session deletion is persisted: if the host crashes in
    // between, the session remains in botmux-sessions.json so resume() re-polls it and re-discovers the terminal state
    // (the idempotent Outbox drops the duplicate ready message). Persisting the deletion first would orphan a running
    // assignment that nothing re-polls (009 §9 #7/#8).
    this.stopPolling(ticketId)
    this.inflight--
    this.active.delete(ticketId)
    if (result.state === 'completed') {
      this.report(ticketId, 'ready', result.output?.trim() || 'Dev completed in botmux.')
      this.host.engine.turnEnded(ticketId, session.assignmentId)
    } else if (result.state === 'interrupted') {
      this.host.engine.assignmentInterrupted(ticketId, session.assignmentId)
    } else {
      this.fail(ticketId, result.error || `botmux session ${result.state}`)
    }
    this.persist()
  }

  /** Records a report, sends the summary to the ticket's origin Channel via outbox, and relays it to the main Session for terminal states. */
  private report(ticketId: string, state: ReportState, summary: string): void {
    // reportSeq increments once per report (every state) so each outbox id is unique. Incrementing only on terminal
    // states left two consecutive `progress` reports (launch + a queued follow-up advancing in tick) sharing one id, and
    // the idempotent Outbox silently dropped the second — hiding the follow-up dispatch confirmation from the user's
    // Channel (009 §7.1).
    const seq = this.reportSeq++
    this.host.store.atomic(() => {
      this.host.engine.report(ticketId, { state, summary })
      // Send the dispatch confirmation + result to the origin Channel so the user sees it where they asked (009 §5.2/§5.3).
      const ticket = this.host.store.tickets.get(ticketId)
      const origin = ticket && this.host.store.triggers.get(ticket.origin.triggerId)
      if (origin?.channel) {
        this.host.outbox.send({
          id: key('botmux-channel', ticketId, state, String(seq)),
          channel: origin.channel, text: summary,
          kind: state === 'ready' || state === 'failed' || state === 'dropped' ? 'reply' : 'notice',
          ticketId,
        })
      }
      if (state === 'ready' || state === 'failed' || state === 'dropped') {
        this.host.sessions.relay(key('botmux-report', ticketId, state, String(seq), summary.slice(0, 80)), summary)
      }
    })
  }

  /** Records a `failed` report and relays the failure to the main Session. */
  private fail(ticketId: string, summary: string): void { this.report(ticketId, 'failed', summary) }

  /** The raw prompt text for a follow-up Input: the Trigger's text for trigger/resumed inputs, else the input's own text. */
  private inputText(input: TicketInput): string {
    if (input.kind === 'trigger' || input.kind === 'resumed') return this.host.store.triggers.get(input.triggerId)?.text ?? ''
    if (input.kind === 'text' || input.kind === 'note') return input.text
    return ''   // policy-changed / reopen carry no prompt text
  }

  /** A follow-up prompt with its source link appended for trigger/resumed inputs (009 §5.2: `deliver` must not forward bare —
   *  it formats the message with `host.sourceLink(trigger)` before `session send`). Best-effort: a failed link lookup degrades
   *  to the bare text rather than dropping the follow-up. */
  private async formatFollowup(input: TicketInput): Promise<string> {
    const text = this.inputText(input)
    if (input.kind === 'trigger' || input.kind === 'resumed') {
      const trigger = this.host.store.triggers.get(input.triggerId)
      if (trigger) {
        try {
          const { source_url } = await this.host.sourceLink(trigger, this.host.lifetime)
          if (source_url) return `${text}\n\nSource: ${source_url}`
        } catch { /* best-effort: the source link is enrichment, not required to dispatch the follow-up */ }
      }
    }
    return text
  }

  private stopPolling(ticketId: string): void {
    const timer = this.polls.get(ticketId)
    if (timer) { clearInterval(timer); this.polls.delete(ticketId) }
  }
  private after(ms: number, fn: () => void): void { this.waits.add(setTimeout(fn, ms)) }
  private clearTimers(): void {
    for (const timer of this.polls.values()) clearInterval(timer); this.polls.clear()
    for (const timer of this.waits) clearTimeout(timer); this.waits.clear()
  }

  /** Sends undelivered follow-up Inputs as queued turns on the active botmux session (no new poll: the single
   *  per-ticket poll advances through `session.queued` as each turn completes). Trigger/resumed inputs are re-gated
   *  by `allowedActors`/`confirmedActors` on every dispatch and formatted with their source link (009 §5.2). */
  private async deliverInputs(ticketId: string): Promise<void> {
    const session = this.active.get(ticketId)
    if (!session) return   // not yet launched, or already stopped
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const fresh = ticket.inputs.filter(input => !session.delivered.has(input.id))
    for (const input of fresh) {
      // Re-check the sender of a follow-up trigger: admission + first-dispatch confirmation apply on every dispatch.
      if (input.kind === 'trigger' || input.kind === 'resumed') {
        const actor = this.host.store.triggers.get(input.triggerId)?.actor.id
        if (!actor || !this.host.allowedActors.has(actor) || !this.host.confirmedActors.has(actor)) {
          this.host.engine.deliveryFailed(ticketId, session.assignmentId, `Refused: follow-up sender ${actor ?? 'unknown'} is not confirmed.`)
          session.delivered.add(input.id)   // do not retry this refused input
          continue
        }
      }
      const promptFile = await writePromptFile(await this.formatFollowup(input))   // 009 §5.2: format with sourceLink, not bare text
      if (!this.active.has(ticketId)) return   // stopped while awaiting
      const result = await this.cli.send({ headlessId: session.headlessId, promptFile })
      if (!this.active.has(ticketId)) return
      if (!result.ok) { this.host.engine.deliveryFailed(ticketId, session.assignmentId, result.error); return }
      session.queued.push(result.triggerId)
      session.delivered.add(input.id)
      this.host.store.atomic(() => {
        this.host.engine.inputsDelivered(ticketId, session.assignmentId, [input.id])
        this.host.engine.inputsRead(ticketId, [input.id])   // botmux exposes no "read" event; treat delivered as read
      })
    }
    this.persist()
    // No new poll: the single per-ticket poll advances from session.current through session.queued as each completes.
  }
  private persist(): void {
    const data: PersistedSession[] = [...this.active.entries()].map(([ticketId, s]) => ({
      ticketId, headlessId: s.headlessId, sessionId: s.sessionId, assignmentId: s.assignmentId,
      current: s.current, queued: s.queued, delivered: [...s.delivered], chatId: s.chatId,
    }))
    const path = join(this.host.machine.stateDir, 'botmux-sessions.json')
    try {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(data, null, 2))   // atomic: write temp, then rename
      renameSync(tmp, path)
    } catch { /* best-effort; resume degrades to re-launching pending assignments */ }
  }
  private loadPersisted(): PersistedSession[] {
    try { return JSON.parse(readFileSync(join(this.host.machine.stateDir, 'botmux-sessions.json'), 'utf8')) as PersistedSession[] }
    catch { return [] }
  }
}
