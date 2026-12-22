/**
 * Destination numbers are whole numbers within the API's bounds (api routes/destinations.ts: every
 * one is an INTEGER column, and a fraction is a 400, a 500 before): timeout_ms 1000-60000,
 * batch_size 1-1000, batch_window_seconds 0-300, and throttle rateLimit / queueLimit 1-100000 and
 * maxConcurrency 1-1000. batch_size and batch_window_seconds are stored but don't change batching,
 * and the descriptions say so. Mocked API only.
 */

import { describe, it, expect } from 'vitest';
import { handleMcpRequest } from '../src/http/handler.js';
import { allTools, parseToolArgs, toolInputSchema } from '../src/catalog.js';
import { json, mcpPost, rpc, scriptedBinding } from './helpers/oauth-env.js';

const tool = (name: string) => allTools.find((t) => t.name === name)!;

const CREATE = { tool: 'hookbase_create_destination', base: { name: 'Lake', type: 's3', config: { bucket: 'b' } } };
const UPDATE = { tool: 'hookbase_update_destination', base: { destination_id: 'd1' } };

// [field, lowest, highest]
const BOUNDS: Array<[string, number, number]> = [
  ['timeout_ms', 1000, 60000],
  ['batch_size', 1, 1000],
  ['batch_window_seconds', 0, 300],
];

const THROTTLE: Array<[string, number, Record<string, unknown>]> = [
  ['rateLimit', 100000, { mode: 'rate', rateUnit: 'second' }],
  ['maxConcurrency', 1000, { mode: 'concurrency' }],
  ['queueLimit', 100000, { mode: 'concurrency', maxConcurrency: 5 }],
];

describe('destination numbers', () => {
  for (const { tool: name, base } of [CREATE, UPDATE]) {
    describe(name, () => {
      it.each(BOUNDS)('%s takes whole numbers from %i to %i only', (field, lo, hi) => {
        const parse = (v: unknown) => parseToolArgs(tool(name), { ...base, [field]: v });
        expect(parse(lo).ok).toBe(true);
        expect(parse(hi).ok).toBe(true);
        expect(parse(lo + 2.5)).toEqual({ ok: false, error: `${field}: Expected integer, received float` });
        expect(parse(lo - 1).ok).toBe(false);
        expect(parse(hi + 1).ok).toBe(false);
      });

      it.each(THROTTLE)('throttle.%s takes whole numbers from 1 to %i only', (field, hi, rest) => {
        const parse = (v: unknown) => parseToolArgs(tool(name), { ...base, throttle: { ...rest, [field]: v } });
        expect(parse(1).ok).toBe(true);
        expect(parse(hi).ok).toBe(true);
        expect(parse(2.5)).toEqual({ ok: false, error: `throttle.${field}: Expected integer, received float` });
        expect(parse(0).ok).toBe(false);
        expect(parse(hi + 1).ok).toBe(false);
      });

      it('says batch_size and batch_window_seconds do not change batching', () => {
        const props = (toolInputSchema(tool(name)) as { properties: Record<string, { type?: string; description?: string }> }).properties;
        for (const field of ['batch_size', 'batch_window_seconds']) {
          expect(props[field].type, field).toBe('integer');
          expect(props[field].description, field).toMatch(/Accepted and stored, but it doesn't change batching/);
          expect(props[field].description, field).toMatch(/at most 24 events and waits at most 30 seconds/);
          expect(props[field].description, field).toMatch(/a queue destination sends one message per delivery/);
          expect(props[field].description, field).not.toMatch(/flush/i);
        }
        expect(props.timeout_ms.type).toBe('integer');
      });
    });
  }

  it('create_destination sends the numbers as given', async () => {
    const api = scriptedBinding((req, url) => {
      if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }] });
      if (req.method === 'POST' && url.pathname === '/api/organizations/org-1/destinations') {
        return json({ destination: { id: 'd1', name: 'Lake', slug: 'lake', type: 's3' } }, 201);
      }
      return json({ error: 'unexpected' }, 500);
    });
    const args = { ...CREATE.base, timeout_ms: 5000, batch_size: 100, batch_window_seconds: 60, throttle: { mode: 'rate', rateLimit: 10, rateUnit: 'second' } };
    const req = mcpPost('https://mcp.test/mcp', rpc('tools/call', { name: CREATE.tool, arguments: args }), { Authorization: 'Bearer whr_destination_numbers' });
    await handleMcpRequest(req, 'https://api.test.local', { fetch: api.fetch });
    const sent = api.calls.filter((c) => !c.url.endsWith('/api/auth/me')).map((c) => JSON.parse(c.body));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ timeoutMs: 5000, batchSize: 100, batchWindowSeconds: 60, throttle: { mode: 'rate', rateLimit: 10, rateUnit: 'second' } });
  });
});
