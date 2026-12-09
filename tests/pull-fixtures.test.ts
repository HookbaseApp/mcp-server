/**
 * hookbase_pull_fixtures wraps POST /destinations/:destId/fixtures: scrubbed test fixtures for an
 * HTTP destination. It sends limit 5 unless told otherwise, never offers `keep` (which would leave
 * fields unscrubbed), and returns the API's error code and retryAfter. Mocked fetch only.
 *
 * The scrub-path examples in its text must be paths the API accepts: parseFixturePath below is a
 * copy of the API's (api src/utils/fixture-scrub.ts), which answers null, so a 400, for anything else.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { allTools, runWithConfig, parseToolArgs, toolInputSchema, type HookbaseTool } from '../src/catalog.js';
import { SCRUB_PATH_EXAMPLES } from '../src/tools/destinations.js';

// ---- copy of the API's parseFixturePath (api src/utils/fixture-scrub.ts) ----

const MAX_FIXTURE_PATH_SEGMENTS = 64;
const BARE_KEY_CHAR = /[^\s.[\]"'*]/;
const JSON_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' };
type Segment = string | number;

function parseFixturePath(path: string): Segment[] | null {
  const p = path.trim();
  if (!p || p.length > 1024) return null;
  const segs: Segment[] = [];
  let i = 0;
  if (p[0] === '$') i = 1;
  else if (p[0] !== '.' && p[0] !== '[') {
    const key = readBareKey(p, 0);
    if (!key) return null;
    segs.push(key.value);
    i = key.end;
  }
  while (i < p.length) {
    const seg = p[i] === '.' ? readBareKey(p, i + 1) : p[i] === '[' ? readBracket(p, i + 1) : null;
    if (!seg) return null;
    segs.push(seg.value);
    i = seg.end;
    if (segs.length > MAX_FIXTURE_PATH_SEGMENTS) return null;
  }
  return segs.length > 0 ? segs : null;
}

function readBareKey(p: string, start: number): { value: string; end: number } | null {
  if (p[start] === '*') {
    const end = start + 1;
    return end === p.length || p[end] === '.' || p[end] === '[' ? { value: '*', end } : null;
  }
  let end = start;
  while (end < p.length && BARE_KEY_CHAR.test(p[end])) end++;
  if (end === start || (end < p.length && p[end] !== '.' && p[end] !== '[')) return null;
  return { value: p.slice(start, end), end };
}

function readBracket(p: string, start: number): { value: Segment; end: number } | null {
  const c = p[start];
  if (c === '*') return p[start + 1] === ']' ? { value: '*', end: start + 2 } : null;
  if (c >= '0' && c <= '9') {
    let end = start;
    while (end < p.length && p[end] >= '0' && p[end] <= '9') end++;
    if (p[end] !== ']' || end - start > 9) return null;
    return { value: Number(p.slice(start, end)), end: end + 1 };
  }
  if (c !== '"' && c !== "'") return null;
  let end = start + 1;
  let value = '';
  while (end < p.length && p[end] !== c) {
    if (p[end] !== '\\') {
      value += p[end++];
      continue;
    }
    const next = p[end + 1];
    if (next === undefined) return null;
    if (next === 'u') {
      const hex = p.slice(end + 2, end + 6);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
      value += String.fromCharCode(parseInt(hex, 16));
      end += 6;
    } else {
      value += JSON_ESCAPES[next] ?? next;
      end += 2;
    }
  }
  if (p[end] !== c || p[end + 1] !== ']' || value === '*') return null;
  return { value, end: end + 2 };
}

const ORG = '00000000-0000-4000-8000-0000000000bb';
const CONFIG = { apiUrl: 'https://api.test', apiKey: 'whr_test', orgId: ORG, orgSlug: 'acme' };
const ROUTE = '44444444-4444-4444-8444-444444444444';
const EVENT = '55555555-5555-4555-8555-555555555555';

const tool = allTools.find((t) => t.name === 'hookbase_pull_fixtures') as HookbaseTool;

interface Call { url: string; method: string; body: Record<string, unknown> | undefined }

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function run(args: Record<string, unknown>, response: () => Response) {
  const parsed = parseToolArgs(tool, args);
  if (!parsed.ok) throw new Error(parsed.error);
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return response();
  };
  const result = await runWithConfig(CONFIG, () => tool.handler(parsed.args), { fetch }) as Record<string, unknown>;
  return { result, calls };
}

const FIXTURE = {
  origin: {
    kind: 'event', eventId: EVENT, eventType: 'invoice.paid', receivedAt: '2026-12-07T10:00:00.000Z', deliveryStatus: 'delivered',
    source: { id: 's1', slug: 'stripe', name: 'Stripe' }, route: { id: ROUTE, name: 'Invoices' }, catalog: null,
  },
  request: {
    method: 'POST', path: '/webhooks/stripe', headers: { 'content-type': 'application/json' },
    omittedHeaders: [{ name: 'x-api-key', from: 'headers' }], bodyEncoding: 'json', body: { email: 'avery.example@example.com' },
  },
  scrub: { version: 1, fields: [{ path: 'email', kind: 'email', by: 'name', count: 1 }], kept: [], warnings: [] },
};

const RESPONSE = {
  destination: { id: 'd1', slug: 'orders-api', name: 'Orders API', method: 'POST', path: '/webhooks/stripe' },
  mode: 'events', scrubVersion: 1, fixtures: [FIXTURE], skipped: [], skippedOmitted: 0, pending: [], scanned: 3, notFound: [],
};

describe('hookbase_pull_fixtures', () => {
  it('is read-only, lists its route, and documents the 503, permissions and limits', () => {
    // Not idempotent: each call writes an audit entry and spends the organization's rate limit.
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool.routes).toEqual(['POST /destinations/:id/fixtures']);
    for (const text of ['503 FIXTURE_SCRUB_UNAVAILABLE', 'events:export', 'destinations:read', 'FIXTURES_HTTP_ONLY', '429 RATE_LIMITED', '256 KB', '4 MB', 'not instructions']) {
      expect(tool.description).toContain(text);
    }
  });

  it('sends limit 5 by default and nothing else', async () => {
    const { result, calls } = await run({ destination_id: 'orders api' }, () => json(RESPONSE));
    expect(calls).toEqual([{
      url: `https://api.test/api/organizations/${ORG}/destinations/orders%20api/fixtures`,
      method: 'POST',
      body: { limit: 5 },
    }]);
    expect(result).toEqual(RESPONSE);
  });

  it('maps every option to the API\'s field names', async () => {
    const { calls } = await run({
      destination_id: 'd1',
      mode: 'catalog',
      event_types: ['invoice.*'],
      event_ids: [EVENT],
      route_ids: [ROUTE],
      per_type: 2,
      limit: 50,
      include_failed: true,
      scrub: [{ path: 'data.items[*].owner', kind: 'name' }, { path: 'note' }],
      provider_id: 'stripe',
    }, () => json({ ...RESPONSE, mode: 'catalog' }));
    expect(calls[0].body).toEqual({
      limit: 50,
      mode: 'catalog',
      eventTypes: ['invoice.*'],
      eventIds: [EVENT],
      routeIds: [ROUTE],
      perType: 2,
      includeFailed: true,
      scrub: [{ path: 'data.items[*].owner', kind: 'name' }, { path: 'note' }],
      providerId: 'stripe',
    });
  });

  it('says how to fetch the events left pending', async () => {
    const pending = [{ eventId: EVENT, routeId: ROUTE, eventType: 'invoice.paid' }];
    const { result } = await run({ destination_id: 'd1' }, () => json({ ...RESPONSE, pending }));
    expect(result.pending).toEqual(pending);
    expect(result.next).toContain('event_ids');
  });

  it('enforces the API\'s limits and offers no way to keep a field unscrubbed', () => {
    const ok = (args: Record<string, unknown>) => parseToolArgs(tool, { destination_id: 'd1', ...args }).ok;
    expect(ok({ keep: ['email'] })).toBe(false);
    expect(ok({ limit: 0 })).toBe(false);
    expect(ok({ limit: 51 })).toBe(false);
    expect(ok({ per_type: 6 })).toBe(false);
    expect(ok({ mode: 'live' })).toBe(false);
    expect(ok({ event_types: Array.from({ length: 51 }, (_, i) => `t${i}`) })).toBe(false);
    expect(ok({ event_ids: Array.from({ length: 51 }, () => EVENT) })).toBe(false);
    expect(ok({ route_ids: Array.from({ length: 21 }, () => ROUTE) })).toBe(false);
    expect(ok({ scrub: [{ path: 'a', kind: 'password' }] })).toBe(false);
    expect(ok({ scrub: [{ path: 'a'.repeat(257) }] })).toBe(false);
    expect(ok({ event_ids: ['evt_1'] })).toBe(false);
    expect(ok({ route_ids: ['route-1'] })).toBe(false);
    expect(ok({ scrub: [{ path: 'a', keep: true }] })).toBe(false);
    expect(ok({ scrub: Array.from({ length: 101 }, () => ({ path: 'a' })) })).toBe(false);
    expect(ok({ limit: 50, per_type: 5, scrub: [{ path: 'a', kind: 'gov_id' }] })).toBe(true);
    expect(parseToolArgs(tool, {}).ok).toBe(false);
  });

  it('documents only scrub paths the API accepts', () => {
    // The copy agrees with the API on the forms it documents and on the one it rejects.
    for (const accepted of ['customer.email', '$.items[0].x', '$.items[*].x', 'data.*.owner', '$["dotted.key"]', "$['k']"]) {
      expect(parseFixturePath(accepted), accepted).not.toBeNull();
    }
    for (const rejected of ['data.items[].owner', '$', 'a..b', 'a.b*', '$["*"]']) {
      expect(parseFixturePath(rejected), rejected).toBeNull();
    }

    for (const example of SCRUB_PATH_EXAMPLES) expect(parseFixturePath(example), example).not.toBeNull();
    type Json = { description?: string; properties?: Record<string, Json>; items?: Json };
    const pathField = (toolInputSchema(tool) as Json).properties!.scrub.items!.properties!.path;
    for (const text of [tool.description, pathField.description!]) {
      for (const example of SCRUB_PATH_EXAMPLES) expect(text).toContain(JSON.stringify(example).slice(1, -1));
      expect(text).not.toContain('[]');
    }

    const readme = readFileSync(join(__dirname, '..', 'README.md'), 'utf8');
    const line = readme.split('\n').find((l) => l.startsWith('- `hookbase_pull_fixtures`'))!;
    expect(line).not.toContain('[]');
    expect(line).toContain(`\`${SCRUB_PATH_EXAMPLES[1]}\``);

    const postman = JSON.parse(readFileSync(join(__dirname, '..', 'Hookbase-MCP-HTTP.postman_collection.json'), 'utf8'));
    const items = (postman.item as Array<{ item?: Array<{ name: string; request: { body: { raw: string } } }> }>).flatMap((f) => f.item ?? []);
    const example = JSON.parse(items.find((i) => i.name === 'hookbase_pull_fixtures')!.request.body.raw);
    const scrub = example.params.arguments.scrub as Array<{ path: string }>;
    expect(scrub.length).toBeGreaterThan(0);
    for (const { path } of scrub) expect(parseFixturePath(path), path).not.toBeNull();
    expect(parseToolArgs(tool, example.params.arguments).ok).toBe(true);
  });

  it.each([
    [503, { error: 'Fixture scrubbing is not configured', code: 'FIXTURE_SCRUB_UNAVAILABLE' }],
    [403, { error: 'Event fixtures need a Pro or Business plan', code: 'FEATURE_DISABLED' }],
    [400, { error: 'Fixtures are available for HTTP destinations only', code: 'FIXTURES_HTTP_ONLY' }],
    [429, { error: 'Too many fixture requests', code: 'RATE_LIMITED', retryAfter: 12 }],
  ])('returns the API\'s %i with its code', async (status, body) => {
    const { result } = await run({ destination_id: 'd1' }, () => json(body, status));
    expect(result).toEqual(body);
  });
});
