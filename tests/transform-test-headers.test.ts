/**
 * POST /transforms/test takes optional request headers (api transforms/inboundHeaders.ts): at most
 * 100 string values, and only the headers a delivery's transform sees reach the transform; the
 * reply's droppedHeaders names the rest. Transforms get those headers at delivery too.
 * - hookbase_test_transform sends headers only when given, refuses a non-string value or more than
 *   100 before calling the API, and returns the API's body as sent (droppedHeaders, a 200 refusal
 *   with code INVALID_HEADERS, a 429 with code and retryAfter).
 * - The descriptions name the six headers and how each engine reads them.
 * Mocked API only.
 */

import { describe, it, expect } from 'vitest';
import { handleMcpRequest } from '../src/http/handler.js';
import { allTools, toolInputSchema } from '../src/catalog.js';
import { TRANSFORM_HEADER_NAMES } from '../src/tools/transforms.js';
import { json, mcpPost, rpc, scriptedBinding } from './helpers/oauth-env.js';

const API_URL = 'https://api.test.local';
const CALL = 'POST /api/organizations/org-1/transforms/test';

let keyCounter = 0;

async function testTransform(args: Record<string, unknown>, reply: () => Response) {
  const api = scriptedBinding((req, url) => {
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }] });
    if (`${req.method} ${url.pathname}` === CALL) return reply();
    return json({ error: `unexpected ${req.method} ${url.pathname}` }, 500);
  });
  const req = mcpPost('https://mcp.test/mcp', rpc('tools/call', { name: 'hookbase_test_transform', arguments: args }), { Authorization: `Bearer whr_transform_headers_${++keyCounter}` });
  const res = await handleMcpRequest(req, API_URL, { fetch: api.fetch });
  const body = await res.json() as { result?: { isError: boolean; content: Array<{ text: string }> }; error?: { message: string } };
  const sent = api.calls.filter((c) => !c.url.endsWith('/api/auth/me'));
  return {
    sent: sent.map((c) => JSON.parse(c.body) as Record<string, unknown>),
    rpcError: body.error?.message,
    isError: body.result?.isError,
    output: body.result ? JSON.parse(body.result.content[0].text) as Record<string, unknown> : undefined,
  };
}

const CODE = 'headers["x-github-event"]';

describe('hookbase_test_transform headers', () => {
  it('sends headers as given and returns droppedHeaders from the reply', async () => {
    const reply = { success: true, result: 'push', contentType: 'application/json', droppedHeaders: ['x-custom'] };
    const headers = { 'X-GitHub-Event': 'push', 'X-Custom': '1' };
    const { sent, isError, output } = await testTransform({ code: CODE, transform_type: 'javascript', payload: { a: 1 }, headers }, () => json(reply));
    expect(sent).toStrictEqual([{ code: CODE, payload: { a: 1 }, transformType: 'javascript', inputFormat: 'json', outputFormat: 'json', headers }]);
    expect(isError).toBe(false);
    expect(output).toStrictEqual(reply);
  });

  it('sends no headers key when none are given', async () => {
    const { sent } = await testTransform({ code: '$', payload: {} }, () => json({ success: true, result: {}, contentType: 'application/json' }));
    expect(sent[0]).not.toHaveProperty('headers');
  });

  it('accepts 100 headers and refuses 101 before calling the API', async () => {
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`x-h-${i}`, 'v']));
    const ok = await testTransform({ code: '$', headers: many(100) }, () => json({ success: true, result: null, contentType: 'application/json' }));
    expect(ok.sent).toHaveLength(1);
    const over = await testTransform({ code: '$', headers: many(101) }, () => json({ success: true }));
    expect(over.sent).toEqual([]);
    expect(over.rpcError).toMatch(/^Invalid arguments for hookbase_test_transform: headers: Object must have at most 100 keys/);
  });

  it.each([
    [{ 'x-github-event': 1 }, /headers\.x-github-event: Expected string, received number/],
    [['x-github-event'], /headers: Expected object, received array/],
    ['x-github-event: push', /headers: Expected object, received string/],
  ])('refuses headers %j before calling the API', async (headers, message) => {
    const { sent, rpcError } = await testTransform({ code: '$', headers }, () => json({ success: true }));
    expect(sent).toEqual([]);
    expect(rpcError).toMatch(message);
  });

  it('returns the API\'s 200 INVALID_HEADERS refusal as an error, with its code', async () => {
    const refusal = { success: false, error: 'headers must be an object of header names to string values', code: 'INVALID_HEADERS' };
    const { isError, output } = await testTransform({ code: '$', headers: { a: 'b' } }, () => json(refusal));
    expect(isError).toBe(true);
    expect(output).toStrictEqual(refusal);
  });

  it('returns a failed run with its droppedHeaders', async () => {
    const reply = { success: false, error: 'Cannot read properties of undefined', droppedHeaders: ['authorization'] };
    const { isError, output } = await testTransform({ code: CODE, transform_type: 'javascript', headers: { Authorization: 'Bearer x' } }, () => json(reply));
    expect(isError).toBe(true);
    expect(output).toStrictEqual(reply);
  });

  it('returns a rate-limit refusal with its code and retryAfter', async () => {
    const refusal = { success: false, error: 'Too many transform tests. Try again in 12s.', code: 'RATE_LIMITED', retryAfter: 12 };
    const { output } = await testTransform({ code: '$' }, () => json(refusal, 429));
    expect(output).toStrictEqual({ error: refusal.error, code: 'RATE_LIMITED', retryAfter: 12 });
  });

  it('names the six headers and how each engine reads them', () => {
    type Schema = { description?: string; properties?: Record<string, Schema>; type?: string };
    const props = (name: string) => (toolInputSchema(allTools.find((t) => t.name === name)!) as Schema).properties!;
    const headers = props('hookbase_test_transform').headers;
    const code = props('hookbase_create_transform').code.description!;
    expect(headers.type).toBe('object');
    expect([...TRANSFORM_HEADER_NAMES]).toEqual(['content-type', 'user-agent', 'x-github-event', 'x-gitlab-event', 'stripe-signature', 'x-hookbase-hop']);
    for (const text of [headers.description!, code]) {
      expect(text).toContain('content-type, user-agent, x-github-event, x-gitlab-event, stripe-signature and x-hookbase-hop');
      expect(text).toContain('JavaScript, TypeScript and Liquid read them as headers');
      expect(text).toContain('$headers.`x-github-event` or $lookup($headers, \'x-github-event\')');
      expect(text).toContain('JMESPath, JSON Logic and XSLT see the payload only');
    }
    expect(headers.description).toMatch(/at most 100.*droppedHeaders/s);
    expect(code).toMatch(/storage destinations, shadow copies, fixtures and outbound subscriptions pass no headers/);
    expect(code).toContain('eventId, sourceId ($eventId, $sourceId in JSONata and jq)');
  });
});
