/** BotmuxExecutor: dispatches Feishu/desktop-source tickets to a botmux headless session and reports its results. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { key, latestAssignment, liveTicket, runningAssignment,
  type Assignment, type AssessmentOutcome, type EngineForExecutor, type Execution, type Executor, type ReportState, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { Store } from '../app/store.ts'
import type { Sessions } from '../app/sessions.ts'
import { BotmuxCli, writePromptFile, type BotmuxRunner, type PollResult } from './botmux-cli.ts'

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
  /** Builds a ticket's Execution metadata; the Runtime wires the shared `ticketExecution`. */
  execution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Execution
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

  stop(_ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel. Task 3 stops the per-ticket poll and frees the slot here; the botmux session keeps
    // running (visible to the user) but we no longer report on it.
  }

  install(): void { /* no host event subscriptions; polling is per-session */ }
  resume(): void { /* Task 3: re-poll persisted sessions and re-launch pending assignments */ }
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
    // All turns drained, or a failed/interrupted turn: tear down exactly once.
    this.stopPolling(ticketId)
    this.inflight--
    this.active.delete(ticketId)
    this.persist()
    if (result.state === 'completed') {
      this.report(ticketId, 'ready', result.output?.trim() || 'Dev completed in botmux.')
      this.host.engine.turnEnded(ticketId, session.assignmentId)
    } else if (result.state === 'interrupted') {
      this.host.engine.assignmentInterrupted(ticketId, session.assignmentId)
    } else {
      this.fail(ticketId, result.error || `botmux session ${result.state}`)
    }
  }

  /** Records a report and relays a plain-text summary to the main Session for terminal states. */
  private report(ticketId: string, state: ReportState, summary: string): void {
    this.host.store.atomic(() => {
      this.host.engine.report(ticketId, { state, summary })
      if (state === 'ready' || state === 'failed' || state === 'dropped') {
        this.host.sessions.relay(key('botmux-report', ticketId, state, String(this.reportSeq++), summary.slice(0, 80)), summary)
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

  /** Task 3 fills these in; stubs here so the class compiles standalone. */
  private async deliverInputs(_ticketId: string): Promise<void> { /* Task 3 */ }
  private persist(): void { /* Task 3 */ }
}
