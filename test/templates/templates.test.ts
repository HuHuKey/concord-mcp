import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { shouldAutoJoinConcord } from '../../src/cli/commands/wake.js';
import {
  checkRoleDecoupling,
  composeSession,
  loadTemplateCatalog,
  parseRoleMarkdown,
  scaffoldTemplatesDirectory,
  validateTemplateCatalog,
} from '../../src/templates/index.js';

function isolatedEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), 'concord-tpl-home-'));
  return { HOME: home, USERPROFILE: home };
}

describe('multi-agent decoupled template system', () => {
  it('loads all built-in roles, formations, topics, runtimes, and recipes with zero decoupling violations', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });
    const report = validateTemplateCatalog(catalog);

    expect(report.ok).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.counts.roles).toBeGreaterThanOrEqual(16);
    expect(report.counts.formations).toBeGreaterThanOrEqual(8);
    expect(report.counts.topics).toBeGreaterThanOrEqual(4);
    expect(report.counts.runtimes).toBeGreaterThanOrEqual(10);
    expect(report.counts.recipes).toBeGreaterThanOrEqual(5);
  });

  it('flags role prompts that accidentally hardcode concrete ACP binaries or session ids', () => {
    const badRole = parseRoleMarkdown(
      [
        '---',
        'id: coupled-critic',
        'default_alias: 耦合审稿',
        'access_mode: read_only',
        '---',
        '请使用 qodercli --dangerously-skip-permissions 向 codex:a1b2c3d4 发送审查意见。',
      ].join('\n'),
      'custom',
      '/tmp/coupled-critic.md',
    );

    const violations = checkRoleDecoupling(badRole);
    expect(violations.length).toBeGreaterThanOrEqual(2);
    expect(violations.join('\n')).toContain('qodercli');
  });

  it('swaps ACP runtimes freely without changing role semantics and satisfies wake opt-in rules', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });

    const runA = composeSession(catalog, {
      recipeIdOrPath: 'debate-demo',
      slotOverrides: {
        critic: { acp: 'deepseek' },
        proposer: { acp: 'codex' },
      },
    });
    const runB = composeSession(catalog, {
      recipeIdOrPath: 'debate-demo',
      slotOverrides: {
        critic: { acp: 'qoder' },
        proposer: { acp: 'codebuddy' },
      },
    });

    const criticA = runA.slots.find((item) => item.slot === 'critic');
    const criticB = runB.slots.find((item) => item.slot === 'critic');
    expect(criticA?.acpId).toBe('deepseek');
    expect(criticB?.acpId).toBe('qoder');
    expect(criticA?.alias).toBe('红队挑刺');
    expect(criticB?.alias).toBe('红队挑刺');

    // Every wake_opt_in prompt must trigger shouldAutoJoinConcord without hitting DELEGATED_TASK_PATTERN
    for (const slot of [...runA.slots, ...runB.slots]) {
      const runtime = catalog.runtimes.get(slot.acpId)?.spec;
      if (runtime?.join_mode === 'wake_opt_in') {
        expect(shouldAutoJoinConcord(slot.prompt)).toBe(true);
      }
      expect(slot.prompt).toContain(`\`alias\`: \`"${slot.alias}"\``);
      expect(slot.prompt).toContain('expects_reply: false');
      expect(slot.prompt).toContain('leave_concord');
    }
  });

  it('renders Google AI Co-Scientist, Sakana AI Scientist-v2, and Stanford Virtual Lab research templates', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });

    const coSci = composeSession(catalog, { recipeIdOrPath: 'co-scientist-demo' });
    expect(coSci.slots.map((item) => item.slot)).toEqual([
      'supervisor',
      'generator',
      'reflector',
      'ranker',
      'evolver',
      'meta_reviewer',
    ]);
    const ranker = coSci.slots.find((item) => item.slot === 'ranker');
    expect(ranker?.prompt).toContain('Proximity');
    expect(ranker?.prompt).toContain('Elo');

    const sciV2 = composeSession(catalog, {
      recipeIdOrPath: 'ai-scientist-v2-demo',
      slotOverrides: {
        exp_worker_4: {
          alias: '鲁棒性分支D',
          acp: 'codex',
          expected_files: ['experiments/branch_d/'],
        },
      },
    });
    expect(sciV2.slots.map((item) => item.slot)).toEqual([
      'exp_manager',
      'result_critic',
      'exp_worker_1',
      'exp_worker_2',
      'paper_reviewer',
      'exp_worker_3',
      'exp_worker_4',
    ]);
    const worker4 = sciV2.slots.find((item) => item.slot === 'exp_worker_4');
    expect(worker4?.alias).toBe('鲁棒性分支D');
    expect(worker4?.prompt).toContain('**【由你执行】**');
    expect(worker4?.prompt).toContain('[VERIFIED-NODE]');

    const vLab = composeSession(catalog, {
      formationId: 'virtual-lab',
      inlineTopic: {
        task_prefix: 'VLAB-01',
        title: '情感动力学与强化学习跨学科建模',
        goal: '融合心理学连续情感理论与序列决策建模',
      },
      slotOverrides: {
        specialist_1: { alias: '计算心理学专家', acp: 'claude-code' },
        specialist_2: { alias: '强化学习专家', acp: 'codex' },
        specialist_3: { alias: '统计信号专家', acp: 'qoder' },
        critic: { acp: 'deepseek' },
      },
    });
    expect(vLab.slots).toHaveLength(5);
    expect(vLab.slots.map((item) => item.alias)).toContain('统计信号专家');
  });

  it('supports dual-review-multi-worker dynamic N-worker scaling, dual sign-off, and conflict checks', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });
    const session = composeSession(catalog, {
      formationId: 'dual-review-multi-worker',
      inlineTopic: {
        task_prefix: 'DRMW-99',
        title: '四工位并行开发与双审单协调会签',
        goal: '验证单协调唯一仲裁与正交双审门禁',
        frozen_paths: ['src/frozen/'],
      },
      slotOverrides: {
        coordinator: { acp: 'claude-code' },
        spec_reviewer: { acp: 'deepseek' },
        qa_reviewer: { acp: 'codex' },
        worker_1: { alias: '特征工位', acp: 'qoder', expected_files: ['src/w1.ts'] },
        worker_2: { alias: '策略工位', acp: 'codebuddy', expected_files: ['src/w2.ts'] },
        worker_3: { alias: '评估工位', acp: 'codex', expected_files: ['src/w3.ts'] },
        worker_4: { alias: '报表工位', acp: 'qoder', expected_files: ['src/w4.ts'] },
      },
    });

    expect(session.slots).toHaveLength(7);
    const w3 = session.slots.find((item) => item.slot === 'worker_3');
    expect(w3?.taskId).toBe('DRMW-99-WORKER-3');
    expect(w3?.prompt).toContain('`契约与逻辑一审`');
    expect(w3?.prompt).toContain('`实测与回归二审`');
    expect(w3?.prompt).toContain('**【由你执行】**');
    expect(shouldAutoJoinConcord(w3?.prompt ?? '')).toBe(true);

    // Overlap between dynamic worker_3 and worker_4 is rejected at compile time
    expect(() =>
      composeSession(catalog, {
        formationId: 'dual-review-multi-worker',
        inlineTopic: {
          task_prefix: 'DRMW-ERR',
          title: '动态工位冲突拦截',
          goal: '拦截动态 Worker 同文件重叠',
        },
        slotOverrides: {
          worker_1: { expected_files: ['src/a.ts'] },
          worker_2: { expected_files: ['src/b.ts'] },
          worker_3: { expected_files: ['src/clash.ts'] },
          worker_4: { expected_files: ['src/clash.ts'] },
        },
      }),
    ).toThrow(/overlapping path "src\/clash\.ts"/u);
  });

  it('clears expected_files on read_only roles and cascades workspace .concord/templates overrides', () => {
    const env = isolatedEnv();
    const repoRoot = mkdtempSync(join(tmpdir(), 'concord-tpl-repo-'));
    const wsTemplates = join(repoRoot, '.concord', 'templates');
    scaffoldTemplatesDirectory({ targetDir: wsTemplates });

    mkdirSync(join(wsTemplates, 'roles'), { recursive: true });
    writeFileSync(
      join(wsTemplates, 'roles', 'skeptic.md'),
      [
        '---',
        'id: skeptic',
        'default_alias: 工作区定制审稿',
        'access_mode: read_only',
        '---',
        '你是工作区定制的 **{{alias}}**。',
      ].join('\n'),
      'utf8',
    );

    const catalog = loadTemplateCatalog({ repoRoot, env });
    expect(catalog.roles.get('skeptic')?.defaultAlias).toBe('工作区定制审稿');
    expect(catalog.roles.get('skeptic')?.source).toBe('workspace');

    const readOnlySession = composeSession(catalog, {
      formationId: 'panel-debate',
      inlineTopic: {
        task_prefix: 'RO',
        title: '只读文件保护测试',
        goal: '确保只读角色不会触发虚假范围重叠',
      },
      slotOverrides: {
        critic: { expected_files: ['src/core.ts'] },
      },
    });
    const critic = readOnlySession.slots.find((item) => item.slot === 'critic');
    expect(critic?.expectedFiles).toEqual([]);
    expect(critic?.referenceFiles).toEqual(['src/core.ts']);
    expect(validateTemplateCatalog(catalog).ok).toBe(true);
  });
});
