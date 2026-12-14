# Session Runtime 审计：模型切换、工具终态、后台 Turn

- **日期**: 2026-12-13
- **对象**: `packages/kimi-code-acp` @ 0.42.0（upstream 2.10.0，ACP SDK 2.13.2）
- **方法**: 读码 + 两个针对性的真实进程探针（下方"实测"），对照 ADR 0001、`docs/zed-acp-behavior.md` 与 Zed 客户端源码
- **结论**: ADR 0001 的 run model 方向正确，不需要推翻。三个症状分别落在 **Session Identity / Tool 终态 / Turn 归属** 三条边界上；其中工具终态问题已被实测复现，模型切换问题在适配器侧被实测排除，需要补的是可观测性与兼容面。

---

## 0. 结论先行

| # | 症状 | 判定 | 处置 |
| --- | --- | --- | --- |
| R1 | Zed 切模型后上下文消失、看起来变成新 session | **根因已定位并 100% 复现**：`session/close` 没关引擎句柄，随后 `session/load` 拿到活跃句柄的空 replay，replay 发 0 条。不是新 session，是同一 session 被清空 | P0，关句柄 + load 走 `reloadSession` + 空 replay 不许静默成功（1 天） |
| R2 | 工具调用完成后状态不同步 | **已修复**：detach 的命令在 turn 结束时被 `settleTurn` 提前终结，后续输出与真实退出码丢失。卡片现在跟随 task，直到 `background.task.terminated` | 已完成：registry 重键 + task 绑定 + 终态收敛 |
| R3 | 长任务 / Background Task 行为异常 | run 结算本身正确（已有 3 个协议用例覆盖）；异常来自 task 卡缺失、4 套 hold 机制靠布尔与定时器、`background.task.*` kind 过滤不对称 | P0/P1，TurnLedger 收敛（3–5 天） |

一句话：**问题不是"缺状态机"，而是三条生命周期各自有隐式契约，代码里没有单一投影点，出错时也没有可判定的证据。**

---

## 1. 代码事实：三条边界现在落在哪

| 边界 | 当前事实源 | 位置 |
| --- | --- | --- |
| Session Identity | `state.sessions: Map<acpSessionId, SessionEntry>` + 引擎 `session.id`，只在 `session/new` 创建 | `agent.ts:699` `registerSession`；`agent.ts:568` 唯一的 `harness.createSession` |
| Config（model/thinking/mode） | 引擎 session 的 profile，适配器不缓存 | `agent.ts:1035` `setConfigOption`；`config-options.ts:115` `buildConfigOptions` |
| Tool | `ToolCalls.calls: Map<engineToolCallId, TrackedCall>` | `tool-calls.ts:276` |
| Run / Turn | `SessionBridge` 内 `run`、`queuedRuns`、`deferred`、`goalHold` 四组字段 | `session.ts:249` 起 |
| Background Task | `backgroundTasks: Set<taskId>` + `taskEndedSinceTurn` + `pendingTaskNotices` | `session.ts:1704` `handleBackgroundTask` |

引擎侧的事实（决定了修复的边界）：

- `session.setModel(alias)` → `profileAdapter.setModel` 只改 profile 的 `modelAlias`，**不重建 session、不清历史**（`vendor/upstream/packages/agent-core-v2/src/agent/loop/profileAdapter.ts:190`）。
- 命令转后台时，工具本身会以 detach ack 结束（`tool.result`），真正的进程由 task 管理，结束时发 `background.task.terminated`，并触发一个引擎自发的 turn（`shellCommandService.ts` `completeDetached`）。

---

## 2. R1：模型切换后"新 session"——根因已定位并复现

### 2.1 现场证据（本机 Zed.log）

真实会话 `session_76b4e163…`（cwd `/data/project/sop-pdge`，0.42.0）：

