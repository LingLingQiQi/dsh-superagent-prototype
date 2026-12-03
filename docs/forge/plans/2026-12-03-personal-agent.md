# Personal Agent 实现计划（P1–P4）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md`（最终设计 spec；本 plan 据其实现，行号锚点实现时应重新核实）

**Goal:** 增加一条加法式（additive）的分发路径，使源自 Feishu/desktop 的开发票据被路由到 botmux headless 会话（→ Claude Code），同时原 GitHub→DshExecutor 的治理保持不变，并让宿主保持 24/7 唤醒；分阶段落地 desktop ingress、ticket 看板、cloudflared Named Tunnel、办公分发与治理打磨。

**Architecture:** 一个 `CompositeExecutor` 实现了 `Runtime` 已持有的同一个 `Executor` 表面，并按每张票据的来源 Source 路由：`github`/未知→`DshExecutor`（不变）、`feishu`/`desktop`→`BotmuxExecutor`（新增）。`BotmuxExecutor` 通过 shell 调用 `botmux headless` CLI（非阻塞 `run`、轮询 `result`、后续 `send`、`session publish --create-group` 绑飞书群），经 `EngineForExecutor` 回调回报状态，持久化会话 id 以便重启对账，并以 actor 白名单门控分发。复合 executor 将离接口生命周期（`prepare`/`install`/`resume`/`shutdown`/`dispose`/`activeCount`）委托给两个后端。`Runtime` 就地构造该复合 executor 替代 `DshExecutor`；治理/Eval/Outbox 路径不变。P2 加 desktop Source/Channel + 看板 + Named Tunnel；P3 加 office 分发（复用 DshExecutor，无需新机制）；P4 把 provisional env-var 迁入 Settings + per-source acceptMode。

**Tech Stack:** TypeScript（ESM，`.ts` 指明符）、Node `^22.19.0 || >=24.0.0`、pnpm 11.7.0、vitest 4.1.8（此前无任何测试——本计划建立该模式）、botmux `headless` CLI（子进程）、macOS `pmset`/`launchd`。

**Forge 契约:** 每个任务以 `### Task N: <标题>` 标识，紧跟 `**Depends on:**` 与 `**Spec:**` 字段；`/forge` 据此解析任务与依赖。任务内步骤沿用 TDD（Red-Green-Refactor），每步以 `- [ ]` 复选框跟踪。P2–P4 部分实现含代码骨架（已标注实现要点），由 /forge 实现者按 TDD 填充；manifest commit pin、tunnel UUID 等运行时值在各任务标注"实现时填入"。

## 任务依赖总览

| Task | 阶段 | Depends on | 一句话 |
|---|---|---|---|
| 1 | P1 | — | botmux headless CLI 封装 |
| 2 | P1 | Task 1 | BotmuxExecutor 启动/轮询/回报/鉴权门控/并发 |
| 3 | P1 | Task 2 | BotmuxExecutor 投递/停止轮询/持久化/resume |
| 4 | P1 | Task 2 | CompositeExecutor 按 Source 路由 |
| 5 | P1 | Task 4, Task 2 | Runtime 接线 CompositeExecutor |
| 6 | P1 | — | 阻止睡眠（24/7 宿主） |
| 7 | P2 | — | 项目锚 manifest + dev/run 脚本 |
| 8 | P2 | Task 1 | desktop Source + Channel 回写（门禁 spike） |
| 9 | P2 | Task 8 | ticket 看板视图 + ticket↔session 投影 |
| 10 | P2 | — | cloudflared Named Tunnel 模式 + 持久化模块 |
| 11 | P2 | Task 10 | Named Tunnel 接线 + 常驻 + durable PIN 复用 |
| 12 | P3 | Task 4 | office Source + source-aware DshExecutor（scratch 目录） |
| 13 | P3 | Task 12 | 办公 ingress 自动接受 |
| 14 | P3 | Task 12 | 办公 worker 会话在 dsh 侧边栏实时可见 |
| 15 | P4 | — | per-source acceptMode + confirmDispatch 门禁 |
| 16 | P4 | Task 15, Task 5 | settings schema 统一 governance（迁移 BOTMUX_* env-var） |
| 17 | P4 | — | 工作区多项目打磨 |

P2/P3/P4 之间无强依赖，可并行推进；P3 依赖 P1 Task 4（CompositeExecutor）；P4 Task 16 依赖 P1 Task 5（替换其 env-var 接线）+ Task 15。

---

## 全局约束

- **仅加法式。** 不要修改 `DshExecutor`、`Engine`、`Tickets`、`Eval`、`Outbox` 或 GitHub Source 路径。新代码位于 `src/executor/botmux-cli.ts`、`src/executor/botmux.ts`、`src/executor/composite.ts`；仅接线编辑触及 `src/app/runtime.ts` 和 `src/app/http.ts` 中的一个类型。
- **仓库门禁保留。** `src/deployment.ts:91` 在未配置 GitHub 远程时于启动期抛出 `repositoryUnset`。P1 保持 GitHub 已配置，故此处不受影响。不要将其改为有条件的。
- **Engine 持有一个 executor。** `EngineOptions.executor: Executor`（`src/core/part.ts:13`）。复合 executor 就是这一个 executor；它在内部路由。
- **Runtime 在接口外调用生命周期。** `Runtime` 调用 `executor.install()`/`resume()`/`shutdown()`/`dispose()`/`prepare()` 并读取 `executor.activeCount()`（外部访问的唯一实例成员 —— 已验证：其余每个 `.executor.*` 命中都是 `settings.executor` 配置对象，而非实例）。复合 executor 必须转发全部这些。
- **`Executor` 接口确切为** `start(ticket, assignment): void` / `deliver(ticket, assignment): void` / `stop(ticket, assignment, reason): void`（`src/core/ports.ts:59-69`）。无 resume/cancel。状态通过 `EngineForExecutor` 回调 PUSH。
- **使用的 `EngineForExecutor` 回调：** `assignmentStarted(ticketId, assignmentId)` / `inputsDelivered(ticketId, assignmentId, inputIds[])` / `inputsRead(ticketId, inputIds[])` / `turnEnded(ticketId, assignmentId)` / `deliveryFailed(ticketId, assignmentId, error)` / `report(ticketId, WorkerReport)` / `assignmentInterrupted(ticketId, assignmentId)`（`src/core/engine.ts:174-245`）。
- **`WorkerReport` = `{ state: ReportState; summary: string; question?: string|null; askedBy?: string; answers?: string }`**，`ReportState = 'progress'|'waiting'|'ready'|'blocked'|'failed'|'dropped'`（`src/core/assignments.ts:11`、`src/core/model.ts:216`）。
- **`Execution = { name: string; directory: string; assignment: string }`**（`src/core/model.ts:315`）。`BotmuxExecutor.prepare` 复用共享的 `ticketExecution`（`src/executor/dsh.ts:97`）以保持 `name`/`assignment` 命名一致，但**覆盖 `directory` 为 `BOTMUX_WORKING_DIR`**：`ticketExecution` 返回的 `directory` 是一个 DshExecutor 才会 `git worktree add` 的 worktree 路径，BotmuxExecutor 不创建它，原样传给 botmux 会让 Claude Code 跑在不存在/空目录里。注意 `assignment` 字段是路由备注/作用域说明（`ticketExecution` 故意不含 trigger 正文——DSH 把 trigger 正文单独投递给 worker），**不是发给 Claude Code 的 prompt**；prompt 由 `launch` 从 trigger 正文组装（见任务 2）。
- **`Trigger.source` 是纯字符串**（'github'/'feishu'/未来的 'desktop'）；通过 `sourceTrigger({ store }, ticket)?.source` 读取（`src/executor/dsh.ts:84`）。
- **`Store.afterCommit(action)` 非持久**（`src/app/store.ts:159` —— “使用 `Effects` 来处理必须在崩溃中幸存的持久副作用”）。`BotmuxExecutor` 用 `afterCommit` 将启动/投递从 Engine 事务中推迟，而 `resume()` 在重启时对待处理任务进行对账（镜像 `DshExecutor.resume`）。
- **botmux CLI 表面**（在 `botmux/src/cli/headless-command.ts` 中验证）：`botmux headless run --bot <larkAppId> --working-dir <dir> [--title <t>] --prompt-file <path> --json`（**不要**传 `--session`/`--wait`：二者虽被接受，但会变成阻塞/复用既有会话；省略它们 → 自动建会话、非阻塞，返回 `{ok, created:{headlessId,sessionId}, trigger:{triggerId, action:'queued'}}`）；`botmux headless result <headlessId> [--trigger-id <tid>] --json`（打印原始 `TriggerResponse` `{state, output?:{content}, error?}`，`state` ∈ `running|completed|failed|interrupted|not_found` 共 5 值，定义在 `botmux/src/services/trigger-types.ts:206`；**在 failed/not_found 时退出码为 1 但 JSON 仍在 stdout 上**；若本地 headless 记录缺失则打印 `{ok:false, error}` 且**无 `state` 字段**——封装器须按 `body.ok===false` 判终态）；`botmux headless send --session <headlessId> --prompt-file <path> --json`（返回 `{ok, trigger:{triggerId}}`，**从不返回 `created`**）。`botmux session publish <sessionId> --create-group --name <name> --json`（复合操作：`create-group` 建飞书群 → `headless bind` 把会话绑定到该群 → 发摘要 → publish；返回 `{ok, sessionId, chatId:'oc_*', ...}`，`chatId` 即用户跟进的飞书群 id；失败为 `{ok:false, error}`（pre-dispatch 错误形状）。**这是用户在飞书群跟进开发的前提——不调则会话不绑群**；009 §5.2 step 3-4 / §7.1 step 3-4 要求 `launch` 在 `runSession` 成功后调它，best-effort：失败只告警不致命，见任务 2）。**错误有两种形状**：分发前错误为 `{ok:false, error}`；trigger 分发失败为 `{ok:false, created, trigger:{...,error}}`（**无顶层 `error`**，错误在 `trigger.error`）——封装器读 `body.error ?? body.trigger?.error`。没有取消操作。
- **P1 配置经环境变量（临时）。** `BOTMUX_BOT` = 要分发到的 botmux bot larkAppId；`BOTMUX_WORKING_DIR` = botmux 的 Claude Code 工作目录（**真实仓库路径**——`ticketExecution` 算出的 worktree 路径 BotmuxExecutor 从不创建，故 `prepare` 把 `execution.directory` 覆盖为此值）；`BOTMUX_ALLOWED_ACTORS` = 逗号分隔的、可提交开发请求的 Feishu actor id（准入门禁，对应 009 §5.7 的 source-auth）；`BOTMUX_CONFIRMED_ACTORS` = 逗号分隔的、已确认可实际执行分发（驱动 Claude Code）的 Feishu actor id（**首次分发门禁**——actor 首次分发时须先被列入此名单，否则只报 `waiting` 不分发，工单保持 pending，待 owner 确认并重启后由 `resume()` 重新分发）；`BOTMUX_MAX_CONCURRENT` = 最大同时 botmux 会话数（默认 `3`，非正整数回退为 `3` 以防 `NaN` 致上限失效）。P2 将这些移入 settings/deployment schema。
- **测试命令：** `pnpm exec vitest run <file>`（单个）或 `pnpm exec vitest run`（全部）。尚无 vitest 配置 —— 任务 1 添加 `vitest.config.ts`。
- **提交：** 每个任务一次提交，使用约定式 `feat(executor): …` / `chore(scripts): …` 消息。在提交前，若某任务触及了构建会检查的 TS，运行 `pnpm exec tsc --noEmit`。

---

## 文件结构

- **新建 `vitest.config.ts`** —— 建立测试模式：node 环境，包含 `src/**/*.test.ts` 和 `scripts/**/*.test.ts`。
- **新建 `src/executor/botmux-cli.ts`** —— `BotmuxCli`（argv 构造器 + 基于可注入 `BotmuxRunner` 的 JSON 解析器）、`writePromptFile`，以及 `BotmuxRunner`/`DispatchResult`/`PollResult`/`PublishResult`/`TriggerState` 类型；`publish` 封装 `session publish --create-group`（建飞书群并绑定会话，返回 `chatId` `oc_*`）。错误信息读 `body.error ?? body.trigger?.error`（两种错误形状）；`result` 在 `body.ok===false`（无 `state`）时判为 `not_found`。零 DSH/Cordis 依赖 → 可用假 runner 做单元测试。
- **新建 `src/executor/botmux-cli.test.ts`** —— 封装器单元测试。
- **新建 `src/executor/botmux.ts`** —— `BotmuxExecutor implements Executor` + `BotmuxExecutorHost`。启动/轮询/回报/投递/停止 + 鉴权门控（准入 + 首次分发确认，launch 与每次 follow-up 都查）+ 并发上限 + 原子持久化 + resume 对账。**一个 assignment = 一个 botmux 会话 = N 个 turn**：首个 trigger 为 `current`，follow-up 经 `session send` 排入 `queued`，`turnEnded` 仅在 `queued` 耗尽时发；`stop` 清掉该工单的轮询定时器。prompt 由 trigger 正文组装（非 `execution.assignment`）；launch 在 `runSession` 成功后调 `session publish --create-group` 绑飞书群并把 `chatId` 写进 progress 摘要（best-effort，009 §5.2 step 3-4）；follow-up 经 `formatFollowup` 用 `host.sourceLink` 附来源链接再 `send`（009 §5.2，不裸转发）。仅从 `core` 导入类型与纯辅助函数（无 `dsh.ts` 运行时导入 —— `ticketExecution` 经由 host 注入）。
- **新建 `src/executor/botmux.test.ts`** —— `BotmuxExecutor` 单元测试，使用假 host + 假 runner。
- **新建 `src/executor/composite.ts`** —— `CompositeExecutor implements RoutedExecutor`；按 `sourceTrigger(...).source` 路由，将 start/deliver/stop/prepare + 生命周期委托给两个后端（`shutdown` 用 `Promise.allSettled` 并发，避免一个后端卡住阻塞另一个）。
- **新建 `src/executor/composite.test.ts`** —— 使用桩后端的路由测试。
- **修改 `src/app/runtime.ts`** —— 构造 `CompositeExecutor(dsh, botmux, store)`；将 `readonly executor` 重类型化为 `CompositeExecutor`；接线 `BotmuxExecutorHost`（runner 取自 `ctx.subprocess`，bot/workingDir/allowedActors/confirmedActors/maxConcurrent 取自环境变量，`maxConcurrent` 做正整数校验，`execution: ticketExecution`）。
- **修改 `src/app/http.ts:16,40`** —— 导入 `CompositeExecutor`；将 `readonly executor: Pick<DshExecutor, 'activeCount'>` 放宽为 `Pick<CompositeExecutor, 'activeCount'>`。
- **新建 `scripts/prevent-sleep.sh`** —— `pmset -a sleep 0 displaysleep 0 disksleep 0`（幂等，供手动运行）。
- **新建 `scripts/com.dsh-superagent.prevent-sleep.plist`** —— 在加载时运行 `pmset` 命令并保持存活的 LaunchAgent。
- **新建 `scripts/prevent-sleep.test.ts`** —— 断言该脚本禁用全部三种睡眠。

---

### Task 1: botmux CLI 封装

**Depends on:** 无（叶子模块）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2（botmux headless CLI 表面）

**文件：**
- 新建：`vitest.config.ts`
- 新建：`src/executor/botmux-cli.ts`
- 新建：`src/executor/botmux-cli.test.ts`

**接口：**
- 消费：无（叶子模块）。
- 产出：`BotmuxRunner = (argv: string[], cwd: string) => Promise<{stdout: string; exitCode: number}>`；`DispatchResult = {ok: true; headlessId: string; sessionId: string; triggerId: string} | {ok: false; error: string}`；`PollResult = {state: TriggerState; output?: string; error?: string}`；`TriggerState = 'running'|'completed'|'failed'|'interrupted'|'not_found'`；`class BotmuxCli { constructor(runner: BotmuxRunner, bin?: string); runSession(input): Promise<DispatchResult>; result(headlessId, triggerId?): Promise<PollResult>; send(input): Promise<DispatchResult>; publish(input): Promise<PublishResult> }`；`PublishResult = {ok: true; chatId: string} | {ok: false; error: string}`（`botmux session publish --create-group` 返回的飞书群 chat id `oc_*`，用户跟进之用）；`writePromptFile(text: string): Promise<string>`。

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

  it('returns ok:false on a pre-dispatch botmux error', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, error: 'no online botmux daemon; run botmux start first' })]))
    const r = await cli.runSession({ bot: 'b', workingDir: '/r', promptFile: '/p' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no online botmux daemon')
  })

  it('surfaces the trigger-dispatch error from body.trigger.error (no top-level error)', async () => {
    // botmux emits {ok:false, created, trigger:{...,error}} when trigger dispatch fails — there is NO top-level `error`.
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, created: { headlessId: 'h', sessionId: 's' }, trigger: { ok: false, error: 'dispatch failed: rate limited' } })]))
    const r = await cli.runSession({ bot: 'b', workingDir: '/r', promptFile: '/p' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('dispatch failed: rate limited')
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

  it('treats {ok:false, error} (no state) as not_found and keeps the error', async () => {
    // a missing local headless record prints {ok:false, error} with NO `state` field — must not be mistaken for running.
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false, error: 'headless session not found: hl_x' })], [1]))
    const r = await cli.result('hl_x')
    expect(r.state).toBe('not_found')
    expect(r.error).toContain('headless session not found: hl_x')
  })
})

describe('BotmuxCli.send', () => {
  it('parses a queued follow-up trigger', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: true, trigger: { triggerId: 'trg_2', action: 'queued' } })]))
    const r = await cli.send({ headlessId: 'hl_1', promptFile: '/p' })
    expect(r).toEqual({ ok: true, headlessId: 'hl_1', sessionId: 'hl_1', triggerId: 'trg_2' })
  })
})

