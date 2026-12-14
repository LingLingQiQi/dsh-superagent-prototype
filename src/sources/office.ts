/** Office source kind: ingests office requests (docs/research/oncall) from the panel; reuses DshExecutor in a scratch directory (P3 §9 #3). */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type OutboundMessage, type Trigger } from '../core/index.ts'
import type { ChannelLink, ChannelLinks, SourceKind } from './kind.ts'
import type { SourceContext } from './host.ts'

const OfficeConfigSchema = z.object({}).strict()
export type OfficeConfig = z.infer<typeof OfficeConfigSchema>

/** Module-level panel message buffer keyed by `channel.thread`: the write target for outbox channel delivery. */
const officeMessages = new Map<string, string[]>()

/** Returns the office panel messages buffered for `thread` (empty when none); the panel polls this to render replies. */
export function officeMessagesFor(thread: string): string[] {
  return officeMessages.get(thread) ?? []
}

/** Pushes `message.text` to the panel buffer for its thread; always `'sent'` since the panel is always reachable. */
async function officeSend(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const list = officeMessages.get(message.channel.thread) ?? []
  list.push(message.text)
  officeMessages.set(message.channel.thread, list)
  return 'sent'
}

/** Returns a minimal panel link; office has no external deep link. */
function officeLink(_address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  return { url: '', label: { zh: '面板', en: 'Panel' } }
}

/** Policy part for the office Source: the people who may originate office tickets. */
const OfficePolicySchema = z.object({
  allowed: z.array(z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict()).default([]),
}).strict()

export const officeKind: SourceKind<OfficeConfig> = {
  kind: 'office',
  title: { zh: '办公面板', en: 'Office panel' },
  description: {
    zh: '从面板接收办公请求（文档/调研/oncall），复用 DshExecutor 在 scratch 目录执行，不走 git worktree。',
    en: 'Ingest office requests (docs/research/oncall) from the panel; reuse DshExecutor in a scratch directory with no git worktree.',
  },
  schema: OfficeConfigSchema,
  fields: [],
  health: ['office'],
  channel: { send: officeSend, link: officeLink },
  policy: {
    schema: OfficePolicySchema,
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起办公工单的人', en: 'People who may originate office tickets' },
        columns: [
          { key: 'id', type: 'text', label: { zh: '标识', en: 'ID' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true },
        ] },
    ],
    explicit: {
      zh: '名单内的人从面板发送的办公请求总是明确的请求，不需要配置。',
      en: 'Someone on the list who sends an office request from the panel always makes an explicit request; that needs no setting.',
    },
  },
}

/** Constructs an office-source Trigger from a panel POST. Each submission is a distinct event, so the id carries a per-submission
 * nonce: a content-derived id would collide across repeated requests (the Engine dedups triggers by id at intake), silently
 * dropping any request whose text someone has sent before on the same thread. */
export function officeTrigger(input: { text: string; actor: string; thread: string }): Trigger {
  const { text, actor, thread } = input
  const threadId = `office:${thread}`
  return {
    id: key('office', thread, actor, text, randomUUID()),
    source: 'office',
    threads: [{ source: 'office', id: threadId }],
    actor: { source: 'office', id: actor },
    human: true,
    addressed: 'direct',
    at: new Date().toISOString(),
    text,
    channel: { source: 'office', thread: threadId, address: { thread } },
    meta: { thread },
  }
}

export const name = 'dsh-superagent-office'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  // Only register the kind; inbound is HTTP-push driven (the panel POSTs to office/ingest), not a watch loop.
  ctx.effect(() => ctx.orchestrator.sources.register(officeKind), 'office: source kind')
}
