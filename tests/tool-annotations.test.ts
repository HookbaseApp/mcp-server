/**
 * Each tool's annotations must not understate what it does. Some MCP clients decide from them
 * whether to ask the user first: Codex CLI runs a tool without asking when readOnlyHint is true, or
 * when destructiveHint and openWorldHint are both false.
 *
 *  - readOnlyHint: the tool changes nothing. Only GET routes, or a POST that only computes.
 *  - destructiveHint: the tool can overwrite or remove existing state (any PATCH, PUT or DELETE, and
 *    the update/delete/cancel/rotate/adopt/disconnect/set/reset tools), or a create changes existing
 *    behaviour as soon as it exists. Any other create is additive.
 *  - openWorldHint: the tool makes Hookbase contact something outside it, now (test, replay,
 *    trigger, send, run, bulk) or later, by setting or enabling a URL or channel Hookbase sends to
 *    or fetches from.
 *
 * A new create_* or update_* tool fails here until its resource is listed below as outbound or
 * inert, so whoever adds it decides.
 */

import { describe, it, expect } from 'vitest';
import { allTools, type HookbaseTool } from '../src/catalog.js';

/** POST routes that compute an answer and store nothing. */
const COMPUTE_ONLY = new Set([
  'POST /transforms/test',
  'POST /testing/signature/verify',
  'POST /schemas/:id/validate',
  'POST /redaction-policies/preview',
  // Renders scrubbed fixtures. It writes an audit-log entry and nothing else, as the GET
  // /destinations/:id/reveal-secret behind read-only hookbase_reveal_destination_secret does.
  'POST /destinations/:id/fixtures',
]);

const DESTRUCTIVE_PREFIXES = ['update_', 'delete_', 'cancel_', 'rotate_', 'adopt_', 'disconnect_', 'set_', 'reset_'];
const OPEN_WORLD_PREFIXES = ['test_', 'replay_', 'trigger_', 'send_', 'run_', 'bulk_'];

/** Resources whose create/update sets or enables a URL or channel Hookbase sends to or fetches from. */
const OUTBOUND = new Set([
  'destination', 'route', 'endpoint', 'subscription', 'cron_job', 'api_poller', 'scheduled_send',
  'notification_channel', 'alert_rule', 'operational_webhook',
]);
/** Resources whose create/update never makes Hookbase contact anything outside it. */
const INERT = new Set([
  'source', 'filter', 'schema', 'transform', 'cron_group', 'event_type', 'application', 'bin',
  'bin_response', 'redaction_policy', 'tunnel', 'api_key',
]);
/** Other tools that enable outbound traffic: provider recovery runs on a schedule; a reset circuit resumes deliveries. */
const OUTBOUND_TOOLS = new Set(['set_source_recovery', 'reset_endpoint_circuit']);
/**
 * Creates that change existing behaviour the moment they exist. A redaction policy applies to
 * every matching event at once (org-wide without source_id), and a storage-scoped rule changes
 * what is kept, which can't be undone.
 */
const DESTRUCTIVE_CREATES = new Set(['create_redaction_policy']);

/**
 * The only tools a client that trusts the hints may run without asking: creates that take effect
 * only once something else (a route, a CLI connection) uses them, or that the API refuses with an
 * API key (create_api_key needs a user session). Changing this list is a decision; say why.
 */
const UNPROMPTED = [
  'create_api_key', 'create_application', 'create_bin', 'create_cron_group', 'create_event_type',
  'create_filter', 'create_schema', 'create_source', 'create_transform', 'create_tunnel',
];

const short = (t: HookbaseTool) => t.name.replace(/^hookbase_/, '');
const method = (route: string) => route.split(' ')[0];
const hints = (t: HookbaseTool) => t.annotations ?? {};
const each = allTools.map((t) => [short(t), t] as const);

describe('tool annotations', () => {
  it.each(each)('%s sets all four hints', (_name, tool) => {
    const a = hints(tool);
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      expect(typeof a[key], key).toBe('boolean');
    }
  });

  it.each(each)('%s is read-only only if it calls nothing but GET or compute-only routes', (_name, tool) => {
    if (!hints(tool).readOnlyHint) return;
    expect(tool.routes.filter((r) => method(r) !== 'GET' && !COMPUTE_ONLY.has(r))).toEqual([]);
    expect(hints(tool).destructiveHint).toBe(false);
  });

  it.each(each)('%s is destructive if it can overwrite or remove existing state', (name, tool) => {
    const overwrites = tool.routes.some((r) => ['PATCH', 'PUT', 'DELETE'].includes(method(r)));
    if (overwrites || DESTRUCTIVE_CREATES.has(name) || DESTRUCTIVE_PREFIXES.some((p) => name.startsWith(p))) {
      expect(hints(tool).destructiveHint).toBe(true);
    }
  });

  it.each(each)('%s is open-world if it makes Hookbase contact something outside it', (name, tool) => {
    if (hints(tool).readOnlyHint) return;
    const resource = /^(create|update)_(.+)$/.exec(name)?.[2];
    if (resource !== undefined) {
      const listed = OUTBOUND.has(resource) || INERT.has(resource);
      expect(listed, `add "${resource}" to OUTBOUND or INERT in this test`).toBe(true);
      expect(hints(tool).openWorldHint).toBe(OUTBOUND.has(resource));
      return;
    }
    if (OUTBOUND_TOOLS.has(name) || OPEN_WORLD_PREFIXES.some((p) => name.startsWith(p))) {
      expect(hints(tool).openWorldHint).toBe(true);
    }
  });

  it('only the listed creates change state without a prompt in a client that trusts the hints', () => {
    const unprompted = allTools
      .filter((t) => !hints(t).readOnlyHint && !hints(t).destructiveHint && !hints(t).openWorldHint)
      .map(short)
      .sort();
    expect(unprompted).toEqual([...UNPROMPTED].sort());
  });
});
