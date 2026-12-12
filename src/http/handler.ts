/**
 * Remote MCP transport: stateless Streamable HTTP.
 *
 * Implements the JSON-response variant of the MCP Streamable HTTP transport:
 * the client POSTs a single JSON-RPC message and receives a single JSON-RPC
 * response (no SSE stream, no session state). This covers the whole tool-calling
 * surface that hosted clients (Claude, ChatGPT connectors) need.
 *
 * Supported methods: initialize, notifications/initialized, ping, tools/list,
 * tools/call, resources/list, resources/templates/list, resources/read,
 * prompts/list, prompts/get; and, for an OAuth session with MCP Events on, events/list,
 * events/subscribe and events/unsubscribe (src/events/).
 *
 * With MCP_PROTOCOL_2026_07_28 on, a request whose params._meta names a protocol version is a
 * 2026-07-28 request (protocol2026.ts): it is checked, then served by serveModern(), which adds
 * server/discover and drops initialize, ping and batches. Every other request is served as before.
 *
 * Two kinds of session reach dispatch():
 * - API key (handleMcpRequest): a `whr_` bearer key (see auth.ts). Org resolution is deferred
 *   until the first request that needs API access (tools/call, resources/list, resources/read)
 *   so initialize/tools/list/prompts stay offline. Every tool is listed and callable; the API
 *   enforces the key's own scopes.
 * - OAuth (handleOAuthMcpRequest, from src/oauth/mcp.ts): the org comes from the grant, the API
 *   is reached through the gateway binding, and tools/list and tools/call are limited to what
 *   the grant covers (src/oauth/scopes.ts).
 */

import { z } from '../lib/zod.js';

import pkg from '../../package.json' with { type: 'json' };
import { allTools, type HookbaseTool } from '../tools/index.js';
import { hookbaseResources, RESOURCE_ROUTES } from '../resources/index.js';
import { hookbasePrompts } from '../prompts/index.js';
import { runWithConfig, type Fetch } from '../lib/context.js';
import type { Config } from '../lib/config.js';
import { toolInputSchema } from '../catalog.js';
import {
  grantCovers,
  grantLevel,
  RESOURCE_SCOPE_LEVEL,
  EVENTS_SCOPE_LEVEL,
  scopesForLevel,
  toolScopeLevel,
  oauthToolAvailable,
  type ScopeLevel,
} from '../oauth/scopes.js';
import {
  EVENT_ROUTES,
  EVENTS_EXTENSION,
  HEADER_MISMATCH,
  INTERNAL_ERROR,
  NAMED_EVENT_METHODS,
  decodeHeaderValue,
  eventsProfile,
  listEvents,
  mcpNameMatches,
  subscribeEvent,
  unsubscribeEvent,
  type EventsOutcome,
} from '../events/index.js';
import { logEvent } from '../oauth/log.js';
import { AuthError, extractApiKey, resolveConfig } from './auth.js';
import { MODERN_METHODS, MODERN_PROTOCOL, classifyMessage, stampResult, type ModernMessage } from './protocol2026.js';

const LATEST_PROTOCOL = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set([LATEST_PROTOCOL, '2025-03-26', '2024-11-05']);

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Method, Mcp-Name',
  'Access-Control-Max-Age': '86400',
};

// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;

/**
 * The most messages an OAuth session may send in one JSON-RPC batch. Each is charged to the rate
 * limits on its own, and a larger batch is refused whole. API-key sessions are not capped.
 */
export const MAX_OAUTH_BATCH = 10;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

