/** Kanban board view: each open Ticket with its ticket↔session dispatch link (009 §5.5). */
import { useState } from 'react'
import { usePoll, type TicketRow } from './api.ts'
import { Icon } from './controls.tsx'
import { deriveDispatchLink } from './kanban-dispatch.ts'
import { ticketMark } from './marks.ts'
import { usePanel } from './provider.tsx'
import { Hint, LoadMore, LoadState, SessionButton, StageMark, StatusHead } from './widgets.tsx'

const PAGE = 20

/** The dispatch link of a Ticket: a botmux Feishu group (dev) or an in-Host worker Session (office / fallback). */
function DispatchLink({ ticket }: { ticket: TicketRow }) {
  const { t } = usePanel()
  const link = deriveDispatchLink({ source: ticket.source, ticketId: ticket.id, chatId: ticket.chatId, headlessId: ticket.headlessId })
  if (link.kind === 'session') return <SessionButton variant="outline" sessionId={link.sessionId} label={t('kanbanOpenSession')} />
  return <span className="dt-lv"><span className="dt-lv-label">{t('kanbanDispatch')}</span>
    <span className="dt-lv-value"><Icon name="message" size={14} />{link.label} <code className="dt-code">{link.chatId}</code></span></span>
}

function KanbanCard({ ticket }: { ticket: TicketRow }) {
  const { t, navigate } = usePanel()
  const status = ticketMark(t, ticket)
  return <li className="dt-row dt-link dt-ticket">
    <div className="dt-ticket-stage"><StageMark state={status.dot} icon={status.icon} label={status.label} /></div>
    <div className="dt-ticket-body">
      <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'execution',
        id: ticket.id })}>{ticket.title}</button></div>
      <div className="dt-row-meta dt-ticket-meta">
        <span className="dt-lv"><span className="dt-lv-label">{t('ticketId')}</span> <span className="dt-lv-value dt-mono">{ticket.id}</span></span>
        <DispatchLink ticket={ticket} />
      </div>
    </div>
  </li>
}

/** Kanban board: polls open Tickets and renders each with its dispatch link (botmux Feishu group or worker Session). */
export function KanbanPage() {
  const { t, call } = usePanel()
  const [limit, setLimit] = useState(PAGE)
  const { data, error } = usePoll(() => call('GET tickets', { query: { state: 'open', limit } }), [limit])
  return <>
    <StatusHead hint={t('kanbanIntro')} />
    <LoadState error={error} loading={!data} />
    {data && (data.items.length
      ? <ul className="dt-list">{data.items.map(ticket => <KanbanCard key={ticket.id} ticket={ticket} />)}</ul>
      : <Hint>{t('kanbanEmpty')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + PAGE)} />}
  </>
}
