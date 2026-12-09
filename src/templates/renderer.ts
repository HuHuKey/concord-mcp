import type { TemplateCatalog } from './catalog.js';
import { resolveRecipe, resolveTopic } from './catalog.js';
import {
  dynamicSlotWildcard,
  matchesDynamicSlot,
  type AcpRuntimeSpec,
  type FormationSlotSpec,
  type FormationSpec,
  type RecipeSlotBinding,
  type RoleAccessMode,
  type RoleTemplate,
  type TopicSpec,
} from './schemas.js';

export interface ComposeRequest {
  readonly recipeIdOrPath?: string | undefined;
  readonly formationId?: string | undefined;
  readonly topicIdOrPath?: string | undefined;
  readonly inlineTopic?: Partial<TopicSpec> | undefined;
  readonly maxRounds?: number | undefined;
  readonly includeOptionalSlots?: boolean | undefined;
  readonly allowFileOverlap?: boolean | undefined;
  readonly slotOverrides?: Readonly<Record<string, RecipeSlotBinding>> | undefined;
}

export interface RenderedSlotPrompt {
  readonly slot: string;
  readonly roleId: string;
  readonly roleName: string;
  readonly alias: string;
  readonly taskId: string;
  readonly accessMode: RoleAccessMode;
  readonly isCoordinator: boolean;
  readonly acpId: string;
  readonly concordKind: string;
  readonly expectedFiles: readonly string[];
  readonly referenceFiles: readonly string[];
  readonly modules: readonly string[];
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
  readonly launchHint?: string | undefined;
  readonly prompt: string;
}

export interface ComposedSession {
  readonly formationId: string;
  readonly formationName: string;
  readonly maxRounds: number;
  readonly finishOutcome: 'review_ready' | 'complete';
  readonly topic: TopicSpec;
  readonly warnings: readonly string[];
  readonly slots: readonly RenderedSlotPrompt[];
}

function mergeSlotBinding(
  base: RecipeSlotBinding | undefined,
  override: RecipeSlotBinding | undefined,
): RecipeSlotBinding {
  if (base === undefined) return override ?? {};
  if (override === undefined) return base;
  return {
    ...base,
    ...(override.role === undefined ? {} : { role: override.role }),
    ...(override.alias === undefined ? {} : { alias: override.alias }),
    ...(override.acp === undefined ? {} : { acp: override.acp }),
    ...(override.task_id === undefined ? {} : { task_id: override.task_id }),
    ...(override.expected_files === undefined ? {} : { expected_files: override.expected_files }),
    ...(override.modules === undefined ? {} : { modules: override.modules }),
    ...(override.worktree === undefined ? {} : { worktree: override.worktree }),
    ...(override.branch === undefined ? {} : { branch: override.branch }),
    ...(override.notes === undefined ? {} : { notes: override.notes }),
  };
}

function buildEffectiveTopic(
  catalog: TemplateCatalog,
  request: ComposeRequest,
  recipeTopicId: string | undefined,
  recipeInlineTopic: TopicSpec | undefined,
): TopicSpec {
  let base: TopicSpec | undefined;
  if (request.topicIdOrPath !== undefined) {
    base = resolveTopic(catalog, request.topicIdOrPath).spec;
  } else if (recipeTopicId !== undefined) {
    base = resolveTopic(catalog, recipeTopicId).spec;
  } else if (recipeInlineTopic !== undefined) {
    base = recipeInlineTopic;
  }

  const patch = request.inlineTopic;
  const id = patch?.id ?? base?.id ?? 'adhoc-topic';
  const taskPrefix = patch?.task_prefix ?? base?.task_prefix ?? 'TOPIC';
  const title = patch?.title ?? base?.title;
  const goal = patch?.goal ?? base?.goal ?? title;

  if (title === undefined || title.trim() === '') {
    throw new Error(
      'A topic is required: pass --topic <id|file>, --topic-title <title>, or a recipe with topic.',
    );
  }

  return {
    id,
    task_prefix: taskPrefix,
    title,
    goal: goal ?? title,
    ...(patch?.background !== undefined
      ? { background: patch.background }
      : base?.background !== undefined
        ? { background: base.background }
        : {}),
    context_refs: patch?.context_refs ?? base?.context_refs ?? [],
    frozen_paths: patch?.frozen_paths ?? base?.frozen_paths ?? [],
    ...(patch?.deliverable !== undefined
      ? { deliverable: patch.deliverable }
      : base?.deliverable !== undefined
        ? { deliverable: base.deliverable }
        : {}),
    modules: patch?.modules ?? base?.modules ?? [],
    risk_tags: patch?.risk_tags ?? base?.risk_tags ?? [],
    slot_scopes: { ...(base?.slot_scopes ?? {}), ...(patch?.slot_scopes ?? {}) },
  };
}