interface JsonRpcId {
  id?: string | number | null;
}
interface JsonRpcRequest extends JsonRpcId {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

const toolByName = new Map<string, HookbaseTool>(allTools.map((t) => [t.name, t]));

interface PromptDef {
  name: string;
  description: string;
  argsSchema: z.ZodObject<z.ZodRawShape>;
  getPrompt: (args: Record<string, unknown>) => { messages: unknown[] };
}
const promptByName = new Map<string, PromptDef>(
  (hookbasePrompts as PromptDef[]).map((p) => [p.name, p]),
);

/** Convert a prompt's Zod args schema into MCP's PromptArgument[] wire shape. */
function promptArguments(schema: z.ZodObject<z.ZodRawShape>) {
  return Object.entries(schema.shape as Record<string, z.ZodType>).map(([name, field]) => ({
    name,
    description: field.description,
    required: !field.safeParse(undefined).success,
  }));
}

type ToolListEntry = { name: string; description: string; inputSchema: unknown; annotations?: unknown };

function toolListEntry(t: HookbaseTool): ToolListEntry {
  return {
    name: t.name,
    description: t.description,
    inputSchema: toolInputSchema(t),
    ...(t.annotations ? { annotations: t.annotations } : {}),
  };
}

// tools/list is identical for every API-key request — build it once per isolate.
let toolListCache: ToolListEntry[] | null = null;
function toolList() {
  if (!toolListCache) {
    toolListCache = allTools.map(toolListEntry);
  }
  return toolListCache;
}

// OAuth sessions see the tools their grant covers: three lists (read, read+write, everything),
// each built once per isolate from the full list.
const scopedToolListCache = new Map<ScopeLevel, ToolListEntry[]>();
function scopedToolList(granted: readonly string[]): ToolListEntry[] {
  const level = grantLevel(granted);
  if (!level) return [];
  let list = scopedToolListCache.get(level);
  if (!list) {
    list = toolList().filter(
      (entry) => oauthToolAvailable(entry.name) && grantCovers(scopesForLevel(level), toolScopeLevel(entry.name)),
    );
    scopedToolListCache.set(level, list);
  }
  return list;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
  });
}

