# Codex 活动会话消息传递方案对比：`steer`、`queue` 与 ACP

> 本文面向 Concord 多智能体协作场景，基于当前宿主环境实测（`codex-cli 0.177.3`、`@deepseek-ai/dsh-acp 0.2.2-rc.2`、`dsh-assign`），回答核心问题：**如何解决 Codex 会话正在执行（活动状态 / 持有写锁）时的“插话纠偏”与“自动排队传递”问题？**

## 1. 背景问题

在交互式终端（Codex TUI）或托管守护进程运行期间，Codex 会在 `<CODEX_HOME>/thread-writer-locks/<session_id>.lock` 持有活动写锁。如果外部协作者或后台 `concord wake watch` 直接调用传统的 `codex exec resume <session_id>`，会触发 `thread-store conflict / already has an active writer` 锁冲突，无法在会话活动时实时送达消息。

当前宿主上可用于活动会话投递的真实机制共有三种：

1. **Codex `app-server` 原生 `turn/steer`（空闲时 `turn/start`）**
2. **Codex 原生排队命令 `codex queue --thread <sid> --message <text> --resume`**
3. **ACP 协议桥接（如 `@deepseek-ai/dsh-acp` / `ds-harness-remote` ACP 路径）**

---

## 2. 三种机制横向对比

| 维度 | 1. Codex `app-server` `turn/steer` (+ `turn/start`) | 2. `codex queue --thread ... --resume` | 3. 标准 ACP v1（`dsh-acp` / ACP 桥接） |
|---|---|---|---|
| **底层传输** | `codex app-server proxy --sock <CODEX_HOME>/app-server-control/app-server-control.sock` 或 `--remote ws://...`（JSON-RPC over WebSocket） | CLI 直连本地 app-server daemon 或 `--remote <ADDR>`（支持 `ws://`、`wss://`、`unix://`） | JSON-RPC stdio（如 `dsh-acp`） |
| **活动会话写锁兼容性** | **原生兼容**：直接走控制 socket / app-server，绕过 `codex exec resume` 的 `thread-writer-locks` 冲突 | **原生兼容**：向已有 thread 入队，并在加 `--resume` 时通知本地 daemon / remote server 恢复执行 | 仅对 ACP 自身托管的进程内/子进程会话有效，无法直接附着到已运行的独立 Codex TUI 控制 socket |
| **运行中轮次行为** | **即时插话（mid-turn steer）**：将用户输入直接注入正在进行的 turn（空闲时自动 `turn/start`） | **非打断排队（queue）**：不中断当前正在编辑/跑测试的 turn，待当前 turn 结束/让出后自动投递执行 | **单轮独占**：`@deepseek-ai/dsh-acp` 明确规定每个会话一次仅允许一个 in-flight `session/prompt`，无原生非破坏性 `turn/steer` |
| **关键并发保护** | `TurnSteerParams` 强制要求 `expectedTurnId` 前置条件（不匹配时报错）；Concord 通过 `thread/turns/list` 刷新活跃 turnId 并处理 steer↔start 竞态 | 服务端按会话队列顺序消费，天然避免打断正在写文件或执行长命令的轮次 | 若想强行插话只能先调用 `session/cancel` 取消当前轮次再重发 `session/prompt`，属于**破坏性中断** |
| **主要权衡 / 局限** | ① 会打断/重定向当前推理链路，不适合非紧急通知；② 存在 `expectedTurnId` 竞态窗口（需 `thread/turns/list` 兜底重试） | ① 需等待当前 turn 边界才会处理，紧急纠偏延迟较高；② `--message <TEXT>` 为 CLI 参数，超大文本需防 `ARG_MAX`（超限时可回退到 `app-server`） | ① 标准 ACP v1 面向“自动化托管子智能体”，刻意不暴露宿主专属控制能力；② `ds-harness-remote` 对 Codex 的实现同样**显式绕过标准 ACP**，直接启动 `codex app-server` 调用 `turn/start`、`turn/steer`、`turn/interrupt` |
| **适用场景** | **紧急纠偏、方向调整、叫停错误改动、实时补充约束** | **常规派活、背景同步、评审意见、不希望打断当前编译/测试的任务** | 适合脚本化控制器、无 UI 自动化子智能体编排，**不适合作为 Codex 活动会话插话通道** |

---

## 3. 机制细节与宿主实测证据

### 3.1 Codex `app-server` `turn/steer`（实时插话）

从宿主 `codex-cli 0.177.3` 生成的协议 Schema（`codex app-server generate-json-schema`）可见，`TurnSteerParams` 定义如下：

- 必填字段：`threadId`、`expectedTurnId`、`input`（`UserInput[]`）；可选字段：`clientUserMessageId`（用于幂等与读回执关联）。
- `expectedTurnId` 语义：*Required active turn id precondition. The request fails when it does not match the currently active turn.*
- 连接方式：通过 `codex app-server proxy --sock <CODEX_HOME>/app-server-control/app-server-control.sock`（或 `CONCORD_CODEX_APP_SERVER_URL` 指定的 `--remote`）建立 WebSocket JSON-RPC 连接，先 `thread/resume`（支持轻量模式 `excludeTurns: true` + `initialTurnsPage`），若在 `turn/start` / `turn/steer` 之间发生轮次边界竞态，调用 `thread/turns/list` 刷新 `activeTurnId` 后自动切换重试。

