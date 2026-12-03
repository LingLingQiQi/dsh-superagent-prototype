# Personal Agent —— 将 superagent 改造为个人分发器（最终设计 spec）

> **状态:** 最终（已批准，待 /forge 实现）
> **日期:** 2026-12-03
> **来源:** 整合自 `docs/009-personal-agent.md`（设计草案）与 `docs/010-personal-agent-p1.md`（P1–P4 实现计划）的设计与审计结论
> **相关:** 001-domain、003-execution、006-deployment、007-architecture、008-cookbook
> **范围:** P1–P4 全阶段。本 spec 描述架构与锁定决策；落地任务见 `docs/forge/plans/2026-12-03-personal-agent.md`。
> **范围说明:** 本设计将 dsh-superagent *原型* 从「单仓库自治编码治理器」改造为「个人办公分发器」。它是在现有原型之上的衍生设计，不描述 DeepSeek 内部的 superagent，也不描述《Exploring Super-agent Design》中的版本。所有文件引用均来自代码库审计的锚点，实现时应重新核实。

## 1. 目标

将 superagent（以 dsh bundle 形式运行）打造成一个**个人 agent**：常驻 Mac Studio，可从手机 / 桌面 / 网页访问，并将工作**分发**到各个执行支路。

- **P1（新增）**：开发 → botmux（由 botmux 驱动 Claude Code）的分发路径，叠加在 superagent 原有的 GitHub→DshExecutor 自治治理之上（原治理保留不动）；用户随后在 botmux 的飞书群和 Web Terminal 中跟进开发工作。
- superagent 是唯一的入口和分发器，它**不**亲自执行工作。
- 顶层交互层 = 改造后的 dsh-desktop（Electron，内嵌 dsh web Host + 自带 cloudflared 隧道），其下是 superagent（纯路由分发器），最底是 dsh runtime——**三层模型**。

## 2. 背景与约束

- 如今的 superagent 是一个单仓库、单 orchestrator 的自治编码治理器（001、007）。它的 orchestrator 是一个**纯路由器**——设计上不亲自干活（`prompts/shared.md`、`src/app/tools/main.ts`）。一切流程均为 Trigger → Eval → Ticket → worker Session（001-domain）。
- dsh 提供了多端实时客户端基座：一个 web Host 进程持有所有活跃 agent；浏览器通过 `/api/remote.mux` 接入（`packages/api/gateway/src/stream-protocol.ts:7`）；`session/follow` + `session/control` 流提供单会话与全局会话的实时视图（`packages/api/session-controller/src/index.ts:583,604`）；按 ID 恢复、无缺口的 `seq` 游标（`packages/api/session-controller/src/client/transport.ts:171,177,206-277`）；bundle 拉起的 worker 会话会自动出现在每个端的侧边栏（`packages/session-query/session-query/src/corpus.ts:62-87`、`packages/subagent/subagent/src/child-agent.ts:146,150`）。
- botmux 可作为子支路被程序化驱动：`botmux session start --headless ... --prompt-file` + `session publish --create-group` + `session result/wait`（`src/cli/session-command.ts:15-24,225-238`），外加 `POST /api/trigger` 和 `botmux goal run`。
- 用户环境以飞书为中心；Mac Studio 必须 7×24 运行（锁屏无碍，但必须阻止系统睡眠——见 006-deployment）。

## 3. 决策（已锁定）

1. **Hub = superagent 作为 dsh bundle** 运行在 Mac Studio 的 web Host 上；该 Host 由改造后的 dsh-desktop（Electron）spawn 为单子进程（desktop = 顶层交互层，内嵌 Host + 自带隧道）。superagent 是唯一的入口/分发点（不是 botmux，也不是从零搭建的运行时）。
2. **Orchestrator 保持纯路由器。** 不赋能，不修改 whitelist / prompt 让它亲自干活。所有工作都走分发。
3. **P1 范围 = 在原有分发之上新增开发→botmux 路径。** 原有 GitHub Source → Eval/Policy 治理 → DshExecutor 本地自治治理**保留不动**；新增 Feishu（过渡）/desktop Source 的开发请求 → BotmuxExecutor。办公分发（文档/调研/oncall）推迟到 P3。
4. **Ingress = 自建 desktop Source**（dsh Web UI 面板向 superagent POST）。P1 阶段先用现有 Feishu Source 作为过渡 ingress；desktop Source 在 P2 落地。
5. **开发执行支路 = botmux**，通过新建的 `BotmuxExecutor` 接入（实现 Executor 端口，与保留的 `DshExecutor` 并列、共存）。
6. **多端 = dsh Web UI**（浏览器 / 指向 Mac Studio web Host 的薄壳）。ACP 仅限本地 stdio，**不是**多端方案。
7. **工作区 = dsh `workspaceRegistry` + 基于 cwd 的 skills**（`.agents/skills`、`AGENTS.md`）。不新建 Project 实体；不要把 dsh Workspace 实体当作配置容器（它只是一个薄的目录书签——见 5.6）。
8. **跨网 = desktop 内置 cloudflared tunnel**。desktop 已内置 cloudflared 二进制 + Pinggy 兜底（均出站，不开端口）；当前仅 Quick Tunnel（随机临时域名）。24/7 需升级为 **Named Tunnel**（稳定自定义域名，免费，需 Cloudflare 账号 + 域名托管到 Cloudflare DNS）+ 常驻 + 持久化（见 5.8）。不另起外部 cloudflared，不自建中继。
9. **路由按 Source 区分（P1 即做）。** GitHub Source 触发 → `DshExecutor`（原自治治理）；Feishu/desktop Source 触发 → `BotmuxExecutor`（新开发分发）。Engine 只持有一个 `executor: Executor` 实例（`src/core/part.ts:13`），故 P1 即需一个**路由复合 executor** 按 ticket 的 source 机械路由（非 LLM 判定）。**未识别的 source 默认路由到 `DshExecutor`**，以保留原治理行为不破。
10. **仓库管理 = sibling 仓库就地改 + 通用改动提上游、衍生留本地（见 §11）。** 不做拷贝型 Monorepo（会切断 dsh/desktop/botmux 上游）。superagent-prototype 为项目锚（spec + manifest + 胶水）；dsh / botmux 当只读依赖；desktop 的通用 24/7 隧道改动尽量作为 PR 提回上游，personal-agent 专属代码留 superagent-prototype。

