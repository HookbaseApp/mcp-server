/**
 * The Worker has no production URL defaults. A deploy that lacks HOOKBASE_API_URL, OAUTH_ISSUER
 * or FRONTEND_URL (a staging deploy made without its private deploy script) fails closed: every
 * OAuth route answers 503, and so do /mcp and /a2a without HOOKBASE_API_URL. Nothing is fetched
 * and no production host is handed out. The public routes keep working.
 *
 * Also: the own-domain client id refusal derives the `<account>.workers.dev` subdomain from the
 * deploy's own URLs, so staging protects itself without the name being in source. The account
 * subdomain here is made up.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker.js';
import { isOwnDomainClientId, ownDomains } from '../src/oauth/authorize.js';
import { LIMITER_BINDINGS, missingOAuthConfig, type Env } from '../src/oauth/env.js';
import { handleOAuthMcp } from '../src/oauth/mcp.js';
import { MemoryKv, json, limiter, mcpPost, rpc, scriptedBinding } from './helpers/oauth-env.js';

const HOST = 'https://mcp-staging.example-acct.workers.dev';
const STAGING_URLS = {
  HOOKBASE_API_URL: 'https://api-staging.example-acct.workers.dev',
  OAUTH_ISSUER: HOST,
  FRONTEND_URL: 'https://www-staging.example-acct.workers.dev',
};

/** env.staging as wrangler.jsonc has it: OAuth on, bindings (rate limiters too) present, no URL vars. */
function stagingWithoutScript(extra: Record<string, unknown> = {}) {
  const api = scriptedBinding(() => json({ unexpected: true }, 500));
  const gateway = scriptedBinding(() => json({ unexpected: true }, 500));
  const env = {
    OAUTH_ENABLED: 'true',
    SCOPE_CHALLENGE_STYLE: 'http403',
    OAUTH_KV: new MemoryKv(),
    API: api,
    FRONTEND: api,
    API_GATEWAY: gateway,
    MCP_CONNECTION_LIMITER: limiter(true),
    MCP_ORG_LIMITER: limiter(true),
    OAUTH_IP_LIMITER: limiter(true),
    ...extra,
  } as unknown as Env;
  return { env, api, gateway };
}

function watch() {
  const fetchSpy = vi.fn(async () => {
    throw new Error('global fetch was used');
  });
  vi.stubGlobal('fetch', fetchSpy);
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line));
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  return { fetchSpy, errors };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const fetchWorker = (request: Request, env: Env) => worker.fetch(request, env, {});
const authorize = (clientId: string) =>
  new Request(
    `${HOST}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://client.test/cb')}&code_challenge=abc&code_challenge_method=S256&state=s`,
  );

