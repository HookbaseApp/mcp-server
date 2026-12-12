/**
 * MCP protocol revision 2026-07-28 behind MCP_PROTOCOL_2026_07_28 (src/http/protocol2026.ts):
 * server/discover, the per-request envelope and its errors, the standard headers, the fields every
 * 2026 result gets, the methods 2026 doesn't have, batches, and that nothing else changes, on or off.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleMcpRequest } from '../src/http/handler.js';
import { handleOAuthMcp } from '../src/oauth/mcp.js';
import worker from '../src/worker.js';
import { EVENTS_EXTENSION } from '../src/events/index.js';
import type { Env, OAuthProps } from '../src/oauth/env.js';
import pkg from '../package.json' with { type: 'json' };
import { ISSUER, json, limiter, mcpPost, oauthEnv, rpc, scriptedBinding } from './helpers/oauth-env.js';

const API_URL = 'https://api.hookbase.app';
const V2026 = '2026-07-28';
const PV = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
const CAPS = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
const SERVER_INFO = { name: 'hookbase', version: pkg.version };

const ENVELOPE = { [PV]: V2026, [CLIENT_INFO]: { name: 'test-client', version: '1.0.0' }, [CAPS]: {} };

let keyCounter = 0;
// resolveConfig() caches a key's org per isolate, so each test that resolves one gets its own key.
const freshKey = () => `whr_protocol_test_${++keyCounter}`;

/** A 2026 request: `params` plus the envelope (`meta` overrides or adds envelope keys). */
function modern(method: string, params: Record<string, unknown> = {}, id: string | number | null = 1, meta: Record<string, unknown> = {}) {
  return { jsonrpc: '2.0', ...(id === null ? {} : { id }), method, params: { ...params, _meta: { ...ENVELOPE, ...meta } } };
}

/** The standard headers a 2026 client sends for `method`. */
function std(method: string, name?: string): Record<string, string> {
  return { 'MCP-Protocol-Version': V2026, 'Mcp-Method': method, ...(name === undefined ? {} : { 'Mcp-Name': name }) };
}

/** The API-key path's API: /api/auth/me and a sources list. */
function apiKeyApi() {
  return scriptedBinding((_req, url) => {
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: 'org-9', name: 'Nine', slug: 'nine' }] });
    if (url.pathname === '/api/organizations/org-9/sources') return json({ sources: [], pagination: { page: 1, pageSize: 20, total: 0 } });
    return json({ error: 'Not found' }, 404);
  });
}

async function apiKey(body: unknown, headers: Record<string, string> = {}, options: { protocol2026?: boolean; key?: string; api?: ReturnType<typeof apiKeyApi> } = {}) {
  const api = options.api ?? apiKeyApi();
  const req = mcpPost(`${ISSUER}/mcp`, body, { Authorization: `Bearer ${options.key ?? freshKey()}`, ...headers });
  const res = await handleMcpRequest(req, API_URL, { fetch: api.fetch, protocol2026: options.protocol2026 ?? true });
  const text = await res.text();
  return { res, text, body: text ? JSON.parse(text) : null, api };
}

const props: OAuthProps = { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'acme', scopes: ['read'], upstreamKey: 'whr_connection_key_never_logged' };

function ctxFor(scopes: string[] = ['read']) {
  return {
    props: { ...props, scopes },
    auth: { token: 'conn-1:grant-1:secret', audience: `${ISSUER}/mcp`, scope: scopes, userId: 'conn-1', clientId: 'https://client.test/cimd' },
  };
}

/** The API behind the gateway for an OAuth session: sources, events, and the connection's status. */
function gatewayApi() {
  return scriptedBinding((_req, url) => {
    if (url.pathname.endsWith('/status')) return json({ active: true, scopes: ['read'] });
    if (url.pathname.endsWith('/sources')) return json({ sources: [], pagination: { page: 1, pageSize: 20, total: 0 } });
    if (url.pathname.endsWith('/mcp-events')) return json({ events: [{ name: 'source.stripe', delivery: ['webhook'] }], nextCursor: null });
    return json({ error: 'unexpected' }, 500);
  });
}

