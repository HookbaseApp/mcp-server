/**
 * MCP protocol revision 2026-07-28 on the HTTP transport, behind MCP_PROTOCOL_2026_07_28.
 *
 * 2026-07-28 drops the initialize handshake: every request carries its own protocol version,
 * client info and capabilities in `params._meta` (the per-request envelope), and the client learns
 * what the server offers from `server/discover`. A message is a 2026 message when its envelope names
 * a protocol version (the claim); everything else is served exactly as before.
 *
 * classifyMessage() sorts a parsed body into one of three: `legacy` (no claim, served by the
 * existing path), `modern` (a 2026 request or notification that passed every check here), or a
 * `refuse` answered before anything runs. The checks and their order follow the reference server
 * (@modelcontextprotocol/server 2.x), so a request that fails several is refused for the same one:
 *
 * 1. A batch with any 2026 message in it: -32600, HTTP 400 (2026 has no batches).
 * 2. initialize without a valid 2026 claim is the old handshake (legacy), unless the
 *    MCP-Protocol-Version header names 2026-07-28 or later: -32020.
 * 3. A claim with a malformed envelope: -32602, HTTP 400. A header that disagrees with the claim,
 *    or an Mcp-Method that isn't the method: -32020, HTTP 400.
 * 4. No claim, but an MCP-Protocol-Version header naming 2026-07-28 or later: -32602, HTTP 400.
 * 5. A claim naming a version this server doesn't serve: -32022, HTTP 400, with the supported list.
 * 6. A request (not a notification) without MCP-Protocol-Version or Mcp-Method, or whose Mcp-Name
 *    is missing or isn't the tool, prompt or resource the body names: -32020, HTTP 400.
 *
 * What a 2026 request may call, and the result fields it must get (stampResult), are here too; the
 * handler (handler.ts) runs the method.
 */

import { decodeHeaderValue } from '../events/index.js';

export const MODERN_PROTOCOL = '2026-07-28';
/** The 2026-era revisions this server serves. */
export const SUPPORTED_MODERN_PROTOCOLS: readonly string[] = [MODERN_PROTOCOL];

export const PROTOCOL_VERSION_META_KEY = 'io.modelcontextprotocol/protocolVersion';
export const CLIENT_INFO_META_KEY = 'io.modelcontextprotocol/clientInfo';
export const CLIENT_CAPABILITIES_META_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const LOG_LEVEL_META_KEY = 'io.modelcontextprotocol/logLevel';
export const SERVER_INFO_META_KEY = 'io.modelcontextprotocol/serverInfo';

export const INVALID_REQUEST = -32600;
export const INVALID_PARAMS = -32602;
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/**
 * The 2026 methods this server answers for every session. events/* are added by the handler where
 * MCP Events is offered. Anything else on a 2026 request (initialize, ping, completion/complete,
 * subscriptions/listen...) is method-not-found.
 */
export const MODERN_METHODS: ReadonlySet<string> = new Set([
  'server/discover',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
]);

/** The results that must carry ttlMs and cacheScope (SEP-2549). */
const CACHEABLE_METHODS: ReadonlySet<string> = new Set([
  'server/discover',
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
]);

/**
 * The cache hints every cacheable result gets: no caching, and private to this caller. Tool lists
 * depend on the grant, which can change at any time.
 */
const CACHE_TTL_MS = 0;
const CACHE_SCOPE = 'private';

/** The body field the Mcp-Name header must name, for the methods that have one (SEP-2243). */
const MCP_NAME_SOURCE: Readonly<Record<string, 'name' | 'uri'>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

