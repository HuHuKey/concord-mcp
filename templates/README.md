# Concord 多智能体解耦模板库（Roles × Formations × Topics × ACP Runtimes）

本目录提供与具体 ACP / CLI 执行端彻底解耦的四层多智能体协作模板，配合 `concord compose` 命令即可自由混搭**角色提示词**、**协作拓扑**、**讨论/开发话题**与**底层 ACP 智能体**。

## 四层解耦架构

1. **`roles/*.md`（纯角色提示词层，内置 16 个角色）**
   - 仅定义角色的认知视角、职责边界、读写模式（`read_only` / `write_scoped`）与记录契约。
   - **严禁耦合任何具体 ACP 客户端名称、CLI 参数或底层 `agent_id`**（由 `concord compose validate` 自动静态检查）。
   - 跨智能体通信统一基于 Concord **职责别名（`alias`）** 动态寻址（底层由 `start_work(alias)` / `set_alias` 与 `resolveTargetAgentId` 自动路由到真实会话 `agent_id`）。
2. **`formations/*.yaml`（协作拓扑与停机协议层，内置 8 套权威与实战组织）**
   - **`co-scientist`（Google AI Co-Scientist 假设锦标赛与演化组织）**：改编自 _Towards an AI co-scientist_（Gottweis et al., 2025），由 `科研总控` 调度 `假设生成` → `反思审阅` → `锦标赛排序`（Proximity 去重 + Elo 成对辩论）→ `演化精炼` → 可选 `元审阅综述` 输出 Research Overview。
   - **`ai-scientist-v2`（Sakana AI Scientist-v2 渐进式实验树搜索组织）**：改编自 _The AI Scientist-v2_（Yamada et al., 2025），由 `实验树总控` 按 Stage 1-4（排障跑通 → 基线调优 → 核心假设树分支 → 系统消融）调度任意数量的并行 `exp_worker_*`，配合 `图表与实证审计`（签发 `[VERIFIED-NODE]` / `[BUGGY-NODE]`）与可选 `同行盲审员`。
   - **`virtual-lab`（Stanford Virtual Lab 跨学科课题组会组织）**：改编自 _The Virtual Lab_（Swanson et al., 2024/2025），由 `首席科学家PI` 设定组会议程问题，支持通过 `specialist_*` 动态招募任意数量的跨学科专家，并由 `常驻科学批评家` 施压质询后合并定稿。
   - **`dual-review-multi-worker`（双审单协调多 Worker 并行研发模式）**：1 名 `总控协调` 唯一拆单与冲突仲裁 + 任意 `N` 个动态 `worker_*` 零冲突并行执行 + 正交双审会签门禁（`契约与逻辑一审` 审架构/逻辑/泄漏 + `实测与回归二审` 独立复跑测试与边界回归），双审绿灯方可合入，分歧统一由总控协调唯一拍板，杜绝多头指挥拉锯。
   - **经典基础拓扑**：`panel-debate`（正反攻防）、`hub-spoke`（主控拆解并行实现）、`relay-pipeline`（串行证据交接）、`peer-council`（多视角独立盲评）。
3. **`topics/*.yaml`（话题与范围层）**
   - 定义议题背景、任务前缀 `task_prefix`、参考上下文 `context_refs`、冻结禁区 `frozen_paths` 以及读写槽位的 `expected_files`（只读角色自动清空 `expected_files` 以避免虚假范围冲突告警，并对并发读写槽位执行编译期文件重叠校验）。
4. **`runtimes/acp.yaml` + `recipes/*.yaml`（ACP 运行时绑定与会话配方层）**
   - 在启动前才将逻辑槽位绑定到 `codex`、`claude-code`、`codebuddy`、`qoder`、`deepseek`、`antigravity`、`gemini`、`cursor`、`opencode` 或 `generic-acp`。

## 常用 CLI 命令

```bash
# 1. 查看所有内置与自定义的角色、拓扑（含动态槽位通配符）、话题、ACP 运行时与配方
concord compose list

# 2. 校验模板 Schema 完整性与「角色提示词零 ACP 耦合」约束
concord compose validate

# 3. 一键渲染 Google AI Co-Scientist 科研假设演化配方，并按需替换底层 ACP
concord compose render co-scientist-demo \
  --topic-title "连续情感流建模中的门控跳跃机制假设探索" \
  --bind generator=codex \
  --bind reflector=deepseek \
  --bind ranker=qoder

# 4. 一键渲染 AI Scientist-v2 四阶段实验树搜索（支持动态扩展 exp_worker_4...）
concord compose render ai-scientist-v2-demo \
  --slot exp_worker_4=experiment-executor:极端噪声消融D \
  --slot-files exp_worker_4=experiments/branch_d/ \
  --bind exp_worker_4=codebuddy

# 5. 双审单协调 + 动态扩展 4 个 Worker 并行研发（零配方纯命令行自由混搭）
concord compose render \
  --formation dual-review-multi-worker \
  --task-prefix WAVE-15 \
  --topic-title "截面特征工程与回测评估四工位并行落地" \
  --frozen src/core/frozen/ \
  --slot worker_1=implementer:特征工位 \
  --slot worker_2=implementer:策略工位 \
  --slot worker_3=implementer:评估工位 \
  --slot worker_4=implementer:报表工位 \
  --slot-files worker_1=src/features.py \
  --slot-files worker_2=src/policy.py \
  --slot-files worker_3=src/eval.py \
  --slot-files worker_4=src/report.py \
  --bind coordinator=claude-code \
  --bind spec_reviewer=deepseek \
  --bind qa_reviewer=codex \
  --bind worker_1=qoder \
  --bind worker_2=codebuddy \
  --bind worker_3=codex \
  --bind worker_4=qoder

# 6. 仅输出单个槽位纯提示词（可直接管道喂给 CLI）或批量导出到目录
concord compose render dual-review-workers-demo --only-slot spec_reviewer
concord compose render co-scientist-demo --out-dir /tmp/concord-session-prompts
```

## 多层级覆盖优先级

`内置 templates/` < `~/.concord/templates/` < `<repo>/.concord/templates/` < `--templates-dir <dir>`
