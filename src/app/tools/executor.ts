/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
  /** Suppress redundant model receipts while the same transaction queues the authoritative report relay. */
  quietly<T>(run: () => T): T
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('读取 resource 参数列出的、属于本工单的资源的一页。跟随 next_offset，以及页面指明的 next_resource。',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: '按回复一节所述，在实质工作前确认一个原始的人工请求；它作为对该消息的回复发布。',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`至多 ${IM_WORDS} 词；支持 Markdown。`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: '按工作一节所述，停止跟随一个与本工单无关的已 attach 线程；工单自身的线程不能取消。',
      schema: z.object({
        thread: z.string().min(1).describe('线程 key，其某条消息的 trigger/<id> 显示为 thread，如 feishu:<chat>:<root> 或 github:<number>。'),
        reason: z.string().trim().min(1).max(300).describe('一句话说明该线程为何与本工单无关。'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: '仅出于上下文，跟随一个相关线程，如某个 Issue 或另一个 PR。',
      schema: z.object({
        thread: z.string().describe('线程 key，如 github:<number>。'),
        reason: z.string().trim().min(1).max(300).describe('一句话说明其关联。'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: '把请求超出本工单的工作或属于另一工单的消息交回，以供重新评估；每条消息一次。当另一工单仍在决定它时 queued 为 false；对于从未属于本工单决定的消息（如 bot 的），则不带它评估。',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('一句话说明它超出本工单的请求。'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: '按工作和交接一节所述，报告 progress、ready、blocked、failed 或 dropped。',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        followup_noop: z.boolean().optional().describe('仅当已完成工单恢复后，本次全部已读消息均已 handback、未确认或执行新工作时，配合 dropped 保留先前交付；不用于真正失败、取消或仍有待办。'),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('给一个人的具体问题，也可用于 state=progress；省略以保留待处理的，用 null 清除它。'),
        question_for_trigger_id: z.string().optional().describe('配合 human_action：提出该问题的人工消息，问题在该人写消息的地方提出。'),
        pr_number: z.number().int().positive().nullish().describe(`该工单的 PR：其来源 PR，或由 ${host.github.deployment.github.login} 从以本工单命名的分支创建的 PR (DSH_SUPERAGENT_NAME)。`),
        reply_to_trigger_id: z.string().optional().describe('本报告所回答的显式人工问题；绝不用于普通 progress。'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if (args.followup_noop && args.pr_number !== undefined) throw new Error('A no-op follow-up cannot change the pull request')
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}),
            ...(args.followup_noop ? { followupNoop: true } : {}) }
          const updated = args.state === 'ready' || args.state === 'dropped'
            ? host.quietly(() => host.engine.report(ticketId, report)) : host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