function oauthSetup(extra: Partial<Env> & Record<string, unknown> = {}) {
  const gateway = gatewayApi();
  const connection = limiter(true);
  const env = oauthEnv({
    API_GATEWAY: gateway,
    OAUTH_PROVIDER: { revokeGrant: vi.fn(async () => {}) } as never,
    MCP_CONNECTION_LIMITER: connection,
    MCP_EVENTS_ENABLED: 'true',
    MCP_PROTOCOL_2026_07_28: 'true',
    ...extra,
  });
  return { env, gateway, connection };
}

async function oauth(env: Env, body: unknown, headers: Record<string, string> = {}, scopes = ['read']) {
  const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, body, headers), env, ctxFor(scopes));
  const text = await res.text();
  return { res, text, body: text && res.headers.get('Content-Type')?.includes('json') ? JSON.parse(text) : null };
}

describe('MCP_PROTOCOL_2026_07_28 off', () => {
  it('answers server/discover -32601 (HTTP 200) and serves an envelope as before, on both paths', async () => {
    const discover = await apiKey(modern('server/discover'), std('server/discover'), { protocol2026: false });
    expect(discover.res.status).toBe(200);
    expect(discover.body).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found: server/discover' } });

    const list = await apiKey(modern('tools/list'), std('tools/list'), { protocol2026: false });
    expect(list.res.status).toBe(200);
    expect(list.body.result).not.toHaveProperty('resultType');
    expect(list.body.result).not.toHaveProperty('_meta');

    const init = await apiKey(modern('initialize', { protocolVersion: '2025-06-18' }), {}, { protocol2026: false });
    expect(init.body.result.protocolVersion).toBe('2025-06-18');

    for (const flag of [undefined, 'false', 'yes', 'TRUE']) {
      const { env } = oauthSetup({ MCP_PROTOCOL_2026_07_28: flag });
      const { res, body } = await oauth(env, modern('server/discover'), std('server/discover'));
      expect(res.status, String(flag)).toBe(200);
      expect(body.error.code, String(flag)).toBe(-32601);
    }
  });

  it('is off unless the Worker var is exactly "true" (API-key path through the Worker)', async () => {
    for (const [flag, on] of [[undefined, false], ['false', false], ['1', false], ['true', true]] as const) {
      const env = oauthEnv({ API: apiKeyApi(), MCP_PROTOCOL_2026_07_28: flag });
      const req = mcpPost(`${ISSUER}/mcp`, modern('server/discover'), { Authorization: `Bearer ${freshKey()}`, ...std('server/discover') });
      const body = await (await worker.fetch(req, env, {})).json();
      if (on) expect(body.result.supportedVersions, String(flag)).toEqual([V2026]);
      else expect(body.error.code, String(flag)).toBe(-32601);
    }
  });

  it('ships off in production and in staging (staging vars are not inherited)', () => {
    const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
    const staging = config.indexOf('"staging": {');
    expect(staging).toBeGreaterThan(0);
    const flag = /"MCP_PROTOCOL_2026_07_28":\s*"(?:true|false)"/g;
    expect(config.slice(0, staging).match(flag)).toEqual(['"MCP_PROTOCOL_2026_07_28": "false"']);
    expect(config.slice(staging).match(flag)).toEqual(['"MCP_PROTOCOL_2026_07_28": "false"']);
  });
});

