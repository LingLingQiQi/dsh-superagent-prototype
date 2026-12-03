/** Pure ticket↔session dispatch-link derivation for the Kanban view (009 §5.5).
 *  Dev tickets (feishu/desktop routed to botmux) link to their botmux Feishu group by `chatId`;
 *  office tickets link to their in-Host worker Session by the `worker-<ticketId>` convention. */
export type DispatchLink =
  | { kind: 'botmux'; chatId: string; label: string }
  | { kind: 'session'; sessionId: string; label: string }

export function deriveDispatchLink(t: { source: string; ticketId?: string; chatId?: string; headlessId?: string }): DispatchLink {
  if (t.source === 'office') return { kind: 'session', sessionId: `worker-${t.ticketId ?? ''}`, label: 'Worker session' }
  if (t.chatId) return { kind: 'botmux', chatId: t.chatId, label: 'Feishu group' }
  return { kind: 'session', sessionId: `worker-${t.ticketId ?? ''}`, label: 'Worker session' }
}

/** The `sessionProjections` ticketLink fold is an optional enrichment (009 §5.5). The `dsh-session-projection` service is
 *  not a dependency of this bundle, so the fold cannot be registered; the Kanban derives the mapping client-side instead. */
export async function tryRegisterTicketLinkFold(): Promise<'registered' | 'unavailable'> {
  return 'unavailable'
}
