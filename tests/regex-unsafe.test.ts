/**
 * The API refuses, on save, a customer regex that can backtrack catastrophically (api #196). The
 * refusal has to reach the model whole: its code (REGEX_UNSAFE, or INVALID_RULES for a redaction
 * rule) next to the message, and for a zod refusal, whose error is only "Invalid input", the field
 * message in details.fieldErrors. And each tool that saves a regex says so where the model reads
 * its input. Mocked API only.
 */

import { describe, it, expect } from 'vitest';
import { handleMcpRequest } from '../src/http/handler.js';
import { allTools, toolInputSchema } from '../src/catalog.js';
import { json, mcpPost, rpc, scriptedBinding } from './helpers/oauth-env.js';

const API_URL = 'https://api.test.local';
const ORG = '/api/organizations/org-1';

// The API's reason for ^(a+)+$, as it sends it.
const REASON = 'regex "^(a+)+$" can backtrack catastrophically: in "(a+)+" a repetition can match the same text in more than one way, '
  + 'so a value that almost matches takes exponential time. Rewrite it so each piece of text can be matched only one way '
  + '(e.g. (a+)+ as a+, (\\w+\\s?)* as (\\w+\\s)*\\w*)';

const unsafe = (error: string, code: string) => ({ error, code });
const zodRefusal = (field: string, message: string) => ({ error: 'Invalid input', details: { formErrors: [], fieldErrors: { [field]: [message] } } });

const rules = [{ match: { type: 'regex_value', value: '^(a+)+$' }, action: { type: 'redact' } }];
const conditions = [{ field: 'data.name', operator: 'regex', value: '^(a+)+$' }];
const eventTypeSchema = JSON.stringify({ type: 'object', properties: { email: { type: 'string', pattern: '^(a+)+$' } } });

const CASES: Array<{ tool: string; args: Record<string, unknown>; call: string; body: Record<string, unknown> }> = [
  { tool: 'hookbase_create_filter', args: { name: 'f', conditions }, call: `POST ${ORG}/filters`, body: unsafe(`conditions[0].value: ${REASON}`, 'REGEX_UNSAFE') },
  { tool: 'hookbase_update_filter', args: { filter_id: 'f1', conditions }, call: `PATCH ${ORG}/filters/f1`, body: unsafe(`conditions[0].value: ${REASON}`, 'REGEX_UNSAFE') },
  {
    tool: 'hookbase_create_route',
    args: { name: 'r', source_id: '11111111-2222-4333-8444-555555555555', destination_id: 'd1', filter_conditions: { logic: 'AND', conditions } },
    call: `POST ${ORG}/routes`,
    body: unsafe(`filterConditions[0].value: ${REASON}`, 'REGEX_UNSAFE'),
  },
  { tool: 'hookbase_create_schema', args: { name: 's', json_schema: JSON.parse(eventTypeSchema) }, call: `POST ${ORG}/schemas`, body: unsafe(`jsonSchema pattern at email: ${REASON}`, 'REGEX_UNSAFE') },
  { tool: 'hookbase_update_schema', args: { schema_id: 's1', json_schema: JSON.parse(eventTypeSchema) }, call: `PUT ${ORG}/schemas/s1`, body: unsafe(`jsonSchema pattern at email: ${REASON}`, 'REGEX_UNSAFE') },
  { tool: 'hookbase_create_redaction_policy', args: { name: 'p', rules }, call: `POST ${ORG}/redaction-policies`, body: unsafe(`rule 0: match.value ${REASON}`, 'INVALID_RULES') },
  {
    tool: 'hookbase_update_redaction_policy',
    args: { policy_id: 'p1', name: 'p', rules, scope: 'both', is_active: true },
    call: `PUT ${ORG}/redaction-policies/p1`,
    body: unsafe(`rule 0: match.value ${REASON}`, 'INVALID_RULES'),
  },
  { tool: 'hookbase_preview_redaction_policy', args: { rules, payload: { a: 'aaa' } }, call: `POST ${ORG}/redaction-policies/preview`, body: unsafe(`rule 0: match.value ${REASON}`, 'INVALID_RULES') },
  {
    tool: 'hookbase_create_subscription',
    args: { endpoint_id: 'e1', event_type_id: 't1', filter_expression: '$match(name, /^(a+)+$/)' },
    call: `POST ${ORG}/webhook-subscriptions`,
    body: zodRefusal('filterExpression', `Invalid JSONata filter expression: ${REASON}`),
  },
  {
    tool: 'hookbase_update_subscription',
    args: { subscription_id: 'sub1', filter_expression: '$match(name, /^(a+)+$/)' },
    call: `PATCH ${ORG}/webhook-subscriptions/sub1`,
    body: zodRefusal('filterExpression', `Invalid JSONata filter expression: ${REASON}`),
  },
  { tool: 'hookbase_create_event_type', args: { name: 'user.created', schema: eventTypeSchema }, call: `POST ${ORG}/event-types`, body: zodRefusal('schema', `pattern at #/properties/email: ${REASON}`) },
  { tool: 'hookbase_update_event_type', args: { event_type_id: 't1', schema: eventTypeSchema }, call: `PATCH ${ORG}/event-types/t1`, body: zodRefusal('schema', `pattern at #/properties/email: ${REASON}`) },
];

