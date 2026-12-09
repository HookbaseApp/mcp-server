/**
 * hookbase_get_source_schema_baseline looks the source up (GET /sources/:id, which takes an id or
 * slug) and then reads GET /sources/:id/schema-baseline with the id, which the baseline route
 * needs. Mocked fetch only.
 */

import { describe, it, expect } from 'vitest';
import { allTools, runWithConfig, parseToolArgs, type HookbaseTool } from '../src/catalog.js';

const ORG = '00000000-0000-4000-8000-0000000000dd';
const CONFIG = { apiUrl: 'https://api.test', apiKey: 'whr_test', orgId: ORG, orgSlug: 'acme' };
const SOURCE = '66666666-6666-4666-8666-666666666666';
const BASE = `https://api.test/api/organizations/${ORG}`;

const tool = allTools.find((t) => t.name === 'hookbase_get_source_schema_baseline') as HookbaseTool;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const BASELINE = {
  source: { id: SOURCE, name: 'Stripe' },
  baselineSource: 'inferred',
  inferredSchema: { type: 'object', properties: { id: { type: 'string' }, amount: { type: 'integer' } }, required: ['id'] },
  declaredSchema: null,
  declaredSchemaId: null,
  declaredSchemaName: null,
  sampleSize: 42,
  lastRefreshedAt: '2026-12-07T09:00:00.000Z',
  lastDriftAt: null,
  driftEnabled: true,
};

async function run(args: Record<string, unknown>, respond: (url: string) => Response) {
  const parsed = parseToolArgs(tool, args);
  if (!parsed.ok) throw new Error(parsed.error);
  const urls: string[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    urls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return respond(String(input));
  };
  const result = await runWithConfig(CONFIG, () => tool.handler(parsed.args), { fetch }) as Record<string, unknown>;
  return { result, urls };
}

describe('hookbase_get_source_schema_baseline', () => {
  it('is read-only and lists both routes it calls', () => {
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool.routes).toEqual(['GET /sources/:id', 'GET /sources/:id/schema-baseline']);
    expect(tool.description).toContain('Pro or Business');
    expect(parseToolArgs(tool, { source_id: '' }).ok).toBe(false);
  });

  it('resolves a slug to the id the baseline route needs', async () => {
    const { result, urls } = await run({ source_id: 'stripe/prod' }, (url) =>
      url.endsWith('/schema-baseline') ? json(BASELINE) : json({ source: { id: SOURCE, slug: 'stripe-prod', name: 'Stripe' } }));
    expect(urls).toEqual([
      `GET ${BASE}/sources/stripe%2Fprod`,
      `GET ${BASE}/sources/${SOURCE}/schema-baseline`,
    ]);
    expect(result).toEqual(BASELINE);
  });

  it('notes when nothing has been inferred yet', async () => {
    const { result } = await run({ source_id: SOURCE }, (url) =>
      url.endsWith('/schema-baseline')
        ? json({ ...BASELINE, inferredSchema: null, sampleSize: 0, lastRefreshedAt: null })
        : json({ source: { id: SOURCE } }));
    expect(result.inferredSchema).toBeNull();
    expect(result.note).toContain('hourly');
  });

  it('stops at a source that does not exist', async () => {
    const { result, urls } = await run({ source_id: 'missing' }, () => json({ error: 'Source not found' }, 404));
    expect(result).toEqual({ error: 'Source not found' });
    expect(urls).toHaveLength(1);
  });

  it('returns the plan refusal', async () => {
    const { result } = await run({ source_id: SOURCE }, (url) =>
      url.endsWith('/schema-baseline')
        ? json({ error: 'Schema drift detection requires a Pro or Business plan' }, 403)
        : json({ source: { id: SOURCE } }));
    expect(result).toEqual({ error: 'Schema drift detection requires a Pro or Business plan' });
  });
});
