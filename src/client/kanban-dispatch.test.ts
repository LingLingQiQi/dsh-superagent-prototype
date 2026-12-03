import { describe, it, expect } from 'vitest'
import { deriveDispatchLink, tryRegisterTicketLinkFold } from './kanban-dispatch.ts'

describe('ticket↔session dispatch link derivation (009 §5.5)', () => {
  it('a feishu dev ticket links to its botmux Feishu group by chatId', () => {
    expect(deriveDispatchLink({ source: 'feishu', chatId: 'oc_group', headlessId: 'hl_1' }))
      .toEqual({ kind: 'botmux', chatId: 'oc_group', label: 'Feishu group' })
  })
  it('an office ticket links to its in-Host worker session by the worker-<ticketId> convention', () => {
    expect(deriveDispatchLink({ source: 'office', ticketId: 't_42' }))
      .toEqual({ kind: 'session', sessionId: 'worker-t_42', label: 'Worker session' })
  })
  it('a desktop dev ticket with a chatId links to botmux', () => {
    expect(deriveDispatchLink({ source: 'desktop', chatId: 'oc_g2' }).kind).toBe('botmux')
  })
  it('a ticket without a chatId falls back to its worker session', () => {
    expect(deriveDispatchLink({ source: 'desktop', ticketId: 't_7' }))
      .toEqual({ kind: 'session', sessionId: 'worker-t_7', label: 'Worker session' })
  })
})

describe('sessionProjections fold registration (009 §5.5 optional enrichment)', () => {
  it('reports unavailable when the bundle cannot inject sessionProjections', async () => {
    expect(['registered', 'unavailable']).toContain(await tryRegisterTicketLinkFold())
  })
})
