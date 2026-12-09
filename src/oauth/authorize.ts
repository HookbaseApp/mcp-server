/**
 * GET /authorize: the start of the sign-in (plan, Flow step 1).
 *
 * 1. A client id hosted on our own domains is refused before anything is fetched (CONTRACT.md
 *    R2.3). parseAuthRequest() then checks the client's CIMD document, the exact redirect URI
 *    (loopback on any port), the `resource` (RFC 8707) and PKCE; we also require S256 PKCE of
 *    every client. The document is fetched once per request (withClientMemo).
 * 2. beginUpstream() saves the request server-side and binds the flow to this browser with a
 *    `__Host-` cookie (HttpOnly, Secure, SameSite=Lax, 10 minutes, single use). Its `state` is the
 *    only handle on the saved request.
 * 3. The API records a consent (through the gateway) and returns its id. We keep consentId
 *    under sha256(state) in OAUTH_KV for the callback, which receives only `state` and `code`.
 * 4. Redirect to the www consent page, which signs the user in and asks.
 *
 * The browser holds only the consent id, the state and the binding cookie.
 */

import { AuthorizationError, CimdFetchError, authorizationErrorRedirect } from '@cloudflare/workers-oauth-provider';
import type { AuthRequest, ClientInfo, OAuthHelpers } from '@cloudflare/workers-oauth-provider';

import { frontendUrl, URL_VARS, type Env } from './env.js';
import { gatewayFor, GatewayError } from './gateway.js';
import { checkBrowserRateLimit } from './ratelimit.js';
import { errorPage } from './pages.js';
import { logEvent } from './log.js';

/** Same lifetime as the library's upstream transaction (and the API's consent). */
export const CONSENT_TTL_SECONDS = 600;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** OAUTH_KV key holding the consent id for a flow's state. Only the state's hash is stored. */
export async function consentKeyForState(state: string): Promise<string> {
  return `hookbase-consent:${await sha256Hex(state)}`;
}

/** CIMD only at launch: the client id must be an https URL with a path (the library checks the rest). */
function isCimdClientId(clientId: string): boolean {
  try {
    const url = new URL(clientId);
    return url.protocol === 'https:' && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function hostOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    return null;
  }
}

/**
 * The domains we serve: hookbase.app, plus the `<account>.workers.dev` subdomain of any of this
 * deploy's own URLs (issuer, website, API) that is on workers.dev. A staging deploy protects its
 * account subdomain that way without the name appearing in source.
 */
export function ownDomains(env: Env): string[] {
  const own = new Set(['hookbase.app']);
  for (const name of URL_VARS) {
    const host = hostOf(env[name]);
    if (!host?.endsWith('.workers.dev')) continue;
    const labels = host.split('.');
    if (labels.length >= 3) own.add(labels.slice(-3).join('.'));
  }
  return [...own];
}

/**
 * Whether a client id is a URL on a domain we serve (ownDomains). Our own hosts never publish
 * client metadata documents; one there would be a document someone managed to plant, or a way to
 * make this Worker fetch our own services, so it is refused before anything is fetched
 * (CONTRACT.md R2.3).
 */
export function isOwnDomainClientId(clientId: string, env: Env): boolean {
  const host = hostOf(clientId);
  return !!host && ownDomains(env).some((own) => host === own || host.endsWith(`.${own}`));
}

/**
 * The helpers with lookupClient() memoized for one request. parseAuthRequest() looks the client
 * up through `this.lookupClient`, which fetches its CIMD document (the library's Cache API copy
 * only helps when the document allows caching), so the client name read after it would fetch the
 * document a second time. Calling both through this object reuses the first answer.
 */
export function withClientMemo(oauth: OAuthHelpers): OAuthHelpers {
  const seen = new Map<string, Promise<ClientInfo | null>>();
  const memo = Object.create(oauth) as OAuthHelpers;
  memo.lookupClient = (clientId: string) => {
    let found = seen.get(clientId);
    if (!found) {
      found = oauth.lookupClient(clientId);
      seen.set(clientId, found);
    }
    return found;
  };
  return memo;
}

