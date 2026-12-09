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
    expect(report.counts.roles).toBeGreaterThanOrEqual(7);
    expect(report.counts.formations).toBeGreaterThanOrEqual(4);
    expect(report.counts.topics).toBeGreaterThanOrEqual(2);
    expect(report.counts.runtimes).toBeGreaterThanOrEqual(10);
    expect(report.counts.recipes).toBeGreaterThanOrEqual(2);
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

  it('allows free ad-hoc pairing of any formation, role combination, and inline topic', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });
    const session = composeSession(catalog, {
      formationId: 'peer-council',
      inlineTopic: {
        task_prefix: 'EMO-99',
        title: '对话连续情感流状态核设计评审',
        goal: '独立评估局部平滑与情绪突变门控的消融矩阵',
        context_refs: ['docs/method.md', 'viking://papers/emo-flow.md'],
        frozen_paths: ['src/baseline/'],
      },
      slotOverrides: {
        chair: { role: 'moderator', alias: '评审主席', acp: 'claude-code' },
        reviewer_a: { role: 'skeptic', alias: '理论挑刺', acp: 'deepseek' },
        reviewer_b: { role: 'empiricist', alias: '显存核验', acp: 'codex' },
      },
    });

    expect(session.slots).toHaveLength(3);
    expect(session.slots.map((item) => item.taskId)).toEqual([
      'EMO-99-CHAIR',
      'EMO-99-REVIEWER-A',
      'EMO-99-REVIEWER-B',
    ]);
    const revA = session.slots.find((item) => item.slot === 'reviewer_a');
    expect(revA?.expectedFiles).toEqual([]);
    expect(revA?.prompt).toContain('对话连续情感流状态核设计评审');
    expect(revA?.prompt).toContain('viking://papers/emo-flow.md');
    expect(revA?.prompt).toContain('src/baseline/');
  });

  it('clears expected_files on read_only roles and rejects overlapping write_scoped claims by default', () => {
    const catalog = loadTemplateCatalog({ env: isolatedEnv() });

    // Read-only role moves expected_files to read-only referenceFiles with a warning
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
    expect(readOnlySession.warnings).toHaveLength(1);

    // Concurrent write_scoped overlap throws unless allowFileOverlap is true
    expect(() =>
      composeSession(catalog, {
        formationId: 'hub-spoke',
        inlineTopic: {
          task_prefix: 'WR',
          title: '并发写冲突检测',
          goal: '拦截同文件并发认领',
        },
        slotOverrides: {
          worker_a: { expected_files: ['src/shared.ts'] },
          worker_b: { expected_files: ['src/shared.ts'] },
        },
      }),
    ).toThrow(/overlapping path "src\/shared\.ts"/u);

    // Duplicate active aliases also fail at compile time
    expect(() =>
      composeSession(catalog, {
        formationId: 'panel-debate',
        inlineTopic: {
          task_prefix: 'DUP',
          title: '重名拦截',
          goal: '拦截重复别名',
        },
        slotOverrides: {
          proposer: { alias: '同一别名' },
          critic: { alias: '同一别名' },
        },
      }),
    ).toThrow(/Duplicate alias "同一别名"/u);
  });

  it('cascades workspace .concord/templates overrides on top of built-in templates', () => {
    const env = isolatedEnv();
    const repoRoot = mkdtempSync(join(tmpdir(), 'concord-tpl-repo-'));
    const wsTemplates = join(repoRoot, '.concord', 'templates');
    scaffoldTemplatesDirectory({ targetDir: wsTemplates });

    // Override built-in skeptic default_alias in workspace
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
    expect(catalog.roles.get('domain-specialist')?.source).toBe('workspace');
    expect(validateTemplateCatalog(catalog).ok).toBe(true);
  });
});
