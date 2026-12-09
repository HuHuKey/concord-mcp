import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ScaffoldOptions {
  readonly targetDir: string;
  readonly force?: boolean | undefined;
}

export interface ScaffoldResult {
  readonly rootDir: string;
  readonly writtenFiles: readonly string[];
  readonly skippedFiles: readonly string[];
}

const STARTER_ROLE = `---
id: domain-specialist
name: 领域专家
default_alias: 领域顾问
access_mode: read_only
summary: 针对特定业务或科研领域提供约束校验与可落地建议
capabilities:
  - 领域知识与基线对齐
  - 实验或业务边界审查
output_contract:
  must_record: [finding, decision]
---
## 角色定位
你担任本次协作中的 **{{alias}}**（关联任务 \`{{task_id}}\`）。请结合项目的领域约束评估同伴提出的方案，不绑定任何特定客户端或底层工具。

## 行动准则
1. 先核对必读上下文中的基线指标与硬性边界，再发表评论。
2. 给出具体、可验证的改进建议；若方案已满足领域要求，明确确认收敛。
`;

const STARTER_TOPIC = `id: custom-topic
task_prefix: TOPIC-01
title: 自定义协作议题示例
goal: 在不耦合具体 ACP 客户端的前提下完成多视角方案评估与任务拍板
background: 可在此填写项目背景、实验假设或待重构模块的上下文。
context_refs:
  - README.md
frozen_paths: []
deliverable: 形成明确的技术决议、变更清单与已知风险记录
`;

const STARTER_RECIPE = `id: custom-session
name: 自定义多智能体研讨配方
formation: panel-debate
max_rounds: 2
topic_id: custom-topic
bindings:
  moderator:
    role: moderator
    alias: 主持裁决
    acp: codex
  proposer:
    role: proposer
    alias: 方案主笔
    acp: claude-code
  critic:
    role: skeptic
    alias: 红队挑刺
    acp: deepseek
  verifier:
    role: domain-specialist
    alias: 领域顾问
    acp: qoder
`;

/** Scaffold a starter `.concord/templates/` directory for workspace customization. */
export function scaffoldTemplatesDirectory(options: ScaffoldOptions): ScaffoldResult {
  const rootDir = resolve(options.targetDir);
  const subdirs = ['roles', 'formations', 'topics', 'runtimes', 'recipes'];
  for (const sub of subdirs) {
    mkdirSync(join(rootDir, sub), { recursive: true });
  }

  const filesToWrite: readonly { relPath: string; content: string }[] = [
    { relPath: join('roles', 'domain-specialist.md'), content: STARTER_ROLE },
    { relPath: join('topics', 'custom-topic.yaml'), content: STARTER_TOPIC },
    { relPath: join('recipes', 'custom-session.yaml'), content: STARTER_RECIPE },
  ];

  const writtenFiles: string[] = [];
  const skippedFiles: string[] = [];

  for (const entry of filesToWrite) {
    const absPath = join(rootDir, entry.relPath);
    if (existsSync(absPath) && !options.force) {
      skippedFiles.push(absPath);
      continue;
    }
    writeFileSync(absPath, entry.content, 'utf8');
    writtenFiles.push(absPath);
  }

  return { rootDir, writtenFiles, skippedFiles };
}