## 4. 架构

```
                     Mac Studio (24/7) — repurposed dsh-desktop (Electron host)
   ┌────────────────────────────────────────────────────────────────────┐
   │  dsh-desktop (Electron) — top interaction layer                    │
   │   ├─ spawns ONE dsh web Host child (loopback 127.0.0.1:random)     │
   │   │    ├─ superagent bundle                                        │
   │   │    │    orchestrator = pure router (lightly re-skinned)        │
   │   │    │    ├─ composite Executor (routes by Source)               │
   │   │    │    │    ├─ GitHub Source → DshExecutor (original gov.)    │
   │   │    │    │    └─ Feishu/desktop Source → BotmuxExecutor (dev)   │
   │   │    │    └─ governance: Eval/Policy/Mandate (auto-accept dev)   │
   │   │    ├─ ingress: GitHub (kept) + Feishu (P1) → desktop (P2)      │
   │   │    ├─ dsh Web UI + sidebar + workspaceRegistry + skills        │
   │   │    └─ single Host process = all real-time visibility           │
   │   ├─ built-in tunnel: cloudflared (Quick today → Named for 24/7)   │
   │   └─ mobile bridge: pairing + durable PIN (auth half exists)       │
   └────────────┬─────────────────────────────────┬─────────────────────┘
   multi-device: phone=mobile bridge · desktop+web → Host   dev dispatch (fire-and-forget)
        │                                          │
   ┌────┴────┐ ┌────┴────┐ ┌────┴────┐       ┌─────▼─────┐
   │ phone   │ │ desktop │ │  web    │       │  botmux   │ → Claude Code
   │ (mobile │ │ (browser│ │ (browser│       │ session   │   (builds Feishu group,
   │  bridge)│ │  /shell)│ │  )      │       │  start +  │    hands PRD, runs,
   └─────────┘ └─────────┘ └─────────┘       │  publish) │    returns progress)
                                              └─────┬─────┘
                          user follows dev live in botmux Feishu group / Web Terminal
                          (superagent is out of the dev interaction loop)
   cross-network: desktop built-in cloudflared → stable HTTPS (Named Tunnel, free)
```

## 5. 组件

### 5.1 superagent bundle —— orchestrator（纯路由器，叠加开发分发）
- 在 Mac Studio 上以 `dsh --profile web` 常驻运行。
- **原有 GitHub Source + 仓库治理 + repo 门禁保留不动**（继续自治治理 GitHub 仓库）。新增 Feishu（过渡 P1）/desktop（P2）Source 作为个人开发入口。
- Orchestrator 保持纯路由器角色不变：Trigger → Eval → Ticket 的流程照旧；按 Source 的路由交给复合 executor（见 5.2 / 决策 #9），不在 orchestrator 内做 LLM 判定。
- 可选：通过 **prompt override 机制**（`src/app/prompts.ts:77-78`、`orchestrator_prompts_save`）为 orchestrator 轻量换皮，让它接受 Feishu/desktop 的个人开发请求为 Ticket（原 GitHub 治理行为不变）——无需改代码。

