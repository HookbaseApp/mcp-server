/**
 * Audit log tools (read-only) for MCP server
 */

import { z } from '../lib/zod.js';
import * as api from '../lib/api.js';

// Every audit-log route is gated the same way, for every caller (owners, admins and API keys too).
const BUSINESS_ONLY = 'Audit logs are a Business plan feature: on every other plan this returns 403 FEATURE_DISABLED, whatever the role or key.';

export const auditLogTools = [
  {
    name: 'hookbase_list_audit_logs',
    description:
      'List org audit log entries with optional filters. ' + BUSINESS_ONLY + ' Filter by action, entityType, or userId.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /audit-logs'],
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional().describe('Default 50, max 100'),
      offset: z.number().int().min(0).optional(),
      action: z.string().optional().describe('Exact action string (see hookbase_list_audit_log_actions)'),
      entity_type: z.string().optional().describe('Exact entity_type string (e.g. "source", "destination")'),
      user_id: z.string().optional(),
    }).strict(),
    handler: async (args: { limit?: number; offset?: number; action?: string; entity_type?: string; user_id?: string }) => {
      const result = await api.getAuditLogs({
        limit: args.limit,
        offset: args.offset,
        action: args.action,
        entityType: args.entity_type,
        userId: args.user_id,
      });
      // With code, so the plan refusal (FEATURE_DISABLED) is machine-readable.
      if (result.error) return api.toolError(result);
      return result.data;
    },
  },
  {
    name: 'hookbase_list_audit_log_actions',
    description: 'List the distinct action types present in this org\'s audit log. Useful for discovering filter values. ' + BUSINESS_ONLY,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /audit-logs/actions'],
    inputSchema: z.object({}).strict(),
    handler: async () => {
      const result = await api.getAuditLogActions();
      // With code, so the plan refusal (FEATURE_DISABLED) is machine-readable.
      if (result.error) return api.toolError(result);
      return { actions: result.data?.actions };
    },
  },
  {
    name: 'hookbase_list_audit_log_users',
    description: 'List the distinct users who appear in this org\'s audit log. Useful for discovering user_id filter values. ' + BUSINESS_ONLY,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /audit-logs/users'],
    inputSchema: z.object({}).strict(),
    handler: async () => {
      const result = await api.getAuditLogUsers();
      // With code, so the plan refusal (FEATURE_DISABLED) is machine-readable.
      if (result.error) return api.toolError(result);
      return { users: result.data?.users };
    },
  },
];
