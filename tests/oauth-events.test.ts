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
import { ISSUER, json, mcpPost, oauthEnv, rpc, scriptedBinding } from './helpers/oauth-env.js';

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

  it('allows the Mcp-Name header in CORS preflights', async () => {
    const res = await handleOAuthMcp(new Request(`${ISSUER}/mcp`, { method: 'OPTIONS' }), envWith(api()), ctxFor());
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('Mcp-Name');
  });
});

describe('wrangler.jsonc', () => {
  it('ships MCP Events off in production and in staging (staging vars are not inherited)', () => {
    const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
    expect(config.match(/"MCP_EVENTS_ENABLED":\s*"false"/g)).toHaveLength(2);
    expect(config).not.toMatch(/"MCP_EVENTS_ENABLED":\s*"true"/);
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

  it('is not required on events/list', async () => {
    const { res } = await send(envWith(api()), 'events/list', undefined, { 'Mcp-Name': 'anything' });
    expect(res.status).toBe(200);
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
    expect(callbackReason('http_status', 404)).toBe('http_4xx');
    expect(callbackReason('http_status', 503)).toBe('http_5xx');
    for (const reason of ['redirect', 'bad_response', 'echo', 'mismatch', 'anything']) {
      expect(callbackReason(reason, 302)).toBe('challenge_failed');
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