### 5.2 BotmuxExecutor（开发 Ticket executor）
- 新建类 `BotmuxExecutor implements Executor`，与 `DshExecutor` 并列（`src/executor/dsh.ts:207`）。
- **Executor 端口只有 `start`/`deliver`/`stop` 三个方法**（`src/core/ports.ts:59-69`），无 `resume`/`cancel`；状态不是 pull，而是 Executor 经 Engine 回调 **push**（`assignmentStarted`/`inputsDelivered`/`inputsRead`/`turnEnded`/`deliveryFailed`/`assignmentInterrupted`/`report`，`src/core/engine.ts:269-270`）。BotmuxExecutor 轮询 botmux 后通过这些回调上报——无需事件订阅。
- 接到 `start`（只入队不阻塞，`src/core/ports.ts:57-58`）时：
  1. **prompt 来源 = trigger 正文**：从 `ticket.origin.triggerId` 经 `store.triggers.get(...)` 取 origin Trigger 的 `text` 写入临时 prompt 文件（镜像 `DshExecutor` 的 `sourceTrigger`，`src/executor/dsh.ts:84`）。**注意：`execution.assignment` 字段是路由备注/作用域说明，不是发给 Claude Code 的 prompt**——`ticketExecution` 故意不含 trigger 正文。
  2. **非阻塞**起 botmux session：`botmux session start` 硬编码 `--wait` 会阻塞到首轮完成（`src/cli/session-command.ts:351`），会卡住 superagent 的 Effects 队列。必须二选一：① background 多个 `session start`；② 走底层 `botmux headless create`+`headless run`（不带 `--wait`）+ 事后 `headless wait`/`result`（`src/cli/headless-command.ts:544-591`）。拿到 `sessionId`/`headlessId`。
  3. **`botmux session publish <sessionId> --create-group --name "task: <ticket>"`（P1 必做）** → 建飞书群并把会话绑定到该群，拿到 `chatId`（`oc_*`）。**这是用户在飞书群跟进开发的前提——不调则会话不绑群。** best-effort：失败只告警不致命（会话已起、Claude Code 已在跑），用户仍可走 botmux Web Terminal，结果经 `ready` 摘要回 Channel；owner 可手动补绑。
  4. 向 ticket 的 Channel 发确认："Dispatched to botmux. Track: <group link>."。用户随后在 botmux 中跟进；**superagent 退出开发交互回路。**
- **并发**：每个 Ticket 独立 worker session，并发跑，上限 `maxConcurrent`（P1 默认 3），由 `BotmuxExecutor` 自管槽位。N 个并发 dev ticket → N 个并发 botmux session（每 session 一个 Claude Code 进程）。
- **状态/完成**：轮询 `botmux headless result <headlessId> --json`（turn 级状态 `running|completed|failed|interrupted|not_found` 共 5 值，`src/services/trigger-types.ts:206`；`not_found` 在本地 headless 记录缺失或 daemon 重启丢记录时出现，封装器按终态处理）；映射到 Assignment 生命周期（`pending→running→ended`，001-domain）并经 Engine 回调 push。开发 ticket **没有可订阅的 DSH worker session**，这是与 `DshExecutor` 订阅 DSH 事件（`dsh.ts:477-512`）的根本区别。
- **`deliver`（follow-up 消息）**：新消息到运行中 ticket → `executor.deliver`（`src/core/tickets.ts:243`）。`DshExecutor` 用 `'steer'` 在当前 turn 下一步插话（`dsh.ts:329-342`）；**botmux 无 mid-turn steer，只支持 queue**——`BotmuxExecutor.deliver` → `botmux headless send` 是把消息排成当前 turn 结束后的**新 turn**（`src/core/trigger-session.ts:815,1735`、`src/core/session-turn-queue.ts:30`）。对开发任务这更自然（不打断 Claude Code 正在跑的命令），但语义不同于 DshExecutor。**一个 assignment = 一个 botmux 会话 = N 个 turn**：首个 trigger 为 `current`，follow-up 排入 `queued`，`turnEnded` 仅在 `queued` 耗尽时发。
- **`deliver` 不能裸转发**：`deliver(ticket)` 对 `trigger` 类输入只有 `triggerId`，取正文要 `store.triggers.get(triggerId)`，取来源链接要 `host.sourceLink(trigger)`（`dsh.ts:59-82,121-125,156-163`）。BotmuxExecutor 需等价 host 依赖才能格式化消息（附来源链接）再 `headless send`。
- 完成时：向 Channel 发一条简短结果摘要。
- **`resume()` 不在 Executor 接口上**，是 `DshExecutor` 私有方法，由 `Runtime` 直接调（`src/app/runtime.ts:214`）。BotmuxExecutor 也须实现等价 `resume`（重启后重新轮询已持久化的 botmux `headlessId` 恢复状态，并重新启动因 `afterCommit` 未在崩溃中幸存的待处理任务）——见风险 #2。
- **没有本地 worktree，没有 DSH worker session**——执行环境由 botmux 持有。「目录」概念对应 botmux 的 `--working-dir`（P1 经 `BOTMUX_WORKING_DIR` 配置，指向真实仓库路径；`ticketExecution` 算出的 worktree 路径 BotmuxExecutor 从不创建）。
- **P1 路由（叠加，非替换）：** BotmuxExecutor **不是**唯一 Executor——它与原有 `DshExecutor` 共存。Engine 只持有一个 `executor: Executor` 实例（`src/core/part.ts:13`），故 P1 即需一个**路由复合 executor**：按 ticket 的 source 机械路由——GitHub Source → `DshExecutor`（原自治治理保留），Feishu/desktop Source → `BotmuxExecutor`（新开发分发，见决策 #9）。复合 executor 实现 `start`/`deliver`/`stop` 并按 source 委派给对应后端；Runtime 的生命周期方法（`install`/`resume`/`shutdown`/`dispose`/`prepare`/`activeCount`）需委派给两个后端（见风险 #2）。

