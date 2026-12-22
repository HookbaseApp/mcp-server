/**
 * Audit logs are a Business plan feature for every caller (api: owners, admins and API keys used
 * to read them on any plan). The three audit-log tools:
 * - say so in their descriptions: Business only, 403 FEATURE_DISABLED on every other plan;
 * - return the API's refusal with its code, so the model can tell a plan refusal from any other
 *   error (they used to return the error text alone);
 * - still return the data on Business.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

type Tool = { handler: (args: never) => Promise<unknown>; description: string; routes: string[] };

const REFUSAL = {
  error: 'Audit logs are only available on the Business plan. Please upgrade to access this feature.',
  code: 'FEATURE_DISABLED',
};

const TOOLS = [
  { name: 'hookbase_list_audit_logs', path: '/audit-logs', args: { limit: 10 }, data: { logs: [], total: 0, limit: 10, offset: 0 } },
  { name: 'hookbase_list_audit_log_actions', path: '/audit-logs/actions', args: {}, data: { actions: ['source.created'] } },
  { name: 'hookbase_list_audit_log_users', path: '/audit-logs/users', args: {}, data: { users: [{ id: 'u1', name: 'A', email: 'a@example.com' }] } },
] as const;

async function setup(response: () => Response) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/auth/me')) return json({ organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme' }] });
    urls.push(url);
    return response();
  }));
  const { initConfig } = await import('../src/lib/config.js');
  await initConfig();
  const { allTools } = await import('../src/tools/index.js');
  const tool = (name: string) => allTools.find((t) => t.name === name) as unknown as Tool;
  return { tool, urls };
}

describe('audit-log tools', () => {
  beforeEach(() => {
    process.env.HOOKBASE_API_KEY = 'whr_test_key';
    process.env.HOOKBASE_API_URL = 'https://api.test.local';
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(TOOLS)('$name says audit logs are Business only, with the 403 code', async ({ name }) => {
    const { tool } = await setup(() => json({}));
    const { description } = tool(name);
    expect(description).toContain('Audit logs are a Business plan feature');
    expect(description).toContain('403 FEATURE_DISABLED');
    expect(description).not.toMatch(/Admins\/owners always have access/);
  });

  it.each(TOOLS)('$name returns the plan refusal with its code', async ({ name, path, args }) => {
    const { tool, urls } = await setup(() => json(REFUSAL, 403));
    const result = await tool(name).handler(args as never);
    expect(urls[0]).toContain(`/api/organizations/org_1${path}`);
    expect(result).toEqual(REFUSAL);
  });

  it.each(TOOLS)('$name returns the data on Business', async ({ name, args, data }) => {
    const { tool } = await setup(() => json(data));
    const result = await tool(name).handler(args as never);
    expect(result).toEqual(data);
  });
});