describe('server/discover', () => {
  it('describes an API-key session: no events, the cache hints, and the identity in _meta', async () => {
    const { res, body, api } = await apiKey(modern('server/discover'), std('server/discover'));
    expect(res.status).toBe(200);
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        supportedVersions: [V2026],
        capabilities: { tools: {}, resources: {}, prompts: {} },
        instructions: expect.stringContaining("scoped to the API key's organization"),
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        _meta: { [SERVER_INFO_KEY]: SERVER_INFO },
      },
    });
    expect(body.result).not.toHaveProperty('serverInfo');
    expect(api.calls).toHaveLength(0);
  });

  it('declares MCP Events both ways for an OAuth session with it on, with no API call and one charge', async () => {
    const { env, gateway, connection } = oauthSetup();
    const { res, body } = await oauth(env, modern('server/discover'), std('server/discover'));
    expect(res.status).toBe(200);
    expect(body.result.capabilities).toEqual({ tools: {}, resources: {}, prompts: {}, events: {}, extensions: { [EVENTS_EXTENSION]: {} } });
    expect(body.result.instructions).toContain('only the tools its permissions cover are listed');
    expect(gateway.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(1);
  });

  it('declares no events for an OAuth session with MCP Events off', async () => {
    const { env } = oauthSetup({ MCP_EVENTS_ENABLED: 'false' });
    const { body } = await oauth(env, modern('server/discover'), std('server/discover'));
    expect(body.result.capabilities).toEqual({ tools: {}, resources: {}, prompts: {} });
  });

  it('takes an envelope without clientInfo (optional since spec PR #3002) and echoes a string id', async () => {
    const message = modern('server/discover', {}, 'probe-1');
    delete (message.params._meta as Record<string, unknown>)[CLIENT_INFO];
    const { res, body } = await apiKey(message, std('server/discover'));
    expect(res.status).toBe(200);
    expect(body.id).toBe('probe-1');
    expect(body.result.supportedVersions).toEqual([V2026]);
  });

  it('is legacy without an envelope: -32601 with HTTP 200, as a v2 client probing a 2025 server expects', async () => {
    const { res, body } = await apiKey(rpc('server/discover'));
    expect(res.status).toBe(200);
    expect(body.error.code).toBe(-32601);
  });
});

