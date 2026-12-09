/**
 * Rate limits for OAuth traffic, on Workers Rate Limiting bindings (wrangler.jsonc `ratelimits`).
 *
 * Agent traffic is limited per credential, never per IP alone: ChatGPT and Claude share egress
 * IPs, so an IP limit would let one busy tenant starve everyone else. Only the browser legs of
 * the sign-in (/authorize, /oauth/callback) are limited per IP.
 *
 * The bindings are local to the colo and eventually consistent, so these are abuse guards, not
 * exact quotas.
 *
 * They fail closed. A deploy without one of them never gets here: missingOAuthConfig lists it and
 * the router answers every OAuth route 503 (oauth.misconfigured); reaching a check without it
 * anyway throws. A binding that errors at runtime (limit() throws or rejects) is not caught: the
 * request fails with an uncaught exception (a 500) before any of its work runs, and is never let
 * through unlimited.
 */

import type { Env, LimiterBinding } from './env.js';

/** The limiters' period (wrangler.jsonc `simple.period`), sent as Retry-After. */
const PERIOD_SECONDS = 60;

function tooManyRequests(message: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: 'rate_limited', error_description: message }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(PERIOD_SECONDS),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function allowed(env: Env, binding: LimiterBinding, key: string): Promise<boolean> {
  const limiter = env[binding];
  if (!limiter) throw new Error(`${binding} is not bound`);
  const { success } = await limiter.limit({ key });
  return success;
}

/**
 * Per connection (300/min) and per organization (1000/min), checked together and charged `cost`
 * times each: once per JSON-RPC message, so a batch counts as what it is. Returns the 429 to
 * send, or null to go on.
 */
export async function checkMcpRateLimits(
  env: Env,
  ids: { connectionId: string; orgId: string },
  extraHeaders?: Record<string, string>,
  cost = 1,
): Promise<Response | null> {
  const charge = (binding: LimiterBinding, key: string) =>
    Promise.all(Array.from({ length: cost }, () => allowed(env, binding, key))).then((results) => results.every(Boolean));
  const [connectionOk, orgOk] = await Promise.all([
    charge('MCP_CONNECTION_LIMITER', `connection:${ids.connectionId}`),
    charge('MCP_ORG_LIMITER', `org:${ids.orgId}`),
  ]);
  if (!connectionOk) return tooManyRequests('Too many requests on this connection. Retry after a minute.', extraHeaders);
  if (!orgOk) return tooManyRequests('Too many requests for this organization. Retry after a minute.', extraHeaders);
  return null;
}

/** /authorize and /oauth/callback, per browser IP. */
export async function checkBrowserRateLimit(env: Env, request: Request): Promise<Response | null> {
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (await allowed(env, 'OAUTH_IP_LIMITER', `ip:${ip}`)) return null;
  return tooManyRequests('Too many sign-in attempts from this network. Retry after a minute.');
}
