/**
 * The whole sign-in in workerd, against wrangler.jsonc's runtime settings (including
 * global_fetch_strictly_public): authorize → consent redirect → callback → token → /mcp →
 * refresh → connection revoked → invalid_grant. The API is the fake API Worker
 * (tests-workers/fake-api-worker.mjs): API_GATEWAY is its McpGateway entrypoint, a real RPC
 * binding; client metadata documents come from fetchMock.
 */
import { SELF, env, fetchMock } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const ISSUER = 'https://mcp.test';
const RESOURCE = `${ISSUER}/mcp`;
const CLIENT_ID = 'https://client.test/oauth/client.json';
const REDIRECT_URI = 'https://client.test/callback';
const LOOPBACK_CLIENT_ID = 'https://cli.test/oauth/client.json';
// The fake API refuses consents for these two (see fake-api-worker.mjs).
const API_REFUSED_CLIENT_ID = 'https://api-refused.test/oauth/client.json';
const API_INVALID_CLIENT_ID = 'https://api-invalid.test/oauth/client.json';

const gateway = (env as unknown as { API_GATEWAY: { fetch(input: string, init?: RequestInit): Promise<Response> } }).API_GATEWAY;
const control = async (path: string, body?: unknown) =>
  (await gateway.fetch(`https://api.test/__test/${path}`, body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body) })).json() as Promise<any>;

function serveClientDocuments() {
  const doc = (clientId: string, redirectUris: string[]) =>
    JSON.stringify({
      client_id: clientId,
      client_name: 'Test Client',
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  fetchMock.get('https://client.test').intercept({ path: '/oauth/client.json' }).reply(200, doc(CLIENT_ID, [REDIRECT_URI]), { headers }).persist();
  fetchMock.get('https://cli.test').intercept({ path: '/oauth/client.json' }).reply(200, doc(LOOPBACK_CLIENT_ID, ['http://127.0.0.1/callback']), { headers }).persist();
  for (const clientId of [API_REFUSED_CLIENT_ID, API_INVALID_CLIENT_ID]) {
    fetchMock.get(new URL(clientId).origin).intercept({ path: '/oauth/client.json' }).reply(200, doc(clientId, [REDIRECT_URI]), { headers }).persist();
  }
}

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  serveClientDocuments();
});

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

