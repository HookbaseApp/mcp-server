/**
 * Transform tools for MCP server
 */

import { z, boundedRecord } from '../lib/zod.js';
import * as api from '../lib/api.js';

const transformTypeEnum = z.enum(['jsonata', 'javascript', 'typescript', 'liquid', 'xslt', 'jmespath', 'jsonlogic', 'jq']);
const contentFormatEnum = z.enum(['json', 'xml', 'text']);

/**
 * The request headers a transform can see (api ingest/tracked-headers.ts TRACKED_HEADERS): ingest
 * stores only these, and POST /transforms/test drops any other name (transforms/inboundHeaders.ts).
 */
export const TRANSFORM_HEADER_NAMES = ['content-type', 'user-agent', 'x-github-event', 'x-gitlab-event', 'stripe-signature', 'x-hookbase-hop'] as const;

/** The most headers POST /transforms/test takes (TEST_HEADERS_MAX_ENTRIES). */
const TEST_HEADERS_MAX = 100;

const HEADER_NAME_LIST = TRANSFORM_HEADER_NAMES.slice(0, -1).join(', ') + ' and ' + TRANSFORM_HEADER_NAMES[TRANSFORM_HEADER_NAMES.length - 1];

// How each engine reads them, as the API's transform catalog (api transforms/catalog.ts) words it.
const TRANSFORM_HEADERS_READ = 'JavaScript, TypeScript and Liquid read them as headers (headers[\'x-github-event\']), '
  + 'jq as $headers ($headers["x-github-event"]), and JSONata as $headers ($headers.`x-github-event` or $lookup($headers, \'x-github-event\'); '
  + 'not $headers["x-github-event"], which filters and returns the whole object). JMESPath, JSON Logic and XSLT see the payload only.';

const CODE_DESCRIPTION = 'Transform expression / source. JSONata is the default. '
  + 'At delivery a route\'s transform also gets eventId, sourceId ($eventId, $sourceId in JSONata and jq) and the event\'s request headers, '
  + 'with lowercase names: only ' + HEADER_NAME_LIST + ', when the sender sent them '
  + '(storage destinations, shadow copies, fixtures and outbound subscriptions pass no headers). ' + TRANSFORM_HEADERS_READ;

const TEST_HEADERS_DESCRIPTION = 'Request headers for the test, header name to string value, at most ' + TEST_HEADERS_MAX + '. '
  + 'Only ' + HEADER_NAME_LIST + ' reach the transform, with names lowercased: they are the only headers a delivery\'s transform sees. '
  + 'Any other name is dropped and listed in the reply\'s droppedHeaders. ' + TRANSFORM_HEADERS_READ;

