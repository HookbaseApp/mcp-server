import { describe, it, expect } from 'vitest';
import worker from '../src/worker.js';
import { allTools } from '../src/tools/index.js';
import type { Env } from '../src/oauth/env.js';
import { ISSUER, MemoryKv, mcpPost, oauthEnv, rpc, untouchableKv } from './helpers/oauth-env.js';

const FAKE_KEY = 'whr_offline_test_key';
const PRM_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

const fetchWorker = (request: Request, env: Env) => worker.fetch(request, env, {});

/** A binding that fails the test if it is used. */
const untouchableBinding = {
  fetch(): Promise<Response> {
    throw new Error('API_GATEWAY was used');
  },
  internal(): Promise<Response> {
    throw new Error('API_GATEWAY was used');
  },
};

describe('router with OAUTH_ENABLED off (today\'s behaviour)', () => {
  // Every binding OAuth adds is present but poisoned: nothing may touch it.
  const env = {
    HOOKBASE_API_URL: 'https://api.hookbase.app',
    OAUTH_ENABLED: 'false',
    OAUTH_ISSUER: ISSUER,
    OAUTH_KV: untouchableKv,
    API_GATEWAY: untouchableBinding,
  } as unknown as Env;

  it('answers /mcp with no credential as before: 401 with a bare Bearer challenge', async () => {
    const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('ping')), env);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    const body = await res.json();
    expect(body.error.message).toMatch(/Missing Authorization header/);
  });

  it('answers a non-whr_ token as before', async () => {
    const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('ping'), { Authorization: 'Bearer abc:def:ghi' }), env);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect((await res.json()).error.message).toMatch(/start with "whr_"/);
  });

  it('serves a fake key\'s tools/list (200, every tool)', async () => {
    const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('tools/list'), { Authorization: `Bearer ${FAKE_KEY}` }), env);
    expect(res.status).toBe(200);
    expect((await res.json()).result.tools).toHaveLength(allTools.length);
  });

  it.each([
    ['GET', '/.well-known/oauth-authorization-server'],
    ['GET', '/.well-known/oauth-protected-resource/mcp'],
    ['GET', '/.well-known/oauth-protected-resource'],
    ['GET', '/authorize?client_id=https%3A%2F%2Fclient.test%2Fcimd'],
    ['GET', '/oauth/callback?state=x&code=y'],
    ['POST', '/token'],
    ['POST', '/register'],
  ])('has no OAuth endpoint: %s %s is 404', async (method, path) => {
    const res = await fetchWorker(new Request(`${ISSUER}${path}`, { method }), env);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('Not found');
  });

  it('keeps the other routes', async () => {
    expect((await fetchWorker(new Request(`${ISSUER}/health`), env)).status).toBe(200);
    expect((await fetchWorker(new Request(`${ISSUER}/mcp`), env)).status).toBe(405);
    expect((await fetchWorker(new Request(`${ISSUER}/mcp`, { method: 'OPTIONS' }), env)).status).toBe(204);
    expect((await fetchWorker(new Request(`${ISSUER}/mcp/server-card`), env)).status).toBe(200);
    expect((await fetchWorker(new Request(`${ISSUER}/`, { headers: { Accept: 'application/json' } }), env)).status).toBe(200);
  });

  it('treats any value but "true" as off', async () => {
    for (const value of [undefined, '', 'TRUE', '1', 'yes']) {
      const res = await fetchWorker(new Request(`${ISSUER}/.well-known/oauth-authorization-server`), { ...env, OAUTH_ENABLED: value } as Env);
      expect(res.status).toBe(404);
    }
  });
});