describe('2026 results', () => {
  it('stamps the lists with resultType, the cache hints and the identity, and leaves their content alone', async () => {
    for (const [method, field] of [['tools/list', 'tools'], ['prompts/list', 'prompts'], ['resources/templates/list', 'resourceTemplates']]) {
      const before = await apiKey(rpc(method));
      const { res, body } = await apiKey(modern(method), std(method));
      expect(res.status, method).toBe(200);
      expect(body.result[field], method).toEqual(before.body.result[field]);
      expect(body.result, method).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private', _meta: { [SERVER_INFO_KEY]: SERVER_INFO } });
    }
  });

  it('stamps prompts/get with resultType and the identity, without cache hints', async () => {
    const { res, body } = await apiKey(modern('prompts/get', { name: 'hookbase_overview', arguments: {} }), std('prompts/get', 'hookbase_overview'));
    expect(res.status).toBe(200);
    expect(body.result.messages.length).toBeGreaterThan(0);
    expect(body.result).toMatchObject({ resultType: 'complete', _meta: { [SERVER_INFO_KEY]: SERVER_INFO } });
    expect(body.result).not.toHaveProperty('ttlMs');
  });

  it('runs a tool (API key) and stamps its result', async () => {
    const { res, body, api } = await apiKey(
      modern('tools/call', { name: 'hookbase_list_sources', arguments: {} }),
      std('tools/call', 'hookbase_list_sources'),
    );
    expect(res.status).toBe(200);
    expect(body.result).toMatchObject({ isError: false, resultType: 'complete', _meta: { [SERVER_INFO_KEY]: SERVER_INFO } });
    expect(body.result).not.toHaveProperty('ttlMs');
    expect(api.calls.map((c) => new URL(c.url).pathname)).toEqual(['/api/auth/me', '/api/organizations/org-9/sources']);
  });

  it('runs a tool (OAuth) through the gateway, charged once', async () => {
    const { env, gateway, connection } = oauthSetup();
    const { res, body } = await oauth(env, modern('tools/call', { name: 'hookbase_list_sources', arguments: {} }), std('tools/call', 'hookbase_list_sources'));
    expect(res.status).toBe(200);
    expect(body.result).toMatchObject({ isError: false, resultType: 'complete' });
    expect(gateway.calls.map((c) => new URL(c.url).pathname)).toEqual(['/api/organizations/org-1/sources']);
    expect(connection.keys).toHaveLength(1);
  });

  it('keeps method errors in-band (HTTP 200), as before', async () => {
    const unknownTool = await apiKey(modern('tools/call', { name: 'hookbase_nope', arguments: {} }), std('tools/call', 'hookbase_nope'));
    expect(unknownTool.res.status).toBe(200);
    expect(unknownTool.body.error).toMatchObject({ code: -32602, message: 'Unknown tool: hookbase_nope' });

    const missing = await apiKey(modern('resources/read', { uri: 'hookbase://nope' }), std('resources/read', 'hookbase://nope'));
    expect(missing.res.status).toBe(200);
    expect(missing.body.error).toMatchObject({ code: -32602, message: 'Resource not found: hookbase://nope' });
  });

  it('refuses a call outside the grant with the HTTP 403, as before', async () => {
    const { env, gateway } = oauthSetup();
    const args = { name: 'x', provider: 'github', slug: 'x' };
    const { res } = await oauth(env, modern('tools/call', { name: 'hookbase_create_source', arguments: args }), std('tools/call', 'hookbase_create_source'));
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(gateway.calls).toHaveLength(0);
  });

  it('stamps a tool_meta refusal and keeps its challenge next to the identity', async () => {
    const { env, gateway } = oauthSetup({ SCOPE_CHALLENGE_STYLE: 'tool_meta' });
    const args = { name: 'x', provider: 'github', slug: 'x' };
    const { res, body } = await oauth(env, modern('tools/call', { name: 'hookbase_create_source', arguments: args }), std('tools/call', 'hookbase_create_source'));
    expect(res.status).toBe(200);
    expect(body.result.isError).toBe(true);
    expect(body.result.resultType).toBe('complete');
    expect(body.result._meta[SERVER_INFO_KEY]).toEqual(SERVER_INFO);
    expect(body.result._meta['mcp/www_authenticate'][0]).toContain('error="insufficient_scope"');
    expect(gateway.calls).toHaveLength(0);
  });

  it('stamps events/list (OAuth, MCP Events on)', async () => {
    const { env } = oauthSetup();
    const { res, body } = await oauth(env, modern('events/list'), std('events/list'));
    expect(res.status).toBe(200);
    expect(body.result).toEqual({
      resultType: 'complete',
      events: [{ name: 'source.stripe', delivery: ['webhook'] }],
      _meta: { [SERVER_INFO_KEY]: SERVER_INFO },
    });
  });

  it('still checks Mcp-Name against the event on events/subscribe, before the charge', async () => {
    const { env, gateway, connection } = oauthSetup();
    const params = { name: 'source.stripe', delivery: { mode: 'webhook', url: 'https://receiver.example/h', secret: 'x' } };
    const { res, body } = await oauth(env, modern('events/subscribe', params), std('events/subscribe', 'source.other'));
    expect(res.status).toBe(400);
    expect(body.error.code).toBe(-32020);
    expect(gateway.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(0);
  });
});

describe('methods 2026 does not have', () => {
  it('answers them -32601 with HTTP 404, running nothing', async () => {
    for (const method of ['initialize', 'ping', 'completion/complete', 'subscriptions/listen', 'logging/setLevel', 'events/list']) {
      const params = method === 'initialize' ? { protocolVersion: '2025-06-18' } : {};
      const { res, body, api } = await apiKey(modern(method, params), std(method));
      expect(res.status, method).toBe(404);
      expect(body, method).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: `Method not found: ${method}` } });
      expect(api.calls, method).toHaveLength(0);
    }
  });

  it('answers events/* -32601 (404) for an OAuth session with MCP Events off', async () => {
    const { env, gateway } = oauthSetup({ MCP_EVENTS_ENABLED: 'false' });
    const { res, body } = await oauth(env, modern('events/list'), std('events/list'));
    expect(res.status).toBe(404);
    expect(body.error.code).toBe(-32601);
    expect(gateway.calls).toHaveLength(0);
  });

  it('accepts a 2026 notification with 202 and runs nothing, even one naming a tool', async () => {
    const { env, gateway, connection } = oauthSetup();
    for (const message of [
      modern('notifications/initialized', {}, null),
      modern('tools/call', { name: 'hookbase_list_sources', arguments: {} }, null),
    ]) {
      const { res, text } = await oauth(env, message, { 'MCP-Protocol-Version': V2026 });
      expect(res.status).toBe(202);
      expect(text).toBe('');
    }
    // A notification with no envelope, sent with the 2026 header, is a 2026 notification too.
    const bare = await oauth(env, { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }, { 'MCP-Protocol-Version': V2026 });
    expect(bare.res.status).toBe(202);
    expect(gateway.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(3);
  });
});