### 5.3 Ingress —— desktop Source + Channel（P2）；过渡期用 Feishu Source（P1）
- **P1：** 复用现有 Feishu Source（`src/sources/feishu-loops.ts`）。用户在飞书（手机或桌面飞书）@ superagent 提开发请求。零新增 ingress 代码。
- **P2：** 新建 `desktop` Source 类型，参照 cookbook 的 webhook 方案（`docs/008-cookbook.md`）。dsh Web UI 的 superagent 面板 POST 消息 → Source 产生 Trigger → `ctx.receive(trigger)`（`src/sources/host.ts:42`）。配套的 `desktop` Channel 通过订阅该线程 outbox（经 orchestrator 状态流）把回复渲染回面板。**Channel 回写是 P2 风险最高的一块，必须最先验证**（见风险 #4）。
- desktop Source 在其 threads/sessions 上设置 `cwd`，使其冷态时仍在列表中可见（SessionCorpus 会跳过 cwd 未定义的冷会话）。

### 5.4 通用客户端 —— dsh Web UI（多端实时）
- **desktop 内嵌 dsh Host（三层模型）。** 改造后的 dsh-desktop（Electron）是顶层交互层，它 spawn 一个 dsh web Host 子进程（绑定 `127.0.0.1:random` loopback，`src/main/shell/backend/host-process.ts:125`）；superagent bundle 跑在该 Host 上。三层：`Electron(desktop) ⊃ dsh web Host ⊃ superagent bundle`。桌面 = desktop 自身（嵌入完整 dsh Web UI）；网页 = 浏览器经隧道访问 Host 的 Web UI；手机 = desktop 的 mobile bridge（经隧道访问，curated 移动端 UI，见 5.8）。Mac Studio 上始终只此一个 web Host 进程服务所有客户端。
- 每个通过 cookie 鉴权的浏览器都是一个 owner Peer（`packages/api/remote-access/src/index.ts:138-143`），既能看也能控（prompt/cancel/fork）。
- dsh 已免费提供：带每会话状态的侧边栏（`packages/client/ui-workspace/src/client/rows/Rows.tsx:288-334`、`ui-session-status`）、跨工作区 session corpus、实时 `session/follow` + `session/control`、按 ID 的重连安全恢复。
- **开发 ticket 的重要细节：** 开发执行（Claude Code）在 **botmux** 中，不在 dsh 会话中。所以 dsh 侧边栏**不**实时展示开发工作——它展示 orchestrator + ticket 分发状态，ticket 链出到 botmux 飞书群 / Web Terminal，实时开发进度在那里看。dsh 多会话实时面板对**办公** worker 会话（P3）最有价值，那些才是 Host 内的 dsh 会话。

### 5.5 Ticket 看板视图 + ticket↔session 投影（P2）
- dsh Web UI 中的新 slot 视图，消费 `session/control`（全局会话投影流）+ 一个注册的 `sessionProjections` fold（`packages/api/session-controller/src/list.ts:66-77` 是范例），把每个 ticket 映射到其分发状态与 botmux 群链接。
- 开发 ticket：分发状态 + 指向 botmux 飞书群 / Web Terminal 的链接（实时开发视图在 botmux）。
- 办公 ticket（P3）：点击 → Host 内 worker 会话的实时 `session/follow`。
- 数据已经在链路上了；只需新增视图 + 投影 fold。`sessionProjections` fold 为**可选增强**——仅当 bundle 能注入该服务时才注册；否则纯客户端按 `worker-<ticketId>` 会话 id 约定 + botmux `chatId` 做映射，0 dsh 改动（§11 优先消费现有 API）。

### 5.6 工作区 —— dsh workspaceRegistry + 基于 cwd 的 skills
- 用 dsh 的 `workspaceRegistry` + workspace controller（web profile）做多项目分组与会话侧边栏。
- 每项目 skills / `AGENTS.md` 通过**基于 cwd 的发现**（`.agents/skills`、`.dsh/skills`、工作区目录下的 `AGENTS.md`；`packages/skill/skill-filesystem/README.md:48-56`、`packages/context/agent-instructions/README.md:34`）。全局 skills（`~/.dsh/skills`、`~/.agents/skills`）在工作区间**共享**——要完全隔离，就把所有东西放在工作区目录下。
- MCP 服务器是 profile 级的（`packages/mcp/mcp-manager/README.md:70`），因此跨工作区共享；暂时接受这一点。
- dsh Workspace 实体是一个薄书签；**不要**在上面存 skills/配置。