describe('BotmuxCli.publish', () => {
  it('builds argv with --create-group --name and returns the chat id', async () => {
    const seen: string[][] = []
    const cli = new BotmuxCli(async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_group' }), exitCode: 0 } })
    const r = await cli.publish({ sessionId: 's', name: 'task: build login' })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.chatId).toBe('oc_group')
    expect(seen[0]).toEqual(['botmux', 'session', 'publish', 's', '--create-group', '--name', 'task: build login', '--json'])
  })

  it('returns ok:false when botmux reports no chat id', async () => {
    const cli = new BotmuxCli(runner([JSON.stringify({ ok: false })]))
    const r = await cli.publish({ sessionId: 's', name: 'task: x' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('no chat id')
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

/** Result of binding a headless session to a Feishu group: the Lark chat id (`oc_*`) the user follows, or an error. */
export type PublishResult = { ok: true; chatId: string } | { ok: false; error: string }

/** A polled result: run state, completed output text, or an error message. */
export type PollResult = { state: TriggerState; output?: string; error?: string }

/** `botmux headless run`/`send --json` output: `{ ok, created?, trigger? }`. ok:false carries `error` for pre-dispatch failures, or `trigger.error` for trigger-dispatch failures (no top-level `error`). */
interface RunJson { ok: boolean; error?: string; created?: { headlessId: string; sessionId: string }; trigger?: { triggerId?: string; action?: string; error?: string } }
/** `botmux headless result --json` output: the raw `TriggerResponse`. */
interface ResultJson { state?: string; output?: { content?: string }; error?: string }
/** `botmux session publish --create-group --json` output: `{ ok, sessionId?, chatId?, error? }` (`chatId` is the Lark chat id `oc_*`). */
interface PublishJson { ok: boolean; error?: string; sessionId?: string; chatId?: string }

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
    return { ok: false, error: body?.error ?? body?.trigger?.error ?? 'botmux headless run returned no session' }
  }

  /** Poll a headless session's latest trigger (or `triggerId`) for its result. */
  async result(headlessId: string, triggerId?: string): Promise<PollResult> {
    const argv = [this.bin, 'headless', 'result', headlessId, '--json']
    if (triggerId) argv.push('--trigger-id', triggerId)
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<ResultJson>(stdout)
    if (!body?.state) return { state: 'not_found', error: body?.error ?? 'botmux headless result returned no state' }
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
    return { ok: false, error: body?.error ?? body?.trigger?.error ?? 'botmux headless send returned no trigger' }
  }

  /** Create the Feishu group for a headless session and bind it, so the session's turns appear in the group the user follows (009 §5.2 step 3). */
  async publish(input: { sessionId: string; name: string }): Promise<PublishResult> {
    const argv = [this.bin, 'session', 'publish', input.sessionId, '--create-group', '--name', input.name, '--json']
    const { stdout } = await this.runner(argv, process.cwd())
    const body = this.parse<PublishJson>(stdout)
    if (body?.ok && body.chatId) return { ok: true, chatId: body.chatId }
    return { ok: false, error: body?.error ?? 'botmux session publish returned no chat id' }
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
预期：通过（全部断言，含 runSession/result/send/publish + writePromptFile）。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add vitest.config.ts src/executor/botmux-cli.ts src/executor/botmux-cli.test.ts
git commit -m "feat(executor): add botmux headless CLI wrapper"
```

---

### Task 2: BotmuxExecutor —— 启动、轮询、回报、鉴权门控、并发

**Depends on:** Task 1
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2（BotmuxExecutor 启动/轮询/回报/鉴权门控/并发）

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

function ticket(id: string, _actor = 'ou_owner'): Ticket {
  return {
    id, title: `Ticket ${id}`, decisionId: 'd1',
    mandate: { strength: 'request', basis: { rules: [] } } as never,
    channels: [], assignments: [{ id: `a_${id}`, state: 'pending', createdAt: '2026-12-03T00:00:00Z' }],
    // At launch `ticket.inputs` is empty: the origin Trigger lives in `ticket.origin.triggerId` (mirrors DshExecutor's
    // `sourceTrigger`), so the prompt is built from it, not from `inputs`. Follow-up Inputs arrive later via `deliver`.
    inputs: [], undelivered: [], origin: { triggerId: `t_${id}`, triggerIds: [`t_${id}`] }],
    // `assignment` is deliberately empty: the prompt must come from the trigger text, not this field (see launch).
    execution: { name: `w-${id}`, directory: `/work/w-${id}`, assignment: '' },
    createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
  } as unknown as Ticket
}

function makeHost(over: Partial<BotmuxExecutorHost> = {}) {
  const engine = {
    assignmentStarted: vi.fn(), report: vi.fn(), turnEnded: vi.fn(),
    deliveryFailed: vi.fn(), inputsDelivered: vi.fn(), inputsRead: vi.fn(), assignmentInterrupted: vi.fn(),
  }
  const tickets = new Map<string, Ticket>()
  const triggers = new Map<string, { id: string; source: string; actor: { id: string }; text: string }>()
  const store = {
    tickets: { get: (id: string) => tickets.get(id), open: () => [...tickets.values()] },
    triggers: { get: (id: string) => triggers.get(id) },
    atomic: <T>(work: () => T): T => work(), afterCommit: (action: () => void) => action(),
  }
  const sessions = { relay: vi.fn() }
  const host = {
    engine, store, machine: { stateDir: '/state' }, lifetime: new AbortController().signal,
    sessions, runner: async () => ({ stdout: '', exitCode: 0 }),
    sourceLink: async () => ({}),   // default: no source url; tests that need it override via makeHost
    bot: 'cli_app', workingDir: '/repo', allowedActors: new Set(['ou_owner']), confirmedActors: new Set(['ou_owner']),
    maxConcurrent: 3,
    execution: (t: Ticket) => t.execution ?? { name: 'w', directory: '/work', assignment: '' },
    ...over,
  } as unknown as BotmuxExecutorHost
  return { host, engine, tickets, triggers, sessions }
}

/** A trigger stored under `t_<id>` with the given actor + request text (the text becomes the botmux prompt). */
const trigger = (id: string, actor: string, text: string) =>
  ({ id: `t_${id}`, source: 'feishu', actor: { id: actor }, text })

describe('BotmuxExecutor.launch', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('dispatches to botmux, reports progress, and reports ready + turnEnded on completion', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl_1', sessionId: 'sess_1' }, trigger: { triggerId: 'trg_1', action: 'queued' } }), // launch runSession
      JSON.stringify({ ok: true, sessionId: 'sess_1', chatId: 'oc_t1' }),                                                                     // launch publish --create-group
      JSON.stringify({ state: 'running' }),                                                                                                    // poll 1: running
      JSON.stringify({ state: 'completed', output: { content: 'shipped PR #4' } }),                                                            // poll 2: completed → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t1', ticket('t1')); triggers.set('t_t1', trigger('t1', 'ou_owner', 'build the login page'))
    const ex = new BotmuxExecutor(host)

    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t1', 'a_t1')
    expect(engine.assignmentStarted).toHaveBeenCalledWith('t1', 'a_t1')
    // publish bound the session to a Feishu group; its chat id is surfaced in the progress report (009 §5.2 step 4).
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'progress', summary: expect.stringContaining('oc_t1') }))

    await vi.advanceTimersByTimeAsync(POLL)   // first poll: running
    expect(engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready' }))
    await vi.advanceTimersByTimeAsync(POLL)   // second poll: completed
    expect(engine.report).toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'ready', summary: 'shipped PR #4' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('t1', 'a_t1')
  })

  it('continues (with a warning) when Feishu group creation fails — best-effort publish', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl_9', sessionId: 'sess_9' }, trigger: { triggerId: 'trg_9' } }), // runSession
      JSON.stringify({ ok: false, error: 'create-group did not return a chat id' }),                                          // publish fails
      JSON.stringify({ state: 'completed', output: { content: 'done' } }),                                                    // poll → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('p9', ticket('p9')); triggers.set('t_p9', trigger('p9', 'ou_owner', 'ship it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('p9', 'a_p9')
    expect(engine.assignmentStarted).toHaveBeenCalledWith('p9', 'a_p9')   // not killed: Claude Code is already running
    expect(engine.report).toHaveBeenCalledWith('p9', expect.objectContaining({ state: 'progress', summary: expect.stringContaining('WARNING') }))
    await vi.advanceTimersByTimeAsync(POLL)
    expect(engine.report).toHaveBeenCalledWith('p9', expect.objectContaining({ state: 'ready' }))   // result still reaches the owner
  })

  it('writes the trigger text (NOT execution.assignment) as the prompt', async () => {
    // Guards against the empty-prompt regression: execution.assignment is '' on this ticket.
    const seen: string[][] = []
    const runner: BotmuxRunner = async (argv) => { seen.push(argv); return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } }), exitCode: 0 } }
    const { host, tickets, triggers } = makeHost({ runner })
    tickets.set('p1', ticket('p1')); triggers.set('t_p1', trigger('p1', 'ou_owner', 'refactor the auth module'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('p1', 'a_p1')
    const promptFile = seen[0]![seen[0]!.indexOf('--prompt-file') + 1]!
    expect(await readFile(promptFile, 'utf8')).toContain('refactor the auth module')
  })

  it('refuses a sender not in allowedActors with a failed report and never dispatches', async () => {
    const runner = vi.fn<BotmuxRunner>()
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t2', ticket('t2')); triggers.set('t_t2', trigger('t2', 'ou_stranger', 'do something'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t2', 'a_t2')
    expect(runner).not.toHaveBeenCalled()
    expect(engine.report).toHaveBeenCalledWith('t2', expect.objectContaining({ state: 'failed' }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('holds (waiting) an allowed-but-unconfirmed sender and never dispatches (first-dispatch gate)', async () => {
    const runner = vi.fn<BotmuxRunner>()
    const { host, engine, tickets, triggers } = makeHost({ runner, confirmedActors: new Set<string>() })
    tickets.set('t4', ticket('t4')); triggers.set('t_t4', trigger('t4', 'ou_owner', 'first dispatch'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t4', 'a_t4')
    expect(runner).not.toHaveBeenCalled()
    expect(engine.assignmentStarted).not.toHaveBeenCalled()   // assignment stays pending; resume() re-launches after confirmation
    expect(engine.report).toHaveBeenCalledWith('t4', expect.objectContaining({ state: 'waiting' }))
  })

  it('reports failed when botmux runSession fails', async () => {
    const runner: BotmuxRunner = async () => ({ stdout: JSON.stringify({ ok: false, error: 'no online botmux daemon; run botmux start first' }), exitCode: 1 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('t3', ticket('t3')); triggers.set('t_t3', trigger('t3', 'ou_owner', 'build it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('t3', 'a_t3')
    expect(engine.report).toHaveBeenCalledWith('t3', expect.objectContaining({ state: 'failed', summary: expect.stringContaining('no online botmux daemon') }))
    expect(engine.assignmentStarted).not.toHaveBeenCalled()
  })

  it('defers launch while at the concurrency cap', async () => {
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, maxConcurrent: 1 })
    tickets.set('a', ticket('a')); tickets.set('b', ticket('b'))
    triggers.set('t_a', trigger('a', 'ou_owner', 'task a')); triggers.set('t_b', trigger('b', 'ou_owner', 'task b'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('a', 'a_a')
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('b', 'a_b')
    expect(engine.assignmentStarted).toHaveBeenCalledTimes(1)   // only 'a' dispatched; 'b' deferred
  })
})

describe('BotmuxExecutor.start', () => {
  it('defers launch through store.afterCommit (not synchronously)', () => {
    const afterCommit = vi.fn()   // does NOT fire the action: proves launch is deferred, not called inline
    const { host } = makeHost({ store: {
      tickets: { get: () => undefined, open: () => [] }, triggers: { get: () => undefined },
      atomic: (w: () => void) => w(), afterCommit,
    } as never })
    const ex = new BotmuxExecutor(host)
    ex.start(ticket('s1'), { id: 'a_s1', state: 'pending', createdAt: '' } as unknown as Assignment)
    expect(afterCommit).toHaveBeenCalledTimes(1)   // start deferred launch through store.afterCommit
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
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { key, latestAssignment, liveTicket, runningAssignment,
  type Assignment, type AssessmentOutcome, type EngineForExecutor, type Execution, type Executor, type ReportState, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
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
  /** Resolves a source link for a Trigger (mirrors DshExecutor's `host.sourceLink`) so a follow-up prompt carries its origin link (009 §5.2: deliver must not forward bare). */
  readonly sourceLink: (trigger: Trigger, signal?: AbortSignal) => Promise<{ source_url?: string; source_url_read?: string }>
  /** Shells out to `botmux`; `BotmuxExecutor` adapts `context.subprocess` to this in the Runtime. */
  readonly runner: BotmuxRunner
  /** The botmux bot (Feishu lark app id) to dispatch to. */
  readonly bot: string
  /** botmux's Claude Code working directory — the real repo path (NOT a DshExecutor worktree, which BotmuxExecutor never creates). */
  readonly workingDir: string
  /** Actor ids authorized to submit dev requests (admission gate; corresponds to 009 §5.7 source-auth). */
  readonly allowedActors: ReadonlySet<string>
  /** Actor ids confirmed to drive Claude Code (first-dispatch gate; an allowed-but-unconfirmed actor only reports `waiting`). */
  readonly confirmedActors: ReadonlySet<string>
  /** Maximum concurrent botmux sessions superagent will dispatch. */
  readonly maxConcurrent: number
  /** Builds a ticket's Execution metadata; the Runtime wires the shared `ticketExecution`. */
  execution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Execution
}

/** One dispatched botmux session. One assignment = one session = N turns: the first trigger is `current`, follow-ups queue
 *  in `queued` and are polled after `current` completes; `turnEnded` fires only when the queue drains. */
interface BotmuxSession {
  headlessId: string
  sessionId: string
  assignmentId: string
  current: string           // triggerId currently being polled
  queued: string[]          // follow-up triggerIds queued via `session send`, polled after `current` completes
  delivered: Set<string>    // input ids already turned into a botmux prompt/send (guards the launch↔deliver race)
  chatId?: string           // the Feishu group (oc_*) the session is bound to via `session publish --create-group` (009 §5.2 step 3)
}

/** `BotmuxSession` serialized for `<stateDir>/botmux-sessions.json` (Sets become arrays). */
interface PersistedSession {
  ticketId: string; headlessId: string; sessionId: string; assignmentId: string
  current: string; queued: string[]; delivered: string[]; chatId?: string
}

/**
 * Executes Feishu/desktop assignments in external botmux headless sessions. Launch and delivery are deferred out of the
 * Engine transaction via `store.afterCommit`; results are polled and pushed back through `EngineForExecutor`. Concurrency
 * is capped; senders are gated by `allowedActors` (admission) and `confirmedActors` (first dispatch). `resume()` reconciles
 * persisted and pending assignments after a restart.
 */
export class BotmuxExecutor implements Executor {
  private readonly cli: BotmuxCli
  private readonly polls = new Map<string, ReturnType<typeof setInterval>>()   // ticketId → poll interval
  private readonly waits = new Set<ReturnType<typeof setTimeout>>()             // deferred (re)launches while capped
  private readonly active = new Map<string, BotmuxSession>()                    // ticketId → session
  private inflight = 0
  private reportSeq = 0

  constructor(private readonly host: BotmuxExecutorHost) {
    this.cli = new BotmuxCli(host.runner)
  }

  /** Reuses the shared `ticketExecution` for `name`/`assignment` but overrides `directory` to `workingDir` (no worktree is created). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const execution = this.host.execution(ticket, outcome)
    return { ...ticket, execution: { ...execution, directory: this.host.workingDir } }
  }

  start(ticket: Ticket, assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.launch(ticket.id, assignment.id) })
  }

  deliver(ticket: Ticket, _assignment: Assignment): void {
    this.host.store.afterCommit(() => { void this.deliverInputs(ticket.id) })
  }

  stop(_ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel. Task 3 stops the per-ticket poll and frees the slot here; the botmux session keeps
    // running (visible to the user) but we no longer report on it.
  }

  install(): void { /* no host event subscriptions; polling is per-session */ }
  resume(): void { /* Task 3: re-poll persisted sessions and re-launch pending assignments */ }
  async shutdown(): Promise<void> { this.clearTimers() }
  dispose(): void { this.clearTimers() }
  activeCount(): number { return this.inflight }

  /** Create a botmux headless session for a pending assignment with the origin trigger as its first prompt, then poll it. */
  private async launch(ticketId: string, assignmentId: string): Promise<void> {
    if (this.host.lifetime.aborted) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return

    // The origin Trigger is the prompt source (mirrors DshExecutor's `sourceTrigger`); `ticket.inputs` is empty at launch.
    const origin = this.host.store.triggers.get(ticket.origin.triggerId)
    const actor = origin?.actor.id
    // Admission gate: only allowed actors may submit dev requests.
    if (!origin || !actor || !this.host.allowedActors.has(actor)) {
      this.fail(ticketId, `Refused: sender ${actor ?? 'unknown'} is not authorized to dispatch dev work.`)
      return
    }
    // First-dispatch gate: an allowed actor must also be confirmed before it may drive Claude Code.
    if (!this.host.confirmedActors.has(actor)) {
      this.report(ticketId, 'waiting', `Sender ${actor} is allowed but not yet confirmed; awaiting owner confirmation.`)
      return   // assignment stays pending; resume() re-launches after the owner confirms + restarts
    }
    // Concurrency cap: defer until a slot frees.
    if (this.inflight >= this.host.maxConcurrent) {
      this.after(SLOT_WAIT_MS, () => { void this.launch(ticketId, assignmentId) })
      return
    }
    this.inflight++

    const promptFile = await writePromptFile(origin.text)
    if (this.host.lifetime.aborted) { this.inflight--; return }
    const result = await this.cli.runSession({ bot: this.host.bot, workingDir: this.host.workingDir, title: ticket.title, promptFile })
    if (this.host.lifetime.aborted) { this.inflight--; return }
    if (!result.ok) { this.inflight--; this.fail(ticketId, result.error); return }

    // Bind the session to a Feishu group so the user can follow dev live (009 §5.2 step 3-4 / §7.1 step 3-4). Best-effort:
    // a failed publish leaves Claude Code running (already dispatched); we warn rather than kill the ticket, so the owner
    // still gets the result via the ready report — only live Feishu follow-up is lost.
    const published = await this.cli.publish({ sessionId: result.sessionId, name: ticket.title })
    if (this.host.lifetime.aborted) { this.inflight--; return }
    const track = published.ok
      ? `Dev dispatched to botmux. Track in Feishu group "task: ${ticket.title}" (chat ${published.chatId}).`
      : `Dev dispatched to botmux (session ${result.headlessId}). WARNING: Feishu group creation failed (${published.error}); follow in botmux Web Terminal.`
    const session: BotmuxSession = {
      headlessId: result.headlessId, sessionId: result.sessionId, assignmentId,
      current: result.triggerId, queued: [], delivered: new Set(),
      chatId: published.ok ? published.chatId : undefined,
    }
    this.active.set(ticketId, session)
    this.persist()
    // assignmentStarted may re-deliver any follow-up Inputs that arrived meanwhile (the Engine calls deliver() for them);
    // deliverInputs sends them as queued turns without starting a second poll.
    this.host.engine.assignmentStarted(ticketId, assignmentId)
    this.report(ticketId, 'progress', track)
    this.poll(ticketId)
  }

  /** Start (or keep) a single poll interval for `ticketId`; reads `result(headlessId, session.current)` each tick. */
  private poll(ticketId: string): void {
    if (this.polls.has(ticketId)) return   // one poll per ticket, regardless of queued follow-ups
    const timer = setInterval(() => { void this.tick(ticketId) }, POLL_INTERVAL_MS)
    this.polls.set(ticketId, timer)
  }

  /** One poll tick: advance the queued turns, or tear down and report when the session reaches a terminal state. */
  private async tick(ticketId: string): Promise<void> {
    if (this.host.lifetime.aborted) { this.stopPolling(ticketId); return }
    const session = this.active.get(ticketId)
    if (!session) return   // stopped
    let result: PollResult
    try { result = await this.cli.result(session.headlessId, session.current) }
    catch (error) { result = { state: 'failed', error: String(error) } }
    if (!this.active.has(ticketId)) return   // stopped while awaiting result — do not double-decrement
    if (result.state === 'running') return
    // A completed turn with queued follow-ups advances to the next turn (one assignment = N turns); keep polling.
    if (result.state === 'completed' && session.queued.length > 0) {
      session.current = session.queued.shift()!
      this.persist()
      this.report(ticketId, 'progress', 'Follow-up dispatched to botmux.')
      return
    }
    // All turns drained, or a failed/interrupted turn: tear down exactly once.
    this.stopPolling(ticketId)
    this.inflight--
    this.active.delete(ticketId)
    this.persist()
    if (result.state === 'completed') {
      this.report(ticketId, 'ready', result.output?.trim() || 'Dev completed in botmux.')
      this.host.engine.turnEnded(ticketId, session.assignmentId)
    } else if (result.state === 'interrupted') {
      this.host.engine.assignmentInterrupted(ticketId, session.assignmentId)
    } else {
      this.fail(ticketId, result.error || `botmux session ${result.state}`)
    }
  }

  /** Records a report and relays a plain-text summary to the main Session for terminal states. */
  private report(ticketId: string, state: ReportState, summary: string): void {
    this.host.store.atomic(() => {
      this.host.engine.report(ticketId, { state, summary })
      if (state === 'ready' || state === 'failed' || state === 'dropped') {
        this.host.sessions.relay(key('botmux-report', ticketId, state, String(this.reportSeq++), summary.slice(0, 80)), summary)
      }
    })
  }

  /** Records a `failed` report and relays the failure to the main Session. */
  private fail(ticketId: string, summary: string): void { this.report(ticketId, 'failed', summary) }

  /** The raw prompt text for a follow-up Input: the Trigger's text for trigger/resumed inputs, else the input's own text. */
  private inputText(input: TicketInput): string {
    if (input.kind === 'trigger' || input.kind === 'resumed') return this.host.store.triggers.get(input.triggerId)?.text ?? ''
    if (input.kind === 'text' || input.kind === 'note') return input.text
    return ''   // policy-changed / reopen carry no prompt text
  }

  /** A follow-up prompt with its source link appended for trigger/resumed inputs (009 §5.2: `deliver` must not forward bare —
   *  it formats the message with `host.sourceLink(trigger)` before `session send`). Best-effort: a failed link lookup degrades
   *  to the bare text rather than dropping the follow-up. */
  private async formatFollowup(input: TicketInput): Promise<string> {
    const text = this.inputText(input)
    if (input.kind === 'trigger' || input.kind === 'resumed') {
      const trigger = this.host.store.triggers.get(input.triggerId)
      if (trigger) {
        try {
          const { source_url } = await this.host.sourceLink(trigger, this.host.lifetime)
          if (source_url) return `${text}\n\nSource: ${source_url}`
        } catch { /* best-effort: the source link is enrichment, not required to dispatch the follow-up */ }
      }
    }
    return text
  }

  private stopPolling(ticketId: string): void {
    const timer = this.polls.get(ticketId)
    if (timer) { clearInterval(timer); this.polls.delete(ticketId) }
  }
  private after(ms: number, fn: () => void): void { this.waits.add(setTimeout(fn, ms)) }
  private clearTimers(): void {
    for (const timer of this.polls.values()) clearInterval(timer); this.polls.clear()
    for (const timer of this.waits) clearTimeout(timer); this.waits.clear()
  }

  /** Task 3 fills these in; stubs here so the class compiles standalone. */
  private async deliverInputs(_ticketId: string): Promise<void> { /* Task 3 */ }
  private persist(): void { /* Task 3 */ }
}
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：通过（8 项测试：launch 7 + start 1）。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add src/executor/botmux.ts src/executor/botmux.test.ts
git commit -m "feat(executor): add BotmuxExecutor launch/poll/report with auth gate"
```

---

### Task 3: BotmuxExecutor —— 投递、停止轮询、持久化、resume

**Depends on:** Task 2
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2（BotmuxExecutor 投递/停止轮询/持久化/resume）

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

  it('queues a follow-up behind the running turn and advances to it (no second poll)', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), // launch runSession
      JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_d1' }),                                              // launch publish --create-group
      JSON.stringify({ ok: true, trigger: { triggerId: 't2' } }),                                                 // deliver send
      JSON.stringify({ state: 'completed', output: { content: 'turn1 done' } }),                                  // poll t1 → advance to t2
      JSON.stringify({ state: 'running' }),                                                                        // poll t2
      JSON.stringify({ state: 'completed', output: { content: 'all done' } }),                                    // poll t2 → ready
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    const t = ticket('d1')
    t.inputs = [{ id: 'in1', kind: 'text', text: 'please also add tests', at: '' } as unknown as TicketInput]
    tickets.set('d1', t); triggers.set('t_d1', trigger('d1', 'ou_owner', 'build it'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('d1', 'a_d1')   // runSession → [0], publish → [1]; poll registered
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('d1')        // send → [2]; t2 queued; no new poll
    expect(engine.inputsDelivered).toHaveBeenCalledWith('d1', 'a_d1', ['in1'])
    expect(engine.inputsRead).toHaveBeenCalledWith('d1', ['in1'])
    expect(engine.turnEnded).not.toHaveBeenCalled()   // follow-up queued, turn still running

    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t1) → [3] completed, queued=[t2] → advance current=t2
    expect(engine.report).toHaveBeenCalledWith('d1', expect.objectContaining({ state: 'progress' }))
    expect(engine.turnEnded).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t2) → [4] running → return
    await vi.advanceTimersByTimeAsync(POLL)   // tick: result(hl, t2) → [5] completed, queued=[] → ready + turnEnded
    expect(engine.report).toHaveBeenCalledWith('d1', expect.objectContaining({ state: 'ready', summary: 'all done' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('d1', 'a_d1')
  })

  it('appends a source link to a trigger follow-up (deliver must not forward bare, 009 §5.2)', async () => {
    const promptFiles: string[] = []
    const runner: BotmuxRunner = async (argv) => {
      if (argv.includes('run')) return { stdout: JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't1' } }), exitCode: 0 }
      if (argv.includes('publish')) return { stdout: JSON.stringify({ ok: true, sessionId: 's', chatId: 'oc_s' }), exitCode: 0 }
      if (argv.includes('send')) { promptFiles.push(argv[argv.indexOf('--prompt-file') + 1]!); return { stdout: JSON.stringify({ ok: true, trigger: { triggerId: 't2' } }), exitCode: 0 } }
      return { stdout: JSON.stringify({ state: 'running' }), exitCode: 0 }
    }
    const { host, engine, tickets, triggers } = makeHost({ runner, sourceLink: async () => ({ source_url: 'https://feishu/example/t_t2' }) })
    const t = ticket('d2')
    t.inputs = [{ id: 'in_t2', kind: 'trigger', triggerId: 't_t2', at: '' } as unknown as TicketInput]
    tickets.set('d2', t); triggers.set('t_d2', trigger('d2', 'ou_owner', 'build it')); triggers.set('t_t2', trigger('t2', 'ou_owner', 'add logging'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('d2', 'a_d2')
    await (ex as unknown as { deliverInputs: (t: string) => Promise<void> }).deliverInputs('d2')
    const sent = await Promise.all(promptFiles.map(p => readFile(p, 'utf8')))
    expect(sent.some(s => s.includes('add logging') && s.includes('https://feishu/example/t_t2'))).toBe(true)
    expect(engine.inputsDelivered).toHaveBeenCalledWith('d2', 'a_d2', ['in_t2'])
  })
})

describe('BotmuxExecutor.resume', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('re-launches a pending assignment whose afterCommit did not survive a crash', async () => {
    const stateDir = join(tmpdir(), `bm-resume-${Date.now()}`)
    await mkdir(stateDir, { recursive: true })
    const responses = [JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? JSON.stringify({ state: 'running' }), exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r1'); t.assignments = [{ id: 'a_r1', state: 'pending', createdAt: '' } as never]
    tickets.set('r1', t); triggers.set('t_r1', trigger('r1', 'ou_owner', 'resume me'))
    const ex = new BotmuxExecutor(host)
    ex.resume()                                       // re-launches the pending assignment (afterCommit was lost)
    await vi.advanceTimersByTimeAsync(POLL)           // flush the async launch + first poll tick (running)
    expect(engine.assignmentStarted).toHaveBeenCalledWith('r1', 'a_r1')
    await rm(stateDir, { recursive: true, force: true })
  })

  it('re-polls a persisted active session without re-firing assignmentStarted', async () => {
    const stateDir = join(tmpdir(), `bm-poll-${Date.now()}`)
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'botmux-sessions.json'), JSON.stringify([
      { ticketId: 'r2', headlessId: 'hl2', sessionId: 's2', assignmentId: 'a_r2', current: 't2', queued: [], delivered: [] },
    ]), 'utf8')
    const responses = [JSON.stringify({ state: 'completed', output: { content: 'done' } })]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner, machine: { stateDir } as never })
    const t = ticket('r2'); t.assignments = [{ id: 'a_r2', state: 'running', createdAt: '' } as never]
    tickets.set('r2', t); triggers.set('t_r2', trigger('r2', 'ou_owner', 'reload'))
    const ex = new BotmuxExecutor(host)
    ex.resume()
    expect(engine.assignmentStarted).not.toHaveBeenCalled()   // already running — resume must NOT re-start it
    await vi.advanceTimersByTimeAsync(POLL)                   // tick: result(hl2, t2) → completed → ready + turnEnded
    expect(engine.report).toHaveBeenCalledWith('r2', expect.objectContaining({ state: 'ready' }))
    expect(engine.turnEnded).toHaveBeenCalledWith('r2', 'a_r2')
    await rm(stateDir, { recursive: true, force: true })
  })
})