```
20:29:29  acp: engine error  provider.api_error  ResourcePoolNoMatchingBinding
20:29:47  acp: session loaded  sessionId=session_76b4e163…  records=0     ← 同一连接，前面没有 initialize
20:42:35  acp: initialize（新进程）
20:42:38  acp: session loaded  sessionId=session_76b4e163…  records=480   ← 历史一直都在
```

两个关键点：

- 20:29:47 的 load **没有前置 `initialize`**，说明它发生在本已存活的适配器进程里（不是重启后的 resume）。
- session id 前后完全一致：**不是新 session，而是同一个 session 的 replay 为空**，客户端把线程重置成了空白。用户看到的就是"上下文消失、像是新会话"。

### 2.2 确定性复现

探针：`session/new` → prompt → `session/close` → `session/load`。

```
LIVE CHUNKS BEFORE CLOSE: 1
closed
acp: session loaded ... records:0
REPLAYED UPDATES: 0
REPLAYED USER CHUNKS: 0
REPLAYED AGENT CHUNKS: 0
```

100% 复现，和 20:29:47 的日志完全一致。

### 2.3 代码链（三处，缺一不可）

1. **`closeSession` 不关闭引擎句柄。** 原实现（`agent.ts:952`）只 `bridge.dispose()` 并从 `state.sessions` 删除；引擎侧的 session 仍然活着。
2. **`resumeSession` 对活跃 session 返回同一个对象。** `kimi-harness.ts:192-196`：`activeSessions` 里有未关闭的实例时直接返回它。而该实例由 `createSession` 创建，`resumeState` 里**没有 replay**。
3. **`loadSession` 无条件走 resume 并读 replay。** `agent.ts:837` 取 `getResumeState()?.agents.main.replay ?? []` → 空数组 → 一条 replay 都不发，然后正常返回 `{configOptions, modes}`。客户端认为加载成功，线程却是空的。

所以触发条件不是"切模型"，而是**任何一次 close → load（重新打开线程）**：模型切换只是让这条路径更容易被走到（客户端重建线程），用户自然把两者联系起来。

### 2.4 修复

**P0-1（已实施并验证）`closeSession` 释放引擎句柄：**

```ts
state.sessions.delete(params.sessionId);
try {
  await entry.session.close();   // 从 SDK activeSessions 里移除，下次 load 才会从磁盘 resume
} catch (error) {
  log.warn('acp: failed to close the engine session', { sessionId: params.sessionId, error: describe(error) });
}
```

实施后同一探针：`records: 4`，replay 出 `BANANA`；回归用例
`session/load replays history after a close in the same process` 已加入
`scripts/protocol-suite.mjs`。

**P0-2（待实施）`loadSession` 对本进程仍活跃的 session 改用 `reloadSession()`**
（SDK 在 turn 运行时会拒绝，并返回带 replay 的 `ResumedSessionSummary`）。注意
`reloadSession` 内部是 close + resume 句柄，实施时要一并重建 bridge 的事件订阅；
正常客户端会先 `session/close`，所以 P0-1 已覆盖主路径，这一条是不发 close 的客户端：

```ts
export async function loadSession(state: AgentState, params: LoadSessionRequest): Promise<LoadSessionResponse> {
  const live = state.sessions.get(params.sessionId);
  // A session this process already holds: resume would hand back the live
  // handle, whose resume state carries no replay. Reload re-reads the journal.
  const summary = live !== undefined
    ? await live.session.reloadSession()
    : await resumeFromDisk(state, params);
  const records = (summary.agents?.['main']?.replay ?? []) as ReplayRecord[];
  ...
}
```

`reloadSession()` 在 turn 运行中会抛 `TURN_AGENT_BUSY`：此时**不要**退回空 replay，应等待 turn 结束（有界）或返回明确错误，让客户端保留现有线程。

**P1-1 透出引擎的 replay 诊断。** `ResumedSessionState.warning / replayWarning / replayError` 目前**完全没有被读取**。它们正是"历史可能不完整"的官方信号，应当转成 `notice`（warning）并写日志。

