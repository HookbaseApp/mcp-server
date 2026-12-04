/**
 * Delivery tools for MCP server
 */

import { z, boundedRecord } from '../lib/zod.js';
import * as api from '../lib/api.js';

/** A transform_override's formats. The API checks them against the transform formats. */
const FORMAT_DESCRIPTION = {
  input: 'Format of the payload the code reads: json, xml or text (default: the route transform\'s)',
  output: 'Format the code returns, which sets the delivery\'s Content-Type: json, xml or text (default: the route transform\'s)',
};

/** The replay endpoints refuse RESERVED_HEADERS (api utils/destination-headers.ts) in headersOverride. */
const HEADERS_OVERRIDE_DESCRIPTION =
  'Outbound HTTP headers to send instead of/in addition to the destination\'s configured headers. Max 50 entries. ' +
  'Cannot set host, content-length, transfer-encoding, connection, x-hookbase-hop, or the signature headers ' +
  '(webhook-id, webhook-timestamp, webhook-signature and their x-hookbase-* equivalents).';

export const deliveryTools = [
  {
    name: 'hookbase_list_deliveries',
    description: 'Query webhook deliveries with optional filters. A delivery is one attempt (including retries) to forward an already-received event to a destination through a route — use hookbase_list_events instead to inspect inbound webhooks themselves. Results are sorted newest first. Use event_id or destination_id to scope to one event\'s fan-out or one destination\'s history, or status to find deliveries needing attention (e.g. "failed", or "held" for deliveries waiting while their route\'s circuit is open; status="pending" also returns awaiting_retry, held and throttled rows). Follow up on a specific row with hookbase_get_delivery for the full response body, or hookbase_replay_delivery / hookbase_bulk_replay to retry failures.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /deliveries'],
    inputSchema: z.object({
      limit: z.number().optional().describe('Maximum number of deliveries to return (default: 50; no enforced maximum, but very large values may be slow)'),
      offset: z.number().optional().describe('Number of deliveries to skip for pagination'),
      event_id: z.string().optional().describe('Filter by event ID'),
      destination_id: z.string().optional().describe('Filter by destination ID'),
      status: z.enum(api.DELIVERY_STATUSES).optional().describe('Filter by delivery status. "pending" also matches awaiting_retry (waiting for a scheduled retry), held (waiting while the route\'s circuit is open) and throttled (waiting for the destination\'s rate limit).'),
    }).strict(),
    handler: async (args: {
      limit?: number;
      offset?: number;
      event_id?: string;
      destination_id?: string;
      status?: string;
    }) => {
      const result = await api.getDeliveries({
        limit: args.limit,
        offset: args.offset,
        eventId: args.event_id,
        destinationId: args.destination_id,
        status: args.status,
      });
      if (result.error) {
        return { error: result.error };
      }
      return {
        deliveries: result.data?.deliveries.map(d => ({
          id: d.id,
          eventId: d.eventId,
          routeId: d.routeId,
          destinationId: d.destinationId,
          destinationName: d.destinationName,
          status: d.status,
          attemptCount: d.attemptCount,
          maxAttempts: d.maxAttempts,
          responseStatus: d.responseStatus,
          responseTimeMs: d.latencyMs,
          errorMessage: d.errorMessage,
          nextRetryAt: d.nextRetryAt,
          holdExpiresAt: d.holdExpiresAt,
          completedAt: d.deliveredAt,
          createdAt: d.createdAt,
        })),
      };
    },
  },
  {
    name: 'hookbase_get_delivery',
    description: 'Get full detail for a single delivery, including the destination\'s response body/status and any error message — more than hookbase_list_deliveries returns per row. Use this to diagnose why a delivery failed before deciding whether to hookbase_replay_delivery it as-is or hookbase_replay_with_edit it with a fixed payload, header, or transform.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /deliveries/:id'],
    inputSchema: z.object({
      delivery_id: z.string().describe('The ID of the delivery to retrieve'),
    }).strict(),
    handler: async (args: { delivery_id: string }) => {
      const result = await api.getDelivery(args.delivery_id);
      if (result.error) {
        return { error: result.error };
      }
      const d = result.data?.delivery;
      return {
        delivery: d ? {
          id: d.id,
          eventId: d.eventId,
          routeId: d.routeId,
          destinationId: d.destinationId,
          destinationName: d.destinationName,
          status: d.status,
          attemptCount: d.attemptCount,
          maxAttempts: d.maxAttempts,
          responseStatus: d.responseStatus,
          responseTimeMs: d.latencyMs,
          responseBody: d.responseBody,
          errorMessage: d.errorMessage,
          nextRetryAt: d.nextRetryAt,
          holdExpiresAt: d.holdExpiresAt,
          completedAt: d.deliveredAt,
          createdAt: d.createdAt,
        } : null,
      };
    },
  },
  {
    name: 'hookbase_replay_delivery',
    description: 'Retry a failed delivery. This will re-send the original webhook payload to the destination. Not idempotent — each call sends a fresh real HTTP request and creates a new delivery record; retries are not deduplicated. Use hookbase_bulk_replay to retry many deliveries at once.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    routes: ['POST /deliveries/:id/replay'],
    inputSchema: z.object({
      delivery_id: z.string().describe('The ID of the delivery to replay'),
    }).strict(),
    handler: async (args: { delivery_id: string }) => {
      const result = await api.replayDelivery(args.delivery_id);
      if (result.error) {
        return { error: result.error };
      }
      // The replay endpoint returns a flat envelope, not a delivery object.
      return {
        message: result.data?.message ?? 'Delivery replay queued',
        deliveryId: result.data?.deliveryId,
        modified: result.data?.modified,
      };
    },
  },
  {
    name: 'hookbase_bulk_replay',
    description: 'Retry multiple failed deliveries at once. Useful for recovering from destination outages. Accepts up to 100 delivery IDs per call (errors above that); use hookbase_replay_delivery for a single delivery.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    routes: ['POST /deliveries/bulk-replay'],
    inputSchema: z.object({
      delivery_ids: z.array(z.string()).min(1).max(100).describe('Array of delivery IDs to replay'),
    }).strict(),
    handler: async (args: { delivery_ids: string[] }) => {
      const result = await api.bulkReplayDeliveries(args.delivery_ids);
      if (result.error) {
        return { error: result.error };
      }
      return {
        message: `Replayed ${result.data?.replayed} deliveries`,
        replayed: result.data?.replayed,
        failed: result.data?.failed,
      };
    },
  },
  {
    name: 'hookbase_replay_with_edit',
    description:
      'Replay a failed delivery with one-shot overrides. Use this to recover from a broken transform, ' +
      'a wrong destination URL, or a missing header without permanently changing the route. Set persist_transform=true ' +
      'to save the new transform code to the route after a successful replay. Always replay one delivery first as a probe ' +
      'before bulk replays — the response includes the new delivery ID so you can poll its status. ' +
      'Redirecting into a bridge destination, or editing the payload or transform of a replay that reaches one, ' +
      'needs the events:send permission, since a bridge publishes outbound events.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    routes: ['POST /deliveries/:id/replay'],
    inputSchema: z.object({
      delivery_id: z.string().describe('The ID of the original failed delivery to replay'),
      modified_payload: z.unknown().optional().describe(
        'Edited payload to use instead of the original event payload. A payload from hookbase_get_event has ' +
        'placeholders at its maskedPaths: put real values there, or leave this out to replay the stored original.',
      ),
      destination_override: z.string().optional().describe(
        'Destination id or slug to send the replay to instead of the route\'s normal destination. Must belong to the same organization, and can\'t be a shadow destination (400 SHADOW_DESTINATION_NOT_ALLOWED): a replay sends the stored payload unscrubbed.',
      ),
      transform_override: z.object({
        code: z.string().describe('The new transform code (JSONata or JavaScript). Max 64KB.'),
        type: z.enum(['jsonata', 'javascript']).optional().describe('Transform language (default: route\'s current type)'),
        input_format: z.string().optional().describe(FORMAT_DESCRIPTION.input),
        output_format: z.string().optional().describe(FORMAT_DESCRIPTION.output),
      }).optional().describe('One-shot transform applied to this replay only, unless persist_transform=true'),
      headers_override: boundedRecord(z.string()).optional().describe(HEADERS_OVERRIDE_DESCRIPTION),
      persist_transform: z.boolean().optional().describe(
        'When true and transform_override is set, the new code is saved to the route\'s transform after replay. ' +
        'Only works when the route already has a transform attached.',
      ),
    }).strict(),
    handler: async (args: {
      delivery_id: string;
      modified_payload?: unknown;
      destination_override?: string;
      transform_override?: { code: string; type?: string; input_format?: string; output_format?: string };
      headers_override?: Record<string, string>;
      persist_transform?: boolean;
    }) => {
      const transformOverride = args.transform_override ? {
        code: args.transform_override.code,
        type: args.transform_override.type,
        inputFormat: args.transform_override.input_format,
        outputFormat: args.transform_override.output_format,
      } : undefined;
      const result = await api.replayDeliveryWithEdit(args.delivery_id, {
        modifiedPayload: args.modified_payload,
        destinationOverride: args.destination_override,
        transformOverride,
        headersOverride: args.headers_override,
        persistTransform: args.persist_transform,
      });
      if (result.error) {
        return { error: result.error };
      }
      return result.data;
    },
  },
  {
    name: 'hookbase_list_delivery_clusters',
    description:
      'List recent failure clusters — distinct failure patterns aggregated by fingerprint (route + destination + status + normalized error). ' +
      'Use this as the entry point when investigating an incident: one cluster row = one root cause, regardless of how many deliveries failed. ' +
      'Returns up to 100 clusters in the chosen time window.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /delivery-clusters'],
    inputSchema: z.object({
      since_hours: z.number().int().min(1).max(24 * 30).optional().describe('Window in hours (default 24, max 720 / 30 days)'),
      limit: z.number().int().min(1).max(200).optional().describe('Max clusters to return (default 50)'),
    }).strict(),
    handler: async (args: { since_hours?: number; limit?: number }) => {
      const result = await api.listDeliveryClusters({
        sinceHours: args.since_hours,
        limit: args.limit,
      });
      if (result.error) {
        return { error: result.error };
      }
      return {
        since: result.data?.since,
        sinceHours: result.data?.sinceHours,
        clusters: result.data?.clusters.map(c => {
          // "Escalating" = recent rate > 5x baseline AND ≥ 1 fail / 5 min
          const escalating = Number(c.recentRatePerMin) >= 0.5 &&
            (Number(c.baselineRatePerMin) === 0
              ? Number(c.recentRatePerMin) >= 0.5
              : Number(c.recentRatePerMin) > Number(c.baselineRatePerMin) * 5);
          return {
            fingerprint: c.fingerprint,
            count: c.count,
            affectedEventCount: c.affectedEventCount,
            firstSeen: c.firstSeen,
            lastSeen: c.lastSeen,
            sampleDeliveryId: c.sampleDeliveryId,
            routeName: c.routeName,
            destinationName: c.destinationName,
            responseStatus: c.responseStatus,
            errorMessageExcerpt: c.errorMessageExcerpt,
            rcaCategory: c.rcaCategory,
            recentRatePerMin: Number(c.recentRatePerMin),
            baselineRatePerMin: Number(c.baselineRatePerMin),
            escalating,
          };
        }),
      };
    },
  },
  {
    name: 'hookbase_replay_cluster',
    description:
      'Replay every failed delivery matching a cluster fingerprint with one round trip. ' +
      'Same override shape as hookbase_replay_with_edit. Use this after diagnosing a cluster with hookbase_list_delivery_clusters ' +
      'and probing the fix on a single delivery with hookbase_replay_with_edit. ' +
      'persist_transform requires every delivery in the cluster to share a single route. ' +
      'A destination_override into a bridge destination, or a transform_override when any delivery in the cluster ' +
      'goes to a bridge, needs the events:send permission.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    routes: ['POST /delivery-clusters/:id/replay-all'],
    inputSchema: z.object({
      fingerprint: z.string().describe('The cluster fingerprint hash returned by hookbase_list_delivery_clusters'),
      destination_override: z.string().optional().describe(
        'Destination id or slug to send the replays to instead of each route\'s normal destination. Must belong to the same organization, and can\'t be a shadow destination (400 SHADOW_DESTINATION_NOT_ALLOWED): a replay sends the stored payload unscrubbed.',
      ),
      transform_override: z.object({
        code: z.string().describe('The new transform code (JSONata or JavaScript). Max 64KB.'),
        type: z.enum(['jsonata', 'javascript']).optional().describe('Transform language (default: each route\'s current type)'),
        input_format: z.string().optional().describe(FORMAT_DESCRIPTION.input),
        output_format: z.string().optional().describe(FORMAT_DESCRIPTION.output),
      }).optional().describe('One-shot transform applied to these replays only, unless persist_transform=true'),
      headers_override: boundedRecord(z.string()).optional().describe(HEADERS_OVERRIDE_DESCRIPTION),
      persist_transform: z.boolean().optional().describe(
        'When true and transform_override is set, the new code is saved to the route\'s transform after the replays. ' +
        'Every delivery in the cluster must share one route, and that route must already have a transform attached.',
      ),
      limit: z.number().int().min(1).max(2000).optional().describe('Max cluster deliveries to replay (default 500, hard cap 2000)'),
    }).strict(),
    handler: async (args: {
      fingerprint: string;
      destination_override?: string;
      transform_override?: { code: string; type?: string; input_format?: string; output_format?: string };
      headers_override?: Record<string, string>;
      persist_transform?: boolean;
      limit?: number;
    }) => {
      const transformOverride = args.transform_override ? {
        code: args.transform_override.code,
        type: args.transform_override.type,
        inputFormat: args.transform_override.input_format,
        outputFormat: args.transform_override.output_format,
      } : undefined;
      const result = await api.replayDeliveryCluster(args.fingerprint, {
        destinationOverride: args.destination_override,
        transformOverride,
        headersOverride: args.headers_override,
        persistTransform: args.persist_transform,
        limit: args.limit,
      });
      if (result.error) {
        return { error: result.error };
      }
      return result.data;
    },
  },
];
