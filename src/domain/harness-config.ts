/**
 * The verified delivery contract for every supported coding harness.
 *
 * Installation, diagnostics, endpoint registration, and generated agent
 * guidance all read this catalog. Keep harness-specific lifecycle knowledge
 * here rather than teaching each caller its own slightly different version.
 */

export const harnessNames = [
  'claude-code',
  'codex',
  'cursor',
  'gemini',
  'grok',
  'goose',
  'openclaw',
  'hermes',
  'antigravity',
  'copilot-cli',
  'devin',
  'opencode',
  'qwen',
  'kiro',
  'deepseek',
  'codebuddy',
  'qoder',
  'zcode',
] as const;
export type HarnessName = (typeof harnessNames)[number];

export const transports = ['pull', 'local-ipc', 'app-server'] as const;
export type Transport = (typeof transports)[number];

export const reaches = ['busy', 'idle'] as const;
export type Reach = (typeof reaches)[number];

export const deliveryCapabilities = ['pull', 'inject', 'steer'] as const;
export type DeliveryCapability = (typeof deliveryCapabilities)[number];

export interface EndpointCapability {
  transport: Transport;
  reach: readonly Reach[];
  operations: readonly DeliveryCapability[];
}

export type MonitorKind = 'native-monitor' | 'managed-controller' | 'harness-monitor';

export type MonitorLifecycle = 'native' | 'managed' | 'persistent' | 'one-shot';
export type MonitorCompletion = 'native' | 'controller' | 'shell-inject';

export interface HarnessMonitorConfig {
  kind: MonitorKind;
  lifecycle: MonitorLifecycle;
  completion: MonitorCompletion;
  /** CLI command; `<agent-id>` is supplied by the harness SessionStart hook. */
  command?: string;
  /** Whether the harness should own this as a background task. */
  background: boolean;
  verified: boolean;
  /** Native shell support is separate from whether completion can wake a turn. */
  backgroundShell?: {
    supported: boolean;
    completionStartsTurn: boolean;
  };
}

export interface HarnessConfig {
  name: HarnessName;
  executable: string;
  minimumVersion: readonly [number, number, number];
  defaultCapability: EndpointCapability;
  monitorCapability: EndpointCapability;
  monitor: HarnessMonitorConfig;
  installedCapabilities: readonly string[];
  installedDetail: string;
  unsupportedDetail: string;
}

const busyPull: EndpointCapability = {
  transport: 'pull',
  reach: ['busy'],
  operations: ['pull', 'steer'],
};

const idlePull: EndpointCapability = {
  transport: 'pull',
  reach: ['busy', 'idle'],
  operations: ['pull', 'steer'],
};

const idleInject: EndpointCapability = {
  transport: 'pull',
  reach: ['busy', 'idle'],
  operations: ['pull', 'inject', 'steer'],
};