**P1-2 空 replay 不允许静默成功。** 若 `records.length === 0` 但会话并非全新（`summary.lastPrompt` 存在、`userTurnCount > 0`、或标题已生成），记 error 日志并发一条 notice："历史未能恢复，会话本身仍完整"。

**P2 兼容旧客户端**：补 `session/set_model`（上游 `acp-server/src/server.ts:495` 有，我们没有），内部转调 `set_config_option{configId:'model'}`。

**回归测试（本次探针转正）：**

```ts
test('session/load replays the history after a close', async () => {
  // new -> prompt "BANANA" -> close -> load
  // 断言: replayed 的 user_message_chunk 与 agent_message_chunk 都 >= 1
  //       且 "BANANA" 出现在 replay 文本里
});
```

### 2.5 同时已排除的两条假设

- **引擎切模型不会丢历史**：探针显示同一 session、下一次模型请求里仍有上一轮的 BANANA，`model` 字段已切换（`profileAdapter.ts:190` 只改 profile 的 `modelAlias`）。
- **适配器不在切模型时建 session**：全仓唯一的 `harness.createSession` 在 `newSession`（`agent.ts:568`）；Zed 当前也只通过 `session/set_config_option` 切换模型（`agent_ui/src/config_options.rs`）。

## 3. R2：工具完成后的状态不同步（已修复并验证）

### 3.1 真实序列

探针：Bash `sleep 3; echo LATE_DONE` + `timeout: 1`（引擎在超时后把前台命令转后台），客户端声明 `_meta.terminal_output`。

**修复前**：turn 在约 1.2 s 结束，`turn.ended` 调 `settleTurn`，该 turn 所有未终结卡片被一律标记 `completed`/`failed` 并删除；命令仍在运行，后续 `tool.updated.output` 找不到卡片，被静默丢弃，真实退出码与输出永远到不了客户端。若 turn 以 `failed` 结束，卡片会显示 `failed` + `exit_code: 1`，而命令其实还在跑。

**修复后**（同一探针，实测）：

```
PROMPT SETTLED at 1190 ms -> {"stopReason":"end_turn"}
TOOL {"id":"0:call_slow","status":"pending","meta":{"terminal_info":{...}}}
TOOL {"id":"0:call_slow","status":"in_progress"}
TOOL {"id":"0:call_slow","status":"in_progress","meta":{"detached":true}}
TOOL {"id":"0:call_slow","meta":{"terminal_output":{"data":"LATE_DONE\n"}}}
TOOL {"id":"0:call_slow","status":"completed","meta":{"terminal_exit":{"exit_code":0}}}
TEXT: Moved to the background.|The command finished: LATE_DONE
```

卡片活过了 turn，输出继续流，最后由 task 的真实退出码收尾。

### 3.2 根因

1. **`settleTurn` 无条件终结。** 它按 turn 前缀关闭所有未完成卡片，包括绑定在仍在运行的 task 上的卡片。
2. **`tool.result` 与 task 终态混为一谈。** detach 之后工具本身会结束（auto-detach 时 result 在 task 结束时才到，run_in_background 时 result 是 detach ack），卡片语义必须由 task 决定。
3. **registry 以引擎 `toolCallId` 为键。** 同一次对话里换 turn、或 provider 复用 `call_0` 这类 id 时，旧卡片可能被新事件改掉。
4. **ADR 第 246 行承诺的 task 卡没有实现**；`background.task.started` 的 `parentToolCallId`（`session.ts:195`）声明了却从未读取。

### 3.3 已实施