let keyCounter = 0;

describe('a regex the API refuses as unsafe', () => {
  it.each(CASES)('$tool returns the refusal whole', async ({ tool, args, call, body }) => {
    const api = scriptedBinding((req, url) => {
      if (url.pathname === '/api/auth/me') return json({ user: { id: 'u' }, organizations: [{ id: 'org-1', name: 'Acme', slug: 'acme' }] });
      if (`${req.method} ${url.pathname}` === call) return json(body, 400);
      return json({ error: `unexpected ${req.method} ${url.pathname}` }, 500);
    });
    const req = mcpPost('https://mcp.test/mcp', rpc('tools/call', { name: tool, arguments: args }), { Authorization: `Bearer whr_regex_unsafe_${++keyCounter}` });
    const res = await handleMcpRequest(req, API_URL, { fetch: api.fetch });
    const { result } = await res.json() as { result: { isError: boolean; content: Array<{ text: string }> } };

    expect(api.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).filter((c) => !c.endsWith('/api/auth/me'))).toEqual([call]);
    expect(result.isError).toBe(true);
    // What the model reads: the API's body as it was sent, code and details included.
    expect(JSON.parse(result.content[0].text)).toStrictEqual(body);
  });

  it('is described, with its code and a rewrite, on every input that saves one', () => {
    type Schema = { description?: string; properties?: Record<string, Schema>; items?: Schema };
    const field = (tool: string, path: string[]) => {
      let node = toolInputSchema(allTools.find((t) => t.name === tool)!) as Schema;
      for (const key of path) node = (key === '[]' ? node.items : node.properties?.[key])!;
      return node.description ?? '';
    };
    const expected: Array<[string, string[], RegExp]> = [
      ['hookbase_create_filter', ['conditions', '[]', 'value'], /code REGEX_UNSAFE/],
      ['hookbase_update_filter', ['conditions', '[]', 'value'], /code REGEX_UNSAFE/],
      ['hookbase_create_route', ['filter_conditions', 'conditions', '[]', 'value'], /code REGEX_UNSAFE/],
      ['hookbase_create_schema', ['json_schema'], /code REGEX_UNSAFE/],
      ['hookbase_update_schema', ['json_schema'], /code REGEX_UNSAFE/],
      ['hookbase_create_redaction_policy', ['rules', '[]', 'match', 'value'], /code INVALID_RULES/],
      ['hookbase_update_redaction_policy', ['rules', '[]', 'match', 'value'], /code INVALID_RULES/],
      ['hookbase_preview_redaction_policy', ['rules', '[]', 'match', 'value'], /code INVALID_RULES/],
      ['hookbase_create_subscription', ['filter_expression'], /details\.fieldErrors\.filterExpression/],
      ['hookbase_create_event_type', ['schema'], /details\.fieldErrors\.schema/],
      ['hookbase_update_event_type', ['schema'], /details\.fieldErrors\.schema/],
    ];
    for (const [tool, path, where] of expected) {
      const text = field(tool, path);
      expect(text, `${tool} ${path.join('.')}`).toMatch(/can backtrack catastrophically is refused/);
      expect(text, `${tool} ${path.join('.')}`).toMatch(where);
      expect(text, `${tool} ${path.join('.')}`).toContain('`(a+)+` as `a+` and `(\\w+\\s?)*` as `(\\w+\\s)*\\w*`');
    }
    // The update tool states the create tool's rules by reference.
    expect(field('hookbase_update_subscription', ['filter_expression'])).toMatch(/same rules as in hookbase_create_subscription/);
  });
});
