import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// GET /events/:id returns the payload with the source's mask_fields masked ('j***@acme.test'), for
// events stored inline as well as in R2. hookbase_get_event and hookbase_get_event_debug say which
// paths hold placeholders, so an agent doesn't replay or re-ingest them as real data.

const MASK_FIELDS = '["$.customer.email","$.customer.card"]';

function stubApi(maskFields: string | null) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/auth/me')) {
      return Response.json({ organizations: [{ id: 'org_1', name: 'Acme', slug: 'acme' }] });
    }
    if (url.includes('/events/evt_1')) {
      return Response.json({
        event: {
          id: 'evt_1', sourceId: 'src_1', sourceName: 'Stripe', eventType: 'invoice.paid',
          headers: '{"content-type":"application/json"}', receivedAt: '2026-11-29T00:00:00Z', maskFields,
        },
        payload: { customer: { email: 'j***@acme.test', card: '****4242' } },
        deliveries: [],
      });
    }
    if (url.includes('/sources/src_1')) {
      return Response.json({ source: { id: 'src_1', name: 'Stripe', slug: 'stripe', provider: 'stripe' } });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }));
}

async function tool(name: string) {
  const { initConfig } = await import('../src/lib/config.js');
  await initConfig();
  const { eventTools } = await import('../src/tools/events.js');
  return eventTools.find((t) => t.name === name)!;
}

beforeEach(() => {
  process.env.HOOKBASE_API_KEY = 'whr_test_key';
  process.env.HOOKBASE_API_URL = 'https://api.test.local';
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('maskedPaths', () => {
  it('parses the stored JSON array, and is empty for anything else', async () => {
    const { maskedPaths } = await import('../src/tools/events.js');
    expect(maskedPaths(MASK_FIELDS)).toEqual(['$.customer.email', '$.customer.card']);
    expect(maskedPaths(['$.a', 1, '$.b'])).toEqual(['$.a', '$.b']);
    expect(maskedPaths(null)).toEqual([]);
    expect(maskedPaths(undefined)).toEqual([]);
    expect(maskedPaths('not json')).toEqual([]);
    expect(maskedPaths('{"a":1}')).toEqual([]);
  });
});

describe('hookbase_get_event', () => {
  it('lists the masked paths', async () => {
    stubApi(MASK_FIELDS);
    const res = (await (await tool('hookbase_get_event')).handler({ event_id: 'evt_1' } as never)) as {
      event: { maskedPaths: string[]; payload: unknown };
    };
    expect(res.event.maskedPaths).toEqual(['$.customer.email', '$.customer.card']);
    expect(res.event.payload).toEqual({ customer: { email: 'j***@acme.test', card: '****4242' } });
  });

  it('lists none for a source that masks nothing', async () => {
    stubApi(null);
    const res = (await (await tool('hookbase_get_event')).handler({ event_id: 'evt_1' } as never)) as {
      event: { maskedPaths: string[] };
    };
    expect(res.event.maskedPaths).toEqual([]);
  });

  it('says in its description that masked values are placeholders', async () => {
    const t = await tool('hookbase_get_event');
    expect(t.description).toContain('maskedPaths');
    expect(t.description).toContain('modified_payload');
  });
});

describe('hookbase_get_event_debug', () => {
  it('warns that the cURL carries placeholders when paths are masked', async () => {
    stubApi(MASK_FIELDS);
    const res = (await (await tool('hookbase_get_event_debug')).handler({ event_id: 'evt_1' } as never)) as {
      maskedPaths: string[]; note: string; curl: string;
    };
    expect(res.maskedPaths).toEqual(['$.customer.email', '$.customer.card']);
    expect(res.note).toContain('placeholders');
    expect(res.curl).toContain('j***@acme.test');
  });

  it('adds no warning when nothing is masked', async () => {
    stubApi(null);
    const res = (await (await tool('hookbase_get_event_debug')).handler({ event_id: 'evt_1' } as never)) as {
      maskedPaths: string[]; note: string;
    };
    expect(res.maskedPaths).toEqual([]);
    expect(res.note).not.toContain('placeholders');
  });
});