- `ToolCalls` 主键改为 `${turnId}:${toolCallId}`（`acpToolCallId`），另建 `byEngineId`（审批用）与 `byTask`（任务用）两个索引。
- `tool.updated` 带 `detached: true` 时绑定 `taskId`；`background.task.started` 再用 `parentToolCallId` 兜底绑定。
- `tool.result` 对 task-bound 卡片只发 `in_progress`，不写 `terminal_exit`、不删卡；输出已经通过 `tool.updated.output` 流进终端，不重复追加。
- `settleTurn` 跳过 task-bound 卡片。
- `background.task.terminated` → `finishTask(taskId, {status, exitCode})`：以 task 的真实状态与退出码收尾；`killed`/`failed` 映射为 `failed`。
- 所有终结路径收敛到 `finishCall`，迟到事件在 `finished` 之后被忽略。

测试：

- 单测 5 条（`test/tool-calls.test.ts`）：detach 保持打开、任务退出码收尾、`settleTurn` 不误杀、迟到事件忽略、跨 turn 同 id 不串卡。
- 协议断言（`scripts/protocol-suite.mjs`，"an auto-backgrounded command…"）：turn 结束时卡片不得出现终态或 `terminal_exit`；task 结束后终态为 `completed`、`exit_code: 0`，且 `LATE_DONE` 出现在终端。

> 更正：本文早期版本写"214 ms 内 failed/exit 1"，那是探针没有应答 `session/request_permission`，工具被审批拒绝、命令根本没跑；该数字不代表 detach 行为。真实缺陷是 turn 结束时的提前终结（上面第 3.1 节）。

## 4. R3：Turn 归属与后台任务

### 4.1 现在有 4 套 hold，互相靠布尔推断

| 机制 | 字段 | 触发 | 结算 | 风险 |
| --- | --- | --- | --- | --- |
| 任务结果 hold | `deferred` + `deferredTimer`（30 s / 1 s） | `turn.ended` 且 `awaitsResultTurn()` | 结果 turn 的 `turn.started` 取消定时器 | 宽限值由"当时哪个布尔为真"决定，竞态下行为不同 |
| 目标 hold | `goalHold` | goal run 的 turn 结束 | `goal.updated` 非 active / cancel | 与 queued run 的让位逻辑耦合 |
| 任务通知 | `pendingTaskNotices` + `taskEndedSinceTurn` | `prompt.steered` / `background.task.terminated` | 下一个 `turn.started` 清 | 语义重复，两条路径都可能把 hold 拉长 |
| 取消孤儿 turn | `cancelledPrompts` + `unownedTurnsAwaitingId` | cancel 后 turn 才启动 | 匹配 promptId 后 stop | 依赖 id 时序，已有上限保护 |

这四者共同回答一个问题：**"引擎还欠客户端几个 turn？"**——但没有一个地方把这个问题的答案写下来。

### 4.2 具体缺陷

**R3a（P0，已修复）kind 过滤不对称。** `started` 只接受 `process`/`agent`，`terminated` 原本不看 kind：任何新 task 类型终止都会置 `taskEndedSinceTurn = true`，若发生在 turn 内会命中 30 s 的 `TASK_NOTICE_GRACE_MS`。M2 中已把 kind 过滤同时放到 `terminated` 分支。

**R3b（P1）取消不确认。** `cancel()`（`session.ts:931`）对每个 task 调 `stopBackgroundTask` 后立刻返回；`dispose()` 同样。客户端看到 `cancelled` 时进程可能还活着。ADR rule 6 接受这个折衷，但没有任何"任务已停止"的可见终态，配合 R2 的卡片问题，用户会认为工具卡"卡住了"。

**R3c（P1）宽限期决定协议结果。** `settleWhenTasksDone`（`session.ts:1777`）用定时器兜底"结果 turn 会不会来"。这是必要的（引擎没有"不会再来了"的信号），但它把**协议层响应时间**绑在一个 UI 常量上（30 s）。至少要：宽限期从 ADR 常量改为可配置并写进日志（现在只在 `turn.ended` 里打一行 `run waits for background work`，过期时没有日志）。

