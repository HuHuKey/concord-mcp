import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Command } from '@commander-js/extra-typings';

import { concordDir, resolveRepoRoot } from '../../config/paths.js';
import {
  buildLaunchPlan,
  composeSession,
  loadTemplateCatalog,
  scaffoldTemplatesDirectory,
  validateTemplateCatalog,
  type ComposedSession,
  type LaunchLayout,
  type LaunchPlan,
  type RecipeSlotBinding,
  type TemplateCatalog,
  type TopicSpec,
} from '../../templates/index.js';

function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Parse `--slot slot=role[:alias]` entries into a slot binding map. */
export function parseSlotAssignments(
  entries: readonly string[],
  target: Record<string, RecipeSlotBinding>,
): void {
  for (const raw of entries) {
    const eqIndex = raw.indexOf('=');
    if (eqIndex <= 0 || eqIndex === raw.length - 1) {
      throw new Error(`Invalid --slot "${raw}". Expected format: <slot>=<role>[:<alias>]`);
    }
    const slot = raw.slice(0, eqIndex).trim();
    const rhs = raw.slice(eqIndex + 1).trim();
    const colonIndex = rhs.indexOf(':');
    const role = (colonIndex >= 0 ? rhs.slice(0, colonIndex) : rhs).trim();
    const alias = colonIndex >= 0 ? rhs.slice(colonIndex + 1).trim() : undefined;
    if (slot === '' || role === '') {
      throw new Error(`Invalid --slot "${raw}". Both <slot> and <role> must be non-empty.`);
    }
    const current = target[slot] ?? {};
    target[slot] = {
      ...current,
      role,
      ...(alias !== undefined && alias !== '' ? { alias } : {}),
    };
  }
}

/** Parse `--bind slot=acp` entries into a slot binding map. */
export function parseAcpBindings(
  entries: readonly string[],
  target: Record<string, RecipeSlotBinding>,
): void {
  for (const raw of entries) {
    const eqIndex = raw.indexOf('=');
    if (eqIndex <= 0 || eqIndex === raw.length - 1) {
      throw new Error(`Invalid --bind "${raw}". Expected format: <slot>=<acp_runtime>`);
    }
    const slot = raw.slice(0, eqIndex).trim();
    const acp = raw.slice(eqIndex + 1).trim();
    if (slot === '' || acp === '') {
      throw new Error(`Invalid --bind "${raw}". Both <slot> and <acp_runtime> must be non-empty.`);
    }
    const current = target[slot] ?? {};
    target[slot] = { ...current, acp };
  }
}

/** Parse `--slot-files slot=path1,path2` entries into a slot binding map. */
export function parseSlotFileAssignments(
  entries: readonly string[],
  target: Record<string, RecipeSlotBinding>,
): void {
  for (const raw of entries) {
    const eqIndex = raw.indexOf('=');
    if (eqIndex <= 0) {
      throw new Error(`Invalid --slot-files "${raw}". Expected format: <slot>=<file1,file2>`);
    }
    const slot = raw.slice(0, eqIndex).trim();
    const files = raw
      .slice(eqIndex + 1)
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== '');
    if (slot === '') {
      throw new Error(`Invalid --slot-files "${raw}". <slot> must be non-empty.`);
    }
    const current = target[slot] ?? {};
    target[slot] = { ...current, expected_files: files };
  }
}

