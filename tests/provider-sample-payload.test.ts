/**
 * hookbase_get_provider_sample_payload returns one event type's sample payload from the public
 * provider catalog (GET /api/catalog/providers/:providerId), the same call hookbase_get_provider
 * makes. Mocked fetch only.
 */

import { describe, it, expect } from 'vitest';
import { allTools, runWithConfig, parseToolArgs, type HookbaseTool } from '../src/catalog.js';

const CONFIG = { apiUrl: 'https://api.test', apiKey: 'whr_test', orgId: '00000000-0000-4000-8000-0000000000cc', orgSlug: 'acme' };

const tool = allTools.find((t) => t.name === 'hookbase_get_provider_sample_payload') as HookbaseTool;

const PROVIDER = {
  id: 'stripe',
  name: 'Stripe',
  category: 'payments',
  hookbaseProvider: 'stripe',
  eventTypes: [
    { type: 'charge.succeeded', description: 'A charge succeeded' },
    { type: 'charge.refunded', description: 'A charge was refunded' },
  ],
  samplePayloads: {
    'charge.succeeded': { id: 'evt_1234567890', type: 'charge.succeeded', data: { object: { amount: 2000 } } },
  },
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function run(args: Record<string, unknown>, response: () => Response) {
  const parsed = parseToolArgs(tool, args);
  if (!parsed.ok) throw new Error(parsed.error);
  const urls: string[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    urls.push(`${init?.method ?? 'GET'} ${String(input)}`);
    return response();
  };
  const result = await runWithConfig(CONFIG, () => tool.handler(parsed.args), { fetch }) as Record<string, unknown>;
  return { result, urls };
}

describe('hookbase_get_provider_sample_payload', () => {
  it('is read-only and uses the provider detail route', () => {
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool.routes).toEqual(['GET /api/catalog/providers/:provider']);
    expect(parseToolArgs(tool, { provider_id: 'stripe' }).ok).toBe(false);
    const getProvider = allTools.find((t) => t.name === 'hookbase_get_provider')!;
    expect(getProvider.description).toContain('hookbase_get_provider_sample_payload');
  });

  it('returns the sample with the event type\'s description', async () => {
    const { result, urls } = await run({ provider_id: 'stripe', event_type: 'charge.succeeded' }, () => json({ provider: PROVIDER }));
    expect(urls).toEqual(['GET https://api.test/api/catalog/providers/stripe']);
    expect(result).toMatchObject({
      providerId: 'stripe',
      providerName: 'Stripe',
      eventType: 'charge.succeeded',
      description: 'A charge succeeded',
      payload: PROVIDER.samplePayloads['charge.succeeded'],
    });
    expect(result.note).toContain('not a real event');
  });

  it('lists the types with samples when the type has none', async () => {
    const { result } = await run({ provider_id: 'stripe', event_type: 'charge.refunded' }, () => json({ provider: PROVIDER }));
    expect(result.error).toContain('no sample payload');
    expect(result.eventTypesWithSamples).toEqual(['charge.succeeded']);
  });

  it('says when the event type is not in the catalog', async () => {
    const { result } = await run({ provider_id: 'stripe', event_type: 'toString' }, () => json({ provider: PROVIDER }));
    expect(result.error).toContain('has no event type "toString"');
    expect(result.eventTypesWithSamples).toEqual(['charge.succeeded']);
  });

  it('copes with a provider that has no samples at all', async () => {
    const { result } = await run({ provider_id: 'stripe', event_type: 'charge.succeeded' }, () =>
      json({ provider: { ...PROVIDER, samplePayloads: undefined } }));
    expect(result.error).toContain('no sample payload');
    expect(result.eventTypesWithSamples).toEqual([]);
  });

  it('returns the API\'s error for an unknown provider', async () => {
    const { result } = await run({ provider_id: 'nope', event_type: 'x' }, () => json({ error: 'Provider not found' }, 404));
    expect(result).toEqual({ error: 'Provider not found' });
  });
});