### 5.7 治理 —— 原治理保留 + 新开发 ingress 自动接受
- **原 repo 门禁保留不动**：GitHub Source + 仓库治理 + `src/deployment.ts:91` 的 repo 硬门禁 + `pullEndNotices`（`src/app/runtime.ts:149-152`）全部照旧，不放宽（原自治治理继续工作）。
- Eval/Policy：把**新**开发 ingress（Feishu P1 / desktop P2）设为 `auto` 接受模式，使个人开发请求无需人工门禁即成为 Ticket（GitHub 侧的 Eval/Policy 行为不变）。**但**对实际分发（`BotmuxExecutor.start` 会建飞书群 + 启动 Claude Code = 不可逆副作用）加 source-auth 门禁（准入 `allowedActors` + 首次分发确认 `confirmedActors`），并可选地对每个 source 的首次分发做一次人工确认。
- **`eval.mode` 当前为全局**（`src/policy.ts:84`），无 per-source acceptMode。P1/P3 把全局置 `auto` 是 **provisional**——这会同时把 GitHub 置 auto，与「GitHub 行为不变」有张力。**P4 正式解决**：给 `SourcePolicySchema`（`policy.ts:77`）加 per-source `acceptMode`（`feishu`/`desktop`/`office`=`auto`、`github`=`observe`），`admitsInferred` 改 source-aware。P1/P3 在此之前接受 provisional 状态。
- **P1 预验证项（风险 #k）**：须确认现有 Eval/Policy 对 `feishu` source 放行（无 GitHub 专属门禁/actor 映射挡道），否则 Feishu trigger 不成 Ticket、整链不起。代码审计确认 `policy.gate`/`machineGate`（`policy.ts:191-211,171-188`）只用 `trigger.actor.source` 作 map key 查 `policy.sources[source]`，无 github/feishu/desktop switch——**良性**。接线后仍须用真实 feishu trigger 验证 accept。

### 5.8 跨网 —— desktop 内置 cloudflared tunnel（Quick → Named）
- **desktop 已内置隧道能力，不另起外部 cloudflared。** desktop 进程 spawn 一个 dsh web Host 子进程（绑定 `127.0.0.1:random` loopback，`src/main/shell/backend/host-process.ts:125`），其 `src/main/mobile/` 自带 cloudflared 二进制（pinned `2026.8.2`，`src/main/mobile/cloudflared-tunnel.ts:15`）+ Pinggy（SSH 反向隧道）兜底，均为出站隧道，不开入站端口。手机经 desktop 的 mobile bridge（`LanMobileBridge`，绑 `0.0.0.0:43127`，RPC allowlist 代理到 loopback Host）访问。
- **现状 = 仅 Quick Tunnel（临时随机域名），不满足 24/7。** desktop 当前唯一调用是 `cloudflared tunnel --url http://127.0.0.1:<port>`（`src/main/mobile/cloudflared-tunnel.ts:364`），产出随机 `*.trycloudflare.com`，每次 desktop 重启或 Pinggy 60 分钟过期（`PINGGY_TTL_MS`，`lan-mobile-bridge.ts:33`）就变。所有会话状态在内存，隧道 URL / pairing token 不落盘（`lan-mobile-bridge.ts:266-268` 的 `stop()` 全清）。**手机端无法跨 URL 变化保持连接**——README:74 明确「桌面端断开连接后，手机会话随即失效」，手机必须重新扫码配对。即「临时 URL 手机怎么稳定访问」的疑问，现状答案是**不稳定**，靠每次重新配对。
- **24/7 解法 = Quick Tunnel 升级为 Named Tunnel + 常驻 + 持久化（免费）。** Named Tunnel 给稳定自定义域名（如 `agent.<yourdomain>.com`），免费（Free plan 即可），唯一「成本」是要一个 Cloudflare 账号 + 一个托管到 Cloudflare DNS 的域名（已有域名改 nameserver 免费）。具体代码改动：
  1. `src/main/mobile/cloudflared-tunnel.ts`：新增 named-tunnel 模式（`cloudflared tunnel run <name> --config <yaml>` + credentials JSON），替换 `tunnel --url`；并加一次性 setup（`tunnel login` 产 `cert.pem` → `tunnel create <name>` 产 `<UUID>.json` → `tunnel route dns <name> <hostname>` 绑稳定域名）。
  2. 新增持久化模块（并列 `pairing-pin-store.ts`）：把 tunnel name / credentials 路径 / 稳定 hostname 落盘到 `userData`，重启复用。
  3. `LanMobileBridge` 的 `createCloudflareTunnel` 注入接缝（`lan-mobile-bridge.ts:430-442`）：检测到持久化 named-tunnel 配置则起 named tunnel，否则保留 Quick Tunnel 兜底。**经注入实现，不改 bridge 主体**（若上游 PR 要求改 `startCloudflareInstance` 主体，可平移）。
  4. **常驻启动点 = `app.ts:1547`（Host 就绪后）**，app 启动即常驻起 tunnel。**锚点纠正**：009 草案曾标 `app.ts:1412-1413` 为隧道常驻点——代码审计确认该处实为 toggle-devtools 菜单处理器；现状隧道仅在 `mobile-window.ts:84-87`（配对窗口打开时）起。常驻点改为 `app.ts:1547`；`mobile-window.ts` 的 `toggleTunnel` 保留给配对 UI 进度显示，变为幂等。
