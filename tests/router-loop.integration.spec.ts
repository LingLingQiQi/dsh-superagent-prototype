/** Actual published Harness loop checks; select its dependency closure with DSH_TEST_RUNTIME_ROOT. */
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { StreamChunk, GenerateOptions } from '@deepseek-ai/dsh-llm'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { desktopKind, desktopTrigger } from '../src/sources/desktop.ts'

const runtimeRoot = process.env.DSH_TEST_RUNTIME_ROOT
const runtimeTest = runtimeRoot ? it : it.skip
let h: Host | undefined
let dispose: (() => Promise<void>) | undefined
afterEach(async () => { await dispose?.(); await h?.stop(); dispose = undefined; h = undefined })

function calls(name: string, args: object): StreamChunk[] {
  return [{ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name, arguments: JSON.stringify(args) } },
    { type: 'finish', reason: { kind: 'tool-calls' } }]
}
const answer = (text: string): StreamChunk[] => [{ type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'finish', reason: { kind: 'stop' } }]

async function setup(script: StreamChunk[][], desktop = false) {
  const require = createRequire(resolve(runtimeRoot!, 'package.json'))
  // The test intentionally loads the installed host's complete plugin closure, not the prototype's older peers.
  const load = async (name: string) => import(/* @vite-ignore */ pathToFileURL(require.resolve(name)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const llm = await load('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  dispose = () => ctx.fiber.dispose()
  for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-agent', 'dsh-agent-loop']) {
    const plugin = await load('@deepseek-ai/' + name)
    await ctx.plugin(plugin.default ?? plugin, name === 'dsh-agent-loop' ? { agents: [] } : {})
  }
  const requests: GenerateOptions[] = []
  class ScriptAdapter extends llm.LlmAdapter {
    async resolveModel(provider: string, model: string) { return { provider, id: model, name: model } }
    async *stream(options: GenerateOptions) {
      requests.push(options)
      const response = script.shift()
      if (!response) throw new Error('Unexpected extra router model request')
      yield* response
    }
  }
  ctx.llm.registerAdapter(['script'], new ScriptAdapter())
  h = await startRuntime()
  if (desktop) {
    h.runtime.sources.register(desktopKind)
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, desktop: { enabled: true, config: {} } },
      policy: { ...settings.policy, sources: { ...settings.policy.sources, desktop: { allowed: [{ id: 'person' }] } } } })
  }
  const trigger = desktop ? desktopTrigger({ text: 'hi', actor: 'person', thread: h.directory }) : feishu('91', '@bot Create a PDF')
  h.runtime.receive(trigger); await h.runtime.idle()
  const agent = await ctx.agentLoop.create(h.runtime.masterId, { provider: 'script', model: 'script' })
  // Route execution is the production Sessions registrar and real Engine, with the real loop's current event history.
  vi.spyOn(h.agents.get(h.runtime.masterId)!.session, 'snapshotEvents').mockImplementation(() => agent.session.snapshotEvents() as SessionEvent[])
  for (const tool of h.tools.get(h.runtime.masterId)!.values()) ctx.tools.register(tool)
  const send = async (value: object, human = false) => {
    agent.followup(llm.createUserMessage({ content: [{ type: 'text', text: JSON.stringify(value) }],
      source: human ? { kind: 'user' } : { kind: 'dsh-superagent', form: 'notice', summary: 'Test input' } }))
    await agent.whenIdle()
  }
  return { agent, requests, trigger, send, llm }
}

runtimeTest('successful routing uses one model request, records its tool result, and leaves worker dispatch alive', async () => {
  const script: StreamChunk[][] = []
  const { agent, trigger, requests, send } = await setup(script)
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'PDF', worktree_name: 'pdf', acknowledgement: 'Creating PDF.' }] }))
  await send({ kind: 'candidate', trigger_id: trigger.id })
  expect(requests).toHaveLength(1)
  expect(h!.runtime.store.tickets.list()).toHaveLength(1)
  const events = agent.session.snapshotEvents() as SessionEvent[]
  expect(events.some(event => event.type === 'tool/result')).toBe(true)
  expect(events.findLast(event => event.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
  expect(events.filter(event => event.type === 'assistant/message')).toHaveLength(1)
})

runtimeTest('direct greeting answer retains the second model step and produces visible text', async () => {
  const script: StreamChunk[][] = []
  const { agent, trigger, requests, send } = await setup(script)
  script.push(calls('orchestrator_answer', { trigger_id: trigger.id, text: 'Hello!' }), answer('Hello!'))
  await send({ kind: 'candidate', trigger_id: trigger.id })
  expect(requests).toHaveLength(2)
  expect(h!.runtime.store.tickets.list()).toHaveLength(0)
  const events = agent.session.snapshotEvents() as SessionEvent[]
  expect(events.findLast(event => event.type === 'assistant/message')).toMatchObject({ data: { message: { content: [{ type: 'text', text: 'Hello!' }] } } })
})

