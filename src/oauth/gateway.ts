/**
 * Typed client for the API's internal MCP routes, reached only through the private McpGateway
 * entrypoint (service binding API_GATEWAY) and only by its RPC method `internal` (CONTRACT.md
 * R2.1): the API answers /api/internal/mcp/* with 404 for anything else, `fetch` on the same
 * entrypoint included, which carries only the tools' traffic. A connection's `mcp` key
 * authenticates only through the entrypoint.
 *
 * Contract (CONTRACT.md, "Internal routes"):
 *   POST /api/internal/mcp/consents                          -> 201 { consentId, expiresAt }
 *   POST /api/internal/mcp/redeem                            -> 200 { connectionId, orgId, orgSlug, userId, scopes, apiKey }
 *   POST /api/internal/mcp/connections/:id/confirm  (Bearer) -> 204
 *   GET  /api/internal/mcp/connections/:id/status   (Bearer) -> 200 { active: true, scopes } | { active: false, reason }
 *
 * Nothing here logs or embeds a key in an error: GatewayError carries the status and the API's
 * error code only.
 */

import { apiBaseUrl, type Env, type GatewayBinding } from './env.js';

/** The status check's budget at refresh time (plan: 3 s, then temporarily_unavailable). */
export const STATUS_TIMEOUT_MS = 3000;
/** Everything else runs during a browser redirect; don't leave the user hanging on an outage. */
const DEFAULT_TIMEOUT_MS = 10_000;

export class GatewayError extends Error {
  constructor(
    /** HTTP status from the API, or 0 when it couldn't be reached (network error or timeout). */
    readonly status: number,
    /** The API's machine-readable error (`code`, or `error` when it is a bare code like invalid_grant). */
    readonly code?: string,
  ) {
    super(status === 0 ? 'Hookbase API unreachable' : `Hookbase API answered ${status}${code ? ` (${code})` : ''}`);
    this.name = 'GatewayError';
  }
}

export interface CreateConsentInput {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  requestedScope?: string;
  state: string;
}

export interface CreatedConsent {
  consentId: string;
  expiresAt: string;
}

export interface RedeemedConnection {
  connectionId: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  scopes: string[];
  /** The connection's raw `whr_` key. Returned once; goes into the grant's encrypted props only. */
  apiKey: string;
}

export type ConnectionStatus =
  | { state: 'active'; scopes: string[] }
  | { state: 'inactive'; reason?: string }
  | { state: 'unavailable' };

/**
 * Runs `send`, giving up after `ms`; a timeout or a failed call is status 0. An RPC call can't
 * carry an abort signal, so a late answer is dropped rather than cancelled.
 */
async function withTimeout(ms: number, send: () => Promise<Response>): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayError(0)), ms);
  });
  try {
    return await Promise.race([send(), timeout]);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    throw new GatewayError(0);
  } finally {
    clearTimeout(timer);
  }
}

async function errorCode(res: Response): Promise<string | undefined> {
  const body = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  if (body && typeof body.code === 'string') return body.code;
  if (body && typeof body.error === 'string' && /^[a-z_]+$/.test(body.error)) return body.error;
  return undefined;
}

/** C0 and C1 controls and DEL: the URL parser silently drops tab and newline, and no route has any. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** A percent escape still present after one decode: a double-encoded value. */
const ESCAPE = /%[0-9a-f]{2}/i;

/** What a tool may reach: its declared routes, in the connection's organization. */
export interface ToolRequestScope {
  /** The calling tool's `routes` (src/tools/index.ts), or the resources' RESOURCE_ROUTES. */
  readonly routes: readonly string[];
  /** Org routes must be under /api/organizations/<this id>. */
  readonly orgId: string;
}

/**
 * Whether a tool's request may go over the gateway: `method` and the decoded path must be one of
 * the calling tool's declared routes (org routes under /api/organizations/<orgId>, others under
 * /api/), where each `:param` is exactly one segment. That keeps a value a model chose from
 * steering a call anywhere else, the gateway-only /api/internal/* routes included.
 *
 * The path is judged as the API's router sees it: every segment decoded once (Hono decodes before
 * routing). Refused outright: control characters and backslashes anywhere in the URL (the parser
 * strips tab and newline, so `.\t.` would become `..`), and any empty, `.` or `..` segment, or one
 * that still holds a percent escape after decoding. A literal segment must equal the route's; a
 * `:param` segment may not contain `/` once decoded. The API's scope checks remain the authority
 * on what the connection's key may do.
 */
export function toolRequestAllowed(method: string, raw: string, base: string, scope: ToolRequestScope): boolean {
  if (CONTROL.test(raw) || raw.includes('\\')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.origin !== new URL(base).origin || url.username || url.password) return false;

  const segments: string[] = [];
  for (const encoded of url.pathname.split('/').slice(1)) {
    let segment: string;
    try {
      segment = decodeURIComponent(encoded);
    } catch {
      return false;
    }
    if (!segment || segment === '.' || segment === '..' || CONTROL.test(segment) || segment.includes('\\') || ESCAPE.test(segment)) {
      return false;
    }
    segments.push(segment);
  }

  const inOrg = segments[0] === 'api' && segments[1] === 'organizations';
  if (inOrg && segments[2] !== scope.orgId) return false;
  const path = inOrg ? segments.slice(3) : segments;
  const verb = method.toUpperCase();

  return scope.routes.some((route) => {
    const [routeMethod, pattern = ''] = route.split(' ');
    if (routeMethod !== verb || pattern.startsWith('/api/') === inOrg) return false;
    const parts = pattern.split('/').slice(1);
    return (
      parts.length === path.length &&
      parts.every((part, i) => (part.startsWith(':') ? !path[i].includes('/') : part === path[i]))
    );
  });
}