- **鉴权半成品已就绪：durable PIN + reconnect-via-PIN 流程已存在。** 持久化 PIN（`pairing-pin-store.ts` → `mobile-pairing-pin.json`）开启后，`/reconnect`（tunnel 模式）→ `/pair/verify` **只校验 PIN 不校验 pairing token**（`lan-mobile-bridge.ts:960-965,1017-1049`），即可发新 session cookie。即「稳定 URL + durable PIN」即可实现**零扫码重连**：重启后手机访问书签里的稳定域名 → `/reconnect` → PIN 页 → 输 PIN → 新 cookie。今天唯一缺的就是稳定 URL。session cookie 机制、reconnect/verify 流程、durable PIN store、bridge 代理逻辑都无需改。
- **硬约束（#8 排除）：** Named Tunnel **复用既有 durable PIN + `/reconnect`→`/pair/verify`（PIN-only）流程，原样不动**。**不新增任何 PIN 限流 / 强度 / 暴力破解防护改动**（用户明确排除 finding #8："除了第8个，其他的都采纳"）。P2 只补"稳定 URL"这一缺失项。
- 仅内网兜底：desktop 的 `LanMobileBridge` 本就绑 `0.0.0.0:43127`（同网段直连，QR 5 分钟 pairing token）；无需额外内网配置。**注意：绑定 `0.0.0.0` 意味着该端口对整个 LAN 暴露（非仅 loopback）**，安全性完全依赖 pairing token（配对窗口 5 分钟、单次有效）与 RPC allowlist（只代理白名单方法到 loopback Host）；同网段任何设备在配对窗口内均可尝试连接。P1 接受此风险（内网信任域 + 短窗口 token + allowlist 三重缓解），P2 可收紧为绑定具体内网接口或加 mTLS。
- 自托管 LiveShare Relay（`packages/experimental/liveshare/`）是未来中继式多观众共享的选项；当前不在范围内。

## 6. 关键设计约束（必须坚守）

1. **单一 web Host 进程。** superagent + 所有 Host 内 worker 会话必须跑在同一个 dsh web Host 进程里，才能让每个端都有完整实时可见性。**desktop embedding 天然满足**：desktop 只 spawn 一个 Host 子进程（`src/main/shell/backend/host-process.ts:125`），即决策 #1 的「superagent 作为 dsh bundle 运行在 web Host 上」由 desktop 承载。**不要**把 worker 跑成独立的 `dsh headless` 进程（web Host 只能看到冷记录并撞上 `session/agent-busy`）。开发工作的分流：GitHub 侧开发走 `DshExecutor`（Host 内，实时可见）；Feishu/desktop 侧开发走 `BotmuxExecutor`（外部 botmux，设计上即外部，在 botmux 界面查看，不在 dsh）。
2. **对程序化拉起的会话设置 `cwd`**，使冷会话仍能在列表中可见（SessionCorpus 会跳过 cwd 未定义的冷会话）。
3. **阻止 Mac Studio 系统睡眠**（`pmset -a sleep 0 displaysleep 0 disksleep 0`）+ LaunchAgent 在登出/重启后存活（006-deployment）；锁屏无碍。本次设计工作中，一次睡眠就中断了一个长跑的调研 agent——7×24 的前提必须强制执行。
4. **Orchestrator 保持路由器。** 不要给它的 whitelist（`src/app/sessions.ts:263`）加 `write`/`web`/`subagent`，也不要改它的角色。所有工作都走分发。

## 7. 数据流

### 7.1 开发分发流（P1）
1. 用户在飞书（手机/桌面）@ superagent 提开发请求。
2. Feishu Source → Trigger → Eval（自动接受）→ orchestrator 路由 → accept → 开发 Ticket。
3. 分发门禁通过（source-auth `allowedActors` + 按 5.7 的首次分发确认 `confirmedActors`）→ `BotmuxExecutor.start`：写 PRD（trigger 正文），**非阻塞**起 botmux session（见 5.2 的 `--wait` 坑）→ sessionId，`session publish --create-group` → 飞书群。
4. Channel 发："Dispatched to botmux. Track here: <group link>."。superagent 至此退出开发交互回路。
5. `BotmuxExecutor` 轮询 `headless result` → 完成时向 Channel 发摘要。
6. 用户在 botmux 的飞书群 / Web Terminal 跟进实时开发进度。
7. **运行中任务收到 follow-up，两条路径**：
   - **路径 A（主）**：用户直接在 botmux 飞书群回复 → botmux 排队为新 turn（`action:'queued'`，见 5.2），superagent 不参与。
   - **路径 B**：用户从 superagent 入口（@ superagent / desktop 面板）发 → `executor.deliver` → `BotmuxExecutor` 格式化（附来源链接）后 `botmux headless send` → 同样排成新 turn（非 mid-turn steer，见 5.2）。

