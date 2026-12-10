/**
 * OAuth scopes for the remote MCP server, and which tools each grant can see and call.
 *
 * A connection is granted `read`, `read write`, or `read write delete` (the consent page's three
 * choices). Each tool has one level: the highest API scope any of its routes needs. The levels
 * come from tool-scopes.json, which the API generates from its IAM map (ROUTE_PERMISSION_MAP),
 * so a tool that only reads but hits a write-scoped route (reveal a secret, test a transform)
 * is `write` here too. Rotating a secret (a source's signing secret or verify token, a
 * destination's, an endpoint's, an operational webhook's) and adopting a source's parked
 * verification token as its secret are `delete` for OAuth connections (the API's
 * MCP_OAUTH_ROTATION_TOOLS): each replaces a credential senders or receivers rely on, so it sits
 * with the destructive actions
 * (the consent page's "Also allow deleting and rotating secrets"); API keys keep their own rules.
 * The API's test pins this file against that map; tests/oauth-scopes.test.ts fails when a
 * registered tool has no entry.
 *
 * Pure data: imported by the ./catalog entry, so it must not pull in the Worker-only OAuth
 * library.
 */

import levels from './tool-scopes.json' with { type: 'json' };
import unavailable from './oauth-unavailable-tools.json' with { type: 'json' };

export type ScopeLevel = 'read' | 'write' | 'delete';

/** Every scope the authorization server can grant, lowest first. */
export const OAUTH_SCOPES: readonly ScopeLevel[] = ['read', 'write', 'delete'];

/** Each tool's required scope level, by tool name. */
export const TOOL_SCOPE_LEVELS: Readonly<Record<string, ScopeLevel>> = Object.freeze(
  levels as Record<string, ScopeLevel>,
);

/**
 * Tools an OAuth connection never gets, whatever its scopes: credential management (creating or
 * deleting API keys, and whatever else the API refuses to `mcp`-kind keys) needs a person signed
 * in to the dashboard. Hidden from tools/list and refused on tools/call. Listed in
 * oauth-unavailable-tools.json; every entry must also have a level in tool-scopes.json (the test
 * checks both), and an API-key session is not affected.
 */
export const OAUTH_UNAVAILABLE_TOOLS: readonly string[] = Object.freeze([...(unavailable as string[])]);
const unavailableSet = new Set(OAUTH_UNAVAILABLE_TOOLS);

/** Whether an OAuth session may list and call `toolName` at all (its scope is checked separately). */
export function oauthToolAvailable(toolName: string): boolean {
  return !unavailableSet.has(toolName);
}

/** Resources (resources/list, resources/read, resources/templates/list) need this. */
export const RESOURCE_SCOPE_LEVEL: ScopeLevel = 'read';

/**
 * MCP Events (events/list, events/subscribe, events/unsubscribe) need this: receiving events is
 * reading, and the consent page's "Read only" says it includes them.
 */
export const EVENTS_SCOPE_LEVEL: ScopeLevel = 'read';

/**
 * Every scope an operation at `level` needs, baseline included, as an insufficient_scope
 * challenge names them: a client treats the list as complete and asks for all of it.
 */
export function scopesForLevel(level: ScopeLevel): ScopeLevel[] {
  return OAUTH_SCOPES.slice(0, OAUTH_SCOPES.indexOf(level) + 1);
}

/** Whether `granted` covers an operation at `level` (the level and everything below it). */
export function grantCovers(granted: readonly string[], level: ScopeLevel): boolean {
  return scopesForLevel(level).every((scope) => granted.includes(scope));
}

/** The highest level `granted` covers, or null when it doesn't even cover `read`. */
export function grantLevel(granted: readonly string[]): ScopeLevel | null {
  let best: ScopeLevel | null = null;
  for (const level of OAUTH_SCOPES) {
    if (!grantCovers(granted, level)) break;
    best = level;
  }
  return best;
}

/**
 * A tool's level. A tool missing from the map is treated as `delete`, the most restrictive, so a
 * newly added tool is never exposed to a narrower grant by accident (the test catches it first).
 */
export function toolScopeLevel(toolName: string): ScopeLevel {
  return Object.hasOwn(TOOL_SCOPE_LEVELS, toolName) ? TOOL_SCOPE_LEVELS[toolName] : 'delete';
}
