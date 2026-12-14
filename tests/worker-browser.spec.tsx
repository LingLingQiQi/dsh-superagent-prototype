// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkerBrowser } from '../src/client/worker-browser.tsx'
import { zh } from '../src/client/locales.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { vi.unstubAllGlobals() })

const t = ((key: string) => (zh as Record<string, string>)[key] ?? key) as never

async function render(node: ReactNode) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(node) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, dispose: () => { act(() => { root.unmount() }); container.remove() } }
}
const all = (c: HTMLElement, sel: string) => [...c.querySelectorAll(sel)] as HTMLElement[]

it('lists only worker Sessions, running first, showing the Ticket title for open ones and the Session title for ended ones, and opens one on click', async () => {
  const sessions = {
    'worker-t1': { id: 'worker-t1', running: true, updatedAt: '2026-12-08T10:00:00Z', retainedBy: { mainView: 1 }, title: '修复登录' },
    'worker-t2': { id: 'worker-t2', running: false, updatedAt: '2026-12-08T11:00:00Z', retainedBy: { mainView: 0 }, title: '写文档' },
    'orchestrator-m1': { id: 'orchestrator-m1', running: true, updatedAt: '2026-12-08T09:00:00Z', retainedBy: { mainView: 0 } },
    'other-x': { id: 'other-x', running: false, updatedAt: '2026-12-08T12:00:00Z', retainedBy: { mainView: 0 } },
  }
  const useSessions = (sel: (s: { ids: string[]; byId: Record<string, { id?: string; running?: boolean; updatedAt?: string; retainedBy?: { mainView?: number }; title?: string; displayTitle?: string }>; phase: string }) => unknown) =>
    sel({ ids: Object.keys(sessions), byId: sessions, phase: 'ready' })
  const usePanelInfo = (sel: (info: { activePanelId: string | null }) => unknown) => sel({ activePanelId: null })
  // GET tickets defaults to state=open: only worker-t1's open Ticket comes back. worker-t2's Ticket has ended and
  // is absent, so worker-t2 must fall back to its persisted Session title (still '写文档') instead of its hash id.
  const call = vi.fn(async () => ({ items: [
    { id: 't1', title: '修复登录', state: 'open', sessionId: 'worker-t1' },
  ], next_offset: null }))
  const openSession = vi.fn(async () => {})
  const view = await render(<WorkerBrowser useSessions={useSessions as never} usePanelInfo={usePanelInfo as never} call={call as never} openSession={openSession} t={t} />)

  // Only worker-* sessions; running (t1) before non-running (t2); orchestrator/other excluded. t1 shows its live
  // Ticket title; t2 shows its Session title — its ended Ticket is gone from the response, so without the Session
  // title fallback it would render the unreadable hash suffix 't2'.
  expect(all(view.container, '.dt-worker-name').map(el => el.textContent)).toEqual(['修复登录', '写文档'])
  // t1 running → on; t2 not running and its Ticket is gone (ended) → done.
  expect(all(view.container, '.dt-worker-status').map(el => el.textContent)).toEqual([zh['worker.running'], zh['worker.done']])
  // The worker retained as the main view (worker-t1) is marked selected, matching the native session row.
  expect(all(view.container, '.dt-worker-open')[0]!.className).toContain('dt-worker-selected')
  expect(all(view.container, '.dt-worker-open')[1]!.className).not.toContain('dt-worker-selected')

  await act(async () => { all(view.container, '.dt-worker-open')[0]!.click() })
  expect(openSession).toHaveBeenCalledExactlyOnceWith('worker-t1')
  view.dispose()
})

it('shows the empty hint when no worker Sessions exist', async () => {
  const useSessions = (sel: (s: { ids: string[]; byId: Record<string, unknown>; phase: string }) => unknown) =>
    sel({ ids: ['orchestrator-m1'], byId: { 'orchestrator-m1': {} }, phase: 'ready' })
  const usePanelInfo = (sel: (info: { activePanelId: string | null }) => unknown) => sel({ activePanelId: null })
  const call = vi.fn(async () => ({ items: [], next_offset: null }))
  const view = await render(<WorkerBrowser useSessions={useSessions as never} usePanelInfo={usePanelInfo as never} call={call as never} openSession={vi.fn()} t={t} />)
  expect(view.container.querySelector('.dt-worker-empty')?.textContent).toBe(zh['worker.empty'])
  view.dispose()
})