function interpolateRoleBody(
  body: string,
  vars: { alias: string; taskId: string; topicTitle: string; slot: string },
): string {
  return body
    .replaceAll('{{alias}}', vars.alias)
    .replaceAll('{{task_id}}', vars.taskId)
    .replaceAll('{{topic_title}}', vars.topicTitle)
    .replaceAll('{{slot}}', vars.slot);
}

function renderJoinHeader(runtime: AcpRuntimeSpec): string {
  if (runtime.join_mode === 'wake_opt_in') {
    return (
      '请接入 concord 协作工作区，并严格按以下多智能体协议执行任务' +
      '（所有任务设定、进度记录、交接证据与跨端消息统一使用中文）：'
    );
  }
  if (runtime.join_mode === 'manual_or_cli') {
    return (
      '请接入 concord 协作工作区（若当前环境未挂载 Concord MCP，请改用 `concord work` CLI 完成同等调用），' +
      '所有记录与跨端消息统一使用中文：'
    );
  }
  return '本项目启用 Concord MCP 多智能体协作，请按以下协议执行任务（所有记录与跨端消息统一使用中文）：';
}

interface ResolvedSlotDraft {
  readonly slot: string;
  readonly role: RoleTemplate;
  readonly alias: string;
  readonly taskId: string;
  readonly isCoordinator: boolean;
  readonly runtime: AcpRuntimeSpec;
  readonly expectedFiles: readonly string[];
  readonly referenceFiles: readonly string[];
  readonly modules: readonly string[];
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
  readonly notes?: string | undefined;
}

function resolveEffectiveSlotEntries(
  formation: FormationSpec,
  bindingKeys: ReadonlySet<string>,
): [string, FormationSlotSpec][] {
  const entries: [string, FormationSlotSpec][] = Object.entries(formation.slots);
  const dyn = formation.dynamic_slots;
  if (dyn === undefined) {
    return entries;
  }
  const extraKeys = [...bindingKeys]
    .filter((key) => formation.slots[key] === undefined && matchesDynamicSlot(key, formation))
    .sort((left, right) => left.localeCompare(right));
  for (const key of extraKeys) {
    const suffix = key.slice(dyn.prefix.length).toUpperCase();
    entries.push([
      key,
      {
        default_role: dyn.default_role,
        alias: `${dyn.alias_prefix}${suffix}`,
        ...(dyn.description === undefined ? {} : { description: dyn.description }),
        is_coordinator: false,
        optional: false,
      },
    ]);
  }
  return entries;
}

function renderPhaseLines(
  draft: ResolvedSlotDraft,
  allDrafts: readonly ResolvedSlotDraft[],
  formation: FormationSpec,
): string[] {
  const aliasBySlot = new Map(allDrafts.map((peer) => [peer.slot, peer.alias]));
  const activeSlots = new Set(allDrafts.map((peer) => peer.slot));
  const wildcard = dynamicSlotWildcard(formation);
  const dynPrefix = formation.dynamic_slots?.prefix;
  const dynamicPeers =
    dynPrefix === undefined ? [] : allDrafts.filter((peer) => peer.slot.startsWith(dynPrefix));

  const lines: string[] = [];
  for (const phase of formation.protocol.phases) {
    const isWildcardActor = wildcard !== undefined && phase.actor === wildcard;
    if (isWildcardActor) {
      if (dynamicPeers.length === 0) continue;
    } else if (!activeSlots.has(phase.actor)) {
      continue;
    }

    const actorMatchesSelf = isWildcardActor
      ? dynPrefix !== undefined && draft.slot.startsWith(dynPrefix)
      : phase.actor === draft.slot;
    const prefix = actorMatchesSelf ? '**【由你执行】** ' : '';
    const actorLabel = isWildcardActor
      ? dynamicPeers.map((peer) => `\`${peer.alias}\``).join(' / ')
      : `\`${aliasBySlot.get(phase.actor) ?? phase.actor}\``;

    const targetLabels: string[] = [];
    for (const target of phase.targets) {
      if (target === 'all') {
        targetLabels.push('全体在线成员');
      } else if (wildcard !== undefined && target === wildcard) {
        for (const peer of dynamicPeers) {
          targetLabels.push(`\`${peer.alias}\``);
        }
      } else if (activeSlots.has(target)) {
        targetLabels.push(`\`${aliasBySlot.get(target) ?? target}\``);
      }
    }

    const targetText = targetLabels.length === 0 ? '' : `（目标：${targetLabels.join('、')}）`;
    const replyHint = phase.expects_reply === false ? ' [发送时务必设 `expects_reply: false`]' : '';
    lines.push(
      `${String(phase.step)}. ${prefix}${actorLabel}${targetText}：${phase.action}${replyHint}`,
    );
  }
  return lines;
}

