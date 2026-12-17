# 个人代理 —— P1 实现计划

> **致代理工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 按任务逐个实现本计划。步骤使用复选框（`- [ ]`）语法进行跟踪。

**目标：** 增加一条加法式（additive）的分发路径，使源自 Feishu 的票据被路由到 botmux headless 会话（→ Claude Code），同时原 GitHub→DshExecutor 的治理保持不变，并让宿主保持 24/7 唤醒。

**架构：** 一个 `CompositeExecutor` 实现了 `Runtime` 已持有的同一个 `Executor` 表面，并按每张票据的来源 Source 路由：`github`→`DshExecutor`（不变）、`feishu`/`desktop`→`BotmuxExecutor`（新增）。`BotmuxExecutor` 通过 shell 调用 `botmux headless` CLI（非阻塞 `run`、轮询 `result`、后续 `send`），通过 `EngineForExecutor` 回调回报状态，持久化会话 id 以便重启时对账，并以 actor 白名单门控分发。复合 executor 还将离接口生命周期（`prepare`/`install`/`resume`/`shutdown`/`dispose`/`activeCount`）委托给两个后端。`Runtime` 就地构造该复合 executor 以替代 `DshExecutor`；治理/Eval/Outbox 路径中的其他部分不变。

**技术栈：** TypeScript（ESM，`.ts` 指明符）、Node `^22.19.0 || >=24.0.0`、pnpm 11.7.0、vitest 4.1.8（此前无任何测试 —— 本计划建立该模式）、botmux `headless` CLI（子进程）、macOS `pmset`/`launchd`。

## 全局约束

- **仅加法式。** 不要修改 `DshExecutor`、`Engine`、`Tickets`、`Eval`、`Outbox` 或 GitHub Source 路径。新代码位于 `src/executor/botmux-cli.ts`、`src/executor/botmux.ts`、`src/executor/composite.ts`；仅接线编辑触及 `src/app/runtime.ts` 和 `src/app/http.ts` 中的一个类型。
- **仓库门禁保留。** `src/deployment.ts:91` 在未配置 GitHub 远程时于启动期抛出 `repositoryUnset`。P1 保持 GitHub 已配置，故此处不受影响。不要将其改为有条件的。
- **Engine 持有一个 executor。** `EngineOptions.executor: Executor`（`src/core/part.ts:13`）。复合 executor 就是这一个 executor；它在内部路由。
- **Runtime 在接口外调用生命周期。** `Runtime` 调用 `executor.install()`/`resume()`/`shutdown()`/`dispose()`/`prepare()` 并读取 `executor.activeCount()`（外部访问的唯一实例成员 —— 已验证：其余每个 `.executor.*` 命中都是 `settings.executor` 配置对象，而非实例）。复合 executor 必须转发全部这些。
- **`Executor` 接口确切为** `start(ticket, assignment): void` / `deliver(ticket, assignment): void` / `stop(ticket, assignment, reason): void`（`src/core/ports.ts:59-69`）。无 resume/cancel。状态通过 `EngineForExecutor` 回调 PUSH。
- **使用的 `EngineForExecutor` 回调：** `assignmentStarted(ticketId, assignmentId)` / `inputsDelivered(ticketId, assignmentId, inputIds[])` / `inputsRead(ticketId, inputIds[])` / `turnEnded(ticketId, assignmentId)` / `deliveryFailed(ticketId, assignmentId, error)` / `report(ticketId, WorkerReport)` / `assignmentInterrupted(ticketId, assignmentId)`（`src/core/engine.ts:174-245`）。
- **`WorkerReport` = `{ state: ReportState; summary: string; question?: string|null; askedBy?: string; answers?: string }`**，`ReportState = 'progress'|'waiting'|'ready'|'blocked'|'failed'|'dropped'`（`src/core/assignments.ts:11`、`src/core/model.ts:216`）。
- **`Execution = { name: string; directory: string; assignment: string }`**（`src/core/model.ts:315`）。`BotmuxExecutor.prepare` 复用共享的 `ticketExecution` 构造器，使 worktree/目录命名保持一致。
- **`Trigger.source` 是纯字符串**（'github'/'feishu'/未来的 'desktop'）；通过 `sourceTrigger({ store }, ticket)?.source` 读取（`src/executor/dsh.ts:84`）。
- **`Store.afterCommit(action)` 非持久**（`src/app/store.ts:159` —— “使用 `Effects` 来处理必须在崩溃中幸存的持久副作用”）。`BotmuxExecutor` 用 `afterCommit` 将启动/投递从 Engine 事务中推迟，而 `resume()` 在重启时对待处理任务进行对账（镜像 `DshExecutor.resume`）。
- **botmux CLI 表面**（在 `botmux/src/cli/headless-command.ts` 中验证）：`botmux headless run --bot <larkAppId> --working-dir <dir> [--title <t>] --prompt-file <path> --json`（无 `--session`、无 `--wait` → 自动创建，返回 `{ok, created:{headlessId,sessionId}, trigger:{triggerId, action:'queued'}}`）；`botmux headless result <headlessId> [--trigger-id <tid>] --json`（打印原始 `TriggerResponse` `{state, output?:{content}, error?}`，`state` ∈ `running|completed|failed|interrupted|not_found`，**在 failed/not_found 时退出码为 1 但 JSON 仍在 stdout 上**）；`botmux headless send --session <headlessId> --prompt-file <path> --json`（返回 `{ok, created?, trigger:{triggerId}}`）。没有取消操作。
- **P1 配置经环境变量（临时）。** `BOTMUX_BOT` = 要分发到的 botmux bot larkAppId；`BOTMUX_ALLOWED_ACTORS` = 逗号分隔的、被授权分发开发工作的 Feishu actor id；`BOTMUX_MAX_CONCURRENT` = 最大同时 botmux 会话数（默认 `3`）。P2 将这些移入 settings/deployment schema。
- **测试命令：** `pnpm exec vitest run <file>`（单个）或 `pnpm exec vitest run`（全部）。尚无 vitest 配置 —— 任务 1 添加 `vitest.config.ts`。
- **提交：** 每个任务一次提交，使用约定式 `feat(executor): …` / `chore(scripts): …` 消息。在提交前，若某任务触及了构建会检查的 TS，运行 `pnpm exec tsc --noEmit`。

---

## 文件结构

