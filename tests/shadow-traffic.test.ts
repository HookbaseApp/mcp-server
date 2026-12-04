/**
 * Shadow traffic (API migration 0153, api #163):
 * - create_destination sends purpose only when given and returns it; update_destination doesn't
 *   offer it (a destination's purpose never changes). list/get_destination return purpose.
 * - create_route sends sampleRate and mode only when given; update_route sends sampleRate and has
 *   no mode. list/get/create_route return mode and sampleRate (live / null on older APIs).
 * - list_shadow_deliveries calls GET /routes/:id/shadow-deliveries with limit and cursor, and
 *   returns every field of each copy plus nextCursor.
 * - Errors from these tools carry the API's code (SHADOW_URL_REFUSED, SAMPLE_RATE_NOT_ALLOWED...).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const SOURCE_UUID = '11111111-2222-4333-8444-555555555555';
const ROUTE_UUID = '22222222-3333-4444-8555-666666666666';
const TUNNEL_URL = 'https://api.hookbase.app/t/my-laptop/webhooks/stripe';

type Tool = {
  handler: (args: never) => Promise<unknown>;
  inputSchema: { safeParse: (v: unknown) => { success: boolean } };
  annotations?: Record<string, boolean>;
  description: string;
};

/** Stubs fetch with /api/auth/me plus `routes` (first matching url substring + method wins). */
async function setup(routes: Array<{ match: string; method?: string; response: () => Response }> = []) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/api/auth/me')) {
      return json({ organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme' }] });
    }
    const route = routes.find(r => url.includes(r.match) && (!r.method || r.method === method));
    if (!route) throw new Error(`unexpected fetch: ${method} ${url}`);
    return route.response();
  }));
  const { initConfig } = await import('../src/lib/config.js');
  await initConfig();
  const { allTools } = await import('../src/tools/index.js');
  const tool = (name: string) => {
    const t = allTools.find(x => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t as unknown as Tool;
  };
  return { calls: () => calls.filter(c => !c.url.endsWith('/api/auth/me')), tool };
}

const COPY = {
  id: '33333333-4444-4555-8666-777777777777',
  eventId: '44444444-5555-4666-8777-888888888888',
  routeId: ROUTE_UUID,
  destinationId: '55555555-6666-4777-8888-999999999999',
  status: 'failed',
  reason: 'http_status',
  statusCode: 500,
  latencyMs: 812,
  error: 'HTTP 500',
  responseExcerpt: '{"error":"boom"}',
  scrubbedValues: 4,
  createdAt: '2026-12-04T10:00:00.123Z',
  completedAt: '2026-12-04T10:00:01.000Z',
};

