/**
 * The provider's API handler for /mcp: a request whose access token the library has already
 * checked (exists, unexpired, bound to this resource). It turns the grant into an OAuth session
 * for the MCP handler.
 *
 * Per request: the library's one KV read and props decrypt, then two rate-limit binding checks
 * (local, in parallel). The org comes from the grant (no /api/auth/me), and every API call the
 * tools make goes over the API_GATEWAY binding with the connection's key.
 */

import { insufficientScope } from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers, OAuthResourceAuth } from '@cloudflare/workers-oauth-provider';

import { handleOAuthMcpRequest, type OAuthSession } from '../http/handler.js';
import { apiBaseUrl, isOAuthProps, libraryTokenIds, protectedResourceMetadataUrl, type Env, type OAuthProps } from './env.js';
import { gatewayFor } from './gateway.js';
import { checkMcpRateLimits } from './ratelimit.js';
import { logEvent } from './log.js';

/** What the library puts on the execution context before calling the API handler. */
export interface OAuthContext {
  props?: unknown;
  auth?: OAuthResourceAuth;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

/** A Bearer challenge in the library's own format (realm first, then resource_metadata). */
export function bearerChallenge(env: Env, error: string, description?: string): string {
  let challenge = `Bearer realm="OAuth", resource_metadata="${protectedResourceMetadataUrl(env)}", error="${error}"`;
  if (description) challenge += `, error_description="${description.replace(/["\\]/g, '')}"`;
  return challenge;
}

export function invalidTokenResponse(env: Env, description: string): Response {
  return new Response(JSON.stringify({ error: 'invalid_token', error_description: description }), {
    status: 401,
    headers: { 'Content-Type': 'application/json', ...NO_STORE, 'WWW-Authenticate': bearerChallenge(env, 'invalid_token', description) },
  });
}

export function scopeChallengeStyle(env: Env): 'http403' | 'tool_meta' {
  return env.SCOPE_CHALLENGE_STYLE === 'tool_meta' ? 'tool_meta' : 'http403';
}

export async function handleOAuthMcp(request: Request, env: Env, ctx: OAuthContext): Promise<Response> {
  const auth = ctx.auth;
  const props = ctx.props;
  const gateway = gatewayFor(env);
  if (!auth || !isOAuthProps(props)) {
    logEvent('oauth.bad_props', { hasAuth: !!auth }, 'error');
    return invalidTokenResponse(env, 'The access token does not describe a Hookbase connection.');
  }
  if (!gateway) {
    logEvent('oauth.misconfigured', { gateway: false });
    return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', ...NO_STORE, 'Retry-After': '60' },
    });
  }

  const oauth: OAuthHelpers | undefined = env.OAUTH_PROVIDER;
  const grantId = libraryTokenIds(auth.token)?.grantId ?? null;
  const connection: OAuthProps = props;
  let upstreamCheck: Promise<boolean> | null = null;

  const session: OAuthSession = {
    kind: 'oauth',
    config: {
      apiUrl: apiBaseUrl(env),
      apiKey: connection.upstreamKey,
      orgId: connection.orgId,
      orgSlug: connection.orgSlug,
    },
    fetchFor: (routes) => gateway.toolFetch({ routes, orgId: connection.orgId }),
    // The limiters are charged per message, once the body is parsed and before any of it runs.
    admit: (messages) => checkMcpRateLimits(env, { connectionId: connection.connectionId, orgId: connection.orgId }, undefined, messages),
    scopes: auth.scope,
    challengeStyle: scopeChallengeStyle(env),
    eventsEnabled: env.MCP_EVENTS_ENABLED === 'true',
    protocol2026: env.MCP_PROTOCOL_2026_07_28 === 'true',
    insufficientScope: (scopes, description) => insufficientScope(auth, scopes, description),
    invalidToken: (description) => invalidTokenResponse(env, description),
    // Some API routes answer 401 for reasons other than the caller's key, so a 401 alone never
    // revokes: the connection's status decides, once per request.
    upstreamUnauthorized: () => {
      upstreamCheck ??= (async () => {
        const status = await gateway.status(connection.connectionId, connection.upstreamKey);
        if (status.state !== 'inactive') return false;
        logEvent('oauth.connection_inactive', { connectionId: connection.connectionId, reason: status.reason });
        if (oauth && grantId) {
          await oauth.revokeGrant(grantId, connection.connectionId).catch((error: unknown) => {
            logEvent('oauth.revoke_failed', { connectionId: connection.connectionId, error: error instanceof Error ? error.name : 'unknown' }, 'error');
          });
        }
        return true;
      })();
      return upstreamCheck;
    },
  };

  return handleOAuthMcpRequest(request, session);
}