runtimeTest('a steering report arriving during a concluding route is not swallowed', async () => {
  const script: StreamChunk[][] = []
  const { agent, trigger, requests, send, llm } = await setup(script)
  const decide = h!.runtime.engine.decide.bind(h!.runtime.engine)
  vi.spyOn(h!.runtime.engine, 'decide').mockImplementation((...args) => {
    const result = decide(...args)
    agent.steer(llm.createUserMessage({ content: [{ type: 'text', text: JSON.stringify({ kind: 'worker_report', state: 'ready', summary: 'PDF ready' }) }],
      source: { kind: 'dsh-superagent', form: 'notice', summary: 'PDF ready' } }))
    return result
  })
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'PDF', worktree_name: 'pdf', acknowledgement: 'Creating PDF.' }] }), answer('PDF ready'))
  await send({ kind: 'candidate', trigger_id: trigger.id })
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[1]!.messages)).toContain('worker_report')
  expect((agent.session.snapshotEvents() as SessionEvent[]).findLast(event => event.type === 'turn/end')).toMatchObject({ data: { reason: { kind: 'completed' } } })
})

runtimeTest('a refused route keeps a follow-up request rather than treating business failure as success', async () => {
  const script: StreamChunk[][] = []
  const { agent, trigger, requests, send } = await setup(script)
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: trigger.id, title: 'PDF' }] }), answer('Please provide the missing details.'))
  await send({ kind: 'candidate', trigger_id: trigger.id })
  expect(requests).toHaveLength(2)
  expect(h!.runtime.store.tickets.list()).toHaveLength(0)
  expect((agent.session.snapshotEvents() as SessionEvent[]).findLast(event => event.type === 'assistant/message')).toMatchObject({ data: { message: { content: [{ type: 'text', text: 'Please provide the missing details.' }] } } })
})

runtimeTest('an ignore decision still permits a normal greeting reply', async () => {
  const script: StreamChunk[][] = []
  const { trigger, requests, send } = await setup(script)
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'ignore', trigger_id: trigger.id, reason: 'Greeting; no work requested' }] }), answer('Hello!'))
  await send({ kind: 'candidate', trigger_id: trigger.id })
  expect(requests).toHaveLength(2)
})

runtimeTest('one desktop conversation answers chat, delivers a task, and resumes only an explicit follow-up', async () => {
  const script: StreamChunk[][] = []
  const { agent, trigger: greeting, requests, send } = await setup(script, true)
  const candidate = (id: string) => send({ kind: 'candidate', trigger_id: id })
  const receive = async (text: string) => {
    const trigger = desktopTrigger({ text, actor: 'person', thread: h!.directory })
    h!.runtime.receive(trigger); await h!.runtime.idle()
    expect(trigger.threads).toEqual(greeting.threads)
    return trigger
  }
  script.push(calls('orchestrator_answer', { trigger_id: greeting.id, text: '你好！' }), answer('你好！'))
  await candidate(greeting.id)
  const pdf = await receive('创建一个简单的 PDF 文档，内容是“你好”')
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: pdf.id, title: '你好 PDF',
    worktree_name: 'hello-pdf', acknowledgement: '创建内容为“你好”的 PDF。' }] }))
  const beforeRoute = requests.length
  await candidate(pdf.id)
  expect(requests.length - beforeRoute).toBe(1)
  await h!.runtime.idle()
  const ticket = h!.runtime.store.tickets.list()[0]!
  const worker = `worker-${ticket.id}`
  // The worker and model are scripted; this checks report delivery/control, not actual PDF generation.
  await h!.runTool(worker, 'orchestrator_report', { state: 'ready', summary: 'PDF 已生成。' })
  await h!.runtime.idle()
  const report = h!.relays(h!.runtime.masterId).findLast(value => value.kind === 'worker_report')!
  expect(report).toBeDefined()
  script.push(calls('orchestrator_reply', { purpose: 'result', ticket_id: ticket.id, text: 'PDF 已生成。' }), answer('PDF 已生成。'))
  await send(report)
  for (const [text, response] of [['remotion 是什么意思？', 'Remotion 是用 React 创建视频的框架。'], ['Motion 呢？', 'Motion 通常表示运动或动画。'], ['hi', '你好！']] as const) {
    const question = await receive(text)
    expect(h!.runtime.store.triggers.disposition(question.id)?.fanout).toEqual([])
    script.push(calls('orchestrator_answer', { trigger_id: question.id, text: response }), answer(response))
    await candidate(question.id)
    expect(h!.runtime.store.tickets.get(ticket.id)?.assignments).toHaveLength(1)
    expect(h!.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
  }
  const followup = await receive('把刚才 PDF 的字号调大')
  script.push(calls('orchestrator_route', { decisions: [{ kind: 'attach', trigger_id: followup.id, ticket_id: ticket.id }] }))
  const beforeAttach = requests.length
  await candidate(followup.id)
  expect(requests.length - beforeAttach).toBe(1)
  await h!.runtime.idle()
  expect(h!.runtime.store.tickets.list()).toHaveLength(1)
  expect(h!.runtime.store.tickets.get(ticket.id)?.assignments).toHaveLength(2)
  const finalTexts = (agent.session.snapshotEvents() as SessionEvent[]).flatMap(event => event.type === 'assistant/message'
    ? event.data.message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])
  expect(finalTexts).toEqual(['你好！', 'PDF 已生成。', 'Remotion 是用 React 创建视频的框架。', 'Motion 通常表示运动或动画。', '你好！'])
})