export class McpGatewayClient {
  private readonly base: string;

  constructor(
    private readonly binding: GatewayBinding,
    apiUrl: string,
  ) {
    this.base = apiUrl.replace(/\/+$/, '');
  }

  /** Records a pending consent for the www consent page to show. */
  async createConsent(input: CreateConsentInput): Promise<CreatedConsent> {
    const res = await this.internal('POST', '/api/internal/mcp/consents', input);
    if (res.status !== 201 && res.status !== 200) throw new GatewayError(res.status, await errorCode(res));
    const body = (await res.json()) as Partial<CreatedConsent>;
    if (typeof body.consentId !== 'string' || !body.consentId) throw new GatewayError(502, 'bad_response');
    return { consentId: body.consentId, expiresAt: String(body.expiresAt ?? '') };
  }

  /** Consumes an approved consent and creates the connection and its key, atomically. */
  async redeem(input: { consentId: string; state: string; code: string }): Promise<RedeemedConnection> {
    const res = await this.internal('POST', '/api/internal/mcp/redeem', input);
    if (res.status !== 200) throw new GatewayError(res.status, await errorCode(res));
    const body = (await res.json()) as Partial<RedeemedConnection>;
    if (
      typeof body.connectionId !== 'string' ||
      typeof body.orgId !== 'string' ||
      typeof body.orgSlug !== 'string' ||
      typeof body.apiKey !== 'string' ||
      !body.apiKey.startsWith('whr_') ||
      !Array.isArray(body.scopes) ||
      !body.scopes.every((s) => typeof s === 'string')
    ) {
      throw new GatewayError(502, 'bad_response');
    }
    return {
      connectionId: body.connectionId,
      orgId: body.orgId,
      orgSlug: body.orgSlug,
      userId: String(body.userId ?? ''),
      scopes: body.scopes,
      apiKey: body.apiKey,
    };
  }

  /** Records the library's grant id on the connection; unconfirmed connections are swept after 15 minutes. */
  async confirm(connectionId: string, grantId: string, apiKey: string): Promise<void> {
    const res = await this.internal(
      'POST',
      `/api/internal/mcp/connections/${encodeURIComponent(connectionId)}/confirm`,
      { grantId },
      apiKey,
    );
    if (res.status !== 204 && res.status !== 200) throw new GatewayError(res.status, await errorCode(res));
  }

  /**
   * Whether the connection is still usable. A 401 (the key no longer authenticates) counts as
   * inactive, like `{ active: false }`. An unreachable API, a timeout or a 5xx is `unavailable`,
   * which must never revoke anything.
   */
  async status(connectionId: string, apiKey: string, timeoutMs = STATUS_TIMEOUT_MS): Promise<ConnectionStatus> {
    let res: Response;
    try {
      res = await this.internal(
        'GET',
        `/api/internal/mcp/connections/${encodeURIComponent(connectionId)}/status`,
        undefined,
        apiKey,
        timeoutMs,
      );
    } catch {
      return { state: 'unavailable' };
    }
    if (res.status === 401) return { state: 'inactive', reason: 'unauthorized' };
    if (res.status !== 200) return { state: 'unavailable' };
    const body = (await res.json().catch(() => null)) as { active?: unknown; scopes?: unknown; reason?: unknown } | null;
    if (body?.active === true) {
      const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : [];
      return { state: 'active', scopes };
    }
    if (body?.active === false) {
      return { state: 'inactive', ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) };
    }
    return { state: 'unavailable' };
  }

  /**
   * The fetch one tool call (or resource read) runs with, as runWithConfig's `fetch` option: every
   * API request goes over the service binding, and only to a route `scope` allows
   * (toolRequestAllowed). A refused request never leaves the Worker; the tool sees a 400.
   */
  toolFetch(scope: ToolRequestScope): (input: Request | string | URL, init?: RequestInit) => Promise<Response> {
    return async (input, init) => {
      const raw = input instanceof Request ? input.url : input.toString();
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (!toolRequestAllowed(method, raw, this.base, scope)) {
        return new Response(
          JSON.stringify({ error: 'That value cannot be used here: use the id from a list or get call.', code: 'TOOL_ROUTE_REFUSED' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return this.binding.fetch(new Request(input instanceof Request ? input : raw, init));
    };
  }

  /** One internal-route call, over the `internal` RPC method only. */
  private internal(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    apiKey?: string,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return withTimeout(timeoutMs, () =>
      this.binding.internal(
        new Request(`${this.base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }),
      ),
    );
  }
}

/** The gateway client for this env, or null when the API_GATEWAY binding is missing. */
export function gatewayFor(env: Env): McpGatewayClient | null {
  return env.API_GATEWAY ? new McpGatewayClient(env.API_GATEWAY, apiBaseUrl(env)) : null;
}
