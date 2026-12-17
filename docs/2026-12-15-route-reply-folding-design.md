# 路由回复折叠设计（route-reply folding）

日期：2026-12-15
状态：待验证 spike → 待实施
关联：`docs/007-architecture.md`、CLAUDE.md §7「UI 渲染颠倒」

## 1. 背景与根因

用户在 dsh-desktop「对话」视图（master session 的 transcript，由 `@deepseek-ai/dsh-client-ui-chat@0.2.2-rc.5` 经 WebSocket 流式渲染）输入请求后，看到的回复「颠倒」：router 的路由状态叙述被当作最终答案展开，而真正的答案（router 交付结果 / 直接回答）被折叠。

### 根因（已定位）

- **panelMessages 是孤儿**：方向 B 删除了 `desktop-chat.tsx`，`GET desktop/panel/:thread`（`src/app/http.ts:173`，返回 `string[]`）无任何活跃 UI 消费。用户只看「对话」= master session transcript。
- **latestAnswer 判据**（上游包，不可改）：`dsh-client-ui-chat/.../turn-process.ts:157-162`——一个 turn 的**最后 step** 若是 final assistant、有 reply text、**且不含 tool-call block** → 判为「答案」展开；含 tool-call → 返回 null（该 turn 无答案，归入 process 折叠）。
- **颠倒机制**：
  - 路由 turn #1：router 调 `orchestrator_route`（tool-call）+ 输出「一行进度」reply text（`orchestrator.md:19` 现状要求）。若进度 text 是最后 step 纯 text 无 tool-call → latestAnswer 判为答案 → **展开** ❌。
  - 交付 turn #2：router 调 `orchestrator_reply`（tool-call）+ 写完整答案 text。若答案 text 与 tool-call 同 step → latestAnswer 含 tool-call 返回 null → **折叠** ❌。
- **worker_report**：worker 完成后经 `reportRelay`（`src/app/notices.ts:121`）→ `sessions.relay` → `agent.steer`，以 **user-role、`source.form='relay'`** 消息进 transcript，触发交付 turn #2。relay form 在 `ContextBody.tsx:575-578` **展开**显示（「来自会话 …」+ 正文）。

### 可用机制（已验证）

- **reasoning block 默认折叠**：`src/app/context.ts:32` 确认 message content 有 `reasoning` type block（模型 thinking）。`dsh-client-ui-chat` 的 `hasAssistantReplyContent` 不计 reasoning；reasoning 默认折叠。
- **notice form 默认折叠带摘要**：`ContextBody.tsx:569-573`——notice form 有 `summary`，注释「readable without expanding」，默认折叠显示一行摘要，展开看正文。`ContextMessageNode.form` 是「Producer-declared」（`records.ts:111-112`），由消息 `source.form` 决定。
- **delivery.ts 已区分 form**：`steer`→`source.form='relay'`（展开）；`inject`→`source.form='notice'`（折叠，但不唤醒模型）。

## 2. 目标

- **路由叙述**（路由 turn）：折叠为可展开思考（reasoning），主流程不可见，点开可见。
- **worker_report**（worker 执行报告 relay）：折叠为一行摘要（notice form），展开看正文。
- **router 直接回答**（answer，ignore 的快速问答）：展开为答案。
- **router 交付结果**（result，worker 完成后的最终答案）：展开为答案。
- 全部改动在 `dsh-superagent-prototype`（prompt + delivery），**不改 `dsh-client-ui-chat` 上游包**，不依赖已孤儿的 panelMessages。

## 3. 改动

### 改动 1：路由叙述折叠 —— `prompts/orchestrator.md`

**现状**（`orchestrator.md:19`）：

> 仅路由的回合以一行简短进度结束，而非答案。

这「一行进度」被输出为 reply text，触发 latestAnswer 误判。

**改动**：路由 turn（`accept`/`attach`/`stop`/`ignore` 经 `orchestrator_route`，`main.ts:125`）**不输出 reply text**。router 的思考自然落在 reasoning block（模型 thinking，默认折叠）。

**承重细节**：折叠成立的前提是「turn 结束在 `orchestrator_route` 的 tool-call step 上」——即 tool 返回后模型**不再产一个尾部纯 text step**。因为 `latestAnswer` 只看 turn 的**最后** step：若尾部是一个纯 text assistant step（无 tool-call），它会被判为答案而展开（正是现状 bug）；若最后 step 含 tool-call（tool-call step 本身，或 text+tool-call 同 step），则返回 null → 折叠。所以 prompt 要压制的是「tool 返回后的尾部叙述」，而非压制 tool-call 之前的同步思考（后者落在 reasoning block，本就折叠）。