/** A parseAuthRequest() failure as the response: redirect only when the library says it's safe. */
export function authorizationFailure(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) {
      return new Response(null, {
        status: 302,
        headers: { Location: error.redirectTo, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
      });
    }
    return errorPage(400, 'This sign-in request is not valid', error.description);
  }
  if (error instanceof CimdFetchError) {
    logEvent('oauth.cimd_fetch_failed', { clientId: error.metadataUrl, detail: error.detail });
    return errorPage(400, 'This app could not be verified', "Hookbase couldn't read the app's client metadata document.");
  }
  throw error;
}

export async function handleAuthorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET' } });
  }
  const limited = await checkBrowserRateLimit(env, request);
  if (limited) return limited;

  const ownDomain = () =>
    errorPage(400, 'This app is not supported', 'Its client id is on a Hookbase domain, which never hosts client metadata documents.');
  if (isOwnDomainClientId(new URL(request.url).searchParams.get('client_id') ?? '', env)) return ownDomain();

  const helpers = withClientMemo(oauth);
  let authRequest: AuthRequest;
  try {
    authRequest = await helpers.parseAuthRequest(request);
  } catch (error) {
    return authorizationFailure(error);
  }

  if (isOwnDomainClientId(authRequest.clientId, env)) return ownDomain();
  if (!isCimdClientId(authRequest.clientId)) {
    return errorPage(400, 'This app is not supported', 'Hookbase accepts apps that publish a client metadata document (an https client_id).');
  }
  // The redirect URI is validated now, so refusing over PKCE can go back to the client.
  if (authRequest.codeChallengeMethod !== 'S256' || !authRequest.codeChallenge) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: authorizationErrorRedirect(authRequest, 'invalid_request', 'PKCE with code_challenge_method=S256 is required'),
        'Cache-Control': 'no-store',
      },
    });
  }

  const gateway = gatewayFor(env);
  const kv = env.OAUTH_KV;
  if (!gateway || !kv) {
    logEvent('oauth.misconfigured', { gateway: !!gateway, kv: !!kv });
    return errorPage(503, 'Sign-in is unavailable', 'Hookbase sign-in is not configured on this server.');
  }

  let clientName: string | undefined;
  try {
    clientName = (await helpers.lookupClient(authRequest.clientId))?.clientName?.trim() || undefined;
  } catch (error) {
    return authorizationFailure(error);
  }

  const { state, headers } = await oauth.beginUpstream(authRequest);

  let consentId: string;
  try {
    const requestedScope = authRequest.scope.join(' ');
    ({ consentId } = await gateway.createConsent({
      clientId: authRequest.clientId,
      ...(clientName ? { clientName } : {}),
      redirectUri: authRequest.redirectUri,
      ...(requestedScope ? { requestedScope } : {}),
      state,
    }));
  } catch (error) {
    // The saved request expires on its own; no cookie was sent for it.
    logEvent('oauth.consent_create_failed', gatewayErrorFields(error));
    // The API runs its own client id check (its list of our domains can be wider than ours); its
    // refusal is the same answer as the local check, not an outage.
    if (error instanceof GatewayError && error.status >= 400 && error.status < 500 && error.code === 'invalid_client') {
      return ownDomain();
    }
    return errorPage(503, 'Sign-in is unavailable', 'Hookbase could not start the sign-in. Try again in a minute.');
  }

  await kv.put(await consentKeyForState(state), consentId, { expirationTtl: CONSENT_TTL_SECONDS });

  const frontend = frontendUrl(env);
  headers.set('Location', `${frontend}/oauth/consent?request=${encodeURIComponent(consentId)}`);
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('Cache-Control', 'no-store');
  return new Response(null, { status: 302, headers });
}

export function gatewayErrorFields(error: unknown): Record<string, unknown> {
  if (error instanceof GatewayError) return { status: error.status, code: error.code };
  return { error: error instanceof Error ? error.name : 'unknown' };
}
