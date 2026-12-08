/**
 * Event tools for MCP server
 */

import { z } from '../lib/zod.js';
import * as api from '../lib/api.js';
import { getConfig } from '../lib/config.js';
import { sseMessages } from '../lib/sse.js';

/**
 * Whether `text` matches `glob`, where `*` matches any run of characters. Two pointers with one
 * backtrack point (the API's fixtures glob does the same): a regex built from a caller's glob can
 * backtrack exponentially on a run of stars.
 */
export function globMatch(glob: string, text: string): boolean {
  let g = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (g < glob.length && glob[g] === '*') {
      star = g++;
      mark = t;
    } else if (g < glob.length && glob[g] === text[t]) {
      g++;
      t++;
    } else if (star !== -1) {
      g = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (g < glob.length && glob[g] === '*') g++;
  return g === glob.length;
}

/** The stream's message types for a delivery change (api routes/realtime.ts deliveryStatusToEventType). */
const DELIVERY_MESSAGES = new Set(['delivery_started', 'delivery_completed', 'delivery_failed', 'delivery_throttled']);

/** The cursor shape the stream sends and takes back: an ISO 8601 timestamp, any sub-second precision. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

const DEFAULT_WAIT_SECONDS = 20;

function parseData(data: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(data) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

interface WaitArgs {
  wait_for?: 'event' | 'delivery';
  source_id?: string;
  event_type?: string;
  statuses?: string[];
  event_id?: string;
  timeout_seconds?: number;
  since?: string;
}

const WAIT_DESCRIPTION =
  'Wait for the next inbound webhook event, or a delivery change, instead of calling hookbase_tail_events in a loop. ' +
  'It watches the API\'s live stream for up to 25 seconds: it returns the first match, or {matched: false} after timeout_seconds (1-25, default 20). ' +
  'It returns metadata only, never payloads: read an event\'s payload with hookbase_get_event. The API checks for new rows every 5 seconds, so a match can take up to 5 s to show. ' +
  'wait_for "event" (the default) matches newly received events, filtered by source_id and event_type ("*" matches any run of characters, e.g. "invoice.*"). ' +
  'wait_for "delivery" matches delivery status changes (delivery_started, delivery_completed, delivery_failed, delivery_throttled), filtered by source_id, event_id and statuses ' +
  '(e.g. ["delivered", "failed"] for a final outcome); it is the default when statuses or event_id is given. event_type filters events only: delivery changes carry no event type. ' +
  'Without since it watches from the moment it connects. Every result has a cursor: pass it as since on the next call to continue where this one stopped, so nothing that arrives between calls is missed; after {matched: false}, call again with since set to cursor. ' +
  'It may miss events during a large burst: the stream reads at most 50 new events per 5-second check, and can skip past the rest when deliveries are also changing. When every event matters, check hookbase_list_events afterwards. Needs events:read.';

/**
 * The paths whose values GET /events/:id returns masked ('j***@acme.test', '****4242'): the source's
 * mask_fields, stored as a JSON array in a string. Empty when nothing is masked or it won't parse.
 */
export function maskedPaths(raw: unknown): string[] {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter((p): p is string => typeof p === 'string') : [];
}

const MASKED_NOTE =
  'Payload values at maskedPaths (the source\'s mask fields) are placeholders such as j***@acme.test, not the real data.';

export const eventTools = [
  {
    name: 'hookbase_list_events',
    description: 'Query webhook events with optional filters. An event is one inbound webhook received by a source, before routing — use hookbase_list_deliveries instead to see outbound forwarding attempts for an event. Results are sorted newest first and support pagination via limit/offset. search matches against the event payload only, not headers. For polling new events as they arrive, use hookbase_tail_events instead of repeatedly increasing offset here. Follow up on a specific row with hookbase_get_event for the full payload and its deliveries.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /events'],
    inputSchema: z.object({
      limit: z.number().optional().describe('Maximum number of events to return (default: 50; no enforced maximum, but very large values may be slow)'),
      offset: z.number().optional().describe('Number of events to skip for pagination'),
      source_id: z.string().optional().describe('Filter by source ID or slug (an unknown one returns a "Source not found" error)'),
      status: z.enum(['delivered', 'failed', 'pending', 'partial', 'no_routes']).optional().describe('Filter by delivery status'),
      from_date: z.string().optional().describe('Filter events after this date (ISO 8601)'),
      to_date: z.string().optional().describe('Filter events before this date (ISO 8601)'),
      search: z.string().optional().describe('Search in event payload'),
    }).strict(),
    handler: async (args: {
      limit?: number;
      offset?: number;
      source_id?: string;
      status?: string;
      from_date?: string;
      to_date?: string;
      search?: string;
    }) => {
      const result = await api.getEvents({
        limit: args.limit,
        offset: args.offset,
        sourceId: args.source_id,
        status: args.status,
        fromDate: args.from_date,
        toDate: args.to_date,
        search: args.search,
      });
      if (result.error) {
        return { error: result.error };
      }
      return {
        events: result.data?.events.map(e => ({
          id: e.id,
          sourceId: e.sourceId,
          sourceName: e.sourceName,
          eventType: e.eventType,
          signatureValid: e.signatureValid,
          status: e.status,
          deliveryCount: e.deliveryStats?.total ?? 0,
          receivedAt: e.receivedAt,
        })),
        total: result.data?.total,
        hasMore: result.data?.hasMore,
      };
    },
  },
  {
    name: 'hookbase_tail_events',
    description: 'Poll for events newer than a previous call, for lightweight monitoring. Not a live stream (MCP tool calls are request/response, not push) - call it repeatedly, each time passing the newestReceivedAt from the prior response as since. Returns the most recent `limit` matching events at/after since, newest first; if more than `limit` new events arrived between polls, older ones within that window are omitted - poll more often or raise limit to avoid gaps. Omit since on the first call to get a starting snapshot. To wait for the next event instead of calling this in a loop, use hookbase_wait_for_event, which blocks (up to 25 seconds) until a matching event arrives.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /events'],
    inputSchema: z.object({
      source_id: z.string().optional().describe('Filter to events from this source only (source ID or slug)'),
      since: z.string().optional().describe('ISO 8601 timestamp - only return events received at or after this time. Pass the previous response\'s newestReceivedAt to continue tailing forward. Omit for an initial snapshot of the most recent events.'),
      limit: z.number().optional().describe('Maximum number of events to return (default 25, cap 100)'),
    }).strict(),
    handler: async (args: { source_id?: string; since?: string; limit?: number }) => {
      const limit = Math.min(args.limit ?? 25, 100);
      const result = await api.getEvents({
        sourceId: args.source_id,
        fromDate: args.since,
        limit,
      });
      if (result.error) {
        return { error: result.error };
      }
      const events = result.data?.events ?? [];
      return {
        events: events.map(e => ({
          id: e.id,
          sourceId: e.sourceId,
          sourceName: e.sourceName,
          eventType: e.eventType,
          signatureValid: e.signatureValid,
          status: e.status,
          deliveryCount: e.deliveryStats?.total ?? 0,
          receivedAt: e.receivedAt,
        })),
        // Events come back newest-first; pass this as `since` on the next call to continue tailing.
        newestReceivedAt: events[0]?.receivedAt ?? args.since ?? null,
        truncated: result.data?.hasMore ?? false,
      };
    },
  },
  {
    name: 'hookbase_wait_for_event',
    description: WAIT_DESCRIPTION,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /realtime/stream'],
    inputSchema: z.object({
      wait_for: z.enum(['event', 'delivery']).optional().describe('What to wait for: "event" (a newly received webhook event; the default) or "delivery" (a delivery status change; the default when statuses or event_id is given)'),
      source_id: z.string().optional().describe('Only events from this source, or deliveries of its events (source ID or slug; an unknown one returns "Source not found")'),
      event_type: z.string().min(1).max(200).optional().describe('wait_for "event" only: the event type to wait for, exact or with "*" matching any run of characters (e.g. "invoice.*")'),
      statuses: z.array(z.enum(api.DELIVERY_STATUSES)).min(1).max(api.DELIVERY_STATUSES.length).optional().describe('wait_for "delivery" only: match a delivery whose new status is one of these (e.g. ["delivered", "failed"] for a final outcome). Omit to match any change, including an attempt starting'),
      event_id: z.string().optional().describe('wait_for "delivery" only: only deliveries of this event'),
      timeout_seconds: z.number().int().min(1).max(25).optional().describe('How long to wait, 1 to 25 seconds (default 20)'),
      since: z.string().optional().describe('Where to resume: the cursor a previous call returned (an ISO 8601 timestamp). Events and delivery changes after it count, so nothing that arrived between calls is missed. Omit to start from now'),
    }).strict(),
    handler: async (args: WaitArgs) => {
      const hasDeliveryFilter = (args.statuses?.length ?? 0) > 0 || !!args.event_id;
      const waitFor = args.wait_for ?? (hasDeliveryFilter ? 'delivery' : 'event');
      if (waitFor === 'event' && hasDeliveryFilter) {
        return { error: 'statuses and event_id filter delivery changes: pass wait_for "delivery", or leave wait_for out' };
      }
      if (waitFor === 'delivery' && args.event_type) {
        return { error: 'event_type filters new events only, since delivery changes carry no event type. To follow one event\'s deliveries, pass event_id' };
      }
      if (args.since !== undefined && !ISO_TIMESTAMP.test(args.since)) {
        return { error: 'since must be an ISO 8601 timestamp, such as the cursor a previous call returned' };
      }

      const started = Date.now();
      const timeoutMs = (args.timeout_seconds ?? DEFAULT_WAIT_SECONDS) * 1000;
      const eventId = args.event_id?.toLowerCase();
      // Where the next call should resume: the last message of the awaited kind that was read (each
      // kind arrives in time order), the server's own cursor when it closed the stream, else where
      // this call started. A message of the other kind can carry a later time than an unread one of
      // this kind, so it never moves the cursor.
      let cursor: string | null = args.since ?? null;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let timedOut = false;
      const controller = new AbortController();
      // Cancelling the reader ends the read loop even under a host fetch that ignores the signal.
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        void reader?.cancel().catch(() => undefined);
      }, timeoutMs);

      const noMatch = () => ({
        matched: false,
        waitFor,
        cursor,
        waitedMs: Date.now() - started,
        message: `No matching ${waitFor === 'event' ? 'event' : 'delivery change'} yet. ` +
          (cursor
            ? 'Call again with since set to cursor to keep waiting without missing anything.'
            : 'Call again to keep waiting.'),
      });

      try {
        const opened = await api.openRealtimeStream({ sourceId: args.source_id, lastEventId: args.since, signal: controller.signal });
        if (!opened.stream) {
          return timedOut ? noMatch() : api.toolError(opened);
        }
        reader = opened.stream.getReader();
        if (timedOut) void reader.cancel().catch(() => undefined);

        for await (const message of sseMessages(reader)) {
          const data = parseData(message.data);
          if (!data) continue;

          if (message.event === 'connected') {
            cursor ??= str(data.timestamp);
          } else if (message.event === 'event_received') {
            if (waitFor !== 'event') continue;
            const eventType = str(data.eventType);
            if (!args.event_type || (eventType !== null && globMatch(args.event_type, eventType))) {
              return {
                matched: true,
                type: message.event,
                event: {
                  id: str(data.eventId),
                  sourceId: str(data.sourceId),
                  sourceName: str(data.sourceName),
                  eventType,
                  receivedAt: str(data.receivedAt),
                },
                cursor: message.id ?? str(data.receivedAt) ?? cursor,
                waitedMs: Date.now() - started,
                next: 'Read the payload and deliveries with hookbase_get_event. To wait for the next one, call again with since set to cursor.',
              };
            }
            cursor = message.id ?? cursor;
          } else if (DELIVERY_MESSAGES.has(message.event)) {
            if (waitFor !== 'delivery') continue;
            const status = str(data.status);
            const statusOk = !args.statuses?.length || (status !== null && args.statuses.includes(status));
            const eventOk = !eventId || str(data.eventId)?.toLowerCase() === eventId;
            if (statusOk && eventOk) {
              return {
                matched: true,
                type: message.event,
                delivery: {
                  id: str(data.deliveryId),
                  eventId: str(data.eventId),
                  destinationId: str(data.destinationId),
                  destinationName: str(data.destinationName),
                  routeId: str(data.routeId),
                  status,
                  statusCode: num(data.statusCode),
                  latencyMs: num(data.duration),
                  attempt: num(data.attempt),
                  timestamp: str(data.timestamp),
                },
                cursor: message.id ?? cursor,
                waitedMs: Date.now() - started,
                next: 'Read the response and error with hookbase_get_delivery. To wait for the next change, call again with since set to cursor.',
              };
            }
            cursor = message.id ?? cursor;
          } else if (message.event === 'reconnect') {
            // The API closes the stream here, after sending everything up to its cursor.
            cursor = str(data.lastEventId) ?? cursor;
          } else if (message.event === 'error') {
            return { error: `The event stream failed: ${str(data.message) ?? 'unknown error'}`, cursor };
          }
        }
        return noMatch();
      } catch (error) {
        if (timedOut) return noMatch();
        return { error: error instanceof Error ? error.message : 'Stream error', cursor };
      } finally {
        clearTimeout(timer);
      }
    },
  },
  {
    name: 'hookbase_get_event',
    description: 'Get detailed information about a specific event, including the full payload and all delivery attempts. recovery is {method, recoveredAt} when connected-source recovery got the event here after the provider failed to deliver it (method self_ingest for Stripe, redelivery for GitHub, replay for Paddle), else null. ' +
      `${MASKED_NOTE} Don't send them back as real values in hookbase_replay_with_edit's modified_payload.`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /events/:id'],
    inputSchema: z.object({
      event_id: z.string().describe('The ID of the event to retrieve'),
    }).strict(),
    handler: async (args: { event_id: string }) => {
      const result = await api.getEvent(args.event_id);
      if (result.error) {
        return { error: result.error };
      }
      const e = result.data?.event;
      // payload and deliveries are top-level siblings of `event` on the response, not nested in it.
      const deliveries = result.data?.deliveries;
      return {
        event: e ? {
          id: e.id,
          sourceId: e.sourceId,
          sourceName: e.sourceName,
          eventType: e.eventType,
          headers: e.headers,
          payload: result.data?.payload,
          signatureValid: e.signatureValid,
          status: e.status,
          deliveryCount: deliveries?.length ?? 0,
          receivedAt: e.receivedAt,
          // Null also on API versions without connected sources.
          recovery: e.recovery ? { method: e.recovery.method, recoveredAt: e.recovery.recoveredAt } : null,
          maskedPaths: maskedPaths(e.maskFields),
          deliveries: deliveries?.map(d => ({
            id: d.id,
            destinationName: d.destinationName,
            status: d.status,
            attemptCount: d.attemptCount,
            responseStatus: d.responseStatus,
            responseTimeMs: d.latencyMs,
            errorMessage: d.errorMessage,
            completedAt: d.deliveredAt,
          })),
        } : null,
      };
    },
  },
  {
    name: 'hookbase_get_event_debug',
    description: 'Generate a cURL command that reproduces how an event originally arrived, for debugging. This is read-only — it makes no outbound calls itself. Running the generated command re-ingests the payload as a brand-new event; it does not replay or retry the original delivery (use hookbase_replay_delivery for that). ' +
      'The payload is the one hookbase_get_event returns, so values at maskedPaths are placeholders, not the real data: ' +
      'replace them before running the command.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /events/:id', 'GET /sources/:id'],
    inputSchema: z.object({
      event_id: z.string().describe('The ID of the event to generate cURL for'),
    }).strict(),
    handler: async (args: { event_id: string }) => {
      const result = await api.getEvent(args.event_id);
      if (result.error) {
        return { error: result.error };
      }
      // The get-event API returns camelCase fields, and `payload` sits at the top level of
      // the response (a sibling of `event`), not inside it. Read that real shape instead of
      // the stale snake_case type — reading e.source_id gave `undefined`, which made this
      // tool fetch source "undefined" and 500.
      const data = result.data as {
        event?: { id?: string; sourceId?: string; sourceName?: string; headers?: Record<string, string> | string; maskFields?: unknown };
        payload?: unknown;
      } | undefined;
      const e = data?.event;
      if (!e) {
        return { error: 'Event not found' };
      }
      if (!e.sourceId) {
        return { error: 'Event has no associated source' };
      }

      const config = getConfig();
      const sourceResult = await api.getSource(e.sourceId);
      if (sourceResult.error) {
        return { error: `Failed to fetch source: ${sourceResult.error}` };
      }
      const source = sourceResult.data?.source;
      if (!source) {
        return { error: 'Source not found' };
      }

      // Build cURL reproducing how the event arrived. Ingest route: <METHOD> /ingest/:orgSlug/:sourceSlug.
      // `headers` comes back from the API as a JSON STRING — parse it first. (Iterating the raw
      // string enumerated it character-by-character and emitted ~89 junk `-H '0: {'` flags.)
      const ingestUrl = `${config.apiUrl}/ingest/${config.orgSlug}/${source.slug}`;
      const headers: Record<string, string> =
        typeof e.headers === 'string'
          ? ((): Record<string, string> => { try { return JSON.parse(e.headers as string); } catch { return {}; } })()
          : (e.headers ?? {});

      // Verb the webhook arrived with — ingest records it under the ':method' pseudo-header.
      const method = String(headers[':method'] || 'POST').toUpperCase();
      const bodiless = method === 'GET' || method === 'HEAD' || method === 'DELETE';

      // Drop pseudo-headers (':method' et al — stored metadata, not sendable) and hop-by-hop noise.
      const headerFlags = Object.entries(headers)
        .filter(([k]) => !k.startsWith(':')
          && !['host', 'content-length'].includes(k.toLowerCase())
          && !k.toLowerCase().startsWith('x-forwarded'))
        .map(([k, v]) => ` \\\n  -H '${k}: ${v}'`)
        .join('');

      const payload = data?.payload;
      let curlCmd: string;
      if (bodiless) {
        // Bodiless verbs carry their payload in the query string, not a request body.
        const qs = payload && typeof payload === 'object' && !Array.isArray(payload)
          ? new URLSearchParams(
              Object.entries(payload as Record<string, unknown>).flatMap(([k, v]) =>
                Array.isArray(v)
                  ? v.map((x) => [k, String(x)] as [string, string])
                  : [[k, String(v)] as [string, string]],
              ),
            ).toString()
          : '';
        curlCmd = `curl -X ${method} '${ingestUrl}${qs ? `?${qs}` : ''}'${headerFlags}`;
      } else {
        curlCmd = `curl -X ${method} '${ingestUrl}'${headerFlags}`;
        if (payload !== undefined && payload !== null) {
          const payloadStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
          curlCmd += ` \\\n  -d '${payloadStr.replace(/'/g, "'\\''")}'`;
        }
      }

      const masked = maskedPaths(e.maskFields);
      return {
        eventId: e.id,
        sourceName: e.sourceName,
        curl: curlCmd,
        maskedPaths: masked,
        note: 'Running this command re-ingests the payload as a new event; it does not replay or retry the original delivery.' +
          (masked.length > 0 ? ` The values at maskedPaths are placeholders, not the real data: replace them before running it.` : ''),
      };
    },
  },
];
