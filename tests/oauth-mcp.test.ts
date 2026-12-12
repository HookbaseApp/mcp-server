import { describe, it, expect, vi } from 'vitest';
import { handleOAuthMcp } from '../src/oauth/mcp.js';
import { MAX_OAUTH_BATCH } from '../src/http/handler.js';
import worker from '../src/worker.js';
import { allTools } from '../src/tools/index.js';
import { OAUTH_UNAVAILABLE_TOOLS, TOOL_SCOPE_LEVELS } from '../src/oauth/scopes.js';
import type { Env, OAuthProps } from '../src/oauth/env.js';
import { ISSUER, json, limiter, mcpPost, oauthEnv, rpc, scriptedBinding } from './helpers/oauth-env.js';

const PRM_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;
const UPSTREAM_KEY = 'whr_connection_key_never_logged';

const props: OAuthProps = {
  connectionId: 'conn-1',
  orgId: 'org-1',
  orgSlug: 'acme',
  scopes: ['read'],
  upstreamKey: UPSTREAM_KEY,
};

function ctxFor(scopes: string[], p: unknown = { ...props, scopes }) {
  return {
    props: p,
    auth: { token: 'conn-1:grant-1:secret', audience: `${ISSUER}/mcp`, scope: scopes, userId: 'conn-1', clientId: 'https://client.test/cimd' },
  };
}

/** The API behind the gateway: sources list, plus whatever `status` the connection reports. */
function api(options: { sources?: Response; status?: Response } = {}) {
  return scriptedBinding((_req, url) => {
    if (url.pathname.endsWith('/status')) return options.status ?? json({ active: true, scopes: ['read'] });
    if (url.pathname.includes('/sources')) return options.sources ?? json({ sources: [], pagination: { page: 1, pageSize: 20, total: 0 } });
    return json({ error: 'unexpected' }, 500);
  });
}

function envWith(binding: ReturnType<typeof api>, extra: Partial<Env> & Record<string, unknown> = {}) {
  const revokeGrant = vi.fn(async () => {});
  const env = oauthEnv({ API_GATEWAY: binding, OAUTH_PROVIDER: { revokeGrant } as never, ...extra });
  return { env, revokeGrant };
}

const call = (name: string, args: Record<string, unknown> = {}) => mcpPost(`${ISSUER}/mcp`, rpc('tools/call', { name, arguments: args }));