function formatCatalogText(catalog: TemplateCatalog, kindFilter: string): string {
  const sections: string[] = [];
  const showAll = kindFilter === 'all';

  if (showAll || kindFilter === 'roles') {
    const rows = [...catalog.roles.values()].map(
      (role) =>
        `  ${role.id.padEnd(18)} alias="${role.defaultAlias}"  mode=${role.accessMode}  [${role.source}]`,
    );
    sections.push(`Roles (${String(rows.length)}):\n${rows.join('\n') || '  (none)'}`);
  }

  if (showAll || kindFilter === 'formations') {
    const rows = [...catalog.formations.values()].map((entry) => {
      const dyn =
        entry.spec.dynamic_slots === undefined ? '' : `, ${entry.spec.dynamic_slots.prefix}*`;
      const slots = `${Object.keys(entry.spec.slots).join(', ')}${dyn}`;
      return `  ${entry.spec.id.padEnd(18)} ${entry.spec.name} (slots: ${slots}; max_rounds=${String(entry.spec.max_rounds)}) [${entry.source}]`;
    });
    sections.push(`Formations (${String(rows.length)}):\n${rows.join('\n') || '  (none)'}`);
  }

  if (showAll || kindFilter === 'topics') {
    const rows = [...catalog.topics.values()].map(
      (entry) =>
        `  ${entry.spec.id.padEnd(22)} prefix=${entry.spec.task_prefix}  "${entry.spec.title}" [${entry.source}]`,
    );
    sections.push(`Topics (${String(rows.length)}):\n${rows.join('\n') || '  (none)'}`);
  }

  if (showAll || kindFilter === 'runtimes') {
    const rows = [...catalog.runtimes.values()].map(
      (entry) =>
        `  ${entry.spec.id.padEnd(16)} kind=${entry.spec.concord_kind.padEnd(14)} join=${entry.spec.join_mode} [${entry.source}]`,
    );
    sections.push(`ACP Runtimes (${String(rows.length)}):\n${rows.join('\n') || '  (none)'}`);
  }

  if (showAll || kindFilter === 'recipes') {
    const rows = [...catalog.recipes.values()].map(
      (entry) =>
        `  ${entry.spec.id.padEnd(18)} formation=${entry.spec.formation}  topic=${entry.spec.topic_id ?? entry.spec.topic?.title ?? 'inline'} [${entry.source}]`,
    );
    sections.push(`Recipes (${String(rows.length)}):\n${rows.join('\n') || '  (none)'}`);
  }

  return `${sections.join('\n\n')}\n`;
}

function formatComposedText(composed: ComposedSession, onlySlot?: string): string {
  const slots =
    onlySlot === undefined
      ? composed.slots
      : composed.slots.filter((entry) => entry.slot === onlySlot);
  if (onlySlot !== undefined && slots.length === 0) {
    const valid = composed.slots.map((entry) => entry.slot).join(', ');
    throw new Error(`Slot "${onlySlot}" is not active in this session (active: ${valid}).`);
  }
  if (onlySlot !== undefined && slots.length === 1) {
    return `${slots[0]?.prompt ?? ''}\n`;
  }

  const blocks: string[] = [
    `# Concord 多智能体会话编排：${composed.topic.title}`,
    `- 拓扑：${composed.formationName} (${composed.formationId}) | 最大轮次：${String(composed.maxRounds)} | 结项状态：${composed.finishOutcome}`,
  ];
  if (composed.warnings.length > 0) {
    for (const warning of composed.warnings) {
      blocks.push(`- [提示] ${warning}`);
    }
  }

  for (const item of slots) {
    const hint = item.launchHint === undefined ? '' : `\n> 启动参考：\`${item.launchHint}\``;
    blocks.push(
      `\n================================================================================\n` +
        `## 槽位 [${item.slot}] · 别名「${item.alias}」 · 角色 ${item.roleId} · ACP ${item.acpId} · 任务 ${item.taskId}${hint}\n` +
        `================================================================================\n\n` +
        item.prompt,
    );
  }
  return `${blocks.join('\n')}\n`;
}