function renderSingleSlotPrompt(
  draft: ResolvedSlotDraft,
  allDrafts: readonly ResolvedSlotDraft[],
  formation: FormationSpec,
  topic: TopicSpec,
  maxRounds: number,
): string {
  const startArgs: string[] = [
    `  - \`task_id\`: \`"${draft.taskId}"\``,
    `  - \`title\`: \`"${draft.alias}：${topic.title}"\``,
    `  - \`alias\`: \`"${draft.alias}"\``,
  ];
  if (draft.runtime.pass_kind_in_start_work) {
    startArgs.push(`  - \`kind\`: \`"${draft.runtime.concord_kind}"\``);
  }
  if (draft.runtime.requires_explicit_agent_id) {
    startArgs.push('  - `agent_id`: 传入当前会话钩子或启动器注入的专属 `agent_id`');
  }
  startArgs.push(
    draft.role.accessMode === 'read_only'
      ? '  - `expected_files`: `[]`（当前角色为只读研讨/评审定位，严禁直接修改业务源码，避免产生虚假文件冲突告警）'
      : `  - \`expected_files\`: \`${JSON.stringify(draft.expectedFiles)}\``,
  );
  if (draft.modules.length > 0) {
    startArgs.push(`  - \`modules\`: \`${JSON.stringify(draft.modules)}\``);
  }
  if (draft.worktree !== undefined) {
    startArgs.push(`  - \`worktree\`: \`"${draft.worktree}"\``);
  }
  if (draft.branch !== undefined) {
    startArgs.push(`  - \`branch\`: \`"${draft.branch}"\``);
  }

  const rosterLines = allDrafts.map((peer) => {
    const selfTag = peer.slot === draft.slot ? '（**你的槽位**）' : '';
    const coordTag = peer.isCoordinator ? ' · 协调收敛' : '';
    const modeTag = peer.role.accessMode === 'read_only' ? '只读' : '读写';
    return `- \`${peer.alias}\`${selfTag}：槽位 \`${peer.slot}\` | 角色 \`${peer.role.name}\` | 任务 \`${peer.taskId}\` | ${modeTag}${coordTag}`;
  });

  const phaseLines = renderPhaseLines(draft, allDrafts, formation);

  const topicLines: string[] = [`- **议题标题**：${topic.title}`, `- **核心目标**：${topic.goal}`];
  if (topic.background !== undefined) {
    topicLines.push(`- **背景说明**：${topic.background}`);
  }
  if (topic.deliverable !== undefined) {
    topicLines.push(`- **交付标准**：${topic.deliverable}`);
  }
  const allRefs = [...new Set([...topic.context_refs, ...draft.referenceFiles])];
  if (allRefs.length > 0) {
    topicLines.push(`- **必读上下文**：${allRefs.map((ref) => `\`${ref}\``).join('、')}`);
  }
  if (topic.frozen_paths.length > 0) {
    topicLines.push(
      `- **冻结禁区（严禁修改）**：${topic.frozen_paths.map((path) => `\`${path}\``).join('、')}`,
    );
  }
  if (draft.notes !== undefined) {
    topicLines.push(`- **本槽位补充说明**：${draft.notes}`);
  }

  const mustRecordHint =
    draft.role.mustRecord.length > 0
      ? `- 关键推进节点请调用 \`update_work(operation="record", task_id="${draft.taskId}", kind=...)\` 留痕（重点记录：${draft.role.mustRecord.map((kind) => `\`${kind}\``).join('、')}）。\n`
      : '';

  const roleBody = interpolateRoleBody(draft.role.body, {
    alias: draft.alias,
    taskId: draft.taskId,
    topicTitle: topic.title,
    slot: draft.slot,
  });

  return [
    renderJoinHeader(draft.runtime),
    '',
    '### 1. 入场注册与职责别名绑定',
    '- 第一步立即调用 `start_work` 占住职责别名并声明范围：',
    ...startArgs,
    '- 若中途职责调整可随时调用 `set_alias` 更新中文别名，底层调度 `agent_id` 保持不变。',
    '- 注册后立即调用一次 `inspect_work()` 获取在线名册，确认各同伴当前的 `alias` 与规范 `agent_id`。',
    '',
    `### 2. 本场协作阵容（拓扑：${formation.name} · 交锋上限 ${String(maxRounds)} 轮）`,
    ...rosterLines,
    '- **解耦寻址规则**：跨端发消息（`update_work` 的 `operation="prompt"|"reply"`）或会话交接（`transfer_work`）时，`to_agent_id` 优先传 `inspect_work` 查到的目标规范 `agent_id`，也可直接传对方唯一的中文 `alias`；若目标同伴尚未上线，先完成本槽位预研并记录 `finding`，切勿盲目刷屏重试。',
    '',
    `### 3. 你的角色指令（${draft.role.name}）`,
    roleBody,
    '',
    '### 4. 本场话题、上下文与边界约束',
    ...topicLines,
    '',
    '### 5. 协作步序与防死循环停机纪律',
    ...phaseLines,
    `- **收敛条件**：${formation.protocol.convergence_rule}`,
    `${mustRecordHint}- **防死循环唤醒**：本场交锋最多不超过 **${String(maxRounds)} 轮**；仅用于礼貌确认收到或结项广播的消息，**必须显式设置 \`expects_reply: false\`**，严禁为了说“收到”而再次唤醒空闲会话。`,
    `- **优雅离场**：确认本槽位工作闭环后，调用 \`finish_work(task_id="${draft.taskId}", outcome="${formation.finish_outcome}")\` 归档中文变更/结论摘要，最后调用 \`leave_concord\` 下线并停止后台唤醒监听。`,
  ].join('\n');
}

