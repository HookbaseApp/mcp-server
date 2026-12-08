/**
 * CONTRACT.md R2.5: in the Worker, the API-key path (MCP and A2A) reaches the API over the `API`
 * service binding, never the global fetch, and forwards the caller's cf-connecting-ip. The global
 * fetch is left to CIMD (global_fetch_strictly_public). Without the binding, as under stdio, the
 * tools keep the global fetch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/worker.js';
import type { Env } from '../src/oauth/env.js';
import { ISSUER, json, mcpPost, oauthEnv, rpc, scriptedBinding } from './helpers/oauth-env.js';

const ORG = 'org-9';
let keyCounter = 0;
// resolveConfig() caches a key's org per isolate, so each test gets its own key.
const freshKey = () => `whr_binding_test_${++keyCounter}`;

function fakeApi() {
  return scriptedBinding((req, url) => {
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: ORG, name: 'Nine', slug: 'nine' }] });
    if (url.pathname === `/api/organizations/${ORG}/sources`) return json({ sources: [{ id: 'src_9' }], pagination: { page: 1, pageSize: 20, total: 1 } });
    return json({ error: 'Not found' }, 404);
  });
}

function globalFetchSpy() {
  const spy = vi.fn(async () => {
    throw new Error('global fetch was used');
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const listSources = rpc('tools/call', { name: 'hookbase_list_sources', arguments: {} });

describe.each([
  ['off', 'false'],
  ['on', 'true'],
])('API-key path with OAUTH_ENABLED %s', (_label, enabled) => {
  it('sends /auth/me and the tool call over the API binding, with the caller\'s IP', async () => {
    const spy = globalFetchSpy();
    const api = fakeApi();
    const key = freshKey();
    const env = oauthEnv({ OAUTH_ENABLED: enabled, API: api });
    const res = await worker.fetch(
      mcpPost(`${ISSUER}/mcp`, listSources, { Authorization: `Bearer ${key}`, 'cf-connecting-ip': '203.0.113.7' }),
      env,
      {},
    );
    expect(res.status).toBe(200);
    const result = (await res.json()).result;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text).sources[0].id).toBe('src_9');

    expect(spy).not.toHaveBeenCalled();
    expect(api.calls.map((c) => new URL(c.url).pathname)).toEqual(['/api/auth/me', `/api/organizations/${ORG}/sources`]);
    for (const call of api.calls) {
      expect(call.ip).toBe('203.0.113.7');
      expect(call.authorization).toBe(`Bearer ${key}`);
    }
  });

  it('does the same for A2A', async () => {
    const spy = globalFetchSpy();
    const api = fakeApi();
    const key = freshKey();
    const env = oauthEnv({ OAUTH_ENABLED: enabled, API: api });
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ data: { skill: 'list-sources', input: {} } }] } },
    };
    const res = await worker.fetch(
      mcpPost(`${ISSUER}/a2a`, body, { Authorization: `Bearer ${key}`, 'cf-connecting-ip': '198.51.100.4' }),
      env,
      {},
    );
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).toContain('src_9');
    expect(spy).not.toHaveBeenCalled();
    expect(api.calls).toHaveLength(2);
    expect(api.calls.every((c) => c.ip === '198.51.100.4')).toBe(true);
  });
});

describe('API binding forwarding', () => {
  it('sends no cf-connecting-ip when the request had none', async () => {
    const spy = globalFetchSpy();
    const api = fakeApi();
    const env = oauthEnv({ OAUTH_ENABLED: 'false', API: api });
    const res = await worker.fetch(mcpPost(`${ISSUER}/mcp`, listSources, { Authorization: `Bearer ${freshKey()}` }), env, {});
    expect(res.status).toBe(200);
    expect(spy).not.toHaveBeenCalled();
    expect(api.calls.map((c) => c.ip)).toEqual([null, null]);
  });

  it('keeps the global fetch without the binding (the stdio and Node shape)', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (input: Request | string) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      seen.push(url.pathname);
      if (url.pathname === '/api/auth/me') return json({ organizations: [{ id: ORG, name: 'Nine', slug: 'nine' }] });
      return json({ sources: [], pagination: { page: 1, pageSize: 20, total: 0 } });
    });
    const env = { HOOKBASE_API_URL: 'https://api.hookbase.app', OAUTH_ENABLED: 'false' } as Env;
    const res = await worker.fetch(mcpPost(`${ISSUER}/mcp`, listSources, { Authorization: `Bearer ${freshKey()}` }), env, {});
    expect(res.status).toBe(200);
    expect(seen).toEqual(['/api/auth/me', `/api/organizations/${ORG}/sources`]);
  });
});