describe('router with OAUTH_ENABLED on', () => {
  it('keeps API-key sessions on the old path: a fake key\'s tools/list is 200 with every tool, no KV read', async () => {
    const env = oauthEnv({ OAUTH_KV: untouchableKv as never, API_GATEWAY: untouchableBinding });
    for (const path of ['/mcp', '/']) {
      const res = await fetchWorker(mcpPost(`${ISSUER}${path}`, rpc('tools/list'), { Authorization: `Bearer ${FAKE_KEY}` }), env);
      expect(res.status).toBe(200);
      expect((await res.json()).result.tools).toHaveLength(allTools.length);
    }
  });

  it('answers /mcp with no credential with a 401 that points at the protected resource metadata', async () => {
    const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('initialize')), oauthEnv());
    expect(res.status).toBe(401);
    const challenge = res.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${PRM_URL}"`);
    expect(challenge).toContain('scope="read"');
    expect(challenge).not.toContain('error=');
  });

  it('answers a garbage non-whr_ token with 401 invalid_token', async () => {
    for (const token of ['garbage', 'a:b:c', 'not-a-key']) {
      const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('tools/list'), { Authorization: `Bearer ${token}` }), oauthEnv());
      expect(res.status).toBe(401);
      const challenge = res.headers.get('WWW-Authenticate') ?? '';
      expect(challenge).toContain('error="invalid_token"');
      expect(challenge).toContain(`resource_metadata="${PRM_URL}"`);
    }
  });

  it('keeps /mcp/server-card and the other public routes public', async () => {
    const env = oauthEnv({ OAUTH_KV: untouchableKv as never });
    const card = await fetchWorker(new Request(`${ISSUER}/mcp/server-card`), env);
    expect(card.status).toBe(200);
    expect(card.headers.get('Content-Type')).toBe('application/mcp-server-card+json');
    for (const path of ['/health', '/.well-known/mcp/server-card.json', '/.well-known/agent-card.json', '/robots.txt', '/sitemap.xml', '/.well-known/ard.json']) {
      expect((await fetchWorker(new Request(`${ISSUER}${path}`), env)).status, path).toBe(200);
    }
    const landing = await fetchWorker(new Request(`${ISSUER}/`, { headers: { Accept: 'application/json' } }), env);
    expect(landing.status).toBe(200);
  });

  it('keeps POST / and /a2a API-key only', async () => {
    const env = oauthEnv();
    const root = await fetchWorker(mcpPost(`${ISSUER}/`, rpc('ping')), env);
    expect(root.status).toBe(401);
    expect(root.headers.get('WWW-Authenticate')).toBe('Bearer');
    const a2a = await fetchWorker(mcpPost(`${ISSUER}/a2a`, rpc('SendMessage')), env);
    expect(a2a.status).toBe(401);
  });

  it('answers CORS preflight on /mcp itself', async () => {
    const res = await fetchWorker(new Request(`${ISSUER}/mcp`, { method: 'OPTIONS' }), oauthEnv({ OAUTH_KV: untouchableKv as never }));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });

  it('publishes authorization server metadata with all three scopes and no registration endpoint', async () => {
    const res = await fetchWorker(new Request(`${ISSUER}/.well-known/oauth-authorization-server`), oauthEnv());
    expect(res.status).toBe(200);
    const meta = await res.json();
    expect(meta.issuer).toBe(ISSUER);
    expect(meta.authorization_endpoint).toBe(`${ISSUER}/authorize`);
    expect(meta.token_endpoint).toBe(`${ISSUER}/token`);
    expect(meta.scopes_supported).toEqual(['read', 'write', 'delete']);
    expect(meta.registration_endpoint).toBeUndefined();
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(meta.authorization_response_iss_parameter_supported).toBe(true);
    expect(meta.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token']));
    expect(meta.grant_types_supported).not.toContain('urn:ietf:params:oauth:grant-type:token-exchange');
    expect(JSON.stringify(meta)).not.toContain('offline_access');
  });

  it('publishes protected resource metadata naming read only', async () => {
    const res = await fetchWorker(new Request(PRM_URL), oauthEnv());
    expect(res.status).toBe(200);
    const meta = await res.json();
    expect(meta).toMatchObject({
      resource: `${ISSUER}/mcp`,
      authorization_servers: [ISSUER],
      scopes_supported: ['read'],
      bearer_methods_supported: ['header'],
    });
  });

  it('pins the issuer: another host gets the same issuer, and no token endpoint', async () => {
    const env = oauthEnv();
    const meta = await (await fetchWorker(new Request('https://alias.workers.dev/.well-known/oauth-authorization-server'), env)).json();
    expect(meta.issuer).toBe(ISSUER);
    expect(meta.token_endpoint).toBe(`${ISSUER}/token`);
    const token = await fetchWorker(
      new Request('https://alias.workers.dev/token', { method: 'POST', body: 'grant_type=refresh_token&refresh_token=x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
      env,
    );
    expect(token.status).toBe(404);
    // An /mcp request there is API-key only, like POST /.
    const mcp = await fetchWorker(mcpPost('https://alias.workers.dev/mcp', rpc('ping')), env);
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get('WWW-Authenticate')).toBe('Bearer');
  });

  it('refuses dynamic client registration', async () => {
    const res = await fetchWorker(
      new Request(`${ISSUER}/register`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }),
      oauthEnv(),
    );
    expect(res.status).toBe(404);
  });

  it('answers OAuth requests 503 when OAUTH_KV is missing, and keeps API-key sessions working', async () => {
    const env = oauthEnv({ OAUTH_KV: undefined });
    const res = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('ping')), env);
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('temporarily_unavailable');
    const keyed = await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('tools/list'), { Authorization: `Bearer ${FAKE_KEY}` }), env);
    expect(keyed.status).toBe(200);
  });

  it('reads KV once for an OAuth-shaped token, and never for an API key', async () => {
    const kv = new MemoryKv();
    const env = oauthEnv({ OAUTH_KV: kv as never });
    await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('ping'), { Authorization: 'Bearer conn:grant:secret' }), env);
    expect(kv.reads).toBe(1);
    await fetchWorker(mcpPost(`${ISSUER}/mcp`, rpc('ping'), { Authorization: `Bearer ${FAKE_KEY}` }), env);
    expect(kv.reads).toBe(1);
  });
});