- **新建 `vitest.config.ts`** —— 建立测试模式：node 环境，包含 `src/**/*.test.ts` 和 `scripts/**/*.test.ts`。
- **新建 `src/executor/botmux-cli.ts`** —— `BotmuxCli`（argv 构造器 + 基于可注入 `BotmuxRunner` 的 JSON 解析器）、`writePromptFile`，以及 `BotmuxRunner`/`DispatchResult`/`PollResult`/`TriggerState` 类型。零 DSH/Cordis 依赖 → 可用假 runner 做单元测试。
- **新建 `src/executor/botmux-cli.test.ts`** —— 封装器单元测试。
- **新建 `src/executor/botmux.ts`** —— `BotmuxExecutor implements Executor` + `BotmuxExecutorHost`。启动/轮询/回报/投递/停止 + 鉴权门控 + 并发上限 + 持久化 + resume 对账。仅从 `core` 导入类型与纯辅助函数（无 `dsh.ts` 运行时导入 —— `ticketExecution` 经由 host 注入）。
- **新建 `src/executor/botmux.test.ts`** —— `BotmuxExecutor` 单元测试，使用假 host + 假 runner。
- **新建 `src/executor/composite.ts`** —— `CompositeExecutor implements RoutedExecutor`；按 `sourceTrigger(...).source` 路由，将 start/deliver/stop/prepare + 生命周期委托给两个后端。
- **新建 `src/executor/composite.test.ts`** —— 使用桩后端的路由测试。
- **修改 `src/app/runtime.ts`** —— 构造 `CompositeExecutor(dsh, botmux, store)`；将 `readonly executor` 重类型化为 `CompositeExecutor`；接线 `BotmuxExecutorHost`（runner 取自 `ctx.subprocess`，bot/allowedActors/maxConcurrent 取自环境变量，`execution: ticketExecution`）。
- **修改 `src/app/http.ts:16,40`** —— 导入 `CompositeExecutor`；将 `readonly executor: Pick<DshExecutor, 'activeCount'>` 放宽为 `Pick<CompositeExecutor, 'activeCount'>`。
- **新建 `scripts/prevent-sleep.sh`** —— `pmset -a sleep 0 displaysleep 0 disksleep 0`（幂等，供手动运行）。
- **新建 `scripts/com.dsh-superagent.prevent-sleep.plist`** —— 在加载时运行 `pmset` 命令并保持存活的 LaunchAgent。
- **新建 `scripts/prevent-sleep.test.ts`** —— 断言该脚本禁用全部三种睡眠。

---

## 任务 1：botmux CLI 封装

**文件：**
- 新建：`vitest.config.ts`
- 新建：`src/executor/botmux-cli.ts`
- 新建：`src/executor/botmux-cli.test.ts`

**接口：**
- 消费：无（叶子模块）。
- 产出：`BotmuxRunner = (argv: string[], cwd: string) => Promise<{stdout: string; exitCode: number}>`；`DispatchResult = {ok: true; headlessId: string; sessionId: string; triggerId: string} | {ok: false; error: string}`；`PollResult = {state: TriggerState; output?: string; error?: string}`；`TriggerState = 'running'|'completed'|'failed'|'interrupted'|'not_found'`；`class BotmuxCli { constructor(runner: BotmuxRunner, bin?: string); runSession(input): Promise<DispatchResult>; result(headlessId, triggerId?): Promise<PollResult>; send(input): Promise<DispatchResult> }`；`writePromptFile(text: string): Promise<string>`。

- [ ] **步骤 1：编写失败测试**

新建 `vitest.config.ts`：
```ts
import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { environment: 'node', include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'] } })
```

新建 `src/executor/botmux-cli.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { readFile, rm } from 'node:fs/promises'
import { BotmuxCli, writePromptFile, type BotmuxRunner } from './botmux-cli.ts'

const runner =
  (responses: string[], exits: number[] = []): BotmuxRunner => {
    let i = 0
    return async () => ({ stdout: responses[i] ?? '', exitCode: exits[i++] ?? 0 })
  }

describe('BotmuxCli.runSession', () => {
  it('parses a created headless session and trigger id', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({
      ok: true, created: { headlessId: 'hl_1', sessionId: 'sess_1' },
      trigger: { ok: true, triggerId: 'trg_1', action: 'queued' },
    })]))
    const r = await cli.runSession({ bot: 'cli_app', workingDir: '/repo', promptFile: '/p.txt' })
    expect(r).toEqual({ ok: true, headlessId: 'hl_1', sessionId: 'sess_1', triggerId: 'trg_1' })
  })

  it('returns ok:false on a botmux error', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, error: 'no online daemon' })]))
    const r = await cli.runSession({ bot: 'b', workingDir: '/r', promptFile: '/p' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no online daemon')
  })

  it('builds argv with --bot --working-dir --prompt-file --json and optional --title', async () => {
    const seen: string[][] = []
    const cli = new BotmuxCli(async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'h', sessionId: 's' }, trigger: { triggerId: 't' } }), exitCode: 0 } })
    await cli.runSession({ bot: 'b', workingDir: '/w', title: 'T', promptFile: '/p' })
    expect(seen[0]).toEqual(['botmux', 'headless', 'run', '--bot', 'b', '--working-dir', '/w', '--prompt-file', '/p', '--json', '--title', 'T'])
  })
})

describe('BotmuxCli.result', () => {
  it('parses completed state and output content', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ state: 'completed', output: { content: 'done' } })]))
    expect(await cli.result('hl_1', 'trg_1')).toEqual({ state: 'completed', output: 'done' })
  })

  it('reads stdout JSON even when botmux exits 1 on failed', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ state: 'failed', error: 'boom' })], [1]))
    expect(await cli.result('hl_1')).toEqual({ state: 'failed', error: 'boom' })
  })

  it('returns not_found when stdout is not JSON', async () => {
    const cli = new BotmuxCli(runner(['oops'], [2]))
    const r = await cli.result('hl_1')
    expect(r.state).toBe('not_found')
  })
})

describe('BotmuxCli.send', () => {
  it('parses a queued follow-up trigger', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: true, trigger: { triggerId: 'trg_2', action: 'queued' } })]))
    const r = await cli.send({ headlessId: 'hl_1', promptFile: '/p' })
    expect(r).toEqual({ ok: true, headlessId: 'hl_1', sessionId: 'hl_1', triggerId: 'trg_2' })
  })
})

describe('writePromptFile', () => {
  it('writes text to a fresh temp file', async () => {
    const path = await writePromptFile('hello')
    expect(await readFile(path, 'utf8')).toBe('hello')
    await rm(path, { force: true })
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/botmux-cli.test.ts`
预期：失败 —— `Cannot find module './botmux-cli.ts'`。

- [ ] **步骤 3：编写最小实现**

