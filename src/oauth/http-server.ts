import { randomBytes } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { workspaceIdForRoot } from '../config/paths.js';
import type { Repositories, TaskStatus } from '../db/index.js';
import { taskStatusValues } from '../db/rows.js';
import { SocketAgentMessageDispatcher } from '../relay/socket-dispatcher.js';
import type { AgentMessageDispatcher } from '../tools/agent-messages.js';
import {
  handleSteerAgent,
  SteerAuthorizationError,
  type SteerWatcherEnsurer,
} from '../tools/steer-agent.js';
import { buildSingleTaskProgress, buildTaskProgressSnapshot } from '../tools/task-progress.js';
import {
  allowedAgentsField,
  clientIpKey,
  CONSENT_SECURITY_HEADERS,
  constantTimeTokenMatch,
  extractBearerToken,
  nonEmpty,
  parseBasicClientAuth,
  parseFormOrJsonBody,
  parseOptionalInt,
  readRawBody,
  resolveCorsOrigin,
  resourceMatchesIssuer,
  safeDecodeParam,
  scopeArrayField,
  SlidingWindowRateLimiter,
  stringField,
  writeJson,
} from './http-utils.js';
import { createScopedCloudMcpServer, renderConsentPage } from './mcp-surface.js';
import {
  OAUTH_SCOPES,
  OAuthError,
  OAuthStore,
  parseScopes,
  type OAuthScope,
  type OAuthTokenPrincipal,
  validateRedirectUri,
} from './store.js';

export { createScopedCloudMcpServer } from './mcp-surface.js';

const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_ADMIN_AUTH_FAILURES_PER_WINDOW = 5;
const MAX_REGISTRATIONS_PER_WINDOW = 30;
const taskStatusSchema = z.enum(taskStatusValues);

/**
 * `@modelcontextprotocol/sdk`'s `StreamableHTTPServerTransport` rejects `POST /mcp`
 * with `406 Not Acceptable` unless `Accept` literally contains BOTH `application/json`
 * and `text/event-stream` — even when `enableJsonResponse: true`. Standard cloud HTTP
 * MCP clients often send only `Accept: application/json`, `Accept: *\/\*`, or omit `Accept`.
 * Normalize those JSON-accepting headers while preserving 406 for explicit non-JSON `Accept`.
 */
function normalizeMcpPostAcceptHeader(req: IncomingMessage): void {
  const raw = req.headers.accept;
  const headerText = Array.isArray(raw) ? raw.join(', ') : (raw ?? '').trim();
  let normalized: string | undefined;
  if (headerText === '') {
    normalized = 'application/json, text/event-stream';
  } else {
    const parts = headerText
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const jsonRejected = parts.some((part) => {
      const media = part.split(';')[0]?.trim().toLowerCase() ?? '';
      return media === 'application/json' && /;\s*q\s*=\s*0(?:\.0+)?(?:\s*;|$)/iu.test(part);
    });
    if (jsonRejected) return;
    const acceptsJson = parts.some((part) => {
      if (/;\s*q\s*=\s*0(?:\.0+)?(?:\s*;|$)/iu.test(part)) return false;
      const media = part.split(';')[0]?.trim().toLowerCase() ?? '';
      return media === 'application/json' || media === 'application/*' || media === '*/*';
    });
    if (!acceptsJson) return;
    const lower = headerText.toLowerCase();
    const missing: string[] = [];
    if (!lower.includes('application/json')) missing.push('application/json');
    if (!lower.includes('text/event-stream')) missing.push('text/event-stream');
    if (missing.length === 0) return;
    normalized = `${headerText}, ${missing.join(', ')}`;
  }

  req.headers.accept = normalized;
  const nextRawHeaders: string[] = [];
  let replaced = false;
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i] ?? '';
    const value = req.rawHeaders[i + 1] ?? '';
    if (key.toLowerCase() === 'accept') {
      if (!replaced) {
        nextRawHeaders.push(key, normalized);
        replaced = true;
      }
    } else {
      nextRawHeaders.push(key, value);
    }
  }
  if (!replaced) {
    nextRawHeaders.push('Accept', normalized);
  }
  req.rawHeaders = nextRawHeaders;
}

