/**
 * MCP Events (SEP-3415) for OAuth sessions: events/list, events/subscribe and events/unsubscribe,
 * webhook delivery only. Each method is one API request under /api/organizations/<org>/mcp-events,
 * sent over the gateway with the connection's key. The API checks the receiving URL, stores the
 * subscription and delivers each event; this module turns the JSON-RPC params into the API's body,
 * and the API's answer into a JSON-RPC result or error.
 *
 * Two kinds of client call these methods, and a subscription remembers which one created it:
 * - `sep`: a client on the final SEP. It declares the events extension in the request's
 *   `_meta["io.modelcontextprotocol/clientCapabilities"]`, or sends the `Mcp-Name` header the SEP
 *   requires on subscribe and unsubscribe.
 * - `chatgpt`: ChatGPT, which shipped against an earlier draft. It sends neither, reads
 *   `capabilities.events` from initialize, takes -32015 for a failed endpoint check, wants an
 *   unsubscribe of an unknown subscription to succeed, and gets no `terminated` notices.
 */

import { getConfig } from '../lib/config.js';
import { currentContext } from '../lib/context.js';

/** The API routes these methods call, for the gateway's allowlist (toolRequestAllowed). */
export const EVENT_ROUTES: readonly string[] = [
  'GET /mcp-events',
  'POST /mcp-events/subscriptions',
  'POST /mcp-events/unsubscribe',
];

/** The extension's identifier, in capabilities and in a client's per-request capabilities. */
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';

/** The methods whose `Mcp-Name` header must equal `params.name` (the SEP's routing header). */
export const NAMED_EVENT_METHODS: ReadonlySet<string> = new Set(['events/subscribe', 'events/unsubscribe']);

// JSON-RPC error codes. The SEP's five are provisional until it is merged into the core schema.
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const METHOD_NOT_FOUND = -32601;
export const HEADER_MISMATCH = -32020;
export const NOT_FOUND = -32023;
export const FORBIDDEN = -32024;
export const RESOURCE_EXHAUSTED = -32025;
export const UNSUPPORTED = -32026;
export const CALLBACK_ENDPOINT_ERROR = -32027;
/** ChatGPT's code for the same failure, from the draft it shipped against. */
export const CHATGPT_CALLBACK_ENDPOINT_ERROR = -32015;

export type EventsProfile = 'sep' | 'chatgpt';

export interface EventsError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

/** What a method answers: a JSON-RPC result, or an error. */
export type EventsOutcome = { result: Record<string, unknown> } | { error: EventsError };

/** The categories the SEP allows in `data.reason` and `lastError`. */
export type CallbackReason = 'connection_refused' | 'timeout' | 'tls_error' | 'http_4xx' | 'http_5xx' | 'challenge_failed';

type Params = Record<string, unknown> | undefined;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const invalid = (message: string): EventsOutcome => ({ error: { code: INVALID_PARAMS, message } });

/**
 * Which kind of client sent this request. `mcpName` is the request's `Mcp-Name` header, or null
 * when it had none.
 */
export function eventsProfile(params: Params, mcpName: string | null): EventsProfile {
  const meta = isObject(params?._meta) ? params._meta : undefined;
  const capabilities = meta?.['io.modelcontextprotocol/clientCapabilities'];
  const extensions = isObject(capabilities) ? capabilities.extensions : undefined;
  if (isObject(extensions) && EVENTS_EXTENSION in extensions) return 'sep';
  return mcpName !== null ? 'sep' : 'chatgpt';
}

const BASE64_SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/i;

/**
 * A header value as the client meant it. A value that isn't plain ASCII travels in the transport's
 * Base64 sentinel, `=?base64?<base64 of the UTF-8 bytes>?=`. Null when the sentinel doesn't decode.
 */