export const HARNESS_CONFIGS: Record<HarnessName, HarnessConfig> = {
  'claude-code': {
    name: 'claude-code',
    executable: 'claude',
    minimumVersion: [2, 1, 105],
    defaultCapability: idleInject,
    monitorCapability: idleInject,
    monitor: {
      kind: 'native-monitor',
      lifecycle: 'native',
      completion: 'native',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail: 'Native plugin monitor wakes idle sessions; lifecycle hooks cover busy turns.',
    unsupportedDetail: 'Claude Code does not meet the verified plugin monitor baseline (2.1.105).',
  },
  codex: {
    name: 'codex',
    executable: 'codex',
    minimumVersion: [0, 147, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'controller',
      command: 'concord wake watch --provider codex --session <session-id>',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      '支持通过 UserPromptSubmit 主动加入 Concord，并在空闲时由 concord wake 通过 codex exec resume 自动唤醒。',
    unsupportedDetail: '当前 Codex 版本不满足 Concord 唤醒契约。',
  },
  cursor: {
    name: 'cursor',
    executable: 'cursor',
    minimumVersion: [3, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider cursor --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Cursor background Shell monitor wakes the agent with each message; lifecycle hooks register identity and provide stop-hook fallback.',
    unsupportedDetail:
      'Cursor does not meet the verified background Shell monitor baseline (3.0.0).',
  },
  gemini: {
    name: 'gemini',
    executable: 'gemini',
    minimumVersion: [0, 55, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'shell-inject',
      command: 'concord inbox watch --agent <agent-id> --provider gemini --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Gemini background shell monitor injects its completion into the agent; lifecycle hooks provide busy-turn fallback. Start with `concord adapters gemini` so the monitor runs before the first prompt.',
    unsupportedDetail:
      'Gemini CLI does not meet the verified background shell injection baseline (0.55.0).',
  },
  grok: {
    name: 'grok',
    executable: 'grok',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider grok',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail: 'Hooks cover busy turns; a Grok persistent monitor wakes idle sessions.',
    unsupportedDetail: 'Grok Build does not meet the verified hook/monitor baseline (1.0.0).',
  },
  goose: {
    name: 'goose',
    executable: 'goose',
    minimumVersion: [1, 52, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Concord MCP server is registered with Goose; durable inbox delivery is available.',
    unsupportedDetail: 'Goose does not meet the verified MCP baseline (1.52.0).',
  },
  openclaw: {
    name: 'openclaw',
    executable: 'openclaw',
    minimumVersion: [0, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: {
      transport: 'pull',
      reach: ['busy', 'idle'],
      operations: ['pull', 'inject'],
    },
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: false,
      verified: true,
    },
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Concord MCP is registered. Run concord adapters openclaw --agent <id> for live delivery through the Gateway.',
    unsupportedDetail: 'OpenClaw was not detected: no `openclaw` on PATH and no state directory.',
  },
  hermes: {
    name: 'hermes',
    executable: 'hermes',
    minimumVersion: [0, 22, 5],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'A Hermes pre_llm_call hook registers each session and tells it its agent and workspace ids; messages are delivered at the start of its next turn. Approve the hook when Hermes asks, or start Hermes once with `hermes --accept-hooks`.',
    unsupportedDetail: 'Hermes Agent must be v0.22.5 or newer.',
  },
  antigravity: {
    name: 'antigravity',
    executable: 'agy',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idlePull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      command: 'concord inbox watch --agent <agent-id> --provider antigravity --once',
      background: true,
      verified: true,
      backgroundShell: { supported: true, completionStartsTurn: true },
    },
    installedCapabilities: ['pull', 'steer', 'idle', 'busy', 'monitor-command'],
    installedDetail:
      'A one-shot Antigravity background command wakes the idle agent with each message; lifecycle hooks register identity and drain messages into busy turns.',
    unsupportedDetail: 'Antigravity executable not found or environment not detected.',
  },
  'copilot-cli': {
    name: 'copilot-cli',
    executable: 'copilot',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Sessions started with `concord adapters copilot` are steered and woken through the embedded server; plain `copilot` sessions get hook delivery after tool calls and at turn end.',
    unsupportedDetail: 'Copilot CLI does not meet the verified hooks baseline (1.0.0).',
  },
  devin: {
    name: 'devin',
    executable: 'devin',
    minimumVersion: [3000, 3, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    installedCapabilities: ['pull', 'steer', 'busy'],
    installedDetail: 'Devin CLI hooks register sessions and inject inbox messages on user prompts.',
    unsupportedDetail: 'Devin CLI must be v3000.3 or newer for dedicated MCP config files.',
  },
  opencode: {
    name: 'opencode',
    executable: 'opencode',
    minimumVersion: [2, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'managed-controller',
      lifecycle: 'managed',
      completion: 'controller',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Sessions started with `concord adapters opencode` are steered and woken through the OpenCode server API; sessions opened any other way are identified from OpenCode request metadata and pull messages from the inbox.',
    unsupportedDetail: 'OpenCode must be v2.0.0 or newer for the mcp.servers config shape.',
  },
  qwen: {
    name: 'qwen',
    executable: 'qwen',
    minimumVersion: [0, 26, 4],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    installedCapabilities: ['pull', 'busy'],
    installedDetail:
      'Qwen Code is registered with Concord. Idle wake-up is not verified, so messages reach it only when a turn runs.',
    unsupportedDetail: 'Qwen Code must be v0.26.4 or newer.',
  },
  kiro: {
    name: 'kiro',
    executable: 'kiro-cli',
    minimumVersion: [3, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: busyPull,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'one-shot',
      completion: 'native',
      background: false,
      verified: false,
    },
    installedCapabilities: ['pull', 'steer', 'busy'],
    installedDetail:
      'Kiro is registered with Concord; lifecycle hooks add messages on prompt submit, and anything sent after that waits in the durable inbox until the next prompt.',
    unsupportedDetail: 'Kiro lifecycle hooks need Kiro CLI V3 or Kiro IDE 1.0 or newer.',
  },
  deepseek: {
    name: 'deepseek',
    executable: 'dsh',
    minimumVersion: [0, 2, 2],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'controller',
      command: 'concord wake watch --provider deepseek --session <session-id>',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'DeepSeek Harness 支持按会话主动加入 Concord，并通过 concord wake 调用 dsh-assign 实现空闲队列唤醒。',
    unsupportedDetail: 'DeepSeek Harness MCP 配置已在 0.2.2-rc.1 及以上版本验证。',
  },
  codebuddy: {
    name: 'codebuddy',
    executable: 'codebuddy',
    minimumVersion: [1, 0, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'controller',
      command: 'concord wake watch --provider codebuddy --session <session-id>',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'CodeBuddy CLI 支持主动加入 Concord，并由 concord wake 通过 codebuddy -r <sid> -p ... --port 0 实现空闲唤醒。',
    unsupportedDetail: '未检测到可用的 codebuddy CLI。',
  },
  qoder: {
    name: 'qoder',
    executable: 'qodercli',
    minimumVersion: [0, 1, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'controller',
      command: 'concord wake watch --provider qoder --session <session-id>',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'Qoder CLI 支持主动加入 Concord，并由 concord wake 通过 qodercli --resume <sid> -p ... 实现空闲唤醒。',
    unsupportedDetail: '未检测到可用的 qodercli。',
  },
  zcode: {
    name: 'zcode',
    executable: 'zcode',
    minimumVersion: [0, 18, 0],
    defaultCapability: busyPull,
    monitorCapability: idleInject,
    monitor: {
      kind: 'harness-monitor',
      lifecycle: 'persistent',
      completion: 'controller',
      command: 'concord wake watch --provider zcode --session <session-id>',
      background: true,
      verified: true,
    },
    installedCapabilities: ['pull', 'inject', 'steer', 'idle', 'busy'],
    installedDetail:
      'ZCode CLI 支持主动加入 Concord，并由 concord wake 通过 zcode --resume <sid> -p ... 实现空闲唤醒。',
    unsupportedDetail: '未检测到可用的 zcode CLI。',
  },
};

const fallbackCapability: EndpointCapability = {
  transport: 'pull',
  reach: ['busy'],
  operations: ['pull'],
};

export function harnessConfigFor(provider: string): HarnessConfig | undefined {
  return Object.values(HARNESS_CONFIGS).find((config) => config.name === provider);
}

export function defaultCapabilityFor(provider: string): EndpointCapability {
  return harnessConfigFor(provider)?.defaultCapability ?? fallbackCapability;
}

export function configuredMonitorCapabilityFor(provider: string): EndpointCapability {
  return (
    harnessConfigFor(provider)?.monitorCapability ?? {
      ...fallbackCapability,
      reach: ['busy', 'idle'],
    }
  );
}

export function renderHarnessMonitorInstructions(): string {
  const cursor = HARNESS_CONFIGS.cursor.monitor.command ?? '';
  const gemini = HARNESS_CONFIGS.gemini.monitor.command ?? '';
  const grok = HARNESS_CONFIGS.grok.monitor.command ?? '';
  const antigravity = HARNESS_CONFIGS.antigravity.monitor.command ?? '';
  return `请将 <agent-id> 替换为会话钩子打印的当前会话 id（后台监听进程不一定继承会话环境变量）。

- **Codex / CodeBuddy / Qoder / ZCode / DeepSeek Harness**：在提示词中提及 concord 即自动加入并启动后台 \`concord wake watch\` 空闲唤醒监听；说“退出 concord”即自动停止监听。
- **Grok Build**：保持一个持久后台监听进程运行 \`${grok}\`，已有运行中监听时勿重复启动。
- **Cursor**：启动一个 Cursor 后台 Shell 任务运行 \`${cursor}\`，回合结束时保持运行；收到唤醒消息回复后立即重启下一轮监听。
- **Gemini CLI**：通过 \`run_shell_command\`（\`is_background: true\`）运行 \`${gemini}\`，收到同伴消息回复后立即重启下一轮监听。
- **Antigravity**：启动一个后台命令运行 \`${antigravity}\` 并直接结束本轮，待唤醒回复后再启动下一轮监听。`;
}
