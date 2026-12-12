/**
 * The Worker's bindings and variables (wrangler.jsonc), and the per-connection props the OAuth
 * grant carries.
 *
 * The binding types are the small parts of the Cloudflare runtime types this code uses. The
 * package is also compiled by plain `tsc` for the npm (stdio) build, whose tsconfig only loads
 * Node types, so these are declared here rather than taken from @cloudflare/workers-types.
 */

import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';

/** A service binding's fetch (also the shape of the API and FRONTEND bindings). */
export interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

/**
 * The API Worker's McpGateway entrypoint (CONTRACT.md R2.1). `fetch` carries tool traffic;
 * the RPC method `internal` is the only way to reach /api/internal/mcp/*, which answers 404 to
 * anything sent through `fetch`.
 */
export interface GatewayBinding extends Fetcher {
  internal(request: Request): Promise<Response>;
}

/** The part of a KV namespace binding this code uses directly (the library uses more). */
export interface KvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** A Workers Rate Limiting binding. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  /** Base URL of the Hookbase REST API the tools call. */
  HOOKBASE_API_URL?: string;
  /** Service binding to the API Worker (discovery mirrors, and the API-key path's requests). */
  API?: Fetcher;
  /** Service binding to the website Worker (discovery mirrors). */
  FRONTEND?: Fetcher;

  /** "true" turns OAuth sign-in on. Anything else serves exactly the API-key behaviour. */
  OAUTH_ENABLED?: string;
  /** The authorization server's issuer, which is also this Worker's origin. Default https://mcp.hookbase.app. */
  OAUTH_ISSUER?: string;
  /** The website that hosts the consent page. */
  FRONTEND_URL?: string;
  /** How a call outside the grant is refused: "http403" (default) or "tool_meta". */
  SCOPE_CHALLENGE_STYLE?: string;
  /**
   * "true" offers MCP Events (src/events/) to OAuth sessions: initialize advertises it and
   * events/* are answered. Anything else answers events/* with -32601. The API's own MCP_EVENTS
   * switch and pilot list still decide per organization.
   */
  MCP_EVENTS_ENABLED?: string;
  /**
   * "true" serves MCP protocol revision 2026-07-28 on /mcp (src/http/protocol2026.ts), for API-key
   * and OAuth sessions: server/discover, and requests that carry the per-request _meta envelope.
   * Anything else serves those requests exactly as before (server/discover gets -32601).
   */
  MCP_PROTOCOL_2026_07_28?: string;
  /** The library's grant, token and transaction store. */
  OAUTH_KV?: KvNamespace;
  /** Service binding to the API Worker's private McpGateway entrypoint. */
  API_GATEWAY?: GatewayBinding;
  /** 300/min per connection. */
  MCP_CONNECTION_LIMITER?: RateLimiter;
  /** 1000/min per organization. */
  MCP_ORG_LIMITER?: RateLimiter;
  /** /authorize and /oauth/callback, per browser IP. */
  OAUTH_IP_LIMITER?: RateLimiter;

  /** Set by the library on the env it passes to handlers. */
  OAUTH_PROVIDER?: OAuthHelpers;
}

/**
 * What completeAuthorization() stores on the grant, encrypted; handlers get it as ctx.props.
 * `upstreamKey` is the connection's raw `whr_` key, usable only through the gateway.
 */
export interface OAuthProps {
  connectionId: string;
  orgId: string;
  orgSlug: string;
  scopes: string[];
  upstreamKey: string;
}

/**
 * The Worker has no URL defaults: each deploy sets HOOKBASE_API_URL, OAUTH_ISSUER and
 * FRONTEND_URL (production in wrangler.jsonc's top-level vars; staging at deploy time). A deploy
 * that forgets them must fail closed rather than point anyone at production, so the router
 * checks missingOAuthConfig() (and routeLegacy HOOKBASE_API_URL) first and these helpers throw if they are reached without a value.
 */
export const URL_VARS = ['HOOKBASE_API_URL', 'OAUTH_ISSUER', 'FRONTEND_URL'] as const;
export type UrlVar = (typeof URL_VARS)[number];

/** The var as a URL without a trailing slash, or null when it is unset or not an http(s) URL. */
export function urlVar(env: Env, name: UrlVar): string | null {
  const value = env[name]?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return value.replace(/\/+$/, '');
}

function requiredUrl(env: Env, name: UrlVar): string {
  const value = urlVar(env, name);
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** The Workers Rate Limiting bindings OAuth traffic is charged to (src/oauth/ratelimit.ts). */
export const LIMITER_BINDINGS = ['MCP_CONNECTION_LIMITER', 'MCP_ORG_LIMITER', 'OAUTH_IP_LIMITER'] as const;
export type LimiterBinding = (typeof LIMITER_BINDINGS)[number];

/**
 * What OAuth needs and this env lacks: any of the URL vars, OAUTH_KV, and the rate limiters (a
 * deploy without them must not serve OAuth unlimited). Empty when ready.
 */
export function missingOAuthConfig(env: Env): string[] {
  const missing: string[] = URL_VARS.filter((name) => !urlVar(env, name));
  if (!env.OAUTH_KV) missing.push('OAUTH_KV');
  for (const name of LIMITER_BINDINGS) {
    if (typeof env[name]?.limit !== 'function') missing.push(name);
  }
  return missing;
}

/** The issuer (and origin) the OAuth endpoints and the resource are bound to. */
export function oauthIssuer(env: Env): string {
  return requiredUrl(env, 'OAUTH_ISSUER');
}

/** The protected resource: the MCP endpoint. */
export function oauthResource(env: Env): string {
  return `${oauthIssuer(env)}/mcp`;
}

/** RFC 9728 metadata URL for the resource (path inserted after the well-known prefix). */
export function protectedResourceMetadataUrl(env: Env): string {
  return `${oauthIssuer(env)}/.well-known/oauth-protected-resource/mcp`;
}

export function apiBaseUrl(env: Env): string {
  return requiredUrl(env, 'HOOKBASE_API_URL');
}

/** The website that hosts the consent page. */
export function frontendUrl(env: Env): string {
  return requiredUrl(env, 'FRONTEND_URL');
}

/**
 * The user and grant ids inside one of the library's codes or tokens (`userId:grantId:secret`,
 * as completeAuthorization() and the token endpoint build them), or null for any other shape.
 */
export function libraryTokenIds(token: string): { userId: string; grantId: string } | null {
  const parts = token.split(':');
  return parts.length === 3 && parts[0] && parts[1] && parts[2] ? { userId: parts[0], grantId: parts[1] } : null;
}

export function isOAuthProps(value: unknown): value is OAuthProps {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.connectionId === 'string' &&
    typeof p.orgId === 'string' &&
    typeof p.orgSlug === 'string' &&
    typeof p.upstreamKey === 'string' &&
    p.upstreamKey.startsWith('whr_') &&
    Array.isArray(p.scopes) &&
    p.scopes.every((s) => typeof s === 'string')
  );
}