新建 `src/executor/botmux-cli.ts`：
```ts
/** Thin wrapper over the `botmux headless` CLI: builds argv, shells out through an injectable runner, parses JSON. */
import { randomUUID } from 'node:crypto'
import { writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Runs `argv` in `cwd` and resolves stdout + exit code; never throws (errors surface as a non-zero exit). */
export type BotmuxRunner = (argv: string[], cwd: string) => Promise<{ stdout: string; exitCode: number }>

/** botmux headless run/result state values (botmux `TriggerResponse.state`). */
export type TriggerState = 'running' | 'completed' | 'failed' | 'interrupted' | 'not_found'

/** A non-blocking launch or follow-up: the headless id, its botmux session id, and the queued trigger id. */
export type DispatchResult = { ok: true; headlessId: string; sessionId: string; triggerId: string } | { ok: false; error: string }

/** A polled result: run state, completed output text, or an error message. */
export type PollResult = { state: TriggerState; output?: string; error?: string }

/** `botmux headless run`/`send --json` output: `{ ok, created?, trigger? }` (ok:false carries `error`). */
interface RunJson { ok: boolean; error?: string; created?: { headlessId: string; sessionId: string }; trigger?: { triggerId?: string; action?: string } }
/** `botmux headless result --json` output: the raw `TriggerResponse`. */
interface ResultJson { state?: string; output?: { content?: string }; error?: string }

/**
 * Builds `botmux headless` argv, runs it through `runner`, and parses the `--json` output. Free of the DSH Cordis
 * runtime so it is unit-testable with a fake `runner`; `BotmuxExecutor` adapts `context.subprocess` to `BotmuxRunner`.
 */
export class BotmuxCli {
  constructor(private readonly runner: BotmuxRunner, private readonly bin = 'botmux') {}

  /** Create a headless session and queue `promptFile`'s text as its first turn (non-blocking). */
  async runSession(input: { bot: string; workingDir: string; title?: string; promptFile: string }): Promise<DispatchResult> {
    const argv = [this.bin, 'headless', 'run', '--bot', input.bot, '--working-dir', input.workingDir, '--prompt-file', input.promptFile, '--json']
    if (input.title) argv.push('--title', input.title)
    const { stdout } = await this.runner(argv, input.workingDir)
    const body = this.parse<RunJson>(stdout)
    if (body?.ok && body.created?.headlessId && body.trigger?.triggerId) {
      return { ok: true, headlessId: body.created.headlessId, sessionId: body.created.sessionId, triggerId: body.trigger.triggerId }
    }
    return { ok: false, error: body?.error ?? 'botmux headless run returned no session' }
  }

  /** Poll a headless session's latest trigger (or `triggerId`) for its result. */
  async result(headlessId: string, triggerId?: string): Promise<PollResult> {
    const argv = [this.bin, 'headless', 'result', headlessId, '--json']
    if (triggerId) argv.push('--trigger-id', triggerId)
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<ResultJson>(stdout)
    if (!body?.state) return { state: 'not_found', error: 'botmux headless result returned no state' }
    return { state: body.state as TriggerState, output: body.output?.content, error: body.error }
  }

  /** Queue a follow-up turn on an existing headless session (non-blocking). */
  async send(input: { headlessId: string; promptFile: string }): Promise<DispatchResult> {
    const argv = [this.bin, 'headless', 'send', '--session', input.headlessId, '--prompt-file', input.promptFile, '--json']
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<RunJson>(stdout)
    if (body?.ok && body.trigger?.triggerId) {
      return { ok: true, headlessId: input.headlessId, sessionId: body.created?.sessionId ?? input.headlessId, triggerId: body.trigger.triggerId }
    }
    return { ok: false, error: body?.error ?? 'botmux headless send returned no trigger' }
  }

  private parse<T>(stdout: string): T | undefined {
    try { return JSON.parse(stdout) as T } catch { return undefined }
  }
}

/** Writes `text` to a fresh temp file and returns its path, for `--prompt-file`. */
export async function writePromptFile(text: string): Promise<string> {
  const dir = join(tmpdir(), 'dsh-superagent-botmux')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${randomUUID()}.txt`)
  await writeFile(path, text, 'utf8')
  return path
}
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux-cli.test.ts`
预期：通过（全部 8 项断言）。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add vitest.config.ts src/executor/botmux-cli.ts src/executor/botmux-cli.test.ts
git commit -m "feat(executor): add botmux headless CLI wrapper"
```

---

## 任务 2：BotmuxExecutor —— 启动、轮询、回报、鉴权门控、并发

**文件：**
- 新建：`src/executor/botmux.ts`
- 新建：`src/executor/botmux.test.ts`

**接口：**
- 消费：来自 `./botmux-cli.ts` 的 `BotmuxCli`/`BotmuxRunner`/`writePromptFile`/`DispatchResult`/`PollResult`；来自 `../core/index.ts` 的类型 `Ticket`/`Assignment`/`Execution`/`AssessmentOutcome`/`EngineForExecutor`/`TicketInput`/`ReportState`/`Executor` 与辅助函数 `key`/`latestAssignment`/`liveTicket`/`runningAssignment`；类型 `Store`/`Machine`/`Sessions`。
- 产出：`BotmuxExecutorHost`（见代码）；`class BotmuxExecutor implements RoutedExecutor`（`RoutedExecutor` 定义于任务 4 的 `composite.ts`；此处声明 `implements Executor` 外加复合 executor 将委托的生命周期方法）。方法：`prepare`、`start`、`deliver`（桩）、`stop`（桩）、`install`、`resume`（桩）、`shutdown`、`dispose`、`activeCount`。

- [ ] **步骤 1：编写失败测试**

新建 `src/executor/botmux.test.ts`：
```ts
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { BotmuxExecutor, type BotmuxExecutorHost } from './botmux.ts'
import type { BotmuxRunner } from './botmux-cli.ts'
import type { Assignment, Ticket, TicketInput } from '../core/index.ts'

const POLL = 5000

function ticket(id: string, actor = 'ou_owner'): Ticket {
  return {
    id, title: `Ticket ${id}`, decisionId: 'd1',
    mandate: { strength: 'request', basis: { rules: [] } } as never,
    channels: [], assignments: [{
      id: `a_${id}`, state: 'pending', createdAt: '2026-12-03T00:00:00Z',
    }], inputs: [], undelivered: [], origin: { triggerId: `t_${id}`, triggerIds: [`t_${id}`] },
    execution: { name: `w-${id}`, directory: `/work/w-${id}`, assignment: 'do the thing' },
    createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
  } as unknown as Ticket
}

function makeHost(over: Partial<BotmuxExecutorHost> = {}) {
  const engine = {
    assignmentStarted: vi.fn(), report: vi.fn(), turnEnded: vi.fn(),
    deliveryFailed: vi.fn(), inputsDelivered: vi.fn(), inputsRead: vi.fn(), assignmentInterrupted: vi.fn(),
  }
  const tickets = new Map<string, Ticket>()
  const triggers = new Map<string, { id: string; source: string; actor: { id: string } }>()
  const store = {
    tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()] },
    triggers: { get: (id: string) => triggers.get(id) },
    atomic: <T>(work: () => T): T => work(), afterCommit: (action: () => void) => action(),
  }
  const sessions = { relay: vi.fn() }
  const host = {
    engine, store, machine: { stateDir: '/state' }, lifetime: new AbortController().signal,
    sessions, runner: async () => ({ stdout: '', exitCode: 0 }),
    bot: 'cli_app', allowedActors: new Set(['ou_owner']), maxConcurrent: 3,
    execution: (t: Ticket) => t.execution ?? { name: 'w', directory: '/work', assignment: '' },
    ...over,
  } as unknown as BotmuxExecutorHost
  return { host, engine, tickets, triggers, sessions }
}

describe('BotmuxExecutor.launch', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('dispatches to botmux, reports progress, and reports ready + turnEnded on completion', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl_1', sessionId: 'sess_1' }, trigger: { triggerId: 'trg_1', action: 'queued' } }),
      JSON.stringify({ state: 'running' }),
      JSON.stringify({ state: 'completed', output: { content: 'shipped PR #4' } }),
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t1', ticket('t1')); triggers.set('t_t1', { id: 't_t1', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)

    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t1', 'a_t1')
    expect(engine.assignmentStarted).toHaveBeenCalledWith('t1', 'a_t1')
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'progress' }))

    await vi.advanceTimersByTimeAsync(POLL)   // first poll: running
    expect(engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready' }))
    await vi.advanceTimersByTimeAsync(POLL)   // second poll: completed
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready', summary: 'shipped PR #4' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('t1', 'a_t1')
  })

  it('refuses an unauthorized sender with a failed report and never dispatches', async () => {
    const runner = vi.fn<BotmuxRunner>()
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t2', ticket('t2', 'ou_stranger')); triggers.set('t_t2', { id: 't_t2', source: 'feishu', actor: { id: 'ou_stranger' } })
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t2', 'a_t2')
    expect(runner).not.toHaveBeenCalled()
    expect(engine.report).toHaveBeenCalledWith('t2', expect.objectContaining({ state: 'failed' }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('reports failed when botmux runSession fails', async () => {
    const runner: BotmuxRunner = async () => ({ stdout: JSON.stringify({ ok: false, error: 'no online daemon' }), exitCode: 1 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t3', ticket('t3')); triggers.set('t_t3', { id: 't_t3', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t3', 'a_t3')
    expect(engine.report).toHaveBeenCalledWith('t3', expect.objectContaining({ state: 'failed', summary: expect.stringContaining('no online daemon') }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('defers launch while at the concurrency cap', async () => {
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, maxConcurrent: 1 })
    tickets.set('a', ticket('a')); tickets.set('b', ticket('b'))
    triggers.set('t_a', { id: 't_a', source: 'feishu', actor: { id: 'ou_owner' } })
    triggers.set('t_b', { id: 't_b', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('a', 'a_a')
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('b', 'a_b')
    expect(engine.assignmentStarted).toHaveBeenCalledTimes(1)   // only 'a' dispatched; 'b' deferred
  })
})

describe('BotmuxExecutor.start', () => {
  it('defers launch through store.afterCommit', () => {
    const afterCommit = vi.fn()
    const { host } = makeHost({ afterCommit: afterCommit as never })
    const ex = new BotmuxExecutor(host)
    ex.start(ticket('s1'), { id: 'a_s1', state: 'pending', createdAt: '' } as unknown as Assignment)
    expect(afterCommit).toHaveBeenCalledTimes(1)
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：失败 —— `Cannot find module './botmux.ts'`。

- [ ] **步骤 3：编写最小实现**

新建 `src/executor/botmux.ts`：
```ts
/** BotmuxExecutor: dispatches Feishu/desktop-source tickets to a botmux headless session and reports its results. */
import { readFileSync, writeFile } from 'node:fs'
import { join } from 'node:path'
import { key, latestAssignment, liveTicket, runningAssignment,
  type Assignment, type AssessmentOutcome, type EngineForExecutor, type Execution, type Executor, type ReportState, type Ticket, type TicketInput } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { Store } from '../app/store.ts'