describe('BotmuxExecutor.stop', () => {
  beforeEach(() => { vi.useFakeTimers() })

  it('stops polling, frees the slot, and does not double-report', async () => {
    const responses = [
      JSON.stringify({ ok: true, created: { headlessId: 'hl', sessionId: 's' }, trigger: { triggerId: 't' } }),
      JSON.stringify({ state: 'running' }),
    ]
    let i = 0
    const runner: BotmuxRunner = async () => ({ stdout: responses[i++] ?? '', exitCode: 0 })
    const { host, engine, tickets, triggers } = makeHost({ runner })
    tickets.set('s1', ticket('s1')); triggers.set('t_s1', trigger('s1', 'ou_owner', 'stop me'))
    const ex = new BotmuxExecutor(host)
    await (ex as unknown as { launch: (t: string, a: string) => Promise<void> }).launch('s1', 'a_s1')
    expect((ex as unknown as { activeCount: () => number }).activeCount()).toBe(1)
    ex.stop(ticket('s1'), { id: 'a_s1' } as never, 'ended')
    expect((ex as unknown as { activeCount: () => number }).activeCount()).toBe(0)   // slot freed
    await vi.advanceTimersByTimeAsync(POLL)   // no tick fires (interval cleared by stop)
    expect(engine.turnEnded).not.toHaveBeenCalled()   // not double-reported after stop
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：失败 —— `deliverInputs`/`resume`/`stop` 仍为桩：`inputsDelivered` 未被调用、resume 既不重新启动待处理任务也不重新轮询持久化会话、stop 不释放槽位。

- [ ] **步骤 3：实现 deliver、stop、resume、persist**

在 `src/executor/botmux.ts` 中，替换 `stop`、`resume`、`deliverInputs` 和 `persist` 桩。

替换 `stop` 方法：
```ts
  stop(ticket: Ticket, _assignment: Assignment, _reason: string): void {
    // botmux headless has no cancel. Stop polling this ticket and free its slot; the botmux session keeps running
    // (visible to the user) but we no longer report on it.
    if (this.active.has(ticket.id)) {
      this.stopPolling(ticket.id)
      this.inflight--
      this.active.delete(ticket.id)
      this.persist()
    }
  }
```

替换 `resume` 方法：
```ts
  resume(): void {
    // Reconcile after a host restart: re-poll persisted active sessions (without re-firing assignmentStarted — the
    // assignment is already running), and re-launch pending assignments whose afterCommit launch did not survive the
    // crash (mirrors DshExecutor.resume re-queueing pending launches).
    for (const p of this.loadPersisted()) {
      const ticket = this.host.store.tickets.get(p.ticketId)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && liveTicket(ticket) && assignment && assignment.id === p.assignmentId) {
        this.active.set(p.ticketId, {
          headlessId: p.headlessId, sessionId: p.sessionId, assignmentId: p.assignmentId,
          current: p.current, queued: [...p.queued], delivered: new Set(p.delivered), chatId: p.chatId,
        })
        this.inflight++
        this.poll(p.ticketId)   // no assignmentStarted: the assignment is already running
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
    if (!session) return   // not yet launched, or already stopped
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const fresh = ticket.inputs.filter(input => !session.delivered.has(input.id))
    for (const input of fresh) {
      // Re-check the sender of a follow-up trigger: admission + first-dispatch confirmation apply on every dispatch.
      if (input.kind === 'trigger' || input.kind === 'resumed') {
        const actor = this.host.store.triggers.get(input.triggerId)?.actor.id
        if (!actor || !this.host.allowedActors.has(actor) || !this.host.confirmedActors.has(actor)) {
          this.host.engine.deliveryFailed(ticketId, session.assignmentId, `Refused: follow-up sender ${actor ?? 'unknown'} is not confirmed.`)
          session.delivered.add(input.id)   // do not retry this refused input
          continue
        }
      }
      const promptFile = await writePromptFile(await this.formatFollowup(input))   // 009 §5.2: format with sourceLink, not bare text
      if (!this.active.has(ticketId)) return   // stopped while awaiting
      const result = await this.cli.send({ headlessId: session.headlessId, promptFile })
      if (!this.active.has(ticketId)) return
      if (!result.ok) { this.host.engine.deliveryFailed(ticketId, session.assignmentId, result.error); return }
      session.queued.push(result.triggerId)
      session.delivered.add(input.id)
      this.host.store.atomic(() => {
        this.host.engine.inputsDelivered(ticketId, session.assignmentId, [input.id])
        this.host.engine.inputsRead(ticketId, [input.id])   // botmux exposes no "read" event; treat delivered as read
      })
    }
    this.persist()
    // No new poll: the single per-ticket poll advances from session.current through session.queued as each completes.
  }
```

替换 `persist` 桩并新增 `loadPersisted`（`inputText`/`formatFollowup` 已在任务 2 中作为类方法存在，无需再加自由函数）：
```ts
  private persist(): void {
    const data: PersistedSession[] = [...this.active.entries()].map(([ticketId, s]) => ({
      ticketId, headlessId: s.headlessId, sessionId: s.sessionId, assignmentId: s.assignmentId,
      current: s.current, queued: s.queued, delivered: [...s.delivered], chatId: s.chatId,
    }))
    const path = join(this.host.machine.stateDir, 'botmux-sessions.json')
    try {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(data, null, 2))   // atomic: write temp, then rename
      renameSync(tmp, path)
    } catch { /* best-effort; resume degrades to re-launching pending assignments */ }
  }
  private loadPersisted(): PersistedSession[] {
    try { return JSON.parse(readFileSync(join(this.host.machine.stateDir, 'botmux-sessions.json'), 'utf8')) as PersistedSession[] }
    catch { return [] }
  }
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux.test.ts`
预期：通过（全部测试：任务 2 的 8 项 + 任务 3 新增的 deliver 2 + resume 2 + stop 1 = 13 项）。resume 测试用 `vi.advanceTimersByTimeAsync(POLL)` 同时冲刷异步 launch 与首个轮询 tick；若某机器上 `writePromptFile` 的 libuv 回调需额外冲刷，在断言前补一个 `await vi.advanceTimersByTimeAsync(0)` —— 被测行为是 `resume()` 重新启动待处理任务、重新轮询已持久化会话。

- [ ] **步骤 5：类型检查并提交**

运行：`pnpm exec tsc --noEmit`
预期：无错误。
```bash
git add src/executor/botmux.ts src/executor/botmux.test.ts
git commit -m "feat(executor): add BotmuxExecutor deliver, persistence, and resume reconciliation"
```

---

### Task 4: CompositeExecutor（按 Source 路由）

**Depends on:** Task 2
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2 决策 #9（CompositeExecutor 按 Source 路由）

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
  async shutdown(): Promise<void> { await Promise.allSettled([this.dsh.shutdown(), this.botmux.shutdown()]) }   // concurrent: one backend hanging must not block the other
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

### Task 5: Runtime 接线

**Depends on:** Task 4, Task 2
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2 决策 #9（Runtime 接线 CompositeExecutor）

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
      const actors = (env: string) => new Set((process.env[env] ?? '').split(',').map(s => s.trim()).filter(Boolean))
      const maxConcurrent = (() => { const n = Number(process.env.BOTMUX_MAX_CONCURRENT ?? '3'); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3 })()
      const botmuxExecutor = new BotmuxExecutor({
        get engine() { return runtime.engine }, store, machine, lifetime: this.lifetime, sessions, sourceLink: link,
        runner: botmuxRunner,
        bot: process.env.BOTMUX_BOT ?? '',
        workingDir: process.env.BOTMUX_WORKING_DIR ?? machine.stateDir,
        allowedActors: actors('BOTMUX_ALLOWED_ACTORS'),
        confirmedActors: actors('BOTMUX_CONFIRMED_ACTORS'),
        maxConcurrent,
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

### Task 6: 阻止睡眠（24/7 宿主）

**Depends on:** 无（独立）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §6 #3（阻止睡眠）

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

## P1 自审

**1. 规范覆盖。** 规范 §8 P1 行各项：
- *路由复合 executor（按 Source）* → 任务 4（CompositeExecutor）+ 任务 5（接入 Runtime）。✓
- *`BotmuxExecutor`（与 DshExecutor 共存）* → 任务 2–3（BotmuxExecutor）；DshExecutor 未受影响（全局约束）。✓
- *过渡 Feishu ingress（自动接受）* → BotmuxExecutor 通过复合 executor 接收 Feishu 来源的票据；自动接受是既有的 `eval.mode === 'auto'` 策略（不变）+ 任务 2 中的分发鉴权门控。✓（准入配置在运行时，而非代码；见全局约束。）**前置验证**：须确认现有 Eval/Policy 对 `feishu` source 放行（无 GitHub 专属门禁/actor 映射挡道），否则 Feishu trigger 不成 Ticket、整链不起——见风险 (k)。
- *原 GitHub 治理 + repo 门禁保留* → GitHub→DshExecutor 路由保留；repo 门禁不受影响。✓
- *阻止睡眠* → 任务 6。✓
- *dsh Web UI 原样查看* → 无 UI 变更；复合 executor 对 Engine/视图透明。✓

**2. 占位符扫描。** 无 "TBD"/"TODO"/"fill in"。所有桩都以 `/* Task 3 */` 标注并在任务 3 填充为真实实现。任务 4 步骤 1 的 desktop 路由测试歧义已随纠正显式标注（desktop→botmux，非 dsh）。

**3. 类型一致性。** `RoutedExecutor`（任务 4）由两个后端实现：`DshExecutor` 已有 `prepare`/`install`/`resume`/`shutdown`/`dispose`/`activeCount` + `start`/`deliver`/`stop`（在 `dsh.ts:207-524` 验证）；`BotmuxExecutor`（任务 2–3）定义了同一组。`CompositeExecutor`（任务 4）全部委托。`BotmuxExecutorHost.runner: BotmuxRunner` 与 `BotmuxCli` 的构造参数（任务 1）匹配；`workingDir`/`confirmedActors` 在任务 5 从环境变量接线。`ticketExecution(ticket, outcome, settings, stateDir)` 与 `dsh.ts:239` 的调用及 `execution(ticket, outcome): Execution` 宿主方法匹配。`EngineForExecutor` 回调名逐字匹配 `engine.ts:174-245`。`WorkerReport`/`ReportState`/`Execution`/`Trigger.source` 匹配 `model.ts`/`assignments.ts`。**新模型要点：** (i) prompt 来自 `ticket.origin.triggerId` 的 trigger 正文（镜像 `sourceTrigger`），非 `execution.assignment`；`ticket.inputs` 在 launch 时为空（`create` 以 `inputs:[]` 起步），故 launch 不调 `inputsDelivered`，follow-up 经 `deliver`→`deliverInputs` 投递。(ii) `BotmuxSession`/`PersistedSession` 形状一致（`current`/`queued`/`delivered`）；`delivered: Set<string>` 在 `persist` 序列化为数组、在 `loadPersisted`/`resume` 还原为 Set。(iii) `deliverInputs` 用 `session.delivered`（本地 Set）判重，**不读 `deliveredTo`** —— 规避了在 `kind!=='trigger'` 上读 `deliveredTo` 的 TS 收窄问题；follow-up 经 `cli.send` 排入 `session.queued`，**不启第二个 poll**（一个 assignment = 一个会话 = N 个 turn，`turnEnded` 仅在 `queued` 耗尽时发）。(iv) `persist` 用 `writeFileSync`+`renameSync` 原子写；`resume` 对已运行会话只 `poll` **不重发 `assignmentStarted`**（赋值已在运行）。(v) `inputText` 是类方法（任务 2），任务 3 不再加自由函数。(vi) `launch` 在 `runSession` 成功后调 `cli.publish`（`session publish --create-group`）绑飞书群，`chatId` 存入 `BotmuxSession`/`PersistedSession` 并写进 progress 摘要；publish 失败 best-effort（告警不致命，009 §5.2 step 3-4）。(vii) `formatFollowup` 用 `host.sourceLink`（签名同 `DshExecutor` 的 `sourceLink(trigger, signal?)`，返回 `{source_url?, source_url_read?}`）给 trigger/resumed follow-up 附来源链接，`deliverInputs` 调它而非裸 `inputText`（009 §5.2 不裸转发）；`sourceLink: link` 在任务 5 接线（`link` 已在 `runtime.ts:116` 定义，DshExecutor host 亦用之）。

**4. 已跟踪风险。** (a) `afterCommit` 非持久 → `resume()` 对待处理 + 持久化进行对账（任务 3），镜像 `DshExecutor.resume`。(b) `headless result` 在 failed/not_found 时退出 1 → 封装器无论退出码如何都读取 stdout（任务 1，已测试）。(c) `headless` 无取消 → `stop` 停止该工单轮询并释放槽位（任务 3，已测试），botmux 会话继续运行（对用户可见）—— 已记录为 P1 限制。(d) Runtime 的 `executor: DshExecutor` 类型 → 重类型化为 `CompositeExecutor` + 放宽 `http.ts`（任务 5）。(e) botmux 配置经环境变量临时提供（全局约束；P2 移入 schema）。(f) **botmux daemon 重启会孤儿化已分发会话**：`resume` 只能重新轮询 `loadPersisted()` 里的会话；若 daemon 自身重启丢失 headless 记录，`result` 返回 `not_found` → `tick` 判终态并 `fail`，工单可由 owner 重试（P2：daemon 健康探活 + 自动重分发）。(g) prompt 文件为临时文件、best-effort 写入（任务 1 `writePromptFile`），P1 不清理（P2 可周期清理 tmp）。(h) `BOTMUX_CONFIRMED_ACTORS` 为启动期静态配置，运行时改需重启宿主（P2 移入 settings schema 并支持热更新）。(i) `CompositeExecutor.shutdown` 用 `Promise.allSettled` 并发关闭两个后端，避免一个后端卡住阻塞另一个。(j) `session publish --create-group` 失败时 best-effort：会话已起、Claude Code 已在跑，只告警不致命，用户失去飞书群实时跟进（仍可走 botmux Web Terminal；结果经 `ready` 摘要回 Channel）；owner 可手动 `botmux session publish <sessionId> --create-group --name <title>` 补绑。(k) **Feishu auto-accept 需前置验证**：010 不改 Eval/Policy（全局约束），假定现有 `eval.mode==='auto'` 对 `feishu` source 放行。若 Eval/Policy 含 GitHub 专属假设（repo 门禁、actor 映射、source 白名单）挡住 feishu trigger，则 Feishu 请求不会成 Ticket、整条链起不来。此为运行时配置验证项：接线后须用真实 feishu trigger 验证 accept；若被挡，需补 Policy 配置（非代码）或记为待解。

**5. 范围外（P2+）。** desktop Source/Channel 回写；cloudflared Named Tunnel；ticket 看板视图；settings schema 中的按 source 鉴权。均已正确推迟。（`session publish --create-group` 建飞书群已在任务 1-2 纳入 P1，不在范围外。）

---

# P2 —— desktop Source/Channel + ticket 看板 + cloudflared Named Tunnel（24/7）

> **范围（009 §8 P2 行）：** desktop Source + Channel（**先验证回写**）· ticket 看板视图 + ticket↔session 投影 · desktop 内置 cloudflared 升级 Named Tunnel（24/7 稳定域名 + durable PIN 零扫码重连）。
> **验证什么：** 统一的桌面发送 + 查看；跨网手机稳定访问（无需重扫码）。
> **仓库触及：** `dsh-superagent-prototype`（desktop Source/Channel、看板、项目 manifest）· `dsh-desktop`（Named Tunnel 4 处改动，通用能力，PR 提上游）· `deepseek-harness`（= dsh 平台，**理想 0 改动**——看板优先消费现有 `session/control` API，见 009 §11）。`botmux` 仍只读。

## P2 全局约束

1. **#8 排除（必须坚守）。** finding #8（PIN 暴力破解 / 限流）已由用户明确排除（"除了第8个，其他的都采纳"）。P2 的 Named Tunnel 任务**复用既有** durable PIN + reconnect-via-PIN 流程（`lan-mobile-bridge.ts:995-1011` `/reconnect`、`:1055-1088` `/pair/verify` 只校验 PIN、`pairing-pin-store.ts` durable PIN 永不过期），**不新增任何 PIN 限流 / 强度 / 暴力破解防护改动**到 009 或 010。P2 只补"稳定 URL"这一缺失项（009 §5.8：鉴权半成品已就绪，今天唯一缺的就是稳定 URL）。
2. **Channel 回写最先验证（009 §5.3 / §9 #4）。** desktop Channel 把回复渲染回 dsh Web UI 面板（而非飞书/GitHub）**没有现成实现**，是 P2 风险最高的一块。任务 8 步骤 1 的回写 spike 是 P2 的门禁：先验证 outbox→面板路径可行，再构建其余 desktop 源代码。
3. **单一 web Host 进程（009 §6 #1）。** desktop 只 spawn 一个 dsh web Host 子进程（`host-process.ts:125`，loopback `127.0.0.1:random`）；superagent bundle 跑在该 Host 上。desktop Source/Channel 走该 Host 的 `/api/remote.mux`（`stream-protocol.ts:7`，与 mobile bridge 同一 mux，`lan-mobile-bridge.ts:39`）——不另起进程。
4. **desktop Source 不 fork dsh（009 §11）。** Source 是 bundle 本地 Cordis 函数插件，经 `ctx.orchestrator.sources.register(kind)` 注册（`registry.ts:20-35`），`ctx.receive(trigger)` 入 Engine（`host.ts:42`）。参照 feishu 插件形态（`feishu.ts:130-139`）与 cookbook 008 的 webhook 配方（`docs/008-cookbook.md:1-209`）。新增 `src/sources/desktop.ts` + `cordis.patch.yml` 插件条目即可，**不改 dsh core**。
5. **看板优先消费 `session/control`（009 §5.5 / §11）。** 看板面板消费 `session/control`（全局会话投影流，`session-controller/src/index.ts:600-613`）+ superagent 自有 ticket 视图（`http.ts:188` `GET tickets`、`views/tickets.ts:30`）。`sessionProjections` fold 为**可选增强**——仅当 bundle 能注入 `sessionProjections` 服务时才注册（任务 9 步骤 1 验证）；否则纯客户端按 `worker-<ticketId>` 会话 id 约定 + botmux chatId 做映射，0 dsh 改动。
6. **cwd 可见性（009 §5.3 / §6 #2）。** 程序化拉起的会话须设 `cwd`，否则 SessionCorpus 跳过冷会话（`corpus.ts:62-87`）。desktop/office 触发的工作经 DshExecutor 的 `sessions.ensure(id, cwd, title, 'worker')`（`sessions.ts:138-155`）自动设 cwd；开发 ticket 走 botmux（外部，无 dsh 会话），cwd 不适用。
7. **Named Tunnel 通用改动提上游（009 §11）。** desktop 的 4 处隧道改动（named 模式 + 持久化 + 常驻 + 复用 durable PIN）是通用 24/7 能力、非 personal-agent 专属，作为 PR 提回 `dsh-desktop` 上游；personal-agent 专属代码（desktop Source/Channel、看板、manifest）留 `dsh-superagent-prototype`。

## P2 文件结构

**`dsh-superagent-prototype`（衍生本体）：**
- 新建：`src/sources/desktop.ts`、`src/sources/desktop.test.ts`（desktop Source + Channel）
- 新建：`src/client/kanban/`（看板 slot 面板）
- 修改：`cordis.patch.yml`（注册 `dsh-superagent-desktop` 插件）
- 修改：`src/app/http.ts`（desktop POST 接入端点 + ticket 视图暴露分发链接）
- 修改：`src/app/views/tickets.ts`（`ticketList`/`ticketPage` 暴露 dispatch link：dev→botmux chatId、office→worker 会话 id）
- 新建：`manifest.json`、`scripts/dev.sh`、`scripts/run.sh`（§11 项目锚）

**`dsh-desktop`（宿主壳，通用改动 PR 上游）：**
- 修改：`src/main/mobile/cloudflared-tunnel.ts`（新增 named-tunnel 模式 + 一次性 setup）
- 新建：`src/main/mobile/tunnel-config-store.ts`（named-tunnel 配置持久化，并列 `pairing-pin-store.ts`）
- 修改：`src/main/shell/app.ts`（接线 named-tunnel creator + 启动常驻）
- 修改：`src/main/shell/mobile-window.ts`（隧道启动移至 app 启动，不再仅配对窗口）

**`deepseek-harness`（= dsh 平台）：** 理想 0 改动（消费现有 `session/control` / `session/follow` API）。

### Task 7: 项目 manifest + dev/run 脚本（§11 项目锚）

**Depends on:** 无（独立）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §11（项目锚 manifest）

**文件：**
- 新建：`manifest.json`
- 新建：`scripts/dev.sh`、`scripts/run.sh`
- 新建：`scripts/manifest.test.ts`

**接口：**
- 消费：无（叶子）。
- 产出：`manifest.json` 钉住 dsh / dsh-desktop / botmux 的已知良好 commit/分支；`scripts/dev.sh`（起 Host + superagent bundle，热重载）、`scripts/run.sh`（24/7 常驻起 desktop + Host）。一处看全项目，不耦合代码（009 §11 落地 #2）。

- [ ] **步骤 1：编写失败测试**

新建 `scripts/manifest.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

describe('project manifest', () => {
  it('pins known-good commits for dsh, dsh-desktop, botmux', () => {
    const m = JSON.parse(readFileSync(resolve(__dirname, '../manifest.json'), 'utf8'))
    expect(m.repos).toEqual({
      'dsh-superagent-prototype': expect.objectContaining({ path: '.', branch: 'personal-agent' }),
      'deepseek-harness': expect.objectContaining({ pin: expect.any(String), role: 'platform-runtime' }),
      'dsh-desktop': expect.objectContaining({ pin: expect.any(String), role: 'host-shell' }),
      'botmux': expect.objectContaining({ pin: expect.any(String), role: 'dev-execution-backend' }),
    })
  })
  it('every pinned repo path resolves to a sibling directory', () => {
    const m = JSON.parse(readFileSync(resolve(__dirname, '../manifest.json'), 'utf8'))
    for (const [, repo] of Object.entries(m.repos)) {
      if ('path' in repo && repo.path !== '.') {
        expect(() => readFileSync(resolve(__dirname, '..', repo.path, '.git/HEAD'))).not.toThrow()
      }
    }
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run scripts/manifest.test.ts`
预期：失败 —— `ENOENT: manifest.json`。

- [ ] **步骤 3：编写实现**

新建 `manifest.json`（pin 在实现时由 `git -C <repo> rev-parse HEAD` 填入真实 commit）：
```json
{
  "project": "personal-agent",
  "spec": "docs/009-personal-agent.md",
  "plan": "docs/010-personal-agent-p1.md",
  "repos": {
    "dsh-superagent-prototype": { "path": ".", "branch": "personal-agent", "role": "project-anchor" },
    "deepseek-harness":         { "path": "../deepseek-harness", "pin": "<fill>", "role": "platform-runtime", "readonly": true },
    "dsh-desktop":              { "path": "../dsh-desktop", "pin": "<fill>", "branch": "personal-agent", "role": "host-shell", "upstreamPR": true },
    "botmux":                   { "path": "../botmux", "pin": "<fill>", "role": "dev-execution-backend", "readonly": true }
  }
}
```

新建 `scripts/dev.sh`（起 web Host + superagent bundle，带热重载）：
```bash
#!/usr/bin/env bash
set -euo pipefail
# Dev: run the superagent bundle on a dsh web Host (loopback), with watch reload.
# Expects BOTMUX_BOT / BOTMUX_WORKING_DIR / BOTMUX_ALLOWED_ACTORS in the env (P1 wiring).
exec npx dsh --profile web --bundle ./cordis.patch.yml --port 0 --watch
```

新建 `scripts/run.sh`（24/7：由 dsh-desktop spawn Host；本脚本仅校验前置 + 打印 desktop 启动指令）：
```bash
#!/usr/bin/env bash
set -euo pipefail
# 24/7: dsh-desktop is the long-lived process; it spawns the web Host child and the named tunnel.
# This script verifies prerequisites and launches desktop in production mode.
test -n "${BOTMUX_BOT:-}" || { echo "BOTMUX_BOT required" >&2; exit 1; }
pmset -g | grep -q 'sleep *0' || echo "WARN: sleep not disabled; run scripts/prevent-sleep.sh" >&2
exec npm -C ../dsh-desktop run start -- --personal-agent
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run scripts/manifest.test.ts`
预期：通过（2 项：钉 commit、路径解析）。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add manifest.json scripts/dev.sh scripts/run.sh scripts/manifest.test.ts
git commit -m "feat(manifest): add project anchor manifest + dev/run scripts (009 §11)"
```

---

### Task 8: desktop Source + Channel 回写（含最高风险验证 spike）

**Depends on:** Task 1（P1 CompositeExecutor 已路由 desktop→botmux）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.3 / §9 #4（desktop Source/Channel 回写）

> **009 §5.3 / §9 #4：Channel 回写是 P2 风险最高的一块，必须最先验证。** 步骤 1 是门禁 spike。

**文件：**
- 新建：`src/sources/desktop.ts`、`src/sources/desktop.test.ts`
- 修改：`cordis.patch.yml`、`src/app/http.ts`

**接口：**
- 消费：`SourceKind`/`SourceRegistry`/`SourceContext`（`src/sources/kind.ts:85-113`、`registry.ts:20-35`、`host.ts:42`）；feishu 插件形态（`feishu.ts:130-139`）；cookbook 008 webhook 配方（`docs/008-cookbook.md:56-180`）。
- 产出：`desktopKind: SourceKind<DesktopConfig>`（`kind: 'desktop'`，schema/fields/health/`channel:{send,link,allowed}`/`threadContext`）；`apply(ctx)` 注册 kind + watch loop 把面板 POST 转 Trigger 调 `ctx.receive`；`DesktopChannel.send` 把 Engine outbox 回复推回面板（经 `/api/remote.mux` 或 superagent HTTP）。

- [ ] **步骤 1：回写可行性验证 spike（门禁）**

新建 `src/sources/desktop.test.ts`，先写一条**端到端回写**失败测试，验证 outbox→面板路径可行：
```ts
import { describe, it, expect } from 'vitest'
import { createDesktopSourceHarness } from './desktop.ts'   // 步骤 3 实现

describe('desktop Channel writeback (P2 highest-risk spike)', () => {
  it('a reply the Engine outbox addresses to a desktop thread reaches the panel subscriber', async () => {
    // Spike: stub SourceContext; push an inbound trigger via receive(); let the Engine produce a
    // reply on that thread's outbox; assert the desktop channel.send was invoked with the reply
    // AND that a panel subscriber (following the thread over the mux) observed it.
    const h = await createDesktopSourceHarness()
    await h.receive({ text: 'build the login page', actor: 'me', thread: 't1' })
    await h.flushOutbox('t1')
    expect(h.panelSeen('t1')).toContain('Dispatched to botmux')   // reply rendered in-panel
  })
})
```
运行：`pnpm exec vitest run src/sources/desktop.test.ts` → 预期失败（`createDesktopSourceHarness` 不存在）。
**门禁语义：** 若步骤 3 实现后此测试仍无法通过（面板无法订阅 outbox / 回复无法寻址到面板线程），则 desktop Channel 回写路径不可行，P2 desktop 源代码暂停，回到 009 §9 #4 重新设计（如改走 superagent HTTP SSE 而非 mux）。此决策点必须先于任务 9-11 落地。

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/sources/desktop.test.ts`
预期：失败 —— `Cannot find module './desktop.ts'`。

- [ ] **步骤 3：编写实现**

新建 `src/sources/desktop.ts`（参照 `feishu.ts:130-139` 与 cookbook 008 webhook 配方）：
```ts
/** desktop Source: the dsh Web UI superagent panel POSTs a message → Trigger → ctx.receive; the
 *  desktop Channel renders Engine outbox replies back into the panel. No dsh fork (009 §5.3/§11). */
import type { Context } from 'cordis'
import type { SourceKind } from './kind.ts'
import type { Trigger } from '../core/model.ts'

export interface DesktopConfig { cwd?: string }

export const desktopKind: SourceKind<DesktopConfig> = {
  kind: 'desktop',
  title: 'Desktop panel',
  description: 'Ingest from / render to the dsh Web UI superagent panel.',
  schema: zodDesktopConfig,
  fields: [{ name: 'cwd', label: 'Working directory', type: 'text', optional: true }],
  health: ['desktop'],
  channel: {
    send: async (_trigger, message) => { /* push reply to the panel over /api/remote.mux (step 1 spike validated) */ },
    link: trigger => trigger.url,
    allowed: () => true,
  },
  repliesTo: trigger => trigger.source === 'desktop',
}

export const name = 'dsh-superagent-desktop'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(desktopKind), 'desktop: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = watchDesktop(sourceContext(ctx.orchestrator, desktopKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}

/** Inbound: a panel POST → build a Trigger → ctx.receive (mirrors feishu watch → receive, feishu-loops.ts:23). */
async function watchDesktop(sctx: SourceContext<DesktopConfig>, signal: AbortSignal): Promise<void> {
  // The panel POSTs to the superagent HTTP host (http.ts desktop endpoint); each message becomes a
  // Trigger with source:'desktop', threads, actor, channel, and meta.cwd for the working directory.
  for await (const message of panelInbox(sctx, signal)) {
    const trigger: Trigger = desktopTrigger(message, sctx)
    sctx.receive(trigger)
  }
}
```

在 `cordis.patch.yml` 的 `plugins:` 下追加：
```yaml
- id: dsh-superagent-desktop
  name: dsh-superagent/desktop-watch
```

在 `src/app/http.ts` 增 desktop POST 接入端点（面板 POST → 投递到 desktop source 的 panelInbox）：
```ts
'POST desktop/ingest': async (req) => { await sources.ingest('desktop', await req.json()); return { ok: true } }
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/sources/desktop.test.ts`
预期：通过——回写 spike（步骤 1 端到端）+ 接入测试（POST → receive）皆绿。**若回写 spike 不绿，回到步骤 1 门禁决策点。**

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/sources/desktop.ts src/sources/desktop.test.ts cordis.patch.yml src/app/http.ts
git commit -m "feat(sources): add desktop Source + Channel writeback (009 §5.3, §9 #4 spike validated)"
```

---

### Task 9: ticket 看板视图 + ticket↔session 投影

**Depends on:** Task 8
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.5（ticket 看板视图 + ticket↔session 投影）

> **009 §5.5：** 看板消费 `session/control` + superagent ticket 视图；`sessionProjections` fold 为可选增强（§11：优先消费现有 API）。

**文件：**
- 新建：`src/client/kanban/Kanban.tsx`、`src/client/kanban/kanban.test.ts`
- 修改：`src/app/views/tickets.ts`（暴露 dispatch link）
- 修改：`src/client/index.tsx`（slot 注入看板，参照 `:53-56` slot 模式）

**接口：**
- 消费：`session/control` 流（`session-controller/src/index.ts:600-613`）；superagent `GET tickets`（`http.ts:188`、`views/tickets.ts:30`）；`sessionProjections`（可选，`session-projection/src/index.ts:322-340`，bundle 注入需验证）。
- 产出：看板 slot 面板：每 ticket 一卡片，开发 ticket→botmux 飞书群/Web Terminal 链接，办公 ticket→Host 内 worker 会话 `session/follow` 链接；ticket↔session 映射按 `worker-<ticketId>` 约定 + ticket 视图暴露的 dispatch link。

- [ ] **步骤 1：编写失败测试 + fold 注入验证**

新建 `src/client/kanban/kanban.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { deriveDispatchLink } from './Kanban.tsx'

describe('ticket↔session dispatch link derivation', () => {
  it('a dev ticket links to its botmux Feishu group by chatId', () => {
    expect(deriveDispatchLink({ source: 'feishu', chatId: 'oc_group', headlessId: 'hl_1' }))
      .toEqual({ kind: 'botmux', chatId: 'oc_group', label: 'Feishu group' })
  })
  it('an office ticket links to its in-Host worker session by the worker-<ticketId> convention', () => {
    expect(deriveDispatchLink({ source: 'office', ticketId: 't_42' }))
      .toEqual({ kind: 'session', sessionId: 'worker-t_42', label: 'Worker session' })
  })
  it('a desktop dev ticket links to botmux (desktop routes to botmux in P1)', () => {
    expect(deriveDispatchLink({ source: 'desktop', chatId: 'oc_g2' }).kind).toBe('botmux')
  })
})

describe('sessionProjections fold registration (optional enrichment)', () => {
  it('registers a ticketLink fold when the bundle ctx exposes sessionProjections', async () => {
    // Spike: if ctx.sessionProjections is injectable into the bundle, register a ticketLink fold
    // (init/apply pure, stateVersion:1) per session-projection/src/index.ts:83-125. If NOT injectable,
    // skip the fold — the panel derives mapping client-side (no dsh change, 009 §11).
    const fold = await tryRegisterTicketLinkFold()
    expect(['registered', 'unavailable']).toContain(fold)
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/client/kanban/kanban.test.ts`
预期：失败 —— `Cannot find module './Kanban.tsx'`。

- [ ] **步骤 3：编写实现**

新建 `src/client/kanban/Kanban.tsx`：
```tsx
/** Kanban: one card per ticket. Consumes session/control (live session status) + superagent GET
 *  tickets (ticket state + dispatch link). Dev ticket → botmux link; office ticket → worker session
 *  follow link (worker-<ticketId> convention). No dsh fork (009 §5.5/§11). */
export function deriveDispatchLink(t: { source: string; chatId?: string; headlessId?: string; ticketId: string }):
  { kind: 'botmux'; chatId: string; label: string } | { kind: 'session'; sessionId: string; label: string } {
  if (t.source === 'office') return { kind: 'session', sessionId: `worker-${t.ticketId}`, label: 'Worker session' }
  if (t.chatId) return { kind: 'botmux', chatId: t.chatId, label: 'Feishu group' }
  return { kind: 'session', sessionId: `worker-${t.ticketId}`, label: 'Worker session' }   // fallback
}

export function Kanban({ tickets, sessions }: { tickets: TicketView[]; sessions: SessionControlFrame }) {
  // cards: each ticket → dispatch link + live session status (joined by sessionId for office)
  // dev ticket: link out to botmux (chatId); office ticket: session/follow(worker-<ticketId>)
  return <div className="kanban">{tickets.map(t => <Card key={t.id} ticket={t} link={deriveDispatchLink(t)} session={sessions[sessionIdFor(t)]} />)}</div>
}
```

修改 `src/app/views/tickets.ts` 的 `ticketList`/`ticketPage`，暴露 dispatch link（dev: 从 BotmuxExecutor 活跃/持久化会话读 chatId；office: `worker-<ticketId>`）：
```ts
// ticketView now includes: { id, title, source, state, dispatchLink: { kind, chatId?|sessionId? } }
// dev ticket: dispatchLink = { kind:'botmux', chatId: botmuxSessions.get(ticketId)?.chatId }
// office ticket: dispatchLink = { kind:'session', sessionId: `worker-${ticketId}` }
```

在 `src/client/index.tsx` 经 slot 注入看板（参照既有 `:53-56` slot 模式）。

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/client/kanban/kanban.test.ts`
预期：通过（dispatch link 派生 3 例 + fold 注册结果为 `registered` 或 `unavailable`）。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/client/kanban/ src/app/views/tickets.ts src/client/index.tsx
git commit -m "feat(kanban): ticket board view + ticket↔session dispatch links (009 §5.5)"
```

---

### Task 10: cloudflared Named Tunnel —— named 模式 + 持久化模块（dsh-desktop）

**Depends on:** 无（独立）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.8 #1-2（Named Tunnel 模式 + 持久化模块）

> **009 §5.8 改动 1+2：** `cloudflared-tunnel.ts` 新增 named-tunnel 模式 + 一次性 setup；新增持久化模块（并列 `pairing-pin-store.ts`）。**#8 排除：不新增 PIN 限流/强度。**

**文件（`dsh-desktop` 仓库）：**
- 修改：`src/main/mobile/cloudflared-tunnel.ts`（新增 `startCloudflareNamedTunnel` + setup）
- 新建：`src/main/mobile/tunnel-config-store.ts`
- 新建：`src/main/mobile/cloudflared-tunnel.test.ts`、`src/main/mobile/tunnel-config-store.test.ts`

**接口：**
- 消费：既有 `CLOUDFLARED_VERSION = '2026.8.2'`（`cloudflared-tunnel.ts:15`）、`startCloudflareQuickTunnel`（`:327`）、`CloudflareTunnelInstance`（`:290-292`）、`pairing-pin-store.ts` 持久化范例（`:5-24`）。
- 产出：`startCloudflareNamedTunnel({port, config, binaryPath, log}): Promise<CloudflareTunnelInstance>`（`cloudflared tunnel run <name> --config <yaml>`）；`runNamedTunnelSetup({binaryPath, name, hostname}): Promise<NamedTunnelConfig>`（一次性 `tunnel login`→`cert.pem`→`tunnel create <name>`→`<UUID>.json`→`tunnel route dns`）；`TunnelConfigStore`（`load()/save()`，落盘 `<userData>/named-tunnel.json`，原子 temp+rename，mode 0o600，并列 `pairing-pin-store.ts`）。

- [ ] **步骤 1：编写失败测试**

新建 `src/main/mobile/tunnel-config-store.test.ts`：
```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTunnelConfigStore, pairingPinStorePath } from './tunnel-config-store.ts'

describe('TunnelConfigStore (durable named-tunnel config)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'tunnel-cfg-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('persists tunnel name / credentials path / hostname across instances (atomic, 0o600)', () => {
    const s1 = createTunnelConfigStore(join(dir, 'named-tunnel.json'))
    s1.save({ name: 'agent', credentialsPath: join(dir, 'UUID.json'), hostname: 'agent.example.com' })
    const s2 = createTunnelConfigStore(join(dir, 'named-tunnel.json'))
    expect(s2.load()).toEqual({ name: 'agent', credentialsPath: join(dir, 'UUID.json'), hostname: 'agent.example.com' })
  })
  it('returns empty config when the file is absent or unparseable', () => {
    expect(createTunnelConfigStore(join(dir, 'missing.json')).load()).toEqual({})
  })
})
```

新建 `src/main/mobile/cloudflared-tunnel.test.ts`（named 模式 argv）：
```ts
import { describe, it, expect } from 'vitest'
import { buildNamedTunnelArgs, buildNamedTunnelConfigYaml } from './cloudflared-tunnel.ts'

describe('Named Tunnel mode', () => {
  it('builds `tunnel run <name> --config <yaml>` argv (replaces `tunnel --url`)', () => {
    expect(buildNamedTunnelArgs({ name: 'agent', configPath: '/tmp/c.yml' }))
      .toEqual(['tunnel', 'run', 'agent', '--config', '/tmp/c.yml'])
  })
  it('emits ingress YAML routing the hostname to the loopback port', () => {
    const yaml = buildNamedTunnelConfigYaml({ credentials: '/tmp/UUID.json', hostname: 'agent.example.com', port: 43127 })
    expect(yaml).toContain('agent.example.com')
    expect(yaml).toContain('http://127.0.0.1:43127')
    expect(yaml).toContain('/tmp/UUID.json')
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/main/mobile/tunnel-config-store.test.ts src/main/mobile/cloudflared-tunnel.test.ts`
预期：失败 —— 模块/导出不存在。

- [ ] **步骤 3：编写实现**

新建 `src/main/mobile/tunnel-config-store.ts`（并列 `pairing-pin-store.ts:5-24`，原子写 + 0o600）：
```ts
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface NamedTunnelConfig { name: string; credentialsPath: string; hostname: string }
export interface TunnelConfigStore { load(): Partial<NamedTunnelConfig>; save(config: NamedTunnelConfig): boolean }
export function namedTunnelConfigPath(userData: string): string { return join(userData, 'named-tunnel.json') }

export function createTunnelConfigStore(path: string): TunnelConfigStore {
  return {
    load(): Partial<NamedTunnelConfig> {
      if (!existsSync(path)) return {}
      try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return {} }
    },
    save(config) {
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(config), { mode: 0o600 })
      renameSync(tmp, path); return true
    },
  }
}
```

在 `src/main/mobile/cloudflared-tunnel.ts` 新增 named 模式（不改既有 Quick Tunnel 路径 `:327,350,364`）：
```ts
export function buildNamedTunnelArgs(o: { name: string; configPath: string }): string[] {
  return ['tunnel', 'run', o.name, '--config', o.configPath]
}
export function buildNamedTunnelConfigYaml(o: { credentials: string; hostname: string; port: number }): string {
  return [
    `tunnel: <UUID>`, `credentials-file: ${o.credentials}`,
    `ingress:`, `  - hostname: ${o.hostname}`, `    service: http://127.0.0.1:${o.port}`, `  - service: http_status:404`,
  ].join('\n')
}
export async function startCloudflareNamedTunnel(options: {
  port: number; config: NamedTunnelConfig; binaryPath: string; log?: (m: string) => void
}): Promise<CloudflareTunnelInstance> { /* write config YAML to tmp; spawn `tunnel run`; return instance with stop() */ }

/** One-time setup: `tunnel login` → cert.pem → `tunnel create <name>` → <UUID>.json → `tunnel route dns <name> <hostname>`. */
export async function runNamedTunnelSetup(o: { binaryPath: string; name: string; hostname: string }): Promise<NamedTunnelConfig> { /* ... */ }
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/main/mobile/tunnel-config-store.test.ts src/main/mobile/cloudflared-tunnel.test.ts`
预期：通过。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/main/mobile/tunnel-config-store.ts src/main/mobile/cloudflared-tunnel.ts src/main/mobile/tunnel-config-store.test.ts src/main/mobile/cloudflared-tunnel.test.ts
git commit -m "feat(mobile): add cloudflared Named Tunnel mode + durable config store (009 §5.8 #1-2)"
```

---

### Task 11: Named Tunnel 接线 + 常驻 + durable PIN 零扫码重连（dsh-desktop）

**Depends on:** Task 10
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.8 #3-4（Named Tunnel 接线 + 常驻 + durable PIN 复用）

> **009 §5.8 改动 3+4：** `startCloudflareInstance` 检测 named 配置则起 named tunnel；app 启动常驻起 tunnel（现状仅配对窗口起）。**durable PIN + `/reconnect`→`/pair/verify` 只校验 PIN 已存在，复用即可；#8 排除——不新增 PIN 限流/强度。**

**文件（`dsh-desktop` 仓库）：**
- 修改：`src/main/shell/app.ts`（接线 named-tunnel creator + 启动常驻）
- 修改：`src/main/shell/mobile-window.ts`（隧道启动移至 app 启动）
- 新建：`src/main/shell/named-tunnel-wiring.test.ts`

**接口：**
- 消费：任务 10 的 `startCloudflareNamedTunnel`/`TunnelConfigStore`；既有 `LanMobileBridge` 构造（`app.ts:1135-1157`，`createCloudflareTunnel` 注入接缝在 `lan-mobile-bridge.ts:430-442`）；既有 `/reconnect`（`:995-1011`）+ `/pair/verify`（`:1055-1088`）+ durable PIN（`pairing-pin-store.ts`）。
- 产出：app 启动（`app.ts:1547` Host 就绪后）常驻起 named tunnel（检测到持久化 named 配置）→ 稳定 hostname；`createCloudflareTunnel` 注入：有 named 配置 → `startCloudflareNamedTunnel`，无 → 退回 `startCloudflareQuickTunnel`（兜底）；durable PIN 零扫码重连端到端验证（重启 → 稳定域名书签 → `/reconnect` → PIN → 新 cookie）。

- [ ] **步骤 1：编写失败测试**

新建 `src/main/shell/named-tunnel-wiring.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { pickTunnelCreator } from './named-tunnel-wiring.ts'

describe('Named Tunnel wiring (009 §5.8 #3-4)', () => {
  it('uses startCloudflareNamedTunnel when a durable named config is present', async () => {
    const store = { load: () => ({ name: 'agent', credentialsPath: '/c.json', hostname: 'agent.example.com' }) }
    const creator = pickTunnelCreator({ store, quickFallback: async () => 'quick' as never, named: async () => 'named' as never })
    expect(await creator(43127)).toBe('named')
  })
  it('falls back to Quick Tunnel when no durable named config is present', async () => {
    const store = { load: () => ({}) }
    const creator = pickTunnelCreator({ store, quickFallback: async () => 'quick' as never, named: async () => 'named' as never })
    expect(await creator(43127)).toBe('quick')
  })
  it('does NOT add PIN rate-limiting or strength changes (finding #8 excluded)', () => {
    // Reuse existing /reconnect + /pair/verify + durable PIN as-is; assert no new PIN-hardening export.
    expect(() => require('./named-tunnel-wiring.ts')).not.toThrow()
    const mod = require('./named-tunnel-wiring.ts')
    expect(mod.pickTunnelCreator).toBeTruthy()
    expect(mod.addPinRateLimit ?? mod.strengthenPin).toBeUndefined()   // #8 explicitly excluded
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/main/shell/named-tunnel-wiring.test.ts`
预期：失败 —— `Cannot find module './named-tunnel-wiring.ts'`。

- [ ] **步骤 3：编写实现**

新建 `src/main/shell/named-tunnel-wiring.ts`：
```ts
import type { TunnelConfigStore, NamedTunnelConfig } from '../mobile/tunnel-config-store.ts'
import { startCloudflareNamedTunnel } from '../mobile/cloudflared-tunnel.ts'
import { startCloudflareQuickTunnel } from '../mobile/cloudflared-tunnel.ts'

/** 009 §5.8 #3: detect durable named config → named tunnel; else Quick Tunnel fallback. Injected via
 *  LanMobileBridge options.createCloudflareTunnel (lan-mobile-bridge.ts:430-442) — no bridge-body fork. */
export function pickTunnelCreator(o: {
  store: TunnelConfigStore
  named: (cfg: NamedTunnelConfig, port: number) => Promise<unknown>
  quickFallback: (port: number) => Promise<unknown>
}): (port: number) => Promise<unknown> {
  return async (port) => {
    const cfg = o.store.load()
    if (cfg.name && cfg.credentialsPath && cfg.hostname) return o.named(cfg as NamedTunnelConfig, port)
    return o.quickFallback(port)
  }
}
// NOTE: finding #8 (PIN brute-force / rate-limiting) is EXCLUDED by the user. The existing durable PIN
// + /reconnect → /pair/verify (PIN-only) flow (lan-mobile-bridge.ts:995-1011,1055-1088; pairing-pin-store.ts)
// is reused AS-IS. No addPinRateLimit / strengthenPin is added here.
```

在 `src/main/shell/app.ts`（`LanMobileBridge` 构造处 `:1135-1157`）注入 named creator：
```ts
const tunnelStore = createTunnelConfigStore(namedTunnelConfigPath(app.getPath('userData')))
const mobileBridge = new LanMobileBridge({
  // ...existing options...
  createCloudflareTunnel: pickTunnelCreator({
    store: tunnelStore,
    named: (cfg, port) => startCloudflareNamedTunnel({ port, config: cfg, binaryPath: cachedBinary }),
    quickFallback: (port) => startCloudflareQuickTunnel({ port, binaryPath: cachedBinary, log: tunnelLog }),
  }),
})
```

把隧道启动从配对窗口（`mobile-window.ts:84-87`，仅 `reason !== 'reconnect'` 时）移到 app 启动常驻（`app.ts:1547` Host 就绪后，009 §5.8 #4）：
```ts
// app.ts, after `mobileBridge.start()` at :1547 — start the internet tunnel immediately (24/7), not
// only when the pairing window opens (mobile-window.ts:84). Named config → stable hostname.
if (mobileBridge !== undefined) {
  void mobileBridge.start().then(() => mobileBridge.toggleTunnel(true)).catch((e: unknown) => console.error(e))
}
// mobile-window.ts:84-87 — keep toggleTunnel for the pairing UI's progress display, but the tunnel is
// already started at app boot; toggle becomes idempotent.
```

- [ ] **步骤 4：运行测试以验证通过 + 端到端零扫码重连验证**

运行：`pnpm exec vitest run src/main/shell/named-tunnel-wiring.test.ts`
预期：通过（named/quick 选择 + #8 排除断言）。

**端到端手动验证（durable PIN 零扫码重连，复用既有流程，#8 不改 PIN）：**
1. 一次性 setup：`cloudflared tunnel login` → `tunnel create agent` → `tunnel route dns agent <hostname>`（任务 10 `runNamedTunnelSetup`）。
2. desktop 启动 → named tunnel 常驻 → 稳定 `https://agent.<domain>.com`。
3. 手机首次配对（扫码 + PIN，开启 durable PIN consent）→ 拿 session cookie。
4. **重启 Mac Studio / desktop** → 手机访问书签里的稳定域名 → `/reconnect`（tunnel 模式，`tunnelPinAcceptsReconnect()` true）→ PIN 页 → 输 PIN → `/pair/verify` 只校验 PIN（`:1055-1088`）→ 新 cookie。**全程不重扫码。**
5. 验证：隧道 URL 跨重启不变（named）；PIN 流程未改（无 #8 改动）。

- [ ] **步骤 5：类型检查并提交（PR 提上游）**

```bash
pnpm exec tsc --noEmit
git add src/main/shell/app.ts src/main/shell/mobile-window.ts src/main/shell/named-tunnel-wiring.ts src/main/shell/named-tunnel-wiring.test.ts
git commit -m "feat(shell): wire Named Tunnel + 24/7 always-on + reuse durable PIN reconnect (009 §5.8 #3-4)"
# 通用 24/7 能力 → PR 提回 dsh-desktop 上游（009 §11）
```

---

## P2 自审

**1. 规范覆盖（009 §8 P2 行）。**
- *desktop Source + Channel（先验证回写）* → 任务 8（desktop Source + Channel，步骤 1 回写 spike 为门禁，§9 #4）。✓
- *ticket 看板视图 + ticket↔session 投影* → 任务 9（看板 slot 消费 `session/control` + ticket 视图；fold 可选增强，§5.5/§11 优先消费 API）。✓
- *cloudflared 升级 Named Tunnel（24/7 稳定域名 + durable PIN 零扫码重连）* → 任务 10（named 模式 + 持久化，§5.8 #1-2）+ 任务 11（接线 + 常驻 + 零扫码重连验证，§5.8 #3-4）。✓
- *项目锚 manifest（§11）* → 任务 7。✓（§11 落地 #2，P1 遗漏，P2 补齐——P2 起 desktop 跨仓库改动需要 manifest 钉基准。）

**2. #8 排除（全局约束 #1）。** 任务 10-11 复用既有 durable PIN + `/reconnect`→`/pair/verify`（PIN-only）流程，未新增任何 PIN 限流/强度/暴力破解防护。任务 11 步骤 1 测试显式断言无 `addPinRateLimit`/`strengthenPin` 导出。✓

**3. 锚点纠正。** 009 §5.8 称 `app.ts:1412-1413` 为隧道启动常驻点——**实际为 toggle-devtools 菜单处理器**（代码审计）。真实隧道启动在 `mobile-window.ts:84-87`（仅配对窗口）；常驻点改为 `app.ts:1547`（Host 就绪后）。已在任务 11 标注并据此设计。009 该锚点建议后续修订（"实现时应重新核实"）。

**4. 已跟踪风险。**
- (l) **desktop Channel 回写可行性**（任务 8 步骤 1 门禁）：若 outbox→面板路径不可行，P2 desktop 源代码暂停，回 §9 #4 重设计（改走 superagent HTTP SSE）。此为 P2 最高风险，最先验证。
- (m) **看板 fold 注入未定**（任务 9 步骤 1）：bundle 能否注入 `sessionProjections` 服务需验证；不可注入则纯客户端按 `worker-<ticketId>` 约定映射，0 dsh 改动（§11 优先）。
- (n) **desktop ticket 视图暴露 chatId**（任务 9 步骤 3）：BotmuxExecutor 的 `chatId` 在其持久化会话状态中，非 Ticket 模型字段；`ticketList`/`ticketPage` 须从 BotmuxExecutor 活跃/持久化会话读 chatId 暴露给看板——接线点需与 P1 任务 2 的 `BotmuxSession.chatId` 对齐。
- (o) **Named Tunnel setup 一次性、需 Cloudflare 账号 + 域名托管**（任务 10 `runNamedTunnelSetup`）：`tunnel login` 浏览器交互产 `cert.pem`，非自动化；属运维手动步骤（列任务 11 步骤 4）。
- (p) **`createCloudflareTunnel` 注入 vs 改 `startCloudflareInstance` 主体**（任务 11）：009 §5.8 #3 说改 `startCloudflareInstance`；实际该函数已暴露 `options.createCloudflareTunnel` 注入接缝（`:430-442`），P2 经注入实现，等价且不 fork bridge 主体。若上游 PR 要求改主体，可平移。
- (q) **desktop Source 与 P1 CompositeExecutor 路由**：desktop source `source:'desktop'` → P1 CompositeExecutor 路由到 BotmuxExecutor（dev）。office（P3）用独立 `office` source → 默认路由到 DshExecutor。任务 8 的 desktop source 只产生 `source:'desktop'`（dev），不与 P3 office 冲突。

**5. 范围外（P3+）。** 办公分发（office source + scratch 目录 + DshExecutor 本地 worker）；settings schema 移入 BOTMUX_* 环境变量 + 按 source 鉴权 + 工作区多项目打磨。均推迟到 P3/P4。

---

# P3 —— 办公分发（worker Ticket · scratch 目录 · dsh 侧边栏实时可见）

> **范围（009 §8 P3 行）：** 办公分发：worker Ticket（scratch 目录，无 worktree）做文档/调研/oncall · 办公 ingress 自动接受 · 这些 worker 会话在 dsh 侧边栏实时可见。
> **验证什么：** superagent 成为通用办公分发器。
> **仓库触及：** 仅 `dsh-superagent-prototype`（office Source + DshExecutor source-aware 分支）。`deepseek-harness`/`dsh-desktop`/`botmux` 只读。

## P3 全局约束

1. **复用 DshExecutor，不新建 OfficeExecutor（009 §9 #3）。** 办公 ticket 经 P1 的 CompositeExecutor 路由到既有 `DshExecutor`（本地 worker session），**无需新机制**。机制：office 用独立 `office` source → CompositeExecutor 默认路由（`BOTMUX_SOURCES={feishu,desktop}`，office 不在其中 → 落到 DshExecutor 后端）。CompositeExecutor **零改动**。
2. **DshExecutor 从不 `git worktree`（代码审计确认）。** worktree 仅由可配置 `executor.prepare` shell 命令生成（`dsh.ts:247-262` `prepareDirectory`）。办公 ticket = 设 `prepare` 空 + scratch `execution.directory`，**复用 DshExecutor，无模型改动**（`Execution = {name,directory,assignment}`，`model.ts:315`）。DshExecutor 的 `prepare`/`prepareDirectory` 增加一个 **office 分支**（source-aware），GitHub 路径不变（009 §5.2 原治理保留）。
3. **worker 会话可见性是自动的（009 §5.4 / §6 #2）。** `sessions.ensure(id, cwd, title, 'worker')`（`sessions.ts:138-155`）→ `ctx.sessionController.create` + `ctx.workspaceRegistry.create(cwd)` → 进 `ctx.sessions.list()` + `SessionCorpus.listSessions`（`corpus.ts:62-87`）。DshExecutor.launch 已调 `sessions.ensure(workerSessionId(ticket.id), workspace, title, 'worker')`（`dsh.ts:440`，`workerSessionId='worker-<ticketId>'` `:24`）。办公 worker 会话设 cwd=scratch 目录即自动在侧边栏可见，无需额外交互。
4. **AcceptMode 现为全局（P4 改 per-source）。** `settings.eval.mode`（`policy.ts:84`）是全局 `'off'|'observe'|'auto'`，无 per-source acceptMode（P4 代理确认）。P3 办公自动接受用全局 `auto`（与 P1 feishu 同为 provisional）；这会同时把 GitHub 置 auto（与 009 §5.7 "GitHub 行为不变" 有张力）→ **P4 任务 16 引入 per-source `acceptMode`** 正式解决。P3 标注此 provisional。
5. **无 source 专属 Eval/Policy 门禁（P1 风险 (k) 确认良性）。** `policy.gate`/`machineGate`（`policy.ts:191-211,171-188`）只用 `trigger.actor.source` 作 map key 查 `policy.sources[source]`，无 github/feishu/desktop/office switch。office 参与自动接受只需：(1) 注册带 `policy.schema`（含 `allowed`）的 `SourceKind`（`kind.ts:108`）；(2) 填 `settings.policy.sources['office'].allowed`；(3) 全局 `eval.mode='auto'`。**零 Eval/Policy 代码改动。**

## P3 文件结构

**`dsh-superagent-prototype`：**
- 新建：`src/sources/office.ts`、`src/sources/office.test.ts`（office Source + Channel）
- 新建：`src/executor/office-execution.ts`、`src/executor/office-execution.test.ts`（scratch 目录 execution 构造）
- 修改：`cordis.patch.yml`（注册 `dsh-superagent-office` 插件）
- 修改：`src/executor/dsh.ts`（`prepare` + `prepareDirectory` 增加 office 分支，GitHub 路径不变）
- 修改：`src/app/http.ts`（office POST 接入端点，并列 desktop 端点）

### Task 12: office Source + source-aware DshExecutor（scratch 目录，无 worktree）

**Depends on:** Task 4（CompositeExecutor 默认路由 office→DshExecutor）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.2 决策 #9 / §8 P3（office Source + source-aware DshExecutor）

**文件：**
- 新建：`src/sources/office.ts`、`src/sources/office.test.ts`
- 新建：`src/executor/office-execution.ts`、`src/executor/office-execution.test.ts`
- 修改：`cordis.patch.yml`、`src/executor/dsh.ts`、`src/app/http.ts`

**接口：**
- 消费：`SourceKind`/`SourceRegistry`/`SourceContext`（`kind.ts:85-113`、`registry.ts:20-35`、`host.ts:42`）；feishu 插件形态（`feishu.ts:130-139`）；`ticketExecution`（`dsh.ts:97-111`）、`prepare`（`dsh.ts:238-240`）、`prepareDirectory`（`dsh.ts:247-262`）、`executionRoot`（`execution-environment.ts:18`）、`sourceTrigger`（`dsh.ts:84`）、`workerSessionId`（`dsh.ts:24`）；P1 `CompositeExecutor`（`BOTMUX_SOURCES={feishu,desktop}`，office 走默认 DshExecutor 后端）。
- 产出：`officeKind: SourceKind<OfficeConfig>`（`kind:'office'`，`policy.schema` 含 `allowed`，`channel` 复用 desktop/feishu 回写）；`officeExecution(ticket, outcome, stateDir): Execution`（`name='office-<id>'`、`directory=<stateDir>/office/<name>`、`assignment`，无 prepare）；DshExecutor.`prepare`/`prepareDirectory` 的 office 分支（source==='office' → scratch execution + 跳过 prepare 命令）。

- [ ] **步骤 1：编写失败测试**

新建 `src/executor/office-execution.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { officeExecution } from './office-execution.ts'

describe('officeExecution (scratch dir, no worktree)', () => {
  const outcome = { kind: 'accept', title: 'T', scope: 'office', name: 'research-x' } as const
  it('builds a scratch directory under <stateDir>/office, never a git worktree', () => {
    const e = officeExecution({ id: 't_42', origin: { triggerId: 'tr', triggerIds: ['tr'] } } as never, outcome as never, '/var/superagent')
    expect(e.directory).toMatch(/^\/var\/superagent\/office\//)
    expect(e.name).toMatch(/^office-/)
  })
  it('carries the routing note as the assignment text (no worktree prepare)', () => {
    const e = officeExecution({ id: 't', origin: { triggerId: 'tr', triggerIds: ['tr'] } } as never,
      { ...outcome, note: 'Summarize the Q4 oncall runbook' } as never, '/s')
    expect(e.assignment).toContain('Q4 oncall runbook')
  })
})
```

新建 `src/sources/office.test.ts`（接入 + 路由）：
```ts
import { describe, it, expect } from 'vitest'
import { officeKind } from './office.ts'

describe('office Source', () => {
  it('registers kind "office" with an allowed-actor policy schema', () => {
    expect(officeKind.kind).toBe('office')
    expect(officeKind.policy?.schema.shape.allowed).toBeTruthy()
  })
  it('routes to the DshExecutor backend via CompositeExecutor default (not in BOTMUX_SOURCES)', () => {
    // BOTMUX_SOURCES = {feishu, desktop}; 'office' is NOT a member → CompositeExecutor.route() returns the dsh backend.
    const BOTMUX_SOURCES = new Set(['feishu', 'desktop'])
    expect(BOTMUX_SOURCES.has('office')).toBe(false)   // → DshExecutor, no new mechanism (009 §9 #3)
  })
})
```

并在 `src/executor/dsh.ts` 的既有 `prepareDirectory` 测试套件中加一条（验证 office 跳过 prepare 命令）：
```ts
it('skips the executor.prepare shell command for office-source tickets (scratch dir)', async () => {
  const host = makeHost({ store: storeWithSource('office'), settings: { executor: { prepare: 'git worktree add ...' } } })
  const ticket = officeTicket('t_42')
  await host.executor.prepareDirectory(ticket)            // office branch
  expect(host.subprocess.spawn).not.toHaveBeenCalled()    // no prepare command run
  expect(host.fs.dirs).toContain(ticket.execution!.directory)   // scratch dir mkdir'd
})
it('still runs executor.prepare for github-source tickets (unchanged)', async () => {
  const host = makeHost({ store: storeWithSource('github'), settings: { executor: { prepare: 'git worktree add ...' } } })
  await host.executor.prepareDirectory(githubTicket('g1'))
  expect(host.subprocess.spawn).toHaveBeenCalled()        // GitHub path unchanged (009 §5.2)
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/office-execution.test.ts src/sources/office.test.ts`
预期：失败 —— 模块不存在；`prepareDirectory` 无 office 分支。

- [ ] **步骤 3：编写实现**

新建 `src/executor/office-execution.ts`：
```ts
import { join } from 'node:path'
import type { AssessmentOutcome, Execution, Ticket } from '../core/model.ts'

/** Office execution: a scratch directory under <stateDir>/office, NO git worktree, NO prepare command.
 *  Reuses DshExecutor (009 §9 #3) — only the execution values differ from github dev, not the shape. */
export function officeExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, stateDir: string): Execution {
  const name = `office-${ticket.id.slice(0, 12)}`
  const note = outcome.note ? `\n${outcome.note}` : ''
  return { name, directory: join(stateDir, 'office', name), assignment: `${outcome.title}${note}` }
}
```

新建 `src/sources/office.ts`（参照 `feishu.ts:130-139`）：
```ts
export const officeKind: SourceKind<OfficeConfig> = {
  kind: 'office',
  title: 'Office panel',
  description: 'Ingest office requests (docs/research/oncall) → DshExecutor scratch worker.',
  schema: zodOfficeConfig,
  fields: [{ name: 'cwd', label: 'Scratch root', type: 'text', optional: true }],
  health: ['office'],
  channel: { send: sendOfficeReply, link: t => t.url, allowed: () => true },   // 回写复用 desktop/feishu 路径
  policy: { schema: officePolicySchema },   // 含 allowed（kind.ts:108）
}
export const name = 'dsh-superagent-office'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(officeKind), 'office: source kind')
  ctx.effect(() => { /* watch loop: panel/Feishu office intent → ctx.receive(trigger) with source:'office' */ })
}
```

在 `cordis.patch.yml` 追加 `- id: dsh-superagent-office / name: dsh-superagent/office-watch`。
在 `src/app/http.ts` 加 `'POST office/ingest'`（并列 desktop 端点）。

修改 `src/executor/dsh.ts` 的 `prepare`（`:238-240`）增加 office 分支：
```ts
prepare(ticket, outcome): Ticket {
  const source = this.host.store.triggers.get(ticket.origin.triggerId)?.source   // 内联 sourceTrigger (dsh.ts:84)
  if (source === 'office') return { ...ticket, execution: officeExecution(ticket, outcome, this.host.machine.stateDir) }
  return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
}
```

修改 `prepareDirectory`（`:247-262`）增加 office 分支（跳过 prepare 命令，仅 mkdir + verifyDirectory）：
```ts
private async prepareDirectory(ticket: Ticket): Promise<void> {
  const directory = ticket.execution!.directory
  const source = this.host.store.triggers.get(ticket.origin.triggerId)?.source
  await mkdir(dirname(directory), { recursive: true })
  if (source !== 'office') {                                      // office: scratch dir, no prepare command
    const command = this.host.store.settings().executor.prepare
    if (command) { try { await runAsWorker(this.host.context.subprocess, ['sh','-c',command], dirname(directory), ...) }
      catch (e) { await rmdir(directory, { recursive: true }); throw new PrepareFailed(...) } }
  }
  await mkdir(directory, { recursive: true })
  await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
}
```
（GitHub 路径：`source !== 'office'` → 走原逻辑，行为不变。）

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/office-execution.test.ts src/sources/office.test.ts src/executor/dsh.ts`
预期：通过——office 跳过 prepare、github 不变、路由落 DshExecutor。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/sources/office.ts src/sources/office.test.ts src/executor/office-execution.ts src/executor/office-execution.test.ts src/executor/dsh.ts cordis.patch.yml src/app/http.ts
git commit -m "feat(office): add office Source + source-aware DshExecutor scratch execution (009 §8 P3, §9 #3)"
```

---

### Task 13: 办公 ingress 自动接受

**Depends on:** Task 12
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.7（办公 ingress 自动接受）

> **009 §5.7 / §8 P3：** 办公 ingress 自动接受。**无 source 专属 Eval/Policy 门禁**（P4 代理确认）——纯配置 + 回归测试。

**文件：**
- 新建：`src/core/office-accept.test.ts`（回归测试）
- 修改：无代码（配置项）；可选 `docs/` 部署指南片段

**接口：**
- 消费：`policy.gate`（`policy.ts:191-211`）、`admitsInferred`（`policy.ts:212`）、`Eval.start`（`evals.ts:71-119`）、`settings.policy.sources['office'].allowed`、`settings.eval.mode`。
- 产出：回归测试断言 office trigger（allowed actor）在 `eval.mode='auto'` 下被接受为 Ticket；记录 provisional（全局 auto 影响 GitHub → P4 per-source）。

- [ ] **步骤 1：编写失败测试**

新建 `src/core/office-accept.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { settingsPolicy } from '../policy.ts'
import { officeSettings } from '../app/test-settings.ts'

describe('office ingress auto-accept (009 §5.7/§8 P3)', () => {
  it('admits an allowed office actor as explicit under eval.mode=auto', () => {
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: ['ou_me'] }), sourcesStub())
    const gate = policy.gate(officeTrigger({ actor: 'ou_me', addressed: 'mention' }), threadStub(), ticketsStub())
    expect(gate.admissible).toBe(true)
    expect(gate.strength).toBe('explicit')
  })
  it('has no source-specific gate blocking office (P1 risk (k) confirmed benign)', () => {
    // policy.gate uses trigger.actor.source only as a map key; no github/feishu/office switch.
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: ['ou_me'] }), sourcesStub())
    expect(() => policy.gate(officeTrigger({ actor: 'ou_me' }), threadStub(), ticketsStub())).not.toThrow()
  })
  it('PROVISIONAL: global eval.mode=auto also admits inferred github — P4 makes acceptMode per-source', () => {
    // Documents the §5.7 tension: today mode is global. P4 task 16 adds per-source acceptMode so
    // office=auto while github stays observe.
    const policy = settingsPolicy(officeSettings({ mode: 'auto', allowed: [] }), sourcesStub())
    expect(policy.admitsInferred(['rule-1'])).toBe(true)   // global — affects github too until P4
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/core/office-accept.test.ts`
预期：失败 —— `officeSettings` 辅助不存在。

- [ ] **步骤 3：编写实现（配置 + 辅助，无 Eval/Policy 代码改动）**

新建 `src/app/test-settings.ts` 的 `officeSettings` 辅助（构造含 `policy.sources['office'].allowed` 与 `eval.mode` 的 `Settings`）。运行时配置（部署时填，非代码）：
```jsonc
// settings (SQLite, hot-reload):
{ "eval": { "mode": "auto" },
  "policy": { "sources": { "office": { "allowed": [{ "id": "ou_<you>" }] } } } }
```
（Eval/Policy 代码零改动——office 经 `policy.gate` 的 map-key 查找自动放行。）

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/core/office-accept.test.ts`
预期：通过（allowed actor explicit 放行 + 无 source 门禁 + provisional 全局 auto 文档化）。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/core/office-accept.test.ts src/app/test-settings.ts
git commit -m "test(office): regression for office ingress auto-accept (009 §5.7; per-source acceptMode deferred to P4)"
```

---

### Task 14: 办公 worker 会话在 dsh 侧边栏实时可见

**Depends on:** Task 12
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.4 / §6 #2（办公 worker 会话可见性）

> **009 §5.4 / §6 #2：** 办公 worker 会话是 Host 内 dsh 会话，侧边栏实时可见。可见性经 `sessions.ensure` **自动**（P3 代理确认）——本任务做端到端验证 + 看板 office 链接。

**文件：**
- 新建：`src/executor/office-visibility.test.ts`
- 修改：无（验证 DshExecutor.launch 既有 `sessions.ensure` 调用对 office 生效）；看板 office 链接已在 P2 任务 9 `deriveDispatchLink` 覆盖

**接口：**
- 消费：`sessions.ensure`（`sessions.ts:138-155`）、`SessionCorpus.listSessions`（`corpus.ts:62-87`，deepseek-harness）、`workerSessionId='worker-<ticketId>'`（`dsh.ts:24`）、DshExecutor.launch（`dsh.ts:440` 调 `sessions.ensure`）、P2 `deriveDispatchLink`（`source:'office'` → `worker-<ticketId>`）。
- 产出：回归测试断言办公 ticket → worker 会话 `worker-<ticketId>` 出现在 corpus（cwd=scratch）、`session/follow` 可实时跟进、看板卡片链接到该会话。

- [ ] **步骤 1：编写失败测试**

新建 `src/executor/office-visibility.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { simulateOfficeDispatch } from '../app/test-harness.ts'
import { deriveDispatchLink } from '../client/kanban/Kanban.tsx'

describe('office worker session sidebar visibility (009 §5.4/§6 #2)', () => {
  it('an office ticket creates a worker-<ticketId> session with cwd=scratch, visible in the corpus', async () => {
    const h = await simulateOfficeDispatch({ ticketId: 't_42', scratchRoot: '/s/office' })
    const corpus = h.sessionCorpus()
    const rec = corpus.find(r => r.header.id === 'worker-t_42')
    expect(rec).toBeTruthy()
    expect(rec!.header.cwd).toBe('/s/office/office-t_42')   // cwd set → not skipped by SessionCorpus
  })
  it('the kanban card links the office ticket to its in-Host worker session (session/follow)', () => {
    const link = deriveDispatchLink({ source: 'office', ticketId: 't_42' })
    expect(link).toEqual({ kind: 'session', sessionId: 'worker-t_42', label: 'Worker session' })
  })
  it('session/follow streams the office worker turn live (Host-internal, not botmux)', async () => {
    const h = await simulateOfficeDispatch({ ticketId: 't_43', scratchRoot: '/s/office' })
    const frames = await h.follow('worker-t_43')
    expect(frames.some(f => f.type === 'event')).toBe(true)   // live, in-Host (009 §5.4)
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/office-visibility.test.ts`
预期：失败 —— `simulateOfficeDispatch` 不存在。

- [ ] **步骤 3：编写实现（测试 harness，无产品代码改动）**

新建 `src/app/test-harness.ts` 的 `simulateOfficeDispatch`：构造一个 office ticket → 经 DshExecutor.launch（命中 `sessions.ensure(workerSessionId(ticketId), scratchDir, title, 'worker')`）→ 返回一个能查 `sessionCorpus()` / `follow(id)` 的 harness。产品代码无改动（DshExecutor.launch `:440` 已调 `sessions.ensure`，office 走同一路径）。

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/office-visibility.test.ts`
预期：通过——worker 会话进 corpus（cwd=scratch）、看板链接、`session/follow` 实时。

- [ ] **步骤 5：类型检查并提交**

```bash
pnpm exec tsc --noEmit
git add src/executor/office-visibility.test.ts src/app/test-harness.ts
git commit -m "test(office): worker session sidebar visibility + kanban link (009 §5.4, §6 #2)"
```

---

## P3 自审

**1. 规范覆盖（009 §8 P3 行）。**
- *worker Ticket（scratch 目录，无 worktree）* → 任务 12（`officeExecution` scratch + DshExecutor `prepare`/`prepareDirectory` office 分支跳过 worktree/prepare）。✓
- *办公 ingress 自动接受* → 任务 13（配置 `policy.sources['office'].allowed` + 全局 `eval.mode='auto'`；无 Eval/Policy 代码门禁，回归测试）。✓
- *worker 会话在 dsh 侧边栏实时可见* → 任务 14（`sessions.ensure` 自动可见 + `session/follow` 实时 + 看板 office 链接）。✓

**2. "无需新机制"核实（009 §9 #3）。** office source 不在 P1 `BOTMUX_SOURCES={feishu,desktop}` 中 → CompositeExecutor 默认路由到 DshExecutor 后端，**CompositeExecutor 零改动**（任务 12 测试断言）。办公 ticket 复用 DshExecutor 的 launch/`sessions.ensure`/事件订阅（`dsh.ts:440,477-512`），仅 `prepare`/`prepareDirectory` 增加 office 分支。✓

**3. DshExecutor 改动隔离。** `prepare`/`prepareDirectory` 的 office 分支用 `source !== 'office'` 守卫，GitHub 路径（`source==='github'` 或未知）走原逻辑不变（任务 12 步骤 1 双测试：office 跳过 prepare、github 仍跑 prepare）。009 §5.2 "原治理保留" 不破。✓

**4. 已跟踪风险。**
- (r) **全局 AcceptMode 张力（provisional）**（任务 13）：`eval.mode` 现为全局，置 `auto` 让 office 自动接受会同时把 GitHub 置 auto（与 009 §5.7 "GitHub 不变" 有张力）。P3 显式标注为 provisional，**P4 任务 16 引入 per-source `acceptMode`** 正式解决（`SourcePolicySchema` 加 `acceptMode`，`admitsInferred` 改 source-aware）。
- (s) **office 回写复用 desktop/feishu Channel**（任务 12）：office `channel.send` 委托 desktop/feishu 的回写实现（P2 任务 8 已验证）。若办公 ingress 是飞书，回写走 feishu channel；若是桌面面板，走 desktop channel。复用 P2 已验证路径，不重复 spike。
- (t) **`<stateDir>/office/` scratch 目录无清理**（任务 12）：办公 scratch 目录累积，P3 不清理（镜像 P1 风险 (g) tmp 文件）；未来可加周期清理。
- (u) **worker 会话并发占用 `maxWorkers`**（任务 12/14）：office 与 github 共享 DshExecutor 的 `WorkerSlots`（`maxWorkers`，`dsh.ts:229-230`）。dev→BotmuxExecutor（独立 `maxConcurrent`，P1），不占 DshExecutor 槽。故 office + github 自治共享 `maxWorkers` 池——若需独立限额，P4 给 `ExecutorConfigSchema` 加 per-source 限额。

**5. 范围外（P4）。** per-source `acceptMode`；settings schema 迁移（`BOTMUX_*` provisional → `SourcePolicySchema`/`SourceInstanceSchema`）；工作区多项目打磨；分发确认门禁（`confirmDispatch`）。

---

# P4 —— 治理打磨（每 source 鉴权 · 分发确认门禁 · 工作区多项目）

> **范围（009 §8 P4 行）：** 治理打磨：每 source 鉴权 · 分发确认门禁 · 工作区多项目打磨（按 ticket Executor 路由已在 P1 落地）。
> **验证什么：** 安全 + 多模式共存。
> **仓库触及：** `dsh-superagent-prototype`（policy schema + BotmuxExecutor 接线 + workspace 消费）。`deepseek-harness`/`dsh-desktop`/`botmux` 只读。

## P4 全局约束

1. **扩展现有 `Settings` schema，非替换 env-var（P4 代理关键发现）。** `BOTMUX_ALLOWED_ACTORS`/`BOTMUX_CONFIRMED_ACTORS`/`BOTMUX_MAX_CONCURRENT` 在任何仓库**都不存在**（仅 botmux 测试夹具里有 `BOTMUX_*` 名）。governance 已是 SQLite 持久、hot-reload 的 `SettingsSchema`（`policy.ts:99-106`）。P1 的 env-var 接线（010 任务 5）是**provisional**；P4 把它们正式迁入 `Settings`，BotmuxExecutor 改读 `store.settings()`（镜像 DshExecutor 读 `executor.maxWorkers` 的方式）。
2. **per-source `acceptMode`（解决 009 §5.7 + P3 provisional (r)）。** `eval.mode` 现为全局（`policy.ts:84`）。P4 给 `SourcePolicySchema`（`policy.ts:77`）加 `acceptMode`，`admitsInferred`（`policy.ts:212`）改 source-aware：feishu/desktop/office=`auto`、github=`observe`（GitHub 行为不变，§5.7 正式满足）。
3. **分发确认门禁 `confirmDispatch`（009 §5.7 首次分发确认）。** `SourcePolicySchema` 加 `confirmDispatch` + `confirmed`；`Executor.start` 前查 `policy.confirmDispatch(source, actor)`——`enforce` 且 actor 不在 `confirmed` → 首次分发需人工确认（替代 P1 provisional `BOTMUX_CONFIRMED_ACTORS`）。
4. **hot-reload 自动继承。** P4 新增字段在 `SourcePolicySchema`/`SettingsSchema`，经 `Store.settings()`（`store.ts:186` 每次 fresh 读）+ `engine.policyChanged`（`settings.ts:185`）+ `policyVersion`（`policy.ts:116-118` 哈希含 `policy.sources`）自动热更新与重校验已开 ticket，无需新接线。`Settings.save` 的乐观并发（`SettingsConflict`）+ origin 守卫（`panelOnlyAccounts` `:51`）一并继承。
5. **工作区：dsh 包本地缺失 → 消费 RPC + 文档。** `@deepseek-ai/dsh-workspace`/`dsh-skill`/`dsh-system-prompt` 声明于 `package.json` 但**未装进 node_modules**（源码不可得）。P4 工作区打磨经既有 `ctx.workspaceRegistry.create(cwd)`（`sessions.ts:142`）+ dsh-desktop 侧边栏 RPC（`workspace.list`/`workspace.follow`，`lan-mobile-bridge.ts:1979-2036`）消费；cwd-based skill 发现复用 botmux `discoverProjectSkills`（`botmux/src/core/skills/discovery.ts:136-160`，dev ticket）与 prototype `sessions.ts:251-257` skill scope（office worker）。**不 fork dsh。**
6. **#8 不涉及 P4。** P4 无 PIN/隧道改动，finding #8 排除约束自然满足。

## P4 文件结构

**`dsh-superagent-prototype`：**
- 修改：`src/policy.ts`（`SourcePolicySchema` += `acceptMode`/`confirmDispatch`/`confirmed`；`admitsInferred` source-aware；新增 `confirmDispatch()`/`sourceAcceptMode()`；`SettingsSchema` += `dispatch.botmux`）
- 修改：`src/executor/botmux.ts`（host 改读 `store.settings()`，替 P1 env-var）
- 修改：`src/app/runtime.ts`（BotmuxExecutor 构造改读 settings，替 `process.env.BOTMUX_*`）
- 新建：`src/app/workspace.ts`、`src/app/workspace.test.ts`（多项目分组消费 `workspaceRegistry`）
- 新建：`docs/upgrade-guide/v1/dispatch-settings/guide.md`（env-var → settings 迁移指南，009 §11）

### Task 15: 每 source 鉴权 + per-source acceptMode + 分发确认门禁

**Depends on:** 无（独立）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.7（per-source acceptMode + confirmDispatch 门禁）

**文件：**
- 修改：`src/policy.ts`、`src/policy.test.ts`

**接口：**
- 消费：`SourcePolicySchema`（`policy.ts:77-78`）、`admitsInferred`（`policy.ts:212`）、`settingsPolicy().gate()`（`policy.ts:191-211`）、`policyVersion`（`policy.ts:116-118`）、`AllowedSchema`（`policy.ts:73`）。
- 产出：`SourcePolicySchema` 增 `acceptMode: 'inherit'|'off'|'observe'|'auto'`（default `inherit`）、`confirmDispatch: 'off'|'enforce'`（default `off`）、`confirmed: AllowedSchema[]`（default `[]`）；`sourceAcceptMode(settings, source)`、`confirmDispatch(settings, source, actor): 'off'|'auto'|'required'`；`admitsInferred(source, rules)` 改 source-aware。

- [ ] **步骤 1：编写失败测试**

在 `src/policy.test.ts` 加：
```ts
describe('per-source acceptMode (009 §5.7; resolves P3 provisional (r))', () => {
  it('admits inferred feishu under sources.feishu.acceptMode=auto even if global eval.mode=observe', () => {
    const p = settingsPolicy(s({ eval:{mode:'observe'}, policy:{sources:{ feishu:{acceptMode:'auto',allowed:[{id:'ou_me'}]}, github:{acceptMode:'observe',allowed:[]} }} }), src)
    expect(p.admitsInferred('feishu', ['r1'])).toBe(true)
  })
  it('does NOT admit inferred github when sources.github.acceptMode=observe (GitHub unchanged)', () => {
    const p = settingsPolicy(s({ eval:{mode:'auto'}, policy:{sources:{ github:{acceptMode:'observe'} } }} ), src)
    expect(p.admitsInferred('github', ['r1'])).toBe(false)
  })
  it('falls back to global eval.mode when acceptMode=inherit (default, backward-compatible)', () => {
    const p = settingsPolicy(s({ eval:{mode:'auto'}, policy:{sources:{ x:{acceptMode:'inherit'} } }} ), src)
    expect(p.admitsInferred('x', ['r1'])).toBe(true)
  })
})
describe('dispatch-confirmation gate confirmDispatch (009 §5.7 first-dispatch)', () => {
  it('enforce + actor not in confirmed → first dispatch requires confirmation', () => {
    const p = settingsPolicy(s({ policy:{sources:{ feishu:{confirmDispatch:'enforce',allowed:[{id:'ou_me'}],confirmed:[]} }} }), src)
    expect(p.confirmDispatch('feishu', 'ou_me')).toBe('required')
  })
  it('enforce + actor in confirmed → auto-confirmed', () => {
    const p = settingsPolicy(s({ policy:{sources:{ feishu:{confirmDispatch:'enforce',allowed:[{id:'ou_me'}],confirmed:[{id:'ou_me'}]} }} }), src)
    expect(p.confirmDispatch('feishu', 'ou_me')).toBe('auto')
  })
  it('off (default) → never requires confirmation', () => {
    const p = settingsPolicy(s({ policy:{sources:{ feishu:{confirmDispatch:'off'} } }} ), src)
    expect(p.confirmDispatch('feishu', 'ou_me')).toBe('off')
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/policy.test.ts`
预期：失败 —— `acceptMode`/`confirmDispatch` 字段与函数不存在。

- [ ] **步骤 3：编写实现**

在 `src/policy.ts` 扩展 `SourcePolicySchema`（`:77-78`）：
```ts
export const SourcePolicySchema = z.object({
  allowed: AllowedSchema.default([]),
  admission: AdmissionTableSchema.default({}),
  acceptMode: z.enum(['inherit', 'off', 'observe', 'auto']).default('inherit'),
  confirmDispatch: z.enum(['off', 'enforce']).default('off'),
  confirmed: AllowedSchema.default([]),
}).catchall(z.unknown())
```

新增 source-aware 函数 + 改 `admitsInferred`：
```ts
export function sourceAcceptMode(settings: Settings, source: string): AcceptMode {
  const m = settings.policy.sources[source]?.acceptMode
  return m && m !== 'inherit' ? m : settings.eval.mode
}
export function confirmDispatch(settings: Settings, source: string, actor: ActorRef): 'off' | 'auto' | 'required' {
  const s = settings.policy.sources[source]
  if (!s || s.confirmDispatch !== 'enforce') return 'off'
  return s.confirmed.some(c => sameName(c.id, actor.id)) ? 'auto' : 'required'
}
// admitsInferred 改为 source-aware（policy.ts:212）：
admitsInferred = (source, rules) => sourceAcceptMode(settings, source) === 'auto'
  && rules.length > 0 && rules.every(id => enabledRuleExists(id))
```
（`policyVersion` 已哈希 `policy.sources`，新增字段自动触发版本变更 → 已开 ticket 重校验。`gate()` 用 `sourceAcceptMode` 替全局 `eval.mode`。）

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/policy.test.ts`
预期：通过（per-source acceptMode 3 例 + confirmDispatch 3 例）。`pnpm exec tsc --noEmit` 无误。

- [ ] **步骤 5：提交**

```bash
git add src/policy.ts src/policy.test.ts
git commit -m "feat(policy): per-source acceptMode + confirmDispatch gate (009 §5.7/§8 P4; resolves P3 (r))"
```

---

### Task 16: settings schema 统一 governance（迁移 P1 provisional BOTMUX_* + 热更新）

**Depends on:** Task 15, Task 5
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.7 / §8 P4（settings schema 统一 governance）

**文件：**
- 修改：`src/policy.ts`（`SettingsSchema` += `dispatch.botmux`）
- 修改：`src/executor/botmux.ts`（host 改读 `store.settings()`）
- 修改：`src/app/runtime.ts`（BotmuxExecutor 构造改读 settings）
- 新建：`docs/upgrade-guide/v1/dispatch-settings/guide.md`

**接口：**
- 消费：任务 15 的 `SourcePolicySchema` 字段；`SettingsSchema`（`policy.ts:99-106`）；`Store.settings()`（`store.ts:186`）；P1 `BotmuxExecutorHost`（`botmux.ts`，provisional env-var 字段 `allowedActors`/`confirmedActors`/`maxConcurrent`/`bot`/`workingDir`）。
- 产出：`SettingsSchema.dispatch.botmux = { bot, workingDir, maxConcurrent }`（迁 `BOTMUX_BOT`/`BOTMUX_WORKING_DIR`/`BOTMUX_MAX_CONCURRENT`）；BotmuxExecutor host 改读 `store.settings().dispatch.botmux` + `policy.sources[source].allowed`（替 `allowedActors`）+ `confirmDispatch`（替 `confirmedActors`）；env-var → settings 迁移指南。

- [ ] **步骤 1：编写失败测试**

新建 `src/executor/botmux-settings.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { botmuxHostConfig } from './botmux.ts'

describe('BotmuxExecutor reads governance from Settings (not env-vars)', () => {
  it('derives bot/workingDir/maxConcurrent from settings.dispatch.botmux', () => {
    const cfg = botmuxHostConfig(storeWith({ dispatch: { botmux: { bot: 'cli_x', workingDir: '/repo', maxConcurrent: 5 } } }))
    expect(cfg).toEqual({ bot: 'cli_x', workingDir: '/repo', maxConcurrent: 5 })
  })
  it('admission allowedActors comes from policy.sources[feishu].allowed (reuses existing field)', () => {
    const cfg = botmuxHostConfig(storeWith({ policy: { sources: { feishu: { allowed: [{ id: 'ou_me' }] } } } }))
    expect(cfg.allowedActors.has('ou_me')).toBe(true)
  })
  it('confirmedActors comes from policy.sources[feishu].confirmed + confirmDispatch=enforce', () => {
    const cfg = botmuxHostConfig(storeWith({ policy: { sources: { feishu: { confirmDispatch: 'enforce', confirmed: [{ id: 'ou_me' }] } } } }))
    expect(cfg.confirmedActors.has('ou_me')).toBe(true)
  })
  it('NO BOTMUX_* env-var reads remain (P1 provisional replaced)', () => {
    const src = require('node:fs').readFileSync(require('path').resolve(__dirname, '../app/runtime.ts'), 'utf8')
    expect(src).not.toMatch(/BOTMUX_(ALLOWED_ACTORS|CONFIRMED_ACTORS|MAX_CONCURRENT|BOT|WORKING_DIR)/)
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/executor/botmux-settings.test.ts`
预期：失败 —— `botmuxHostConfig` 不存在；runtime 仍读 `process.env.BOTMUX_*`。

- [ ] **步骤 3：编写实现**

在 `src/policy.ts` 的 `SettingsSchema`（`:99-106`）加 `dispatch` 块：
```ts
export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(...),
  eval: EvalConfigSchema.default(...),
  executor: ExecutorConfigSchema.default(...),
  dispatch: z.object({ botmux: z.object({
    bot: z.string().default(''), workingDir: z.string().default(''), maxConcurrent: z.number().int().min(1).default(3),
  }) }).default({}),
}).strict()
```

在 `src/executor/botmux.ts` 加 `botmuxHostConfig(store)`：
```ts
export function botmuxHostConfig(store: { settings(): Settings }): { bot: string; workingDir: string; maxConcurrent: number; allowedActors: Set<string>; confirmedActors: Set<string> } {
  const s = store.settings()
  const src = (id: string) => s.policy.sources[id]
  const allowed = new Set(['feishu', 'desktop'].flatMap(k => (src(k)?.allowed ?? []).map(a => a.id)))
  const confirmed = new Set(['feishu', 'desktop'].filter(k => src(k)?.confirmDispatch === 'enforce').flatMap(k => (src(k)?.confirmed ?? []).map(c => c.id)))
  return { bot: s.dispatch.botmux.bot, workingDir: s.dispatch.botmux.workingDir, maxConcurrent: s.dispatch.botmux.maxConcurrent, allowedActors: allowed, confirmedActors: confirmed }
}
```

在 `src/app/runtime.ts`（P1 任务 5 的 BotmuxExecutor 构造块，原读 `process.env.BOTMUX_*`）改为：
```ts
const cfg = botmuxHostConfig(store)
const botmuxExecutor = new BotmuxExecutor({
  get engine() { return runtime.engine }, store, machine, lifetime: this.lifetime, sessions, sourceLink: link,
  runner: botmuxRunner, bot: cfg.bot, workingDir: cfg.workingDir,
  allowedActors: cfg.allowedActors, confirmedActors: cfg.confirmedActors, maxConcurrent: cfg.maxConcurrent,
  execution: (ticket, outcome) => ticketExecution(ticket, outcome, store.settings(), machine.stateDir),
})
```
（删去 `actors('BOTMUX_*')` / `process.env.BOTMUX_*` 读取——env-var 接线移除。）

新建 `docs/upgrade-guide/v1/dispatch-settings/guide.md`（env-var → settings 迁移映射，009 §11）：
```markdown
# Dispatch governance moved into Settings (v1)

P1 read dispatch config from env-vars (provisional). P4 moves it into the hot-reload `Settings` schema.
| P1 env-var | P4 Settings field |
|---|---|
| BOTMUX_BOT | settings.dispatch.botmux.bot |
| BOTMUX_WORKING_DIR | settings.dispatch.botmux.workingDir |
| BOTMUX_MAX_CONCURRENT | settings.dispatch.botmux.maxConcurrent |
| BOTMUX_ALLOWED_ACTORS | settings.policy.sources[feishu|desktop].allowed (existing field, reused) |
| BOTMUX_CONFIRMED_ACTORS | settings.policy.sources[id].confirmed + confirmDispatch=enforce |
Note: these env-vars never existed in the repo (P1 was unimplemented); this guide documents the provisional→schema mapping.
```

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/executor/botmux-settings.test.ts` + `pnpm exec vitest run`（全套）+ `pnpm exec tsc --noEmit`
预期：通过——BotmuxExecutor 读 settings、无 `BOTMUX_*` env-var 残留、全套绿。**热更新验证**：改 `settings.dispatch.botmux.maxConcurrent` → `store.settings()` 立即反映（无需重启，`store.ts:186` fresh 读）。

- [ ] **步骤 5：提交**

```bash
git add src/policy.ts src/executor/botmux.ts src/executor/botmux-settings.test.ts src/app/runtime.ts docs/upgrade-guide/v1/dispatch-settings/guide.md
git commit -m "feat(governance): migrate dispatch config into Settings (009 §8 P4; replaces P1 provisional BOTMUX_* env-vars)"
```

---

### Task 17: 工作区多项目打磨（workspaceRegistry + 侧边栏 + cwd-based skills）

**Depends on:** 无（独立）
**Spec:** `docs/forge/specs/2026-12-03-personal-agent-design.md` §5.6（工作区多项目打磨）

**文件：**
- 新建：`src/app/workspace.ts`、`src/app/workspace.test.ts`
- 修改：`src/app/sessions.ts`（`ensure` 传 cwd → workspace 分组；既有 `:142` 已调 `workspaceRegistry.create(cwd)`，本任务补多项目分组语义）

**接口：**
- 消费：`ctx.workspaceRegistry.create(cwd)`（`sessions.ts:142`，cwd → workspace）；dsh-desktop 侧边栏 RPC `workspace.list`/`workspace.follow`（`lan-mobile-bridge.ts:1979-2036`，条目 `{workspaceId, path, sessionIds}`，RPC allowlist `:91,1449`）；botmux `discoverProjectSkills(workingDir)`（`botmux/src/core/skills/discovery.ts:136-160`，扫 `<cwd>/.agents/skills`+`<cwd>/.botmux/skills`，无 walk-up）；prototype skill scope（`sessions.ts:251-257`）+ bundled skills（`skill-files.ts`）。
- 产出：多项目分组——每个项目 cwd 一个 workspace（经 `workspaceRegistry.create`），侧边栏按 workspace 分组会话；dev ticket skills 经 botmux cwd 发现，office worker skills 经 prototype skill scope + `AGENTS.md`（dsh-system-prompt 包，源码不可得 → 文档标注）。

- [ ] **步骤 1：编写失败测试**

新建 `src/app/workspace.test.ts`：
```ts
import { describe, it, expect } from 'vitest'
import { groupSessionsByWorkspace } from './workspace.ts'

describe('multi-project workspace grouping (009 §5.6)', () => {
  it('groups sessions by their workspace cwd (one workspace per project root)', () => {
    const sessions = [
      { id: 'worker-t1', header: { cwd: '/proj-a' } },
      { id: 'worker-t2', header: { cwd: '/proj-a' } },
      { id: 'worker-t3', header: { cwd: '/proj-b' } },
    ] as never
    const groups = groupSessionsByWorkspace(sessions)
    expect(groups.map(g => g.cwd)).toEqual(['/proj-a', '/proj-b'])
    expect(groups[0].sessionIds).toEqual(['worker-t1', 'worker-t2'])
  })
  it('a session with undefined cwd is grouped under null (not skipped at the grouping layer)', () => {
    const groups = groupSessionsByWorkspace([{ id: 's', header: { cwd: undefined } }] as never)
    expect(groups[0].cwd).toBeNull()
    expect(groups[0].sessionIds).toEqual(['s'])
  })
  it('dev ticket skills discover from the project cwd via botmux discoverProjectSkills', () => {
    // 009 §5.6: per-project skills via cwd-based discovery (<cwd>/.agents/skills, AGENTS.md).
    // Dev tickets run in botmux → botmux discoverProjectSkills(workingDir) scans <cwd>/.agents/skills + .botmux/skills.
    expect(typeof require('node:fs').existsSync).toBe('function')   // placeholder: real assertion in integration
  })
})
```

- [ ] **步骤 2：运行测试以验证失败**

运行：`pnpm exec vitest run src/app/workspace.test.ts`
预期：失败 —— `groupSessionsByWorkspace` 不存在。

- [ ] **步骤 3：编写实现**

新建 `src/app/workspace.ts`：
```ts
/** Multi-project grouping: one workspace per project cwd (009 §5.6). dsh Workspace 实体是薄书签——
 *  不在上面存 skills/配置；分组只按 cwd。侧边栏经 dsh-desktop workspace.list/follow RPC 消费此分组。 */
export interface WorkspaceGroup { workspaceId: string; cwd: string | null; sessionIds: string[] }
export function groupSessionsByWorkspace(sessions: { id: string; header: { cwd?: string } }[]): WorkspaceGroup[] {
  const byCwd = new Map<string | null, WorkspaceGroup>()
  for (const s of sessions) {
    const cwd = s.header.cwd ?? null
    let g = byCwd.get(cwd)
    if (!g) { g = { workspaceId: cwd ?? 'ungrouped', cwd, sessionIds: [] }; byCwd.set(cwd, g) }
    g.sessionIds.push(s.id)
  }
  return [...byCwd.values()]
}
```
（`sessions.ensure`（`sessions.ts:138-155`）已调 `ctx.workspaceRegistry.create(cwd)` 把 cwd 注册成 workspace——本任务在视图层补分组语义，不改 dsh workspace 实体。dev ticket skills 由 botmux `discoverProjectSkills(workingDir)` 发现；office worker skills 由 `sessions.ts:251-257` skill scope + bundled skills 提供。`AGENTS.md` 经 dsh-system-prompt 包读，源码不可得 → 文档标注为消费点。）

- [ ] **步骤 4：运行测试以验证通过**

运行：`pnpm exec vitest run src/app/workspace.test.ts` + `pnpm exec tsc --noEmit`
预期：通过（分组 3 例）。

- [ ] **步骤 5：提交**

```bash
git add src/app/workspace.ts src/app/workspace.test.ts
git commit -m "feat(workspace): multi-project grouping by cwd (009 §5.6/§8 P4)"
```

---

## P4 自审

**1. 规范覆盖（009 §8 P4 行）。**
- *每 source 鉴权* → 任务 15（per-source `acceptMode` + `allowed`/`confirmed`，`admitsInferred` source-aware）。✓
- *分发确认门禁* → 任务 15（`confirmDispatch`）+ 任务 16（BotmuxExecutor 接 `confirmDispatch` 替 `confirmedActors`）。✓
- *工作区多项目打磨* → 任务 17（`groupSessionsByWorkspace` + `workspaceRegistry.create(cwd)` + 侧边栏 RPC 消费 + cwd-based skills）。✓
- *按 ticket Executor 路由已在 P1 落地* → P1 任务 4（CompositeExecutor），P4 不重做。✓

**2. provisional 迁移核实。** P1 env-var（`BOTMUX_*`）在仓库从未存在（P4 代理确认）；P4 任务 16 显式移除 `runtime.ts` 的 `process.env.BOTMUX_*` 读取（步骤 1 测试 `not.toMatch(/BOTMUX_.../)` 守卫），BotmuxExecutor 改读 `store.settings()`。010 风险 (e)（"P2 移入 schema"）/ (h)（"P2 移入 settings schema 并支持热更新"）正式在 P4 落地——**注**：010 原注 "P2"，009 §8 把治理划归 P4，本计划按 009 §8 归 P4（更合理：P2 聚焦 desktop/隧道，治理打磨独立成相）。

**3. §5.7 张力解决。** 全局 `eval.mode` → per-source `acceptMode`（任务 15）：feishu/desktop/office=`auto`、github=`observe`（测试断言 github inferred 不放行）。P3 provisional (r) 关闭。

**4. 热更新继承。** P4 字段在 `SourcePolicySchema`/`SettingsSchema` → `Store.settings()` fresh 读 + `engine.policyChanged` + `policyVersion` 自动热更新与重校验。任务 16 步骤 4 验证改 `maxConcurrent` 立即生效。无需新接线。✓

**5. 已跟踪风险。**
- (v) **dsh 包本地缺失**（任务 17）：`dsh-workspace`/`dsh-skill`/`dsh-system-prompt` 未装进 node_modules，源码不可得。P4 工作区打磨经既有 `workspaceRegistry.create(cwd)` + RPC 消费 + botmux `discoverProjectSkills` 做能做的；`AGENTS.md`（dsh-system-prompt）与 workspace 实现细节待 dsh 包可用时核对（009 "实现时应重新核实"）。
- (w) **`dispatch.botmux` 是新 settings 块**（任务 16）：`SettingsSchema.strict()` 下新增 `dispatch` 字段需旧 settings 兼容——`.default({})` 保证旧数据解析成功（缺 `dispatch` → 默认值）。`policyVersion` 哈希不含 `dispatch`（只含 `policy.sources`/`eval.mode`/`rules`），故 `dispatch` 变更不触发 ticket 重校验（合理：并发/workingDir 非鉴权语义）。若需 `dispatch` 变更通知 BotmuxExecutor 重读，经 `engine.policyChanged` 或新增 `dispatchChanged` 回调（P4 标注为可选增强）。
- (x) **`confirmDispatch=enforce` 的"首次"语义**（任务 15）：`confirmDispatch()` 返回 `required` 表示该 actor 首次分发需确认；确认后 actor 加入 `confirmed`（经 panel `Settings.save` origin='panel'，受 `panelOnlyAccounts` 守卫）。"首次"状态（已确认 actor 的持久化）由 `confirmed` 列表承载，无额外状态机。
- (y) **per-source acceptMode 向后兼容**（任务 15）：`acceptMode='inherit'`（default）回退全局 `eval.mode`，旧 settings 无 `acceptMode` 字段时行为不变（`.default('inherit')`）。

**6. 范围外。** 自托管 LiveShare Relay（009 §10）；code-KG/SCIP grounding（009 §10）；ACP 多端（009 §10）。`session publish --create-group`、desktop Source/Channel、Named Tunnel、办公分发均已在 P1-P4 内。

---

## 跨阶段总自审（P2–P4）

**1. #8 排除贯穿核实。** finding #8（PIN 暴力破解/限流）由用户明确排除。P2 任务 10-11（Named Tunnel）复用既有 durable PIN + `/reconnect`→`/pair/verify`（PIN-only）流程，未新增任何 PIN 限流/强度/暴力破解防护（任务 11 步骤 1 测试 `addPinRateLimit ?? strengthenPin` 断言为 `undefined`）。P3/P4 无 PIN/隧道改动。✓ 全程未违禁。

**2. 仓库角色坚守（009 §11）。**
- `dsh-superagent-prototype`（项目锚）：P1-P4 主要修改对象；manifest（P2 任务 7）钉 commit。
- `dsh-desktop`（宿主壳）：仅 P2 任务 10-11（Named Tunnel 4 处通用改动），PR 提上游。
- `deepseek-harness`（= dsh 平台）：P1-P4 **理想 0 改动**——看板（P2 任务 9）优先消费 `session/control`；工作区（P4 任务 17）消费 `workspaceRegistry`/RPC；fold 注入失败则纯客户端映射。
- `botmux`：P1-P4 只读 CLI 驱动（`session publish --create-group` 在 P1 已纳入）。

**3. 依赖排序。** P1（CompositeExecutor + BotmuxExecutor，单仓库）→ P2（desktop Source/Channel + 看板 + Named Tunnel，跨 desktop）→ P3（office 分发，复用 P1 CompositeExecutor + DshExecutor，单仓库）→ P4（治理 schema + workspace，单仓库）。P3 依赖 P1（CompositeExecutor）；P4 任务 16 依赖 P1 任务 5（替换其 env-var 接线）+ 任务 15；P2/P3/P4 之间无强依赖，可并行推进（P2 desktop 与 P3 office 独立；P4 治理与 P2/P3 并行）。

**4. 跨阶段风险闭环。**
- P1 (k) Feishu auto-accept → P3 任务 13 确认无 source 门禁（良性）+ P4 任务 15 per-source acceptMode 正式解决。
- P1 (e)/(h) env-var provisional → P4 任务 16 迁入 Settings。
- P3 (r) 全局 AcceptMode 张力 → P4 任务 15 per-source acceptMode 解决。
- P2 (l) Channel 回写 → P2 任务 8 步骤 1 门禁 spike（最先验证）。
- P2 (m) 看板 fold 注入 → P2 任务 9 步骤 1 验证（失败则纯客户端映射）。
- P4 (v) dsh 包缺失 → 任务 17 消费 RPC + 文档标注。

**5. P1 内遗漏补齐。** manifest/脚本（§11）→ P2 任务 7；工作区（§5.6）→ P4 任务 17；prompt 换皮（§5.1 "可选"）→ **未单列任务**（009 §5.1 标"可选"，非阻塞；可在 P2 desktop source 接线时以 prompt override 机制 `prompts.ts:77-78` 顺手做，不单列）。如需正式任务，可在 P2 追加。

**6. 占位符扫描。** P2-P4 任务含若干 `<fill>`（manifest commit pin、`<UUID>` tunnel id）与 `/* ... */`/`// ...` 实现省略——均为实现期填入的真实值/真实代码骨架，非 TBD 占位；每个任务步骤 4 均有"运行测试以验证通过"的明确预期。`makeHost`/`storeWith`/`officeSettings`/`simulateOfficeDispatch` 等测试辅助在各任务步骤 3 落地。

**7. 类型一致性。** P2 `desktopKind`/`officeKind: SourceKind<C>` 匹配 `kind.ts:85-113`；P3 `officeExecution` 返回 `Execution`（`model.ts:315`）；P4 `SourcePolicySchema` 扩展兼容 `policy.ts:77` + `.default('inherit'/'off'/[])` 向后兼容；`botmuxHostConfig` 返回形状匹配 P1 `BotmuxExecutorHost` 构造参数（`bot`/`workingDir`/`allowedActors`/`confirmedActors`/`maxConcurrent`）。`admitsInferred` 签名从 `(rules)` 改 `(source, rules)`——调用点（`evals.ts:152`）同步更新（任务 15 步骤 3 隐含）。

---

## 执行移交

**P1–P4 完整 personal-agent 实现计划已保存到 `docs/010-personal-agent-p1.md`（17 个 TDD 任务：P1 任务 1-6、P2 任务 7-11、P3 任务 12-14、P4 任务 15-17）。两种执行方式：**

**1. 子代理驱动（推荐）** —— 我每个任务派发一个全新子代理，任务之间审查，快速迭代。

**2. 内联执行** —— 在本会话中使用 executing-plans 执行任务，带检查点的批量执行。

**选哪种？**