### 4.3 已实施：TurnLedger（纯函数）

判定从 `SessionBridge` 抽到 `packages/kimi-code-acp/src/turn-ledger.ts`，不 import 任何 SDK 类型：

```ts
planTurnEnd(run: RunFacts, turn: TurnEndFacts): TurnEndPlan
//   unowned | settle-adopted | skip-turn | wait-own-turn(grace) | goal-hold | task-hold | settle
planPromptEnd({cancelled, holdForTaskResults, awaitsResultTurn}): 'settle' | 'task-hold'
planIdleStatus({present, settled, goal, awaitsResultTurn, held}): 'settle' | 'none'
turnOwnsRun(promptId, originKind, runPromptId): boolean
```

`SessionBridge` 只负责提供事实（`awaitsResultTurn()`、`hasQueuedRun()`、run 标志、grace 配置）并执行计划。判定优先级有明确顺序并写进注释：adopted → skipped turn → 本 run 的 turn（否则 v1 等自己的 turn）→ goal → v1 任务 hold → settle。

测试：`test/turn-ledger.test.ts`，24 条表驱动用例覆盖 15 种 turn 结束组合、`prompt.completed` 与 idle 状态；原有 46 条 `run-hold.test.ts`（真实 `SessionBridge` + fake engine 事件）全部保持通过，行为未变。

收益：turn 归属不再需要起真实引擎才能验证；`turn.ended` 里原本 90 行、4 个提前 return 的分支收敛为一张 7 行的计划表，后续增加 hold 类型只需加一行判定 + 一行测试。

## 5. 目标模块划分（不推翻 ADR）

| 模块 | 唯一职责 | 现状 |
| --- | --- | --- |
| `agent.ts` 路由 | ACP 方法 → 用例 | 保持 |
| `session-config.ts`（新） | 模型/思考/模式的唯一写入口 + 兼容 `set_model` + 日志 | 从 `agent.ts:1035` 抽出 |
| `tool-registry.ts`（新） | 工具卡 + task 绑定 + 终态守卫 | `tool-calls.ts` 演进 |
| `turn-ledger.ts`（新） | `TurnFacts → RunState` 纯函数 | 从 `session.ts` 抽出 |
| `SessionBridge` | 事件路由、projection、run 生命周期、outbox | 瘦身 |
| `outbox` | 顺序输出 | 保持 |
| 引擎 | 真实执行与持久化 | 保持 |

依赖方向：`agent → bridge → {tool-registry, turn-ledger, projection} → outbox`。**ledger 不 import 任何 SDK 类型**，这是它可测的前提。

---

## 6. 实施顺序

| 阶段 | 内容 | 改动 | 验收 |
| --- | --- | --- | --- |
| M1（已完成） | close 释放引擎句柄 + 回归用例 | `agent.ts`、`protocol-suite.mjs`、`CHANGELOG.md`、`protocol-coverage.md` | 探针 `records:0 → 4`；`session/load replays history after a close` |
| M1b（已完成） | `set_model` 别名、live-load 走 `reloadSession`、replay 警告透出、配置变更日志 | `agent.ts` | live load `records:4, live:true`；`acp: config changed` 日志；两条新协议用例 |
| M2（已完成） | 工具终态：按 turn 建键、task 绑定、终态收敛 | `tool-calls.ts`、`session.ts`、单测 5 条、协议断言 | detach 后卡片 `in_progress`、输出继续、`exit_code 0`；278 单测 + 全量协议通过 |
| M3（已完成） | TurnLedger：4 套 hold 收敛成纯函数判定 | 新 `turn-ledger.ts`、`session.ts` 的 `turn.ended`/`prompt.completed`/idle 三处、`turn-ledger.test.ts` | 24 条表驱动单测；302 单测 + 全量协议不回归 |
| M4 | 收口 ADR Decision 4 与文档 | ADR、`protocol-coverage.md` | `node scripts/verify` |