function rpcError(id: JsonRpcId['id'], code: number, message: string, data?: Record<string, unknown>) {
  return { jsonrpc: '2.0' as const, id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}
function rpcResult(id: JsonRpcId['id'], result: unknown) {
  return { jsonrpc: '2.0' as const, id: id ?? null, result };
}

/** An API-key session: today's behaviour, every tool, org resolved lazily from the key. */
export interface ApiKeySession {
  kind: 'apiKey';
  apiKey: string;
  apiUrl: string;
  /** Sends the API requests (src/http/upstream.ts); the global fetch when omitted. */
  fetch?: Fetch;
  /** MCP_PROTOCOL_2026_07_28: serve 2026-07-28 requests (protocol2026.ts). Off when omitted. */
  protocol2026?: boolean;
}

/** An OAuth session, built by src/oauth/mcp.ts from a validated access token. */
export interface OAuthSession {
  kind: 'oauth';
  /** The connection's org and upstream key; no /api/auth/me lookup. */
  config: Config;
  /**
   * The fetch for one tool call or resource request (over the API_GATEWAY binding), limited to
   * `routes`: the tool's declared routes, or RESOURCE_ROUTES.
   */
  fetchFor(routes: readonly string[]): Fetch;
  /**
   * Charges the rate limits for `messages` JSON-RPC messages; the 429 to send when refused, else
   * null. Called once per request, before anything in it runs.
   */
  admit(messages: number): Promise<Response | null>;
  /** The scopes the access token carries. */
  scopes: readonly string[];
  /** How a call outside the grant is refused. */
  challengeStyle: 'http403' | 'tool_meta';
  /** MCP Events (MCP_EVENTS_ENABLED): advertised in initialize, and events/* answered. */
  eventsEnabled: boolean;
  /** MCP_PROTOCOL_2026_07_28: serve 2026-07-28 requests (protocol2026.ts). Off when omitted. */
  protocol2026?: boolean;
  /** The HTTP 403 (with its insufficient_scope challenge) for an operation that needs `scopes`. */
  insufficientScope(scopes: ScopeLevel[], description: string): Response;
  /** The HTTP 401 invalid_token response for a grant that stopped working. */
  invalidToken(description: string): Response;
  /**
   * Called after an API request answered 401. Resolves true when the connection is really gone
   * (its grant is then revoked), false when the 401 meant something else.
   */
  upstreamUnauthorized(): Promise<boolean>;
}

export type McpSession = ApiKeySession | OAuthSession;

/** What dispatch() needs from the HTTP request besides the message. */
interface RequestFacts {
  /** The `Mcp-Name` header, or null when the request had none. */
  mcpName: string | null;
  /**
   * The `Mcp-Method` header, decoded once per request (decodeHeaderValue): undefined when the
   * request had none, null when its Base64 form doesn't decode (which matches no method).
   */
  mcpMethod: string | null | undefined;
}

/** Thrown inside dispatch() to answer the whole HTTP request with `response` instead. */
class HttpOutcome extends Error {
  constructor(readonly response: Response) {
    super('http outcome');
  }
}

/**
 * What runs the tools: the config, plus, for an OAuth session, a fetch limited to `routes` and
 * the 401 watch.
 */
async function runForSession<T>(session: McpSession, config: Config, routes: readonly string[], fn: () => Promise<T>): Promise<T> {
  if (session.kind === 'apiKey') return runWithConfig(config, fn, session.fetch ? { fetch: session.fetch } : {});

  let unauthorized = false;
  const send = session.fetchFor(routes);
  const fetch: Fetch = async (input, init) => {
    const res = await send(input, init);
    if (res.status === 401) unauthorized = true;
    return res;
  };
  const result = await runWithConfig(config, fn, { fetch });
  if (unauthorized && (await session.upstreamUnauthorized())) {
    throw new HttpOutcome(session.invalidToken('The connection was revoked or has expired. Connect Hookbase again.'));
  }
  return result;
}

/**
 * The config to run tools with. API key: resolved now (may call /api/auth/me), or a JSON-RPC
 * error for the caller to return. OAuth: from the grant.
 */
async function sessionConfig(session: McpSession, id: JsonRpcId['id']): Promise<{ config: Config } | { error: object }> {
  if (session.kind === 'oauth') return { config: session.config };
  try {
    return { config: await resolveConfig(session.apiKey, session.apiUrl, session.fetch) };
  } catch (error) {
    if (error instanceof AuthError) return { error: rpcError(id, INVALID_PARAMS, error.message) };
    throw error;
  }
}

/** A scope check dispatch() makes before running a message. */
interface ScopeCheck {
  level: ScopeLevel;
  /** The operation, as the refusal names it. */
  what: string;
  /** How a refusal is made when it doesn't follow the session's challengeStyle. */
  style?: OAuthSession['challengeStyle'];
}

/**
 * How `check` refuses an OAuth operation the grant doesn't cover, in the session's style unless the
 * check fixes one: `http`, the HTTP 403 with its insufficient_scope challenge, which answers the
 * whole request; or `reply` (tool_meta), a tool error that answers this message alone. Null when
 * there is no check or the grant covers it.
 */
function scopeRefusal(
  session: McpSession,
  id: JsonRpcId['id'],
  check: ScopeCheck | null,
): { http: Response } | { reply: object } | null {
  if (!check || session.kind !== 'oauth' || grantCovers(session.scopes, check.level)) return null;
  const needed = scopesForLevel(check.level);
  const description = `${check.what} needs the ${check.level} permission, which this connection was not granted.`;
  const refusal = session.insufficientScope(needed, description);
  if ((check.style ?? session.challengeStyle) === 'tool_meta') {
    // ChatGPT's documented step-up shape: a tool error carrying the challenge in _meta.
    return {
      reply: rpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify({ error: description, code: 'insufficient_scope', requiredScope: needed.join(' ') }, null, 2) }],
        isError: true,
        _meta: { 'mcp/www_authenticate': [refusal.headers.get('WWW-Authenticate') ?? ''] },
      }),
    };
  }
  return { http: refusal };
}

/**
 * Whether this session is offered MCP Events: an OAuth session with it switched on. API-key
 * sessions never are, and get -32601 as a server without the extension answers. The grant's scope
 * is checked per request, as for tools.
 */
function eventsAvailable(session: McpSession): session is OAuthSession {
  return session.kind === 'oauth' && session.eventsEnabled;
}

/** Whether `msg` is a notification: dispatch() takes a null id for none. */
const isNotificationMessage = (msg: JsonRpcRequest) => msg.id === undefined || msg.id === null;

