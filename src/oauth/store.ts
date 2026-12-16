import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import Database from 'better-sqlite3';
import { z } from 'zod';

/** OAuth scopes supported by Concord's cloud-agent gateway. */
export const OAUTH_SCOPES = ['progress:read', 'agent:steer', 'workflow:write'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

const oauthScopeSchema = z.enum(OAUTH_SCOPES);
const familyIdRowSchema = z.object({ family_id: z.string() });

export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const DEFAULT_AUTH_CODE_TTL_SECONDS = 300;

export class OAuthError extends Error {
  constructor(
    readonly errorCode:
      | 'invalid_request'
      | 'invalid_client'
      | 'invalid_grant'
      | 'unauthorized_client'
      | 'unsupported_grant_type'
      | 'invalid_scope'
      | 'access_denied',
    message: string,
    readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  grantTypes: string[];
  scopes: OAuthScope[];
  tokenEndpointAuthMethod: 'none' | 'client_secret_post' | 'client_secret_basic';
  hasSecret: boolean;
  createdAt: string;
}

export interface OAuthTokenPrincipal {
  tokenId: string;
  clientId: string;
  clientName: string;
  subject: string;
  scopes: OAuthScope[];
  allowedAgents: string[] | null;
  resource: string | null;
  expiresAt: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface IssuedTokenPair {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  scope: string;
  refreshToken: string;
  allowedAgents: string[] | null;
}

const clientRowSchema = z.object({
  client_id: z.string(),
  client_secret_hash: z.string().nullable(),
  client_name: z.string(),
  redirect_uris: z.string(),
  grant_types: z.string(),
  scopes: z.string(),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_post', 'client_secret_basic']),
  created_at: z.string(),
});

const authCodeRowSchema = z.object({
  code_hash: z.string(),
  client_id: z.string(),
  redirect_uri: z.string(),
  code_challenge: z.string(),
  code_challenge_method: z.string(),
  scopes: z.string(),
  allowed_agents: z.string().nullable(),
  subject: z.string(),
  resource: z.string().nullable(),
  issued_family_id: z.string().nullable().default(null),
  expires_at: z.string(),
  used_at: z.string().nullable(),
  created_at: z.string(),
});

const tokenRowSchema = z.object({
  token_id: z.string(),
  token_hash: z.string(),
  token_type: z.enum(['access', 'refresh']),
  family_id: z.string(),
  client_id: z.string(),
  subject: z.string(),
  scopes: z.string(),
  allowed_agents: z.string().nullable(),
  resource: z.string().nullable(),
  expires_at: z.string(),
  revoked_at: z.string().nullable(),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseJsonStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  return z.array(z.string()).parse(parsed);
}

/** Validate and normalize a space-delimited or array scope list. */
export function parseScopes(input: string | readonly string[] | undefined): OAuthScope[] {
  const parts =
    input === undefined
      ? []
      : typeof input === 'string'
        ? input.trim().split(/\s+/u).filter(Boolean)
        : input.map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return ['progress:read'];
  const result: OAuthScope[] = [];
  for (const part of parts) {
    const parsed = oauthScopeSchema.safeParse(part);
    if (!parsed.success) {
      throw new OAuthError(
        'invalid_scope',
        `Unsupported OAuth scope "${part}". Supported scopes: ${OAUTH_SCOPES.join(', ')}.`,
      );
    }
    if (!result.includes(parsed.data)) result.push(parsed.data);
  }
  return result;
}

/** Validate redirect URIs per OAuth 2.1: HTTPS, or loopback HTTP (127.0.0.1 / localhost / [::1]). */
export function validateRedirectUri(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OAuthError('invalid_request', `Invalid redirect_uri: "${raw}".`);
  }
  if (parsed.hash !== '') {
    throw new OAuthError('invalid_request', 'redirect_uri must not contain a fragment.');
  }
  if (parsed.protocol === 'https:') {
    return parsed.toString();
  }
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return parsed.toString();
    }
  }
  throw new OAuthError(
    'invalid_request',
    `redirect_uri "${raw}" must use https:// or a loopback http:// address.`,
  );
}

function normalizeAllowedAgents(agents: readonly string[] | null | undefined): string[] | null {
  if (agents === undefined || agents === null) return null;
  const cleaned = [...new Set(agents.map((a) => a.trim()).filter((a) => a !== '' && a !== '*'))];
  return cleaned.length === 0 ? null : cleaned;
}

function slugClientSubject(clientId: string, clientName: string): string {
  const base = clientName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24);
  const suffix = sha256Hex(clientId).slice(0, 8);
  return `cloud:${base || 'client'}-${suffix}`;
}

