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
  NAMED_EVENT_METHODS,
  eventsProfile,
  listEvents,
  mcpNameMatches,
  subscribeEvent,
  unsubscribeEvent,
  type EventsOutcome,
} from '../events/index.js';
import { AuthError, extractApiKey, resolveConfig } from './auth.js';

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

/** Refuses an OAuth operation the grant doesn't cover, in the configured style; null when allowed. */
function scopeRefusal(session: McpSession, id: JsonRpcId['id'], level: ScopeLevel, what: string): object | null {
  if (session.kind !== 'oauth' || grantCovers(session.scopes, level)) return null;
  const needed = scopesForLevel(level);
  const description = `${what} needs the ${level} permission, which this connection was not granted.`;
  const refusal = session.insufficientScope(needed, description);
  if (session.challengeStyle === 'tool_meta') {
    // ChatGPT's documented step-up shape: a tool error carrying the challenge in _meta.
    return rpcResult(id, {
      content: [{ type: 'text', text: JSON.stringify({ error: description, code: 'insufficient_scope', requiredScope: needed.join(' ') }, null, 2) }],
      isError: true,
      _meta: { 'mcp/www_authenticate': [refusal.headers.get('WWW-Authenticate') ?? ''] },
    });
  }
  throw new HttpOutcome(refusal);
}

/**
 * Whether this session is offered MCP Events: an OAuth session with it switched on. API-key
 * sessions never are, and get -32601 as a server without the extension answers. The grant's scope
 * is checked per request, as for tools.
 */
function eventsAvailable(session: McpSession): session is OAuthSession {
  return session.kind === 'oauth' && session.eventsEnabled;
}

function eventsResponse(id: JsonRpcId['id'], outcome: EventsOutcome) {
  return 'result' in outcome ? rpcResult(id, outcome.result) : rpcError(id, outcome.error.code, outcome.error.message, outcome.error.data);
}

const API_KEY_INSTRUCTIONS =
  'Hookbase webhook relay. Manage sources, destinations, routes, deliveries, ' +
  'outbound webhooks, and tunnels. All actions are scoped to the API key\'s organization.';
const OAUTH_INSTRUCTIONS =
  'Hookbase webhook relay. Manage sources, destinations, routes, deliveries, ' +
  'outbound webhooks, and tunnels. All actions are scoped to the organization this connection was approved for, ' +
  'and only the tools its permissions cover are listed.';

