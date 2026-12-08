/**
 * Test doubles for the OAuth paths under Node: an in-memory KV namespace, a scripted API_GATEWAY
 * binding that records what it was sent, and a rate limiter.
 */
import type { Env } from '../../src/oauth/env.js';

export class MemoryKv {
  readonly store = new Map<string, string>();
  reads = 0;

  async get(key: string, options?: unknown): Promise<unknown> {
    this.reads++;
    const value = this.store.get(key);
    if (value === undefined) return null;
    const type = typeof options === 'string' ? options : (options as { type?: string } | undefined)?.type;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
  async list(options: { prefix?: string } = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(options.prefix ?? '')).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: '' };
  }
}

/** A KV namespace that fails the test if anything touches it. */
export const untouchableKv = new Proxy(
  {},
  {
    get(_target, prop) {
      throw new Error(`OAUTH_KV.${String(prop)} was used`);
    },
  },
);

export interface RecordedCall {
  method: string;
  url: string;
  authorization: string | null;
  ip: string | null;
  body: string;
  /** Which method carried it: `fetch`, or API_GATEWAY's RPC method `internal`. */
  via: 'fetch' | 'internal';
}

/**
 * A service binding answered by `route`, recording every request. It also has the McpGateway
 * entrypoint's `internal` RPC method, and like the API it answers /api/internal/* with 404 unless
 * the request came through `internal` (CONTRACT.md R2.1).
 */
export function scriptedBinding(route: (req: Request, url: URL) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const answer = async (req: Request, via: RecordedCall['via']) => {
    const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.clone().text();
    calls.push({ method: req.method, url: req.url, authorization: req.headers.get('Authorization'), ip: req.headers.get('cf-connecting-ip'), body, via });
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/internal/') && via !== 'internal') {
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } });
    }
    return route(req, url);
  };
  const binding = {
    calls,
    fetch(input: Request | string, init?: RequestInit): Promise<Response> {
      return answer(new Request(input, init), 'fetch');
    },
    internal(request: Request): Promise<Response> {
      return answer(request, 'internal');
    },
  };
  return binding;
}

export function limiter(allow: boolean) {
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }: { key: string }) {
      keys.push(key);
      return { success: allow };
    },
  };
}

export const ISSUER = 'https://mcp.test';

export function oauthEnv(overrides: Partial<Env> & Record<string, unknown> = {}): Env {
  return {
    HOOKBASE_API_URL: 'https://api.hookbase.app',
    OAUTH_ENABLED: 'true',
    OAUTH_ISSUER: ISSUER,
    FRONTEND_URL: 'https://www.test',
    OAUTH_KV: new MemoryKv() as unknown as Env['OAUTH_KV'],
    // The deploy binds all three; a test that counts charges passes its own.
    MCP_CONNECTION_LIMITER: limiter(true),
    MCP_ORG_LIMITER: limiter(true),
    OAUTH_IP_LIMITER: limiter(true),
    ...overrides,
  } as Env;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

export function rpc(method: string, params?: Record<string, unknown>, id: number | null = 1) {
  return { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
}

export function mcpPost(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
