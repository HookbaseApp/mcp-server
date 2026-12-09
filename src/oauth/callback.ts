/**
 * GET /oauth/callback: where the www consent page sends the browser back (plan, Flow step 4).
 *
 *   ?state=<state>&code=<one-time approval code>   after Allow
 *   ?state=<state>&error=access_denied             after Deny
 *
 * 1. finishUpstream() checks the binding cookie and consumes the single-use state, returning the
 *    original authorization request (validated client, redirect URI, PKCE, resource).
 * 2. Deny: redirect to the client with error=access_denied (state and iss included).
 * 3. Allow: redeem(consentId, state, code) through the gateway. The API consumes the approval
 *    and creates the connection and its `mcp` key in one transaction; the raw key comes back here
 *    only, and goes straight into the grant's encrypted props.
 * 4. completeAuthorization() with userId = connectionId and the granted scopes, then confirm the
 *    grant id with the API, then redirect to the client with code, state and iss.
 *
 * Any failure after the state is consumed shows a plain page: the client's redirect is never used
 * for anything but a real code or access_denied, and no key, code or state is logged.
 */

import { AuthorizationError, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import type { OAuthHelpers, ResumedUpstream } from '@cloudflare/workers-oauth-provider';

import { libraryTokenIds, type Env, type OAuthProps } from './env.js';
import { gatewayFor, GatewayError, type RedeemedConnection } from './gateway.js';
import { checkBrowserRateLimit } from './ratelimit.js';
import { errorPage } from './pages.js';
import { consentKeyForState, gatewayErrorFields } from './authorize.js';
import { logEvent } from './log.js';
import { OAUTH_SCOPES } from './scopes.js';

export async function handleCallback(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  }
  const limited = await checkBrowserRateLimit(env, request);
  if (limited) return limited;

  const kv = env.OAUTH_KV;
  const gateway = gatewayFor(env);
  if (!kv || !gateway) {
    logEvent('oauth.misconfigured', { gateway: !!gateway, kv: !!kv });
    return errorPage(503, 'Sign-in is unavailable', 'Hookbase sign-in is not configured on this server.');
  }

  let resumed: ResumedUpstream;
  try {
    resumed = await oauth.finishUpstream(request);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return errorPage(400, 'This sign-in link has expired', error.description);
    }
    throw error;
  }
  // From here on, every response carries resumed.headers: they clear the binding cookie.
  const headers = resumed.headers;
  headers.set('Referrer-Policy', 'no-referrer');

  const params = new URL(request.url).searchParams;
  const state = params.get('state') ?? '';
  const stateKey = await consentKeyForState(state);
  const consentId = await kv.get(stateKey);
  if (consentId) await kv.delete(stateKey);

  if (params.has('error')) {
    // The only error www sends is access_denied; anything else is answered the same way.
    headers.set('Location', authorizationErrorRedirect(resumed.request, 'access_denied', 'The request was declined'));
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers });
  }

  const code = params.get('code');
  if (!consentId || !code) {
    logEvent('oauth.callback_incomplete', { consent: !!consentId, code: !!code });
    return errorPage(400, 'This sign-in link has expired', 'The approval could not be matched to this sign-in.', headers);
  }

  let connection: RedeemedConnection;
  try {
    connection = await gateway.redeem({ consentId, state, code });
  } catch (error) {
    logEvent('oauth.redeem_failed', gatewayErrorFields(error));
    const clientError = error instanceof GatewayError && error.status >= 400 && error.status < 500;
    return clientError
      ? errorPage(400, 'This approval is no longer valid', 'It was already used or has expired.', headers)
      : errorPage(502, 'Sign-in could not be completed', 'Hookbase could not finish connecting. Try again in a minute.', headers);
  }
  // The connection id becomes the library's user id, which its tokens carry colon-separated.
  // Only scopes this server defines are granted; a connection must at least read.
  const scopes = OAUTH_SCOPES.filter((scope) => connection.scopes.includes(scope));
  if (!connection.connectionId || connection.connectionId.includes(':') || !scopes.includes('read')) {
    logEvent('oauth.bad_connection', { connectionId: connection.connectionId }, 'error');
    return errorPage(502, 'Sign-in could not be completed', 'Hookbase returned an unexpected response.', headers);
  }

  const props: OAuthProps = {
    connectionId: connection.connectionId,
    orgId: connection.orgId,
    orgSlug: connection.orgSlug,
    scopes,
    upstreamKey: connection.apiKey,
  };
  const { redirectTo } = await oauth.completeAuthorization({
    request: resumed.request,
    // One grant per connection: the user id is the connection, so listing and revoking a
    // connection's grants is a lookup by user id.
    userId: connection.connectionId,
    metadata: { orgId: connection.orgId },
    scope: scopes,
    props,
    // Explicit: every completion creates a new connection, so there is nothing earlier to revoke.
    revokeExistingGrants: false,
  });

  // completeAuthorization() returns only the redirect. The grant id is inside the code it carries
  // (`userId:grantId:secret`), read here rather than by listing the user's grants: a KV list is
  // eventually consistent and may not show a grant written a moment ago.
  let ids: { userId: string; grantId: string } | null = null;
  try {
    ids = libraryTokenIds(new URL(redirectTo).searchParams.get('code') ?? '');
  } catch {
    ids = null;
  }
  if (!ids || ids.userId !== connection.connectionId) {
    logEvent('oauth.grant_missing', { connectionId: connection.connectionId }, 'error');
    return errorPage(500, 'Sign-in could not be completed', 'Hookbase could not record this connection.', headers);
  }
  const grant = { id: ids.grantId };

  try {
    await gateway.confirm(connection.connectionId, grant.id, connection.apiKey);
  } catch (error) {
    // An unconfirmed connection is swept (revoked) after 15 minutes; don't hand out a grant that
    // is about to stop working.
    logEvent('oauth.confirm_failed', { connectionId: connection.connectionId, ...gatewayErrorFields(error) });
    await oauth.revokeGrant(grant.id, connection.connectionId);
    return errorPage(502, 'Sign-in could not be completed', 'Hookbase could not finish connecting. Try again in a minute.', headers);
  }

  logEvent('oauth.connected', { connectionId: connection.connectionId, orgId: connection.orgId, scopes }, 'info');
  headers.set('Location', redirectTo);
  headers.set('Cache-Control', 'no-store');
  return new Response(null, { status: 302, headers });
}
