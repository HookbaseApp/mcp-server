/**
 * hookbase_wait_for_event reads the API's GET /realtime/stream (server-sent events) and returns the
 * first matching event or delivery change, metadata only, with a cursor to resume from. The SSE
 * parser (lib/sse.ts) is tested here too. Every request goes to a recording fetch; nothing leaves
 * the process.
 */

import { describe, it, expect } from 'vitest';
import { allTools, runWithConfig, parseToolArgs, type HookbaseTool } from '../src/catalog.js';
import { sseMessages, SseLimitError, MAX_SSE_LENGTH, type SseMessage } from '../src/lib/sse.js';
import { globMatch } from '../src/tools/events.js';

const ORG = '00000000-0000-4000-8000-0000000000aa';
const CONFIG = { apiUrl: 'https://api.test', apiKey: 'whr_test', orgId: ORG, orgSlug: 'acme' };
const STREAM_URL = `https://api.test/api/organizations/${ORG}/realtime/stream`;

const EVENT_1 = '11111111-1111-4111-8111-111111111111';
const EVENT_2 = '22222222-2222-4222-8222-222222222222';
const DELIVERY_1 = '33333333-3333-4333-8333-333333333333';

const tool = allTools.find((t) => t.name === 'hookbase_wait_for_event') as HookbaseTool;

interface Call { url: string; method: string; headers: Record<string, string> }