### 7.2 多端实时查看流
- **Orchestrator + ticket 看板：** 任意浏览器（手机/网页/桌面）打开 Mac Studio web Host，follow `session/control`（全部 ticket/会话）+ `session/follow`（选中会话）。重连 / 换端 → 按 ID 恢复，无缺口 `seq` 重放，不丢事件。
- **开发实时进度：** 在 botmux 的界面查看（不在 dsh），通过 ticket 里的群链接到达。

## 8. 分阶段落地

| 阶段 | 范围 | 验证什么 |
|---|---|---|
| **P1** | 路由复合 executor（按 Source：GitHub→Dsh、Feishu/desktop→Botmux）· `BotmuxExecutor`（与 DshExecutor 共存，含 `session publish --create-group` 绑飞书群）· 过渡 Feishu ingress（自动接受 + 分发鉴权门禁）· 原 GitHub 治理 + repo 门禁保留 · 阻止睡眠 · dsh Web UI 原样查看 orchestrator + ticket 状态 | 新增分发链：Feishu → superagent → botmux → Claude Code → 飞书群；原 GitHub 治理不受影响；orchestrator 的多端查看 |
| **P2** | desktop Source + Channel（先验证回写）· ticket 看板视图 + ticket↔session 投影 · desktop 内置 cloudflared 升级 Named Tunnel（24/7 稳定域名 + durable PIN 零扫码重连，#8 排除——不改 PIN）· 项目锚 manifest + dev/run 脚本 | 统一的桌面发送+查看；跨网手机稳定访问（无需重扫码） |
| **P3** | 办公分发：worker Ticket（scratch 目录，无 worktree）做文档/调研/oncall · 办公 ingress 自动接受（复用 DshExecutor，无需新机制）· 这些 worker 会话在 dsh 侧边栏实时可见 | superagent 成为通用办公分发器 |
| **P4** | 治理打磨：per-source `acceptMode`（解决 P1/P3 provisional）· 分发确认门禁 `confirmDispatch` · settings schema 统一 governance（迁移 P1 provisional `BOTMUX_*` env-var，热更新）· 工作区多项目打磨（按 ticket Executor 路由已在 P1 落地） | 安全 + 多模式共存 |

## 9. 风险与待确认问题

1. **Executor 接口适配。** Executor 端口只有 `start`/`deliver`/`stop`（`src/core/ports.ts:59-69`），无 `resume`/`cancel`；状态经 Engine 回调 push（`src/core/engine.ts:269-270`）而非 pull。`BotmuxExecutor` 轮询 botmux 后通过回调上报即可，**无需事件订阅**。botmux turn 级状态（`running|completed|failed|interrupted|not_found` 共 5 值）到 Assignment 生命周期（`pending→running→ended`）的映射，以及 `DshExecutor` 从 DSH 事件订阅获取的细粒度状态（如 `inputsRead`/`turnEnded`）在轮询模型下如何近似或省略——**解决**：`inputsRead` 在 `deliver` 成功后即发（botmux 无 read 事件，treat delivered as read）；`turnEnded` 仅在 `queued` 耗尽时发。
2. **Runtime 与 DshExecutor 的耦合（超出接口），P1 需复合 executor 承接。** Runtime 字段类型是 `DshExecutor` 而非 `Executor`（`src/app/runtime.ts:68`），还直接调 `install`/`resume`/`shutdown`/`dispose`/`prepare`/`activeCount`——这些都不在 Executor 接口上。**解决**：`CompositeExecutor` 持有两个具体后端（`DshExecutor` + `BotmuxExecutor`）并转发全部生命周期调用；`shutdown` 用 `Promise.allSettled` 并发（避免一个后端卡住阻塞另一个）。Runtime 字段重类型化为 `CompositeExecutor`；`http.ts` 的 `Pick<DshExecutor,'activeCount'>` 放宽为 `Pick<CompositeExecutor,'activeCount'>`。
3. **按 ticket 的 Executor 路由（P1 即做，按 Source）。** 复合 executor 按 ticket 的 source 机械路由：GitHub→DshExecutor，Feishu/desktop→BotmuxExecutor，未知→DshExecutor（决策 #9）。ticket/trigger 模型可靠携带 source 标识：复合 executor 从 `ticket` 经 `store.triggers.get(ticket.origin.triggerId)` 读出 source 并路由（内联 `sourceTrigger` 的查找，`dsh.ts:84`，避免加载完整 DshExecutor 运行时）。P3 加办公分发后，办公 ticket（`source:'office'`）同样经复合 executor 默认路由到 `DshExecutor`（本地 worker session），无需新机制。
4. **desktop Channel 回写（P2）。** 把回复渲染回 dsh Web UI 面板（而非 Feishu/GitHub）没有现成实现；面板必须订阅线程 outbox。**解决**：P2 任务以回写可行性 spike 为门禁，最先验证；若 outbox→面板路径不可行，P2 desktop 源代码暂停，回到本节重新设计（如改走 superagent HTTP SSE 而非 mux）。
5. **分发副作用安全。** 自动接受 + `BotmuxExecutor` 会建飞书群并启动 Claude Code。**解决**：P1 加 source-auth（`allowedActors` 准入）+ 首次分发确认（`confirmedActors`）门禁；P4 迁入 settings schema 的 `confirmDispatch` + per-source `confirmed`。
6. **7×24 强制。** `pmset -a sleep 0 displaysleep 0 disksleep 0` + LaunchAgent 在登出/重启后存活（006-deployment）。本次设计中，一次睡眠已中断过一次工作。
7. **`afterCommit` 非持久。** `Store.afterCommit`（`src/app/store.ts:159`）不在崩溃中幸存。**解决**：`BotmuxExecutor` 用 `afterCommit` 将启动/投递从 Engine 事务中推迟，`resume()` 在重启时对待处理任务重新启动、对已持久化会话重新轮询（镜像 `DshExecutor.resume`）；会话状态原子写 `<stateDir>/botmux-sessions.json`（temp+rename）。
8. **botmux daemon 重启孤儿化已分发会话。** 若 daemon 自身重启丢失 headless 记录，`result` 返回 `not_found` → `tick` 判终态并 `fail`，工单可由 owner 重试。P2 可加 daemon 健康探活 + 自动重分发。
9. **`BOTMUX_*` env-var 为 P1 provisional。** P1 配置经环境变量临时提供（`BOTMUX_BOT`/`BOTMUX_WORKING_DIR`/`BOTMUX_ALLOWED_ACTORS`/`BOTMUX_CONFIRMED_ACTORS`/`BOTMUX_MAX_CONCURRENT`），运行时改需重启宿主。P4 迁入 `SettingsSchema.dispatch.botmux` + `policy.sources[source]`，支持热更新（`Store.settings()` fresh 读 + `engine.policyChanged`）。

