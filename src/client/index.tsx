/** Browser plugin entry point registering the sidebar region, main panel, and Plugin Manager config view. */
import { Component, useCallback, useEffect, useRef, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions, SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { caller, type Call } from './api.ts'
import { App } from './app.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { en, zh } from './locales.ts'
import { messages } from './provider.tsx'
import { WorkerBrowser } from './worker-browser.tsx'
import type { T } from './text.ts'

type ClientContext = Context & { sessions: ISessions }
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
const ENTRY = 'dsh-superagent'
const ORCHESTRATOR_PREFIX = 'orchestrator-'
const WORKER_PREFIX = 'worker-'
type SessionSelector = SnapshotSelectorHook<SessionListState>
type SessionSelect = <Selected>(selector: (snapshot: SessionListState) => Selected) => Selected
/** Active-panel snapshot read by the global `usePanelInfo` hook; `activePanelId` is `null` when the native
 *  conversation view is showing (no panel selected). */
type PanelInfoState = { activePanelId: string | null }
type PanelInfoSelect = <Selected>(selector: (info: PanelInfoState) => Selected) => Selected

function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

function MessageIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" /><path d="M8 10h8M8 13h5" />
  </svg>
}

/** Mounted panel wrapper; cancels any pending Session navigation when a new one starts or the panel unmounts. */
function Mounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  const openSession = useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request.signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }, [ctx, t])
  const form = usePageForm(ctx.get('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} openSession={openSession} deploymentForm={form} />
}

/** Build a Session opener for slots rendered outside the main panel's PanelProvider (the sidebar). Mirrors Mounted's
 *  opener — aborts an in-flight navigation when a new one starts, and surfaces catalog errors as localized messages —
 *  but the sidebar is persistent, so it needs no unmount abort cleanup. Mounted keeps its own ref-based opener for
 *  per-mount cleanup. */
function createSessionOpener(sessions: ClientContext['sessions'], open: (id: SessionId) => void, t: T) {
  let controller: AbortController | undefined
  return async (id: string) => {
    controller?.abort()
    const request = new AbortController(); controller = request
    try {
      await openKnownSession(sessions, id as SessionId, open, request.signal)
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }
}

/** Catches any render crash in the sidebar body and renders nothing instead. The slots framework retires a crashing
 *  entry (`reportEntryError` with `abdicate`) so the next-priority occupant — the native Workspace browser — would take
 *  over the `sidebar.workspaces` cell. An ErrorBoundary placed *inside* this entry catches first, so the slot's own
 *  boundary never sees the error and the occupant keeps its cell: a bug in the body can never surrender the region to
 *  the native "工作区". */
class SidebarErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch() { /* swallow: the inner boundary is the whole point */ }
  render() { return this.state.failed ? null : this.props.children }
}

type SidebarProps = {
  /** Shell fold state: `true` renders the full region, `false` the rail column. */
  wide: boolean
  /** Ensure the sidebar is visible; safe to call while already expanded. */
  expandSidebar: () => void
  /** Reactive Session catalog selector (global `useSessions` standard prop). */
  useSessions: SessionSelector
  /** Active-panel selector (global `usePanelInfo` standard prop). */
  usePanelInfo?: SnapshotSelectorHook<PanelInfoState>
  /** Open a Session in the workspace, supplied by the slot's `inject` factory. */
  openSession: (sessionId: string) => Promise<void>
  /** API caller for `GET tickets`, supplied by the slot's `inject` factory. */
  call: Call
  /** Switch the main area to the Superagent management panel, supplied by the slot's `inject` factory. */
  openAdmin: () => void
  /** Switch the main area to the native conversation view (`selectPanel(null)`), supplied by the slot's `inject` factory. */
  selectConversation: () => void
  /** Translator, supplied by the slot's `locale` injection. */
  t: T
}

/** The Superagent sidebar region — 对话 → 执行器 → Superagent, grouped in `sidebar.workspaces` with a large top gap
 *  separating them from the panel list (工作台/插件/更多) above. 对话 opens the orchestrator master Session in the native
 *  conversation view; the executor list shows dispatched workers; Superagent opens the management panel. */
function SuperagentSidebar(props: SidebarProps) {
  return <SidebarErrorBoundary><SuperagentSidebarBody {...props} /></SidebarErrorBoundary>
}

function SuperagentSidebarBody({ wide, expandSidebar, useSessions, usePanelInfo, openSession, call, openAdmin, selectConversation, t }: SidebarProps) {
  const select = useSessions as SessionSelect
  const ids = select(s => s.ids)
  const workerCount = ids.filter(id => id.startsWith(WORKER_PREFIX)).length
  const masterId = ids.find(id => id.startsWith(ORCHESTRATOR_PREFIX))
  const activePanelId = usePanelInfo ? (usePanelInfo as PanelInfoSelect)(info => info.activePanelId) : null
  const chatActive = activePanelId === null && masterId !== undefined
  const adminActive = activePanelId === PANEL_ID
  const onChat = () => {
    // Open the master Session, then drop to the native conversation view so MainPanel shows it (selectPanel(null) →
    // activePanelId null → conversation entry). selectConversation runs in finally so a navigation error still leaves
    // the conversation view rather than a stuck panel.
    if (masterId !== undefined) void openSession(masterId).catch(() => {}).finally(selectConversation)
    else selectConversation()
  }
  if (!wide) return <button type="button" className="dt-worker-rail" onClick={expandSidebar} aria-label={t('worker.expand')}>
    <span className="dt-worker-rail-count">{workerCount}</span>
    <span className="dt-worker-rail-label">{t('sidebar.workers')}</span>
  </button>
  return <div className="dt-superagent-sidebar">
    <button type="button" className={`dt-side-row${chatActive ? ' dt-side-row-active' : ''}`} aria-current={chatActive ? 'page' : undefined} onClick={onChat}>
      <MessageIcon size={16} active={chatActive} />
      <span className="dt-side-row-label">{t('sidebar.chat')}</span>
    </button>
    <WorkerBrowser useSessions={useSessions} usePanelInfo={usePanelInfo} openSession={openSession} call={call} t={t} />
    <button type="button" className={`dt-side-row${adminActive ? ' dt-side-row-active' : ''}`} aria-current={adminActive ? 'page' : undefined} onClick={openAdmin}>
      <HammerIcon size={16} active={adminActive} />
      <span className="dt-side-row-label">{t('panel')}</span>
    </button>
  </div>
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace', 'layout']
/** Registers the sidebar region, main panel, and Plugin Manager config view; `configForms` is optional (without it, machine settings are read-only). */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  const call = caller(() => messages(t))
  const openSession = createSessionOpener(ctx.sessions, target => ctx.uiWorkspace.openSession(target), t)
  const openAdmin = () => ctx.layout.selectPanel(PANEL_ID)
  const selectConversation = () => ctx.layout.selectPanel(null)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register(
    { name: 'sidebar.workspaces', priority: -1000, locale: NS, inject: () => ({ openSession, call, openAdmin, selectConversation }) },
    (props: SidebarProps) => <SuperagentSidebar {...props} />))
}