const LOG_LEVELS: ReadonlySet<string> = new Set(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency']);

/** The most of a requested version echoed back in -32022's data. */
const MAX_ECHOED_VERSION_LENGTH = 100;

/** The standard request headers, as serve() read them. */
export interface StandardHeaders {
  /** MCP-Protocol-Version, or null when absent. */
  protocolVersion: string | null;
  /** Mcp-Method, decoded: undefined when absent, null when its Base64 form doesn't decode. */
  mcpMethod: string | null | undefined;
  /** Mcp-Name as sent (still encoded), or null when absent. */
  mcpName: string | null;
}

type Id = string | number | null;

/** A 2026 message that passed every check: a request to run, or a notification to accept. */
export interface ModernMessage {
  kind: 'modern';
  notification: boolean;
  id: Id;
  method: string;
  params: Record<string, unknown> | undefined;
}

/** A refusal answered before anything runs: the JSON-RPC error, and its HTTP status. */
export interface Refusal {
  kind: 'refuse';
  status: number;
  id: Id;
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export type Classification = { kind: 'legacy' } | ModernMessage | Refusal;

const LEGACY: Classification = { kind: 'legacy' };

interface EnvelopeIssue {
  key: string;
  problem: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

const refuse = (status: number, id: Id, code: number, message: string, data?: Record<string, unknown>): Refusal => ({
  kind: 'refuse',
  status,
  id,
  code,
  message,
  ...(data ? { data } : {}),
});

/** -32020 HeaderMismatch. The message names the header; client values are not echoed. */
const headerMismatch = (id: Id, message: string): Refusal => refuse(400, id, HEADER_MISMATCH, message);

/**
 * Whether `version` names 2026-07-28 or a later revision. Only a date-shaped value can: anything
 * else in the MCP-Protocol-Version header is left to the existing path, which ignores it.
 */
export function isModernVersion(version: unknown): version is string {
  return typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= MODERN_PROTOCOL;
}

/** `params._meta`, when both are plain objects. */
function metaOf(params: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(params)) return undefined;
  const meta = params._meta;
  return isPlainObject(meta) ? meta : undefined;
}

/** Whether a message's envelope names a protocol version (whatever the value, valid or not). */
export function hasClaim(params: unknown): boolean {
  const meta = metaOf(params);
  return meta !== undefined && Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY);
}

/** Every value of `record` is a plain object. */
const allObjects = (record: Record<string, unknown>) => Object.values(record).every(isPlainObject);

/**
 * The first problem with a 2026 envelope, or null when it is valid. protocolVersion and
 * clientCapabilities are required; clientInfo, logLevel and progressToken are checked when present.
 * Other keys are left alone (the envelope is open to extensions).
 */
export function envelopeIssue(meta: Record<string, unknown>): EnvelopeIssue | null {
  for (const key of [PROTOCOL_VERSION_META_KEY, CLIENT_CAPABILITIES_META_KEY]) {
    if (!Object.hasOwn(meta, key)) return { key, problem: 'missing' };
  }
  if (typeof meta[PROTOCOL_VERSION_META_KEY] !== 'string') return { key: PROTOCOL_VERSION_META_KEY, problem: 'expected a string' };

  if (Object.hasOwn(meta, CLIENT_INFO_META_KEY)) {
    const info = meta[CLIENT_INFO_META_KEY];
    if (!isPlainObject(info)) return { key: CLIENT_INFO_META_KEY, problem: 'expected an object' };
    for (const field of ['name', 'version']) {
      if (typeof info[field] !== 'string') return { key: `${CLIENT_INFO_META_KEY}.${field}`, problem: 'expected a string' };
    }
    for (const field of ['title', 'description', 'websiteUrl']) {
      if (info[field] !== undefined && typeof info[field] !== 'string') {
        return { key: `${CLIENT_INFO_META_KEY}.${field}`, problem: 'expected a string' };
      }
    }
    if (info.icons !== undefined && !Array.isArray(info.icons)) return { key: `${CLIENT_INFO_META_KEY}.icons`, problem: 'expected an array' };
  }

  const capabilities = meta[CLIENT_CAPABILITIES_META_KEY];
  if (!isPlainObject(capabilities)) return { key: CLIENT_CAPABILITIES_META_KEY, problem: 'expected an object' };
  for (const field of ['experimental', 'extensions']) {
    const value = capabilities[field];
    if (value !== undefined && !(isPlainObject(value) && allObjects(value))) {
      return { key: `${CLIENT_CAPABILITIES_META_KEY}.${field}`, problem: 'expected an object of objects' };
    }
  }
  for (const field of ['sampling', 'elicitation', 'roots']) {
    const value = capabilities[field];
    if (value !== undefined && !isPlainObject(value)) return { key: `${CLIENT_CAPABILITIES_META_KEY}.${field}`, problem: 'expected an object' };
  }
  const roots = capabilities.roots;
  if (isPlainObject(roots) && roots.listChanged !== undefined && typeof roots.listChanged !== 'boolean') {
    return { key: `${CLIENT_CAPABILITIES_META_KEY}.roots.listChanged`, problem: 'expected a boolean' };
  }

  if (Object.hasOwn(meta, LOG_LEVEL_META_KEY)) {
    const level = meta[LOG_LEVEL_META_KEY];
    if (typeof level !== 'string' || !LOG_LEVELS.has(level)) return { key: LOG_LEVEL_META_KEY, problem: 'expected a logging level' };
  }
  const token = meta.progressToken;
  if (token !== undefined && typeof token !== 'string' && !Number.isInteger(token)) {
    return { key: 'progressToken', problem: 'expected a string or an integer' };
  }
  return null;
}

/** Whether `params` carries a valid envelope naming 2026-07-28 or later (initialize's precedence rule). */
function hasValidModernClaim(params: unknown): boolean {
  const meta = metaOf(params);
  return meta !== undefined && hasClaim(params) && isModernVersion(meta[PROTOCOL_VERSION_META_KEY]) && envelopeIssue(meta) === null;
}

/** Whether `id` is one JSON-RPC allows: a string, a number, or null (or none, for a notification). */
const isValidId = (id: unknown): id is Id | undefined => id === undefined || id === null || typeof id === 'string' || typeof id === 'number';

/** The -32602 for a malformed envelope. */
function invalidEnvelope(id: Id, issue: EnvelopeIssue): Refusal {
  return refuse(400, id, INVALID_PARAMS, `Invalid _meta envelope for protocol revision ${MODERN_PROTOCOL}: ${issue.key}: ${issue.problem}`, {
    envelope: issue,
  });
}

/**
 * Sorts one parsed request body (see the module comment). `headers.mcpMethod` is already decoded.
 * Only a well-formed JSON-RPC request or notification can be a 2026 message: anything else is left
 * to the existing path, which answers it as it always has.
 */
export function classifyMessage(body: unknown, headers: StandardHeaders): Classification {
  if (Array.isArray(body)) {
    const modern = body.some((element) => isPlainObject(element) && hasClaim(element.params));
    return modern
      ? refuse(400, null, INVALID_REQUEST, `JSON-RPC batches may not contain requests for protocol revision ${MODERN_PROTOCOL} or later`)
      : LEGACY;
  }
  if (!isPlainObject(body)) return LEGACY;
  const { jsonrpc, id, method, params } = body;
  if (jsonrpc !== '2.0' || typeof method !== 'string' || !isValidId(id)) return LEGACY;

  const notification = id === undefined || id === null;
  const replyId: Id = notification ? null : (id as string | number);
  const meta = metaOf(params);
  const claim = hasClaim(params);
  const headerVersion = headers.protocolVersion;
  const headerIsModern = isModernVersion(headerVersion);

  let revision: string;
  if (!notification && method === 'initialize' && !hasValidModernClaim(params)) {
    // The old handshake, unless the header says otherwise.
    if (headerIsModern) {
      return headerMismatch(replyId, `An initialize request (the pre-${MODERN_PROTOCOL} handshake) was sent with a ${MODERN_PROTOCOL} or later MCP-Protocol-Version header`);
    }
    return LEGACY;
  }

  if (claim && meta) {
    const claimed = meta[PROTOCOL_VERSION_META_KEY];
    if (!notification) {
      const issue = envelopeIssue(meta);
      if (issue) return invalidEnvelope(replyId, issue);
    } else if (typeof claimed !== 'string') {
      // A notification's envelope is checked only for its version, as the reference server does.
      return invalidEnvelope(replyId, { key: PROTOCOL_VERSION_META_KEY, problem: 'expected a string' });
    }
    revision = claimed as string;
    if (headerVersion !== null && headerVersion !== revision) {
      return headerMismatch(replyId, 'The MCP-Protocol-Version header does not match the protocol version in params._meta');
    }
  } else if (headerIsModern) {
    if (!notification) {
      // A 2026 request carries its envelope; the header alone never makes one.
      const missing = meta
        ? [PROTOCOL_VERSION_META_KEY, CLIENT_CAPABILITIES_META_KEY].filter((key) => !Object.hasOwn(meta, key))
        : ['_meta'];
      return refuse(
        400,
        replyId,
        INVALID_PARAMS,
        `Invalid params: the MCP-Protocol-Version header names protocol revision ${headerVersion}, but the request is missing the required per-request envelope key(s): ${missing.join(', ')}`,
        { envelope: { missing } },
      );
    }
    // Notifications carry no envelope in 2026, so for them the header decides.
    revision = headerVersion;
  } else {
    return LEGACY;
  }

  if (headers.mcpMethod !== undefined && headers.mcpMethod !== method) {
    return headerMismatch(replyId, 'The Mcp-Method header does not match the method');
  }

  if (!SUPPORTED_MODERN_PROTOCOLS.includes(revision)) {
    const requested = revision.length > MAX_ECHOED_VERSION_LENGTH ? revision.slice(0, MAX_ECHOED_VERSION_LENGTH) : revision;
    return refuse(400, replyId, UNSUPPORTED_PROTOCOL_VERSION, 'Unsupported protocol version', {
      supported: [...SUPPORTED_MODERN_PROTOCOLS],
      requested,
    });
  }

  const params2026 = isPlainObject(params) ? params : undefined;
  if (notification) return { kind: 'modern', notification: true, id: null, method, params: params2026 };

  // The standard headers every 2026 request carries (SEP-2243), in the order the spec names them.
  if (headerVersion === null) return headerMismatch(replyId, 'The MCP-Protocol-Version header is required');
  if (headers.mcpMethod === undefined) return headerMismatch(replyId, 'The Mcp-Method header is required');
  const field = Object.hasOwn(MCP_NAME_SOURCE, method) ? MCP_NAME_SOURCE[method] : undefined;
  if (field) {
    const raw = params2026?.[field];
    const bodyValue = typeof raw === 'string' ? raw : undefined;
    if (headers.mcpName === null) {
      // Required whenever the body names something; a body that doesn't is the method's to refuse.
      if (bodyValue !== undefined) return headerMismatch(replyId, `The Mcp-Name header is required for ${method}`);
    } else {
      const decoded = decodeHeaderValue(headers.mcpName);
      if (decoded === null) return headerMismatch(replyId, 'The Mcp-Name header carries an invalid Base64 value');
      if (bodyValue !== undefined && decoded !== bodyValue) {
        return headerMismatch(replyId, `The Mcp-Name header does not match params.${field}`);
      }
    }
  }
  return { kind: 'modern', notification: false, id: replyId, method, params: params2026 };
}

/**
 * A result as 2026 requires it: `resultType: "complete"`, the cache hints on the cacheable
 * methods, and the server's identity in `_meta` (kept if the result already has one).
 */
export function stampResult(method: string, result: unknown, serverInfo: { name: string; version: string }): unknown {
  if (!isPlainObject(result)) return result;
  const stamped: Record<string, unknown> = { ...result, resultType: 'complete' };
  if (CACHEABLE_METHODS.has(method)) {
    stamped.ttlMs = CACHE_TTL_MS;
    stamped.cacheScope = CACHE_SCOPE;
  }
  const meta = result._meta;
  if (meta === undefined) stamped._meta = { [SERVER_INFO_META_KEY]: serverInfo };
  else if (isPlainObject(meta) && meta[SERVER_INFO_META_KEY] === undefined) stamped._meta = { ...meta, [SERVER_INFO_META_KEY]: serverInfo };
  return stamped;
}
