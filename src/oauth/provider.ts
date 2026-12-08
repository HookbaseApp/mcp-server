/**
 * The OAuth 2.1 authorization server and protected resource, on
 * @cloudflare/workers-oauth-provider 1.4.0 (pinned exactly). Every library option lives here.
 *
 * - Issuer: OAUTH_ISSUER (https://mcp.hookbase.app in prod). The authorize and token endpoints
 *   are absolute URLs on it, so the metadata's issuer and endpoints are fixed whatever host a
 *   request arrived on, and the token endpoint only answers on that host.
 * - Resource: `<issuer>/mcp` (RFC 8707/9728). Tokens are bound to it, and the library refuses
 *   them anywhere else.
 * - Clients: CIMD only (an https client_id that is the client's metadata document). No dynamic
 *   client registration, no resolveExternalToken, no token exchange.
 * - Scopes: the authorization server advertises read, write and delete; the protected resource
 *   metadata and its 401 challenge name read only (what every connection gets). No
 *   offline_access: refresh tokens are always issued.
 * - Lifetimes: access tokens 1 hour; refresh tokens rotate, and a grant expires after 30 days
 *   without a refresh.
 * - Every refresh asks the API whether the connection still stands (tokenExchangeCallback).
 */

import OAuthProvider, { OAuthError } from '@cloudflare/workers-oauth-provider';
import type { TokenExchangeCallbackOptions } from '@cloudflare/workers-oauth-provider';

import { OAUTH_SCOPES } from './scopes.js';
import { isOAuthProps, oauthIssuer, oauthResource, type Env } from './env.js';
import { gatewayFor } from './gateway.js';
import { handleOAuthMcp, type OAuthContext } from './mcp.js';
import { logEvent } from './log.js';

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const REFRESH_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60;
/** What the protected resource asks for first; write and delete are step-ups. */
export const BASELINE_SCOPES = ['read'];

/** The provider's handler for everything that isn't an OAuth protocol endpoint or /mcp. */
export interface DefaultHandler {
  fetch(request: Request, env: Env, ctx: unknown): Promise<Response>;
}

/**
 * At every refresh: is the connection still active? Inactive is invalid_grant, which the
 * library turns into revoking the grant and its tokens. An unreachable API (3 s timeout) is
 * temporarily_unavailable, and revokes nothing.
 */
export async function refreshCheck(options: TokenExchangeCallbackOptions<Env>): Promise<void> {
  if (options.grantType !== 'refresh_token') return;
  const props = options.props;
  if (!isOAuthProps(props)) {
    throw new OAuthError('invalid_grant', { description: 'The grant does not describe a Hookbase connection' });
  }
  const gateway = gatewayFor(options.env);
  const status = gateway ? await gateway.status(props.connectionId, props.upstreamKey) : { state: 'unavailable' as const };
  if (status.state === 'inactive') {
    logEvent('oauth.refresh_refused', { connectionId: props.connectionId, reason: status.reason });
    throw new OAuthError('invalid_grant', { description: 'The connection was revoked or has expired' });
  }
  if (status.state === 'unavailable') {
    logEvent('oauth.refresh_unavailable', { connectionId: props.connectionId });
    throw new OAuthError('temporarily_unavailable', {
      description: 'Hookbase could not check this connection. Retry shortly.',
      statusCode: 503,
      headers: { 'Retry-After': '30' },
    });
  }
}

export function createOAuthProvider(issuer: string, defaultHandler: DefaultHandler): OAuthProvider<Env> {
  const resource = `${issuer}/mcp`;
  return new OAuthProvider<Env>({
    apiRoute: resource,
    apiHandler: {
      fetch: (request: Request, env: Env, ctx: unknown) => handleOAuthMcp(request, env, ctx as OAuthContext),
    },
    defaultHandler: { fetch: (request: Request, env: Env, ctx: unknown) => defaultHandler.fetch(request, env, ctx) },
    authorizeEndpoint: `${issuer}/authorize`,
    tokenEndpoint: `${issuer}/token`,
    // No clientRegistrationEndpoint: CIMD clients only.
    clientIdMetadataDocumentEnabled: true,
    allowTokenExchangeGrant: false,
    allowPrivateUseRedirectUris: false,
    accessTokenTTL: ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTTL: REFRESH_IDLE_TTL_SECONDS,
    refreshTokenIdleTTL: REFRESH_IDLE_TTL_SECONDS,
    scopesSupported: [...OAUTH_SCOPES],
    requiredScopes: BASELINE_SCOPES,
    resourceMetadata: {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      resource_name: 'Hookbase MCP server',
    },
    tokenExchangeCallback: refreshCheck,
    onError: ({ status, code, internal }) => {
      // The library's own message, without the request: ids and reasons only.
      logEvent('oauth.error_response', { status, code, category: internal?.category, reason: internal?.reason });
    },
  });
}

// One provider per issuer per isolate: the options are configuration, not request state.
const providers = new Map<string, OAuthProvider<Env>>();

export function oauthProviderFor(env: Env, defaultHandler: DefaultHandler): OAuthProvider<Env> {
  const issuer = oauthIssuer(env);
  let provider = providers.get(issuer);
  if (!provider) {
    provider = createOAuthProvider(issuer, defaultHandler);
    providers.set(issuer, provider);
  }
  return provider;
}

export { oauthResource };