/** Dispatch one JSON-RPC request. Returns a response object, or null for a notification. */
async function dispatch(msg: JsonRpcRequest, session: McpSession, facts: RequestFacts): Promise<object | null> {
  const isNotification = msg.id === undefined || msg.id === null;

  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return isNotification ? null : rpcError(msg?.id, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request');
  }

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
          // Both spellings: the SEP's extension entry, and the top-level `events` ChatGPT reads.
          ...(eventsAvailable(session) ? { events: {}, extensions: { [EVENTS_EXTENSION]: {} } } : {}),
        },
        serverInfo: { name: 'hookbase', version: pkg.version },
        instructions: session.kind === 'oauth' ? OAUTH_INSTRUCTIONS : API_KEY_INSTRUCTIONS,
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
      const name = msg.params?.name as string | undefined;
      const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const tool = name ? toolByName.get(name) : undefined;
      if (!tool) {
        return rpcError(msg.id, INVALID_PARAMS, `Unknown tool: ${name ?? '(none)'}`);
      }

      if (session.kind === 'oauth' && !oauthToolAvailable(tool.name)) {
        // No scope would help, so this is not an insufficient_scope challenge.
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `${tool.name} is not available over an OAuth connection: managing API keys and other credentials needs a person signed in to the Hookbase dashboard.`,
        );
      }
      const refused = scopeRefusal(session, msg.id, toolScopeLevel(tool.name), tool.name);
      if (refused) return refused;

      const parsed = tool.inputSchema.safeParse(args);
      if (!parsed.success) {
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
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
      const refused = scopeRefusal(session, msg.id, RESOURCE_SCOPE_LEVEL, 'Listing resources');
      if (refused) return refused;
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
      const uriStr = msg.params?.uri as string | undefined;
      if (!uriStr) {
        return rpcError(msg.id, INVALID_PARAMS, 'Missing uri parameter');
      }
      const match = hookbaseResources
        .map((def) => ({ def, variables: def.template.uriTemplate.match(uriStr) }))
        .find((m) => m.variables !== null);
      if (!match || !match.variables) {
        return rpcError(msg.id, INVALID_PARAMS, `Resource not found: ${uriStr}`);
      }
      const refused = scopeRefusal(session, msg.id, RESOURCE_SCOPE_LEVEL, 'Reading a resource');
      if (refused) return refused;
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
      const name = msg.params?.name as string | undefined;
      const args = (msg.params?.arguments as Record<string, unknown> | undefined) ?? {};
      const prompt = name ? promptByName.get(name) : undefined;
      if (!prompt) {
        return rpcError(msg.id, INVALID_PARAMS, `Unknown prompt: ${name ?? '(none)'}`);
      }
      const parsed = prompt.argsSchema.safeParse(args);
      if (!parsed.success) {
        return rpcError(
          msg.id,
          INVALID_PARAMS,
          `Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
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
      // The SEP's routing header, when sent, must name the same event as the body (ChatGPT sends none).
      if (NAMED_EVENT_METHODS.has(msg.method) && !mcpNameMatches(msg.params, facts.mcpName)) {
        throw new HttpOutcome(jsonResponse(rpcError(msg.id, HEADER_MISMATCH, 'The Mcp-Name header does not match params.name'), 400));
      }
      const refused = scopeRefusal(session, msg.id, EVENTS_SCOPE_LEVEL, 'Receiving events');
      if (refused) return refused;
      const profile = eventsProfile(msg.params, facts.mcpName);
      const outcome = await runForSession(session, session.config, EVENT_ROUTES, () =>
        msg.method === 'events/list'
          ? listEvents(msg.params)
          : msg.method === 'events/subscribe'
            ? subscribeEvent(msg.params, profile)
            : unsubscribeEvent(msg.params, profile),
      );
      return eventsResponse(msg.id, outcome);
    }
  }
  return isNotification ? null : rpcError(msg.id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
}

/** Parses the JSON-RPC body and answers it for `session`. The caller has checked the method. */
async function serve(request: Request, session: McpSession): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(rpcError(null, PARSE_ERROR, 'Invalid JSON'), 400);
  }

  const facts: RequestFacts = { mcpName: request.headers.get('Mcp-Name') };
  try {
    // Batch: process each, return only the non-notification responses.
    if (Array.isArray(body)) {
      if (body.length === 0) {
        return jsonResponse(rpcError(null, INVALID_REQUEST, 'Empty batch'), 400);
      }
      if (session.kind === 'oauth' && body.length > MAX_OAUTH_BATCH) {
        return jsonResponse(rpcError(null, INVALID_REQUEST, `A batch may hold at most ${MAX_OAUTH_BATCH} messages`), 400);
      }
      if (session.kind === 'oauth') {
        const refused = await session.admit(body.length);
        if (refused) return refused;
      }
      const responses = (
        await Promise.all(body.map((m) => dispatch(m as JsonRpcRequest, session, facts)))
      ).filter((r): r is object => r !== null);
      // All notifications → 202 with no body.
      return responses.length ? jsonResponse(responses) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    if (session.kind === 'oauth') {
      const refused = await session.admit(1);
      if (refused) return refused;
    }
    const response = await dispatch(body as JsonRpcRequest, session, facts);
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
export async function handleMcpRequest(request: Request, apiUrl: string, options: { fetch?: Fetch } = {}): Promise<Response> {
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

  return serve(request, { kind: 'apiKey', apiKey, apiUrl, ...(options.fetch ? { fetch: options.fetch } : {}) });
}

/**
 * Handles one HTTP request to the MCP endpoint for an OAuth session (the access token was
 * already validated by the provider; see src/oauth/mcp.ts).
 */
export async function handleOAuthMcpRequest(request: Request, session: OAuthSession): Promise<Response> {
  return preflight(request) ?? serve(request, session);
}