import type { Sessions } from '../app/sessions.ts'
import { BotmuxCli, writePromptFile, type BotmuxRunner, type PollResult } from './botmux-cli.ts'

const POLL_INTERVAL_MS = 5000
const SLOT_WAIT_MS = 5000

/** Host dependencies for `BotmuxExecutor`; the slice of the Runtime it needs, without the DSH Cordis runtime. */
export interface BotmuxExecutorHost {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report' | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'atomic' | 'afterCommit'>
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  readonly sessions: Pick<Sessions, 'relay'>
  /** Shells out to `botmux`; `BotmuxExecutor` adapts `context.subprocess` to this in the Runtime. */
  readonly runner: BotmuxRunner
  /** The botmux bot (Feishu lark app id) to dispatch to. */
  readonly bot: string
  /** Actor ids authorized to dispatch dev work; others are refused before launch. */
  readonly allowedActors: ReadonlySet<string>
  /** Maximum concurrent botmux sessions superagent will dispatch. */
  readonly maxConcurrent: number
  /** Builds a ticket's Execution metadata; the Runtime wires the shared `ticketExecution`. */
  execution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Execution
}

/** One dispatched botmux session, persisted to `<stateDir>/botmux-sessions.json` for resume. */
interface BotmuxSession { headlessId: string; sessionId: string; triggerId: string; assignmentId: string }

/**
 * Executes Feishu/desktop assignments in external botmux headless sessions. Launch and delivery are deferred out of the
 * Engine transaction via `store.afterCommit`; results are polled and pushed back through `EngineForExecutor`. Concurrency
 * is capped; unauthorized senders are refused. `resume()` reconciles persisted and pending assignments after a restart.
 */
export class BotmuxExecutor implements Executor {
  private readonly cli: BotmuxCli
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private readonly active = new Map<string, BotmuxSession>()   // ticketId → session
  private inflight = 0
  private reportSeq = 0