/**
 * `msg` as a request dispatch() runs, or the reply it gets instead: Invalid Request, or nothing for
 * a notification. `msg` is the client's JSON, so it is checked before it is read as a request.
 */
function readRequest(msg: unknown): { request: JsonRpcRequest } | { reply: object | null } {
  // Not an object (null, a number, an array...), or an id that is not a string or number: there is
  // no id to answer to, so the error carries a null one, as JSON-RPC says.
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg) || !isValidId((msg as JsonRpcId).id)) {
    return { reply: rpcError(null, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request') };
  }
  const request = msg as JsonRpcRequest;
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return { reply: isNotificationMessage(request) ? null : rpcError(request.id, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request') };
  }
  return { request };
}

/** The tool a tools/call names; undefined when its name isn't a tool's. */
function namedTool(params: JsonRpcRequest['params']): HookbaseTool | undefined {
  const name = params?.name;
  return typeof name === 'string' && name ? toolByName.get(name) : undefined;
}

/** The resource `uri` names, with its variables; undefined when it names none. */
function matchResource(uri: string) {
  const match = hookbaseResources
    .map((def) => ({ def, variables: def.template.uriTemplate.match(uri) }))
    .find((m) => m.variables !== null);
  return match?.variables ? { def: match.def, variables: match.variables } : undefined;
}

/**
 * The scope check dispatch() makes before running `msg`, or null when it makes none: an API-key
 * session, a method that needs no scope, or a message dispatch() answers without running anything
 * (an unknown tool, a tool no OAuth connection gets, a resource that doesn't exist, events/* where
 * MCP Events isn't offered, or an events/* notification).
 *
 * Every scope check dispatch() makes comes from here, and serve() uses it to refuse a batch before
 * any of it runs, so the two can't disagree. Whatever dispatch() answers before the check must
 * also make this null.
 */
function scopeCheck(msg: JsonRpcRequest, session: McpSession): ScopeCheck | null {
  if (session.kind !== 'oauth') return null;
  switch (msg.method) {
    case 'tools/call': {
      const tool = namedTool(msg.params);
      if (!tool || !oauthToolAvailable(tool.name)) return null;
      return { level: toolScopeLevel(tool.name), what: tool.name };
    }
    case 'resources/list':
      return { level: RESOURCE_SCOPE_LEVEL, what: 'Listing resources' };
    case 'resources/read': {
      // A grant that covers it needs no check, so the URI is matched only when it could be refused:
      // the match is the one costly test here (up to a megabyte of URI against each template), and
      // for a batch it runs before the rate limits.
      if (grantCovers(session.scopes, RESOURCE_SCOPE_LEVEL)) return null;
      const uri = msg.params?.uri;
      if (typeof uri !== 'string' || !uri || !matchResource(uri)) return null;
      return { level: RESOURCE_SCOPE_LEVEL, what: 'Reading a resource' };
    }
    case 'events/list':
    case 'events/subscribe':
    case 'events/unsubscribe':
      if (!eventsAvailable(session) || isNotificationMessage(msg)) return null;
      // Always the HTTP 403 challenge, whatever SCOPE_CHALLENGE_STYLE says: tool_meta's refusal is a
      // tool result, which an events client would take for the method's own result.
      return { level: EVENTS_SCOPE_LEVEL, what: 'Receiving events', style: 'http403' };
    default:
      return null;
  }
}

/**
 * The HTTP 403 for the first of a batch's `messages` that dispatch() would refuse with it, or null.
 * The messages run side by side, so a 403 found while running would replace the whole response
 * after the others had already reached the API, and their results would be lost. A tool_meta
 * refusal answers its own message, so it is left to dispatch().
 */
function batchScopeRefusal(messages: readonly unknown[], session: McpSession): Response | null {
  if (session.kind !== 'oauth') return null;
  for (const msg of messages) {
    const read = readRequest(msg);
    if (!('request' in read)) continue;
    const refused = scopeRefusal(session, read.request.id, scopeCheck(read.request, session));
    if (refused && 'http' in refused) return refused.http;
  }
  return null;
}

function eventsResponse(id: JsonRpcId['id'], outcome: EventsOutcome) {
  return 'result' in outcome ? rpcResult(id, outcome.result) : rpcError(id, outcome.error.code, outcome.error.message, outcome.error.data);
}

/** Whether `id` is one JSON-RPC allows: a string, a number, or null (or none, for a notification). */
function isValidId(id: unknown): id is JsonRpcId['id'] {
  return id === undefined || id === null || typeof id === 'string' || typeof id === 'number';
}

/**
 * The HTTP 400 HeaderMismatch for the first of `messages` the request's routing headers (SEP-2243)
 * don't describe, or null when they describe them all. `Mcp-Method`, when sent, must be every
 * message's method. `Mcp-Name`, when sent, must be the event that events/subscribe and
 * events/unsubscribe name (only checked where those methods are offered). A message that isn't a
 * request at all is left to dispatch(), which answers it Invalid Request.
 */
function routingHeaderRefusal(messages: readonly unknown[], session: McpSession, facts: RequestFacts): Response | null {
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) continue;
    const { id, method, params } = msg as Partial<JsonRpcRequest>;
    if (typeof method !== 'string') continue;
    const replyId = isValidId(id) ? id : null;
    if (facts.mcpMethod !== undefined && facts.mcpMethod !== method) {
      return jsonResponse(rpcError(replyId, HEADER_MISMATCH, 'The Mcp-Method header does not match the method'), 400);
    }
    if (eventsAvailable(session) && NAMED_EVENT_METHODS.has(method) && !mcpNameMatches(params, facts.mcpName)) {
      return jsonResponse(rpcError(replyId, HEADER_MISMATCH, 'The Mcp-Name header does not match params.name'), 400);
    }
  }
  return null;
}

