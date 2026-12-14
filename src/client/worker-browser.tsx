/** The executor list rendered inside the Superagent sidebar's `sidebar.workspaces` occupant: lists the Sessions
 *  Superagent dispatched (worker-*) with their Ticket title and state, opening one on click. It lives in the
 *  persistent sidebar, outside the main panel's PanelProvider, so it receives `openSession`/`call` via the slot
 *  `inject` factory, `t` via `locale` injection, and `useSessions`/`usePanelInfo` as root-scope GlobalStandardProps
 *  hooks — never `usePanel()`. Wide/rail switching is owned by the surrounding `SuperagentSidebar`; this component
 *  always renders the expanded list. */
import { useMemo } from 'react'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { usePoll, type Call, type TicketRow } from './api.ts'
import { when, type T } from './text.ts'

type SessionSelector = SnapshotSelectorHook<SessionListState>
/** Precise selector-call signature used at the call site: `useSessions` is a root-scope GlobalStandardProps hook whose
 *  `SnapshotSelectorHook` type alias resolves through an optional peer package; binding it to this generic signature
 *  keeps the selector parameter contextually typed. */
type SessionSelect = <Selected>(selector: (snapshot: SessionListState) => Selected) => Selected
/** Active-panel snapshot read by the global `usePanelInfo` hook; `activePanelId` is `null` when the native
 *  conversation view is showing (no panel selected), so a worker Session can be the main view. */
type PanelInfoState = { activePanelId: string | null }
type PanelInfoSelect = <Selected>(selector: (info: PanelInfoState) => Selected) => Selected

export interface WorkerBrowserProps {
  /** Reactive Session catalog selector (global `useSessions` standard prop). */
  useSessions: SessionSelector
  /** Active-panel selector (global `usePanelInfo` standard prop); a null panel means a worker can be the main view.
   *  Optional so the browser degrades to "no panel selected" if the host ever omits the hook. */
  usePanelInfo?: SnapshotSelectorHook<PanelInfoState>
  /** Open a Session in the workspace, supplied by the slot's `inject` factory. */
  openSession: (sessionId: string) => Promise<void>
  /** API caller for `GET tickets`, supplied by the slot's `inject` factory. */
  call: Call
  /** Translator, supplied by the slot's `locale` injection. */
  t: T
}

const WORKER_PREFIX = 'worker-'

interface WorkerItem { id: string; running: boolean; updatedAt?: string; title?: string; displayTitle?: string }

/** Display status of a worker from its Session running flag and whether its Ticket is still open. `GET tickets`
 *  defaults to `state=open`, so an ended Ticket drops out of the response while its worker Session lingers in the
 *  catalog — a non-running worker whose Ticket is gone has finished, not stalled. */
function workerStatus(t: T, running: boolean, ticket: TicketRow | undefined): { dot: string; label: string } {
  if (running) return { dot: 'dt-worker-on', label: t('worker.running') }
  if (!ticket) return { dot: 'dt-worker-done', label: t('worker.done') }
  return { dot: 'dt-worker-idle', label: t('worker.idle') }
}

/** The executor list: `worker-*` Sessions sorted with running first, each opening on click. All hooks are called
 *  unconditionally — `mainSessionId` is always read from the catalog and only *used* when no panel is active — so the
 *  hook call count stays constant across renders (a conditional `useSessions` call here previously crashed the entry
 *  on every panel toggle, abdicating the slot to the native Workspace browser). */
export function WorkerBrowser({ useSessions, usePanelInfo, openSession, call, t }: WorkerBrowserProps) {
  const select = useSessions as SessionSelect
  const ids = select(s => s.ids)
  const byId = select(s => s.byId)
  // The active worker is the Session retained as the main view, and only while no panel is selected (mirrors the
  // native Workspace browser's `mainSessionId` + `panelActive` read). `mainView` is a runtime retention source the
  // published `SessionReferenceSource` union does not list, so cast to read it.
  const mainSessionId = select(s => Object.values(s.byId).find(sess => ((sess.retainedBy as Partial<Record<string, number>>)?.mainView ?? 0) > 0)?.id)
  const panelActive = usePanelInfo ? (usePanelInfo as PanelInfoSelect)(info => info.activePanelId !== null) : false
  const activeId = panelActive ? undefined : mainSessionId
  const workers = useMemo<WorkerItem[]>(() => ids
    .filter(id => id.startsWith(WORKER_PREFIX))
    .map(id => {
      const session = byId[id]
      // The published SessionSummary type omits `title`/`displayTitle`/`retainedBy`, but the session controller
      // populates them at runtime: `Sessions.ensure` calls `sessionController.rename(sessionId, ticket.title)` on
      // launch, so every worker Session carries its Ticket title even after the Ticket ends and drops out of
      // `GET tickets`. Read them the same way `retainedBy` is read below.
      const meta = session as { title?: string; displayTitle?: string } | undefined
      const updatedAt = session?.updatedAt
      return { id, running: session?.running ?? false, title: meta?.title, displayTitle: meta?.displayTitle,
        // SessionSummary.updatedAt is a numeric timestamp; normalize to ISO so string sort and `when` agree.
        updatedAt: updatedAt !== undefined ? new Date(updatedAt).toISOString() : undefined }
    }), [ids, byId])
  const { data } = usePoll(() => call('GET tickets', { query: { limit: 200 } }), [call])
  const ticketBySession = useMemo(() => {
    const map = new Map<string, TicketRow>()
    for (const ticket of data?.items ?? []) if (ticket.sessionId) map.set(ticket.sessionId, ticket)
    return map
  }, [data])
  const sorted = useMemo(() => [...workers].sort((a, b) => {
    const diff = (b.running ? 1 : 0) - (a.running ? 1 : 0)
    return diff !== 0 ? diff : (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
  }), [workers])
  const lang = t('lang')
  return <section className="dt-worker-section">
    <h2 className="dt-worker-title">{t('sidebar.workers')}</h2>
    {sorted.length ? <ul className="dt-worker-list">
      {sorted.map(worker => {
        const ticket = ticketBySession.get(worker.id)
        const status = workerStatus(t, worker.running, ticket)
        // Prefer the live Ticket title (open Ticket); fall back to the Session's persisted title (survives the
        // Ticket ending and leaving the `GET tickets` response), then its display title, before the unreadable
        // hash suffix as a last resort.
        const label = ticket?.title ?? worker.title ?? worker.displayTitle ?? worker.id.slice(WORKER_PREFIX.length)
        return <li key={worker.id} className="dt-worker-item">
          <button type="button" className={`dt-worker-open${worker.id === activeId ? ' dt-worker-selected' : ''}`} onClick={() => { void openSession(worker.id) }}>
            <span className={`dt-worker-dot ${status.dot}`} aria-hidden />
            <span className="dt-worker-name">{label}</span>
            <span className="dt-worker-status">{status.label}</span>
            <span className="dt-worker-time">{when(worker.updatedAt, lang)}</span>
          </button>
        </li>
      })}
    </ul> : <p className="dt-worker-empty">{t('worker.empty')}</p>}
  </section>
}