function writeComposedDirectory(outDir: string, composed: ComposedSession): string[] {
  const targetDir = resolve(outDir);
  mkdirSync(targetDir, { recursive: true });
  const written: string[] = [];

  for (const [index, item] of composed.slots.entries()) {
    const num = String(index + 1).padStart(2, '0');
    const safeSlot = item.slot.replace(/[^a-zA-Z0-9_-]+/gu, '-');
    const filePath = join(targetDir, `${num}-${safeSlot}.md`);
    writeFileSync(filePath, `${item.prompt}\n`, 'utf8');
    written.push(filePath);
  }

  const manifestPath = join(targetDir, 'manifest.json');
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        formationId: composed.formationId,
        formationName: composed.formationName,
        maxRounds: composed.maxRounds,
        finishOutcome: composed.finishOutcome,
        topic: composed.topic,
        warnings: composed.warnings,
        slots: composed.slots.map((slot, index) => ({
          slot: slot.slot,
          alias: slot.alias,
          roleId: slot.roleId,
          acpId: slot.acpId,
          concordKind: slot.concordKind,
          taskId: slot.taskId,
          accessMode: slot.accessMode,
          expectedFiles: slot.expectedFiles,
          launchHint: slot.launchHint ?? null,
          promptFile: `${String(index + 1).padStart(2, '0')}-${slot.slot.replace(/[^a-zA-Z0-9_-]+/gu, '-')}.md`,
        })),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  written.push(manifestPath);
  return written;
}

function parseLaunchLayout(raw: string): LaunchLayout {
  if (raw === 'windows' || raw === 'tiled' || raw === 'main-vertical') {
    return raw;
  }
  throw new Error(`Invalid --layout "${raw}". Expected one of: windows, tiled, main-vertical.`);
}

export function writeLaunchBundle(
  outDir: string,
  composed: ComposedSession,
  plan: LaunchPlan,
): {
  readonly written: readonly string[];
  readonly launchScriptPath: string;
  readonly teardownScriptPath: string;
} {
  const targetDir = resolve(outDir);
  const written = writeComposedDirectory(targetDir, composed);
  const launchScriptPath = join(targetDir, 'launch.sh');
  const teardownScriptPath = join(targetDir, 'teardown.sh');
  writeFileSync(launchScriptPath, plan.launchScript, 'utf8');
  chmodSync(launchScriptPath, 0o755);
  writeFileSync(teardownScriptPath, plan.teardownScript, 'utf8');
  chmodSync(teardownScriptPath, 0o755);
  return {
    written: [...written, launchScriptPath, teardownScriptPath],
    launchScriptPath,
    teardownScriptPath,
  };
}