**效果**：
- `hasAssistantReplyContent`：无 reply text → 不进 replyRow。
- `latestAnswer`：最后 step 含 tool-call → null → 该 turn 无答案锚点 → 整个 turn 归入 process 折叠区，reasoning 默认折叠、点开可见。

**prompt 措辞方向**：把「以一行简短进度结束」改为「路由回合在调用 orchestrator_route 后即结束，不再输出面向用户的回复文本；路由理由留在思考中」。

### 改动 2：worker_report 折叠 —— `src/app/notices.ts` + `src/app/sessions.ts` + `src/app/delivery.ts`

**现状**：`reportRelay`（`notices.ts:121`）→ `resultRelay`（`:107`）产 `Relay { id, text }`（text = report.summary，截断 600 字符）。`sessions.relay(id, text)`（`sessions.ts:202`）enqueue `('relay', { text })`。handler（`sessions.ts:106`）`prompt(masterId, requestId, text, 'steer')`。`delivery.ts` steer → `source.form='relay'` → `RelayBody` 展开。

**改动**：解耦「传输模式（steer 唤醒）」与「渲染 form」。让 worker_report 用 `steer`（仍唤醒 router 交付）+ `source.form='notice'` + `source.summary`（一行摘要）。

具体：
1. **`notices.ts`**：`Relay` 类型增加可选 `form?: 'notice'` 与 `summary?: string`。`resultRelay`/`reportRelay` 产 worker_report 时设 `form: 'notice'`，`summary` 取 `report.state` + report.summary 前 ~80 字符的一行可读摘要（如「worker 已完成：已完成独立 Codex 的彻底卸载并验证…」）。其余 relay（`notices.ts:82` 的 followup relay）不设，默认 `form='relay'`。
2. **`sessions.ts`**：`relay(requestId, text)` 扩展为接收 `form`/`summary`（或 `Relay` 对象）；relay effect payload 携带它们；`relay` handler（`:106`）传给 `prompt`。
3. **`delivery.ts`**：`send` 的 `steer` 模式支持携带 `form`/`summary`——当 relay 声明 `form='notice'` 时，`source = { kind: 'dsh-superagent', form: 'notice', summary }`，但仍走 `agent.steer(message)`（唤醒）。即 `steer` 不再硬绑 `form='relay'`。

**效果**：worker_report 消息仍 `agent.steer`（唤醒 router 写交付答案），但在 UI 以 notice form 渲染：默认折叠显示一行 summary，展开看 report 正文。交付 turn 的答案（改动 3）展开。

### 改动 3：答案 turn 展开 —— `prompts/orchestrator.md`

**现状**：`orchestrator.md:19` 要求「调 `orchestrator_reply` 之后，将完整答案写为此处你的最终消息文本」。但答案 text 与 `orchestrator_reply` tool-call 落在同一 step → latestAnswer 含 tool-call 返回 null → 答案被折叠。

**改动**：强化 prompt——调 `orchestrator_reply` 后，完整答案**作为独立的下一个 step 的纯 text reply** 输出（tool-call step 之后再产一个只含 text 的 assistant step）。即答案 text 不能与 tool-call 同 step。

**效果**：答案 turn 最后 step = 纯 text reply（无 tool-call）→ `latestAnswer` 判为答案 → 展开。

**prompt 措辞方向**：明确「调用 orchestrator_reply 后，在你的下一个回复中单独输出完整答案文本，该回复不得包含任何工具调用」。

## 4. 数据流（改动后）

```
用户输入 → inject(echo,不唤醒) + dispatch
  → 路由 turn: orchestrator_route(tool-call) + reasoning(折叠)
     ├ latestAnswer: 含 tool-call → null → turn 折叠 ✅
     └ accept → worker 执行
        → worker_report relay: steer(唤醒) + form='notice' + summary
           ├ UI: notice 折叠(一行摘要) ✅
           └ 触发交付 turn #2: orchestrator_reply(tool-call, step N)
              + 完整答案(纯 text, step N+1)
              └ latestAnswer: 最后 step 纯 text 无 tool-call → 答案展开 ✅
```

ignore（直接回答）turn：router 调 `orchestrator_reply(answer)`（tool-call, step N）+ 完整答案（纯 text, step N+1）→ latestAnswer 判答案展开 ✅。

## 5. 风险与 fallback

