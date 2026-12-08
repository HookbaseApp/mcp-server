import { describe, it, expect } from 'vitest';
import { allTools } from '../src/tools/index.js';
import { TOOL_SCOPE_LEVELS as CATALOG_LEVELS } from '../src/catalog.js';
import {
  OAUTH_SCOPES,
  TOOL_SCOPE_LEVELS,
  grantCovers,
  grantLevel,
  scopesForLevel,
  toolScopeLevel,
} from '../src/oauth/scopes.js';

describe('OAuth tool scope levels', () => {
  it('has an entry for every registered tool', () => {
    const missing = allTools.map((t) => t.name).filter((name) => !Object.hasOwn(TOOL_SCOPE_LEVELS, name));
    expect(missing, `tools with no entry in src/oauth/tool-scopes.json: ${missing.join(', ')}`).toEqual([]);
  });

  it('has no entry for a tool that does not exist', () => {
    const names = new Set(allTools.map((t) => t.name));
    const stale = Object.keys(TOOL_SCOPE_LEVELS).filter((name) => !names.has(name));
    expect(stale).toEqual([]);
  });

  it('uses only read, write and delete', () => {
    for (const level of Object.values(TOOL_SCOPE_LEVELS)) {
      expect(OAUTH_SCOPES).toContain(level);
    }
  });

  it('pins the levels that differ from the method rule, and a few ordinary ones', () => {
    expect(TOOL_SCOPE_LEVELS).toMatchObject({
      hookbase_list_sources: 'read',
      hookbase_create_source: 'write',
      hookbase_delete_source: 'delete',
      // Read-only tools behind write-scoped API routes.
      hookbase_reveal_source_secret: 'write',
      hookbase_reveal_destination_secret: 'write',
      hookbase_test_transform: 'write',
      hookbase_get_source_pending_verification: 'write',
      // DELETE /sources/:id/connection is the write route for disconnecting.
      hookbase_disconnect_source: 'write',
      // POST routes that only compute.
      hookbase_validate_against_schema: 'read',
      hookbase_verify_signature: 'read',
    });
  });

  it('is exported from ./catalog for the API to pin', () => {
    expect(CATALOG_LEVELS).toBe(TOOL_SCOPE_LEVELS);
    expect(Object.isFrozen(CATALOG_LEVELS)).toBe(true);
  });

  it('treats an unknown tool as delete, the most restrictive', () => {
    expect(toolScopeLevel('hookbase_not_a_tool')).toBe('delete');
    expect(toolScopeLevel('__proto__')).toBe('delete');
  });
});

describe('grants', () => {
  it('names every scope up to a level', () => {
    expect(scopesForLevel('read')).toEqual(['read']);
    expect(scopesForLevel('write')).toEqual(['read', 'write']);
    expect(scopesForLevel('delete')).toEqual(['read', 'write', 'delete']);
  });

  it('covers a level only with every scope below it', () => {
    expect(grantCovers(['read'], 'read')).toBe(true);
    expect(grantCovers(['read'], 'write')).toBe(false);
    expect(grantCovers(['read', 'write'], 'write')).toBe(true);
    expect(grantCovers(['read', 'write'], 'delete')).toBe(false);
    expect(grantCovers(['read', 'write', 'delete'], 'delete')).toBe(true);
    // delete without write is not a delete grant.
    expect(grantCovers(['read', 'delete'], 'delete')).toBe(false);
    expect(grantCovers([], 'read')).toBe(false);
  });

  it('reports the highest level a grant covers', () => {
    expect(grantLevel([])).toBeNull();
    expect(grantLevel(['write'])).toBeNull();
    expect(grantLevel(['read'])).toBe('read');
    expect(grantLevel(['write', 'read'])).toBe('write');
    expect(grantLevel(['read', 'delete'])).toBe('read');
    expect(grantLevel(['read', 'write', 'delete'])).toBe('delete');
  });
});
