import type { AgentRecord, Repositories } from '../db/index.js';
import { isPresent } from './presence.js';

const MAX_ALIAS_LENGTH = 64;
const CONTROL_CHAR_PATTERN = /[\r\n\t\0]/;

/** Normalize a user/agent-provided alias. Empty or null clears the alias. */
export function normalizeAlias(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_ALIAS_LENGTH) {
    throw new Error(`Alias must be at most ${String(MAX_ALIAS_LENGTH)} characters.`);
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error('Alias must be a single line without control characters.');
  }
  return trimmed;
}

/** True when an agent is currently live/idle or has a connected non-expired endpoint. */
export function isAliasActive(agent: AgentRecord, now: number, repos: Repositories): boolean {
  if (isPresent(agent, now)) {
    return true;
  }
  const endpoint = repos.agentEndpoints.getByAgent(agent.agentId);
  if (endpoint?.status !== 'connected') {
    return false;
  }
  if (endpoint.expiresAt !== null && Date.parse(endpoint.expiresAt) <= now) {
    return false;
  }
  return true;
}

/**
 * Validate alias uniqueness against active agents and take over the alias from
 * any offline/archived agents that previously held it.
 */
export function claimAliasForAgent(
  repos: Repositories,
  agentId: string,
  rawAlias: string | null | undefined,
  now: number = Date.now(),
): string | null {
  const alias = normalizeAlias(rawAlias);
  if (alias === null) {
    return null;
  }

  const holders = repos.agents.findByAlias(alias).filter((holder) => holder.agentId !== agentId);
  for (const holder of holders) {
    if (isAliasActive(holder, now, repos)) {
      throw new Error(
        `Alias "${alias}" is already in use by active agent ${holder.agentId}. Choose a different alias.`,
      );
    }
  }
  for (const holder of holders) {
    repos.agents.clearAlias(holder.agentId);
  }
  return alias;
}

/**
 * Resolve a target string to a canonical `agent_id`.
 * Exact `agent_id` always wins; otherwise fall back to a unique matching alias
 * (preferring active agents). Returns the original string if nothing matches so
 * downstream handlers produce their standard error.
 */
export function resolveTargetAgentId(
  repos: Repositories,
  target: string,
  now: number = Date.now(),
): string {
  if (repos.agents.get(target) !== undefined) {
    return target;
  }
  const matches = repos.agents.findByAlias(target);
  if (matches.length === 0) {
    return target;
  }
  const activeMatches = matches.filter((agent) => isAliasActive(agent, now, repos));
  const [onlyActive] = activeMatches;
  if (activeMatches.length === 1 && onlyActive !== undefined) {
    return onlyActive.agentId;
  }
  if (activeMatches.length > 1) {
    const ids = activeMatches.map((agent) => agent.agentId).join(', ');
    throw new Error(`Alias "${target}" matches multiple active agents: ${ids}. Pass an agent_id instead.`);
  }
  const [onlyMatch] = matches;
  if (matches.length === 1 && onlyMatch !== undefined) {
    return onlyMatch.agentId;
  }
  const ids = matches.map((agent) => agent.agentId).join(', ');
  throw new Error(`Alias "${target}" matches multiple agents: ${ids}. Pass an agent_id instead.`);
}

/** Format an agent identity for human/agent-readable display without hiding its canonical id. */
export function formatAgentLabel(agentId: string, alias: string | null | undefined): string {
  if (alias === null || alias === undefined || alias.trim().length === 0) {
    return agentId;
  }
  return `${alias} (${agentId})`;
}