/** A body that sends `chunks` and then closes, or stays open when `hang` is set. */
function streamOf(chunks: Array<string | Uint8Array>, hang = false) {
  const encoder = new TextEncoder();
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      if (!hang) controller.close();
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

/** One SSE message in the API's format (Hono writeSSE). */
function sse(event: string, data: unknown, id?: string): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n${id ? `id: ${id}\n` : ''}\n`;
}

const sseResponse = (body: ReadableStream<Uint8Array>) =>
  new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

async function run(args: Record<string, unknown>, respond: (call: Call, init?: RequestInit) => Promise<Response> | Response) {
  const parsed = parseToolArgs(tool, args);
  if (!parsed.ok) throw new Error(parsed.error);
  const calls: Call[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit) => {
    const call = { url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } };
    calls.push(call);
    return respond(call, init);
  };
  const result = await runWithConfig(CONFIG, () => tool.handler(parsed.args), { fetch }) as Record<string, unknown>;
  return { result, calls };
}

const CONNECTED = sse('connected', { message: 'Connected to event stream', organizationId: ORG, timestamp: '2026-12-07T10:00:00.000Z' });

async function collect(chunks: Array<string | Uint8Array>): Promise<SseMessage[]> {
  const { stream } = streamOf(chunks);
  const out: SseMessage[] = [];
  for await (const m of sseMessages(stream.getReader())) out.push(m);
  return out;
}

describe('sseMessages', () => {
  it('parses messages split anywhere across chunks, with LF, CRLF and CR line ends', async () => {
    const messages = await collect([
      ': comment\n',
      'event: one\nda',
      'ta: {"a":1}\nid: 2026-12-07T10:00:00.000001Z\n\n',
      'event: two\r',
      '\ndata: x\r\ndata: y\r\n\r',
      '\nevent: three\rdata: z\r\r',
      'data: no event name\n\n',
    ]);
    expect(messages).toEqual([
      { event: 'one', data: '{"a":1}', id: '2026-12-07T10:00:00.000001Z' },
      { event: 'two', data: 'x\ny' },
      { event: 'three', data: 'z' },
      { event: 'message', data: 'no event name' },
    ]);
  });

  it('decodes a multi-byte character split between chunks', async () => {
    const bytes = new TextEncoder().encode('data: café\n\n');
    const cut = bytes.indexOf(0xc3) + 1; // inside the two bytes of "é"
    expect(await collect([bytes.slice(0, cut), bytes.slice(cut)])).toEqual([{ event: 'message', data: 'café' }]);
  });

  it('drops a message without data and an unfinished one at the end', async () => {
    expect(await collect(['event: empty\n\n', 'event: cut\ndata: 1\n'])).toEqual([]);
  });

  it('reads a large line that arrives in many small chunks', async () => {
    const big = 'x'.repeat(900_000);
    const text = `event: big\r\ndata: ${big}\r\nid: 7\r\n\r\n${sse('after', { ok: true })}`;
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += 997) chunks.push(text.slice(i, i + 997));
    const messages = await collect(chunks);
    expect(messages).toHaveLength(2);
    expect(messages[0].event).toBe('big');
    expect(messages[0].id).toBe('7');
    expect(messages[0].data.length).toBe(big.length);
    expect(messages[0].data === big).toBe(true);
    expect(messages[1]).toEqual({ event: 'after', data: '{"ok":true}' });
  });

  it('stops with an error on an unfinished line over the cap, without waiting for the stream to end', async () => {
    const chunks: string[] = ['data: '];
    for (let sent = 0; sent <= MAX_SSE_LENGTH; sent += 65536) chunks.push('z'.repeat(65536));
    const { stream, state } = streamOf(chunks, true);
    const read = async () => {
      for await (const m of sseMessages(stream.getReader())) void m;
    };
    await expect(read()).rejects.toThrow(SseLimitError);
    expect(state.cancelled).toBe(true);
  });

  it('stops with an error on a finished line, or a message\'s data, over the cap', async () => {
    await expect(collect([`data: ${'z'.repeat(MAX_SSE_LENGTH)}\n\n`])).rejects.toThrow(/a line was over/);
    const line = `data: ${'y'.repeat(1000)}\n`;
    await expect(collect([line.repeat(Math.ceil(MAX_SSE_LENGTH / 1000) + 1), '\n'])).rejects.toThrow(/a message was over/);
    // Under the cap in total, the same lines are one message.
    const [message] = await collect([line.repeat(100), '\n']);
    expect(message.data.length).toBe(100 * 1000 + 99);
  });

  it('cancels the reader when the loop stops early', async () => {
    const { stream, state } = streamOf([sse('a', 1), sse('b', 2)], true);
    for await (const m of sseMessages(stream.getReader())) {
      expect(m.event).toBe('a');
      break;
    }
    expect(state.cancelled).toBe(true);
  });
});

describe('globMatch', () => {
  it('matches "*" against any run of characters', () => {
    expect(globMatch('invoice.*', 'invoice.paid')).toBe(true);
    expect(globMatch('invoice.*', 'invoice.')).toBe(true);
    expect(globMatch('invoice.*', 'invoices.paid')).toBe(false);
    expect(globMatch('*.paid', 'invoice.paid')).toBe(true);
    expect(globMatch('a*b*c', 'aXbYbZc')).toBe(true);
    expect(globMatch('a*b*c', 'aXbYbZ')).toBe(false);
    expect(globMatch('push', 'push')).toBe(true);
    expect(globMatch('push', 'pushed')).toBe(false);
    expect(globMatch('*', '')).toBe(true);
  });

  it('stays linear on a pattern that makes a regex backtrack', () => {
    const started = Date.now();
    expect(globMatch(`${'*a'.repeat(50)}b`, 'a'.repeat(20000))).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('hookbase_wait_for_event', () => {
  it('is read-only, lists its route, and says it watches 25 s and can miss a burst', () => {
    expect(tool.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool.routes).toEqual(['GET /realtime/stream']);
    expect(tool.description).toContain('up to 25 seconds');
    expect(tool.description).toContain('may miss events during a large burst');
    const tail = allTools.find((t) => t.name === 'hookbase_tail_events')!;
    expect(tail.description).toContain('hookbase_wait_for_event');
  });

  it('rejects a timeout outside 1-25 seconds and an unknown status', () => {
    expect(parseToolArgs(tool, { timeout_seconds: 0 }).ok).toBe(false);
    expect(parseToolArgs(tool, { timeout_seconds: 26 }).ok).toBe(false);
    expect(parseToolArgs(tool, { timeout_seconds: 2.5 }).ok).toBe(false);
    expect(parseToolArgs(tool, { statuses: ['done'] }).ok).toBe(false);
    expect(parseToolArgs(tool, { statuses: [] }).ok).toBe(false);
    expect(parseToolArgs(tool, { payload: true }).ok).toBe(false);
  });

  it('returns the first matching event, metadata only, and closes the stream', async () => {
    const { stream, state } = streamOf([
      CONNECTED,
      sse('heartbeat', { timestamp: '2026-12-07T10:00:01.000Z' }),
      sse('event_received', { eventId: EVENT_1, sourceId: 's1', sourceName: 'Stripe', eventType: 'customer.created', receivedAt: '2026-12-07T10:00:02.000001Z' }, '2026-12-07T10:00:02.000001Z'),
      sse('event_received', {
        eventId: EVENT_2, sourceId: 's1', sourceName: 'Stripe', eventType: 'invoice.paid', receivedAt: '2026-12-07T10:00:03.000002Z',
        payload: { card: '4242' }, // never sent by the API today; must not pass through if it ever is
      }, '2026-12-07T10:00:03.000002Z'),
      sse('event_received', { eventId: EVENT_1, eventType: 'invoice.created' }, '2026-12-07T10:00:04.000000Z'),
    ], true);

    const { result, calls } = await run(
      { source_id: 'stripe main', event_type: 'invoice.*', since: '2026-12-07T09:59:00.123456Z' },
      () => sseResponse(stream),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].url).toBe(`${STREAM_URL}?sourceId=stripe+main`);
    expect(calls[0].headers).toMatchObject({
      Accept: 'text/event-stream',
      Authorization: 'Bearer whr_test',
      'Last-Event-ID': '2026-12-07T09:59:00.123456Z',
    });
    expect(result).toMatchObject({
      matched: true,
      type: 'event_received',
      event: { id: EVENT_2, sourceId: 's1', sourceName: 'Stripe', eventType: 'invoice.paid', receivedAt: '2026-12-07T10:00:03.000002Z' },
      cursor: '2026-12-07T10:00:03.000002Z',
    });
    expect(JSON.stringify(result)).not.toContain('4242');
    expect(result).not.toHaveProperty('error');
    expect(state.cancelled).toBe(true);
  });

  it('waits for a delivery outcome of one event when given statuses and event_id', async () => {
    const { stream } = streamOf([
      CONNECTED,
      sse('event_received', { eventId: EVENT_1, eventType: 'push' }, '2026-12-07T10:00:01.000000Z'),
      sse('delivery_started', { eventId: EVENT_1, deliveryId: DELIVERY_1, status: 'pending' }, '2026-12-07T10:00:01.500000Z'),
      sse('delivery_failed', { eventId: EVENT_2, deliveryId: 'd2', status: 'failed', statusCode: 500 }, '2026-12-07T10:00:02.000000Z'),
      sse('delivery_completed', {
        eventId: EVENT_1.toUpperCase(), deliveryId: DELIVERY_1, destinationId: 'dst1', destinationName: 'Orders API', routeId: 'r1',
        status: 'delivered', statusCode: 200, duration: 87, attempt: 1, timestamp: '2026-12-07T10:00:01.000000Z',
      }, '2026-12-07T10:00:03.000000Z'),
    ]);

    const { result, calls } = await run({ event_id: EVENT_1, statuses: ['delivered', 'failed'] }, () => sseResponse(stream));

    expect(calls[0].url).toBe(STREAM_URL);
    expect(calls[0].headers).not.toHaveProperty('Last-Event-ID');
    expect(result).toMatchObject({
      matched: true,
      type: 'delivery_completed',
      delivery: {
        id: DELIVERY_1, eventId: EVENT_1.toUpperCase(), destinationId: 'dst1', destinationName: 'Orders API', routeId: 'r1',
        status: 'delivered', statusCode: 200, latencyMs: 87, attempt: 1,
      },
      cursor: '2026-12-07T10:00:03.000000Z',
    });
  });

  it('returns no match with the server\'s cursor when the API closes the stream', async () => {
    const { stream } = streamOf([
      CONNECTED,
      sse('event_received', { eventId: EVENT_1, eventType: 'push' }, '2026-12-07T10:00:01.000000Z'),
      sse('reconnect', { message: 'Connection timeout, please reconnect', lastEventId: '2026-12-07T10:00:25.000000Z', eventsDelivered: 1 }),
    ]);

    const { result } = await run({ event_type: 'release' }, () => sseResponse(stream));

    expect(result).toMatchObject({ matched: false, waitFor: 'event', cursor: '2026-12-07T10:00:25.000000Z' });
    expect(result.message).toContain('since');
    expect(result).not.toHaveProperty('error');
  });

  it('keeps the cursor on the awaited kind: a later delivery change does not move it', async () => {
    const { stream } = streamOf([
      CONNECTED,
      sse('event_received', { eventId: EVENT_1, eventType: 'push' }, '2026-12-07T10:00:01.000000Z'),
      sse('delivery_completed', { eventId: EVENT_1, status: 'delivered' }, '2026-12-07T10:00:09.000000Z'),
    ]);
    const { result } = await run({ event_type: 'release' }, () => sseResponse(stream));
    expect(result).toMatchObject({ matched: false, cursor: '2026-12-07T10:00:01.000000Z' });
  });

  it('falls back to since, then to the connected timestamp, when nothing was read', async () => {
    const first = await run({}, () => sseResponse(streamOf([CONNECTED]).stream));
    expect(first.result).toMatchObject({ matched: false, cursor: '2026-12-07T10:00:00.000Z' });

    const second = await run({ since: '2026-12-07T08:00:00Z' }, () => sseResponse(streamOf([CONNECTED]).stream));
    expect(second.result).toMatchObject({ matched: false, cursor: '2026-12-07T08:00:00Z' });
  });

  it('gives up after timeout_seconds on an open stream and closes it', async () => {
    const { stream, state } = streamOf([CONNECTED], true);
    const started = Date.now();
    const { result } = await run({ timeout_seconds: 1 }, () => sseResponse(stream));
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result).toMatchObject({ matched: false, cursor: '2026-12-07T10:00:00.000Z' });
    expect(state.cancelled).toBe(true);
  });

  it('gives up after timeout_seconds when the response never starts', async () => {
    const { result } = await run({ timeout_seconds: 1 }, (_call, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    expect(result).toMatchObject({ matched: false, cursor: null });
    expect(result).not.toHaveProperty('error');
  });

  it('returns the API\'s error for a refused stream', async () => {
    const { result } = await run({ source_id: 'nope' }, () =>
      new Response(JSON.stringify({ error: 'Source not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
    expect(result).toEqual({ error: 'Source not found' });

    const forbidden = await run({}, () =>
      new Response(JSON.stringify({ error: 'Forbidden', code: 'IAM_DENIED' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    expect(forbidden.result).toEqual({ error: 'Forbidden', code: 'IAM_DENIED' });
  });

  it('returns an error for an error message on the stream', async () => {
    const { stream } = streamOf([CONNECTED, sse('error', { message: 'Database unavailable', timestamp: 'x' })]);
    const { result } = await run({}, () => sseResponse(stream));
    expect(result.error).toContain('Database unavailable');
    expect(result.cursor).toBe('2026-12-07T10:00:00.000Z');
  });

  it('returns an error, not a hang, when the stream sends an oversized line', async () => {
    const { stream, state } = streamOf([CONNECTED, `data: ${'z'.repeat(MAX_SSE_LENGTH + 10)}`], true);
    const { result } = await run({ timeout_seconds: 25 }, () => sseResponse(stream));
    expect(result.error).toContain('Stopped reading the event stream');
    expect(result.cursor).toBe('2026-12-07T10:00:00.000Z');
    expect(state.cancelled).toBe(true);
  });

  it('refuses a response that is not an event stream', async () => {
    const { result } = await run({}, () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    expect(result.error).toContain('event stream');
  });

  it('refuses conflicting filters and a malformed since without a request', async () => {
    const refuse = () => {
      throw new Error('no request expected');
    };
    for (const args of [
      { wait_for: 'event', statuses: ['failed'] },
      { wait_for: 'event', event_id: EVENT_1 },
      { wait_for: 'delivery', event_type: 'push' },
      { event_id: EVENT_1, event_type: 'push' },
      { since: 'yesterday' },
      { since: '2026-12-07 10:00:00' },
    ]) {
      const { result, calls } = await run(args, refuse);
      expect(calls, JSON.stringify(args)).toEqual([]);
      expect(typeof result.error, JSON.stringify(args)).toBe('string');
    }
  });
});