describe('the envelope', () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['clientCapabilities missing', { [CAPS]: undefined }, `${CAPS}: missing`],
    ['protocolVersion not a string', { [PV]: 20260728 }, `${PV}: expected a string`],
    ['clientInfo not an object', { [CLIENT_INFO]: 'me' }, `${CLIENT_INFO}: expected an object`],
    ['clientInfo without a version', { [CLIENT_INFO]: { name: 'x' } }, `${CLIENT_INFO}.version: expected a string`],
    ['clientCapabilities an array', { [CAPS]: [] }, `${CAPS}: expected an object`],
    ['an extension that is not an object', { [CAPS]: { extensions: { [EVENTS_EXTENSION]: true } } }, `${CAPS}.extensions: expected an object of objects`],
    ['roots.listChanged not a boolean', { [CAPS]: { roots: { listChanged: 'yes' } } }, `${CAPS}.roots.listChanged: expected a boolean`],
    ['an unknown log level', { 'io.modelcontextprotocol/logLevel': 'loud' }, 'io.modelcontextprotocol/logLevel: expected a logging level'],
    ['a fractional progress token', { progressToken: 1.5 }, 'progressToken: expected a string or an integer'],
  ];

  it.each(cases)('refuses %s with -32602 (HTTP 400), before anything is charged or run', async (_label, meta, problem) => {
    const { env, gateway, connection } = oauthSetup();
    const message = modern('tools/list', {}, 'req-7', meta);
    const envelope = message.params._meta as Record<string, unknown>;
    for (const key of Object.keys(envelope)) if (envelope[key] === undefined) delete envelope[key];
    const { res, body } = await oauth(env, message, std('tools/list'));
    expect(res.status).toBe(400);
    expect(body.id).toBe('req-7');
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toBe(`Invalid _meta envelope for protocol revision ${V2026}: ${problem}`);
    expect(body.error.data.envelope.key).toBe(problem.slice(0, problem.lastIndexOf(': ')));
    expect(gateway.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(0);
  });

  it('lets unknown envelope keys and a full client through', async () => {
    const meta = {
      [CAPS]: { extensions: { [EVENTS_EXTENSION]: {} }, roots: { listChanged: true }, sampling: {} },
      [CLIENT_INFO]: { name: 'x', version: '1', title: 'X', icons: [] },
      'io.modelcontextprotocol/logLevel': 'info',
      progressToken: 'p-1',
      'com.example/trace': { anything: true },
    };
    const { res, body } = await apiKey(modern('tools/list', {}, 1, meta), std('tools/list'));
    expect(res.status).toBe(200);
    expect(body.result.resultType).toBe('complete');
  });
});