describe('a deploy without its URL vars', () => {
  it('lists what OAuth is missing', () => {
    expect(missingOAuthConfig(stagingWithoutScript().env)).toEqual(['HOOKBASE_API_URL', 'OAUTH_ISSUER', 'FRONTEND_URL']);
    expect(missingOAuthConfig(stagingWithoutScript(STAGING_URLS).env)).toEqual([]);
    expect(missingOAuthConfig(stagingWithoutScript({ ...STAGING_URLS, FRONTEND_URL: 'not a url', OAUTH_KV: undefined }).env)).toEqual([
      'FRONTEND_URL',
      'OAUTH_KV',
    ]);
  });

  it('answers every OAuth route 503, fetching nothing and naming no production host', async () => {
    const { fetchSpy, errors } = watch();
    const { env, api, gateway } = stagingWithoutScript();
    const requests = [
      authorize('https://client.test/oauth/client.json'),
      new Request(`${HOST}/oauth/callback?state=s&code=c`),
      new Request(`${HOST}/token`, { method: 'POST', body: 'grant_type=refresh_token&refresh_token=a:b:c', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
      new Request(`${HOST}/.well-known/oauth-authorization-server`),
      new Request(`${HOST}/.well-known/oauth-protected-resource/mcp`),
      mcpPost(`${HOST}/mcp`, rpc('ping')),
      mcpPost(`${HOST}/mcp`, rpc('ping'), { Authorization: 'Bearer conn:grant:secret' }),
    ];
    for (const request of requests) {
      const res = await fetchWorker(request, env);
      expect(res.status, request.url).toBe(503);
      expect(res.headers.get('Location')).toBeNull();
      const text = `${[...res.headers].join(' ')} ${await res.text()}`;
      expect(text, request.url).not.toMatch(/https?:\/\/[a-z.]*hookbase\.app/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(api.calls).toHaveLength(0);
    expect(gateway.calls).toHaveLength(0);
    expect(errors).toHaveLength(requests.length);
    for (const line of errors) {
      expect(JSON.parse(line)).toEqual({ event: 'oauth.misconfigured', missing: ['HOOKBASE_API_URL', 'OAUTH_ISSUER', 'FRONTEND_URL'] });
    }
  });

  it('answers API-key /mcp and /a2a 503 without HOOKBASE_API_URL, with OAuth on or off', async () => {
    for (const enabled of ['true', 'false']) {
      const { fetchSpy, errors } = watch();
      const { env, api } = stagingWithoutScript({ OAUTH_ENABLED: enabled });
      const auth = { Authorization: 'Bearer whr_staging_key' };
      const mcp = await fetchWorker(mcpPost(`${HOST}/mcp`, rpc('tools/call', { name: 'hookbase_list_sources', arguments: {} }), auth), env);
      expect(mcp.status).toBe(503);
      expect((await mcp.json()).error.message).toContain('HOOKBASE_API_URL');
      const a2a = await fetchWorker(mcpPost(`${HOST}/a2a`, { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: {} }, auth), env);
      expect(a2a.status).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(api.calls).toHaveLength(0);
      expect(errors.map((line) => JSON.parse(line).event)).toEqual(['config.missing', 'config.missing']);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('keeps serving the public routes', async () => {
    watch();
    const { env } = stagingWithoutScript();
    for (const path of ['/health', '/.well-known/mcp/server-card.json', '/.well-known/agent-card.json', '/robots.txt']) {
      expect((await fetchWorker(new Request(`${HOST}${path}`), env)).status, path).toBe(200);
    }
  });

  it('works once the vars are passed', async () => {
    watch();
    const { env } = stagingWithoutScript(STAGING_URLS);
    const res = await fetchWorker(new Request(`${HOST}/.well-known/oauth-authorization-server`), env);
    expect(res.status).toBe(200);
    expect((await res.json()).issuer).toBe(HOST);
  });
});

describe('a deploy without its rate limiters', () => {
  const oauthRequests = () => [
    authorize('https://client.test/oauth/client.json'),
    new Request(`${HOST}/oauth/callback?state=s&code=c`),
    new Request(`${HOST}/token`, { method: 'POST', body: 'grant_type=refresh_token&refresh_token=a:b:c', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
    new Request(`${HOST}/.well-known/oauth-authorization-server`),
    mcpPost(`${HOST}/mcp`, rpc('ping'), { Authorization: 'Bearer conn:grant:secret' }),
  ];

  it('lists each missing limiter', () => {
    for (const name of LIMITER_BINDINGS) {
      expect(missingOAuthConfig(stagingWithoutScript({ ...STAGING_URLS, [name]: undefined }).env), name).toEqual([name]);
    }
    // Something bound under the name that is not a limiter counts as missing too.
    expect(missingOAuthConfig(stagingWithoutScript({ ...STAGING_URLS, MCP_ORG_LIMITER: {} }).env)).toEqual(['MCP_ORG_LIMITER']);
  });

  it('answers every OAuth route 503 oauth.misconfigured when any limiter is missing, touching nothing', async () => {
    for (const name of LIMITER_BINDINGS) {
      const { fetchSpy, errors } = watch();
      const kv = new MemoryKv();
      const { env, api, gateway } = stagingWithoutScript({ ...STAGING_URLS, OAUTH_KV: kv, [name]: undefined });
      const requests = oauthRequests();
      for (const request of requests) {
        const res = await fetchWorker(request, env);
        expect(res.status, `${name} ${request.url}`).toBe(503);
        expect(res.headers.get('Location')).toBeNull();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(api.calls).toHaveLength(0);
      expect(gateway.calls).toHaveLength(0);
      expect(kv.reads).toBe(0);
      expect(errors.map((line) => JSON.parse(line))).toEqual(requests.map(() => ({ event: 'oauth.misconfigured', missing: [name] })));
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it('keeps API-key sessions working, with OAuth on or off', async () => {
    for (const enabled of ['true', 'false']) {
      const { env, api } = stagingWithoutScript({
        ...STAGING_URLS,
        OAUTH_ENABLED: enabled,
        MCP_CONNECTION_LIMITER: undefined,
        MCP_ORG_LIMITER: undefined,
        OAUTH_IP_LIMITER: undefined,
      });
      const res = await fetchWorker(mcpPost(`${HOST}/mcp`, rpc('tools/list'), { Authorization: 'Bearer whr_staging_key' }), env);
      expect(res.status, enabled).toBe(200);
      expect((await res.json()).result.tools.length).toBeGreaterThan(0);
      expect(api.calls).toHaveLength(0);
    }
  });

  it('never lets a request through when a bound limiter errors: the request fails before any work', async () => {
    const broken = { limit: async () => { throw new Error('limiter unavailable'); } };
    const { env, api, gateway } = stagingWithoutScript({ ...STAGING_URLS, OAUTH_IP_LIMITER: broken });
    await expect(fetchWorker(authorize('https://client.test/oauth/client.json'), env)).rejects.toThrow('limiter unavailable');
    const mcp = stagingWithoutScript({ ...STAGING_URLS, MCP_ORG_LIMITER: broken });
    const ctx = {
      auth: { token: 'conn-1:grant-1:secret', scope: ['read'] },
      props: { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'one', upstreamKey: 'whr_upstream', scopes: ['read'] },
    };
    await expect(
      handleOAuthMcp(mcpPost(`${HOST}/mcp`, rpc('tools/call', { name: 'hookbase_list_sources', arguments: {} })), mcp.env, ctx as never),
    ).rejects.toThrow('limiter unavailable');
    for (const binding of [api, gateway, mcp.api, mcp.gateway]) expect(binding.calls).toHaveLength(0);
  });

  it('refuses a check reached without its binding instead of skipping it', async () => {
    const { env, gateway } = stagingWithoutScript({ ...STAGING_URLS, MCP_CONNECTION_LIMITER: undefined });
    const ctx = {
      auth: { token: 'conn-1:grant-1:secret', scope: ['read'] },
      props: { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'one', upstreamKey: 'whr_upstream', scopes: ['read'] },
    };
    await expect(handleOAuthMcp(mcpPost(`${HOST}/mcp`, rpc('ping')), env, ctx as never)).rejects.toThrow('MCP_CONNECTION_LIMITER is not bound');
    expect(gateway.calls).toHaveLength(0);
  });
});

describe('own-domain client ids (R2.3)', () => {
  const staging = stagingWithoutScript(STAGING_URLS).env;
  const prod = {
    HOOKBASE_API_URL: 'https://api.hookbase.app',
    OAUTH_ISSUER: 'https://mcp.hookbase.app',
    FRONTEND_URL: 'https://www.hookbase.app',
  } as Env;

  it('adds the account subdomain of the deploy\'s own workers.dev URLs', () => {
    expect(ownDomains(staging)).toEqual(['hookbase.app', 'example-acct.workers.dev']);
    expect(ownDomains(prod)).toEqual(['hookbase.app']);
    expect(ownDomains({ ...prod, FRONTEND_URL: 'https://other-acct.workers.dev' } as Env)).toEqual(['hookbase.app', 'other-acct.workers.dev']);
  });

  it('refuses ours and only ours', () => {
    for (const id of [
      'https://hookbase.app/c.json',
      'https://a.b.hookbase.app/c.json',
      'https://example-acct.workers.dev/c.json',
      'https://tool.example-acct.workers.dev/c.json',
      'https://TOOL.EXAMPLE-ACCT.WORKERS.DEV./c.json',
    ]) {
      expect(isOwnDomainClientId(id, staging), id).toBe(true);
    }
    for (const id of [
      'https://other-acct.workers.dev/c.json',
      'https://x.other-acct.workers.dev/c.json',
      'https://notexample-acct.workers.dev/c.json',
      'https://example-acct.workers.dev.evil.test/c.json',
      'https://hookbase.app.evil.test/c.json',
      'not a url',
    ]) {
      expect(isOwnDomainClientId(id, staging), id).toBe(false);
    }
    expect(isOwnDomainClientId('https://tool.example-acct.workers.dev/c.json', prod)).toBe(false);
  });

  it('refuses one at /authorize with a page, before anything is fetched', async () => {
    const { fetchSpy } = watch();
    const { env } = stagingWithoutScript(STAGING_URLS);
    const res = await fetchWorker(authorize('https://tool.example-acct.workers.dev/oauth/client.json'), env);
    expect(res.status).toBe(400);
    expect(res.headers.get('Location')).toBeNull();
    expect(await res.text()).toContain('Hookbase domain');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
