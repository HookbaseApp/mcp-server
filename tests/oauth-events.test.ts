/**
 * MCP Events (src/events/) over an OAuth session: the capability gate, the Mcp-Name check, how the
 * client's profile is told apart, what the API is sent, and how each API answer maps to a JSON-RPC
 * result or error for both profiles.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleOAuthMcp } from '../src/oauth/mcp.js';
import { handleMcpRequest } from '../src/http/handler.js';
import {
  CALLBACK_ENDPOINT_ERROR,
  CHATGPT_CALLBACK_ENDPOINT_ERROR,
  EVENTS_EXTENSION,
  FORBIDDEN,
  HEADER_MISMATCH,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  METHOD_NOT_FOUND,
  NOT_FOUND,
  RESOURCE_EXHAUSTED,
  UNSUPPORTED,
  callbackReason,
  decodeHeaderValue,
} from '../src/events/index.js';
import type { Env, OAuthProps } from '../src/oauth/env.js';
import { ISSUER, json, limiter, mcpPost, oauthEnv, rpc, scriptedBinding } from './helpers/oauth-env.js';

const UPSTREAM_KEY = 'whr_connection_key_never_logged';
const BASE = 'https://api.hookbase.app/api/organizations/org-1/mcp-events';
const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;

const props: OAuthProps = { connectionId: 'conn-1', orgId: 'org-1', orgSlug: 'acme', scopes: ['read'], upstreamKey: UPSTREAM_KEY };

function ctxFor(scopes: string[] = ['read']) {
  return {
    props: { ...props, scopes },
    auth: { token: 'conn-1:grant-1:secret', audience: `${ISSUER}/mcp`, scope: scopes, userId: 'conn-1', clientId: 'https://client.test/cimd' },
  };
}

const SUBSCRIBED = {
  id: 'sub_0123456789abcdef0123456789abcdef',
  name: 'source.stripe',
  status: 'active',
  expiresAt: '2026-12-11T00:00:00.000Z',
  refreshBefore: '2026-12-10T21:36:00.000Z',
  created: true,
  reactivated: false,
  deliveryStatus: { lastDeliveryAt: null, lastError: null, failedSince: null },
  current: 1,
  max: 3,
};

const EVENTS = [{ name: 'source.stripe', title: 'Stripe', delivery: ['webhook'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }];

/** The API behind the gateway: one answer per mcp-events route, plus the connection's status. */
function api(answers: { list?: Response; subscribe?: Response; unsubscribe?: Response; status?: Response } = {}) {
  return scriptedBinding((_req, url) => {
    if (url.pathname.endsWith('/status')) return answers.status ?? json({ active: true, scopes: ['read'] });
    if (url.pathname.endsWith('/mcp-events')) return answers.list ?? json({ events: EVENTS, nextCursor: null });
    if (url.pathname.endsWith('/mcp-events/subscriptions')) return answers.subscribe ?? json(SUBSCRIBED);
    if (url.pathname.endsWith('/mcp-events/unsubscribe')) return answers.unsubscribe ?? json({ id: SUBSCRIBED.id, ended: true });
    return json({ error: 'unexpected' }, 500);
  });
}

function envWith(binding: ReturnType<typeof api>, extra: Partial<Env> = {}) {
  return oauthEnv({ API_GATEWAY: binding, OAUTH_PROVIDER: { revokeGrant: vi.fn(async () => {}) } as never, MCP_EVENTS_ENABLED: 'true', ...extra });
}

const SEP_META = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [EVENTS_EXTENSION]: {} } } };

function subscribeParams(extra: Record<string, unknown> = {}) {
  return {
    name: 'source.stripe',
    arguments: { types: ['invoice.*'] },
    delivery: { mode: 'webhook', url: 'https://receiver.example/hooks/1', secret: SECRET },
    cursor: null,
    ...extra,
  };
}

async function send(env: Env, method: string, params?: Record<string, unknown>, headers: Record<string, string> = {}, scopes = ['read']) {
  const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, rpc(method, params), headers), env, ctxFor(scopes));
  return { res, body: res.status === 200 || res.status === 400 ? await res.json() : null };
}

