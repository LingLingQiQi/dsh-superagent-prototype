/** Desktop source kind: ingests from / renders to the dsh Web UI superagent panel (009 §5.3). */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import type { ChannelLink, ChannelLinks, SourceKind } from './kind.ts'
import type { SourceContext } from './host.ts'

const DesktopConfigSchema = z.object({ cwd: z.string().optional() }).strict()
export type DesktopConfig = z.infer<typeof DesktopConfigSchema>

/**
 * Policy part for the desktop Source. The desktop panel is used by the people at this computer, so a message from it is an
 * explicit request whoever sent it; the admission table's `unlistedAddressed` cell is what admits an unlisted sender's
 * addressed message, and it is set to `explicit` for this Source when settings are saved (see `desktopPolicy`).
 */
const DesktopPolicySchema = z.object({
  allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()).default([]),
}).strict()

/** Module-level panel message buffer keyed by `channel.thread`: the write target for outbox channel delivery (spec §5.3). */
const panelMessages = new Map<string, string[]>()

/** Returns the panel messages buffered for `thread` (empty when none); the panel polls this to render replies. */
export function panelMessagesFor(thread: string): string[] {
  return panelMessages.get(thread) ?? []
}

/** Pushes `message.text` to the panel buffer for its thread; always `'sent'` since the panel is always reachable. */
async function desktopSend(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const list = panelMessages.get(message.channel.thread) ?? []
  list.push(message.text)
  panelMessages.set(message.channel.thread, list)
  return 'sent'
}

/** Returns a minimal panel link; desktop has no external deep link. */
function desktopLink(_address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  return { url: '', label: { zh: '面板', en: 'Panel' } }
}

export const desktopKind: SourceKind<DesktopConfig> = {
  kind: 'desktop',
  incomingRouting: 'router-first',
  title: { zh: '桌面面板', en: 'Desktop panel' },
  description: { zh: '从 dsh Web UI superagent 面板接收消息并把回复渲染回面板。', en: 'Ingest from / render to the dsh Web UI superagent panel.' },
  schema: DesktopConfigSchema,
  fields: [{ key: 'cwd', type: 'text', label: { zh: '工作目录', en: 'Working directory' } }],
  health: ['desktop'],
  channel: { send: desktopSend, link: desktopLink },
  policy: {
    schema: DesktopPolicySchema,
    fields: [],
    explicit: {
      zh: '桌面面板由使用这台电脑的人操作，从面板发来的消息总是明确的请求，不需要配置名单。',
      en: 'The desktop panel is used by the people at this computer, so a message sent from it is always an explicit request; no list is needed.',
    },
  },
}

/** Constructs a desktop-source Trigger from a panel POST. Each submission is a distinct event, so the id carries a per-submission
 * nonce: a content-derived id would collide across repeated messages (the Engine dedups triggers by id at intake), silently
 * dropping any message whose text the user has sent before on the same thread. */
export function desktopTrigger(input: { text: string; actor: string; thread: string; cwd?: string }): Trigger {
  const { text, actor, thread, cwd } = input
  const threadId = `desktop:${thread}`
  return {
    id: key('desktop', thread, actor, text, randomUUID()),
    source: 'desktop',
    threads: [{ source: 'desktop', id: threadId }],
    actor: { source: 'desktop', id: actor },
    human: true,
    addressed: 'direct',
    at: new Date().toISOString(),
    text,
    channel: { source: 'desktop', thread: threadId, address: { thread } },
    meta: { thread, ...(cwd !== undefined ? { cwd } : {}) },
  }
}

export const name = 'dsh-superagent-desktop'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  // Only register the kind; inbound is HTTP-push driven (the panel POSTs to desktop/ingest), not a watch loop.
  ctx.effect(() => ctx.orchestrator.sources.register(desktopKind), 'desktop: source kind')
}