const API_KEY_INSTRUCTIONS =
  'Hookbase webhook relay. Manage sources, destinations, routes, deliveries, ' +
  'outbound webhooks, and tunnels. All actions are scoped to the API key\'s organization.';
const OAUTH_INSTRUCTIONS =
  'Hookbase webhook relay. Manage sources, destinations, routes, deliveries, ' +
  'outbound webhooks, and tunnels. All actions are scoped to the organization this connection was approved for, ' +
  'and only the tools its permissions cover are listed.';

const SERVER_INFO = { name: 'hookbase', version: pkg.version };

/** Both spellings of MCP Events where it is offered: the SEP's extension entry, and the top-level `events` ChatGPT reads. */
function eventsCapabilities(session: McpSession) {
  return eventsAvailable(session) ? { events: {}, extensions: { [EVENTS_EXTENSION]: {} } } : {};
}

function instructionsFor(session: McpSession): string {
  return session.kind === 'oauth' ? OAUTH_INSTRUCTIONS : API_KEY_INSTRUCTIONS;
}

/**
 * Dispatch one JSON-RPC request. Returns a response object, or null for a notification. `message`
 * is the client's JSON, so it is checked before it is read as a request (readRequest).
 */
async function dispatch(message: unknown, session: McpSession, facts: RequestFacts): Promise<object | null> {
  const read = readRequest(message);
  if ('reply' in read) return read.reply;
  const msg = read.request;
  const isNotification = isNotificationMessage(msg);

  // serve() has checked the routing headers against every message before running any of them; this
  // is the same check for the one about to run, so no path reaches a method without it.
  const mismatch = routingHeaderRefusal([msg], session, facts);
  if (mismatch) throw new HttpOutcome(mismatch);

  // Every scope check, for every method (scopeCheck). For a batch, serve() has already refused any
  // message this would answer with the HTTP 403, so here that only happens for a single request.
  const refused = scopeRefusal(session, msg.id, scopeCheck(msg, session));
  if (refused && 'http' in refused) throw new HttpOutcome(refused.http);
  if (refused) return refused.reply;

  switch (msg.method) {
    case 'initialize': {
      const requested = (msg.params?.protocolVersion as string | undefined) ?? LATEST_PROTOCOL;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : LATEST_PROTOCOL;
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          prompts: { listChanged: false },
          ...eventsCapabilities(session),
        },
        serverInfo: SERVER_INFO,
        instructions: instructionsFor(session),
      });
    }

    // Fire-and-forget lifecycle notifications — acknowledge with no response.
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;

    case 'ping':
      return isNotification ? null : rpcResult(msg.id, {});

    case 'tools/list':
      return rpcResult(msg.id, { tools: session.kind === 'oauth' ? scopedToolList(session.scopes) : toolList() });

    case 'tools/call': {
      const name = msg.params?.name;
      const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const tool = namedTool(msg.params);
      if (!tool) {
        // Only a string is put in the message: turning anything else into text could fail (a
        // deeply nested array overflows the stack).
        return rpcError(msg.id, INVALID_PARAMS, `Unknown tool: ${typeof name === 'string' && name ? name : '(none)'}`);
      }

      if (session.kind === 'oauth' && !oauthToolAvailable(tool.name)) {
        // No scope would help, so this is not an insufficient_scope challenge.
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `${tool.name} is not available over an OAuth connection: managing API keys and other credentials needs a person signed in to the Hookbase dashboard.`,
        );
      }

      const parsed = tool.inputSchema.safeParse(args);
      if (!parsed.success) {
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `Invalid arguments for ${tool.name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }

      // Resolve org (may call /api/auth/me) only now that a tool is actually run.
      const resolved = await sessionConfig(session, msg.id);
      if ('error' in resolved) return resolved.error;

      try {
        const result = await runForSession(session, resolved.config, tool.routes, async () => tool.handler(parsed.data));
        const isError =
          result !== null && typeof result === 'object' && 'error' in (result as Record<string, unknown>);
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError,
        });
      } catch (error) {
        if (error instanceof HttpOutcome) throw error;
        const message = error instanceof Error ? error.message : 'Unknown error';
        return rpcResult(msg.id, {
          content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
          isError: true,
        });
      }
    }

    case 'resources/templates/list':
      return rpcResult(msg.id, {
        resourceTemplates: hookbaseResources.map((r) => ({
          name: r.name,
          uriTemplate: r.template.uriTemplate.toString(),
          ...r.metadata,
        })),
      });

    case 'resources/list': {
      const resolved = await sessionConfig(session, msg.id);
      if ('error' in resolved) return resolved.error;
      const resources = await runForSession(session, resolved.config, RESOURCE_ROUTES, async () => {
        const collected: Array<Record<string, unknown>> = [];
        for (const def of hookbaseResources) {
          const list = def.template.listCallback;
          if (!list) continue;
          const result = await list({} as never);
          for (const resource of result.resources) {
            collected.push({ ...def.metadata, ...resource });
          }
        }
        return collected;
      });
      return rpcResult(msg.id, { resources });
    }

    case 'resources/read': {
      const uriStr = msg.params?.uri;
      // A uri that isn't a string can't be matched, and isn't put in a message (see tools/call).
      if (typeof uriStr !== 'string' || !uriStr) {
        return rpcError(msg.id, INVALID_PARAMS, 'Missing uri parameter');
      }
      const match = matchResource(uriStr);
      if (!match) {
        return rpcError(msg.id, INVALID_PARAMS, `Resource not found: ${uriStr}`);
      }
      const resolved = await sessionConfig(session, msg.id);
      if ('error' in resolved) return resolved.error;
      const { def, variables } = match;
      const result = await runForSession(session, resolved.config, RESOURCE_ROUTES, async () =>
        def.read(new URL(uriStr), variables, {} as never),
      );
      return rpcResult(msg.id, result);
    }

    case 'prompts/list':
      return rpcResult(msg.id, {
        prompts: Array.from(promptByName.values()).map((p) => ({
          name: p.name,
          description: p.description,
          arguments: promptArguments(p.argsSchema),
        })),
      });

    case 'prompts/get': {
      const name = msg.params?.name;
      const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const prompt = typeof name === 'string' && name ? promptByName.get(name) : undefined;
      if (!prompt) {
        // As for tools/call: only a string is put in the message.
        return rpcError(msg.id, INVALID_PARAMS, `Unknown prompt: ${typeof name === 'string' && name ? name : '(none)'}`);
      }
      const parsed = prompt.argsSchema.safeParse(args);
      if (!parsed.success) {
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `Invalid arguments for ${prompt.name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      const result = prompt.getPrompt(parsed.data);
      return rpcResult(msg.id, { description: prompt.description, ...result });
    }

    case 'events/list':
    case 'events/subscribe':
    case 'events/unsubscribe': {
      if (!eventsAvailable(session)) break;
      if (isNotification) return null;
      // The Mcp-Name header was checked with the other routing headers, and the grant's scope (always
      // with the HTTP 403 challenge), at the top of dispatch().
      try {
        const profile = eventsProfile(msg.params, facts.mcpName);
        const outcome = await runForSession(session, session.config, EVENT_ROUTES, () =>
          msg.method === 'events/list'
            ? listEvents(msg.params)
            : msg.method === 'events/subscribe'
              ? subscribeEvent(msg.params, profile)
              : unsubscribeEvent(msg.params, profile),
        );
        return eventsResponse(msg.id, outcome);
      } catch (error) {
        if (error instanceof HttpOutcome) throw error;
        // A failure here answers this message, not the whole request (or batch) with an HTTP 500.
        // Only the error's class is logged: its message could hold the subscription's URL or secret.
        logEvent('mcp.events_failed', { method: msg.method, error: error instanceof Error ? error.name : typeof error }, 'error');
        return rpcError(msg.id, INTERNAL_ERROR, 'Internal error');
      }
    }
  }
  return isNotification ? null : rpcError(msg.id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
}