export const transformTools = [
  {
    name: 'hookbase_list_transforms',
    description: 'List transform definitions. Transforms reshape an event payload before delivery (JSONata, JavaScript, TypeScript, Liquid, XSLT, JMESPath, JSON Logic, or jq; jq may be unavailable on servers without transform isolation).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /transforms'],
    inputSchema: z.object({
      page: z.number().optional(),
      page_size: z.number().optional(),
    }).strict(),
    handler: async (args: { page?: number; page_size?: number }) => {
      const result = await api.getTransforms({ page: args.page, pageSize: args.page_size });
      if (result.error) return { error: result.error };
      return { transforms: result.data?.transforms, pagination: result.data?.pagination };
    },
  },
  {
    name: 'hookbase_get_transform',
    description: 'Get a transform definition including its source code, language, and input/output formats.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /transforms/:id'],
    inputSchema: z.object({
      transform_id: z.string().describe('Transform ID or slug'),
    }).strict(),
    handler: async (args: { transform_id: string }) => {
      const result = await api.getTransform(args.transform_id);
      if (result.error) return { error: result.error };
      return { transform: result.data?.transform };
    },
  },
  {
    name: 'hookbase_create_transform',
    description: 'Create a transform that reshapes payloads. The code is validated server-side before being saved. Requires the "transforms" feature on the org plan.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    routes: ['POST /transforms'],
    inputSchema: z.object({
      name: z.string(),
      slug: z.string().optional(),
      description: z.string().optional(),
      code: z.string().describe(CODE_DESCRIPTION),
      transform_type: transformTypeEnum.optional().describe('Default: jsonata. One of jsonata, javascript, typescript, liquid, xslt, jmespath, jsonlogic, jq (jq errors with TRANSFORM_ENGINE_UNAVAILABLE if the server lacks transform isolation)'),
      input_format: contentFormatEnum.optional().describe('Default: json'),
      output_format: contentFormatEnum.optional().describe('Default: json'),
    }).strict(),
    handler: async (args: {
      name: string;
      slug?: string;
      description?: string;
      code: string;
      transform_type?: api.TransformType;
      input_format?: api.ContentFormat;
      output_format?: api.ContentFormat;
    }) => {
      const result = await api.createTransform({
        name: args.name,
        slug: args.slug,
        description: args.description,
        code: args.code,
        transformType: args.transform_type,
        inputFormat: args.input_format,
        outputFormat: args.output_format,
      });
      if (result.error) return { error: result.error };
      return { message: 'Transform created', transform: result.data?.transform };
    },
  },
  {
    name: 'hookbase_update_transform',
    description: 'Update a transform. If `code` changes it is re-validated server-side.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    routes: ['PATCH /transforms/:id'],
    inputSchema: z.object({
      transform_id: z.string(),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      code: z.string().optional(),
      transform_type: transformTypeEnum.optional(),
      input_format: contentFormatEnum.optional(),
      output_format: contentFormatEnum.optional(),
      is_active: z.boolean().optional(),
    }).strict(),
    handler: async (args: {
      transform_id: string;
      name?: string;
      description?: string | null;
      code?: string;
      transform_type?: api.TransformType;
      input_format?: api.ContentFormat;
      output_format?: api.ContentFormat;
      is_active?: boolean;
    }) => {
      const result = await api.updateTransform(args.transform_id, {
        name: args.name,
        description: args.description,
        code: args.code,
        transformType: args.transform_type,
        inputFormat: args.input_format,
        outputFormat: args.output_format,
        isActive: args.is_active,
      });
      if (result.error) return { error: result.error };
      return { message: 'Transform updated' };
    },
  },
  {
    name: 'hookbase_delete_transform',
    description: 'Delete a transform. Refused (409, code RESOURCE_IN_USE) while any route or outbound subscription uses it; the error says how many of each. Point them at another transform (or none), or delete them, first.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    routes: ['DELETE /transforms/:id'],
    inputSchema: z.object({
      transform_id: z.string(),
    }).strict(),
    handler: async (args: { transform_id: string }) => {
      const result = await api.deleteTransform(args.transform_id);
      if (result.error) return api.toolError(result);
      return { message: 'Transform deleted' };
    },
  },
  {
    name: 'hookbase_test_transform',
    description: 'Run a transform expression against a sample payload without saving. Useful for iterating on JSONata/JS/TS/Liquid/XSLT/JMESPath/JSON Logic/jq code. Pass headers to test code that reads request headers; eventId and sourceId are "test". Returns {success, result, contentType}, or {success: false, error}; droppedHeaders lists header names that were left out.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['POST /transforms/test'],
    inputSchema: z.object({
      code: z.string(),
      payload: z.unknown().optional().describe('Sample payload (object/string depending on input_format)'),
      transform_type: transformTypeEnum.optional(),
      input_format: contentFormatEnum.optional(),
      output_format: contentFormatEnum.optional(),
      headers: boundedRecord(z.string(), TEST_HEADERS_MAX).optional().describe(TEST_HEADERS_DESCRIPTION),
    }).strict(),
    handler: async (args: {
      code: string;
      payload: unknown;
      transform_type?: api.TransformType;
      input_format?: api.ContentFormat;
      output_format?: api.ContentFormat;
      headers?: Record<string, string>;
    }) => {
      const result = await api.testTransform({
        code: args.code,
        payload: args.payload,
        transformType: args.transform_type,
        inputFormat: args.input_format,
        outputFormat: args.output_format,
        headers: args.headers,
      });
      // With code (and retryAfter), so TEST_PAYLOAD_TOO_LARGE and RATE_LIMITED are machine-readable.
      if (result.error) return api.toolError(result);
      // The API's body as sent: a failed run is a 200 with success false, error and maybe code
      // (INVALID_HEADERS...), and droppedHeaders names the headers the transform didn't get.
      return result.data;
    },
  },
];
