# Concord 多智能体解耦模板库（Roles × Formations × Topics × ACP Runtimes）

本目录提供与具体 ACP / CLI 执行端彻底解耦的四层多智能体协作模板，配合 `concord compose` 命令即可自由混搭**角色提示词**、**协作拓扑**、**讨论/开发话题**与**底层 ACP 智能体**。

## 四层解耦架构

1. **`roles/*.md`（纯角色提示词层）**
   - 仅定义角色的认知视角、职责边界、读写模式（`read_only` / `write_scoped`）与记录契约。
   - **严禁耦合任何具体 ACP 客户端名称、CLI 参数或底层 `agent_id`**（由 `concord compose validate` 自动静态检查）。
   - 跨智能体通信统一基于 Concord **职责别名（`alias`）** 动态寻址（底层由 `start_work(alias)` / `set_alias` 与 `resolveTargetAgentId` 自动路由到真实会话 `agent_id`）。
2. **`formations/*.yaml`（协作拓扑与停机协议层）**
   - 定义槽位结构（`slots`）、交互流向（`phases`）、交锋轮次上限（`max_rounds`）与收敛停机规则（礼貌确认与结项通知强制 `expects_reply: false`，结束后调用 `leave_concord` 停止后台唤醒监听）。
   - 内置 4 种标准拓扑：`panel-debate`（正反攻防）、`hub-spoke`（主控拆解并行实现）、`relay-pipeline`（串行证据交接）、`peer-council`（多视角独立盲评）。
3. **`topics/*.yaml`（话题与范围层）**
   - 定义议题背景、任务前缀 `task_prefix`、参考上下文 `context_refs`、冻结禁区 `frozen_paths` 以及读写槽位的 `expected_files`（只读角色自动清空 `expected_files` 以避免虚假范围冲突告警，并对并发读写槽位执行编译期文件重叠校验）。
4. **`runtimes/acp.yaml` + `recipes/*.yaml`（ACP 运行时绑定与会话配方层）**
   - 在启动前才将逻辑槽位绑定到 `codex`、`claude-code`、`codebuddy`、`qoder`、`deepseek`、`antigravity`、`gemini`、`cursor`、`opencode` 或 `generic-acp`。
   - 自动根据目标 ACP 的钩子机制生成对应的入场引导头（例如满足 `concord wake` 主动加入触发词且避开被委派任务过滤正则）。

## 常用 CLI 命令

```bash
# 1. 查看所有内置与自定义的角色、拓扑、话题、ACP 运行时与配方
concord compose list

# 2. 校验模板 Schema 完整性与「角色提示词零 ACP 耦合」约束
concord compose validate

# 3. 基于预设配方渲染，并临时替换任意槽位的 ACP 客户端或议题标题
concord compose render debate-demo \
  --topic-title "连续情感流建模中的门控跳跃机制评估" \
  --bind critic=qoder \
  --bind proposer=deepseek

# 4. 无需配方文件，直接在命令行自由拼装「拓扑 + 角色 + 话题 + ACP 绑定」
concord compose render \
  --formation peer-council \
  --task-prefix REVIEW-42 \
  --topic-title "回测引擎重构合入审查" \
  --goal "独立排查状态泄漏、随机种子一致性与冻结区边界" \
  --context docs/architecture.md \
  --frozen src/core/frozen/ \
  --slot chair=moderator:评审主席 \
  --slot reviewer_a=skeptic:状态审计 \
  --slot reviewer_b=empiricist:实证复核 \
  --bind chair=claude-code \
  --bind reviewer_a=deepseek \
  --bind reviewer_b=codex

# 5. 仅输出单个槽位纯提示词（可直接管道传给对应 CLI）或批量导出到目录
concord compose render debate-demo --only-slot critic
concord compose render debate-demo --out-dir /tmp/concord-session-prompts

# 6. 在当前仓库 .concord/templates/ 生成自定义模板脚手架（同名 ID 自动覆盖内置模板）
concord compose init
```

## 多层级覆盖优先级

`concord compose` 按以下顺序加载并合并同名 ID（右侧优先级更高）：

`内置 templates/` < `~/.concord/templates/` < `<repo>/.concord/templates/` < `--templates-dir <dir>`