export class OAuthStore {
  readonly #db: Database.Database;

  constructor(filename: string) {
    if (filename !== ':memory:') {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    }
    this.#db = new Database(filename);
    this.#db.pragma('busy_timeout = 10000');
    this.#db.pragma('journal_mode = WAL');
    if (filename !== ':memory:') {
      this.#db.pragma('synchronous = NORMAL');
      this.#db.pragma('wal_autocheckpoint = 1000');
    }
    this.#db.pragma('foreign_keys = ON');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_secret_hash TEXT,
        client_name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        grant_types TEXT NOT NULL,
        scopes TEXT NOT NULL,
        token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        code_challenge_method TEXT NOT NULL,
        scopes TEXT NOT NULL,
        allowed_agents TEXT,
        subject TEXT NOT NULL,
        resource TEXT,
        issued_family_id TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_tokens (
        token_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
        subject TEXT NOT NULL,
        scopes TEXT NOT NULL,
        allowed_agents TEXT,
        resource TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
      CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
    `);
    const authCodeColsRaw: unknown = this.#db.prepare('PRAGMA table_info(oauth_auth_codes)').all();
    const authCodeCols = z.array(z.object({ name: z.string() })).parse(authCodeColsRaw);
    if (!authCodeCols.some((c) => c.name === 'issued_family_id')) {
      this.#db.exec('ALTER TABLE oauth_auth_codes ADD COLUMN issued_family_id TEXT');
    }
    if (filename !== ':memory:' && existsSync(filename)) {
      try {
        chmodSync(filename, 0o600);
      } catch {
        // best-effort permission hardening
      }
    }
  }

  close(): void {
    this.#db.close();
  }

  /** RFC 7591 Dynamic Client Registration (public PKCE client by default). */
  registerClient(input: {
    clientName?: string | undefined;
    redirectUris: readonly string[];
    scope?: string | readonly string[] | undefined;
    tokenEndpointAuthMethod?: 'none' | 'client_secret_post' | 'client_secret_basic' | undefined;
  }): { client: OAuthClientRecord; clientSecret?: string } {
    if (input.redirectUris.length === 0) {
      throw new OAuthError('invalid_request', 'At least one redirect_uri is required.');
    }
    const redirectUris = [...new Set(input.redirectUris.map(validateRedirectUri))];
    const scopes = parseScopes(input.scope ?? OAUTH_SCOPES);
    const clientId = `cc_${randomBytes(16).toString('base64url')}`;
    const clientName = (input.clientName ?? 'Cloud MCP Client').trim().slice(0, 80) || 'Cloud MCP Client';
    const authMethod = input.tokenEndpointAuthMethod ?? 'none';
    const grantTypes = ['authorization_code', 'refresh_token'];
    const rawSecret = authMethod === 'none' ? undefined : `cs_${randomBytes(24).toString('base64url')}`;
    const secretHash = rawSecret === undefined ? null : sha256Hex(rawSecret);
    const now = new Date().toISOString();

    this.#db
      .prepare(
        `INSERT INTO oauth_clients (
          client_id, client_secret_hash, client_name, redirect_uris,
          grant_types, scopes, token_endpoint_auth_method, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        clientId,
        secretHash,
        clientName,
        JSON.stringify(redirectUris),
        JSON.stringify(grantTypes),
        JSON.stringify(scopes),
        authMethod,
        now,
      );

    return {
      client: {
        clientId,
        clientName,
        redirectUris,
        grantTypes,
        scopes,
        tokenEndpointAuthMethod: authMethod,
        hasSecret: rawSecret !== undefined,
        createdAt: now,
      },
      ...(rawSecret === undefined ? {} : { clientSecret: rawSecret }),
    };
  }

  getClient(clientId: string): OAuthClientRecord | undefined {
    const raw: unknown = this.#db
      .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
      .get(clientId);
    if (raw === undefined) return undefined;
    const row = clientRowSchema.parse(raw);
    return {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUris: parseJsonStringArray(row.redirect_uris),
      grantTypes: parseJsonStringArray(row.grant_types),
      scopes: parseScopes(parseJsonStringArray(row.scopes)),
      tokenEndpointAuthMethod: row.token_endpoint_auth_method,
      hasSecret: row.client_secret_hash !== null,
      createdAt: row.created_at,
    };
  }

  private authenticateClient(clientId: string, clientSecret: string | undefined): OAuthClientRecord {
    const raw: unknown = this.#db
      .prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
      .get(clientId);
    if (raw === undefined) {
      throw new OAuthError('invalid_client', 'Unknown OAuth client_id.', 401);
    }
    const row = clientRowSchema.parse(raw);
    if (row.client_secret_hash !== null) {
      if (!clientSecret || !constantTimeEquals(sha256Hex(clientSecret), row.client_secret_hash)) {
        throw new OAuthError('invalid_client', 'Invalid client credentials.', 401);
      }
    }
    return {
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUris: parseJsonStringArray(row.redirect_uris),
      grantTypes: parseJsonStringArray(row.grant_types),
      scopes: parseScopes(parseJsonStringArray(row.scopes)),
      tokenEndpointAuthMethod: row.token_endpoint_auth_method,
      hasSecret: row.client_secret_hash !== null,
      createdAt: row.created_at,
    };
  }

  /** Mint a single-use, PKCE S256-bound authorization code after operator approval. */
  createAuthorizationCode(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scopes: readonly OAuthScope[];
    allowedAgents?: readonly string[] | null | undefined;
    resource?: string | undefined;
    ttlSeconds?: number | undefined;
    now?: number | undefined;
  }): string {
    const client = this.getClient(input.clientId);
    if (client === undefined) {
      throw new OAuthError('invalid_client', 'Unknown client_id.');
    }
    const normalizedRedirect = validateRedirectUri(input.redirectUri);
    if (!client.redirectUris.includes(normalizedRedirect)) {
      throw new OAuthError('invalid_request', 'redirect_uri is not registered for this client.');
    }
    if (input.codeChallengeMethod !== 'S256') {
      throw new OAuthError(
        'invalid_request',
        'OAuth 2.1 requires PKCE with code_challenge_method=S256.',
      );
    }
    if (input.codeChallenge.trim().length < 43) {
      throw new OAuthError('invalid_request', 'Invalid PKCE code_challenge.');
    }
    const scopes = parseScopes(input.scopes);
    for (const s of scopes) {
      if (!client.scopes.includes(s)) {
        throw new OAuthError('invalid_scope', `Client is not registered for scope "${s}".`);
      }
    }
    const nowMs = input.now ?? Date.now();
    const ttl = Math.max(30, Math.min(600, input.ttlSeconds ?? DEFAULT_AUTH_CODE_TTL_SECONDS));
    const code = `cac_${randomBytes(32).toString('base64url')}`;
    const allowedAgents = normalizeAllowedAgents(input.allowedAgents);
    const subject = slugClientSubject(client.clientId, client.clientName);

    const resourceTrimmed = input.resource?.trim();
    const resourceValue =
      resourceTrimmed !== undefined && resourceTrimmed !== '' ? resourceTrimmed : null;
    this.#db
      .prepare(
        `INSERT INTO oauth_auth_codes (
          code_hash, client_id, redirect_uri, code_challenge, code_challenge_method,
          scopes, allowed_agents, subject, resource, expires_at, used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        sha256Hex(code),
        client.clientId,
        normalizedRedirect,
        input.codeChallenge.trim(),
        'S256',
        JSON.stringify(scopes),
        allowedAgents === null ? null : JSON.stringify(allowedAgents),
        subject,
        resourceValue,
        new Date(nowMs + ttl * 1000).toISOString(),
        new Date(nowMs).toISOString(),
      );

    return code;
  }

  /** Exchange an authorization_code + PKCE code_verifier for an access + refresh token pair. */
  exchangeAuthorizationCode(input: {
    code: string;
    clientId: string;
    clientSecret?: string | undefined;
    redirectUri: string;
    codeVerifier: string;
    resource?: string | undefined;
    accessTokenTtlSeconds?: number | undefined;
    now?: number | undefined;
  }): IssuedTokenPair {
    const client = this.authenticateClient(input.clientId, input.clientSecret);
    const nowMs = input.now ?? Date.now();
    const codeHash = sha256Hex(input.code);

    const exchange = this.#db.transaction(
      (): { ok: true; tokens: IssuedTokenPair } | { ok: false; replayed: true } => {
        const raw: unknown = this.#db
          .prepare('SELECT * FROM oauth_auth_codes WHERE code_hash = ?')
          .get(codeHash);
        if (raw === undefined) {
          throw new OAuthError('invalid_grant', 'Authorization code is invalid.');
        }
        const row = authCodeRowSchema.parse(raw);
        if (row.used_at !== null) {
          // OAuth 2.1 §4.1.2: code replay must revoke all tokens previously issued from this code.
          // Commit the revocation BEFORE throwing outside the transaction!
          if (row.issued_family_id !== null) {
            this.#db
              .prepare(
                'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?',
              )
              .run(new Date(nowMs).toISOString(), row.issued_family_id);
          }
          return { ok: false, replayed: true };
        }
        if (Date.parse(row.expires_at) <= nowMs) {
          throw new OAuthError('invalid_grant', 'Authorization code has expired.');
        }
        if (row.client_id !== client.clientId) {
          throw new OAuthError('invalid_grant', 'Authorization code was issued to another client.');
        }
        const normalizedRedirect = validateRedirectUri(input.redirectUri);
        if (row.redirect_uri !== normalizedRedirect) {
          throw new OAuthError('invalid_grant', 'redirect_uri mismatch.');
        }
        if (
          row.resource !== null &&
          input.resource !== undefined &&
          input.resource.replace(/\/+$/u, '') !== row.resource.replace(/\/+$/u, '')
        ) {
          throw new OAuthError('invalid_grant', 'resource indicator mismatch.');
        }
        if (input.codeVerifier.trim().length < 43) {
          throw new OAuthError('invalid_grant', 'Invalid PKCE code_verifier.');
        }
        const computed = sha256Base64Url(input.codeVerifier.trim());
        if (!constantTimeEquals(computed, row.code_challenge)) {
          throw new OAuthError('invalid_grant', 'PKCE code_verifier verification failed.');
        }

        const familyId = `fam_${randomBytes(12).toString('base64url')}`;
        const markUsed = this.#db
          .prepare(
            'UPDATE oauth_auth_codes SET used_at = ?, issued_family_id = ? WHERE code_hash = ? AND used_at IS NULL',
          )
          .run(new Date(nowMs).toISOString(), familyId, codeHash);
        if (markUsed.changes === 0) {
          return { ok: false, replayed: true };
        }

        const scopes = parseScopes(parseJsonStringArray(row.scopes));
        const allowedAgents =
          row.allowed_agents === null ? null : parseJsonStringArray(row.allowed_agents);
        return {
          ok: true,
          tokens: this.issueTokenPairTx({
            clientId: client.clientId,
            subject: row.subject,
            scopes,
            allowedAgents,
            resource: row.resource,
            familyId,
            accessTokenTtlSeconds: input.accessTokenTtlSeconds,
            nowMs,
          }),
        };
      },
    );

    const outcome = exchange.immediate();
    if (!outcome.ok) {
      throw new OAuthError(
        'invalid_grant',
        'Authorization code has already been used; associated tokens have been revoked.',
      );
    }
    return outcome.tokens;
  }

  /** Rotate a refresh token into a new access + refresh token pair; revokes entire family on reuse! */
  refreshAccessToken(input: {
    refreshToken: string;
    clientId: string;
    clientSecret?: string | undefined;
    scope?: string | undefined;
    accessTokenTtlSeconds?: number | undefined;
    now?: number | undefined;
  }): IssuedTokenPair {
    const client = this.authenticateClient(input.clientId, input.clientSecret);
    const nowMs = input.now ?? Date.now();
    const tokenHash = sha256Hex(input.refreshToken);

    const rotate = this.#db.transaction(
      (): { ok: true; tokens: IssuedTokenPair } | { ok: false; reused: true } => {
        const raw: unknown = this.#db
          .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_type = 'refresh'")
          .get(tokenHash);
        if (raw === undefined) {
          throw new OAuthError('invalid_grant', 'Refresh token is invalid.');
        }
        const row = tokenRowSchema.parse(raw);
        if (row.client_id !== client.clientId) {
          throw new OAuthError('invalid_grant', 'Refresh token does not belong to this client.');
        }
        if (row.revoked_at !== null) {
          // Refresh token reuse detected — commit family-wide revocation per OAuth 2.1 §4.3.1
          // BEFORE throwing outside the transaction so SQLite does not roll back the revocation!
          this.#db
            .prepare(
              'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?',
            )
            .run(new Date(nowMs).toISOString(), row.family_id);
          return { ok: false, reused: true };
        }
        if (Date.parse(row.expires_at) <= nowMs) {
          throw new OAuthError('invalid_grant', 'Refresh token has expired.');
        }

        const grantedScopes = parseScopes(parseJsonStringArray(row.scopes));
        const requestedScopes =
          input.scope === undefined || input.scope.trim() === ''
            ? grantedScopes
            : parseScopes(input.scope);
        for (const s of requestedScopes) {
          if (!grantedScopes.includes(s)) {
            throw new OAuthError(
              'invalid_scope',
              `Requested scope "${s}" exceeds original refresh grant.`,
            );
          }
        }

        this.#db
          .prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_id = ?')
          .run(new Date(nowMs).toISOString(), row.token_id);

        const allowedAgents =
          row.allowed_agents === null ? null : parseJsonStringArray(row.allowed_agents);
        return {
          ok: true,
          tokens: this.issueTokenPairTx({
            clientId: client.clientId,
            subject: row.subject,
            scopes: requestedScopes,
            allowedAgents,
            resource: row.resource,
            familyId: row.family_id,
            accessTokenTtlSeconds: input.accessTokenTtlSeconds,
            nowMs,
          }),
        };
      },
    );

    const outcome = rotate.immediate();
    if (!outcome.ok) {
      throw new OAuthError(
        'invalid_grant',
        'Refresh token reuse detected; token family has been revoked.',
      );
    }
    return outcome.tokens;
  }

  /** Headless operator helper: register a named client and immediately issue a scoped token pair. */
  mintDirectToken(input: {
    clientName: string;
    scopes: readonly OAuthScope[];
    allowedAgents?: readonly string[] | null | undefined;
    ttlSeconds?: number | undefined;
    resource?: string | undefined;
    now?: number | undefined;
  }): { client: OAuthClientRecord; tokens: IssuedTokenPair } {
    const scopes = parseScopes(input.scopes);
    const { client } = this.registerClient({
      clientName: input.clientName,
      redirectUris: ['http://127.0.0.1/callback'],
      scope: scopes,
      tokenEndpointAuthMethod: 'none',
    });
    const nowMs = input.now ?? Date.now();
    const subject = slugClientSubject(client.clientId, client.clientName);
    const allowedAgents = normalizeAllowedAgents(input.allowedAgents);
    const tokens = this.#db
      .transaction(() =>
        this.issueTokenPairTx({
          clientId: client.clientId,
          subject,
          scopes,
          allowedAgents,
          resource: input.resource ?? null,
          familyId: `fam_${randomBytes(12).toString('base64url')}`,
          accessTokenTtlSeconds: input.ttlSeconds,
          nowMs,
        }),
      )
      .immediate();
    return { client, tokens };
  }

  private issueTokenPairTx(params: {
    clientId: string;
    subject: string;
    scopes: readonly OAuthScope[];
    allowedAgents: string[] | null;
    resource: string | null;
    familyId: string;
    accessTokenTtlSeconds?: number | undefined;
    nowMs: number;
  }): IssuedTokenPair {
    const accessTtl = Math.max(
      60,
      Math.min(7 * 24 * 3600, params.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS),
    );
    const accessToken = `cat_${randomBytes(32).toString('base64url')}`;
    const refreshToken = `crt_${randomBytes(32).toString('base64url')}`;
    const accessId = `tok_${randomBytes(12).toString('base64url')}`;
    const refreshId = `tok_${randomBytes(12).toString('base64url')}`;
    const nowIso = new Date(params.nowMs).toISOString();
    const accessExpires = new Date(params.nowMs + accessTtl * 1000).toISOString();
    const refreshExpires = new Date(
      params.nowMs + Math.max(accessTtl * 2, DEFAULT_REFRESH_TOKEN_TTL_SECONDS) * 1000,
    ).toISOString();
    const scopesJson = JSON.stringify(params.scopes);
    const agentsJson = params.allowedAgents === null ? null : JSON.stringify(params.allowedAgents);

    const insert = this.#db.prepare(
      `INSERT INTO oauth_tokens (
        token_id, token_hash, token_type, family_id, client_id, subject,
        scopes, allowed_agents, resource, expires_at, revoked_at, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL)`,
    );
    insert.run(
      accessId,
      sha256Hex(accessToken),
      'access',
      params.familyId,
      params.clientId,
      params.subject,
      scopesJson,
      agentsJson,
      params.resource,
      accessExpires,
      nowIso,
    );
    insert.run(
      refreshId,
      sha256Hex(refreshToken),
      'refresh',
      params.familyId,
      params.clientId,
      params.subject,
      scopesJson,
      agentsJson,
      params.resource,
      refreshExpires,
      nowIso,
    );

    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: accessTtl,
      scope: params.scopes.join(' '),
      refreshToken,
      allowedAgents: params.allowedAgents,
    };
  }

  /** Verify an access Bearer token and return its authorized principal, or undefined if invalid/expired/revoked. */
  verifyAccessToken(rawToken: string, now: number = Date.now()): OAuthTokenPrincipal | undefined {
    if (!rawToken || rawToken.trim() === '') return undefined;
    const raw: unknown = this.#db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_type = 'access'")
      .get(sha256Hex(rawToken.trim()));
    if (raw === undefined) return undefined;
    const row = tokenRowSchema.parse(raw);
    if (row.revoked_at !== null) return undefined;
    if (Date.parse(row.expires_at) <= now) return undefined;
    const client = this.getClient(row.client_id);
    const nowIso = new Date(now).toISOString();
    this.#db
      .prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE token_id = ?')
      .run(nowIso, row.token_id);
    return {
      tokenId: row.token_id,
      clientId: row.client_id,
      clientName: client?.clientName ?? row.client_id,
      subject: row.subject,
      scopes: parseScopes(parseJsonStringArray(row.scopes)),
      allowedAgents: row.allowed_agents === null ? null : parseJsonStringArray(row.allowed_agents),
      resource: row.resource,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      lastUsedAt: nowIso,
    };
  }

  /**
   * RFC 7009 HTTP revocation: ONLY revokes by secret token hash (never by public
   * client_id / token_id / family_id). Confidential clients must present valid credentials.
   */
  revokeByToken(
    rawToken: string,
    clientAuth?: { clientId?: string | undefined; clientSecret?: string | undefined },
    now: number = Date.now(),
  ): number {
    const trimmed = rawToken.trim();
    if (!trimmed) return 0;
    const raw: unknown = this.#db
      .prepare('SELECT family_id, client_id FROM oauth_tokens WHERE token_hash = ?')
      .get(sha256Hex(trimmed));
    const parsed = z.object({ family_id: z.string(), client_id: z.string() }).safeParse(raw);
    if (!parsed.success) return 0;
    const client = this.getClient(parsed.data.client_id);
    if (client?.hasSecret === true) {
      if (clientAuth?.clientId !== undefined && clientAuth.clientId !== client.clientId) {
        throw new OAuthError('invalid_client', 'Client mismatch during token revocation.', 401);
      }
      this.authenticateClient(client.clientId, clientAuth?.clientSecret);
    } else if (clientAuth?.clientId !== undefined && clientAuth.clientId !== parsed.data.client_id) {
      return 0;
    }
    const nowIso = new Date(now).toISOString();
    return this.#db
      .prepare('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?')
      .run(nowIso, parsed.data.family_id).changes;
  }

  /** Local operator revocation: revokes the matching secret token, token_id, client_id, or family_id. */
  revoke(tokenOrId: string, now: number = Date.now()): number {
    const trimmed = tokenOrId.trim();
    if (!trimmed) return 0;
    const nowIso = new Date(now).toISOString();
    const byHashRaw: unknown = this.#db
      .prepare('SELECT family_id FROM oauth_tokens WHERE token_hash = ?')
      .get(sha256Hex(trimmed));
    const byHash = familyIdRowSchema.safeParse(byHashRaw);
    if (byHash.success) {
      return this.#db
        .prepare('UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?')
        .run(nowIso, byHash.data.family_id).changes;
    }
    return this.#db
      .prepare(
        'UPDATE oauth_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_id = ? OR client_id = ? OR family_id = ?',
      )
      .run(nowIso, trimmed, trimmed, trimmed).changes;
  }

  /** List active (unrevoked, unexpired) access token grants for operator auditing. */
  listActiveTokens(now: number = Date.now()): OAuthTokenPrincipal[] {
    const raw: unknown = this.#db
      .prepare(
        "SELECT * FROM oauth_tokens WHERE token_type = 'access' AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
      )
      .all(new Date(now).toISOString());
    const rows = z.array(tokenRowSchema).parse(raw);
    return rows.map((row) => {
      const client = this.getClient(row.client_id);
      return {
        tokenId: row.token_id,
        clientId: row.client_id,
        clientName: client?.clientName ?? row.client_id,
        subject: row.subject,
        scopes: parseScopes(parseJsonStringArray(row.scopes)),
        allowedAgents: row.allowed_agents === null ? null : parseJsonStringArray(row.allowed_agents),
        resource: row.resource,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        lastUsedAt: row.last_used_at,
      };
    });
  }
}
