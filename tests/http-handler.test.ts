import { describe, it, expect } from 'vitest';
import { handleMcpRequest } from '../src/http/handler.js';
import { allTools } from '../src/tools/index.js';

const API_URL = 'https://api.hookbase.app';
const KEY = 'whr_offline_test_key';

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://mcp.test/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
const auth = { Authorization: `Bearer ${KEY}` };

// These tests exercise only the offline surface: initialize, tools/list, ping,
// notifications, and every error branch that short-circuits before the /auth/me
// round-trip. A successful tools/call would hit the network and is not tested here.
describe('http MCP handler', () => {
  it('rejects a request with no Authorization header (401)', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 1, method: 'ping' }), API_URL);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer');
  });

  it('rejects a non-whr_ key (401)', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: 'Bearer abc123' }),
      API_URL,
    );
    expect(res.status).toBe(401);
  });

  it('answers initialize with serverInfo and a supported protocol', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, auth),
      API_URL,
    );
    const body = await res.json();
    expect(body.result.serverInfo.name).toBe('hookbase');
    expect(body.result.protocolVersion).toBe('2025-06-18');
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.capabilities.resources).toBeDefined();
    expect(body.result.capabilities.prompts).toBeDefined();
  });

  it('lists every registered resource template', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list' }, auth),
      API_URL,
    );
    const body = await res.json();
    expect(body.result.resourceTemplates.length).toBeGreaterThan(0);
    for (const t of body.result.resourceTemplates) {
      expect(t.uriTemplate).toMatch(/^hookbase:\/\//);
      expect(typeof t.description).toBe('string');
    }
  });

  it('lists every registered prompt with its arguments', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 1, method: 'prompts/list' }, auth), API_URL);
    const body = await res.json();
    expect(body.result.prompts.length).toBeGreaterThan(0);
    const withArgs = body.result.prompts.find((p: { name: string }) => p.name === 'send_test_event');
    expect(withArgs.arguments).toEqual([
      { name: 'event_type', description: 'Event type name (e.g., order.created)', required: true },
      { name: 'application_id', description: 'Target specific application (optional)', required: false },
    ]);
  });

  it('gets a prompt with valid arguments', async () => {
    const res = await handleMcpRequest(
      post(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'prompts/get',
          params: { name: 'send_test_event', arguments: { event_type: 'order.created' } },
        },
        auth,
      ),
      API_URL,
    );
    const body = await res.json();
    expect(body.result.messages).toHaveLength(1);
    expect(body.result.messages[0].content.text).toContain('order.created');
  });

  it('returns -32602 for an unknown prompt', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'hookbase_nope', arguments: {} } }, auth),
      API_URL,
    );
    expect((await res.json()).error.code).toBe(-32602);
  });

  it('returns -32602 for invalid prompt arguments', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'prompts/get', params: { name: 'send_test_event', arguments: {} } }, auth),
      API_URL,
    );
    const body = await res.json();
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain('event_type');
  });

  it('returns -32602 for an unknown resource URI (no network)', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'hookbase://not-a-real-resource' } }, auth),
      API_URL,
    );
    expect((await res.json()).error.code).toBe(-32602);
  });

  it('lists every registered tool with an object JSON Schema', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth), API_URL);
    const body = await res.json();
    expect(body.result.tools).toHaveLength(allTools.length);
    for (const t of body.result.tools) {
      expect(typeof t.name).toBe('string');
      expect(t.inputSchema.type).toBe('object');
      expect(t.inputSchema.$schema).toBeUndefined();
    }
  });

  it('every tool exposes non-empty behavioral annotations', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, auth), API_URL);
    const body = await res.json();
    for (const t of body.result.tools) {
      expect(t.annotations, `${t.name} is missing annotations`).toBeTypeOf('object');
      expect(Object.keys(t.annotations).length, `${t.name} has empty annotations`).toBeGreaterThan(0);
    }
  });

  it('answers ping', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 5, method: 'ping' }, auth), API_URL);
    expect((await res.json()).result).toEqual({});
  });

  it('acknowledges notifications with 202 and no body', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', method: 'notifications/initialized' }, auth), API_URL);
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('returns -32601 for an unknown method', async () => {
    const res = await handleMcpRequest(post({ jsonrpc: '2.0', id: 1, method: 'nope' }, auth), API_URL);
    expect((await res.json()).error.code).toBe(-32601);
  });

  it('returns -32602 for an unknown tool (no network)', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hookbase_nope', arguments: {} } }, auth),
      API_URL,
    );
    expect((await res.json()).error.code).toBe(-32602);
  });

  it('returns -32602 for invalid tool arguments (no network)', async () => {
    const res = await handleMcpRequest(
      post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hookbase_get_source', arguments: {} } }, auth),
      API_URL,
    );
    const body = await res.json();
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain('source_id');
  });

  it('handles a JSON-RPC batch', async () => {
    const res = await handleMcpRequest(
      post([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ], auth),
      API_URL,
    );
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body).toHaveLength(2);
  });

  it('answers a message that is not an object, or whose id is not a string or number, with -32600 and a null id', async () => {
    const invalid = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } };
    for (const body of [null, 5, 'ping', true, { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' }, { jsonrpc: '2.0', id: [1], method: 'ping' }]) {
      const res = await handleMcpRequest(post(body, auth), API_URL);
      expect(res.status, JSON.stringify(body)).toBe(200);
      expect(await res.json()).toEqual(invalid);
    }
    const res = await handleMcpRequest(post([null, [], { jsonrpc: '2.0', id: 3, method: 'ping' }], auth), API_URL);
    expect(await res.json()).toEqual([invalid, invalid, { jsonrpc: '2.0', id: 3, result: {} }]);
  });

  it('answers a deeply nested id, tool name, prompt name or resource uri with an error, not a failed request', async () => {
    const nested = '['.repeat(200_000) + '1' + ']'.repeat(200_000);
    const cases: Array<[string, number, string]> = [
      [`{"jsonrpc":"2.0","id":${nested},"method":"ping"}`, -32600, 'Invalid JSON-RPC 2.0 request'],
      [`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":${nested}}}`, -32602, 'Unknown tool: (none)'],
      [`{"jsonrpc":"2.0","id":1,"method":"prompts/get","params":{"name":${nested}}}`, -32602, 'Unknown prompt: (none)'],
      [`{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":${nested}}}`, -32602, 'Missing uri parameter'],
    ];
    for (const [body, code, message] of cases) {
      const req = new Request('https://mcp.test/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth }, body });
      const res = await handleMcpRequest(req, API_URL);
      expect(res.status, message).toBe(200);
      expect((await res.json()).error).toEqual({ code, message });
    }
  });

  it('answers CORS preflight with 204', async () => {
    const res = await handleMcpRequest(new Request('https://mcp.test/mcp', { method: 'OPTIONS' }), API_URL);
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
});
