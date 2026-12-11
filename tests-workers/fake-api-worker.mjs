/**
 * The API Worker as the MCP Worker sees it, for the workerd flow suite: an auxiliary worker
 * (plain JS, since miniflare loads it as is) whose module state persists across requests. Tests
 * drive it through /__test/* on either binding.
 *
 * - `McpGateway` is what API_GATEWAY binds to, as in production. `fetch` carries tool traffic;
 *   the RPC method `internal` is the only way to reach /api/internal/mcp/*, which answers 404 to
 *   anything else (CONTRACT.md R2.1).
 * - The default export is the `API` binding: an ordinary `whr_api_` key's /api/auth/me and
 *   sources list (the API-key path, R2.5).
 *
 * It follows CONTRACT.md's internal routes: consents, redeem (single use, state and code
 * checked), confirm and status (the connection's key as Bearer), plus one ordinary API route
 * (GET /api/organizations/:orgId/sources) that only an active connection's key may call. Every
 * call is recorded with the way it arrived (`kind`: tool, internal or api).
 *
 * MCP Events: GET /api/organizations/:orgId/mcp-events, POST .../subscriptions (created, then a
 * refresh) and POST .../unsubscribe (404 SUBSCRIPTION_NOT_FOUND when there is none), for an active
 * connection's key over the gateway's fetch only, as the API's agent gate allows. A receiving URL
 * ending in /answers-<status> fails the endpoint check with that status: 422 CALLBACK_ENDPOINT
 * with reason http_4xx or http_5xx and no status, as the API sends it.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';

let failConfirm = false;
let counter = 0;

/** Live MCP Events subscriptions, by connection id, event name and URL. */
const subscriptions = new Map();

const consents = new Map();
const connections = new Map();
const calls = [];

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function connectionForKey(req) {
  const key = req.headers.get('Authorization')?.replace(/^Bearer /, '');
  return [...connections.values()].find((c) => c.apiKey === key);
}