function authorizeUrl(params: Record<string, string | undefined>) {
  const url = new URL(`${ISSUER}/authorize`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

const get = (url: string, headers: Record<string, string> = {}) => SELF.fetch(url, { headers, redirect: 'manual' });

function cookieFrom(res: Response): string {
  const setCookie = res.headers.get('Set-Cookie') ?? '';
  const match = /(__Host-oauth-upstream-[0-9a-f]+=[^;]+)/.exec(setCookie);
  expect(match, `binding cookie in: ${setCookie}`).not.toBeNull();
  return match![1];
}

/** /authorize up to the consent redirect. */
async function startSignIn(options: { clientId?: string; redirectUri?: string; scope?: string; state?: string } = {}) {
  const { verifier, challenge } = await pkce();
  const res = await get(
    authorizeUrl({
      response_type: 'code',
      client_id: options.clientId ?? CLIENT_ID,
      redirect_uri: options.redirectUri ?? REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: options.state ?? 'client-state',
      resource: RESOURCE,
      scope: options.scope ?? 'read',
    }),
  );
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('Location')!);
  expect(`${location.origin}${location.pathname}`).toBe('https://www.test/oauth/consent');
  const consentId = location.searchParams.get('request')!;
  const consent = await control(`consent?id=${consentId}`);
  return { verifier, consentId, state: consent.state as string, cookie: cookieFrom(res), consent };
}

/** Approves on the "consent page" and follows the callback back to the client. */
async function approve(signIn: Awaited<ReturnType<typeof startSignIn>>, scopes: string[]) {
  const { code } = await control('approve', { consentId: signIn.consentId, scopes });
  return get(`${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&code=${encodeURIComponent(code)}`, { Cookie: signIn.cookie });
}

async function token(params: Record<string, string>) {
  const res = await SELF.fetch(`${ISSUER}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function signedIn(scopes: string[]) {
  const signIn = await startSignIn();
  const callback = await approve(signIn, scopes);
  expect(callback.status).toBe(302);
  const redirect = new URL(callback.headers.get('Location')!);
  const exchanged = await token({
    grant_type: 'authorization_code',
    code: redirect.searchParams.get('code')!,
    redirect_uri: REDIRECT_URI,
    client_id: CLIENT_ID,
    code_verifier: signIn.verifier,
    resource: RESOURCE,
  });
  expect(exchanged.status).toBe(200);
  return { signIn, callback, redirect, tokens: exchanged.body };
}

const mcp = (accessToken: string, method: string, params?: Record<string, unknown>, headers: Record<string, string> = {}) =>
  SELF.fetch(RESOURCE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  });

describe('OAuth sign-in in workerd', () => {
  it('runs authorize, consent, callback, token, /mcp, refresh, revoked, invalid_grant', async () => {
    const { signIn, redirect, tokens } = await signedIn(['read']);

    // The API got what the consent page shows: the client, its name from the CIMD document, the
    // exact redirect URI and the requested scope.
    expect(signIn.consent).toMatchObject({ clientId: CLIENT_ID, clientName: 'Test Client', redirectUri: REDIRECT_URI, requestedScope: 'read' });

    // Back at the client: a code, its own state, and the issuer (RFC 9207).
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('state')).toBe('client-state');
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);
    expect(redirect.searchParams.get('code')).toBeTruthy();

    // The grant id was confirmed with the API, with the connection's key.
    const connectionId = tokens.access_token.split(':')[0];
    const connection = await control(`connection?id=${connectionId}`);
    expect(connection.grantId).toBe(tokens.access_token.split(':')[1]);

    expect(tokens).toMatchObject({ token_type: 'bearer', expires_in: 3600, scope: 'read' });
    expect(tokens.refresh_token).toBeTruthy();
    // The connection key never reaches the client.
    expect(JSON.stringify(tokens)).not.toContain('whr_');

    // tools/list: the read grant's list.
    const list = await mcp(tokens.access_token, 'tools/list');
    expect(list.status).toBe(200);
    const tools: Array<{ name: string }> = (await list.json<any>()).result.tools;
    expect(tools.map((t) => t.name)).toContain('hookbase_list_sources');
    expect(tools.map((t) => t.name)).not.toContain('hookbase_create_source');
    expect(tools.map((t) => t.name)).not.toContain('hookbase_delete_source');

    // tools/call runs through the gateway for the grant's org, with the connection's key.
    const called = await mcp(tokens.access_token, 'tools/call', { name: 'hookbase_list_sources', arguments: {} });
    const result = (await called.json<any>()).result;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text).sources[0].id).toBe('src_1');
    const calls: Array<{ kind: string; path: string; authorization: string }> = await control('calls');
    const sourcesCall = calls.filter((c) => c.path.startsWith('/api/organizations/')).at(-1)!;
    expect(sourcesCall.path).toBe('/api/organizations/org-1/sources');
    expect(sourcesCall.authorization).toBe(`Bearer ${connection.apiKey}`);
    expect(calls.some((c) => c.path.includes('/auth/me'))).toBe(false);
    // R2.1: internal routes went over the `internal` RPC method, tool traffic over fetch.
    const internalCalls = calls.filter((c) => c.path.startsWith('/api/internal/'));
    expect(internalCalls.map((c) => c.path.replace(/connections\/[^/]+/, 'connections/:id'))).toEqual(
      expect.arrayContaining(['/api/internal/mcp/consents', '/api/internal/mcp/redeem', '/api/internal/mcp/connections/:id/confirm']),
    );
    expect(internalCalls.every((c) => c.kind === 'internal')).toBe(true);
    expect(sourcesCall.kind).toBe('tool');

    // Outside the grant: 403 insufficient_scope naming what's needed.
    const refused = await mcp(tokens.access_token, 'tools/call', { name: 'hookbase_create_source', arguments: { name: 'x', provider: 'github' } });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(refused.headers.get('WWW-Authenticate')).toContain('scope="read write"');
    expect(refused.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp"`);

    // Refresh while the connection is active: new tokens, rotated refresh token.
    const refreshed = await token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: CLIENT_ID });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(tokens.access_token);
    expect(refreshed.body.refresh_token).toBeTruthy();
    expect((await mcp(refreshed.body.access_token, 'tools/list')).status).toBe(200);

    // The connection is revoked in the dashboard: the next refresh is invalid_grant, and the
    // library revokes the grant with every token it issued.
    await control(`connection?id=${connectionId}`, { active: false });
    const denied = await token({ grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: CLIENT_ID });
    expect(denied.status).toBe(400);
    expect(denied.body.error).toBe('invalid_grant');
    const after = await mcp(refreshed.body.access_token, 'tools/list');
    expect(after.status).toBe(401);
    expect(after.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  it('answers HTTP 401 invalid_token mid-session once the API stops accepting the connection', async () => {
    const { tokens } = await signedIn(['read', 'write']);
    const connectionId = tokens.access_token.split(':')[0];
    await control(`connection?id=${connectionId}`, { active: false });
    const res = await mcp(tokens.access_token, 'tools/call', { name: 'hookbase_list_sources', arguments: {} });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    // revokeGrant ran: the token is gone too.
    expect((await mcp(tokens.access_token, 'tools/list')).status).toBe(401);
  });

  it('runs MCP Events on a read grant: initialize, list, subscribe, refresh, unsubscribe', async () => {
    const { tokens } = await signedIn(['read']);
    const connection = await control(`connection?id=${tokens.access_token.split(':')[0]}`);

    const init = await (await mcp(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18' })).json<any>();
    expect(init.result.capabilities.events).toEqual({});
    expect(init.result.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/events': {} });

    const listed = await (await mcp(tokens.access_token, 'events/list')).json<any>();
    expect(listed.result.events.map((e: { name: string }) => e.name)).toEqual(['source.github']);

    const params = {
      name: 'source.github',
      delivery: { mode: 'webhook', url: 'https://receiver.test/hook', secret: `whsec_${btoa('x'.repeat(32))}` },
      cursor: null,
    };
    const sep = { 'Mcp-Name': 'source.github' };
    const first = await (await mcp(tokens.access_token, 'events/subscribe', params, sep)).json<any>();
    expect(first.result).toEqual({
      resultType: 'complete',
      id: 'sub_00000000000000000000000000000001',
      refreshBefore: '2026-12-10T21:36:00.000Z',
      cursor: null,
      truncated: false,
    });
    const refreshed = await (await mcp(tokens.access_token, 'events/subscribe', params, sep)).json<any>();
    expect(refreshed.result.deliveryStatus).toMatchObject({ active: true });

    // Every events call went over the gateway's fetch with the connection's key.
    const calls: Array<{ kind: string; path: string; authorization: string }> = await control('calls');
    const eventCalls = calls.filter((c) => c.path.includes('/mcp-events'));
    expect(eventCalls.map((c) => c.path)).toEqual([
      '/api/organizations/org-1/mcp-events',
      '/api/organizations/org-1/mcp-events/subscriptions',
      '/api/organizations/org-1/mcp-events/subscriptions',
    ]);
    expect(eventCalls.every((c) => c.kind === 'tool' && c.authorization === `Bearer ${connection.apiKey}`)).toBe(true);

    // A mismatched routing header is refused before the API is called: Mcp-Name naming another
    // event, or Mcp-Method naming another method.
    const mismatch = await mcp(tokens.access_token, 'events/unsubscribe', params, { 'Mcp-Name': 'source.other' });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json<any>()).error.code).toBe(-32020);
    const wrongMethod = await mcp(tokens.access_token, 'events/subscribe', params, { ...sep, 'Mcp-Method': 'events/list' });
    expect(wrongMethod.status).toBe(400);
    expect((await wrongMethod.json<any>()).error.code).toBe(-32020);
    const sent: Array<{ path: string }> = await control('calls');
    expect(sent.filter((c) => c.path.includes('/mcp-events'))).toHaveLength(eventCalls.length);

    const stopped = await (await mcp(tokens.access_token, 'events/unsubscribe', params, sep)).json<any>();
    expect(stopped.result).toEqual({ resultType: 'complete' });
    const again = await (await mcp(tokens.access_token, 'events/unsubscribe', params, sep)).json<any>();
    expect(again.error).toMatchObject({ code: -32023, data: { kind: 'subscription' } });
    // ChatGPT (no Mcp-Name) gets an idempotent unsubscribe.
    const chatgpt = await (await mcp(tokens.access_token, 'events/unsubscribe', params)).json<any>();
    expect(chatgpt.result).toEqual({ resultType: 'complete' });

    // A receiver that fails the endpoint check with an HTTP status: the API names the status's
    // class, and each profile gets its own code.
    for (const [status, reason] of [['503', 'http_5xx'], ['404', 'http_4xx']]) {
      const failing = { ...params, delivery: { ...params.delivery, url: `https://receiver.test/answers-${status}` } };
      const refusedSep = await (await mcp(tokens.access_token, 'events/subscribe', failing, sep)).json<any>();
      expect(refusedSep.error).toMatchObject({ code: -32027, data: { reason } });
      const refusedChatgpt = await (await mcp(tokens.access_token, 'events/subscribe', failing)).json<any>();
      expect(refusedChatgpt.error).toMatchObject({ code: -32015, data: { reason } });
    }
  });

  it('lists write tools for a write grant and every tool for a delete grant', async () => {
    const write = await signedIn(['read', 'write']);
    const writeTools: string[] = (await (await mcp(write.tokens.access_token, 'tools/list')).json<any>()).result.tools.map((t: any) => t.name);
    expect(writeTools).toContain('hookbase_create_source');
    expect(writeTools).not.toContain('hookbase_delete_source');
    // Rotating a secret needs delete on an OAuth connection.
    expect(writeTools).not.toContain('hookbase_rotate_source_secret');
    expect(write.tokens.scope).toBe('read write');

    const all = await signedIn(['read', 'write', 'delete']);
    const allTools: string[] = (await (await mcp(all.tokens.access_token, 'tools/list')).json<any>()).result.tools.map((t: any) => t.name);
    expect(allTools).toContain('hookbase_delete_source');
    expect(allTools).toContain('hookbase_rotate_source_secret');
    // Credential management is never offered to an OAuth connection.
    expect(allTools).not.toContain('hookbase_delete_api_key');
    expect(allTools).not.toContain('hookbase_create_api_key');
    expect(all.tokens.scope).toBe('read write delete');
  });

  it('sends a denial back to the client as access_denied, with state and iss', async () => {
    const signIn = await startSignIn({ state: 'deny-state' });
    const res = await get(`${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&error=access_denied`, { Cookie: signIn.cookie });
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.get('Location')!);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('state')).toBe('deny-state');
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);
    expect(redirect.searchParams.get('code')).toBeNull();
  });

  it('refuses a callback from another browser (no binding cookie) with a page, not a redirect', async () => {
    const signIn = await startSignIn();
    const { code } = await control('approve', { consentId: signIn.consentId, scopes: ['read'] });
    const res = await get(`${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&code=${encodeURIComponent(code)}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Type')).toContain('text/html');
    // The state is still usable from the right browser.
    const ok = await get(`${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&code=${encodeURIComponent(code)}`, { Cookie: signIn.cookie });
    expect(ok.status).toBe(302);
  });

  it('uses a state once', async () => {
    const signIn = await startSignIn();
    const { code } = await control('approve', { consentId: signIn.consentId, scopes: ['read'] });
    const callback = `${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&code=${encodeURIComponent(code)}`;
    expect((await get(callback, { Cookie: signIn.cookie })).status).toBe(302);
    const replay = await get(callback, { Cookie: signIn.cookie });
    expect(replay.status).toBe(400);
    expect(replay.headers.get('Location')).toBeNull();
  });

  it('shows a plain page when the approval code is wrong, never redirecting with or printing a key', async () => {
    const signIn = await startSignIn();
    await control('approve', { consentId: signIn.consentId, scopes: ['read'] });
    const res = await get(`${ISSUER}/oauth/callback?state=${encodeURIComponent(signIn.state)}&code=wrong-code`, { Cookie: signIn.cookie });
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    const html = await res.text();
    expect(html).not.toContain('whr_');
    expect(html).not.toContain(signIn.state);
    // The binding cookie is cleared even on failure.
    expect(res.headers.get('Set-Cookie') ?? '').toMatch(/__Host-oauth-upstream-[0-9a-f]+=;.*Max-Age=0/);
  });

  it('revokes the grant and shows a page when the API cannot confirm it', async () => {
    await control('fail-confirm', { fail: true });
    try {
      const signIn = await startSignIn();
      const res = await approve(signIn, ['read']);
      expect(res.status).toBe(502);
      expect(res.headers.get('Location')).toBeNull();
      expect(await res.text()).not.toContain('whr_');
      // The connection was created, but its grant is gone.
      const connection = await control('last-connection');
      expect(connection.grantId).toBeUndefined();
      const grants = await (env as any).OAUTH_KV.list({ prefix: `grant:${connection.id}:` });
      expect(grants.keys).toEqual([]);
    } finally {
      await control('fail-confirm', { fail: false });
    }
  });

  it('accepts a loopback redirect on any port', async () => {
    const signIn = await startSignIn({ clientId: LOOPBACK_CLIENT_ID, redirectUri: 'http://127.0.0.1:53682/callback' });
    expect(signIn.consent.redirectUri).toBe('http://127.0.0.1:53682/callback');
    const res = await approve(signIn, ['read']);
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.get('Location')!);
    expect(`${redirect.origin}${redirect.pathname}`).toBe('http://127.0.0.1:53682/callback');
  });

  it('refuses a redirect URI the client did not register, without redirecting', async () => {
    const { challenge } = await pkce();
    const res = await get(
      authorizeUrl({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: 'https://evil.test/callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
  });

  it('answers invalid_target for another resource', async () => {
    const { challenge } = await pkce();
    const res = await get(
      authorizeUrl({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: 'https://other.test/mcp' }),
    );
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.get('Location')!);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('error')).toBe('invalid_target');
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);

    // And at the token endpoint.
    const signIn = await startSignIn();
    const callback = await approve(signIn, ['read']);
    const code = new URL(callback.headers.get('Location')!).searchParams.get('code')!;
    const exchanged = await token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: CLIENT_ID, code_verifier: signIn.verifier, resource: 'https://other.test/mcp' });
    expect(exchanged.status).toBe(400);
    expect(exchanged.body.error).toBe('invalid_target');
  });

  it('requires S256 PKCE', async () => {
    const res = await get(authorizeUrl({ response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, state: 's', resource: RESOURCE }));
    expect(res.status).toBe(302);
    const redirect = new URL(res.headers.get('Location')!);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('error')).toBe('invalid_request');
  });

  it('refuses a client id that is not a metadata document URL', async () => {
    const { challenge } = await pkce();
    const res = await get(authorizeUrl({ response_type: 'code', client_id: 'plain-client', redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }));
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
  });

  it('refuses a client id on a Hookbase domain with a page, fetching nothing (R2.3)', async () => {
    const { challenge } = await pkce();
    for (const clientId of [
      'https://hookbase.app/oauth/client.json',
      'https://www.hookbase.app/oauth/client.json',
      'https://MCP.HOOKBASE.APP./oauth/client.json',
      'https://api.hookbase.app:443/oauth/client.json',
      // The workers.dev account subdomain a staging deploy derives from its own URLs is covered
      // in tests/oauth-config.test.ts (this suite's URLs are not on workers.dev).
    ]) {
      const res = await get(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }));
      expect(res.status, clientId).toBe(400);
      expect(res.headers.get('Location')).toBeNull();
      expect(await res.text()).toContain('Hookbase domain');
    }
    // fetchMock refuses unknown hosts; a fetch would have shown the "could not be verified" page
    // instead. A look-alike host is not ours and goes on to the ordinary document check.
    const lookalike = await get(authorizeUrl({ response_type: 'code', client_id: 'https://nothookbase.app/oauth/client.json', redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }));
    expect(lookalike.status).toBe(400);
    expect(await lookalike.text()).not.toContain('Hookbase domain');
  });

  it('shows the unsupported-app page when the API refuses the client id as invalid_client', async () => {
    const { challenge } = await pkce();
    const start = (clientId: string) =>
      get(authorizeUrl({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }));

    const refused = await start(API_REFUSED_CLIENT_ID);
    expect(refused.status).toBe(400);
    expect(refused.headers.get('Location')).toBeNull();
    const page = await refused.text();
    expect(page).toContain('This app is not supported');
    expect(page).not.toContain('Sign-in is unavailable');

    // Any other refusal from the API is still the generic page.
    const other = await start(API_INVALID_CLIENT_ID);
    expect(other.status).toBe(503);
    expect(await other.text()).toContain('Sign-in is unavailable');
  });

  it('fetches the client metadata document once per /authorize', async () => {
    let fetched = 0;
    const countedId = 'https://count.test/oauth/client.json';
    fetchMock
      .get('https://count.test')
      .intercept({ path: '/oauth/client.json' })
      .reply(() => {
        fetched++;
        return {
          statusCode: 200,
          data: JSON.stringify({
            client_id: countedId,
            client_name: 'Counted',
            redirect_uris: [REDIRECT_URI],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
          responseOptions: { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
        };
      })
      .persist();
    const { challenge } = await pkce();
    const res = await get(authorizeUrl({ response_type: 'code', client_id: countedId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: RESOURCE }));
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location')!).pathname).toBe('/oauth/consent');
    expect(fetched).toBe(1);
    // And the name it read went to the consent.
    const consentId = new URL(res.headers.get('Location')!).searchParams.get('request');
    expect((await control(`consent?id=${consentId}`)).clientName).toBe('Counted');
  });

  it('advertises CIMD, which needs global_fetch_strictly_public at runtime', async () => {
    const meta = await (await SELF.fetch(`${ISSUER}/.well-known/oauth-authorization-server`)).json<any>();
    expect(meta.client_id_metadata_document_supported).toBe(true);
    expect(meta.registration_endpoint).toBeUndefined();
    expect(meta.scopes_supported).toEqual(['read', 'write', 'delete']);
    const prm = await (await SELF.fetch(`${ISSUER}/.well-known/oauth-protected-resource/mcp`)).json<any>();
    expect(prm.scopes_supported).toEqual(['read']);
  });

  it('keeps the API-key path on the API binding, never the global fetch (R2.5)', async () => {
    // fetchMock has no interceptor for api.test and refuses the network, so a global fetch fails.
    const key = 'whr_api_key_path';
    const list = await SELF.fetch(RESOURCE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(list.status).toBe(200);
    expect((await list.json<any>()).result.tools.length).toBeGreaterThan(100);

    const called = await SELF.fetch(`${ISSUER}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, 'cf-connecting-ip': '203.0.113.9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hookbase_list_sources', arguments: {} } }),
    });
    expect(called.status).toBe(200);
    const result = (await called.json<any>()).result;
    expect(result.isError, result.content[0].text).toBe(false);
    const calls: Array<{ kind: string; path: string; authorization: string; ip: string | null }> = await control('calls');
    const mine = calls.filter((c) => c.authorization === `Bearer ${key}`);
    expect(mine.map((c) => c.path)).toEqual(['/api/auth/me', '/api/organizations/org-9/sources']);
    expect(mine.every((c) => c.kind === 'api' && c.ip === '203.0.113.9')).toBe(true);
  });
});