/**
 * Compile a decoupled multi-agent session from Role + Formation + Topic + ACP Runtime bindings.
 */
export function composeSession(catalog: TemplateCatalog, request: ComposeRequest): ComposedSession {
  const recipe =
    request.recipeIdOrPath === undefined
      ? undefined
      : resolveRecipe(catalog, request.recipeIdOrPath).spec;

  const formationId = request.formationId ?? recipe?.formation;
  if (formationId === undefined) {
    throw new Error('A formation is required: pass --formation <id> or specify a recipe.');
  }
  const formationEntry = catalog.formations.get(formationId);
  if (formationEntry === undefined) {
    const known = [...catalog.formations.keys()].join(', ') || 'none';
    throw new Error(`Unknown formation "${formationId}". Available formations: ${known}`);
  }
  const formation = formationEntry.spec;

  const topic = buildEffectiveTopic(catalog, request, recipe?.topic_id, recipe?.topic);
  const maxRounds = request.maxRounds ?? recipe?.max_rounds ?? formation.max_rounds;
  const includeOptional = request.includeOptionalSlots ?? recipe?.include_optional_slots ?? false;

  const allBindingKeys = new Set([
    ...Object.keys(recipe?.bindings ?? {}),
    ...Object.keys(request.slotOverrides ?? {}),
  ]);
  for (const key of allBindingKeys) {
    const isKnown = formation.slots[key] !== undefined || matchesDynamicSlot(key, formation);
    if (!isKnown) {
      const dynHint =
        formation.dynamic_slots === undefined ? '' : `, ${formation.dynamic_slots.prefix}<id>`;
      const validSlots = `${Object.keys(formation.slots).join(', ')}${dynHint}`;
      throw new Error(
        `Slot "${key}" does not exist in formation "${formation.id}" (valid slots: ${validSlots}).`,
      );
    }
  }

  const genericRuntime = catalog.runtimes.get('generic-acp')?.spec ?? {
    id: 'generic-acp',
    name: '通用 ACP / MCP 智能体',
    concord_kind: 'generic-acp',
    join_mode: 'wake_opt_in' as const,
    pass_kind_in_start_work: false,
    requires_explicit_agent_id: false,
  };

  const drafts: ResolvedSlotDraft[] = [];
  const usedAliases = new Map<string, string>();
  const warnings: string[] = [];

  const effectiveSlots = resolveEffectiveSlotEntries(
    formation,
    new Set([...allBindingKeys, ...Object.keys(topic.slot_scopes)]),
  );

  for (const [slotName, slotSpec] of effectiveSlots) {
    const merged = mergeSlotBinding(recipe?.bindings[slotName], request.slotOverrides?.[slotName]);
    const explicitlyBound =
      recipe?.bindings[slotName] !== undefined || request.slotOverrides?.[slotName] !== undefined;
    if (slotSpec.optional && !includeOptional && !explicitlyBound) {
      continue;
    }

    const roleId = merged.role ?? slotSpec.default_role;
    const role = catalog.roles.get(roleId);
    if (role === undefined) {
      const knownRoles = [...catalog.roles.keys()].join(', ') || 'none';
      throw new Error(
        `Slot "${slotName}" references unknown role "${roleId}". Available roles: ${knownRoles}`,
      );
    }

    const alias = (merged.alias ?? slotSpec.alias).trim();
    const existingHolder = usedAliases.get(alias);
    if (existingHolder !== undefined) {
      throw new Error(
        `Duplicate alias "${alias}" assigned to both slots "${existingHolder}" and "${slotName}". Concord active aliases must be unique.`,
      );
    }
    usedAliases.set(alias, slotName);

    const acpId = merged.acp ?? 'generic-acp';
    const runtimeEntry = catalog.runtimes.get(acpId);
    if (merged.acp !== undefined && runtimeEntry === undefined) {
      const knownRuntimes = [...catalog.runtimes.keys()].join(', ') || 'none';
      throw new Error(
        `Slot "${slotName}" references unknown ACP runtime "${acpId}". Available runtimes: ${knownRuntimes}`,
      );
    }
    const runtime = runtimeEntry?.spec ?? genericRuntime;

    const topicScope = topic.slot_scopes[slotName];
    const rawFiles = merged.expected_files ?? topicScope?.expected_files ?? [];
    const expectedFiles = role.accessMode === 'read_only' ? [] : rawFiles;
    const referenceFiles = role.accessMode === 'read_only' ? rawFiles : [];
    if (role.accessMode === 'read_only' && rawFiles.length > 0) {
      warnings.push(
        `Slot "${slotName}" (${alias}) uses read_only role "${role.id}"; moved ${String(rawFiles.length)} file(s) from expected_files to read-only references.`,
      );
    }

    const modules = [
      ...new Set([...topic.modules, ...(topicScope?.modules ?? []), ...(merged.modules ?? [])]),
    ];
    const suffix = slotName.replace(/[^A-Za-z0-9]+/gu, '-').toUpperCase();
    const taskId = merged.task_id ?? `${topic.task_prefix}-${suffix}`;
    const notes = merged.notes ?? topicScope?.notes;

    drafts.push({
      slot: slotName,
      role,
      alias,
      taskId,
      isCoordinator: slotSpec.is_coordinator,
      runtime,
      expectedFiles,
      referenceFiles,
      modules,
      ...(merged.worktree === undefined ? {} : { worktree: merged.worktree }),
      ...(merged.branch === undefined ? {} : { branch: merged.branch }),
      ...(notes === undefined ? {} : { notes }),
    });
  }

  const fileOwners = new Map<string, string[]>();
  for (const draft of drafts) {
    for (const file of draft.expectedFiles) {
      const normalized = file.trim().replace(/\/+$/u, '');
      if (normalized === '') continue;
      const owners = fileOwners.get(normalized) ?? [];
      owners.push(`${draft.slot}(${draft.alias})`);
      fileOwners.set(normalized, owners);
    }
  }
  for (const [path, owners] of fileOwners.entries()) {
    if (owners.length > 1) {
      const msg = `Concurrent write_scoped slots claim overlapping path "${path}": ${owners.join(', ')}.`;
      if (!request.allowFileOverlap) {
        throw new Error(`${msg} Split expected_files or pass --allow-overlap if intentional.`);
      }
      warnings.push(msg);
    }
  }

  const slots: RenderedSlotPrompt[] = drafts.map((draft) => ({
    slot: draft.slot,
    roleId: draft.role.id,
    roleName: draft.role.name,
    alias: draft.alias,
    taskId: draft.taskId,
    accessMode: draft.role.accessMode,
    isCoordinator: draft.isCoordinator,
    acpId: draft.runtime.id,
    concordKind: draft.runtime.concord_kind,
    expectedFiles: draft.expectedFiles,
    referenceFiles: draft.referenceFiles,
    modules: draft.modules,
    ...(draft.worktree === undefined ? {} : { worktree: draft.worktree }),
    ...(draft.branch === undefined ? {} : { branch: draft.branch }),
    ...(draft.runtime.launch_hint === undefined ? {} : { launchHint: draft.runtime.launch_hint }),
    prompt: renderSingleSlotPrompt(draft, drafts, formation, topic, maxRounds),
  }));

  return {
    formationId: formation.id,
    formationName: formation.name,
    maxRounds,
    finishOutcome: formation.finish_outcome,
    topic,
    warnings,
    slots,
  };
}