async function handle(req, kind) {
  const url = new URL(req.url);
  const path = url.pathname;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};

  // Test controls.
  if (path === '/__test/consent') {
    const consent = consents.get(String(url.searchParams.get('id')));
    return consent ? json(consent) : json({ error: 'Not found' }, 404);
  }
  if (path === '/__test/approve') {
    const consent = consents.get(String(body.consentId));
    if (!consent) return json({ error: 'Not found' }, 404);
    consent.approval = { code: `code-${consent.id}-${++counter}`, scopes: body.scopes };
    return json({ code: consent.approval.code });
  }
  if (path === '/__test/connection') {
    const connection = connections.get(String(url.searchParams.get('id')));
    if (!connection) return json({ error: 'Not found' }, 404);
    if (typeof body.active === 'boolean') connection.active = body.active;
    return json(connection);
  }
  if (path === '/__test/fail-confirm') {
    failConfirm = body.fail === true;
    return json({ ok: true });
  }
  if (path === '/__test/calls') return json(calls);
  if (path === '/__test/last-connection') return json([...connections.values()].at(-1) ?? null);

  calls.push({ kind, method: req.method, path: path + url.search, authorization: req.headers.get('Authorization'), ip: req.headers.get('cf-connecting-ip') });

  // CONTRACT.md R2.1: internal routes answer only through McpGateway.internal().
  if (path.startsWith('/api/internal/') && kind !== 'internal') return json({ error: 'Not found' }, 404);

  // An ordinary API key (the API-key path, over the API binding).
  const plainKey = req.headers.get('Authorization')?.match(/^Bearer (whr_api_\w+)$/)?.[1];
  if (plainKey && req.method === 'GET' && path === '/api/auth/me') {
    return json({ user: { id: 'u' }, organizations: [{ id: 'org-9', name: 'Nine', slug: 'nine' }] });
  }
  if (plainKey && req.method === 'GET' && path === '/api/organizations/org-9/sources') {
    return json({ sources: [], pagination: { page: 1, pageSize: 20, total: 0 } });
  }

  if (req.method === 'POST' && path === '/api/internal/mcp/consents') {
    // The API's own client id checks: one it refuses, and one that fails validation otherwise.
    const clientHost = new URL(String(body.clientId)).hostname;
    if (clientHost === 'api-refused.test') return json({ error: 'invalid_client', code: 'invalid_client' }, 400);
    if (clientHost === 'api-invalid.test') return json({ error: 'Validation failed', code: 'VALIDATION_ERROR' }, 400);
    const id = `consent-${++counter}`;
    consents.set(id, {
      id,
      clientId: String(body.clientId),
      ...(body.clientName ? { clientName: String(body.clientName) } : {}),
      redirectUri: String(body.redirectUri),
      ...(body.requestedScope ? { requestedScope: String(body.requestedScope) } : {}),
      state: String(body.state),
    });
    return json({ consentId: id, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201);
  }

  if (req.method === 'POST' && path === '/api/internal/mcp/redeem') {
    const consent = consents.get(String(body.consentId));
    if (!consent || consent.state !== body.state || !consent.approval || consent.approval.code !== body.code) {
      return json({ error: 'invalid_grant' }, 400);
    }
    consents.delete(consent.id);
    const id = `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;
    const connection = { id, apiKey: `whr_mcp_${id}_secret`, scopes: consent.approval.scopes, orgId: 'org-1', active: true };
    connections.set(id, connection);
    return json({ connectionId: id, orgId: 'org-1', orgSlug: 'acme', userId: 'user-1', scopes: connection.scopes, apiKey: connection.apiKey });
  }

  const confirm = /^\/api\/internal\/mcp\/connections\/([^/]+)\/confirm$/.exec(path);
  if (req.method === 'POST' && confirm) {
    const connection = connectionForKey(req);
    if (!connection || connection.id !== confirm[1]) return json({ error: 'Unauthorized' }, 401);
    if (failConfirm) return json({ error: 'Internal error' }, 500);
    connection.grantId = String(body.grantId);
    return new Response(null, { status: 204 });
  }

  const status = /^\/api\/internal\/mcp\/connections\/([^/]+)\/status$/.exec(path);
  if (req.method === 'GET' && status) {
    const connection = connectionForKey(req);
    if (!connection || connection.id !== status[1]) return json({ error: 'Unauthorized' }, 401);
    return connection.active ? json({ active: true, scopes: connection.scopes }) : json({ active: false, reason: 'revoked' });
  }

  const sources = /^\/api\/organizations\/([^/]+)\/sources$/.exec(path);
  if (req.method === 'GET' && sources) {
    const connection = connectionForKey(req);
    if (!connection || !connection.active || connection.orgId !== sources[1]) return json({ error: 'Invalid API key' }, 401);
    return json({ sources: [{ id: 'src_1', name: 'GitHub', slug: 'github' }], pagination: { page: 1, pageSize: 20, total: 1 } });
  }

  const events = /^\/api\/organizations\/([^/]+)\/mcp-events(\/subscriptions|\/unsubscribe)?$/.exec(path);
  if (events) {
    const connection = connectionForKey(req);
    if (!connection || !connection.active || connection.orgId !== events[1]) return json({ error: 'Invalid API key' }, 401);
    if (kind !== 'tool') return json({ error: 'Only an AI app connected with OAuth', code: 'MCP_CONNECTION_REQUIRED' }, 403);
    if (req.method === 'GET' && !events[2]) {
      return json({
        events: [{ name: 'source.github', title: 'GitHub', delivery: ['webhook'], inputSchema: { type: 'object' }, payloadSchema: { type: 'object' } }],
        nextCursor: null,
      });
    }
    if (body.name !== 'source.github') return json({ error: `No event named ${body.name}`, code: 'EVENT_NOT_FOUND' }, 404);
    const key = `${connection.id}|${body.name}|${body.url}`;
    if (req.method === 'POST' && events[2] === '/subscriptions') {
      const failing = /\/answers-([45])\d\d$/.exec(String(body.url));
      if (failing) {
        return json({ error: 'The endpoint did not answer the challenge', code: 'CALLBACK_ENDPOINT', reason: `http_${failing[1]}xx` }, 422);
      }
      const created = !subscriptions.has(key);
      subscriptions.set(key, { profile: body.profile, ttlMs: body.ttlMs });
      return json({
        id: 'sub_00000000000000000000000000000001',
        name: body.name,
        status: 'active',
        expiresAt: '2026-12-11T00:00:00.000Z',
        refreshBefore: '2026-12-10T21:36:00.000Z',
        created,
        reactivated: false,
        deliveryStatus: { lastDeliveryAt: null, lastError: null, failedSince: null },
        current: subscriptions.size,
        max: 3,
      });
    }
    if (req.method === 'POST' && events[2] === '/unsubscribe') {
      if (!subscriptions.delete(key)) return json({ error: 'No such subscription', code: 'SUBSCRIPTION_NOT_FOUND' }, 404);
      return json({ id: 'sub_00000000000000000000000000000001', ended: true });
    }
  }

  return json({ error: 'Not found' }, 404);
}

export class McpGateway extends WorkerEntrypoint {
  fetch(request) {
    return handle(request, 'tool');
  }

  internal(request) {
    return handle(request, 'internal');
  }
}

export default {
  fetch(request) {
    return handle(request, 'api');
  },
};