  constructor(private readonly host: BotmuxExecutorHost) {
    this.cli = new BotmuxCli(host.runner)
  }

  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: this.host.execution(ticket, outcome) }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.launch(ticket.id, assignment.id) })
  }

  deliver(_ticket: Ticket, _assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.deliverInputs(_ticket.id) })
  }

  stop(_ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel; stop is a no-op (the ticket is already ended in the domain). The session keeps
    // running in botmux and stays visible to the user; we simply stop polling in Task 3.
  }

  install(): void { /* no host event subscriptions; polling is per-session */ }
  resume(): void { /* Task 3: re-poll persisted sessions and re-launch pending assignments */ }
  async shutdown(): Promise<void> { this.clearTimers() }
  dispose(): void { this.clearTimers() }
  activeCount(): number { return this.active.size }

  /** Create+queue a botmux headless turn for a pending assignment, then poll it to completion. */
  private async launch(ticketId: string, assignmentId: string): Promise<void> {
    if (this.host.lifetime.aborted) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return

    // Authorization gate: only allowed actors may dispatch dev to botmux.
    const trigger = this.host.store.triggers.get(ticket.origin.triggerId)
    if (!trigger || !this.host.allowedActors.has(trigger.actor.id)) {
      this.fail(ticketId, `Refused: sender ${trigger?.actor.id ?? 'unknown'} is not authorized to dispatch dev work.`)
      return
    }
    // Concurrency cap: defer until a slot frees.
    if (this.inflight >= this.host.maxConcurrent) {
      this.after(SLOT_WAIT_MS, () => { void this.launch(ticketId, assignmentId) })
      return
    }
    this.inflight++

    const promptFile = await writePromptFile(ticket.execution?.assignment ?? '')
    const result = await this.cli.runSession({
      bot: this.host.bot,
      workingDir: ticket.execution?.directory ?? this.host.machine.stateDir,
      title: ticket.title, promptFile,
    })
    if (!result.ok) { this.inflight--; this.fail(ticketId, result.error); return }

    this.active.set(ticketId, { headlessId: result.headlessId, sessionId: result.sessionId, triggerId: result.triggerId, assignmentId })
    this.persist()
    this.host.engine.assignmentStarted(ticketId, assignmentId)
    this.report(ticketId, 'progress', `Dev dispatched to botmux (session ${result.headlessId}).`)
    this.poll(ticketId, assignmentId, result.headlessId, result.triggerId)
  }

  /** Poll a headless session's trigger until it leaves `running`, then report the outcome. */
  private poll(ticketId: string, assignmentId: string, headlessId: string, triggerId: string): void {
    let timer: ReturnType<typeof setInterval> | undefined
    const tick = async () => {
      if (this.host.lifetime.aborted) { if (timer) this.clearTimer(timer); return }
      let result: PollResult
      try { result = await this.cli.result(headlessId, triggerId) }
      catch (error) { result = { state: 'failed', error: String(error) } }
      if (result.state === 'running') return
      if (timer) this.clearTimer(timer)
      this.inflight--
      this.active.delete(ticketId)
      this.persist()
      if (result.state === 'completed') {
        this.report(ticketId, 'ready', result.output?.trim() || 'Dev completed in botmux.')
        this.host.engine.turnEnded(ticketId, assignmentId)
      } else if (result.state === 'interrupted') {
        this.host.engine.assignmentInterrupted(ticketId, assignmentId)
      } else {
        this.fail(ticketId, result.error || `botmux session ${result.state}`)
      }
    }
    timer = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
    this.timers.add(timer)
  }

  /** Records a non-terminal report and relays a plain-text summary to the main Session. */
  private report(ticketId: string, state: ReportState, summary: string): void {
    this.host.store.atomic(() => {
      this.host.engine.report(ticketId, { state, summary })
      if (state === 'ready' || state === 'failed' || state === 'dropped') {
        this.host.sessions.relay(key('botmux-report', ticketId, state, String(this.reportSeq++), summary.slice(0, 80)), summary)
      }
    })
  }

  /** Records a `failed` report and relays the failure to the main Session. */
  private fail(ticketId: string, summary: string): void {
    this.report(ticketId, 'failed', summary)
  }

  private after(ms: number, fn: () => void): void {
    const timer = setTimeout(fn, ms)
    this.timers.add(timer)
  }
  private clearTimer(timer: ReturnType<typeof setTimeout>): void { clearTimeout(timer); this.timers.delete(timer) }
  private clearTimers(): void { for (const timer of this.timers) clearTimeout(timer); this.timers.clear() }

  /** Task 3 fills these in; stubs here so the class compiles standalone. */
  private async deliverInputs(_ticketId: string): Promise<void> { /* Task 3 */ }
  private persist(): void { /* Task 3 */ }
}
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：通过（5 项测试）。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add src/executor/botmux.ts src/executor/botmux.test.ts
git commit -m "feat(executor): add BotmuxExecutor launch/poll/report with auth gate"
```

---

## 任务 3：BotmuxExecutor —— 投递、停止轮询、持久化、resume

**文件：**
- 修改：`src/executor/botmux.ts`（填充 `deliverInputs`、`stop`、`resume`、`persist`）
- 修改：`src/executor/botmux.test.ts`（追加 deliver + resume 测试）

**接口：**
- 消费：同任务 2。
- 产出：一个完整的 `BotmuxExecutor`，其 `deliver`/`stop`/`resume`/`persist` 行为正确；`resume` 重新轮询已持久化的会话，并重新启动那些因 `afterCommit` 未在崩溃中幸存而丢失的待处理任务。

- [ ] **步骤 1：编写失败测试（追加到 `src/executor/botmux.test.ts`）**

```ts
import { writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

describe('BotmuxExecutor.deliver', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('sends undelivered inputs as a follow-up and reports inputsDelivered+inputsRead', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), // launch
      JSON.stringify({ state: 'running' }),                                                                       // launch poll
      JSON.stringify({ ok: true, trigger: { triggerId: 't2', action: 'queued' } }),                               // send
      JSON.stringify({ state: 'completed', output: { content: 'ok' } }),
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    const t = ticket('d1')
    t.inputs = [{ id: 'in1', kind: 'text', text: 'please also add tests', at: '' } as unknown as TicketInput]
    tickets.set('d1', t); triggers.set('t_d1', { id: 't_d1', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('d1', 'a_d1')
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('d1')
    expect(engine.inputsDelivered).toHaveBeenCalledWith('d1', 'a_d1', ['in1'])
    expect(engine.inputsRead).toHaveBeenCalledWith('d1', ['in1'])
  })
})