describe('protocol versions', () => {
  it('refuses a version it does not serve with -32022 (HTTP 400) and the supported list', async () => {
    for (const version of ['2025-06-18', '2099-01-01', 'draft']) {
      const { res, body, api } = await apiKey(modern('tools/list', {}, 1, { [PV]: version }), { ...std('tools/list'), 'MCP-Protocol-Version': version });
      expect(res.status, version).toBe(400);
      expect(body.error, version).toEqual({ code: -32022, message: 'Unsupported protocol version', data: { supported: [V2026], requested: version } });
      expect(api.calls).toHaveLength(0);
    }
  });

  it('echoes at most 100 characters of the version it was asked for', async () => {
    const version = `2099-${'x'.repeat(5000)}`;
    const { body } = await apiKey(modern('tools/list', {}, 1, { [PV]: version }), { ...std('tools/list'), 'MCP-Protocol-Version': version });
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.requested).toBe(version.slice(0, 100));
  });

  it('refuses a 2026 header without an envelope with -32602 (HTTP 400), naming what is missing', async () => {
    const bare = await apiKey(rpc('tools/list'), std('tools/list'));
    expect(bare.res.status).toBe(400);
    expect(bare.body.error.code).toBe(-32602);
    expect(bare.body.error.data).toEqual({ envelope: { missing: ['_meta'] } });

    const partial = await apiKey(rpc('tools/list', { _meta: { [CAPS]: {} } }), std('tools/list'));
    expect(partial.res.status).toBe(400);
    expect(partial.body.error.data).toEqual({ envelope: { missing: [PV] } });
  });

  it('refuses initialize sent with a 2026 header with -32020 (HTTP 400)', async () => {
    const { res, body } = await apiKey(rpc('initialize', { protocolVersion: '2025-06-18' }), { 'MCP-Protocol-Version': V2026 });
    expect(res.status).toBe(400);
    expect(body.error.code).toBe(-32020);
  });
});

describe('standard headers (SEP-2243)', () => {
  const listSources = modern('tools/call', { name: 'hookbase_list_sources', arguments: {} });
  const cases: Array<[string, unknown, Record<string, string>]> = [
    ['MCP-Protocol-Version missing', modern('tools/list'), { 'Mcp-Method': 'tools/list' }],
    ['MCP-Protocol-Version disagreeing with the envelope', modern('tools/list'), { ...std('tools/list'), 'MCP-Protocol-Version': '2025-06-18' }],
    ['Mcp-Method missing', modern('tools/list'), { 'MCP-Protocol-Version': V2026 }],
    ['Mcp-Method naming another method', modern('tools/list'), std('prompts/list')],
    ['Mcp-Name missing on tools/call', listSources, std('tools/call')],
    ['Mcp-Name naming another tool', listSources, std('tools/call', 'hookbase_list_routes')],
    ['Mcp-Name with a Base64 value that is not UTF-8', listSources, std('tools/call', '=?base64?/w==?=')],
    ['Mcp-Name missing on prompts/get', modern('prompts/get', { name: 'hookbase_overview' }), std('prompts/get')],
    ['Mcp-Name naming another resource', modern('resources/read', { uri: 'hookbase://sources' }), std('resources/read', 'hookbase://routes')],
  ];

  it.each(cases)('refuses %s with -32020 (HTTP 400), running nothing', async (_label, message, headers) => {
    const { res, body, api } = await apiKey(message, headers);
    expect(res.status).toBe(400);
    expect(body.error.code).toBe(-32020);
    expect(body.id).toBe(1);
    expect(api.calls).toHaveLength(0);
  });

  it('reads an Mcp-Name sent in the Base64 form', async () => {
    const name = `=?base64?${Buffer.from('hookbase_list_sources').toString('base64')}?=`;
    const { res, body } = await apiKey(listSources, std('tools/call', name));
    expect(res.status).toBe(200);
    expect(body.result.isError).toBe(false);
  });

  it('needs no Mcp-Name when the body names nothing (the method refuses it in-band)', async () => {
    const { res, body } = await apiKey(modern('tools/call', { arguments: {} }), std('tools/call'));
    expect(res.status).toBe(200);
    expect(body.error).toMatchObject({ code: -32602, message: 'Unknown tool: (none)' });
  });
});