describe('OAuth /mcp sessions', () => {
  it('lists only the tools the grant covers (three lists)', async () => {
    const counts: Record<string, number> = {};
    for (const scopes of [['read'], ['read', 'write'], ['read', 'write', 'delete']]) {
      const { env } = envWith(api());
      const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, rpc('tools/list')), env, ctxFor(scopes));
      const tools: Array<{ name: string }> = (await res.json()).result.tools;
      counts[scopes.join(' ')] = tools.length;
      const allowed = scopes.length === 1 ? ['read'] : scopes.length === 2 ? ['read', 'write'] : ['read', 'write', 'delete'];
      for (const t of tools) expect(allowed).toContain(TOOL_SCOPE_LEVELS[t.name]);
      for (const t of tools) expect(OAUTH_UNAVAILABLE_TOOLS).not.toContain(t.name);
    }
    const level = (l: string) =>
      Object.entries(TOOL_SCOPE_LEVELS).filter(([name, v]) => v === l && !OAUTH_UNAVAILABLE_TOOLS.includes(name)).length;
    expect(counts['read']).toBe(level('read'));
    expect(counts['read write']).toBe(level('read') + level('write'));
    expect(counts['read write delete']).toBe(allTools.length - OAUTH_UNAVAILABLE_TOOLS.length);
  });

  it('lists nothing for a grant without read', async () => {
    const { env } = envWith(api());
    const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, rpc('tools/list')), env, ctxFor(['write']));
    expect((await res.json()).result.tools).toEqual([]);
  });

  it('runs a tool for the grant\'s org through the gateway with the connection key (no /api/auth/me)', async () => {
    const binding = api();
    const { env } = envWith(binding);
    const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.isError).toBe(false);
    expect(binding.calls).toHaveLength(1);
    expect(binding.calls[0].url).toBe('https://api.hookbase.app/api/organizations/org-1/sources');
    expect(binding.calls[0].authorization).toBe(`Bearer ${UPSTREAM_KEY}`);
    expect(binding.calls.some((c) => c.url.includes('/auth/me'))).toBe(false);
  });

  it('hides and refuses the tools no OAuth connection may use, whatever its scopes', async () => {
    for (const scopes of [['read'], ['read', 'write', 'delete']]) {
      const binding = api();
      const { env } = envWith(binding);
      for (const name of OAUTH_UNAVAILABLE_TOOLS) {
        const res = await handleOAuthMcp(call(name, { name: 'k', key_id: 'key_1', id: 'key_1' }), env, ctxFor(scopes));
        // Not a scope challenge: no grant would help.
        expect(res.status, name).toBe(200);
        expect(res.headers.get('WWW-Authenticate')).toBeNull();
        const body = await res.json();
        expect(body.error.code).toBe(-32602);
        expect(body.error.message).toContain(`${name} is not available over an OAuth connection`);
        expect(body.error.message).toContain('dashboard');
      }
      expect(binding.calls).toHaveLength(0);
    }
  });

  it('refuses a path-injecting id before any request is made (the review\'s probe)', async () => {
    const binding = api();
    const { env } = envWith(binding);
    for (const schemaId of ['.\t./.\t./.\t./%69nternal/mcp/consents?x=', '../../../internal/mcp/consents?x=', 'a/b', '%2e%2e']) {
      const res = await handleOAuthMcp(
        call('hookbase_validate_against_schema', { schema_id: schemaId, payload: {} }),
        env,
        ctxFor(['read']),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.result.isError, schemaId).toBe(true);
    }
    expect(binding.calls).toHaveLength(0);
  });

  it('lets a tool reach only its own routes: an ordinary id goes through', async () => {
    const binding = scriptedBinding(() => json({ valid: true, errors: [] }));
    const { env } = envWith(binding);
    const res = await handleOAuthMcp(call('hookbase_validate_against_schema', { schema_id: 'sch_1', payload: {} }), env, ctxFor(['read']));
    expect((await res.json()).result.isError).toBe(false);
    expect(binding.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.hookbase.app/api/organizations/org-1/schemas/sch_1/validate',
    ]);
  });

  it('refuses a write tool on a read grant with 403 insufficient_scope (http403, the default)', async () => {
    const binding = api();
    const { env } = envWith(binding);
    const res = await handleOAuthMcp(call('hookbase_create_source', { name: 'x', provider: 'github' }), env, ctxFor(['read']));
    expect(res.status).toBe(403);
    const challenge = res.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="read write"');
    expect(challenge).toContain(`resource_metadata="${PRM_URL}"`);
    expect((await res.json()).error).toBe('insufficient_scope');
    expect(binding.calls).toHaveLength(0);
  });

  describe('secret rotation (delete for OAuth connections)', () => {
    const rotations: [string, Record<string, unknown>][] = [
      ['hookbase_rotate_source_secret', { source_id: 'src_1' }],
      ['hookbase_rotate_source_verify_token', { source_id: 'src_1' }],
      ['hookbase_rotate_destination_secret', { destination_id: 'dst_1' }],
      ['hookbase_rotate_endpoint_secret', { endpoint_id: 'ep_1' }],
      ['hookbase_rotate_operational_webhook_secret', { application_id: 'app_1', webhook_id: 'ow_1' }],
      ['hookbase_adopt_source_pending_verification', { source_id: 'src_1' }],
    ];
    const listed = async (scopes: string[]) => {
      const { env } = envWith(api());
      const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, rpc('tools/list')), env, ctxFor(scopes));
      return ((await res.json()).result.tools as { name: string }[]).map((t) => t.name);
    };

    it('hides the rotate tools from a write grant and lists them for a delete grant', async () => {
      const write = await listed(['read', 'write']);
      const all = await listed(['read', 'write', 'delete']);
      for (const [name] of rotations) {
        expect(write, name).not.toContain(name);
        expect(all, name).toContain(name);
      }
      // Revealing a secret stays a write action.
      expect(write).toContain('hookbase_reveal_source_secret');
    });

    it('refuses a rotation on a write grant with 403 insufficient_scope naming delete', async () => {
      for (const [name, args] of rotations) {
        const binding = api();
        const { env } = envWith(binding);
        const res = await handleOAuthMcp(call(name, args), env, ctxFor(['read', 'write']));
        expect(res.status, name).toBe(403);
        const challenge = res.headers.get('WWW-Authenticate') ?? '';
        expect(challenge).toContain('error="insufficient_scope"');
        expect(challenge).toContain('scope="read write delete"');
        const body = await res.json();
        expect(body.error).toBe('insufficient_scope');
        expect(body.error_description).toContain('delete');
        expect(binding.calls).toHaveLength(0);
      }
    });

    it('runs a rotation on a delete grant', async () => {
      const binding = scriptedBinding(() => json({ secret: 'whsec_new' }));
      const { env } = envWith(binding);
      const res = await handleOAuthMcp(call('hookbase_rotate_source_secret', { source_id: 'src_1' }), env, ctxFor(['read', 'write', 'delete']));
      expect(res.status).toBe(200);
      expect((await res.json()).result.isError).toBeFalsy();
      expect(binding.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'POST https://api.hookbase.app/api/organizations/org-1/sources/src_1/rotate-secret',
      ]);
    });
  });

  it('names every scope a delete tool needs', async () => {
    const { env } = envWith(api());
    const res = await handleOAuthMcp(call('hookbase_delete_source', { source_id: 'src_1' }), env, ctxFor(['read', 'write']));
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('scope="read write delete"');
  });

  it('refuses as a tool error with _meta["mcp/www_authenticate"] when SCOPE_CHALLENGE_STYLE is tool_meta', async () => {
    const binding = api();
    const { env } = envWith(binding, { SCOPE_CHALLENGE_STYLE: 'tool_meta' });
    const res = await handleOAuthMcp(call('hookbase_create_source', { name: 'x', provider: 'github' }), env, ctxFor(['read']));
    expect(res.status).toBe(200);
    const { result } = await res.json();
    expect(result.isError).toBe(true);
    const challenges: string[] = result._meta['mcp/www_authenticate'];
    expect(challenges).toHaveLength(1);
    expect(challenges[0]).toContain('error="insufficient_scope"');
    expect(challenges[0]).toContain('scope="read write"');
    expect(challenges[0]).toContain(`resource_metadata="${PRM_URL}"`);
    expect(binding.calls).toHaveLength(0);
  });

  it('answers HTTP 401 invalid_token and revokes the grant when the connection is gone', async () => {
    const binding = api({ sources: json({ error: 'Invalid API key' }, 401), status: json({ active: false, reason: 'revoked' }) });
    const { env, revokeGrant } = envWith(binding);
    const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
    expect(res.status).toBe(401);
    const challenge = res.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(`resource_metadata="${PRM_URL}"`);
    expect(revokeGrant).toHaveBeenCalledWith('grant-1', 'conn-1');
    // The status check went to the gateway with the connection key.
    const statusCall = binding.calls.find((c) => c.url.endsWith('/status'));
    expect(statusCall?.url).toBe('https://api.hookbase.app/api/internal/mcp/connections/conn-1/status');
    expect(statusCall?.authorization).toBe(`Bearer ${UPSTREAM_KEY}`);
  });

  it('treats a status 401 as gone too', async () => {
    const binding = api({ sources: json({ error: 'Unauthorized' }, 401), status: json({ error: 'Unauthorized' }, 401) });
    const { env, revokeGrant } = envWith(binding);
    const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
    expect(res.status).toBe(401);
    expect(revokeGrant).toHaveBeenCalledTimes(1);
  });

  it('keeps the grant when a 401 was not about the connection, or the API is down', async () => {
    for (const status of [json({ active: true, scopes: ['read'] }), json({ error: 'boom' }, 500)]) {
      const binding = api({ sources: json({ error: 'Signature mismatch' }, 401), status });
      const { env, revokeGrant } = envWith(binding);
      const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
      expect(res.status).toBe(200);
      expect((await res.json()).result.isError).toBe(true);
      expect(revokeGrant).not.toHaveBeenCalled();
    }
  });

  it('rate-limits per connection and per org with 429 and Retry-After', async () => {
    const connection = limiter(false);
    const org = limiter(true);
    const binding = api();
    const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: connection, MCP_ORG_LIMITER: org });
    const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(connection.keys).toEqual(['connection:conn-1']);
    expect(org.keys).toEqual(['org:org-1']);
    expect(binding.calls).toHaveLength(0);

    const orgLimited = envWith(api(), { MCP_CONNECTION_LIMITER: limiter(true), MCP_ORG_LIMITER: limiter(false) });
    expect((await handleOAuthMcp(call('hookbase_list_sources'), orgLimited.env, ctxFor(['read']))).status).toBe(429);
  });

  describe('JSON-RPC batches', () => {
    const listSources = (id: number) => rpc('tools/call', { name: 'hookbase_list_sources', arguments: {} }, id);
    const batch = (n: number) => mcpPost(`${ISSUER}/mcp`, Array.from({ length: n }, (_, i) => listSources(i + 1)));

    it(`refuses a batch over ${MAX_OAUTH_BATCH} messages whole: 400, nothing charged or sent`, async () => {
      const connection = limiter(true);
      const org = limiter(true);
      const binding = api();
      const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: connection, MCP_ORG_LIMITER: org });
      for (const n of [MAX_OAUTH_BATCH + 1, 500]) {
        const res = await handleOAuthMcp(batch(n), env, ctxFor(['read']));
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(Array.isArray(body)).toBe(false);
        expect(body.error.code).toBe(-32600);
      }
      expect(binding.calls).toHaveLength(0);
      expect(connection.keys).toHaveLength(0);
      expect(org.keys).toHaveLength(0);
    });

    it('charges both limiters once per message', async () => {
      const connection = limiter(true);
      const org = limiter(true);
      const binding = api();
      const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: connection, MCP_ORG_LIMITER: org });
      const res = await handleOAuthMcp(batch(MAX_OAUTH_BATCH), env, ctxFor(['read']));
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveLength(MAX_OAUTH_BATCH);
      expect(connection.keys).toEqual(Array(MAX_OAUTH_BATCH).fill('connection:conn-1'));
      expect(org.keys).toEqual(Array(MAX_OAUTH_BATCH).fill('org:org-1'));
      expect(binding.calls).toHaveLength(MAX_OAUTH_BATCH);

      // A single message, and a batch of notifications, are charged too.
      await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read']));
      expect(connection.keys).toHaveLength(MAX_OAUTH_BATCH + 1);
      const notifications = [{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', method: 'notifications/initialized' }];
      expect((await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, notifications), env, ctxFor(['read']))).status).toBe(202);
      expect(org.keys).toHaveLength(MAX_OAUTH_BATCH + 3);
    });

    it('dispatches nothing when any charge is refused', async () => {
      // Allows nine charges, then refuses: the tenth message's charge fails.
      let charges = 0;
      const nineThenNo = { keys: [] as string[], async limit({ key }: { key: string }) { this.keys.push(key); return { success: ++charges <= 9 }; } };
      const binding = api();
      const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: nineThenNo, MCP_ORG_LIMITER: limiter(true) });
      const res = await handleOAuthMcp(batch(MAX_OAUTH_BATCH), env, ctxFor(['read']));
      expect(res.status).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('60');
      expect(binding.calls).toHaveLength(0);
    });

    it('leaves API-key sessions as they were: no cap, no limiter', async () => {
      const connection = limiter(false);
      const env = oauthEnv({ OAUTH_ENABLED: 'false', MCP_CONNECTION_LIMITER: connection, MCP_ORG_LIMITER: connection });
      const pings = Array.from({ length: 50 }, (_, i) => rpc('ping', undefined, i + 1));
      const res = await worker.fetch(mcpPost(`${ISSUER}/mcp`, pings, { Authorization: 'Bearer whr_batch_test_key' }), env, {});
      expect(res.status).toBe(200);
      expect(await res.json()).toHaveLength(50);
      expect(connection.keys).toHaveLength(0);
    });

    describe('scope refusals', () => {
      /** Lets a message the handler didn't wait for reach the binding before its calls are counted. */
      const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
      /** A tools/call; `id` undefined makes it a notification. */
      const tool = (id: number | null | undefined, name: string, args: Record<string, unknown> = {}) => ({
        jsonrpc: '2.0',
        ...(id === undefined ? {} : { id }),
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const createSource = (id?: number | null) => tool(id, 'hookbase_create_source', { name: 'x', slug: 'x', provider: 'github' });
      const deleteSource = (id?: number | null) => tool(id, 'hookbase_delete_source', { source_id: 'src_1' });
      /** An API that answers every route, so whatever a message runs succeeds. */
      const anyApi = () =>
        scriptedBinding((_req, url) => {
          if (url.pathname.endsWith('/status')) return json({ active: true, scopes: ['read'] });
          if (url.pathname.endsWith('/webhook-endpoints')) return json({ data: [] });
          if (url.pathname.includes('/webhook-endpoints/')) return json({ data: { id: 'ep_1' } });
          return json({ sources: [], tunnels: [], events: [], source: { id: 'src_1', slug: 's', name: 'S' } });
        });

      it('refuses the whole batch with the 403 before anything is charged or sent, whichever message is out of scope', async () => {
        for (const messages of [[createSource(1), deleteSource(2)], [deleteSource(1), createSource(2)]]) {
          const connection = limiter(true);
          const org = limiter(true);
          const binding = anyApi();
          const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: connection, MCP_ORG_LIMITER: org });
          const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, messages), env, ctxFor(['read', 'write']));
          expect(res.status).toBe(403);
          const challenge = res.headers.get('WWW-Authenticate') ?? '';
          expect(challenge).toContain('error="insufficient_scope"');
          expect(challenge).toContain('scope="read write delete"');
          expect((await res.json()).error).toBe('insufficient_scope');
          // The allowed create never ran: not even in the background, after the 403 was sent.
          await settle();
          expect(binding.calls).toHaveLength(0);
          expect(connection.keys).toHaveLength(0);
          expect(org.keys).toHaveLength(0);
        }
      });

      it('answers the refusal of the first message out of scope, as dispatch did', async () => {
        for (const [messages, scope] of [
          [[createSource(1), deleteSource(2)], 'read write'],
          [[deleteSource(1), createSource(2)], 'read write delete'],
        ] as const) {
          const { env } = envWith(anyApi());
          const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, messages), env, ctxFor(['read']));
          expect(res.status).toBe(403);
          expect(res.headers.get('WWW-Authenticate')).toContain(`scope="${scope}"`);
        }
      });

      it('refuses a tools/call notification out of scope too, as dispatch does', async () => {
        const binding = anyApi();
        const { env } = envWith(binding);
        const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, [listSources(1), createSource()]), env, ctxFor(['read']));
        expect(res.status).toBe(403);
        await settle();
        expect(binding.calls).toHaveLength(0);
      });

      it('refuses events/* with the 403 under tool_meta too, before anything is charged', async () => {
        for (const method of ['events/list', 'events/subscribe', 'events/unsubscribe']) {
          const connection = limiter(true);
          const binding = anyApi();
          const { env } = envWith(binding, { MCP_EVENTS_ENABLED: 'true', SCOPE_CHALLENGE_STYLE: 'tool_meta', MCP_CONNECTION_LIMITER: connection });
          const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, [rpc('ping', undefined, 1), rpc(method, { name: 'source.stripe' }, 2)]), env, ctxFor(['write']));
          expect(res.status, method).toBe(403);
          expect(res.headers.get('WWW-Authenticate')).toContain('scope="read"');
          expect(connection.keys).toHaveLength(0);
          expect(binding.calls).toHaveLength(0);
        }
      });

      it('keeps tool_meta refusals per message: the rest of the batch runs', async () => {
        const connection = limiter(true);
        const binding = anyApi();
        const { env } = envWith(binding, { SCOPE_CHALLENGE_STYLE: 'tool_meta', MCP_CONNECTION_LIMITER: connection });
        const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, [createSource(1), listSources(2)]), env, ctxFor(['read']));
        expect(res.status).toBe(200);
        expect(res.headers.get('WWW-Authenticate')).toBeNull();
        const [refused, listed] = await res.json();
        expect(refused.id).toBe(1);
        expect(refused.result.isError).toBe(true);
        expect(refused.result._meta['mcp/www_authenticate'][0]).toContain('scope="read write"');
        expect(listed.id).toBe(2);
        expect(listed.result.isError).toBe(false);
        expect(binding.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(['GET /api/organizations/org-1/sources']);
        expect(connection.keys).toHaveLength(2);
      });

      it('leaves a single request as it was: charged first, then refused (or 429 when the limiter refuses)', async () => {
        const connection = limiter(true);
        const binding = anyApi();
        const { env } = envWith(binding, { MCP_CONNECTION_LIMITER: connection });
        const res = await handleOAuthMcp(call('hookbase_delete_source', { source_id: 'src_1' }), env, ctxFor(['read', 'write']));
        expect(res.status).toBe(403);
        expect(connection.keys).toEqual(['connection:conn-1']);
        expect(binding.calls).toHaveLength(0);

        const limited = envWith(anyApi(), { MCP_CONNECTION_LIMITER: limiter(false) });
        const refused = await handleOAuthMcp(call('hookbase_delete_source', { source_id: 'src_1' }), limited.env, ctxFor(['read', 'write']));
        expect(refused.status).toBe(429);
      });

      describe('refuses a batch exactly when dispatch would refuse one of its messages', () => {
        // [what, message, whether it is answered with the 403 on a grant that covers nothing, with
        // the http403 style and MCP Events on]
        const cases: Array<[string, unknown, boolean]> = [
          ['a write tool', createSource(1), true],
          ['a write tool as a notification', createSource(), true],
          ['a write tool with a null id', createSource(null), true],
          ['a delete tool', deleteSource(1), true],
          ['a read tool', listSources(1), true],
          ['resources/list', rpc('resources/list', undefined, 1), true],
          ['resources/list as a notification', { jsonrpc: '2.0', method: 'resources/list' }, true],
          ['resources/read of a resource', rpc('resources/read', { uri: 'hookbase://endpoints/ep_1' }, 1), true],
          ['events/list', rpc('events/list', undefined, 1), true],
          ['events/subscribe', rpc('events/subscribe', { name: 'source.stripe' }, 1), true],
          ['events/unsubscribe', rpc('events/unsubscribe', { name: 'source.stripe' }, 1), true],
          ['an unknown tool', tool(1, 'hookbase_no_such_tool'), false],
          ['a tools/call without a name', rpc('tools/call', { arguments: {} }, 1), false],
          ['a tools/call whose name is not a string', rpc('tools/call', { name: 5 }, 1), false],
          ['a tools/call whose params are a string', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: 'hookbase_delete_source' }, false],
          ['a tools/call whose params are a list', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: ['hookbase_delete_source'] }, false],
          ...OAUTH_UNAVAILABLE_TOOLS.map((name): [string, unknown, boolean] => [`${name}, never offered over OAuth`, tool(1, name, { name: 'k', key_id: 'key_1' }), false]),
          ['resources/read of an unknown resource', rpc('resources/read', { uri: 'hookbase://nope/1' }, 1), false],
          ['resources/read without a uri', rpc('resources/read', {}, 1), false],
          ['resources/read whose uri is not a string', rpc('resources/read', { uri: ['hookbase://endpoints/ep_1'] }, 1), false],
          ['resources/templates/list', rpc('resources/templates/list', undefined, 1), false],
          ['events/list as a notification', { jsonrpc: '2.0', method: 'events/list' }, false],
          ['events/subscribe with a null id', rpc('events/subscribe', { name: 'source.stripe' }, null), false],
          ['tools/list', rpc('tools/list', undefined, 1), false],
          ['initialize', rpc('initialize', { protocolVersion: '2025-06-18' }, 1), false],
          ['prompts/list', rpc('prompts/list', undefined, 1), false],
          ['an unknown method', rpc('tools/destroy', { name: 'hookbase_delete_source' }, 1), false],
          ['another JSON-RPC version', { jsonrpc: '1.0', id: 1, method: 'tools/call', params: { name: 'hookbase_delete_source' } }, false],
          ['an object id', { jsonrpc: '2.0', id: {}, method: 'resources/list' }, false],
          ['a method that is not a string', { jsonrpc: '2.0', id: 1, method: ['resources/list'] }, false],
          ['not an object', 'resources/list', false],
          ['null', null, false],
        ];

        const single = async (message: unknown, env: Env, scopes: string[]) =>
          (await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, message), env, ctxFor(scopes))).status;
        const batched = async (message: unknown, env: Env, scopes: string[]) =>
          (await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, [message, rpc('ping', undefined, 99)]), env, ctxFor(scopes))).status;

        it('pins which messages dispatch refuses with the 403', async () => {
          for (const [what, message, refused] of cases) {
            const { env } = envWith(anyApi(), { MCP_EVENTS_ENABLED: 'true' });
            expect(await single(message, env, ['write']) === 403, what).toBe(refused);
          }
        });

        it('for every grant, challenge style and MCP Events setting', async () => {
          const grants = [['write'], ['read'], ['read', 'write'], ['read', 'write', 'delete']];
          const refusedBatches: Array<[string, ReturnType<typeof anyApi>]> = [];
          for (const scopes of grants) {
            for (const style of ['http403', 'tool_meta']) {
              for (const events of ['true', 'false']) {
                for (const [what, message] of cases) {
                  const extra = { MCP_EVENTS_ENABLED: events, SCOPE_CHALLENGE_STYLE: style };
                  const alone = await single(message, envWith(anyApi(), extra).env, scopes);
                  const binding = anyApi();
                  const inBatch = await batched(message, envWith(binding, extra).env, scopes);
                  const label = `${what} | ${scopes.join(' ')} | ${style} | events ${events}`;
                  expect(inBatch === 403, label).toBe(alone === 403);
                  if (inBatch === 403) refusedBatches.push([label, binding]);
                  else expect(inBatch, label).toBe(200);
                }
              }
            }
          }
          expect(refusedBatches.length).toBeGreaterThan(0);
          await settle();
          for (const [label, binding] of refusedBatches) expect(binding.calls, label).toHaveLength(0);
        }, 30_000);
      });
    });
  });

  it('refuses props that are not a Hookbase connection', async () => {
    const { env } = envWith(api());
    for (const bad of [null, {}, { ...props, upstreamKey: 'sk_not_whr' }, { ...props, scopes: 'read' }]) {
      const res = await handleOAuthMcp(call('hookbase_list_sources'), env, ctxFor(['read'], bad));
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    }
  });

  it('says the org is the connection\'s in initialize', async () => {
    const { env } = envWith(api());
    const res = await handleOAuthMcp(mcpPost(`${ISSUER}/mcp`, rpc('initialize')), env, ctxFor(['read']));
    expect((await res.json()).result.instructions).toMatch(/approved for/);
  });

  it('never puts the connection key in a response', async () => {
    const binding = api({ sources: json({ error: 'Invalid API key' }, 401), status: json({ active: false }) });
    const { env } = envWith(binding);
    for (const req of [call('hookbase_list_sources'), call('hookbase_create_source', { name: 'x', provider: 'github' })]) {
      const res = await handleOAuthMcp(req, env, ctxFor(['read']));
      const text = `${[...res.headers].join(' ')} ${await res.text()}`;
      expect(text).not.toContain(UPSTREAM_KEY);
    }
  });
});