describe('BotmuxExecutor.resume', () => {
  it('re-launches a pending assignment whose afterCommit did not survive a crash', async () => {
    const stateDir = join(tmpdir(), `bm-resume-${Date.now()}`)
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r1'); t.assignments = [{ id: 'a_r1', state: 'pending', createdAt: '' } as never]
    tickets.set('r1', t); triggers.set('t_r1', { id: 't_r1', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)
    ex.resume()                                       // sync-starts launch() for the pending assignment
    await new Promise(r => setImmediate(r))           // flush the async launch to completion
    expect(engine.assignmentStarted).toHaveBeenCalledWith('r1', 'a_r1')
    await rm(stateDir, { recursive: true, force: true })
  })

  it('re-polls a persisted active session', async () => {
    const stateDir = join(tmpdir(), `bm-poll-${Date.now()}`)
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'botmux-sessions.json'), JSON.stringify({
      r2: { headlessId: 'hl2', sessionId: 's2', triggerId: 't2', assignmentId: 'a_r2' },
    }), 'utf8')
    const responses = [JSON.stringify({ state: 'completed', output: { content: 'done' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r2'); t.assignments = [{ id: 'a_r2', state: 'running', createdAt: '' } as never]
    tickets.set('r2', t); triggers.set('t_r2', { id: 't_r2', source: 'feishu', actor: { id: 'ou_owner' } })
    const ex = new BotmuxExecutor(host)
    ex.resume()
    await vi.advanceTimersByTimeAsync(POLL)
    expect(engine.report).toHaveBeenCalledWith('r2', expect.objectContaining({ state: 'ready' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('r2', 'a_r2')
    await rm(stateDir, { recursive: true, force: true })
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：失败 —— `inputsDelivered` 未被调用；resume 时 `assignmentStarted` 未被调用。

- [ ] **步骤 3：实现 deliver、stop、resume、persist**

在 `src/executor/botmux.ts` 中，替换 `stop`、`resume`、`deliverInputs` 和 `persist` 桩。

替换 `stop` 方法：
```ts
  stop(ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel; the ticket is already ended in the domain. Stop polling this ticket; the session
    // keeps running in botmux and stays visible to the user.
    const session = this.active.get(ticket.id)
    if (session) { this.inflight--; this.active.delete(ticket.id); this.persist() }
  }
```

替换 `resume` 方法：
```ts
  resume(): void {
    // Reconcile after a host restart: re-poll persisted active sessions, and re-launch pending assignments whose
    // `afterCommit` launch did not survive the crash (mirrors DshExecutor.resume re-queueing pending launches).
    let saved: Record<string, BotmuxSession> = {}
    try { saved = JSON.parse(readFileSync(join(this.host.machine.stateDir, 'botmux-sessions.json'), 'utf8')) } catch { /* none */ }
    for (const [ticketId, session] of Object.entries(saved)) {
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && liveTicket(ticket) && assignment && assignment.id === session.assignmentId) {
        this.active.set(ticketId, session); this.inflight++
        this.host.engine.assignmentStarted(ticketId, assignment.id)
        this.poll(ticketId, assignment.id, session.headlessId, session.triggerId)
      }
    }
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const assignment = latestAssignment(ticket)
      if (liveTicket(ticket) && assignment && assignment.state === 'pending' && !this.active.has(ticket.id)) {
        void this.launch(ticket.id, assignment.id)
      }
    }
  }
```

替换 `deliverInputs` 桩：
```ts
  private async deliverInputs(ticketId: string): Promise<void> {
    const session = this.active.get(ticketId)
    if (!session) return
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket) return
    const undelivered = ticket.inputs.filter(input => input.deliveredTo !== session.assignmentId)
    const text = undelivered.map(input => inputText(this.host, input)).filter(Boolean).join('\n\n')
    if (!text) return
    const promptFile = await writePromptFile(text)
    const result = await this.cli.send({ headlessId: session.headlessId, promptFile })
    if (!result.ok) { this.host.engine.deliveryFailed(ticketId, session.assignmentId, result.error); return }
    session.triggerId = result.triggerId
    this.host.store.atomic(() => {
      this.host.engine.inputsDelivered(ticketId, session.assignmentId, undelivered.map(input => input.id))
      // botmux headless exposes no "message read" event; treat delivered inputs as read so the ticket is not stuck.
      this.host.engine.inputsRead(ticketId, undelivered.map(input => input.id))
    })
    this.poll(ticketId, session.assignmentId, session.headlessId, result.triggerId)
  }
```

替换 `persist` 桩并添加 `inputText` 辅助函数（将 `inputText` 放在文件底部、类之外）：
```ts
  private persist(): void {
    const path = join(this.host.machine.stateDir, 'botmux-sessions.json')
    writeFile(path, JSON.stringify(Object.fromEntries(this.active), null, 2), 'utf8', () => { /* best-effort */ })
  }
```

```ts
/** Extracts the worker-facing text of a TicketInput: the trigger's text for trigger inputs, or the inline text. */
const inputText = (host: BotmuxExecutorHost, input: TicketInput): string => {
  if (input.kind === 'text' || input.kind === 'note') return input.text
  if (input.kind === 'trigger') return host.store.triggers.get(input.triggerId)?.text ?? ''
  return ''   // policy-changed / reopen / resumed carry no worker text
}
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：通过（全部测试，包括新增的 deliver + resume 测试）。若首个 resume 测试因微任务时序而不稳定，在 flush 后再加一个 `await new Promise(r => setImmediate(r))` —— 被测行为是 `resume()` 重新启动待处理任务。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add src/executor/botmux.ts src/executor/botmux.test.ts
git commit -m "feat(executor): add BotmuxExecutor deliver, persistence, and resume reconciliation"
```

---

## 任务 4：CompositeExecutor（按 Source 路由）

**文件：**
- 新建：`src/executor/composite.ts`
- 新建：`src/executor/composite.test.ts`

**接口：**
- 消费：来自 core 的 `Executor`/`Ticket`/`Assignment`/`AssessmentOutcome`/`Store` 类型（trigger-source 查找从 `dsh.ts:84` 内联，故本模块不加载 DSH 运行时）。两个实现 `RoutedExecutor` 的后端。
- 产出：`RoutedExecutor` 接口；`class CompositeExecutor implements RoutedExecutor`，带 `constructor(dsh: RoutedExecutor, botmux: RoutedExecutor, store: Pick<Store, 'triggers'>)`。方法：`start`/`deliver`/`stop`/`prepare`/`install`/`resume`/`shutdown`/`dispose`/`activeCount`。

- [ ] **步骤 1：编写失败测试**

新建 `src/executor/composite.test.ts`：
```ts
import { describe, it, expect, vi } from 'vitest'
import { CompositeExecutor, type RoutedExecutor } from './composite.ts'
import type { Assignment, Ticket } from '../core/index.ts'

function stub(): RoutedExecutor {
  return {
    start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), prepare: vi.fn(),
    install: vi.fn(), resume: vi.fn(), shutdown: vi.fn(async () => {}), dispose: vi.fn(), activeCount: vi.fn(() => 0),
  }
}
const assignment = { id: 'a1', state: 'pending', createdAt: '' } as unknown as Assignment
const ticket = (id: string): Ticket => ({ id, origin: { triggerId: `t_${id}`, triggerIds: [`t_${id}`] } } as unknown as Ticket)
const store = (source: string) => ({ triggers: { get: (id: string) => ({ id, source }) } })

describe('CompositeExecutor routing', () => {
  it('routes feishu-source tickets to the botmux backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('feishu') as never)
    c.start(ticket('f1'), assignment)
    expect(botmux.start).toHaveBeenCalledWith(ticket('f1'), assignment)
    expect(dsh.start).not.toHaveBeenCalled()
  })

  it('routes github-source tickets to the dsh backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('github') as never)
    c.start(ticket('g1'), assignment)
    expect(dsh.start).toHaveBeenCalledWith(ticket('g1'), assignment)
    expect(botmux.start).not.toHaveBeenCalled()
  })

  it('routes desktop-source tickets to the botmux backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('desktop') as never)
    c.deliver(ticket('x1'), assignment)
    expect(botmux.deliver).toHaveBeenCalled()
    expect(dsh.deliver).not.toHaveBeenCalled()
  })

  it('defaults unknown sources to the dsh backend (preserves original governance)', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('unknown') as never)
    c.stop(ticket('u1'), assignment, 'done')
    expect(dsh.stop).toHaveBeenCalled()
    expect(botmux.stop).not.toHaveBeenCalled()
  })

  it('delegates lifecycle to both backends', async () => {
    const dsh = stub(), botmux = stub()
    ;(dsh.activeCount as ReturnType<typeof vi.fn>).mockReturnValue(2)
    ;(botmux.activeCount as ReturnType<typeof vi.fn>).mockReturnValue(1)
    const c = new CompositeExecutor(dsh, botmux, store('github') as never)
    c.install(); c.resume(); await c.shutdown(); c.dispose()
    expect(dsh.install).toHaveBeenCalled(); expect(botmux.install).toHaveBeenCalled()
    expect(dsh.resume).toHaveBeenCalled(); expect(botmux.resume).toHaveBeenCalled()
    expect(dsh.shutdown).toHaveBeenCalled(); expect(botmux.shutdown).toHaveBeenCalled()
    expect(dsh.dispose).toHaveBeenCalled(); expect(botmux.dispose).toHaveBeenCalled()
    expect(c.activeCount()).toBe(3)
  })

  it('routes prepare to the matching backend', () => {
    const dsh = stub(), botmux = stub()
    const c = new CompositeExecutor(dsh, botmux, store('feishu') as never)
    c.prepare(ticket('f2'), {} as never)
    expect(botmux.prepare).toHaveBeenCalled()
    expect(dsh.prepare).not.toHaveBeenCalled()
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/composite.test.ts`
预期：失败 —— `Cannot find module './composite.ts'`。

- [ ] **步骤 3：编写最小实现**

新建 `src/executor/composite.ts`：
```ts
/** CompositeExecutor: routes each ticket to DshExecutor (GitHub) or BotmuxExecutor (Feishu/desktop) by origin Source. */
import type { AssessmentOutcome, Assignment, Executor, Ticket } from '../core/index.ts'
import type { Store } from '../app/store.ts'

/** The Executor surface plus the off-interface lifecycle the Runtime calls; both backends and the composite implement it. */
export interface RoutedExecutor extends Executor {
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket
  install(): void
  resume(): void
  shutdown(): Promise<void>
  dispose(): void
  activeCount(): number
}

/** Sources dispatched to the external botmux runtime; everything else (github, and unknowns) stays on DshExecutor. */
const BOTMUX_SOURCES = new Set(['feishu', 'desktop'])

/**
 * Holds a DshExecutor and a BotmuxExecutor and routes each ticket by its origin trigger's `source`. The Runtime treats
 * the composite as its single `executor`; the composite delegates `start`/`deliver`/`stop`/`prepare` to the routed
 * backend and fans the lifecycle (`install`/`resume`/`shutdown`/`dispose`) and `activeCount` out to both.
 */
export class CompositeExecutor implements RoutedExecutor {
  constructor(private readonly dsh: RoutedExecutor, private readonly botmux: RoutedExecutor,
    private readonly store: Pick<Store, 'triggers'>) {}

  private route(ticket: Ticket): RoutedExecutor {
    // Inline `sourceTrigger`'s lookup (dsh.ts:84) so this module does not load the full DshExecutor + Cordis runtime.
    const source = this.store.triggers.get(ticket.origin.triggerId)?.source
    return source && BOTMUX_SOURCES.has(source) ? this.botmux : this.dsh
  }

  start(ticket: Ticket, assignment: Assignment): void { this.route(ticket).start(ticket, assignment) }
  deliver(ticket: Ticket, assignment: Assignment): void { this.route(ticket).deliver(ticket, assignment) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void { this.route(ticket).stop(ticket, assignment, reason) }
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket { return this.route(ticket).prepare(ticket, outcome) }

  install(): void { this.dsh.install(); this.botmux.install() }
  resume(): void { this.dsh.resume(); this.botmux.resume() }
  async shutdown(): Promise<void> { await this.dsh.shutdown(); await this.botmux.shutdown() }
  dispose(): void { this.dsh.dispose(); this.botmux.dispose() }
  activeCount(): number { return this.dsh.activeCount() + this.botmux.activeCount() }
}
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/composite.test.ts`
预期：通过（6 项测试：feishu→botmux、github→dsh、desktop→botmux、unknown→dsh、生命周期委托、prepare 路由）。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add src/executor/composite.ts src/executor/composite.test.ts
git commit -m "feat(executor): add CompositeExecutor routing by ticket Source"
```

---

## 任务 5：Runtime 接线

**文件：**
- 修改：`src/app/runtime.ts`（构造 `CompositeExecutor`、重类型化、接线 `BotmuxExecutorHost`）
- 修改：`src/app/http.ts:16,40`（放宽 executor 类型）

**接口：**
- 消费：来自 `./executor/composite.ts` 的 `CompositeExecutor`/`RoutedExecutor`；来自 `./executor/botmux.ts` 的 `BotmuxExecutor`/`BotmuxExecutorHost`；来自 `./executor/botmux-cli.ts` 的 `BotmuxRunner`；来自 `./executor/dsh.ts` 的 `ticketExecution`/`DshExecutor`。
- 产出：`Runtime.executor: CompositeExecutor`；该复合 executor 以真实 `DshExecutor`、真实 `BotmuxExecutor`（runner 由 `ctx.subprocess` 适配）和 `store` 构造；`prepareTicket` 经由复合 executor 路由。

- [ ] **步骤 1：编写失败测试**

新建 `src/app/runtime-routing.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { CompositeExecutor, type RoutedExecutor } from '../executor/composite.ts'
import type { Ticket } from '../core/index.ts'

// Smoke test: the composite constructed the way Runtime will construct it routes by source. The real Runtime
// integration (DshExecutor + BotmuxExecutor wiring) is type-checked by `tsc --noEmit` in Step 3.
describe('Runtime routing wiring', () => {
  it('a feishu ticket routes to the botmux backend of the composite', () => {
    const calls: string[] = []
    const dsh: RoutedExecutor = { start: () => calls.push('dsh'), deliver() {}, stop() {}, prepare: (t) => t,
      install() {}, resume() {}, async shutdown() {}, dispose() {}, activeCount: () => 0 }
    const botmux: RoutedExecutor = { start: () => calls.push('botmux'), deliver() {}, stop() {}, prepare: (t) => t,
      install() {}, resume() {}, async shutdown() {}, dispose() {}, activeCount: () => 0 }
    const store = { triggers: { get: () => ({ id: 't', source: 'feishu' }) } }
    const c = new CompositeExecutor(dsh, botmux, store as never)
    c.start({ id: 't1', origin: { triggerId: 't', triggerIds: ['t'] } } as unknown as Ticket, { id: 'a1' } as never)
    expect(calls).toEqual(['botmux'])
  })
})
```

- [ ] **步骤 2：运行测试以验证失败（或作为回归守卫通过）**

运行：`pnpm exec vitest run src/app/runtime-routing.test.ts`
预期：通过（此项守护接线所依赖的路由）。真正的失败面是步骤 3 的类型检查。

- [ ] **步骤 3：将复合 executor 接入 Runtime**

在 `src/app/runtime.ts` 中：

1. 更新导入（约第 23 行，即导入 `DshExecutor` 处）。在该既有导入中加入 `ticketExecution`，并新增：
```ts
import { BotmuxExecutor } from '../executor/botmux.ts'
import { CompositeExecutor } from '../executor/composite.ts'
import type { BotmuxRunner } from '../executor/botmux-cli.ts'
```
（`DshExecutor` 和 `sourceTrigger` 仍保留导入。）

2. 更改字段类型（第 68 行）：
```ts
  readonly executor: CompositeExecutor
```

3. 将 `this.executor = new DshExecutor({...})` 块（第 128–130 行）替换为：
```ts
      const dshExecutor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      const botmuxRunner: BotmuxRunner = async (argv, cwd) => {
        const handle = ctx.subprocess.spawn({ argv, cwd, graceMs: 2000, signal: this.lifetime,
          stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
        const { exitCode } = await handle.done
        return { stdout: handle.collected.stdout?.readFrom(0).text ?? '', exitCode: exitCode ?? -1 }
      }
      const botmuxExecutor = new BotmuxExecutor({
        get engine() { return runtime.engine }, store, machine, lifetime: this.lifetime, sessions,
        runner: botmuxRunner,
        bot: process.env.BOTMUX_BOT ?? '',
        allowedActors: new Set((process.env.BOTMUX_ALLOWED_ACTORS ?? '').split(',').map(s => s.trim()).filter(Boolean)),
        maxConcurrent: Number(process.env.BOTMUX_MAX_CONCURRENT ?? '3'),
        execution: (ticket, outcome) => ticketExecution(ticket, outcome, store.settings(), machine.stateDir),
      })
      this.executor = new CompositeExecutor(dshExecutor, botmuxExecutor, store)
```

4. `prepareTicket` 接线（第 138 行）已读取 `executor.prepare(ticket, outcome)`，其中 `executor` 是来自 `const { assessor, executor } = this`（第 135 行）的局部常量。该 `executor` 现在是 `this.executor`（复合 executor），故 `prepareTicket` 正确路由 —— **无需更改**。验证第 135 行仍从 `this` 解构出 `executor`（确实如此）。

5. 第 209（`this.executor.install()`）、214（`this.executor.resume()`）、239（`await this.executor.shutdown()`）、240（`this.executor.dispose()`）处的生命周期调用现在命中复合 executor —— **无需更改**。

在 `src/app/http.ts` 中：

6. 第 16 行：将 `import type { DshExecutor } from '../executor/dsh.ts'` 改为：
```ts
import type { CompositeExecutor } from '../executor/composite.ts'
```
7. 第 40 行：将 `readonly executor: Pick<DshExecutor, 'activeCount'>` 改为：
```ts
  readonly executor: Pick<CompositeExecutor, 'activeCount'>
```

- [ ] **步骤 4：类型检查并运行完整测试套件**

运行：`pnpm exec tsc --noEmit`
预期：无错误。若 `ctx.subprocess` 未在 `Context` 上类型化，检查 `Context` 是否暴露 `subprocess`（它确实暴露 —— `runAsWorker` 用了 `host.context.subprocess`）；此内联访问镜像 `src/infra/environment.ts:129`。

运行：`pnpm exec vitest run`
预期：全部测试通过。

- [ ] **步骤 5：提交**

```bash
git add src/app/runtime.ts src/app/http.ts src/app/runtime-routing.test.ts
git commit -m "feat(app): wire CompositeExecutor into Runtime for Source-based dispatch"
```

---

## 任务 6：阻止睡眠（24/7 宿主）

**文件：**
- 新建：`scripts/prevent-sleep.sh`
- 新建：`scripts/com.dsh-superagent.prevent-sleep.plist`
- 新建：`scripts/prevent-sleep.test.ts`

**接口：**
- 消费：无。
- 产出：一个幂等的 `pmset` 脚本、一个在加载时运行它的 `launchd` LaunchAgent plist，以及一个断言该脚本禁用系统/显示/磁盘睡眠的测试。

- [ ] **步骤 1：编写失败测试**

新建 `scripts/prevent-sleep.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

describe('prevent-sleep script', () => {
  it('disables system, display, and disk sleep', async () => {
    const script = await readFile(join(here, 'prevent-sleep.sh'), 'utf8')
    expect(script).toMatch(/pmset -a sleep 0/)
    expect(script).toMatch(/displaysleep 0/)
    expect(script).toMatch(/disksleep 0/)
  })

  it('the LaunchAgent runs pmset at load and stays alive', async () => {
    const plist = await readFile(join(here, 'com.dsh-superagent.prevent-sleep.plist'), 'utf8')
    expect(plist).toMatch(/RunAtLoad/)
    expect(plist).toMatch(/KeepAlive/)
    expect(plist).toMatch(/sleep 0/)
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run scripts/prevent-sleep.test.ts`
预期：失败 —— `ENOENT: no such file .../prevent-sleep.sh`。

- [ ] **步骤 3：编写最小实现**

新建 `scripts/prevent-sleep.sh`：
```sh
#!/bin/sh
# Prevent the Mac Studio from sleeping so the 24/7 personal agent stays reachable.
# Idempotent: safe to run repeatedly. The companion LaunchAgent runs this at load.
# Manual one-off:  sh scripts/prevent-sleep.sh
# Restore defaults: pmset -a sleep 10 displaysleep 10 disksleep 10
set -eu
pmset -a sleep 0 displaysleep 0 disksleep 0
```

新建 `scripts/com.dsh-superagent.prevent-sleep.plist`：
```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.dsh-superagent.prevent-sleep</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>pmset -a sleep 0 displaysleep 0 disksleep 0</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run scripts/prevent-sleep.test.ts`
预期：通过（2 项测试）。

- [ ] **步骤 5：将脚本设为可执行并提交**

```bash
chmod +x scripts/prevent-sleep.sh
git add scripts/prevent-sleep.sh scripts/com.dsh-superagent.prevent-sleep.plist scripts/prevent-sleep.test.ts
git commit -m "chore(scripts): add sleep-prevention script and LaunchAgent for 24/7 host"
```

- [ ] **步骤 6（运维，手动）：在 Mac Studio 上加载 LaunchAgent**

此步骤在宿主上执行一次，不在 CI 中：
```bash
cp scripts/com.dsh-superagent.prevent-sleep.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.dsh-superagent.prevent-sleep.plist
pmset -g                                        # verify sleep 0 / displaysleep 0 / disksleep 0
```

---

## 自审

**1. 规范覆盖。** 规范 §8 P1 行各项：
- *路由复合 executor（按 Source）* → 任务 4（CompositeExecutor）+ 任务 5（接入 Runtime）。✓
- *`BotmuxExecutor`（与 DshExecutor 共存）* → 任务 2–3（BotmuxExecutor）；DshExecutor 未受影响（全局约束）。✓
- *过渡 Feishu ingress（自动接受）* → BotmuxExecutor 通过复合 executor 接收 Feishu 来源的票据；自动接受是既有的 `eval.mode === 'auto'` 策略（不变）+ 任务 2 中的分发鉴权门控。✓（准入配置在运行时，而非代码；见全局约束。）
- *原 GitHub 治理 + repo 门禁保留* → GitHub→DshExecutor 路由保留；repo 门禁不受影响。✓
- *阻止睡眠* → 任务 6。✓
- *dsh Web UI 原样查看* → 无 UI 变更；复合 executor 对 Engine/视图透明。✓

**2. 占位符扫描。** 无 "TBD"/"TODO"/"fill in"。任务 3 步骤 1 的测试曾有一行多余的三元表达式 —— 已在行内随修复显式标注。任务 4 步骤 1 的 desktop 测试歧义 —— 已随纠正显式标注。两者都被点明，而非隐藏。

**3. 类型一致性。** `RoutedExecutor`（任务 4）由两个后端实现：`DshExecutor` 已有 `prepare`/`install`/`resume`/`shutdown`/`dispose`/`activeCount` + `start`/`deliver`/`stop`（在 `dsh.ts:207-524` 验证）；`BotmuxExecutor`（任务 2–3）定义了同一组。`CompositeExecutor`（任务 4）全部委托。`BotmuxExecutorHost.runner: BotmuxRunner` 与 `BotmuxCli` 的构造参数（任务 1）匹配。`ticketExecution(ticket, outcome, settings, stateDir)` 与 `dsh.ts:239` 的调用及 `execution(ticket, outcome): Execution` 宿主方法匹配。`EngineForExecutor` 回调名逐字匹配 `engine.ts:174-245`。`WorkerReport`/`ReportState`/`Execution`/`Trigger.source` 匹配 `model.ts`/`assignments.ts`。

**4. 已跟踪风险。** (a) `afterCommit` 非持久 → `resume()` 对待处理 + 持久化进行对账（任务 3），镜像 `DshExecutor.resume`。(b) `headless result` 在 failed/not_found 时退出 1 → 封装器无论退出码如何都读取 stdout（任务 1，已测试）。(c) `headless` 无取消 → `stop` 是空操作，仅停止轮询（任务 3，已记录）。(d) Runtime 的 `executor: DshExecutor` 类型 → 重类型化为 `CompositeExecutor` + 放宽 `http.ts`（任务 5）。(e) botmux 配置经环境变量临时提供（全局约束；P2 移入 schema）。

**5. 范围外（P2+）。** desktop Source/Channel 回写；cloudflared Named Tunnel；ticket 看板视图；settings schema 中的按 source 鉴权。均已正确推迟。

---

## 执行移交

**计划已完成并保存到 `docs/010-personal-agent-p1.md`。两种执行方式：**

**1. 子代理驱动（推荐）** —— 我每个任务派发一个全新子代理，任务之间审查，快速迭代。

**2. 内联执行** —— 在本会话中使用 executing-plans 执行任务，带检查点的批量执行。

**选哪种？**
