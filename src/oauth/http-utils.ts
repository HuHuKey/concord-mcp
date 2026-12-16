import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { z } from 'zod';

import { OAuthError } from './store.js';

const MAX_BODY_BYTES = 256 * 1024;
const jsonObjectSchema = z.record(z.string(), z.unknown());

export const CONSENT_SECURITY_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
};

/**
 * Build consent-page security headers. Omit `form-action` so multi-hop OAuth
 * provider callbacks (e.g. Google/ChatGPT redirect chains) are never blocked
 * by Chromium's redirect-chain enforcement after POST /oauth/authorize.
 */
export function consentSecurityHeaders(): Record<string, string> {
  return { ...CONSENT_SECURITY_HEADERS };
}

export function constantTimeTokenMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : undefined;
}

export async function readRawBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new OAuthError('invalid_request', 'Request body too large.', 413));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

export async function parseFormOrJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req);
  if (raw.trim() === '') return {};
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  if (contentType.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(raw);
    const out: Record<string, unknown> = {};
    for (const [key, value] of params.entries()) {
      const prev = out[key];
      if (prev === undefined) {
        out[key] = value;
      } else if (Array.isArray(prev)) {
        prev.push(value);
      } else {
        out[key] = [prev, value];
      }
    }
    return out;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = jsonObjectSchema.safeParse(parsed);
    if (result.success) return result.data;
  } catch {
    // fall through
  }
  throw new OAuthError('invalid_request', 'Expected JSON or form-urlencoded request body.', 400);
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const val = record[key];
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && typeof val[0] === 'string') return val[0];
  return undefined;
}

export function scopeArrayField(record: Record<string, unknown>, key: string): string[] {
  const val = record[key];
  if (typeof val === 'string') {
    return val
      .split(/[\s,]+/u)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(val)) {
    return val
      .filter((item): item is string => typeof item === 'string')
      .flatMap((item) => item.split(/[\s,]+/u))
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** Preserve spaces inside aliases (e.g. "Model Reviewer") while supporting comma-separated strings. */
export function allowedAgentsField(record: Record<string, unknown>, key: string): string[] {
  const val = record[key];
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(val)) {
    return val
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export class SlidingWindowRateLimiter {
  readonly #buckets = new Map<string, number[]>();

  constructor(
    private readonly maxEvents: number,
    private readonly windowMs: number,
  ) {}

  isLimited(key: string, now: number = Date.now()): boolean {
    const recent = (this.#buckets.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    if (recent.length === 0) {
      this.#buckets.delete(key);
      return false;
    }
    this.#buckets.set(key, recent);
    return recent.length >= this.maxEvents;
  }

  record(key: string, now: number = Date.now()): void {
    const recent = (this.#buckets.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    recent.push(now);
    this.#buckets.set(key, recent);
  }

  clear(key: string): void {
    this.#buckets.delete(key);
  }
}

export function clientIpKey(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

export function resourceMatchesIssuer(resource: string, issuer: string): boolean {
  const normResource = resource.replace(/\/+$/u, '');
  const normIssuer = issuer.replace(/\/+$/u, '');
  return normResource === normIssuer || normResource === `${normIssuer}/mcp`;
}

export function parseBasicClientAuth(req: IncomingMessage): {
  clientId?: string;
  clientSecret?: string;
} {
  const auth = req.headers.authorization;
  if (!auth) return {};
  const [scheme, encoded] = auth.trim().split(/\s+/u);
  if (scheme?.toLowerCase() !== 'basic' || !encoded) return {};
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx === -1) return {};
  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return {};
  }
}

export function safeDecodeParam(raw: string | undefined): string {
  try {
    return decodeURIComponent(raw ?? '');
  } catch {
    throw new OAuthError('invalid_request', 'Malformed percent-encoding in URL path parameter.', 400);
  }
}

export function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function extractBearerToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (!auth) return undefined;
  const match = /^Bearer\s+(\S+)$/iu.exec(auth.trim());
  return match?.[1];
}

export function resolveCorsOrigin(
  req: IncomingMessage,
  allowedOrigins: readonly string[] | undefined,
  allowCors: boolean,
): string | null {
  if (!allowCors) return null;
  if (allowedOrigins === undefined || allowedOrigins.length === 0) return '*';
  if (allowedOrigins.includes('*')) return '*';
  const reqOrigin = req.headers.origin;
  if (reqOrigin !== undefined && allowedOrigins.includes(reqOrigin)) {
    return reqOrigin;
  }
  return null;
}

export function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  corsOrigin: string | null = '*',
): void {
  const corsHeaders: Record<string, string> =
    corsOrigin === null
      ? {}
      : {
          'access-control-allow-origin': corsOrigin,
          'access-control-allow-headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id',
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          ...(corsOrigin === '*' ? {} : { vary: 'Origin' }),
        };
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    ...corsHeaders,
    ...extraHeaders,
  });
  res.end(`${JSON.stringify(body)}\n`);
}
