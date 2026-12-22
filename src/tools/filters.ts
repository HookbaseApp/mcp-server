/**
 * Filter tools for MCP server
 */

import { z, MAX_COLLECTION, REGEX_REWRITE_HINT } from '../lib/zod.js';
import * as api from '../lib/api.js';

const operatorEnum = z.enum([
  'equals',
  'not_equals',
  'contains',
  'starts_with',
  'ends_with',
  'exists',
  'not_exists',
  'greater_than',
  'less_than',
  'regex',
]);

/**
 * What a condition's field reads, on a saved filter and on a route's inline filter_conditions. The
 * API's getNestedValue walks the event payload only (api ingest/route-evaluation.ts).
 */
export const FILTER_CONDITION_FIELD_DESCRIPTION = 'Dot-path into the event payload (e.g. "type", "data.object.status"). '
  + 'Conditions read the payload only, not the request headers: "headers.x-event-type" reads a payload field named headers.';

/** What a route does while the saved filter it uses by id is off (api migration 0164). */
export const FILTER_OFF_NOTE = 'While that filter is off (isActive false) the route forwards every event that passes its schema.';

const conditionSchema = z.object({
  field: z.string().describe(FILTER_CONDITION_FIELD_DESCRIPTION),
  operator: operatorEnum,
  value: z.unknown().optional().describe(
    'Comparison value (omit for exists/not_exists). With operator regex, a pattern that can backtrack catastrophically is refused when saved (400, code REGEX_UNSAFE): ' +
    REGEX_REWRITE_HINT + '.',
  ),
});

export const filterTools = [
  {
    name: 'hookbase_list_filters',
    description: 'List filter definitions in the organization. Filters are reusable condition sets attached to routes to gate which events are delivered. Each has isActive: while a filter is off (false), routes that use it by filter id forward every event.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /filters'],
    inputSchema: z.object({
      page: z.number().optional(),
      page_size: z.number().optional().describe('Page size (max 100)'),
    }).strict(),
    handler: async (args: { page?: number; page_size?: number }) => {
      const result = await api.getFilters({ page: args.page, pageSize: args.page_size });
      if (result.error) return { error: result.error };
      return { filters: result.data?.filters, pagination: result.data?.pagination };
    },
  },
  {
    name: 'hookbase_get_filter',
    description: 'Get a filter definition including its conditions, AND/OR logic and isActive (false: the filter is off, and routes that use it by filter id forward every event).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /filters/:id'],
    inputSchema: z.object({
      filter_id: z.string().describe('Filter ID or slug'),
    }).strict(),
    handler: async (args: { filter_id: string }) => {
      const result = await api.getFilter(args.filter_id);
      if (result.error) return { error: result.error };
      return { filter: result.data?.filter };
    },
  },
  {
    name: 'hookbase_create_filter',
    description: 'Create a reusable filter that can be attached to routes. A filter evaluates a list of conditions (combined via AND or OR) against incoming event payloads. It is created on (isActive true); turn it off with hookbase_update_filter is_active.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    routes: ['POST /filters'],
    inputSchema: z.object({
      name: z.string(),
      description: z.string().optional(),
      slug: z.string().optional().describe('URL-safe identifier (auto-derived from name if omitted)'),
      conditions: z.array(conditionSchema).max(MAX_COLLECTION).min(1),
      logic: z.enum(['AND', 'OR']).optional().describe('How conditions combine (default AND)'),
    }).strict(),
    handler: async (args: {
      name: string;
      description?: string;
      slug?: string;
      conditions: Array<{ field: string; operator: api.FilterOperator; value?: unknown }>;
      logic?: 'AND' | 'OR';
    }) => {
      const result = await api.createFilter(args);
      if (result.error) return api.toolError(result);
      return { message: 'Filter created', filter: result.data?.filter };
    },
  },
  {
    name: 'hookbase_update_filter',
    description: 'Update a filter\'s name, description, conditions, logic, or whether it is on (is_active). Pass only the fields you want to change.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    routes: ['PATCH /filters/:id'],
    inputSchema: z.object({
      filter_id: z.string(),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      conditions: z.array(conditionSchema).max(MAX_COLLECTION).optional(),
      logic: z.enum(['AND', 'OR']).optional(),
      is_active: z.boolean().optional().describe(
        'false turns the filter off: routes that use it by filter id forward every event while it is off (a route\'s schema still applies), '
        + 'which can mean more deliveries; a route with inline filter_conditions keeps using those. '
        + 'true turns it back on and re-checks the saved conditions; if they are refused (400, e.g. code REGEX_UNSAFE), send new conditions in the same call.',
      ),
    }).strict(),
    handler: async (args: {
      filter_id: string;
      name?: string;
      description?: string | null;
      conditions?: Array<{ field: string; operator: api.FilterOperator; value?: unknown }>;
      logic?: 'AND' | 'OR';
      is_active?: boolean;
    }) => {
      const result = await api.updateFilter(args.filter_id, {
        name: args.name,
        description: args.description,
        conditions: args.conditions,
        logic: args.logic,
        isActive: args.is_active,
      });
      if (result.error) return api.toolError(result);
      return { message: 'Filter updated' };
    },
  },
  {
    name: 'hookbase_delete_filter',
    description: 'Delete a filter. Refused (409, code RESOURCE_IN_USE) while any route uses it; the error says how many. Give those routes another filter (or none) with hookbase_update_route, or delete them, first.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    routes: ['DELETE /filters/:id'],
    inputSchema: z.object({
      filter_id: z.string(),
    }).strict(),
    handler: async (args: { filter_id: string }) => {
      const result = await api.deleteFilter(args.filter_id);
      if (result.error) return api.toolError(result);
      return { message: 'Filter deleted' };
    },
  },
];