describe('batches', () => {
  it('refuses a batch holding any 2026 message with -32600 (HTTP 400), before anything is charged or run', async () => {
    const { env, gateway, connection } = oauthSetup();
    const batch = [rpc('tools/call', { name: 'hookbase_list_sources', arguments: {} }, 1), modern('tools/list', {}, 2)];
    const { res, body } = await oauth(env, batch, std('tools/list'));
    expect(res.status).toBe(400);
    expect(body).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: `JSON-RPC batches may not contain requests for protocol revision ${V2026} or later` },
    });
    expect(gateway.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(0);
  });
});

describe('pre-2026 requests with the flag on', () => {
  // Each answered with the flag off and on: status, headers and body must match byte for byte.
  const requests: Array<[string, unknown, Record<string, string>]> = [
    ['initialize', rpc('initialize', { protocolVersion: '2025-06-18' }), {}],
    ['initialize with a 2025 header', rpc('initialize', { protocolVersion: '2025-11-25' }), { 'MCP-Protocol-Version': '2025-11-25' }],
    ['ping', rpc('ping'), { 'MCP-Protocol-Version': '2025-06-18' }],
    ['tools/list', rpc('tools/list'), {}],
    ['prompts/list with a garbage header', rpc('prompts/list'), { 'MCP-Protocol-Version': 'foo' }],
    ['resources/templates/list', rpc('resources/templates/list'), { 'Mcp-Method': 'resources/templates/list' }],
    ['server/discover without an envelope', rpc('server/discover'), {}],
    ['an unknown method', rpc('nope/nope'), {}],
    ['a notification', { jsonrpc: '2.0', method: 'notifications/initialized' }, {}],
    ['a legacy envelope (clientCapabilities only)', rpc('tools/list', { _meta: { [CAPS]: { extensions: { [EVENTS_EXTENSION]: {} } } } }), {}],
    ['a malformed initialize claim', rpc('initialize', { protocolVersion: '2025-06-18', _meta: { [PV]: V2026 } }), {}],
    ['a batch', [rpc('ping', undefined, 1), rpc('tools/list', undefined, 2), { jsonrpc: '2.0', method: 'notifications/initialized' }], {}],
    ['an empty batch', [], {}],
    ['an invalid message with a claim', { jsonrpc: '1.0', id: 1, method: 'tools/list', params: { _meta: ENVELOPE } }, {}],
    ['a Mcp-Method mismatch', rpc('tools/list'), { 'Mcp-Method': 'ping' }],
  ];

  it.each(requests)('answers %s exactly as with the flag off (API key)', async (_label, message, headers) => {
    const key = freshKey();
    const off = await apiKey(message, headers, { protocol2026: false, key });
    const on = await apiKey(message, headers, { protocol2026: true, key });
    expect(on.res.status).toBe(off.res.status);
    expect([...on.res.headers]).toEqual([...off.res.headers]);
    expect(on.text).toBe(off.text);
  });

  it.each(requests)('answers %s exactly as with the flag off (OAuth)', async (_label, message, headers) => {
    const off = await oauth(oauthSetup({ MCP_PROTOCOL_2026_07_28: 'false' }).env, message, headers);
    const on = await oauth(oauthSetup().env, message, headers);
    expect(on.res.status).toBe(off.res.status);
    expect([...on.res.headers]).toEqual([...off.res.headers]);
    expect(on.text).toBe(off.text);
  });
});