const EVENTS_METHODS: ReadonlySet<string> = new Set(['events/list', 'events/subscribe', 'events/unsubscribe']);

/**
 * server/discover's result, before stampResult(). The capabilities are initialize's, without
 * `listChanged` (2026 sends list changes only over subscriptions/listen, which isn't offered), and
 * the server's identity goes in `_meta`, not the body.
 */
function discoverResult(session: McpSession) {
  return {
    supportedVersions: [MODERN_PROTOCOL],
    capabilities: { tools: {}, resources: {}, prompts: {}, ...eventsCapabilities(session) },
    instructions: instructionsFor(session),
  };
}

/**
 * Answers a 2026-07-28 message that classifyMessage() let through. The rate limits are charged as
 * for any single request. A notification is accepted and nothing runs (none of the 2026 ones asks
 * this server to do anything). A request runs through dispatch(), so the routing-header and scope
 * checks are the same as before, and its result gets the fields 2026 requires (stampResult).
 */
async function serveModern(message: ModernMessage, session: McpSession, facts: RequestFacts): Promise<Response> {
  const request: JsonRpcRequest = {
    jsonrpc: '2.0',
    id: message.id,
    method: message.method,
    ...(message.params ? { params: message.params } : {}),
  };
  // The events Mcp-Name check, before the charge, as on the existing single-request path.
  const mismatch = routingHeaderRefusal([request], session, facts);
  if (mismatch) return mismatch;
  if (session.kind === 'oauth') {
    const refused = await session.admit(1);
    if (refused) return refused;
  }
  if (message.notification) return new Response(null, { status: 202, headers: CORS_HEADERS });

  const { id, method } = message;
  if (method === 'server/discover') {
    return jsonResponse(rpcResult(id, stampResult(method, discoverResult(session), SERVER_INFO)));
  }
  // A method 2026 doesn't have (initialize, ping...) or this session isn't offered: 404, as the
  // reference server answers a method missing from the revision's registry.
  if (!MODERN_METHODS.has(method) && !(eventsAvailable(session) && EVENTS_METHODS.has(method))) {
    return jsonResponse(rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`), 404);
  }
  const reply = await dispatch(request, session, facts);
  if (reply === null) return new Response(null, { status: 202, headers: CORS_HEADERS });
  if (!('result' in reply)) return jsonResponse(reply);
  return jsonResponse({ ...reply, result: stampResult(method, reply.result, SERVER_INFO) });
}

/** Parses the JSON-RPC body and answers it for `session`. The caller has checked the method. */
async function serve(request: Request, session: McpSession): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, PARSE_ERROR, 'Invalid JSON'), 400);
  }

  const mcpMethod = request.headers.get('Mcp-Method');
  const facts: RequestFacts = {
    mcpName: request.headers.get('Mcp-Name'),
    mcpMethod: mcpMethod === null ? undefined : decodeHeaderValue(mcpMethod),
  };
  try {
    // 2026-07-28 (MCP_PROTOCOL_2026_07_28): a message that claims it is checked and served by
    // serveModern(), and a batch holding one is refused. Everything else goes on as before.
    if (session.protocol2026) {
      const route = classifyMessage(body, {
        protocolVersion: request.headers.get('MCP-Protocol-Version'),
        mcpMethod: facts.mcpMethod,
        mcpName: facts.mcpName,
      });
      if (route.kind === 'refuse') return jsonResponse(rpcError(route.id, route.code, route.message, route.data), route.status);
      if (route.kind === 'modern') return await serveModern(route, session, facts);
    }

    // Batch: process each, return only the non-notification responses.
    if (Array.isArray(body)) {
      if (body.length === 0) {
        return jsonResponse(rpcError(null, INVALID_REQUEST, 'Empty batch'), 400);
      }
      if (session.kind === 'oauth' && body.length > MAX_OAUTH_BATCH) {
        return jsonResponse(rpcError(null, INVALID_REQUEST, `A batch may hold at most ${MAX_OAUTH_BATCH} messages`), 400);
      }
      // Every message is checked against the routing headers before any is charged or run: the
      // messages run side by side, so a refusal found while running would come after the others
      // had already reached the API.
      const mismatch = routingHeaderRefusal(body, session, facts);
      if (mismatch) return mismatch;
      // The same for the scope checks that answer with the HTTP 403 (a single request is charged
      // first, as before: dispatch() refuses it).
      const outOfScope = batchScopeRefusal(body, session);
      if (outOfScope) return outOfScope;
      if (session.kind === 'oauth') {
        const refused = await session.admit(body.length);
        if (refused) return refused;
      }
      const responses = (
        await Promise.all(body.map((m) => dispatch(m, session, facts)))
      ).filter((r): r is object => r !== null);
      // All notifications → 202 with no body.
      return responses.length ? jsonResponse(responses) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    const mismatch = routingHeaderRefusal([body], session, facts);
    if (mismatch) return mismatch;
    if (session.kind === 'oauth') {
      const refused = await session.admit(1);
      if (refused) return refused;
    }
    const response = await dispatch(body, session, facts);
    if (response === null) {
      return new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    return jsonResponse(response);
  } catch (error) {
    if (error instanceof HttpOutcome) return error.response;
    throw error;
  }
}

/** OPTIONS and non-POST answers shared by both entry points; null for a POST. */
function preflight(request: Request): Response | null {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  // Stateless server: no server-initiated streams, so GET/DELETE have nothing to do.
  if (request.method !== 'POST') {
    return jsonResponse(rpcError(null, INVALID_REQUEST, 'Only POST is supported'), 405);
  }
  return null;
}

/**
 * Entry point for the Worker. Handles one HTTP request to the MCP endpoint with a `whr_` API key.
 * `options.fetch` sends its API requests (the API service binding in the Worker).
 */
export async function handleMcpRequest(
  request: Request,
  apiUrl: string,
  options: { fetch?: Fetch; protocol2026?: boolean } = {},
): Promise<Response> {
  const early = preflight(request);
  if (early) return early;

  let apiKey: string;
  try {
    apiKey = extractApiKey(request);
  } catch (error) {
    if (error instanceof AuthError) {
      return new Response(JSON.stringify(rpcError(null, INVALID_REQUEST, error.message)), {
        status: error.status,
        headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer', ...CORS_HEADERS },
      });
    }
    throw error;
  }

  return serve(request, {
    kind: 'apiKey',
    apiKey,
    apiUrl,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.protocol2026 ? { protocol2026: true } : {}),
  });
}

/**
 * Handles one HTTP request to the MCP endpoint for an OAuth session (the access token was
 * already validated by the provider; see src/oauth/mcp.ts).
 */
export async function handleOAuthMcpRequest(request: Request, session: OAuthSession): Promise<Response> {
  return preflight(request) ?? serve(request, session);
}