export interface CloudGatewayOptions {
  readonly repoRoot: string;
  readonly concordPath: string;
  readonly repos: Repositories;
  readonly store?: OAuthStore | undefined;
  readonly issuer?: string | undefined;
  readonly adminToken?: string | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly dispatcher?: AgentMessageDispatcher | undefined;
  readonly ensureWatcher?: SteerWatcherEnsurer | undefined;
  readonly onWrite?: (() => void) | undefined;
}

export interface RunningCloudGateway {
  readonly server: HttpServer;
  readonly store: OAuthStore;
  readonly adminToken: string;
  readonly issuer: string;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

/**
 * Create the Node HTTP request handler implementing Concord's OAuth 2.1
 * authorization server + scoped Streamable HTTP MCP (`/mcp`) + REST (`/api/v1/*`).
 */
export function createCloudGatewayHandler(
  options: CloudGatewayOptions,
  resolveIssuer: () => string,
  store: OAuthStore,
  adminToken: string,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const dispatcher = options.dispatcher ?? new SocketAgentMessageDispatcher();
  const workspaceId = workspaceIdForRoot(options.repoRoot);
  const adminAuthLimiter = new SlidingWindowRateLimiter(
    MAX_ADMIN_AUTH_FAILURES_PER_WINDOW,
    RATE_LIMIT_WINDOW_MS,
  );
  const registerLimiter = new SlidingWindowRateLimiter(
    MAX_REGISTRATIONS_PER_WINDOW,
    RATE_LIMIT_WINDOW_MS,
  );

  const requireAuth = (
    req: IncomingMessage,
    res: ServerResponse,
    corsOrigin: string | null,
    requiredScope?: OAuthScope,
  ): OAuthTokenPrincipal | undefined => {
    const issuer = resolveIssuer();
    const resourceMetadata = `${issuer}/.well-known/oauth-protected-resource`;
    const rawToken = extractBearerToken(req);
    if (rawToken === undefined) {
      const scopeHint = requiredScope ?? 'progress:read';
      writeJson(
        res,
        401,
        { error: 'invalid_token', error_description: 'Missing Bearer access token.' },
        {
          'www-authenticate': `Bearer resource_metadata="${resourceMetadata}", scope="${scopeHint}"`,
        },
        corsOrigin,
      );
      return undefined;
    }
    const principal = store.verifyAccessToken(rawToken);
    if (principal === undefined) {
      writeJson(
        res,
        401,
        {
          error: 'invalid_token',
          error_description: 'Access token is invalid, expired, or revoked.',
        },
        {
          'www-authenticate': `Bearer error="invalid_token", resource_metadata="${resourceMetadata}"`,
        },
        corsOrigin,
      );
      return undefined;
    }
    if (principal.resource !== null && !resourceMatchesIssuer(principal.resource, issuer)) {
      writeJson(
        res,
        401,
        {
          error: 'invalid_token',
          error_description: 'Access token audience/resource does not match this server.',
        },
        {
          'www-authenticate': `Bearer error="invalid_token", resource_metadata="${resourceMetadata}"`,
        },
        corsOrigin,
      );
      return undefined;
    }
    if (requiredScope !== undefined && !principal.scopes.includes(requiredScope)) {
      writeJson(
        res,
        403,
        {
          error: 'insufficient_scope',
          error_description: `This endpoint requires OAuth scope "${requiredScope}".`,
          required_scope: requiredScope,
          granted_scopes: principal.scopes,
        },
        {
          'www-authenticate': `Bearer error="insufficient_scope", scope="${requiredScope}", resource_metadata="${resourceMetadata}"`,
        },
        corsOrigin,
      );
      return undefined;
    }
    return principal;
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const issuer = resolveIssuer();
    const url = new URL(req.url ?? '/', issuer);
    const pathname = url.pathname;
    const allowCors = pathname !== '/oauth/authorize';
    const corsOrigin = resolveCorsOrigin(req, options.allowedOrigins, allowCors);

    if (method === 'OPTIONS') {
      const headers: Record<string, string> =
        corsOrigin === null
          ? {}
          : {
              'access-control-allow-origin': corsOrigin,
              'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id',
              'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
              ...(corsOrigin === '*' ? {} : { vary: 'Origin' }),
            };
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const sendJson = (
      status: number,
      body: unknown,
      extraHeaders: Record<string, string> = {},
    ): void => {
      writeJson(res, status, body, extraHeaders, corsOrigin);
    };

    try {
      if (
        method === 'GET' &&
        (pathname === '/.well-known/oauth-protected-resource' ||
          pathname === '/.well-known/oauth-protected-resource/mcp')
      ) {
        sendJson(200, {
          resource: `${issuer}/mcp`,
          authorization_servers: [issuer],
          scopes_supported: [...OAUTH_SCOPES],
          bearer_methods_supported: ['header'],
          resource_name: 'Concord MCP Cloud Gateway',
        });
        return;
      }

      if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
        sendJson(200, {
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          registration_endpoint: `${issuer}/oauth/register`,
          revocation_endpoint: `${issuer}/oauth/revoke`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          scopes_supported: [...OAUTH_SCOPES],
          token_endpoint_auth_methods_supported: [
            'none',
            'client_secret_post',
            'client_secret_basic',
          ],
        });
        return;
      }

      if (method === 'POST' && pathname === '/oauth/register') {
        const ip = clientIpKey(req);
        if (registerLimiter.isLimited(ip)) {
          sendJson(
            429,
            {
              error: 'invalid_request',
              error_description: 'Too many client registration requests; try again later.',
            },
            { 'retry-after': '60' },
          );
          return;
        }
        registerLimiter.record(ip);
        const body = await parseFormOrJsonBody(req);
        const redirectUris = Array.isArray(body['redirect_uris'])
          ? body['redirect_uris'].filter((item): item is string => typeof item === 'string')
          : [];
        const rawAuthMethod = stringField(body, 'token_endpoint_auth_method');
        const authMethod =
          rawAuthMethod === 'client_secret_post' || rawAuthMethod === 'client_secret_basic'
            ? rawAuthMethod
            : 'none';
        const registered = store.registerClient({
          clientName: stringField(body, 'client_name'),
          redirectUris,
          scope: stringField(body, 'scope'),
          tokenEndpointAuthMethod: authMethod,
        });
        sendJson(201, {
          client_id: registered.client.clientId,
          ...(registered.clientSecret === undefined
            ? {}
            : { client_secret: registered.clientSecret }),
          client_name: registered.client.clientName,
          redirect_uris: registered.client.redirectUris,
          grant_types: registered.client.grantTypes,
          response_types: ['code'],
          scope: registered.client.scopes.join(' '),
          token_endpoint_auth_method: registered.client.tokenEndpointAuthMethod,
        });
        return;
      }

      if (pathname === '/oauth/authorize' && method === 'GET') {
        const clientId = url.searchParams.get('client_id')?.trim() ?? '';
        const redirectUri = url.searchParams.get('redirect_uri')?.trim() ?? '';
        const responseType = url.searchParams.get('response_type')?.trim() ?? '';
        const codeChallenge = url.searchParams.get('code_challenge')?.trim() ?? '';
        const codeChallengeMethod = url.searchParams.get('code_challenge_method')?.trim() ?? '';
        const state = url.searchParams.get('state') ?? '';
        const resource = url.searchParams.get('resource') ?? `${issuer}/mcp`;
        const requestedScopes = parseScopes(url.searchParams.get('scope') ?? 'progress:read');

        if (responseType !== 'code') {
          throw new OAuthError('invalid_request', 'response_type must be "code".');
        }
        const client = store.getClient(clientId);
        if (client === undefined) {
          throw new OAuthError('invalid_client', 'Unknown client_id.');
        }
        const normalizedRedirect = validateRedirectUri(redirectUri);
        if (!client.redirectUris.includes(normalizedRedirect)) {
          throw new OAuthError('invalid_request', 'redirect_uri does not match registered client.');
        }
        if (codeChallengeMethod !== 'S256' || codeChallenge.length < 43) {
          throw new OAuthError(
            'invalid_request',
            'OAuth 2.1 requires PKCE with code_challenge_method=S256.',
          );
        }
        for (const s of requestedScopes) {
          if (!client.scopes.includes(s)) {
            throw new OAuthError('invalid_scope', `Client is not registered for scope "${s}".`);
          }
        }

        const agents = options.repos.agents
          .list()
          .filter((a) => a.archivedAt === null)
          .map((a) => ({ agentId: a.agentId, alias: a.alias, kind: a.kind, status: a.status }));

        const html = renderConsentPage({
          clientName: client.clientName,
          clientId: client.clientId,
          redirectUri: normalizedRedirect,
          state,
          codeChallenge,
          codeChallengeMethod,
          resource,
          requestedScopes,
          clientScopes: client.scopes,
          agents,
        });
        res.writeHead(200, CONSENT_SECURITY_HEADERS);
        res.end(html);
        return;
      }

      if (pathname === '/oauth/authorize' && method === 'POST') {
        const ip = clientIpKey(req);
        if (adminAuthLimiter.isLimited(ip)) {
          sendJson(
            429,
            {
              error: 'access_denied',
              error_description: 'Too many failed operator authorization attempts; try again later.',
            },
            { 'retry-after': '60' },
          );
          return;
        }
        const body = await parseFormOrJsonBody(req);
        const clientId = stringField(body, 'client_id')?.trim() ?? '';
        const redirectUri = stringField(body, 'redirect_uri')?.trim() ?? '';
        const state = stringField(body, 'state') ?? '';
        const codeChallenge = stringField(body, 'code_challenge')?.trim() ?? '';
        const codeChallengeMethod = stringField(body, 'code_challenge_method')?.trim() ?? '';
        const resource = nonEmpty(stringField(body, 'resource'));
        const decision = stringField(body, 'decision')?.trim() ?? 'approve';
        const submittedAdmin = stringField(body, 'admin_token')?.trim() ?? '';
        const scopeValues = scopeArrayField(body, 'scope');
        const requestedScopes = parseScopes(
          scopeValues.length > 0 ? scopeValues : ['progress:read'],
        );
        const allowedAgents = allowedAgentsField(body, 'allowed_agents');

        const client = store.getClient(clientId);
        if (client === undefined) {
          throw new OAuthError('invalid_client', 'Unknown client_id.');
        }
        const normalizedRedirect = validateRedirectUri(redirectUri);
        if (!client.redirectUris.includes(normalizedRedirect)) {
          throw new OAuthError('invalid_request', 'redirect_uri does not match registered client.');
        }

        if (decision === 'deny') {
          const target = new URL(normalizedRedirect);
          target.searchParams.set('error', 'access_denied');
          if (state) target.searchParams.set('state', state);
          res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
          res.end();
          return;
        }

        if (!submittedAdmin || !constantTimeTokenMatch(submittedAdmin, adminToken)) {
          adminAuthLimiter.record(ip);
          const agents = options.repos.agents
            .list()
            .filter((a) => a.archivedAt === null)
            .map((a) => ({ agentId: a.agentId, alias: a.alias, kind: a.kind, status: a.status }));
          const acceptsJson = (req.headers.accept ?? '').includes('application/json');
          if (acceptsJson) {
            sendJson(403, {
              error: 'access_denied',
              error_description: 'Invalid operator admin token.',
            });
            return;
          }
          const html = renderConsentPage({
            clientName: client.clientName,
            clientId: client.clientId,
            redirectUri: normalizedRedirect,
            state,
            codeChallenge,
            codeChallengeMethod,
            resource: resource ?? `${issuer}/mcp`,
            requestedScopes,
            clientScopes: client.scopes,
            agents,
            errorMessage: 'Admin Token 无效，无法批准授权。',
          });
          res.writeHead(403, CONSENT_SECURITY_HEADERS);
          res.end(html);
          return;
        }
        adminAuthLimiter.clear(ip);

        const code = store.createAuthorizationCode({
          clientId: client.clientId,
          redirectUri: normalizedRedirect,
          codeChallenge,
          codeChallengeMethod,
          scopes: requestedScopes,
          allowedAgents: allowedAgents.length > 0 ? allowedAgents : null,
          resource,
        });
        const target = new URL(normalizedRedirect);
        target.searchParams.set('code', code);
        if (state) target.searchParams.set('state', state);
        res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
        res.end();
        return;
      }

      if (pathname === '/oauth/token' && method === 'POST') {
        const body = await parseFormOrJsonBody(req);
        const basic = parseBasicClientAuth(req);
        const clientId = (basic.clientId ?? stringField(body, 'client_id') ?? '').trim();
        const clientSecret = basic.clientSecret ?? stringField(body, 'client_secret');
        const grantType = stringField(body, 'grant_type')?.trim() ?? '';

        if (!clientId) {
          throw new OAuthError('invalid_client', 'client_id is required.', 401);
        }

        if (grantType === 'authorization_code') {
          const code = stringField(body, 'code')?.trim() ?? '';
          const redirectUri = stringField(body, 'redirect_uri')?.trim() ?? '';
          const codeVerifier = stringField(body, 'code_verifier')?.trim() ?? '';
          const resource = nonEmpty(stringField(body, 'resource'));
          if (!code || !redirectUri || !codeVerifier) {
            throw new OAuthError(
              'invalid_request',
              'code, redirect_uri, and code_verifier are required.',
            );
          }
          const issued = store.exchangeAuthorizationCode({
            code,
            clientId,
            clientSecret,
            redirectUri,
            codeVerifier,
            resource,
          });
          sendJson(200, {
            access_token: issued.accessToken,
            token_type: issued.tokenType,
            expires_in: issued.expiresIn,
            scope: issued.scope,
            refresh_token: issued.refreshToken,
            ...(issued.allowedAgents === null ? {} : { allowed_agents: issued.allowedAgents }),
          });
          return;
        }

        if (grantType === 'refresh_token') {
          const refreshToken = stringField(body, 'refresh_token')?.trim() ?? '';
          if (!refreshToken) {
            throw new OAuthError('invalid_request', 'refresh_token is required.');
          }
          const issued = store.refreshAccessToken({
            refreshToken,
            clientId,
            clientSecret,
            scope: stringField(body, 'scope'),
          });
          sendJson(200, {
            access_token: issued.accessToken,
            token_type: issued.tokenType,
            expires_in: issued.expiresIn,
            scope: issued.scope,
            refresh_token: issued.refreshToken,
            ...(issued.allowedAgents === null ? {} : { allowed_agents: issued.allowedAgents }),
          });
          return;
        }

        throw new OAuthError(
          'unsupported_grant_type',
          `Unsupported grant_type "${grantType}". Supported: authorization_code, refresh_token.`,
        );
      }

      if (pathname === '/oauth/revoke' && method === 'POST') {
        const body = await parseFormOrJsonBody(req);
        const basic = parseBasicClientAuth(req);
        const token = stringField(body, 'token')?.trim() ?? '';
        const clientId = nonEmpty(basic.clientId ?? stringField(body, 'client_id'));
        const clientSecret = basic.clientSecret ?? stringField(body, 'client_secret');
        if (token) {
          store.revokeByToken(token, { clientId, clientSecret });
        }
        sendJson(200, { revoked: true });
        return;
      }

      if (pathname === '/mcp') {
        const principal = requireAuth(req, res, corsOrigin);
        if (principal === undefined) return;
        if (corsOrigin !== null) {
          res.setHeader('access-control-allow-origin', corsOrigin);
          if (corsOrigin !== '*') res.setHeader('vary', 'Origin');
        }
        const mcpServer = createScopedCloudMcpServer(principal, {
          repoRoot: options.repoRoot,
          repos: options.repos,
          dispatcher,
          ensureWatcher: options.ensureWatcher,
          onWrite: options.onWrite,
        });
        const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
        await mcpServer.connect(transport);
        try {
          let parsedBody: unknown = undefined;
          if (method === 'POST') {
            normalizeMcpPostAcceptHeader(req);
            const raw = await readRawBody(req);
            if (raw.trim() !== '') {
              try {
                parsedBody = JSON.parse(raw);
              } catch {
                sendJson(400, {
                  jsonrpc: '2.0',
                  error: { code: -32700, message: 'Parse error: invalid JSON.' },
                  id: null,
                });
                return;
              }
            }
          }
          await transport.handleRequest(req, res, parsedBody);
        } finally {
          await transport.close();
          await mcpServer.close();
        }
        return;
      }

      if (pathname === '/api/v1/health' && method === 'GET') {
        sendJson(200, {
          ok: true,
          workspace_id: workspaceId,
          scopes_supported: [...OAUTH_SCOPES],
          mcp_endpoint: `${issuer}/mcp`,
        });
        return;
      }

      if (pathname === '/api/v1/progress' && method === 'GET') {
        const principal = requireAuth(req, res, corsOrigin, 'progress:read');
        if (principal === undefined) return;
        const rawStatuses = url.searchParams
          .getAll('status')
          .flatMap((s) => s.split(','))
          .map((s) => s.trim())
          .filter(Boolean);
        const statuses: TaskStatus[] = [];
        for (const s of rawStatuses) {
          const parsed = taskStatusSchema.safeParse(s);
          if (parsed.success) statuses.push(parsed.data);
        }
        const snapshot = buildTaskProgressSnapshot(
          options.repos,
          {
            channelId: url.searchParams.get('channel') ?? undefined,
            statuses: statuses.length > 0 ? statuses : undefined,
            includeCompleted: url.searchParams.get('include_completed') === 'true',
            includeMessages: url.searchParams.get('include_messages') !== 'false',
            since: url.searchParams.get('since') ?? undefined,
            updatesPerTask: parseOptionalInt(url.searchParams.get('updates_per_task')),
            limit: parseOptionalInt(url.searchParams.get('limit')),
          },
          { workspaceId, repoRoot: options.repoRoot },
        );
        sendJson(200, snapshot);
        return;
      }

      const taskProgressMatch = /^\/api\/v1\/tasks\/([^/]+)\/progress$/u.exec(pathname);
      if (taskProgressMatch !== null && method === 'GET') {
        const principal = requireAuth(req, res, corsOrigin, 'progress:read');
        if (principal === undefined) return;
        const taskId = safeDecodeParam(taskProgressMatch[1]);
        try {
          const record = buildSingleTaskProgress(options.repos, taskId);
          sendJson(200, record);
        } catch (err) {
          sendJson(404, {
            error: 'not_found',
            error_description: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (pathname === '/api/v1/agents' && method === 'GET') {
        const principal = requireAuth(req, res, corsOrigin, 'progress:read');
        if (principal === undefined) return;
        const snapshot = buildTaskProgressSnapshot(
          options.repos,
          {
            channelId: url.searchParams.get('channel') ?? undefined,
            includeMessages: false,
            includeTasks: false,
          },
          { workspaceId, repoRoot: options.repoRoot },
        );
        sendJson(200, {
          generated_at: snapshot.generated_at,
          workspace_id: workspaceId,
          agents: snapshot.agents,
          allowed_steer_agents: principal.allowedAgents,
          can_steer: principal.scopes.includes('agent:steer'),
          can_write_workflow: principal.scopes.includes('workflow:write'),
        });
        return;
      }

      const messageMatch = /^\/api\/v1\/messages\/([^/]+)$/u.exec(pathname);
      if (messageMatch !== null && method === 'GET') {
        const principal = requireAuth(req, res, corsOrigin, 'progress:read');
        if (principal === undefined) return;
        const messageId = safeDecodeParam(messageMatch[1]);
        const msg = options.repos.agentMessages.get(messageId);
        if (msg === undefined) {
          sendJson(404, {
            error: 'not_found',
            error_description: `Message ${messageId} not found.`,
          });
          return;
        }
        const thread = options.repos.agentMessages.listThread(messageId);
        sendJson(200, {
          message: msg,
          thread,
          events: options.repos.agentMessages.listEvents(messageId),
        });
        return;
      }

      const steerMatch = /^\/api\/v1\/agents\/([^/]+)\/steer$/u.exec(pathname);
      if (steerMatch !== null && method === 'POST') {
        const principal = requireAuth(req, res, corsOrigin, 'agent:steer');
        if (principal === undefined) return;
        const targetAgent = safeDecodeParam(steerMatch[1]);
        const body = await parseFormOrJsonBody(req);
        const content = stringField(body, 'content') ?? '';
        const modeRaw = (stringField(body, 'mode') ?? stringField(body, 'delivery_mode'))?.trim();
        if (
          modeRaw !== undefined &&
          modeRaw !== '' &&
          modeRaw !== 'steer' &&
          modeRaw !== 'queue'
        ) {
          sendJson(400, {
            error: 'invalid_request',
            error_description: `Invalid mode "${modeRaw}". Supported values: "steer", "queue".`,
          });
          return;
        }
        const mode = modeRaw === 'queue' ? 'queue' : 'steer';
        const expectsReplyRaw = body['expects_reply'];
        const expectsReply =
          typeof expectsReplyRaw === 'boolean'
            ? expectsReplyRaw
            : expectsReplyRaw === 'false'
              ? false
              : true;

        try {
          const result = await handleSteerAgent(
            options.repos,
            {
              toAgentId: targetAgent,
              content,
              senderAgentId: principal.subject,
              senderAlias: principal.clientName,
              taskId: stringField(body, 'task_id'),
              channelId: stringField(body, 'channel_id'),
              expectsReply,
              mode,
              idempotencyKey: stringField(body, 'idempotency_key'),
              allowedAgents: principal.allowedAgents,
            },
            dispatcher,
            { repoRoot: options.repoRoot, ensureWatcher: options.ensureWatcher },
          );
          options.onWrite?.();
          sendJson(200, result);
        } catch (err) {
          if (err instanceof SteerAuthorizationError) {
            sendJson(403, { error: err.code, error_description: err.message });
            return;
          }
          sendJson(400, {
            error: 'invalid_request',
            error_description: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      sendJson(404, { error: 'not_found', error_description: `Unknown path: ${pathname}` });
    } catch (error) {
      if (error instanceof OAuthError) {
        sendJson(error.httpStatus, {
          error: error.errorCode,
          error_description: error.message,
        });
        return;
      }
      sendJson(500, {
        error: 'server_error',
        error_description: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/** Start the Concord OAuth 2.1 + Streamable HTTP MCP + REST gateway server. */
export async function startCloudGateway(
  options: CloudGatewayOptions & { host?: string | undefined; port?: number | undefined },
): Promise<RunningCloudGateway> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 8789;
  const ownsStore = options.store === undefined;
  const store = options.store ?? new OAuthStore(join(options.concordPath, 'oauth.db'));
  const adminToken =
    nonEmpty(options.adminToken) ??
    nonEmpty(process.env['CONCORD_OAUTH_ADMIN_TOKEN']) ??
    `cadm_${randomBytes(24).toString('base64url')}`;

  let boundPort = requestedPort;
  const resolveIssuer = (): string => {
    const configured = nonEmpty(options.issuer);
    if (configured !== undefined) {
      return configured.replace(/\/+$/u, '');
    }
    const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    return `http://${displayHost}:${String(boundPort)}`;
  };

  const handler = createCloudGatewayHandler(options, resolveIssuer, store, adminToken);
  const server = createHttpServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (addr !== null && typeof addr === 'object') {
    boundPort = addr.port;
  }

  return {
    server,
    store,
    adminToken,
    issuer: resolveIssuer(),
    port: boundPort,
    host,
    close: async () => {
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => {
          resolveClose();
        });
      });
      if (ownsStore) store.close();
    },
  };
}