export function registerComposeCommand(program: Command): void {
  const compose = program
    .command('compose')
    .description('多智能体角色提示词、协作拓扑、话题与 ACP 执行端解耦编排工具');

  compose
    .command('list')
    .description(
      '列出当前可用的角色（roles）、拓扑（formations）、话题（topics）、ACP 运行时与配方',
    )
    .option(
      '--kind <category>',
      '筛选类别（all | roles | formations | topics | runtimes | recipes）',
      'all',
    )
    .option('--templates-dir <dir>', '额外高优先级自定义模板目录')
    .option('--json', '以 JSON 格式输出', false)
    .action((options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const catalog = loadTemplateCatalog({ repoRoot, customDir: options.templatesDir });
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              searchedRoots: catalog.searchedRoots,
              roles: [...catalog.roles.values()],
              formations: [...catalog.formations.values()].map((item) => ({
                ...item.spec,
                source: item.source,
                filePath: item.filePath,
              })),
              topics: [...catalog.topics.values()].map((item) => ({
                ...item.spec,
                source: item.source,
                filePath: item.filePath,
              })),
              runtimes: [...catalog.runtimes.values()].map((item) => ({
                ...item.spec,
                source: item.source,
                filePath: item.filePath,
              })),
              recipes: [...catalog.recipes.values()].map((item) => ({
                ...item.spec,
                source: item.source,
                filePath: item.filePath,
              })),
            },
            null,
            2,
          )}\n`,
        );
        return;
      }
      process.stdout.write(formatCatalogText(catalog, options.kind));
    });

  compose
    .command('render')
    .description('自由组合角色、协作拓扑、话题与 ACP 绑定，生成各槽位解耦引导提示词')
    .argument('[recipe]', '可选配方 ID 或 YAML 文件路径（也可完全通过命令行参数自由拼装）')
    .option(
      '--formation <id>',
      '指定或覆盖协作拓扑 ID（如 panel-debate / hub-spoke / relay-pipeline / peer-council）',
    )
    .option('--topic <idOrFile>', '指定或覆盖话题模板 ID 或 YAML 文件路径')
    .option('--topic-title <title>', '内联指定或覆盖议题标题')
    .option('--goal <text>', '内联指定或覆盖核心目标')
    .option('--task-prefix <prefix>', '内联指定或覆盖任务 ID 前缀（如 TOPIC-01）')
    .option('--deliverable <text>', '内联指定或覆盖交付标准')
    .option('--context <ref>', '追加必读上下文路径或 URI（可重复传入）', collectValues, [])
    .option('--frozen <path>', '追加禁止修改的冻结路径（可重复传入）', collectValues, [])
    .option(
      '--slot <spec>',
      '为槽位指定角色与可选别名：<slot>=<role>[:<alias>]（可重复）',
      collectValues,
      [],
    )
    .option(
      '--bind <spec>',
      '将槽位绑定到具体 ACP 执行端：<slot>=<acp>（可重复）',
      collectValues,
      [],
    )
    .option(
      '--slot-files <spec>',
      '为读写槽位声明预期修改文件：<slot>=<f1,f2>（可重复）',
      collectValues,
      [],
    )
    .option('--max-rounds <n>', '覆盖最大交锋轮次')
    .option('--include-optional', '启用拓扑中的所有可选槽位', false)
    .option('--allow-overlap', '允许多个读写槽位认领重叠文件（仅报告警告）', false)
    .option('--only-slot <slot>', '仅输出单个槽位的纯提示词（适合直接管道喂给 CLI）')
    .option('--out-dir <dir>', '将各槽位提示词与 manifest.json 导出到目录')
    .option('--templates-dir <dir>', '额外高优先级自定义模板目录')
    .option('--json', '以 JSON 格式输出完整编排结果', false)
    .action((recipeArg, options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const catalog = loadTemplateCatalog({ repoRoot, customDir: options.templatesDir });
      const slotOverrides: Record<string, RecipeSlotBinding> = {};
      parseSlotAssignments(options.slot, slotOverrides);
      parseAcpBindings(options.bind, slotOverrides);
      parseSlotFileAssignments(options.slotFiles, slotOverrides);

      const inlineTopic: Partial<TopicSpec> = {
        ...(options.topicTitle === undefined ? {} : { title: options.topicTitle }),
        ...(options.goal === undefined ? {} : { goal: options.goal }),
        ...(options.taskPrefix === undefined ? {} : { task_prefix: options.taskPrefix }),
        ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
        ...(options.context.length === 0 ? {} : { context_refs: options.context }),
        ...(options.frozen.length === 0 ? {} : { frozen_paths: options.frozen }),
      };

      const parsedRounds =
        options.maxRounds === undefined ? undefined : Number.parseInt(options.maxRounds, 10);
      if (parsedRounds !== undefined && (!Number.isInteger(parsedRounds) || parsedRounds < 1)) {
        throw new Error(
          `Invalid --max-rounds "${String(options.maxRounds)}". Must be a positive integer.`,
        );
      }

      const composed = composeSession(catalog, {
        recipeIdOrPath: recipeArg,
        formationId: options.formation,
        topicIdOrPath: options.topic,
        ...(Object.keys(inlineTopic).length === 0 ? {} : { inlineTopic }),
        maxRounds: parsedRounds,
        ...(options.includeOptional ? { includeOptionalSlots: true } : {}),
        allowFileOverlap: options.allowOverlap,
        ...(Object.keys(slotOverrides).length === 0 ? {} : { slotOverrides }),
      });

      if (options.outDir !== undefined) {
        const written = writeComposedDirectory(options.outDir, composed);
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ written, composed }, null, 2)}\n`);
        } else {
          process.stdout.write(
            `Exported ${String(written.length)} file(s) to ${resolve(options.outDir)}:\n`,
          );
          for (const file of written) {
            process.stdout.write(`  ${file}\n`);
          }
        }
        return;
      }

      if (options.json) {
        process.stdout.write(`${JSON.stringify(composed, null, 2)}\n`);
        return;
      }

      process.stdout.write(formatComposedText(composed, options.onlySlot));
    });

  compose
    .command('launch')
    .description('生成多智能体编队的一键 tmux + git worktree 启动脚本（可选直接执行）')
    .argument('[recipe]', '可选配方 ID 或 YAML 文件路径（也可完全通过命令行参数自由拼装）')
    .option('--formation <id>', '指定或覆盖协作拓扑 ID')
    .option('--topic <idOrFile>', '指定或覆盖话题模板 ID 或 YAML 文件路径')
    .option('--topic-title <title>', '内联指定或覆盖议题标题')
    .option('--goal <text>', '内联指定或覆盖核心目标')
    .option('--task-prefix <prefix>', '内联指定或覆盖任务 ID 前缀')
    .option('--deliverable <text>', '内联指定或覆盖交付标准')
    .option('--context <ref>', '追加必读上下文路径或 URI（可重复传入）', collectValues, [])
    .option('--frozen <path>', '追加禁止修改的冻结路径（可重复传入）', collectValues, [])
    .option(
      '--slot <spec>',
      '为槽位指定角色与可选别名：<slot>=<role>[:<alias>]（可重复）',
      collectValues,
      [],
    )
    .option(
      '--bind <spec>',
      '将槽位绑定到具体 ACP 执行端：<slot>=<acp>（可重复）',
      collectValues,
      [],
    )
    .option(
      '--slot-files <spec>',
      '为读写槽位声明预期修改文件：<slot>=<f1,f2>（可重复）',
      collectValues,
      [],
    )
    .option('--max-rounds <n>', '覆盖最大交锋轮次')
    .option('--include-optional', '启用拓扑中的所有可选槽位', false)
    .option('--allow-overlap', '允许多个读写槽位认领重叠文件（仅报告警告）', false)
    .option('--channel <id>', '为所有槽位注入的 CONCORD_CHANNEL_ID（默认取话题 ID）')
    .option('--session <name>', 'tmux 会话名称（默认自动按拓扑与频道生成）')
    .option('--layout <layout>', 'tmux 布局：windows | tiled | main-vertical', 'windows')
    .option('--no-worktrees', '禁用 git worktree 隔离，所有槽位共享主工作目录')
    .option('--base-ref <ref>', '新建 worktree 分支的基线 Git Ref', 'HEAD')
    .option('--out-dir <dir>', '将 launch.sh、teardown.sh、manifest.json 与各槽位提示词写入目录')
    .option('--execute', '导出脚本后立即执行以拉起 tmux 编队', false)
    .option('--templates-dir <dir>', '额外高优先级自定义模板目录')
    .option('--json', '以 JSON 格式输出启动计划与脚本文本', false)
    .action((recipeArg, options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const catalog = loadTemplateCatalog({ repoRoot, customDir: options.templatesDir });
      const slotOverrides: Record<string, RecipeSlotBinding> = {};
      parseSlotAssignments(options.slot, slotOverrides);
      parseAcpBindings(options.bind, slotOverrides);
      parseSlotFileAssignments(options.slotFiles, slotOverrides);

      const inlineTopic: Partial<TopicSpec> = {
        ...(options.topicTitle === undefined ? {} : { title: options.topicTitle }),
        ...(options.goal === undefined ? {} : { goal: options.goal }),
        ...(options.taskPrefix === undefined ? {} : { task_prefix: options.taskPrefix }),
        ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
        ...(options.context.length === 0 ? {} : { context_refs: options.context }),
        ...(options.frozen.length === 0 ? {} : { frozen_paths: options.frozen }),
      };

      const parsedRounds =
        options.maxRounds === undefined ? undefined : Number.parseInt(options.maxRounds, 10);
      if (parsedRounds !== undefined && (!Number.isInteger(parsedRounds) || parsedRounds < 1)) {
        throw new Error(
          `Invalid --max-rounds "${String(options.maxRounds)}". Must be a positive integer.`,
        );
      }

      const composed = composeSession(catalog, {
        recipeIdOrPath: recipeArg,
        formationId: options.formation,
        topicIdOrPath: options.topic,
        ...(Object.keys(inlineTopic).length === 0 ? {} : { inlineTopic }),
        maxRounds: parsedRounds,
        ...(options.includeOptional ? { includeOptionalSlots: true } : {}),
        allowFileOverlap: options.allowOverlap,
        ...(Object.keys(slotOverrides).length === 0 ? {} : { slotOverrides }),
      });

      const plan = buildLaunchPlan(composed, {
        channelId: options.channel,
        sessionName: options.session,
        layout: parseLaunchLayout(options.layout),
        worktrees: options.worktrees,
        baseRef: options.baseRef,
      });

      if (options.outDir !== undefined || options.execute) {
        const targetDir =
          options.outDir ?? join(concordDir(repoRoot), 'sessions', plan.sessionName);
        const bundle = writeLaunchBundle(targetDir, composed, plan);
        if (options.execute) {
          const result = spawnSync('bash', [bundle.launchScriptPath], {
            cwd: repoRoot,
            stdio: 'inherit',
          });
          if (result.status !== null && result.status !== 0) {
            process.exitCode = result.status;
          }
          return;
        }
        if (options.json) {
          process.stdout.write(
            `${JSON.stringify({ written: bundle.written, launchScriptPath: bundle.launchScriptPath, teardownScriptPath: bundle.teardownScriptPath, plan }, null, 2)}
`,
          );
          return;
        }
        process.stdout.write(
          `Exported launch bundle (${String(bundle.written.length)} files) to ${resolve(targetDir)}:
`,
        );
        for (const file of bundle.written) {
          process.stdout.write(`  ${file}
`);
        }
        process.stdout.write(`
Run to start:
  bash ${bundle.launchScriptPath}
`);
        process.stdout.write(`Run to stop:
  bash ${bundle.teardownScriptPath}
`);
        return;
      }

      if (options.json) {
        process.stdout.write(`${JSON.stringify(plan, null, 2)}
`);
        return;
      }

      process.stdout.write(plan.launchScript);
    });

  compose
    .command('validate')
    .description('校验模板 Schema、引用完整性以及角色提示词与具体 ACP 执行端的严格解耦性')
    .option('--templates-dir <dir>', '额外高优先级自定义模板目录')
    .option('--json', '以 JSON 格式输出', false)
    .action((options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const catalog = loadTemplateCatalog({ repoRoot, customDir: options.templatesDir });
      const report = validateTemplateCatalog(catalog);
      if (options.json) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else if (report.ok) {
        process.stdout.write(
          `Templates OK (${String(report.counts.roles)} roles, ${String(report.counts.formations)} formations, ` +
            `${String(report.counts.topics)} topics, ${String(report.counts.runtimes)} ACP runtimes, ` +
            `${String(report.counts.recipes)} recipes; 0 decoupling violations).\n`,
        );
      } else {
        for (const issue of report.issues) {
          process.stderr.write(`- ${issue}\n`);
        }
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
    });

  compose
    .command('init')
    .description('在当前工作区 .concord/templates/ 生成自定义角色、话题与配方脚手架')
    .option('--dir <dir>', '自定义输出目录（默认为 <repo>/.concord/templates）')
    .option('--force', '覆盖已存在的脚手架文件', false)
    .option('--json', '以 JSON 格式输出', false)
    .action((options) => {
      const repoRoot = resolveRepoRoot(process.cwd(), process.env);
      const targetDir = options.dir ?? join(concordDir(repoRoot), 'templates');
      const result = scaffoldTemplatesDirectory({ targetDir, force: options.force });
      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      process.stdout.write(`Initialized Concord templates at ${result.rootDir}\n`);
      for (const file of result.writtenFiles) {
        process.stdout.write(`  created: ${file}\n`);
      }
      for (const file of result.skippedFiles) {
        process.stdout.write(`  skipped (exists): ${file}\n`);
      }
    });
}
