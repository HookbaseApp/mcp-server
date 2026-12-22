/**
 * Filters can be turned off (api migration 0164): PATCH /filters/:id takes isActive, and while a
 * filter is off the routes that use it by filterId forward every event that passes their schema.
 * - hookbase_update_filter's is_active is sent as isActive, only when given, and only as a boolean.
 * - The API's 400 for turning on a filter whose saved conditions it refuses reaches the model whole.
 * - Every filter and route condition field says it reads the payload, not the request headers.
 * Mocked API only.
 */

import { describe, it, expect } from 'vitest';
import { handleMcpRequest } from '../src/http/handler.js';
import { allTools, toolInputSchema } from '../src/catalog.js';
import { json, mcpPost, rpc, scriptedBinding } from './helpers/oauth-env.js';

const API_URL = 'https://api.test.local';
const ORG = '/api/organizations/org-1';

let keyCounter = 0;

/** Runs one tools/call against a mocked API that answers `call` with `reply`. */
async function callTool(name: string, args: Record<string, unknown>, call: string, reply: () => Response) {
  const api = scriptedBinding((req, url) => {
    if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }] });
    if (`${req.method} ${url.pathname}` === call) return reply();
    return json({ error: `unexpected ${req.method} ${url.pathname}` }, 500);
  });
  const req = mcpPost('https://mcp.test/mcp', rpc('tools/call', { name, arguments: args }), { Authorization: `Bearer whr_filter_active_${++keyCounter}` });
  const res = await handleMcpRequest(req, API_URL, { fetch: api.fetch });
  const body = await res.json() as { result?: { isError: boolean; content: Array<{ text: string }> }; error?: { message: string } };
  const sent = api.calls.filter((c) => !c.url.endsWith('/api/auth/me'));
  return { body, sent, bodies: sent.map((c) => (c.body ? JSON.parse(c.body) : undefined)) };
}

type Schema = { description?: string; properties?: Record<string, Schema>; items?: Schema; type?: string };

function field(tool: string, path: string[]): Schema {
  let node = toolInputSchema(allTools.find((t) => t.name === tool)!) as Schema;
  for (const key of path) node = (key === '[]' ? node.items : node.properties?.[key])!;
  return node;
}

describe('filter is_active', () => {
  it.each([false, true])('update_filter sends is_active %s as isActive', async (isActive) => {
    const { body, sent, bodies } = await callTool('hookbase_update_filter', { filter_id: 'f1', is_active: isActive }, `PATCH ${ORG}/filters/f1`, () => json({ success: true }));
    expect(sent.map((c) => c.method)).toEqual(['PATCH']);
    expect(bodies[0]).toStrictEqual({ isActive });
    expect(body.result?.isError).toBe(false);
    expect(JSON.parse(body.result!.content[0].text)).toEqual({ message: 'Filter updated' });
  });

  it('update_filter sends the other fields camelCase as before, and no isActive when not given', async () => {
    const conditions = [{ field: 'data.amount', operator: 'greater_than', value: 100 }];
    const { bodies } = await callTool(
      'hookbase_update_filter',
      { filter_id: 'f1', name: 'Big orders', description: null, conditions, logic: 'OR' },
      `PATCH ${ORG}/filters/f1`,
      () => json({ success: true }),
    );
    expect(bodies[0]).toStrictEqual({ name: 'Big orders', description: null, conditions, logic: 'OR' });
  });

  it.each(['false', 0, 1, null])('update_filter refuses is_active %j before calling the API', async (value) => {
    const { body, sent } = await callTool('hookbase_update_filter', { filter_id: 'f1', is_active: value }, `PATCH ${ORG}/filters/f1`, () => json({ success: true }));
    expect(sent).toEqual([]);
    expect(body.error?.message).toMatch(/^Invalid arguments for hookbase_update_filter: is_active: Expected boolean/);
  });

  it('returns the API\'s refusal to turn on a filter whose saved conditions are unsafe, with its code', async () => {
    const refusal = { error: 'saved conditions[0].value: regex "^(a+)+$" can backtrack catastrophically', code: 'REGEX_UNSAFE' };
    const { body } = await callTool('hookbase_update_filter', { filter_id: 'f1', is_active: true }, `PATCH ${ORG}/filters/f1`, () => json(refusal, 400));
    expect(body.result?.isError).toBe(true);
    expect(JSON.parse(body.result!.content[0].text)).toStrictEqual(refusal);
  });

  it('get_filter and list_filters pass isActive through', async () => {
    const filter = { id: 'f1', name: 'Big orders', slug: 'big-orders', conditions: [], logic: 'AND', isActive: false };
    const got = await callTool('hookbase_get_filter', { filter_id: 'f1' }, `GET ${ORG}/filters/f1`, () => json({ filter }));
    expect(JSON.parse(got.body.result!.content[0].text).filter.isActive).toBe(false);
    const listed = await callTool('hookbase_list_filters', {}, `GET ${ORG}/filters`, () => json({ filters: [filter], pagination: { total: 1, page: 1, pageSize: 20 } }));
    expect(JSON.parse(listed.body.result!.content[0].text).filters[0].isActive).toBe(false);
  });

  it('is described where the model reads it', () => {
    const isActive = field('hookbase_update_filter', ['is_active']);
    expect(isActive.type).toBe('boolean');
    expect(isActive.description).toContain('routes that use it by filter id forward every event while it is off');
    expect(isActive.description).toMatch(/inline filter_conditions keeps using those/);
    expect(isActive.description).toMatch(/re-checks the saved conditions.*send new conditions in the same call/);
    // Create has no is_active: the API creates every filter on and refuses isActive false.
    expect(field('hookbase_create_filter', []).properties).not.toHaveProperty('is_active');
    for (const tool of ['hookbase_create_route', 'hookbase_update_route']) {
      expect(field(tool, ['filter_id']).description, tool).toMatch(/While that filter is off \(isActive false\) the route forwards every event/);
    }
  });
});

describe('filter condition fields', () => {
  it.each([
    ['hookbase_create_filter', ['conditions', '[]', 'field']],
    ['hookbase_update_filter', ['conditions', '[]', 'field']],
    ['hookbase_create_route', ['filter_conditions', 'conditions', '[]', 'field']],
  ] as const)('%s says a condition reads the payload, not the request headers', (tool, path) => {
    const text = field(tool, [...path]).description ?? '';
    expect(text).toMatch(/^Dot-path into the event payload/);
    expect(text).toContain('Conditions read the payload only, not the request headers');
  });

  it('no tool gives a header path as a filter field example', () => {
    const text = JSON.stringify(allTools.map((t) => toolInputSchema(t)));
    expect(text).not.toContain('JSON path to the field');
    expect(text).not.toContain('body.event');
  });
});
