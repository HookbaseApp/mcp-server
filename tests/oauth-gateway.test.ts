import { describe, it, expect } from 'vitest';
import { OAuthError } from '@cloudflare/workers-oauth-provider';
import { GatewayError, McpGatewayClient, toolRequestAllowed } from '../src/oauth/gateway.js';
import { refreshCheck } from '../src/oauth/provider.js';
import type { Env } from '../src/oauth/env.js';
import { json, scriptedBinding } from './helpers/oauth-env.js';

const API = 'https://api.hookbase.app';
const KEY = 'whr_secret_connection_key';

const redeemed = { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'acme', userId: 'user-1', scopes: ['read'], apiKey: KEY };

describe('McpGatewayClient', () => {
  it('creates a consent', async () => {
    const binding = scriptedBinding(() => json({ consentId: 'consent-1', expiresAt: '2026-12-08T00:10:00Z' }, 201));
    const client = new McpGatewayClient(binding, `${API}/`);
    const input = { clientId: 'https://client.test/cimd', clientName: 'Client', redirectUri: 'https://client.test/cb', requestedScope: 'read', state: 'st' };
    expect(await client.createConsent(input)).toEqual({ consentId: 'consent-1', expiresAt: '2026-12-08T00:10:00Z' });
    expect(binding.calls[0]).toMatchObject({ method: 'POST', url: `${API}/api/internal/mcp/consents`, authorization: null, via: 'internal' });
    expect(JSON.parse(binding.calls[0].body)).toEqual(input);
  });

  it('redeems, and checks the shape it gets back', async () => {
    const client = new McpGatewayClient(scriptedBinding(() => json(redeemed)), API);
    expect(await client.redeem({ consentId: 'c', state: 's', code: 'k' })).toEqual(redeemed);

    for (const bad of [{ ...redeemed, apiKey: 'sk_live_x' }, { ...redeemed, scopes: 'read' }, { ...redeemed, connectionId: 1 }]) {
      const err = await new McpGatewayClient(scriptedBinding(() => json(bad)), API).redeem({ consentId: 'c', state: 's', code: 'k' }).catch((e) => e);
      expect(err).toBeInstanceOf(GatewayError);
      expect(err.status).toBe(502);
      expect(String(err.message)).not.toContain('sk_live_x');
    }
  });

  it('reports the API\'s error code, never its body', async () => {
    const client = new McpGatewayClient(scriptedBinding(() => json({ error: 'invalid_grant' }, 400)), API);
    const err = await client.redeem({ consentId: 'c', state: 's', code: 'k' }).catch((e) => e);
    expect(err).toMatchObject({ status: 400, code: 'invalid_grant' });

    const conflict = await new McpGatewayClient(scriptedBinding(() => json({ error: 'Consent not approved', code: 'NOT_APPROVED' }, 409)), API)
      .redeem({ consentId: 'c', state: 's', code: 'k' })
      .catch((e) => e);
    expect(conflict).toMatchObject({ status: 409, code: 'NOT_APPROVED' });
  });

  it('confirms with the connection key', async () => {
    const binding = scriptedBinding(() => new Response(null, { status: 204 }));
    await new McpGatewayClient(binding, API).confirm('conn-1', 'grant-1', KEY);
    expect(binding.calls[0]).toMatchObject({ url: `${API}/api/internal/mcp/connections/conn-1/confirm`, authorization: `Bearer ${KEY}`, via: 'internal' });
    expect(JSON.parse(binding.calls[0].body)).toEqual({ grantId: 'grant-1' });
  });

  it('reaches every internal route only through the internal RPC method (R2.1)', async () => {
    const binding = scriptedBinding((req, url) => {
      if (url.pathname.endsWith('/consents')) return json({ consentId: 'c1', expiresAt: '' }, 201);
      if (url.pathname.endsWith('/redeem')) return json(redeemed);
      if (url.pathname.endsWith('/confirm')) return new Response(null, { status: 204 });
      return json({ active: true, scopes: ['read'] });
    });
    const client = new McpGatewayClient(binding, API);
    await client.createConsent({ clientId: 'https://c.test/m', redirectUri: 'https://c.test/cb', state: 's' });
    await client.redeem({ consentId: 'c1', state: 's', code: 'k' });
    await client.confirm('conn-1', 'grant-1', KEY);
    expect(await client.status('conn-1', KEY)).toEqual({ state: 'active', scopes: ['read'] });
    expect(binding.calls.map((c) => `${c.via} ${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'internal POST /api/internal/mcp/consents',
      'internal POST /api/internal/mcp/redeem',
      'internal POST /api/internal/mcp/connections/conn-1/confirm',
      'internal GET /api/internal/mcp/connections/conn-1/status',
    ]);
    expect(binding.calls[3].body).toBe('');

    // Tool traffic stays on fetch.
    await client.toolFetch({ routes: ['GET /sources'], orgId: 'org-1' })(`${API}/api/organizations/org-1/sources`);
    expect(binding.calls[4]).toMatchObject({ via: 'fetch', method: 'GET' });
  });

  it('maps every status answer', async () => {
    const status = (res: () => Response | Promise<Response>, timeoutMs?: number) =>
      new McpGatewayClient(scriptedBinding(res), API).status('conn-1', KEY, timeoutMs);
    expect(await status(() => json({ active: true, scopes: ['read', 'write'] }))).toEqual({ state: 'active', scopes: ['read', 'write'] });
    expect(await status(() => json({ active: false, reason: 'revoked' }))).toEqual({ state: 'inactive', reason: 'revoked' });
    expect(await status(() => json({ error: 'Unauthorized' }, 401))).toEqual({ state: 'inactive', reason: 'unauthorized' });
    expect(await status(() => json({ error: 'boom' }, 500))).toEqual({ state: 'unavailable' });
    expect(await status(() => json({ error: 'Not found' }, 404))).toEqual({ state: 'unavailable' });
    expect(await status(() => new Response('not json'))).toEqual({ state: 'unavailable' });
    expect(await status(() => Promise.reject(new TypeError('network')))).toEqual({ state: 'unavailable' });
    // Never answers: the timeout gives up.
    const started = Date.now();
    expect(await status(() => new Promise<Response>(() => {}), 50)).toEqual({ state: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('sends a tool\'s requests over the binding', async () => {
    const binding = scriptedBinding(() => json({ ok: true }));
    const send = new McpGatewayClient(binding, API).toolFetch({ routes: ['GET /sources'], orgId: 'org-1' });
    await send(`${API}/api/organizations/org-1/sources?page=2`, { method: 'GET', headers: { Authorization: `Bearer ${KEY}` } });
    expect(binding.calls[0]).toMatchObject({ method: 'GET', url: `${API}/api/organizations/org-1/sources?page=2`, authorization: `Bearer ${KEY}` });
  });

  it('refuses, before sending anything, a request outside the calling tool\'s routes', async () => {
    const binding = scriptedBinding(() => json({ ok: true }));
    const scope = { routes: ['POST /schemas/:id/validate', 'GET /api/catalog/providers/:provider'], orgId: 'org-1' };
    const send = new McpGatewayClient(binding, API).toolFetch(scope);
    const org = `${API}/api/organizations/org-1`;
    const refused: Array<[string, string]> = [
      // The security review's probes: the parser drops the tabs, and Hono decodes %69 before routing.
      ['POST', `${org}/schemas/.\t./.\t./.\t./%69nternal/mcp/consents?x=/validate`],
      ['POST', `${org}/schemas/${encodeURIComponent('.\t./.\t./.\t./%69nternal/mcp/consents?x=')}/validate`],
      ['POST', `${org}/schemas/../../../internal/mcp/consents?x=/validate`],
      ['POST', `${org}/schemas/%2e%2e/%2E%2E/.%2e/internal/mcp/consents/validate`],
      ['POST', `${org}/schemas/a%2Fb/validate`],
      ['POST', `${org}/schemas/a%252Fb/validate`],
      ['POST', `${org}/schemas/..\\..\\internal/validate`],
      ['POST', `${org}/schemas/a\nb/validate`],
      ['POST', `${org}/schemas//validate`],
      ['POST', `${org}/schemas/x/validate/`],
      ['POST', `${API}/api/internal/mcp/consents`],
      ['POST', `${API}/api/%69nternal/mcp/consents`],
      // Right path, wrong method; another route; another org; another origin.
      ['GET', `${org}/schemas/s1/validate`],
      ['POST', `${org}/schemas/s1`],
      ['POST', `${API}/api/organizations/org-2/schemas/s1/validate`],
      ['POST', `https://evil.test/api/organizations/org-1/schemas/s1/validate`],
      ['POST', `https://user:pw@api.hookbase.app/api/organizations/org-1/schemas/s1/validate`],
      // A public route's :param is one segment too.
      ['GET', `${API}/api/catalog/providers/stripe/../../../internal/mcp/consents`],
      ['GET', `${API}/api/catalog/providers/a%2Fb`],
    ];
    for (const [method, url] of refused) {
      expect(toolRequestAllowed(method, url, API, scope), `${method} ${url}`).toBe(false);
      const res = await send(url, { method, headers: { Authorization: `Bearer ${KEY}` } });
      expect(res.status, url).toBe(400);
      expect((await res.json()).code).toBe('TOOL_ROUTE_REFUSED');
    }
    expect(binding.calls).toHaveLength(0);

    for (const [method, url] of [
      ['POST', `${org}/schemas/s1/validate`],
      ['POST', `${org}/schemas/my-schema.v2/validate?dryRun=true&q=..%2F`],
      ['POST', `${org}/sch%65mas/s1/validate`],
      ['GET', `${API}/api/catalog/providers/stripe`],
    ]) {
      expect(toolRequestAllowed(method, url, API, scope), `${method} ${url}`).toBe(true);
    }
  });
});

describe('refresh check (tokenExchangeCallback)', () => {
  const props = { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'acme', scopes: ['read'], upstreamKey: KEY };
  const options = (env: Partial<Env>, overrides: Record<string, unknown> = {}) =>
    ({
      grantType: 'refresh_token',
      clientId: 'https://client.test/cimd',
      subjectClientId: 'https://client.test/cimd',
      userId: 'conn-1',
      grantId: 'grant-1',
      scope: ['read'],
      requestedScope: ['read'],
      resource: 'https://mcp.test/mcp',
      props,
      env: { HOOKBASE_API_URL: API, ...env },
      ...overrides,
    }) as never;

  it('does nothing at the code exchange', async () => {
    const binding = scriptedBinding(() => json({ active: false }));
    await expect(refreshCheck(options({ API_GATEWAY: binding }, { grantType: 'authorization_code' }))).resolves.toBeUndefined();
    expect(binding.calls).toHaveLength(0);
  });

  it('lets an active connection refresh', async () => {
    const binding = scriptedBinding(() => json({ active: true, scopes: ['read'] }));
    await expect(refreshCheck(options({ API_GATEWAY: binding }))).resolves.toBeUndefined();
    expect(binding.calls[0]).toMatchObject({ url: `${API}/api/internal/mcp/connections/conn-1/status`, authorization: `Bearer ${KEY}` });
  });

  it('answers invalid_grant for an inactive connection', async () => {
    for (const res of [json({ active: false, reason: 'idle' }), json({ error: 'Unauthorized' }, 401)]) {
      const err = await refreshCheck(options({ API_GATEWAY: scriptedBinding(() => res) })).catch((e) => e);
      expect(err).toBeInstanceOf(OAuthError);
      expect(err.code).toBe('invalid_grant');
    }
  });

  it('answers temporarily_unavailable (503) when the API can\'t say, and revokes nothing', async () => {
    for (const env of [{ API_GATEWAY: scriptedBinding(() => json({}, 503)) }, {}]) {
      const err = await refreshCheck(options(env)).catch((e) => e);
      expect(err).toBeInstanceOf(OAuthError);
      expect(err.code).toBe('temporarily_unavailable');
      expect(err.statusCode).toBe(503);
    }
  });

  it('answers invalid_grant for props that are not a connection', async () => {
    const err = await refreshCheck(options({ API_GATEWAY: scriptedBinding(() => json({ active: true })) }, { props: { foo: 1 } })).catch((e) => e);
    expect(err.code).toBe('invalid_grant');
  });
});