| 风险 | 影响 | 缓解 |
|---|---|---|
| **prompt 控制 turn/step 结构不可靠**（改动 1、3） | LLM 可能仍输出路由 reply text，或答案 text 与 tool-call 同 step | 这是最大风险，且有失败先例（现状「一行进度」就被输出成 reply text）。**验证 spike 必做**。 |
| **source.form='notice' 映射未直接定位**（改动 2） | `records.ts:112`「Producer-declared」已高置信度确认，但映射代码未 grep 到 | 验证 spike：造一条 notice form 的 relay 消息看是否折叠。 |
| **路由 turn 零 reply text 的感知** | 路由过程主流程不可见，只在 reasoning（点开可见） | 符合用户「折叠可展开」诉求。若需可见进度，可保留极简 notice，但非必需。 |
| **steer + notice form 解耦的副作用** | 其他走 steer 的 relay（followup）行为不变（默认 relay form），但需确认 delivery.ts 改动不误伤 | followup relay 不设 form，走默认 'relay'，行为不变。 |

**Fallback（若 prompt 控制（改动 1/3）不可靠）**：
- 硬机制 A：在 superagent 侧拦截 master session 的 assistant event，把路由 turn 的 reply text 改写为 reasoning block（或丢弃），把答案 turn 的 text 强制独立 step。侵入 dsh session 事件流，较重。
- 硬机制 B：patch `0.2.2-rc.5` 的 `turn-process.ts` latestAnswer 判据（同 `session/pre-prompt` patch 思路，见 CLAUDE.md §5 patch 机制），让 accept 决策对应的 turn 不判答案。但 latestAnswer 在 client-ui 包（前端），patch 前端包比 session-controller lib 更脆。
- 优先做 prompt 方案，fallback 仅在 spike 证明 prompt 不可行时启用。

## 6. 验证 spike（不改生产行为，先确认可行性）

在写实施计划前，先验证两个关键假设：

### Spike 1：路由 turn 不输出 reply text（改动 1 + 3 可行性）
- 临时改 `orchestrator.md`（本地实验，不 push）：路由 turn 不输出 reply text；答案 turn 答案 text 独立 step。
- 跑一个 accept 请求（如「写个 hello 文档」）+ 一个 ignore 请求（如「你有哪些技能」）。
- 观察「对话」视图：路由 turn 是否折叠（reasoning 可展开）、答案 turn 是否展开。
- 确认 router 模型产 reasoning block（`context.ts:32` 已证存在，spike 确认可见性）。

### Spike 2：source.form='notice' 触发折叠（改动 2 可行性）
- 临时改 `delivery.ts`：让 worker_report 的 steer 消息带 `source.form='notice'` + `source.summary`（可硬编码一句摘要做实验）。
- 跑一个 worker_report 场景（accept → worker 完成 → 交付）。
- 观察「对话」视图：worker_report 是否折叠为一行 notice summary，展开看正文；交付答案是否展开。
- 确认 `ContextMessageNode.form` 映射（`records.ts:112`「Producer-declared」）。

两个 spike 通过 → 写实施计划；不通过 → 启用 fallback 评估。

## 7. 测试策略

- **现有测试**：`tests/sessions.spec.ts`（listener + dispatch）、`tests/runtime.spec.ts`（relay/handback）不应被破坏。改动 2 涉及 relay 路径，需跑这些。
- **新增**：
  - delivery.ts 单测：steer + form='notice' 时 source 正确设 form/summary，仍调 agent.steer。
  - notices.ts 单测：reportRelay 产 form='notice' + summary；followup relay 不设 form。
  - prompt 行为测试（若可行）：路由 turn 产出无 reply text，答案 turn 答案独立 step——属 LLM 行为，主要靠 spike 肉眼验证，难自动化。
- **e2e 肉眼验收**：accept + ignore + worker_report 三场景，对话视图呈现符合目标。

## 8. 依据（代码引用）

| 事实 | 位置 |
|---|---|
| latestAnswer 判据 | `dsh-desktop/node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/conversation-nodes/turn-process.ts:157-162` |
| latestAnswer 含 tool-call → null | 同上 |
| reasoning block 存在 | `dsh-superagent-prototype/src/app/context.ts:32` |
| hasAssistantReplyContent 不计 reasoning | `dsh-client-ui-chat/src/client/contract/assistant-content.ts:9-15` |
| notice form 折叠带 summary | `dsh-client-ui-chat/src/client/chat/ContextBody.tsx:569-573` |
| relay form 展开 | `ContextBody.tsx:575-578` |
| ContextMessageNode.form = Producer-declared | `dsh-client-ui-conversation/src/client/contract/records.ts:111-112` |
| delivery.ts steer→relay / inject→notice | `dsh-superagent-prototype/src/app/delivery.ts`（send 方法） |
| orchestrator.md:19 现状 | `prompts/orchestrator.md:19` |
| reportRelay / resultRelay | `src/app/notices.ts:107,121` |
| relay effect handler | `src/app/sessions.ts:106,202` |
| orchestrator_route 工具 | `src/app/tools/main.ts:125` |
| orchestrator_reply 工具 | `src/app/tools/main.ts:224` |