/** Sends a raw JSON body (for shapes JSON.stringify can't build, such as very deep nesting). */
async function sendRaw(env: Env, body: string) {
  const req = new Request(`${ISSUER}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  const res = await handleOAuthMcp(req, env, ctxFor());
  return { res, body: await res.json() };
}

/** `[[[...1...]]]`, `depth` deep: JSON.parse reads it, but turning it into text overflows the stack. */
const nestedArray = (depth: number) => '['.repeat(depth) + '1' + ']'.repeat(depth);

/** Lets a request the handler didn't wait for reach the binding before its calls are counted. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('MCP Events capability gate', () => {
  it('advertises nothing and answers -32601 while MCP_EVENTS_ENABLED is off, with no API call', async () => {
    for (const flag of [undefined, 'false', 'yes']) {
      const binding = api();
      const env = envWith(binding, { MCP_EVENTS_ENABLED: flag });
      const init = await send(env, 'initialize', { protocolVersion: '2025-06-18' });
      expect(init.body.result.capabilities).not.toHaveProperty('events');
      expect(init.body.result.capabilities).not.toHaveProperty('extensions');
      for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
        const { body } = await send(env, method, subscribeParams());
        expect(body.error.code, `${flag} ${method}`).toBe(METHOD_NOT_FOUND);
      }
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('advertises both spellings when on: top-level events (ChatGPT) and the SEP extension', async () => {
    const { body } = await send(envWith(api()), 'initialize', { protocolVersion: '2025-06-18' });
    expect(body.result.capabilities.events).toEqual({});
    expect(body.result.capabilities.extensions).toEqual({ [EVENTS_EXTENSION]: {} });
    expect(body.result.capabilities.tools).toBeDefined();
  });

  it('never offers events to an API-key session', async () => {
    const auth = { Authorization: 'Bearer whr_offline_test_key' };
    const post = (body: unknown) => new Request('https://mcp.test/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body: JSON.stringify(body) });
    const init = await (await handleMcpRequest(post(rpc('initialize', { protocolVersion: '2025-06-18' })), 'https://api.hookbase.app')).json();
    expect(init.result.capabilities).not.toHaveProperty('events');
    expect(init.result.capabilities).not.toHaveProperty('extensions');
    const list = await (await handleMcpRequest(post(rpc('events/list')), 'https://api.hookbase.app')).json();
    expect(list.error.code).toBe(METHOD_NOT_FOUND);
  });

  it('refuses a grant without read with 403 insufficient_scope', async () => {
    const binding = api();
    const { res } = await send(envWith(binding), 'events/list', undefined, {}, ['write']);
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect(binding.calls).toHaveLength(0);
  });

  it('refuses with the HTTP 403 challenge under SCOPE_CHALLENGE_STYLE=tool_meta too; tools keep the tool-shaped refusal', async () => {
    for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
      const binding = api();
      const { res } = await send(envWith(binding, { SCOPE_CHALLENGE_STYLE: 'tool_meta' }), method, subscribeParams(), {}, ['write']);
      expect(res.status, method).toBe(403);
      expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
      expect(binding.calls).toHaveLength(0);
    }
    const tool = await send(envWith(api(), { SCOPE_CHALLENGE_STYLE: 'tool_meta' }), 'tools/call', { name: 'hookbase_list_sources', arguments: {} }, {}, ['write']);
    expect(tool.res.status).toBe(200);
    expect(tool.body.result.isError).toBe(true);
    expect(tool.body.result._meta['mcp/www_authenticate'][0]).toContain('error="insufficient_scope"');
  });

  it('allows the Mcp-Name and Mcp-Method headers in CORS preflights', async () => {
    const res = await handleOAuthMcp(new Request(`${ISSUER}/mcp`, { method: 'OPTIONS' }), envWith(api()), ctxFor());
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Mcp-Name');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Mcp-Method');
  });
});

describe('wrangler.jsonc', () => {
  it('ships MCP Events on in production and off in staging (staging vars are not inherited)', () => {
    const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
    const staging = config.indexOf('"staging": {');
    expect(staging).toBeGreaterThan(0);
    const flag = /"MCP_EVENTS_ENABLED":\s*"(?:true|false)"/g;
    expect(config.slice(0, staging).match(flag)).toEqual(['"MCP_EVENTS_ENABLED": "true"']);
    expect(config.slice(staging).match(flag)).toEqual(['"MCP_EVENTS_ENABLED": "false"']);
  });
});

describe('events/list', () => {
  it('lists through the gateway with the connection key, and leaves nextCursor out on the last page', async () => {
    const binding = api();
    const { body } = await send(envWith(binding), 'events/list');
    expect(body.result).toEqual({ resultType: 'complete', events: EVENTS });
    expect(binding.calls).toHaveLength(1);
    expect(binding.calls[0]).toMatchObject({ method: 'GET', url: BASE, authorization: `Bearer ${UPSTREAM_KEY}`, via: 'fetch' });
  });

  it('passes the cursor on and returns the next one', async () => {
    const binding = api({ list: json({ events: EVENTS, nextCursor: 'stripe' }) });
    const { body } = await send(envWith(binding), 'events/list', { cursor: 'a b/c' });
    expect(body.result.nextCursor).toBe('stripe');
    expect(binding.calls[0].url).toBe(`${BASE}?cursor=a%20b%2Fc`);
  });

  it('refuses a cursor that is not a string', async () => {
    const binding = api();
    const { body } = await send(envWith(binding), 'events/list', { cursor: 5 });
    expect(body.error.code).toBe(INVALID_PARAMS);
    expect(binding.calls).toHaveLength(0);
  });

  it('refuses a cursor with half a surrogate pair, or over 200 characters, as invalid params rather than failing', async () => {
    for (const cursor of ['\ud800', 'abc\udfff', '\udc00\ud800', 'x'.repeat(201)]) {
      const binding = api();
      const { res, body } = await send(envWith(binding), 'events/list', { cursor });
      expect(res.status).toBe(200);
      expect(body.error.code, JSON.stringify(cursor)).toBe(INVALID_PARAMS);
      expect(binding.calls).toHaveLength(0);
    }
    // A whole pair, and exactly 200 characters, are passed on.
    for (const [cursor, query] of [['a\u{1F600}', 'a%F0%9F%98%80'], ['x'.repeat(200), 'x'.repeat(200)]]) {
      const binding = api();
      await send(envWith(binding), 'events/list', { cursor });
      expect(binding.calls[0].url).toBe(`${BASE}?cursor=${query}`);
    }
  });
});

describe('events/subscribe', () => {
  it('subscribes for ChatGPT (no Mcp-Name, no client capabilities) and returns the grant', async () => {
    const binding = api();
    const { body } = await send(envWith(binding), 'events/subscribe', subscribeParams());
    expect(body.result).toEqual({
      resultType: 'complete',
      id: SUBSCRIBED.id,
      refreshBefore: SUBSCRIBED.refreshBefore,
      cursor: null,
      truncated: false,
    });
    expect(binding.calls).toHaveLength(1);
    expect(binding.calls[0]).toMatchObject({ method: 'POST', url: `${BASE}/subscriptions`, authorization: `Bearer ${UPSTREAM_KEY}` });
    expect(JSON.parse(binding.calls[0].body)).toEqual({
      name: 'source.stripe',
      arguments: { types: ['invoice.*'] },
      url: 'https://receiver.example/hooks/1',
      secret: SECRET,
      ttlMs: null,
      profile: 'chatgpt',
    });
  });

  it('tells a SEP client apart by its declared extension, or by its Mcp-Name header', async () => {
    for (const [params, headers] of [
      [subscribeParams({ _meta: SEP_META }), {}],
      [subscribeParams(), { 'Mcp-Name': 'source.stripe' }],
    ] as const) {
      const binding = api();
      const { body } = await send(envWith(binding), 'events/subscribe', params, headers);
      expect(body.result.id).toBe(SUBSCRIBED.id);
      expect(JSON.parse(binding.calls[0].body).profile).toBe('sep');
    }
  });

  it('passes a TTL suggestion on as whole milliseconds, and null (no expiry) as null', async () => {
    for (const [ttlMs, sent] of [[3_600_000.7, 3_600_000], [0, 1], [null, null]] as const) {
      const binding = api();
      await send(envWith(binding), 'events/subscribe', subscribeParams({ ttlMs }));
      expect(JSON.parse(binding.calls[0].body).ttlMs).toBe(sent);
    }
  });

  it('reports a cursor it cannot honour as truncated', async () => {
    const { body } = await send(envWith(api()), 'events/subscribe', subscribeParams({ cursor: 'c_123' }));
    expect(body.result).toMatchObject({ cursor: null, truncated: true });
  });

  it('adds deliveryStatus on a refresh: active, or reactivated after suspension', async () => {
    const refreshed = { ...SUBSCRIBED, created: false, deliveryStatus: { lastDeliveryAt: '2026-12-10T10:00:00.000Z', lastError: null, failedSince: null } };
    const healthy = await send(envWith(api({ subscribe: json(refreshed) })), 'events/subscribe', subscribeParams());
    expect(healthy.body.result.deliveryStatus).toEqual({ active: true, lastDeliveryAt: '2026-12-10T10:00:00.000Z', lastError: null });

    const revived = {
      ...refreshed,
      reactivated: true,
      deliveryStatus: { lastDeliveryAt: '2026-12-10T09:00:00.000Z', lastError: 'http_5xx', failedSince: '2026-12-10T09:05:00.000Z' },
    };
    const suspended = await send(envWith(api({ subscribe: json(revived) })), 'events/subscribe', subscribeParams());
    expect(suspended.body.result.deliveryStatus).toEqual({
      active: false,
      lastDeliveryAt: '2026-12-10T09:00:00.000Z',
      lastError: 'http_5xx',
      failedSince: '2026-12-10T09:05:00.000Z',
    });
  });

  it('refuses bad params before calling the API', async () => {
    const cases: Array<[Record<string, unknown>, number]> = [
      [{ name: '' }, INVALID_PARAMS],
      [{ arguments: ['invoice.paid'] }, INVALID_PARAMS],
      [{ delivery: undefined }, INVALID_PARAMS],
      [{ delivery: { mode: 'webhook', secret: SECRET } }, INVALID_PARAMS],
      [{ delivery: { mode: 'webhook', url: 'https://r.example/h' } }, INVALID_PARAMS],
      [{ ttlMs: '3600000' }, INVALID_PARAMS],
      [{ delivery: { mode: 'push', url: 'https://r.example/h', secret: SECRET } }, UNSUPPORTED],
    ];
    for (const [extra, code] of cases) {
      const binding = api();
      const { body } = await send(envWith(binding), 'events/subscribe', subscribeParams(extra));
      expect(body.error.code, JSON.stringify(extra)).toBe(code);
      expect(binding.calls).toHaveLength(0);
    }
    const { body } = await send(envWith(api()), 'events/subscribe', subscribeParams({ delivery: { mode: 'push', url: 'https://r.example/h', secret: SECRET } }));
    expect(body.error.data).toEqual({ feature: 'deliveryMode', value: 'push' });
  });

  it('passes on only one of the SEP categories as lastError', async () => {
    const cases: Array<[unknown, string | null]> = [
      ['timeout', 'timeout'],
      ['http_4xx', 'http_4xx'],
      ['challenge_failed', 'challenge_failed'],
      ['connect ECONNREFUSED 10.0.0.7:443', null],
      ['HTTP_5XX', null],
      [{ reason: 'timeout' }, null],
      [5, null],
    ];
    for (const [lastError, sent] of cases) {
      const refreshed = { ...SUBSCRIBED, created: false, deliveryStatus: { lastDeliveryAt: null, lastError, failedSince: null } };
      const { body } = await send(envWith(api({ subscribe: json(refreshed) })), 'events/subscribe', subscribeParams());
      expect(body.result.deliveryStatus.lastError, JSON.stringify(lastError)).toBe(sent);
    }
  });

  it('echoes an unsupported delivery mode only when it is a string of at most 32 characters', async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      ['x'.repeat(32), { feature: 'deliveryMode', value: 'x'.repeat(32) }],
      ['x'.repeat(33), { feature: 'deliveryMode' }],
      ['x'.repeat(100_000), { feature: 'deliveryMode' }],
      [5, { feature: 'deliveryMode' }],
      [['push'], { feature: 'deliveryMode' }],
      [{ push: true }, { feature: 'deliveryMode' }],
    ];
    for (const [mode, data] of cases) {
      const binding = api();
      const { body } = await send(envWith(binding), 'events/subscribe', subscribeParams({ delivery: { mode, url: 'https://r.example/h', secret: SECRET } }));
      expect(body.error.code).toBe(UNSUPPORTED);
      expect(body.error.data).toEqual(data);
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('answers a deeply nested delivery mode or argument with a JSON-RPC error, not a failed request', async () => {
    const delivery = `"url":"https://r.example/h","secret":"${SECRET}"`;
    const cases: Array<[string, number]> = [
      [`{"name":"source.stripe","delivery":{"mode":${nestedArray(200_000)},${delivery}}}`, UNSUPPORTED],
      [`{"name":"source.stripe","arguments":{"a":${nestedArray(200_000)}},"delivery":{${delivery}}}`, INVALID_PARAMS],
      [`{"name":"source.stripe","arguments":{"types":[${nestedArray(200_000)}]},"delivery":{${delivery}}}`, INVALID_PARAMS],
    ];
    for (const [params, code] of cases) {
      const binding = api();
      const { res, body } = await sendRaw(envWith(binding), `{"jsonrpc":"2.0","id":1,"method":"events/subscribe","params":${params}}`);
      expect(res.status).toBe(200);
      expect(body.error.code).toBe(code);
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('refuses what the API would refuse as too large before sending it, without echoing it back', async () => {
    const MARKER = 'zz_client_value_zz';
    const url = (length: number) => `https://r.example/${'u'.repeat(length - 'https://r.example/'.length)}`;
    const types = (count: number, length = 8) => Array.from({ length: count }, (_, i) => `${i}`.padEnd(length, 't'));
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      // [what the message names, params, whether unsubscribe takes it too]
      ['name', { name: `${MARKER}${'n'.repeat(201)}` }, true],
      ['delivery.url', { delivery: { mode: 'webhook', url: url(4097), secret: SECRET } }, true],
      ['delivery.secret', { delivery: { mode: 'webhook', url: 'https://r.example/h', secret: `whsec_${'s'.repeat(195)}` } }, false],
      ['arguments', { arguments: { types: ['invoice.*'], [MARKER]: MARKER } }, true],
      ['arguments', { arguments: { a: [[MARKER]] } }, true],
      ['arguments.types', { arguments: { types: [] } }, true],
      ['arguments.types', { arguments: { types: types(21) } }, true],
      ['arguments.types', { arguments: { types: types(200_000) } }, true],
      ['arguments.types', { arguments: { types: [''] } }, true],
      ['arguments.types', { arguments: { types: [`${MARKER}${'t'.repeat(100)}`] } }, true],
      ['arguments.types', { arguments: { types: [5] } }, true],
      ['arguments.types', { arguments: { types: MARKER } }, true],
      ['arguments.types', { arguments: { types: null } }, true],
    ];
    for (const [field, extra, unsubscribeToo] of cases) {
      for (const method of unsubscribeToo ? ['events/subscribe', 'events/unsubscribe'] : ['events/subscribe']) {
        const binding = api();
        const { body } = await send(envWith(binding), method, subscribeParams(extra));
        const what = `${method} ${field} ${JSON.stringify(extra).slice(0, 80)}`;
        expect(body.error?.code, what).toBe(INVALID_PARAMS);
        expect(body.error.message, what).toContain(field);
        expect(body.error.message, what).not.toContain(MARKER);
        expect(body.error.message.length, what).toBeLessThan(150);
        expect(binding.calls, what).toHaveLength(0);
      }
    }
  });

  it('sends what is just inside the limits, and arguments of null or {}', async () => {
    for (const args of [{ types: Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(100, 't')) }, null, {}]) {
      const binding = api();
      const params = subscribeParams({
        name: 'n'.repeat(200),
        arguments: args,
        delivery: { mode: 'webhook', url: `https://r.example/${'u'.repeat(4096 - 18)}`, secret: `whsec_${'s'.repeat(194)}` },
      });
      const { body } = await send(envWith(binding), 'events/subscribe', params);
      expect(body.result?.id).toBe(SUBSCRIBED.id);
      const sent = JSON.parse(binding.calls[0].body);
      expect(sent.arguments).toEqual(args);
      expect([sent.name.length, sent.url.length, sent.secret.length]).toEqual([200, 4096, 200]);
    }
  });
});