describe('shadow traffic', () => {
  beforeEach(() => {
    process.env.HOOKBASE_API_KEY = 'whr_test_key';
    process.env.HOOKBASE_API_URL = 'https://api.test.local';
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('destinations', () => {
    it('create_destination sends purpose "shadow" and returns it, with the next steps', async () => {
      const { tool, calls } = await setup([{
        match: '/api/organizations/org_1/destinations', method: 'POST',
        response: () => json({ destination: { id: 'd1', name: 'Laptop', slug: 'laptop', type: 'http', url: TUNNEL_URL, purpose: 'shadow', hasSigningSecret: true, signingSecret: 'whsec_x' } }),
      }]);
      const result = await tool('hookbase_create_destination').handler({ name: 'Laptop', url: TUNNEL_URL, purpose: 'shadow' } as never) as {
        message: string; destination: Record<string, unknown>;
      };
      expect(calls()[0].body).toMatchObject({ type: 'http', url: TUNNEL_URL, purpose: 'shadow' });
      expect(result.destination).toMatchObject({ id: 'd1', purpose: 'shadow', signingSecret: 'whsec_x' });
      expect(result.message).toContain('Save signingSecret now');
      expect(result.message).toContain('hookbase_create_route');
      expect(result.message).toContain('hookbase_list_shadow_deliveries');
    });

    it('create_destination leaves purpose out when not given and reports live', async () => {
      const { tool, calls } = await setup([{
        match: '/destinations', method: 'POST',
        // An API before shadow traffic: no purpose in the reply.
        response: () => json({ destination: { id: 'd2', name: 'Prod', slug: 'prod', type: 'http', url: 'https://x.test', hasSigningSecret: true, signingSecret: 'whsec_y' } }),
      }]);
      const result = await tool('hookbase_create_destination').handler({ name: 'Prod', url: 'https://x.test' } as never) as {
        message: string; destination: Record<string, unknown>;
      };
      expect(calls()[0].body).not.toHaveProperty('purpose');
      expect(result.destination.purpose).toBe('live');
      expect(result.message).not.toContain('shadow');
    });

    it('create_destination accepts only live and shadow', async () => {
      const { tool } = await setup();
      const create = tool('hookbase_create_destination');
      expect(create.inputSchema.safeParse({ name: 'x', url: 'https://x.test', purpose: 'live' }).success).toBe(true);
      expect(create.inputSchema.safeParse({ name: 'x', url: 'https://x.test', purpose: 'shadow' }).success).toBe(true);
      expect(create.inputSchema.safeParse({ name: 'x', url: 'https://x.test', purpose: 'preview' }).success).toBe(false);
      expect(create.inputSchema.safeParse({ name: 'x', url: 'https://x.test', purpose: null }).success).toBe(false);
    });

    it.each([
      [400, 'SHADOW_URL_REFUSED', 'A shadow destination URL may not point at Hookbase'],
      [400, 'SHADOW_TUNNEL_NOT_FOUND', 'No tunnel "nope" in this organization.'],
      [400, 'SHADOW_DESTINATION_HTTP_ONLY', 'A shadow destination must be an HTTP destination (type "http")'],
      [400, 'SHADOW_STATIC_IP_UNSUPPORTED', "A shadow destination can't use a static IP"],
      [403, 'FEATURE_DISABLED', 'Shadow routes require a Pro or Business plan'],
    ])('create_destination returns a %i %s with its code', async (status, code, error) => {
      const { tool } = await setup([{ match: '/destinations', method: 'POST', response: () => json({ error, code }, status) }]);
      const result = await tool('hookbase_create_destination').handler({ name: 'x', url: TUNNEL_URL, purpose: 'shadow' } as never);
      expect(result).toEqual({ error, code });
    });

    it('update_destination does not offer purpose, and returns a 409 PURPOSE_IMMUTABLE with its code', async () => {
      const { tool } = await setup([{
        match: '/destinations/d1', method: 'PATCH',
        response: () => json({ error: 'A destination\'s purpose can\'t change (this one is "shadow"). Create a new destination instead.', code: 'PURPOSE_IMMUTABLE' }, 409),
      }]);
      const update = tool('hookbase_update_destination');
      expect(update.inputSchema.safeParse({ destination_id: 'd1', purpose: 'live' }).success).toBe(false);
      expect(update.description).toContain('purpose (live or shadow) cannot be changed');
      const result = await update.handler({ destination_id: 'd1', url: 'https://x.test' } as never) as Record<string, unknown>;
      expect(result.code).toBe('PURPOSE_IMMUTABLE');
    });

    it('list_destinations and get_destination return purpose, live when the API sends none', async () => {
      const { tool } = await setup([
        { match: '/destinations/d1', method: 'GET', response: () => json({ destination: { id: 'd1', name: 'L', slug: 'l', type: 'http', url: TUNNEL_URL, method: 'POST', purpose: 'shadow' } }) },
        {
          match: '/destinations', method: 'GET',
          response: () => json({
            destinations: [
              { id: 'd1', name: 'L', slug: 'l', type: 'http', url: TUNNEL_URL, method: 'POST', purpose: 'shadow' },
              { id: 'd2', name: 'P', slug: 'p', type: 'http', url: 'https://x.test', method: 'POST' },
            ],
            pagination: { total: 2, page: 1, pageSize: 20 },
          }),
        },
      ]);
      const list = await tool('hookbase_list_destinations').handler({} as never) as { destinations: Array<Record<string, unknown>> };
      expect(list.destinations.map(d => d.purpose)).toEqual(['shadow', 'live']);
      const get = await tool('hookbase_get_destination').handler({ destination_id: 'd1' } as never) as { destination: Record<string, unknown> };
      expect(get.destination.purpose).toBe('shadow');
    });
  });

  describe('routes', () => {
    it('create_route sends sampleRate and mode and returns them', async () => {
      const { tool, calls } = await setup([{
        match: '/api/organizations/org_1/routes', method: 'POST',
        response: () => json({ route: { id: 'r1', name: 'Stripe to laptop', sourceId: SOURCE_UUID, destinationId: 'd1', mode: 'shadow', sampleRate: 0.05 } }),
      }]);
      const result = await tool('hookbase_create_route').handler({
        name: 'Stripe to laptop', source_id: SOURCE_UUID, destination_id: 'd1', sample_rate: 0.05, mode: 'shadow',
      } as never) as { route: Record<string, unknown> };
      expect(calls()[0].body).toMatchObject({ sourceId: SOURCE_UUID, destinationId: 'd1', sampleRate: 0.05, mode: 'shadow' });
      expect(result.route).toEqual({ id: 'r1', name: 'Stripe to laptop', sourceId: SOURCE_UUID, destinationId: 'd1', mode: 'shadow', sampleRate: 0.05 });
    });

    it('create_route leaves sampleRate and mode out when not given (a live route refuses sampleRate)', async () => {
      const { tool, calls } = await setup([{
        match: '/routes', method: 'POST',
        // An API before shadow traffic: no mode or sampleRate in the reply.
        response: () => json({ route: { id: 'r2', name: 'Live', sourceId: SOURCE_UUID, destinationId: 'd2' } }),
      }]);
      const result = await tool('hookbase_create_route').handler({ name: 'Live', source_id: SOURCE_UUID, destination_id: 'd2' } as never) as {
        route: Record<string, unknown>;
      };
      expect(calls()[0].body).not.toHaveProperty('sampleRate');
      expect(calls()[0].body).not.toHaveProperty('mode');
      expect(result.route).toMatchObject({ mode: 'live', sampleRate: null });
    });

    it('sample_rate is bounded to 0.0001..1 on create and update; mode is live or shadow, on create only', async () => {
      const { tool } = await setup();
      const create = tool('hookbase_create_route');
      const update = tool('hookbase_update_route');
      const base = { name: 'x', source_id: SOURCE_UUID, destination_id: 'd1' };
      for (const rate of [0.0001, 0.05, 0.5, 1]) {
        expect(create.inputSchema.safeParse({ ...base, sample_rate: rate }).success, String(rate)).toBe(true);
        expect(update.inputSchema.safeParse({ route_id: 'r1', sample_rate: rate }).success, String(rate)).toBe(true);
      }
      for (const rate of [0, 0.00009, -0.5, 1.0001, 5, null, '0.5']) {
        expect(create.inputSchema.safeParse({ ...base, sample_rate: rate }).success, String(rate)).toBe(false);
        expect(update.inputSchema.safeParse({ route_id: 'r1', sample_rate: rate }).success, String(rate)).toBe(false);
      }
      expect(create.inputSchema.safeParse({ ...base, mode: 'shadow' }).success).toBe(true);
      expect(create.inputSchema.safeParse({ ...base, mode: 'live' }).success).toBe(true);
      expect(create.inputSchema.safeParse({ ...base, mode: 'preview' }).success).toBe(false);
      // A route's mode never changes, so update has nothing to assert it against usefully.
      expect(update.inputSchema.safeParse({ route_id: 'r1', mode: 'shadow' }).success).toBe(false);
    });

    it.each([
      [400, 'SAMPLE_RATE_NOT_ALLOWED', 'sampleRate applies only to a route to a shadow destination; a live route delivers every matching event'],
      [400, 'ROUTE_MODE_MISMATCH', 'This route\'s destination is a live destination, so the route\'s mode is "live", not "shadow".'],
      [403, 'FEATURE_DISABLED', 'Shadow routes require a Pro or Business plan'],
    ])('create_route returns a %i %s with its code', async (status, code, error) => {
      const { tool } = await setup([{ match: '/routes', method: 'POST', response: () => json({ error, code }, status) }]);
      const result = await tool('hookbase_create_route').handler({
        name: 'x', source_id: SOURCE_UUID, destination_id: 'd1', sample_rate: 0.5, mode: 'shadow',
      } as never);
      expect(result).toEqual({ error, code });
    });

    it('update_route sends sampleRate, and returns a 409 ROUTE_PURPOSE_CONFLICT with its code', async () => {
      const { tool, calls } = await setup([
        { match: '/routes/r1', method: 'PATCH', response: () => json({ success: true }) },
        {
          match: '/routes/r2', method: 'PATCH',
          response: () => json({ error: "A route can't move between a live and a shadow destination; create a new route instead", code: 'ROUTE_PURPOSE_CONFLICT' }, 409),
        },
      ]);
      const update = tool('hookbase_update_route');
      expect(await update.handler({ route_id: 'r1', sample_rate: 0.25 } as never)).toEqual({ message: 'Route updated successfully' });
      expect(calls()[0].body).toEqual({ sampleRate: 0.25 });

      await update.handler({ route_id: 'r1', name: 'renamed' } as never);
      expect(calls()[1].body).toEqual({ name: 'renamed' });

      const refused = await update.handler({ route_id: 'r2', destination_id: 'd-live' } as never);
      expect(refused).toMatchObject({ code: 'ROUTE_PURPOSE_CONFLICT' });
    });

    it('list_routes and get_route return mode and sampleRate, live and null when the API sends none', async () => {
      const { tool } = await setup([
        { match: '/routes/r1', method: 'GET', response: () => json({ route: { id: 'r1', name: 'S', sourceId: SOURCE_UUID, destinationId: 'd1', destName: 'L', priority: 0, isActive: true, mode: 'shadow', sampleRate: 0.05 } }) },
        {
          match: '/routes', method: 'GET',
          response: () => json({
            routes: [
              { id: 'r1', name: 'S', sourceId: SOURCE_UUID, destinationId: 'd1', priority: 0, isActive: true, mode: 'shadow', sampleRate: 0.05 },
              { id: 'r2', name: 'L', sourceId: SOURCE_UUID, destinationId: 'd2', priority: 0, isActive: true, mode: 'live', sampleRate: null },
              { id: 'r3', name: 'Old', sourceId: SOURCE_UUID, destinationId: 'd3', priority: 0, isActive: true },
            ],
            pagination: { total: 3, page: 1, pageSize: 20 },
          }),
        },
      ]);
      const list = await tool('hookbase_list_routes').handler({} as never) as { routes: Array<Record<string, unknown>> };
      expect(list.routes.map(r => [r.mode, r.sampleRate])).toEqual([['shadow', 0.05], ['live', null], ['live', null]]);
      const get = await tool('hookbase_get_route').handler({ route_id: 'r1' } as never) as { route: Record<string, unknown> };
      expect(get.route).toMatchObject({ mode: 'shadow', sampleRate: 0.05 });
    });
  });

  describe('hookbase_list_shadow_deliveries', () => {
    it('calls the route\'s shadow-deliveries log with limit and cursor, and returns every field', async () => {
      const { tool, calls } = await setup([{
        match: `/routes/${ROUTE_UUID}/shadow-deliveries`, method: 'GET',
        response: () => json({ shadowDeliveries: [COPY], nextCursor: 'cur_2' }),
      }]);
      const result = await tool('hookbase_list_shadow_deliveries').handler({ route_id: ROUTE_UUID, limit: 25, cursor: 'cur_1' } as never);
      const url = new URL(calls()[0].url);
      expect(calls()[0].method).toBe('GET');
      expect(url.pathname).toBe(`/api/organizations/org_1/routes/${ROUTE_UUID}/shadow-deliveries`);
      expect(Object.fromEntries(url.searchParams)).toEqual({ limit: '25', cursor: 'cur_1' });
      expect(result).toEqual({ shadowDeliveries: [COPY], nextCursor: 'cur_2' });
    });

    it('sends no query without limit or cursor, and fills absent fields with null', async () => {
      const { tool, calls } = await setup([{
        match: '/shadow-deliveries', method: 'GET',
        response: () => json({ shadowDeliveries: [{ id: 'c1', eventId: 'e1', routeId: 'r1', destinationId: 'd1', status: 'sending', createdAt: '2026-12-04T10:00:00.000Z' }] }),
      }]);
      const result = await tool('hookbase_list_shadow_deliveries').handler({ route_id: 'r1' } as never) as {
        shadowDeliveries: Array<Record<string, unknown>>; nextCursor: unknown;
      };
      expect(new URL(calls()[0].url).search).toBe('');
      expect(result.nextCursor).toBeNull();
      expect(result.shadowDeliveries[0]).toEqual({
        id: 'c1', eventId: 'e1', routeId: 'r1', destinationId: 'd1', status: 'sending',
        reason: null, statusCode: null, latencyMs: null, error: null, responseExcerpt: null, scrubbedValues: null,
        createdAt: '2026-12-04T10:00:00.000Z', completedAt: null,
      });
    });

    it('keeps the route id one path segment', async () => {
      const { tool, calls } = await setup([{ match: '/routes/', method: 'GET', response: () => json({ shadowDeliveries: [], nextCursor: null }) }]);
      await tool('hookbase_list_shadow_deliveries').handler({ route_id: '../sources/x?limit=1' } as never);
      expect(new URL(calls()[0].url).pathname).toBe('/api/organizations/org_1/routes/..%2Fsources%2Fx%3Flimit%3D1/shadow-deliveries');
    });

    it.each([
      [400, 'INVALID_CURSOR', 'Invalid cursor'],
      [400, 'VALIDATION_ERROR', 'limit must be an integer from 1 to 100'],
    ])('returns a %i %s with its code', async (status, code, error) => {
      const { tool } = await setup([{ match: '/shadow-deliveries', response: () => json({ error, code }, status) }]);
      expect(await tool('hookbase_list_shadow_deliveries').handler({ route_id: 'r1', cursor: 'bogus' } as never)).toEqual({ error, code });
    });

    it('returns a 404 for an unknown route', async () => {
      const { tool } = await setup([{ match: '/shadow-deliveries', response: () => json({ error: 'Route not found' }, 404) }]);
      expect(await tool('hookbase_list_shadow_deliveries').handler({ route_id: 'nope' } as never)).toEqual({ error: 'Route not found' });
    });

    it('takes route_id, limit 1..100 (an integer) and cursor, and nothing else', async () => {
      const { tool } = await setup();
      const schema = tool('hookbase_list_shadow_deliveries').inputSchema;
      expect(schema.safeParse({}).success).toBe(false);
      expect(schema.safeParse({ route_id: 'r1' }).success).toBe(true);
      expect(schema.safeParse({ route_id: 'r1', limit: 1, cursor: 'c' }).success).toBe(true);
      expect(schema.safeParse({ route_id: 'r1', limit: 100 }).success).toBe(true);
      for (const limit of [0, 101, 1.5, '50']) {
        expect(schema.safeParse({ route_id: 'r1', limit }).success, String(limit)).toBe(false);
      }
      expect(schema.safeParse({ route_id: 'r1', status: 'failed' }).success).toBe(false);
    });

    it('is read-only, and its description names every status and reason the API records', async () => {
      const { tool } = await setup();
      const t = tool('hookbase_list_shadow_deliveries');
      expect(t.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      // shadow_deliveries' statuses plus 'unknown', and ShadowReason in api workers/shadow-delivery-worker.ts.
      const words = [
        'sending', 'delivered', 'failed', 'skipped', 'unknown',
        'expired', 'paused', 'route_unavailable', 'inactive', 'source_mismatch', 'url_refused', 'tunnel_unavailable',
        'scrubber_unavailable', 'payload_unavailable', 'undecryptable', 'too_large', 'redaction_failed', 'non_json',
        'transform_unavailable', 'transform_failed', 'destination_config', 'timeout', 'network_error', 'http_status',
      ];
      for (const word of words) expect(t.description, word).toMatch(new RegExp(`\\b${word}\\b`));
    });
  });
});
