import type { AgentRecord, Repositories } from '../db/index.js';
import { claimAliasForAgent } from '../domain/alias.js';
import type { AgentIdentity } from '../domain/identity.js';
import type { RegisterAgentInput } from '../domain/operations.js';
import { buildRoster, type PresenceEntry } from '../domain/presence.js';

export interface RegisterAgentResult {
  agent: AgentRecord;
  /** True when this call created the agent rather than refreshing it. */
  firstRegistration: boolean;
  /** Every registered agent with derived liveness, most-live first. Includes self. */
  roster: PresenceEntry[];
}

/**
 * Register (or refresh) an agent's presence so concurrent agents are
 * distinguishable and can see who else is active. Returns the resolved identity
 * plus the current roster, so the caller learns who else is here immediately —
 * without a task claim (recon and research agents are visible too).
 *
 * Re-registration is a patch: omitted fields keep their stored value and an
 * explicit `null` clears one.
 *
 * `agent_id` is resolved by the caller from the session (`domain/identity.ts`)
 * and is required. Generating one here is what created agents that no delivery
 * endpoint could ever match: the relay registers endpoints under the
 * session-derived id, so a minted id was addressable but permanently
 * undeliverable.
 */
export function handleRegisterAgent(
  repos: Repositories,
  input: RegisterAgentInput,
  now: number = Date.now(),
): RegisterAgentResult {
  const agentId = input.agent_id;
  const firstRegistration = repos.agents.get(agentId) === undefined;
  const alias =
    input.alias === undefined ? undefined : claimAliasForAgent(repos, agentId, input.alias, now);

  const agent = repos.agents.upsert({
    agentId,
    kind: input.kind,
    alias,
    owner: input.owner,
    model: input.model,
    pid: input.pid,
    cwd: input.cwd,
    worktree: input.worktree,
    branch: input.branch,
    summary: input.summary,
    status: input.status,
    parentAgentId: input.parent_agent_id,
    channelId: input.channel_id,
    isEphemeral: input.is_ephemeral ?? false,
    archivedAt: null,
    leftAt: null,
  });

  return { agent, firstRegistration, roster: buildRoster(repos.agents.list(), now) };
}

export interface EnsureAgentOptions {
  isEphemeral?: boolean | undefined;
  parentAgentId?: string | null | undefined;
  channelId?: string | undefined;
}

/**
 * Give a resolved session a presence row, and mark it alive.
 *
 * Called by every channel that knows only who it is and nothing about the work
 * — the MCP server at startup, the relay, the SessionStart hooks. For a known
 * session it is only a heartbeat, plus a cwd if none is stored.
 *
 * Passive registrations without an explicit alias default to `isEphemeral: true`
 * until the agent explicitly joins via `set_alias`, `start_work`, `join_channel`,
 * or sends a message — preventing unnamed subagents from cluttering the roster.
 */
export function ensureAgentRegistered(
  repos: Repositories,
  identity: Pick<AgentIdentity, 'agentId' | 'kind'>,
  cwd: string | null = null,
  options: EnsureAgentOptions = {},
): AgentRecord {
  const existing = repos.agents.get(identity.agentId);
  if (existing === undefined) {
    const envParent = process.env['CONCORD_PARENT_AGENT_ID']?.trim();
    const parentAgentId =
      options.parentAgentId !== undefined
        ? options.parentAgentId
        : envParent !== undefined && envParent.length > 0
          ? envParent
          : null;
    const envChannel = process.env['CONCORD_CHANNEL_ID']?.trim();
    const channelId =
      options.channelId ??
      (envChannel !== undefined && envChannel.length > 0 ? envChannel : 'general');
    return repos.agents.upsert({
      agentId: identity.agentId,
      kind: identity.kind,
      cwd,
      parentAgentId,
      channelId,
      isEphemeral: options.isEphemeral ?? true,
    });
  }
  return repos.agents.upsert({
    agentId: existing.agentId,
    kind: existing.kind,
    cwd: existing.cwd === null ? (cwd ?? undefined) : undefined,
  });
}