export function decodeHeaderValue(raw: string): string | null {
  const match = BASE64_SENTINEL.exec(raw.trim());
  if (!match) return raw.trim();
  try {
    const bytes = Uint8Array.from(atob(match[1]), (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Whether the `Mcp-Name` header (if any) names the same event as `params.name`. */
export function mcpNameMatches(params: Params, mcpName: string | null): boolean {
  if (mcpName === null) return true; // ChatGPT sends none; the SEP's own clients always do.
  return decodeHeaderValue(mcpName) === params?.name;
}

// ---------------------------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------------------------

interface ApiAnswer {
  status: number;
  body: Record<string, unknown> | null;
}

/** One request to the org's mcp-events routes; status 0 when the API couldn't be reached. */
async function callApi(method: 'GET' | 'POST', path: string, body?: Record<string, unknown>): Promise<ApiAnswer> {
  const config = getConfig();
  const send = currentContext()?.fetch ?? fetch;
  try {
    const res = await send(`${config.apiUrl}/api/organizations/${encodeURIComponent(config.orgId)}/mcp-events${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const parsed: unknown = await res.json().catch(() => null);
    return { status: res.status, body: isObject(parsed) ? parsed : null };
  } catch {
    return { status: 0, body: null };
  }
}

/** The API's endpoint-check failure as one of the SEP's categories. */
export function callbackReason(reason: unknown, status: unknown): CallbackReason {
  switch (reason) {
    case 'timeout':
    case 'connection_refused':
    case 'tls_error':
      return reason;
    case 'http_status':
      if (typeof status === 'number' && status >= 500) return 'http_5xx';
      if (typeof status === 'number' && status >= 400) return 'http_4xx';
      return 'challenge_failed';
    default:
      // redirect, bad_response, echo, mismatch: the endpoint answered, but not with the challenge.
      return 'challenge_failed';
  }
}

/** A refused API request as a JSON-RPC error (or, for ChatGPT's unsubscribe, a success). */
function fromApiError(answer: ApiAnswer, profile: EventsProfile, method: 'list' | 'subscribe' | 'unsubscribe'): EventsOutcome {
  const body = answer.body ?? {};
  const code = typeof body.code === 'string' ? body.code : undefined;
  const message = typeof body.error === 'string' && body.error ? body.error : 'Request failed';

  switch (answer.status) {
    case 400:
      return { error: { code: INVALID_PARAMS, message, ...(isObject(body.details) ? { data: { details: body.details } } : {}) } };
    case 404:
      if (code === 'SUBSCRIPTION_NOT_FOUND' && method === 'unsubscribe' && profile === 'chatgpt') {
        // ChatGPT asks for an idempotent unsubscribe: an unknown subscription is already stopped.
        return { result: { resultType: 'complete' } };
      }
      return { error: { code: NOT_FOUND, message, data: { kind: code === 'SUBSCRIPTION_NOT_FOUND' ? 'subscription' : 'event' } } };
    case 403:
      if (code === 'LIMIT_EXCEEDED') {
        return {
          error: {
            code: RESOURCE_EXHAUSTED,
            message,
            data: { limit: 'subscriptions', ...(typeof body.max === 'number' ? { max: body.max } : {}) },
          },
        };
      }
      return { error: { code: FORBIDDEN, message } };
    case 422: {
      if (body.reason === 'invalid_url') return { error: { code: INVALID_PARAMS, message } };
      return {
        error: {
          code: profile === 'chatgpt' ? CHATGPT_CALLBACK_ENDPOINT_ERROR : CALLBACK_ENDPOINT_ERROR,
          message,
          data: { reason: callbackReason(body.reason, body.status) },
        },
      };
    }
    case 429:
      return {
        error: {
          code: RESOURCE_EXHAUSTED,
          message,
          data: { limit: 'rate', ...(typeof body.retryAfter === 'number' ? { retryAfterMs: body.retryAfter * 1000 } : {}) },
        },
      };
    case 503:
      if (code === 'MCP_EVENTS_DISABLED') return { error: { code: METHOD_NOT_FOUND, message } };
      break;
  }
  return {
    error: {
      code: INTERNAL_ERROR,
      message: answer.status === 0 ? 'Hookbase could not be reached' : `Hookbase answered ${answer.status}`,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The methods. Each runs inside the session's config and gateway fetch (runForSession).
// ---------------------------------------------------------------------------------------------

export async function listEvents(params: Params): Promise<EventsOutcome> {
  const cursor = params?.cursor;
  if (cursor !== undefined && cursor !== null && (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 200)) {
    return invalid('cursor must be the nextCursor of an earlier events/list');
  }
  const answer = await callApi('GET', typeof cursor === 'string' ? `?cursor=${encodeURIComponent(cursor)}` : '');
  if (answer.status !== 200 || !Array.isArray(answer.body?.events)) return fromApiError(answer, 'sep', 'list');
  const nextCursor = answer.body.nextCursor;
  return {
    result: {
      resultType: 'complete',
      events: answer.body.events,
      ...(typeof nextCursor === 'string' && nextCursor ? { nextCursor } : {}),
    },
  };
}

/** name, arguments and delivery, as both subscribe and unsubscribe take them. */
function subscriptionKey(params: Params): { name: string; args: Record<string, unknown> | null; delivery: Record<string, unknown> } | EventsOutcome {
  const name = params?.name;
  if (typeof name !== 'string' || name.length === 0) return invalid('name is required: an event name from events/list');
  const args = params?.arguments;
  if (args !== undefined && args !== null && !isObject(args)) return invalid('arguments must be an object');
  const delivery = params?.delivery;
  if (!isObject(delivery)) return invalid('delivery is required: { mode: "webhook", url, secret }');
  if (delivery.mode !== undefined && delivery.mode !== 'webhook') {
    return {
      error: {
        code: UNSUPPORTED,
        message: 'Hookbase delivers events by webhook only',
        data: { feature: 'deliveryMode', value: delivery.mode },
      },
    };
  }
  if (typeof delivery.url !== 'string' || delivery.url.length === 0) return invalid('delivery.url is required');
  return { name, args: args ?? null, delivery };
}

const isOutcome = (v: object): v is EventsOutcome => 'error' in v || 'result' in v;

export async function subscribeEvent(params: Params, profile: EventsProfile): Promise<EventsOutcome> {
  const key = subscriptionKey(params);
  if (isOutcome(key)) return key;
  const secret = key.delivery.secret;
  if (typeof secret !== 'string' || secret.length === 0) return invalid('delivery.secret is required: whsec_ followed by base64 of 24 to 64 random bytes');

  // There is no rejection path for a TTL value: the API clamps it to between 5 minutes and a day,
  // and a request for no expiry (null) gets a day too.
  const ttl = params?.ttlMs;
  if (ttl !== undefined && ttl !== null && (typeof ttl !== 'number' || !Number.isFinite(ttl))) return invalid('ttlMs must be a number or null');
  const ttlMs = typeof ttl === 'number' ? Math.max(1, Math.floor(ttl)) : null;

  const answer = await callApi('POST', '/subscriptions', {
    name: key.name,
    arguments: key.args,
    url: key.delivery.url,
    secret,
    ttlMs,
    profile,
  });
  const body = answer.body;
  if (answer.status !== 200 || !body || typeof body.id !== 'string') return fromApiError(answer, profile, 'subscribe');

  const status = isObject(body.deliveryStatus) ? body.deliveryStatus : {};
  return {
    result: {
      resultType: 'complete',
      id: body.id,
      refreshBefore: body.refreshBefore ?? null,
      // No replay: there is no cursor to hand back, and delivery starts now, not at a cursor the
      // client supplied.
      cursor: null,
      truncated: params?.cursor !== undefined && params?.cursor !== null,
      // On a refresh: whether delivery was running until now (a suspended or lapsed subscription
      // has just been reactivated by this call), and how the last attempts went.
      ...(body.created === false
        ? {
            deliveryStatus: {
              active: body.reactivated !== true,
              lastDeliveryAt: status.lastDeliveryAt ?? null,
              lastError: status.lastError ?? null,
              ...(typeof status.failedSince === 'string' ? { failedSince: status.failedSince } : {}),
            },
          }
        : {}),
    },
  };
}

export async function unsubscribeEvent(params: Params, profile: EventsProfile): Promise<EventsOutcome> {
  const key = subscriptionKey(params);
  if (isOutcome(key)) return key;
  const answer = await callApi('POST', '/unsubscribe', { name: key.name, arguments: key.args, url: key.delivery.url });
  if (answer.status !== 200) return fromApiError(answer, profile, 'unsubscribe');
  return { result: { resultType: 'complete' } };
}