## 10. 不在范围内

- 给 orchestrator 赋能让它亲自干活（按决策为纯分发）。
- P3 之前的办公分发。
- 把 ACP 作为多端路径（仅本地 Zed 自动化，可选）。
- 自建原生手机/桌面 App（仅浏览器 / 薄壳）。
- 跨 Host 聚合（仅单 Host）。
- 自托管 LiveShare Relay（desktop 内置 cloudflared Named Tunnel 暂时够用）。
- 专门的 code-KG / SCIP grounding 层（独立的 track，日后可插入 botmux 开发支路做 SDD/CR；P1–P4 不需要）。
- PIN 限流 / 强度 / 暴力破解防护（finding #8，用户明确排除）。

## 11. 仓库管理

本项目跨 dsh / dsh-desktop / dsh-superagent-prototype / botmux 四个仓库，但**不做拷贝型 Monorepo**——dsh / desktop / botmux 是活跃演进的产品，拷贝会切断上游、使后续 merge 变手工活。维持 `/Users/bytedance/code/deepseek/` 下 sibling 仓库就地改的形态。

**各仓库角色：**

| 仓库 | 角色 | 是否改 | 改动去向 |
|---|---|---|---|
| dsh-superagent-prototype | 衍生物（本项目本体） | 重改 | 本仓库 feature 分支（spec + manifest + 胶水皆在此） |
| dsh-desktop | 宿主壳 | 中改（隧道 24/7） | 通用能力，尽量作为 PR 提回上游 |
| dsh（deepseek-harness） | 平台 runtime | 理想为 0 | 当平台消费，不动 core；真要动则提上游 |
| botmux | 开发执行后端 | 0 | 只用 CLI 驱动，纯只读依赖 |

**原则：通用改动提回上游，衍生胶水留本地。** desktop 的 4 处隧道改动（Named Tunnel + 持久化 + 常驻 + 复用 durable PIN）是通用 24/7 能力、非个人 agent 专属，理应 PR 提回 dsh-desktop 上游；composite Executor 按 Source 路由、BotmuxExecutor、persona 换皮等 personal-agent 专属代码留 superagent-prototype。

**落地：**
1. 每个仓库一条 feature 分支（如 `personal-agent`），`main` 跟上游。dsh/desktop/botmux 若非自己仓库，先 fork 再开分支；是自己的直接分支。
2. **superagent-prototype 当项目锚**：spec（本文件）+ 一个 manifest（钉住 dsh/desktop/botmux 的已知良好 commit/分支）+ dev/run 脚本。给到"一处看全项目"的体验但不耦合代码。
3. **dsh / botmux 当只读依赖**：正常 `git pull` 吃上游，不改。dsh core 理想零改动——能用 dsh bundle/plugin 模型 + desktop 配置解决的就不 fork dsh（看板 fold 也优先按消费现有 session/control API 做）。
4. **上游更新**：各 feature 分支勤 rebase（`git fetch && git rebase main`），别长期偏离。rebase 后重新核对 spec 里的行号锚点（均注明"实现时应重新核实"，上游重构会使其漂移）。manifest 钉已知良好 commit 作为基准。
5. Monorepo / submodule 暂不引入：submodule 对"频繁在子模块里改代码"别扭，拷贝型 Monorepo 切断上游。等 sibling 工作流真痛了再议（YAGNI）。