describe('Mcp-Name', () => {
  it('answers HTTP 400 HeaderMismatch when the header names another event, before any API call', async () => {
    for (const method of ['events/subscribe', 'events/unsubscribe']) {
      const binding = api();
      const { res, body } = await send(envWith(binding), method, subscribeParams(), { 'Mcp-Name': 'source.other' });
      expect(res.status).toBe(400);
      expect(body.error.code).toBe(HEADER_MISMATCH);
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('accepts the Base64 sentinel form', async () => {
    const sentinel = `=?base64?${Buffer.from('source.stripe').toString('base64')}?=`;
    expect(decodeHeaderValue(sentinel)).toBe('source.stripe');
    expect(decodeHeaderValue('=?base64?%%%?=')).toBe('=?base64?%%%?=');
    expect(decodeHeaderValue(`=?base64?${Buffer.from([0xff, 0xfe]).toString('base64')}?=`)).toBeNull();
    const { body } = await send(envWith(api()), 'events/subscribe', subscribeParams(), { 'Mcp-Name': sentinel });
    expect(body.result.id).toBe(SUBSCRIBED.id);
  });

  it('reads only the exact sentinel: lowercase prefix and canonical padding; anything else is the literal value', async () => {
    // Each padding length decodes: no padding, one "=" and two.
    for (const name of ['source.abc', 'source.ab', 'source.a']) {
      expect(decodeHeaderValue(`=?base64?${Buffer.from(name).toString('base64')}?=`)).toBe(name);
    }
    const literals = [
      '=?BASE64?c291cmNlLnN0cmlwZQ==?=',
      '=?Base64?c291cmNlLnN0cmlwZQ==?=',
      '=?base64?c291cmNlLnN0cmlwZQ?=',
      '=?base64?c291cmNlLnN0cmlwZQ=?=',
      '=?base64?c291cmNlLnN0cmlwZQ===?=',
      '=?base64?c291cmNlLnN0cmlwZ?=',
      '=?base64?====?=',
    ];
    for (const literal of literals) expect(decodeHeaderValue(literal), literal).toBe(literal);
    // So a request whose header uses another spelling of source.stripe names something else.
    for (const header of literals.slice(0, 4)) {
      const binding = api();
      const { res, body } = await send(envWith(binding), 'events/subscribe', subscribeParams(), { 'Mcp-Name': header });
      expect(res.status, header).toBe(400);
      expect(body.error.code).toBe(HEADER_MISMATCH);
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('is not required on events/list', async () => {
    const { res } = await send(envWith(api()), 'events/list', undefined, { 'Mcp-Name': 'anything' });
    expect(res.status).toBe(200);
  });

  it('refuses a whole batch when it does not match one message: HTTP 400, nothing charged or sent', async () => {
    // Either order: the mismatch first, or after a message that would otherwise already be running.
    for (const names of [['source.stripe', 'source.other'], ['source.other', 'source.stripe']]) {
      const binding = api();
      const connection = limiter(true);
      const batch = [...names.map((name, i) => rpc('events/subscribe', subscribeParams({ name }), i + 1)), rpc('ping', undefined, 3)];
      const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, batch, { 'Mcp-Name': 'source.stripe' }), envWith(binding, { MCP_CONNECTION_LIMITER: connection }), ctxFor());
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe(HEADER_MISMATCH);
      expect(body.id).toBe(names.indexOf('source.other') + 1);
      await settle();
      expect(binding.calls, names.join()).toHaveLength(0);
      expect(connection.keys).toHaveLength(0);
    }
  });
});

describe('Mcp-Method', () => {
  it('answers HTTP 400 HeaderMismatch when it names another method, before any API call', async () => {
    for (const [method, header] of [['events/subscribe', 'events/list'], ['events/list', 'events/subscribe'], ['events/unsubscribe', 'EVENTS/UNSUBSCRIBE']]) {
      const binding = api();
      const { res, body } = await send(envWith(binding), method, subscribeParams(), { 'Mcp-Method': header, 'Mcp-Name': 'source.stripe' });
      expect(res.status, method).toBe(400);
      expect(body.error.code).toBe(HEADER_MISMATCH);
      expect(body.error.message).toContain('Mcp-Method');
      await settle();
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('accepts a header that names the method, plainly or in the Base64 form', async () => {
    for (const header of ['events/subscribe', `=?base64?${Buffer.from('events/subscribe').toString('base64')}?=`]) {
      const binding = api();
      const { res, body } = await send(envWith(binding), 'events/subscribe', subscribeParams(), { 'Mcp-Method': header });
      expect(res.status).toBe(200);
      expect(body.result.id).toBe(SUBSCRIBED.id);
      expect(binding.calls).toHaveLength(1);
    }
  });

  it('applies to every method, for both kinds of session', async () => {
    for (const [method, params] of [['tools/call', { name: 'hookbase_list_sources', arguments: {} }], ['initialize', { protocolVersion: '2025-06-18' }], ['ping', undefined]] as const) {
      const binding = api();
      const { res } = await send(envWith(binding), method, params, { 'Mcp-Method': 'tools/list' });
      expect(res.status, method).toBe(400);
      expect(binding.calls).toHaveLength(0);
    }
    for (const header of ['tools/list', '']) {
      const keyed = await handleMcpRequest(
        mcpPost('https://mcp.test/mcp', rpc('ping'), { Authorization: 'Bearer whr_offline_test_key', 'Mcp-Method': header }),
        'https://api.hookbase.app',
      );
      expect(keyed.status, JSON.stringify(header)).toBe(400);
      expect((await keyed.json()).error.code).toBe(HEADER_MISMATCH);
    }
    const keyed = await handleMcpRequest(
      mcpPost('https://mcp.test/mcp', rpc('ping'), { Authorization: 'Bearer whr_offline_test_key', 'Mcp-Method': 'ping' }),
      'https://api.hookbase.app',
    );
    expect(await keyed.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('refuses a batch whose messages do not all match it, running none of them', async () => {
    const binding = api();
    const connection = limiter(true);
    const env = envWith(binding, { MCP_CONNECTION_LIMITER: connection });
    const mixed = [rpc('events/list', undefined, 1), rpc('events/subscribe', subscribeParams(), 2)];
    const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, mixed, { 'Mcp-Method': 'events/list' }), env, ctxFor());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatchObject({ code: HEADER_MISMATCH });
    await settle();
    expect(binding.calls).toHaveLength(0);
    expect(connection.keys).toHaveLength(0);

    const same = [rpc('events/list', undefined, 1), rpc('events/list', { cursor: 'stripe' }, 2)];
    const ok = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, same, { 'Mcp-Method': 'events/list' }), env, ctxFor());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toHaveLength(2);
    expect(binding.calls).toHaveLength(2);
  });
});

describe('events/unsubscribe', () => {
  it('sends the subscription key and answers an empty complete result', async () => {
    const binding = api();
    const { body } = await send(envWith(binding), 'events/unsubscribe', subscribeParams({ _meta: SEP_META }));
    expect(body.result).toEqual({ resultType: 'complete' });
    expect(binding.calls[0]).toMatchObject({ method: 'POST', url: `${BASE}/unsubscribe` });
    expect(JSON.parse(binding.calls[0].body)).toEqual({ name: 'source.stripe', arguments: { types: ['invoice.*'] }, url: 'https://receiver.example/hooks/1' });
  });

  it('answers an unknown subscription with NotFound for a SEP client, and success for ChatGPT', async () => {
    const missing = () => json({ error: 'No such subscription', code: 'SUBSCRIPTION_NOT_FOUND' }, 404);
    const sep = await send(envWith(api({ unsubscribe: missing() })), 'events/unsubscribe', subscribeParams({ _meta: SEP_META }));
    expect(sep.body.error).toMatchObject({ code: NOT_FOUND, data: { kind: 'subscription' } });
    const chatgpt = await send(envWith(api({ unsubscribe: missing() })), 'events/unsubscribe', subscribeParams());
    expect(chatgpt.body.result).toEqual({ resultType: 'complete' });
  });
});

describe('API answers as JSON-RPC errors', () => {
  const cases: Array<{ what: string; answer: () => Response; sep: Record<string, unknown>; chatgpt?: Record<string, unknown> }> = [
    {
      what: '400 validation',
      answer: () => json({ error: 'Invalid request', code: 'VALIDATION_ERROR', details: { formErrors: [], fieldErrors: { arguments: ['Unrecognized key'] } } }, 400),
      sep: { code: INVALID_PARAMS, message: 'Invalid request', data: { details: { formErrors: [], fieldErrors: { arguments: ['Unrecognized key'] } } } },
    },
    {
      what: '404 unknown event',
      answer: () => json({ error: 'No event named source.nope', code: 'EVENT_NOT_FOUND' }, 404),
      sep: { code: NOT_FOUND, data: { kind: 'event' } },
    },
    {
      what: '403 over the plan cap',
      answer: () => json({ error: 'At the limit', code: 'LIMIT_EXCEEDED', current: 3, max: 3 }, 403),
      sep: { code: RESOURCE_EXHAUSTED, data: { limit: 'subscriptions', max: 3 } },
    },
    {
      what: '403 refused',
      answer: () => json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403),
      sep: { code: FORBIDDEN },
    },
    {
      what: '422 receiver answered 502',
      answer: () => json({ error: 'The endpoint answered 502', code: 'CALLBACK_ENDPOINT', reason: 'http_5xx' }, 422),
      sep: { code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_5xx' } },
      chatgpt: { code: CHATGPT_CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_5xx' } },
    },
    {
      what: '422 receiver answered 404',
      answer: () => json({ error: 'The endpoint answered 404', code: 'CALLBACK_ENDPOINT', reason: 'http_4xx' }, 422),
      sep: { code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_4xx' } },
      chatgpt: { code: CHATGPT_CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_4xx' } },
    },
    {
      what: '422 receiver answered 502, in the earlier http_status form',
      answer: () => json({ error: 'non-2xx', code: 'CALLBACK_ENDPOINT', reason: 'http_status', status: 502 }, 422),
      sep: { code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_5xx' } },
      chatgpt: { code: CHATGPT_CALLBACK_ENDPOINT_ERROR, data: { reason: 'http_5xx' } },
    },
    {
      what: '422 wrong challenge',
      answer: () => json({ error: 'different challenge', code: 'CALLBACK_ENDPOINT', reason: 'mismatch' }, 422),
      sep: { code: CALLBACK_ENDPOINT_ERROR, data: { reason: 'challenge_failed' } },
      chatgpt: { code: CHATGPT_CALLBACK_ENDPOINT_ERROR, data: { reason: 'challenge_failed' } },
    },
    {
      what: '422 URL refused',
      answer: () => json({ error: 'HTTPS only', code: 'CALLBACK_ENDPOINT', reason: 'invalid_url' }, 422),
      sep: { code: INVALID_PARAMS, message: 'HTTPS only' },
    },
    {
      what: '429 challenge budget',
      answer: () => json({ error: 'Too many endpoint checks', code: 'RATE_LIMITED', retryAfter: 120 }, 429),
      sep: { code: RESOURCE_EXHAUSTED, data: { limit: 'rate', retryAfterMs: 120_000 } },
    },
    {
      what: '503 not on for this org',
      answer: () => json({ error: 'MCP Events is not available for this organization', code: 'MCP_EVENTS_DISABLED' }, 503),
      sep: { code: METHOD_NOT_FOUND },
    },
    {
      what: '500',
      answer: () => json({ error: 'Internal error' }, 500),
      sep: { code: INTERNAL_ERROR, message: 'Hookbase answered 500' },
    },
  ];

  for (const c of cases) {
    it(`maps ${c.what}`, async () => {
      const sep = await send(envWith(api({ subscribe: c.answer() })), 'events/subscribe', subscribeParams({ _meta: SEP_META }));
      expect(sep.res.status).toBe(200);
      expect(sep.body.error).toMatchObject(c.sep);
      const chatgpt = await send(envWith(api({ subscribe: c.answer() })), 'events/subscribe', subscribeParams());
      expect(chatgpt.body.error).toMatchObject(c.chatgpt ?? c.sep);
    });
  }

  it('maps each endpoint-check failure to one of the SEP categories', () => {
    expect(callbackReason('timeout', undefined)).toBe('timeout');
    expect(callbackReason('connection_refused', undefined)).toBe('connection_refused');
    expect(callbackReason('tls_error', undefined)).toBe('tls_error');
    // The API's form: the status's class, and no status.
    expect(callbackReason('http_4xx', undefined)).toBe('http_4xx');
    expect(callbackReason('http_5xx', undefined)).toBe('http_5xx');
    // The earlier form, still read.
    expect(callbackReason('http_status', 404)).toBe('http_4xx');
    expect(callbackReason('http_status', 503)).toBe('http_5xx');
    expect(callbackReason('http_status', undefined)).toBe('challenge_failed');
    for (const reason of ['redirect', 'bad_response', 'echo', 'mismatch', 'anything', 'HTTP_5XX', 'http_3xx', undefined]) {
      expect(callbackReason(reason, 302)).toBe('challenge_failed');
    }
  });

  it('relays at most 300 characters of an API error message, never half a surrogate pair', async () => {
    for (const [status, code] of [[400, 'VALIDATION_ERROR'], [403, 'FORBIDDEN'], [404, 'EVENT_NOT_FOUND'], [422, 'CALLBACK_ENDPOINT'], [429, 'RATE_LIMITED']] as const) {
      const { body } = await send(envWith(api({ subscribe: json({ error: 'e'.repeat(5000), code, reason: 'timeout' }, status) })), 'events/subscribe', subscribeParams());
      expect(body.error.message, `${status}`).toBe('e'.repeat(300));
    }
    const paired = `${'e'.repeat(299)}\u{1F600}${'e'.repeat(10)}`;
    const { body } = await send(envWith(api({ subscribe: json({ error: paired, code: 'FORBIDDEN' }, 403) })), 'events/subscribe', subscribeParams());
    expect(body.error.message).toBe('e'.repeat(299));
    // A short one is relayed whole.
    const short = await send(envWith(api({ subscribe: json({ error: 'Forbidden', code: 'FORBIDDEN' }, 403) })), 'events/subscribe', subscribeParams());
    expect(short.body.error.message).toBe('Forbidden');
  });

  it('answers -32603 for a method that fails, not HTTP 500, and logs only the error class', async () => {
    // Stands in for a bug anywhere under the method: the module is swapped for one whose subscribe throws.
    vi.resetModules();
    vi.doMock('../src/events/index.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/events/index.js')>()),
      subscribeEvent: async () => {
        throw new TypeError(`could not read ${SECRET} for ${UPSTREAM_KEY}`);
      },
    }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const fresh = await import('../src/oauth/mcp.js');
      const batch = [rpc('events/subscribe', subscribeParams(), 1), rpc('ping', undefined, 2)];
      const res = await fresh.handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, batch), envWith(api()), ctxFor());
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual([
        { jsonrpc: '2.0', id: 1, error: { code: INTERNAL_ERROR, message: 'Internal error' } },
        { jsonrpc: '2.0', id: 2, result: {} },
      ]);
      const lines = logged.mock.calls.flat().join('\n');
      expect(lines).toContain('"error":"TypeError"');
      for (const leak of [SECRET, UPSTREAM_KEY, 'could not read']) {
        expect(lines).not.toContain(leak);
        expect(text).not.toContain(leak);
      }
    } finally {
      logged.mockRestore();
      vi.doUnmock('../src/events/index.js');
      vi.resetModules();
    }
  });

  it('answers HTTP 401 invalid_token when the API says the connection is gone', async () => {
    const binding = api({ subscribe: json({ error: 'Unauthorized' }, 401), status: json({ active: false, reason: 'revoked' }) });
    const { res } = await send(envWith(binding), 'events/subscribe', subscribeParams());
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
  });

  it('never puts the connection key or the secret in a response', async () => {
    for (const answer of [json(SUBSCRIBED), json({ error: 'x', code: 'CALLBACK_ENDPOINT', reason: 'echo' }, 422)]) {
      const { body } = await send(envWith(api({ subscribe: answer })), 'events/subscribe', subscribeParams());
      const text = JSON.stringify(body);
      expect(text).not.toContain(UPSTREAM_KEY);
      expect(text).not.toContain(SECRET);
    }
  });
});