### 3.2 Codex `codex queue --resume`（非打断排队）

宿主 `codex queue --help`（`codex-cli 0.177.3`）支持的真实参数：

```bash
codex queue --thread <THREAD> --message <TEXT> --resume [-C <DIR> | --remote <ADDR>]
```

- `--thread <THREAD>`：目标会话 UUID 或精确会话名。
- `--message <TEXT>`：入队消息文本（遵循会话原有模型配置）。
- `--resume`：入队后尝试在本地 daemon 或 `--remote` server 上恢复该 thread；即使 resume 触发告警，入队命令依然成功。
- 与 DSH 的 `dsh-assign -s <session> --mode queue --no-wait` 语义对等：入队成功（exit 0）不代表模型已经阅读该消息，因此 Concord 不会在入队时提前标记为 `read`，而是等待目标会话真正消费该轮次后由钩子/transcript 记录已读回执。

### 3.3 为什么不通过标准 ACP 桥接 Codex？

查验宿主 `@deepseek-ai/dsh-acp`（`0.2.2-rc.2`）协议契约：

- 标准 ACP v1 仅暴露 `session/new`、`session/list`、`session/resume`、`session/prompt`、`session/cancel`、`session/close`、`session/set_config_option`。
- `session/prompt` 明确采用单轮独占准入（*Each session permits one in-flight prompt*）：在活动轮次结束前不能插入非破坏性的 steer 消息，强行介入只能先发 `session/cancel` 取消当前工作再重新 `session/prompt`。
- 正因如此，外部生态（如 `ds-harness-remote`）在集成 Codex 时也会**绕过标准 ACP**，直接驱动 `codex app-server` 的 `turn/start`、`turn/steer`、`turn/interrupt`。

---

## 4. Concord 的架构结论

Concord 不将 Codex 强行塞进标准 ACP 的 `session/prompt + session/cancel` 抽象，而是将 **Codex 原生双模式**提升为与 DSH（`dsh-assign --mode steer|queue`）对称的一等协议能力：

- **`steer` 模式（实时插话）**：优先走本地 IPC 或 `codex app-server`（`turn/steer` / 空闲 `turn/start`）；对 DSH 走 `dsh-assign --mode steer`。
- **`queue` 模式（非打断排队）**：跳过即时 IPC 插话，通过 `codex queue --thread <sid> --message <text> --resume` 入队；对 DSH 走 `dsh-assign --mode queue`。
- **模式透传链路**：发送端在 `update_work` 或 `steer_agent` / REST 中显式指定 `delivery_mode` / `mode`，Concord 将 `{ message_id, mode, sender_agent_id, recipient_agent_id }` 写入 `events` 表（`tool` 为 `update_work` 或 `cloud_steer` / `dashboard_steer`），`concord wake watch` 捞取消息时通过 `resolveWakeDeliveryMode` 精确还原每条消息的投递意图，并与 CLI `--delivery-mode` / `CONCORD_CODEX_DELIVERY_MODE` 协同生效。

---

## 5. 具体使用示例

### 5.1 同伴智能体点对点发送（MCP `update_work`）

**非打断排队（推荐用于常规派活/评审通知）：**

```json
{
  "operation": "prompt",
  "to_agent_id": "codex:worker-1",
  "task_id": "TASK-42",
  "content": "等你当前测试跑完后，请顺手复核一下 src/oauth/http-server.ts 的参数校验。",
  "delivery_mode": "queue",
  "idempotency_key": "review-http-server-1"
}
```

**活动轮次即时插话纠偏（紧急止损/改方向）：**

```json
{
  "operation": "prompt",
  "to_agent_id": "codex:worker-1",
  "task_id": "TASK-42",
  "content": "暂停修改 schema.ts，events 表不需要新增迁移，直接复用现有字段即可。",
  "delivery_mode": "steer",
  "idempotency_key": "stop-schema-edit-1"
}
```

> 注：`delivery_mode` 仅适用于 `operation: "prompt" | "reply"`；传入 `operation: "record"` 会被明确拒绝。

### 5.2 云端 OAuth 网关发送（MCP `steer_agent` 与 REST）

**云端 MCP `steer_agent`：**

```json
{
  "to_agent_id": "codex:worker-1",
  "task_id": "TASK-42",
  "content": "当前方向有误，请立刻切回原生 app-server 方案。",
  "mode": "steer"
}
```

改为非打断排队只需传 `"mode": "queue"`。

**云端 REST API：**

```bash
curl -X POST "http://127.0.0.1:8789/api/v1/agents/codex:worker-1/steer" \
  -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"content":"当前轮次结束后请补充回归测试","mode":"queue"}'
```

### 5.3 唤醒守护进程策略配置（`concord wake watch`）

```bash
# 默认 auto：尊重单条消息的 steer/queue 意图；未显式指定时，Codex 有活动写锁/控制 socket 优先 steer，DSH 默认 queue
concord wake watch --provider codex --session <session-id> --delivery-mode auto

# 强制全部使用非打断排队（适合不希望外部消息打断长耗时实验/重构的工位）
concord wake watch --provider codex --session <session-id> --delivery-mode queue

# 强制优先实时插话（也可通过环境变量 CONCORD_CODEX_DELIVERY_MODE=steer|queue|auto 配置）
CONCORD_CODEX_DELIVERY_MODE=steer concord wake watch --provider codex --session <session-id>
```