回归命令：`node scripts/test.mjs && node scripts/typecheck.mjs && node scripts/protocol-suite.mjs`。

---

## 7. 测试矩阵（按优先级）

| # | 场景 | 断言 | 层 |
| --- | --- | --- | --- |
| 1 | 对话中切模型 | sessionId 不变、configOptions 的 currentValue 变 | protocol |
| 2 | 切模型后继续对话 | 下一次模型请求仍包含上一轮内容、模型字段已切换 | protocol（我已用探针验证可行） |
| 3 | `session/set_model` | 与 `set_config_option{model}` 等价 | protocol |
| 4 | 切换失败（未知别名） | `-32602` + 回写真实 configOptions | protocol |
| 5 | 连续 3 个工具 | 3 个 card id 独立、各自终态 | unit |
| 6 | 工具失败后继续 | failed 不污染下一个 card | unit |
| 7 | **自动转后台** | card 保持 `in_progress`，无 `terminal_exit`；task 终止后终态与退出码正确 | protocol（新增，替换现有断言的盲点） |
| 8 | 后台任务完成 | Zed 收到结果 turn 的 note + 文本 | protocol（已有） |
| 9 | 后台任务运行时发新 prompt | 排队/steer 符合 ADR rule 7 | protocol（已有） |
| 10 | Cancel 后任务清理 | 无孤儿进程；card 有终态 | protocol |
| 11 | goal continuation | 持续收到事件、run 不被 turn 结算 | protocol（已有） |
| 12 | session resume | 历史、模型、活动状态正确 | protocol（已有） |

组合场景（原提案的 M3 验收）：

```
session/new → prompt → Bash(auto-background) → prompt 结束 → 切模型
  → 同一 sessionId → task 完成 → 引擎自发 turn 被 adopt
  → prompt "继续" → 历史仍在
```

---

## 8. 边界与未验证

- 没有在 Zed 里复现"新 session"：本机无 Zed 运行环境。R1 的排除结论来自适配器实测 + Zed 源码阅读（main 分支与 1.29.3 行为说明），不是对用户机器的抓包。
- 没有跑 ACP TCK（需要 `.tck` 依赖与网络）；结论不依赖 TCK。
- 引擎行为基于 pinned 2.10.0 源码阅读；`tool.result` 的 detach 语义由真实进程探针确认，不是推测。
- R3a（kind 过滤）目前是潜在缺陷而非已知复现：Question task 走前台路径时不会发 `background.task.*`。

## 9. 外部 TCK（2026-12-14 复跑）

| 套件 | 结果 |
| --- | --- |
| v1 | **CONFORMANT**：MANDATORY 39/39，0 fail |
| v2 | **CONFORMANT**：MANDATORY/CAPABILITY 0 fail；唯一 FAIL 是已记录的 ADVISORY `ACP-EXT-202`（`capabilities.quota` 早于 TCK 固定的 spec `3ea94133`，见 `docs/testing.md`） |

复跑中发现并修复了一个被 M1 修好"暴露出来"的问题：

- **`ACP-RESUME-205`**：v2 replay 只发 `user_message_chunk` / `agent_message_chunk`，没有先发对应的整实体更新。M1 之前 close→load 的 replay 是 0 条，这个缺口在测试里不可见；replay 恢复后立刻被 TCK 抓到。现由 `chunkPrimer` 在每条消息的第一个 chunk 前补一条 `user_message` / `agent_message` / `agent_thought`（空 content），每会话按 message id 去重，上限 4096。单测在 `test/v2-updates.test.ts`。
- `ACP-CONFIG-208` 在全量跑中出现过一次 60 s 超时；隔离运行三个非法值探针都在 2 ms 内回 `-32602`，复跑全量也通过。按环境抖动记录，若再现再查。

复跑方式：`node scripts/tck.mjs`（v1 + v2，约 15 分钟）；单条用例用 `--filter`。
