import { existsSync, readFileSync } from 'node:fs';

import { HARNESS_CONFIGS } from '../../domain/harness-config.js';
import {
  deepseekConfigPath,
  deepseekHome,
  hasDeepseekConfig,
  hasDeepseekHooksPlugin,
  hasUnguardedLegacyDeepseekConfig,
  installDeepseekConfig,
  upgradeLegacyDeepseekConfigIfPresent,
} from '../deepseek-config.js';
import type { AdapterReport } from './index.js';

/**
 * Install DeepSeek MCP configuration without injecting a root `concord-mcp`
 * into profiles that already mount per-session `dsh-concord-hooks`. Any legacy
 * unguarded home-level row is upgraded in place with the profile-dir guard.
 */
export function installDeepseekAdapter(env: NodeJS.ProcessEnv = process.env): void {
  if (hasDeepseekHooksPlugin(env)) {
    upgradeLegacyDeepseekConfigIfPresent(env);
    return;
  }
  installDeepseekConfig(env);
}

/** Native MCP registration alone gives pull+busy; per-session `dsh-concord-hooks` adds idle wake & steer. */
export function statusDeepseek(
  executable: string | undefined,
  env: NodeJS.ProcessEnv,
): AdapterReport {
  const config = HARNESS_CONFIGS.deepseek;
  const path = deepseekConfigPath(env);
  const hasHooks = executable !== undefined && hasDeepseekHooksPlugin(env);
  let hasNative = false;
  let hasUnguardedLegacy = false;
  let detail = 'DeepSeek Harness needs a Concord MCP entry in its cordis.patch.yml.';
  if (executable !== undefined && existsSync(path)) {
    try {
      const content = readFileSync(path, 'utf8');
      if (hasHooks) {
        hasUnguardedLegacy = hasUnguardedLegacyDeepseekConfig(content);
      } else {
        hasNative = hasDeepseekConfig(content);
      }
    } catch {
      if (!hasHooks) {
        detail = 'DeepSeek Harness cordis.patch.yml could not be read. Check its permissions.';
      }
    }
  }
  if (hasHooks && hasUnguardedLegacy) {
    return {
      harness: config.name,
      detected: true,
      status: 'action_required',
      monitor: config.monitor.kind,
      capabilities: [...config.installedCapabilities],
      detail:
        `${path} still has an unguarded root concord-mcp entry that overrides profile disabled:true ` +
        `inside ~/.dsh/profiles/*. Run \`concord setup\` or \`concord doctor --fix\` to add the profile guard.`,
      installedPath: path,
    };
  }
  const installed = hasHooks || hasNative;
  const capabilities = hasHooks
    ? [...config.installedCapabilities]
    : hasNative
      ? ['pull', 'busy']
      : [];
  const installedPath = hasNative ? path : hasHooks ? deepseekHome(env) : undefined;
  return {
    harness: config.name,
    detected: executable !== undefined,
    status: executable === undefined ? 'not_detected' : installed ? 'installed' : 'action_required',
    monitor: config.monitor.kind,
    capabilities,
    detail:
      executable === undefined
        ? 'DeepSeek Harness (dsh) was not found on PATH.'
        : installed
          ? config.installedDetail
          : detail,
    ...(installedPath !== undefined ? { installedPath } : {}),
  };
}
