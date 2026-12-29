/**
 * API client for Hookbase
 * Adapted from CLI for MCP server use
 */

import { getConfig } from './config.js';
import { currentContext } from './context.js';

export interface ApiResponse<T> {
  data?: T;
  error?: string;
  status: number;
  // Copied from an error body when the API sends them. code is machine-readable (RATE_LIMITED,
  // CONNECTION_CONFLICT, RECONCILE_REFUSED...), reason says why a request was refused (a refused
  // recovery run's 409), and retryAfter is how many seconds to wait (429). A tool returns them
  // next to `error` with toolError().
  code?: string;
  reason?: string;
  retryAfter?: number;
  // What was wrong with the input when `error` alone doesn't say: a zod refusal is
  // {error: "Invalid input", details: {formErrors, fieldErrors}}, with the reason only in fieldErrors.
  details?: string | Record<string, unknown>;
}

type ErrorFields = Pick<ApiResponse<unknown>, 'code' | 'reason' | 'retryAfter' | 'details'>;

function errorFields(body: unknown): ErrorFields {
  if (!body || typeof body !== 'object') return {};
  const { code, reason, retryAfter, details } = body as Record<string, unknown>;
  return {
    ...(typeof code === 'string' && code ? { code } : {}),
    ...(typeof reason === 'string' && reason ? { reason } : {}),
    ...(typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? { retryAfter } : {}),
    ...((typeof details === 'string' && details) || (details && typeof details === 'object' && !Array.isArray(details))
      ? { details: details as string | Record<string, unknown> }
      : {}),
  };
}

/** A failed call as a tool result: the error text, plus code, reason, retryAfter and details when the API sent them. */
export function toolError(result: ApiResponse<unknown>): { error: string } & ErrorFields {
  return {
    error: result.error ?? 'Request failed',
    ...errorFields(result),
  };
}

/**
 * Make an API request to Hookbase
 */
async function request<T>(
  method: string,
  path: string,
  body?: Record<string, unknown>
): Promise<ApiResponse<T>> {
  const config = getConfig();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${config.apiKey}`,
  };

  // A host running the tools in-process supplies its own fetch (see context.ts).
  const send = currentContext()?.fetch ?? fetch;

  try {
    const response = await send(`${config.apiUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    const data = await response.json() as Record<string, unknown>;

    if (!response.ok) {
      return {
        error: (data.error as string) || (data.message as string) || 'Request failed',
        status: response.status,
        ...errorFields(data),
      };
    }

    return { data: data as T, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

/**
 * Get organization-scoped API path
 */
function orgPath(path: string): string {
  const config = getConfig();
  return `/api/organizations/${encodeURIComponent(config.orgId)}${path}`;
}

// Page-numbered lists (sources, destinations, routes): page >= 1 (default 1), pageSize 1..100
// (default 20). The API clamps both, so an omitted value gets the default.
export interface PagePagination {
  total: number;
  page: number;
  pageSize: number;
}

export interface PageOptions {
  page?: number;
  pageSize?: number;
}

function pageQuery(options?: PageOptions): string {
  const params = new URLSearchParams();
  if (options?.page) params.set('page', String(options.page));
  if (options?.pageSize) params.set('pageSize', String(options.pageSize));
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

// ============================================================================
// Sources
// ============================================================================

// How a source's requests are checked (api migration 0154). 'signature' is the provider's scheme;
// the others compare signingSecret, used as a static credential, with one request header:
// bearer: `Authorization: Bearer <secret>`; basic: `Authorization: Basic <secret>` (the secret is
// stored as base64 of username:password); header: `<verificationHeader>: <secret>`.
export const SOURCE_VERIFICATION_METHODS = ['signature', 'bearer', 'basic', 'header'] as const;
export type SourceVerificationMethod = (typeof SOURCE_VERIFICATION_METHODS)[number];

// Live API returns camelCase + real booleans. GET /:id masks the signing secret to
// hasSigningSecret/signingSecretLast4 and does NOT include event/route counts (only the list does);
// POST returns the full signingSecret once (null for built-in-key and secret-after-registration
// providers), plus verifyToken for Meta providers and the ingestUrl.
export interface Source {
  id: string;
  name: string;
  slug: string;
  provider: string | null;
  description?: string;
  isActive?: boolean;
  transientMode?: boolean;
  eventCount?: number;
  routeCount?: number;
  rejectInvalidSignatures?: boolean;
  rateLimitPerMinute?: number;
  hasSigningSecret?: boolean;
  signingSecretLast4?: string;
  signingSecret?: string | null;
  // No secret is stored and only the vendor can issue one (e.g. stripe before it's pasted; asana/notion until registration).
  awaitingSigningSecret?: boolean;
  // The provider signs with a key Hookbase already has (wise, aws-sns): verified with no secret.
  verifiesWithoutSecret?: boolean;
  // Create response only, Meta providers only.
  verifyToken?: string;
  // Create response only.
  ingestUrl?: string;
  // Verbs the ingest endpoint accepts; [] means any method.
  allowedMethods?: string[];
  // Provider-catalog entry id the source was created for (create-only); null when none was given.
  catalogProvider?: string | null;
  // Always present on API versions with header auth; absent before them (read as 'signature').
  verificationMethod?: SourceVerificationMethod;
  // The header a 'header' source reads its token from (lowercase); null for every other method.
  verificationHeader?: string | null;
  // List and detail only: the provider connection's summary, null when the source isn't connected.
  // Absent on API versions before connected sources.
  connection?: SourceConnectionSummary | null;
  createdAt?: string;
}

export async function getSources(options?: PageOptions): Promise<ApiResponse<{ sources: Source[]; pagination: PagePagination }>> {
  return request<{ sources: Source[]; pagination: PagePagination }>('GET', orgPath(`/sources${pageQuery(options)}`));
}

export async function getSource(sourceId: string): Promise<ApiResponse<{ source: Source }>> {
  return request<{ source: Source }>('GET', orgPath(`/sources/${encodeURIComponent(sourceId)}`));
}

export async function createSource(
  name: string,
  slug: string,
  provider?: string,
  options?: {
    description?: string;
    signingSecret?: string;
    verifyToken?: string;
    rejectInvalidSignatures?: boolean;
    rateLimitPerMinute?: number;
    transientMode?: boolean;
    allowedMethods?: string[];
    catalogProvider?: string;
    verificationMethod?: SourceVerificationMethod;
    verificationHeader?: string;
  }
): Promise<ApiResponse<{ source: Source }>> {
  const body: Record<string, unknown> = {
    name,
    slug,
    description: options?.description,
    signingSecret: options?.signingSecret,
    verifyToken: options?.verifyToken,
    rejectInvalidSignatures: options?.rejectInvalidSignatures,
    rateLimitPerMinute: options?.rateLimitPerMinute,
    transientMode: options?.transientMode,
    allowedMethods: options?.allowedMethods,
    // Left out when undefined (JSON.stringify drops it); the API answers an unknown id with a 400.
    catalogProvider: options?.catalogProvider,
    // Left out when undefined too, so an API without header auth still takes a plain create.
    verificationMethod: options?.verificationMethod,
    verificationHeader: options?.verificationHeader,
  };

  if (provider && provider.length > 0) {
    body.provider = provider;
  }

  return request<{ source: Source }>('POST', orgPath('/sources'), body);
}

export async function updateSource(
  sourceId: string,
  data: {
    name?: string;
    provider?: string | null;
    description?: string;
    isActive?: boolean;
    // null clears the secret; for verifyToken, '' or null regenerates it.
    signingSecret?: string | null;
    verifyToken?: string | null;
    rejectInvalidSignatures?: boolean;
    rateLimitPerMinute?: number;
    transientMode?: boolean;
    allowedMethods?: string[];
    verificationMethod?: SourceVerificationMethod;
    // null clears it (only valid when the method is not 'header').
    verificationHeader?: string | null;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  // PATCH answers {success: true} only, not the updated source.
  return request<{ success: boolean }>('PATCH', orgPath(`/sources/${encodeURIComponent(sourceId)}`), data);
}

export async function deleteSource(sourceId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/sources/${encodeURIComponent(sourceId)}`));
}

// Unlike rotateWebhookEndpointSecret, sources have no grace period - the old secret stops
// verifying immediately.
export async function rotateSourceSecret(sourceId: string): Promise<ApiResponse<{ signingSecret: string }>> {
  return request<{ signingSecret: string }>('POST', orgPath(`/sources/${encodeURIComponent(sourceId)}/rotate-secret`));
}

// 404 when the source has no stored secret.
export async function revealSourceSecret(sourceId: string): Promise<ApiResponse<{ signingSecret: string | null }>> {
  return request<{ signingSecret: string | null }>('GET', orgPath(`/sources/${encodeURIComponent(sourceId)}/reveal-secret`));
}

// Meta providers only; 400 for any other provider.
export async function getSourceVerifyToken(sourceId: string): Promise<ApiResponse<{ verifyToken: string }>> {
  return request<{ verifyToken: string }>('GET', orgPath(`/sources/${encodeURIComponent(sourceId)}/verify-token`));
}

export async function rotateSourceVerifyToken(sourceId: string): Promise<ApiResponse<{ verifyToken: string }>> {
  return request<{ verifyToken: string }>('POST', orgPath(`/sources/${encodeURIComponent(sourceId)}/rotate-verify-token`));
}

// A verification token the vendor (Notion) delivered to the ingest URL; 404 when none is waiting.
export interface SourcePendingVerification {
  provider: string;
  token: string;
  receivedAt: string;
  clientIp: string | null;
}

export async function getSourcePendingVerification(sourceId: string): Promise<ApiResponse<SourcePendingVerification>> {
  return request<SourcePendingVerification>('GET', orgPath(`/sources/${encodeURIComponent(sourceId)}/pending-verification`));
}

export async function adoptSourcePendingVerification(sourceId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('POST', orgPath(`/sources/${encodeURIComponent(sourceId)}/pending-verification/adopt`));
}

// ============================================================================
// Source connections (connected sources)
// ============================================================================

// A source connected to Stripe, GitHub or Paddle: Hookbase registered the provider's webhook with a
// provider API key and recovers events the provider failed to deliver. Connecting and replacing the
// key (PUT, and PATCH with `credential`) take that key, so this client has no call for them: a
// provider key must never pass through a model's context. Enum-like fields stay plain strings so a
// value added later reads through.

export interface SourceConnectionSummary {
  provider: string;
  status: string;
  environment: string;
  reconcileEnabled: boolean;
}

export interface RecoveryRun {
  startedAt?: string;
  finishedAt?: string;
  found?: number;
  alreadyReceived?: number;
  recovered?: number;
  requested?: number;
  gaveUp?: number;
  behind?: boolean;
  stoppedReason?: string;
  droppedBefore?: string;
}

export interface SourceConnection {
  id: string;
  provider: string;
  environment: string;
  // pending | active | error | credential_invalid
  status: string;
  // The key's prefix and last 4 characters; the key itself is never returned.
  credentialHint: string;
  credentialExpiresAt?: string | null;
  accountLabel?: string | null;
  remoteId?: string | null;
  events?: string[];
  priorSourceSettings?: Record<string, unknown> | null;
  githubTarget?: { kind: string; owner?: string; repo?: string; org?: string } | null;
  reconcileEnabled: boolean;
  running?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastRun?: RecoveryRun | null;
  lastError?: string | null;
  consecutiveFailures?: number;
  recoveredTotal?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface RecoveryItem {
  providerEventId: string;
  // self_ingest | redelivery | replay
  method: string;
  // pending | recovered | gave_up
  status: string;
  attempts: number;
  providerRef: string | null;
  eventId: string | null;
  firstSeenAt: string;
  lastAttemptAt: string | null;
  recoveredAt: string | null;
}

export const RECOVERY_ITEM_STATUSES = ['pending', 'recovered', 'gave_up'] as const;

export interface DisconnectSourceResult {
  success: boolean;
  remoteRemoved: boolean;
  retrying: boolean;
  message: string | null;
}

// The id or slug is encoded so it stays one path segment.
function connectionPath(sourceId: string, rest = ''): string {
  return orgPath(`/sources/${encodeURIComponent(sourceId)}/connection${rest}`);
}

// {connection: null} when the source isn't connected.
export async function getSourceConnection(sourceId: string): Promise<ApiResponse<{ connection: SourceConnection | null }>> {
  return request<{ connection: SourceConnection | null }>('GET', connectionPath(sourceId));
}

// Sends reconcileEnabled and nothing else: the same PATCH also takes a replacement provider key,
// which this client never sends. Turning recovery on needs a Pro or Business plan (403).
export async function setSourceRecovery(sourceId: string, reconcileEnabled: boolean): Promise<ApiResponse<{ connection: SourceConnection }>> {
  return request<{ connection: SourceConnection }>('PATCH', connectionPath(sourceId), { reconcileEnabled });
}

export async function disconnectSource(sourceId: string): Promise<ApiResponse<DisconnectSourceResult>> {
  return request<DisconnectSourceResult>('DELETE', connectionPath(sourceId));
}

// 202 {queued: true}. A refusal is a 409 with code RECONCILE_REFUSED and a reason.
export async function runSourceRecovery(sourceId: string): Promise<ApiResponse<{ queued: boolean }>> {
  return request<{ queued: boolean }>('POST', connectionPath(sourceId, '/reconcile'));
}

// Newest first; limit 1..100 (the API defaults to 50).
export async function listSourceRecoveryItems(
  sourceId: string,
  options?: { status?: string; limit?: number },
): Promise<ApiResponse<{ items: RecoveryItem[] }>> {
  const params = new URLSearchParams();
  if (options?.status) params.set('status', options.status);
  if (options?.limit) params.set('limit', String(options.limit));
  const qs = params.toString();
  return request<{ items: RecoveryItem[] }>('GET', connectionPath(sourceId, `/items${qs ? `?${qs}` : ''}`));
}

// Schema drift baseline (Pro and Business: 403 otherwise). The schemas are JSON Schema-like
// ({type, properties, required, items, format}); inferredSchema is null until the hourly sampler
// has run for the source. baselineSource is 'declared' when an active route has a schema.
export interface SourceSchemaBaseline {
  source: { id: string; name: string };
  baselineSource: 'declared' | 'inferred';
  inferredSchema: unknown;
  declaredSchema: unknown;
  declaredSchemaId: string | null;
  declaredSchemaName: string | null;
  sampleSize: number;
  lastRefreshedAt: string | null;
  lastDriftAt: string | null;
  driftEnabled: boolean;
}

// The route takes the source's id only (it compares a UUID column with it): resolve a slug first.
export async function getSourceSchemaBaseline(sourceId: string): Promise<ApiResponse<SourceSchemaBaseline>> {
  return request<SourceSchemaBaseline>('GET', orgPath(`/sources/${encodeURIComponent(sourceId)}/schema-baseline`));
}

// ============================================================================
// Provider catalog (public, no auth)
// ============================================================================

// Which side produces the credential a source stores; see hookbase_get_provider's description.
// 'either': the vendor issues one and also takes one typed in (handled like 'operator' by the API).
export type ProviderSecretSource = 'provider' | 'operator' | 'either' | 'public_key' | 'built_in' | 'none';

export interface ProviderSignatureSummary {
  supported: boolean;
  kind?: 'hmac' | 'shared_secret' | 'bespoke' | 'asymmetric';
  secretSource: ProviderSecretSource;
  secretLabel: string;
  secretPlaceholder?: string;
  secretAfterRegistration?: boolean;
}

export interface ProviderSignatureVerification extends ProviderSignatureSummary {
  algorithm: string;
  headerName: string;
  secretLocationHint: string;
  secretInstruction: string;
  secretFormat?: 'whsec' | 'basic_auth';
  verifyToken?: { label: string; instruction: string };
}

export interface ProviderCatalogSummary {
  id: string;
  name: string;
  category: string;
  description: string;
  icon?: string;
  eventTypeCount: number;
  // The value to pass as a source's `provider`; can differ from the catalog id.
  hookbaseProvider: string;
  hasSignatureVerification: boolean;
  hasIpRanges: boolean;
  // Newer API versions only; absent on older deployments (fall back to the detail call).
  signatureVerification?: ProviderSignatureSummary | null;
}

export interface ProviderCatalogEntry {
  id: string;
  name: string;
  category: string;
  description: string;
  website?: string;
  docsUrl?: string;
  icon?: string;
  hookbaseProvider: string;
  signatureVerification: ProviderSignatureVerification | null;
  eventTypes: { type: string; description: string }[];
  samplePayloads?: Record<string, unknown>;
  ipRanges: string[] | null;
  setupGuide: string[];
}

export async function listProviders(params?: {
  category?: string;
  search?: string;
}): Promise<ApiResponse<{ providers: ProviderCatalogSummary[]; categories: string[]; total: number }>> {
  const qs = new URLSearchParams();
  if (params?.category) qs.set('category', params.category);
  if (params?.search) qs.set('search', params.search);
  const query = qs.toString();
  return request('GET', `/api/catalog/providers${query ? `?${query}` : ''}`);
}

export async function getProvider(providerId: string): Promise<ApiResponse<{ provider: ProviderCatalogEntry }>> {
  return request('GET', `/api/catalog/providers/${encodeURIComponent(providerId)}`);
}

// ============================================================================
// Destinations
// ============================================================================

// Live API returns camelCase + real booleans. fn_dest_list exposes routeCount/successCount/failureCount
// (no total deliveryCount); fn_dest_get exposes none of the counts. GET may return fieldMapping as a raw
// JSON string (a handler re-parse targets the wrong key), hence the string union.
//
// Throttle asymmetry: GET (single + list) returns FLAT throttleMode/throttleRateLimit/throttleRateUnit/
// throttleMaxConcurrency/throttleQueueLimit fields (fn_dest_get/fn_dest_list rows spread as-is — see
// api/src/routes/destinations.ts DestRow), NOT a nested `throttle` object. Only the /export endpoint
// nests them. POST/PATCH request bodies, by contrast, take a nested `throttle: {...}` object (see
// ThrottleConfig below and createDestinationSchema in the API). Replaced the old flat
// `rateLimitPerMinute` field, which the API no longer has.
export const DESTINATION_TYPES = [
  'http', 'sqs', 'eventbridge', 'servicebus', 'pubsub', 'oci_queue', 's3', 'r2', 'gcs', 'azure_blob', 'bridge',
] as const;
export type DestinationType = typeof DESTINATION_TYPES[number];

// Shadow traffic (API migration 0153): a destination is live (the default) or shadow, fixed at
// creation. A route's mode is its destination's purpose. Absent on API versions before shadow
// traffic, where every destination is live.
export const DESTINATION_PURPOSES = ['live', 'shadow'] as const;
export type DestinationPurpose = typeof DESTINATION_PURPOSES[number];

export interface Destination {
  id: string;
  name: string;
  slug: string;
  type?: DestinationType;
  // "" for every type but http.
  url: string;
  method: string;
  headers?: Record<string, string>;
  authType?: 'none' | 'basic' | 'bearer' | 'api_key' | 'custom_header';
  authConfig?: Record<string, string>;
  timeoutMs?: number;
  throttleMode?: 'off' | 'rate' | 'concurrency';
  throttleRateLimit?: number | null;
  throttleRateUnit?: 'second' | 'minute' | 'hour' | null;
  throttleMaxConcurrency?: number | null;
  throttleQueueLimit?: number | null;
  mockEnabled?: boolean;
  isActive?: boolean;
  config?: Record<string, unknown>;
  fieldMapping?: Array<{ source: string; target: string; type: string; default?: string }> | string;
  successCount?: number;
  failureCount?: number;
  routeCount?: number;
  // Whether the destination signs its deliveries (http only). GET never returns the secret itself.
  hasSigningSecret?: boolean;
  // POST response only: the http signing secret, shown this once (null for every other type).
  signingSecret?: string | null;
  // 'live' or 'shadow'; list, GET and POST. Never changes after creation.
  purpose?: DestinationPurpose;
  createdAt?: string;
}

// Shape of the nested `throttle` object accepted by POST /destinations and PATCH /destinations/:id.
// rateLimit+rateUnit are required when mode is 'rate'; maxConcurrency is required when mode is
// 'concurrency'; queueLimit is optional in both. Mirrors createDestinationSchema in the API.
export interface ThrottleConfig {
  mode: 'off' | 'rate' | 'concurrency';
  rateLimit?: number | null;
  rateUnit?: 'second' | 'minute' | 'hour' | null;
  maxConcurrency?: number | null;
  queueLimit?: number | null;
}

export async function getDestinations(options?: PageOptions): Promise<ApiResponse<{ destinations: Destination[]; pagination: PagePagination }>> {
  return request<{ destinations: Destination[]; pagination: PagePagination }>('GET', orgPath(`/destinations${pageQuery(options)}`));
}

export async function getDestination(destId: string): Promise<ApiResponse<{ destination: Destination }>> {
  return request<{ destination: Destination }>('GET', orgPath(`/destinations/${encodeURIComponent(destId)}`));
}

export async function createDestination(data: {
  name: string;
  slug?: string;
  type?: DestinationType;
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  authType?: 'none' | 'basic' | 'bearer' | 'api_key' | 'custom_header';
  authConfig?: Record<string, string>;
  timeoutMs?: number;
  throttle?: ThrottleConfig | null;
  config?: Record<string, unknown>;
  fieldMapping?: Array<{ source: string; target: string; type: string; default?: string }>;
  useStaticIp?: boolean;
  batchSize?: number;
  batchWindowSeconds?: number;
  purpose?: DestinationPurpose;
}): Promise<ApiResponse<{ destination: Destination }>> {
  const slug = data.slug || data.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const destType = data.type || 'http';

  return request<{ destination: Destination }>('POST', orgPath('/destinations'), {
    name: data.name,
    slug: slug,
    type: destType,
    url: data.url,
    method: data.method || (destType === 'http' ? 'POST' : undefined),
    headers: data.headers,
    authType: data.authType || (destType === 'http' ? 'none' : undefined),
    authConfig: data.authConfig,
    timeoutMs: data.timeoutMs || 30000,
    throttle: data.throttle,
    config: data.config,
    fieldMapping: data.fieldMapping,
    useStaticIp: data.useStaticIp,
    batchSize: data.batchSize,
    batchWindowSeconds: data.batchWindowSeconds,
    // Left out when undefined: the API then creates a live destination.
    purpose: data.purpose,
  });
}

export async function updateDestination(
  destId: string,
  data: {
    name?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    authType?: string;
    authConfig?: Record<string, string>;
    timeoutMs?: number;
    throttle?: ThrottleConfig | null;
    isActive?: boolean;
    config?: Record<string, unknown>;
    fieldMapping?: Array<{ source: string; target: string; type: string; default?: string }>;
    useStaticIp?: boolean;
    batchSize?: number;
    batchWindowSeconds?: number;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  // PATCH answers {success: true} only, not the updated destination. purpose is never sent: it
  // can't change (409 PURPOSE_IMMUTABLE).
  return request<{ success: boolean }>('PATCH', orgPath(`/destinations/${encodeURIComponent(destId)}`), data);
}

export async function deleteDestination(destId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/destinations/${encodeURIComponent(destId)}`));
}

// previousSecretExpiresAt is set only while a rotation's grace period is running.
export interface DestinationSigningSecret {
  signingSecret: string;
  previousSecretExpiresAt: string | null;
}

// http destinations only (400 otherwise); 404 when none has been issued yet. Audit-logged.
export async function revealDestinationSecret(destId: string): Promise<ApiResponse<DestinationSigningSecret>> {
  return request<DestinationSigningSecret>('GET', orgPath(`/destinations/${encodeURIComponent(destId)}/reveal-secret`));
}

// Without gracePeriodSeconds the API keeps the old secret for 3600s; 0 drops it at once. During the
// grace period deliveries carry both signatures. The body is sent only when a value is given.
export async function rotateDestinationSecret(
  destId: string,
  gracePeriodSeconds?: number,
): Promise<ApiResponse<DestinationSigningSecret>> {
  return request<DestinationSigningSecret>(
    'POST',
    orgPath(`/destinations/${encodeURIComponent(destId)}/rotate-secret`),
    gracePeriodSeconds !== undefined ? { gracePeriodSeconds } : undefined,
  );
}

// An http destination's test sends a request (status, latencyMs, responseBody); a bridge's is a dry
// run (dryRun, eventType, eventTypeExists, matchingEndpoints) that takes an optional sample payload.
export interface DestinationTestResult {
  success: boolean;
  status?: number;
  latencyMs?: number;
  responseBody?: string;
  error?: string;
  dryRun?: boolean;
  eventType?: string | null;
  eventTypeExists?: boolean;
  matchingEndpoints?: number;
}

export async function testDestination(
  destId: string,
  payload?: Record<string, unknown>,
): Promise<ApiResponse<DestinationTestResult>> {
  return request<DestinationTestResult>(
    'POST',
    orgPath(`/destinations/${encodeURIComponent(destId)}/test`),
    payload === undefined ? undefined : { payload },
  );
}

// Webhook test fixtures (api services/fixtures, B5). The fake kinds a `scrub` path can force.
export const FIXTURE_FAKE_KINDS = [
  'secret', 'email', 'phone', 'name', 'handle', 'street', 'city', 'postal', 'ip', 'dob', 'gov_id', 'card',
] as const;

/** The body of POST /destinations/:destId/fixtures. Omitted fields take the API's defaults. */
export interface FixturesRequest {
  mode?: 'events' | 'catalog';
  routeIds?: string[];
  eventTypes?: string[];
  eventIds?: string[];
  perType?: number;
  limit?: number;
  includeFailed?: boolean;
  scrub?: Array<{ path: string; kind?: string }>;
  providerId?: string;
}

export interface Fixture {
  origin: {
    kind: 'event' | 'catalog';
    eventId: string;
    eventType: string | null;
    receivedAt: string | null;
    deliveryStatus: string | null;
    source: { id: string; slug: string; name: string };
    route: { id: string; name: string | null };
    catalog: { providerId: string; eventType: string } | null;
  };
  request: {
    method: string;
    path: string;
    headers: Record<string, string>;
    omittedHeaders: Array<{ name: string; from: 'headers' | 'auth' }>;
    bodyEncoding: 'none' | 'json' | 'text';
    body: unknown;
  };
  scrub: { version: number; fields: Array<{ path: string; kind: string; by: string; count: number }>; kept: string[]; warnings: string[] };
}

export interface FixturesResponse {
  destination: { id: string; slug: string; name: string; method: string | null; path: string };
  mode: 'events' | 'catalog';
  scrubVersion: number;
  fixtures: Fixture[];
  skipped: Array<{ eventId: string | null; routeId: string; eventType: string | null; reason: string; detail?: string }>;
  skippedOmitted: number;
  pending: Array<{ eventId: string; routeId: string; eventType: string | null }>;
  scanned: number;
  notFound: string[];
}

/** Scrubbed fixtures for an HTTP destination (id or slug). Changes nothing but an audit entry. */
export async function pullDestinationFixtures(destRef: string, body: FixturesRequest): Promise<ApiResponse<FixturesResponse>> {
  return request<FixturesResponse>(
    'POST',
    orgPath(`/destinations/${encodeURIComponent(destRef)}/fixtures`),
    body as Record<string, unknown>,
  );
}

// ============================================================================
// Routes
// ============================================================================

// The live API (PostgreSQL via callFunction) returns camelCase keys and real JS booleans.
// The list handler remaps destName->destinationName, but the GET /:id handler spreads the raw
// fn_route_get row, so a single-route fetch exposes destName/destSlug (not destinationName).
export interface Route {
  id: string;
  name: string;
  sourceId: string;
  destinationId: string;
  sourceName?: string;
  destinationName?: string;
  destName?: string;
  filterId?: string;
  transformId?: string;
  schemaId?: string;
  priority: number;
  isActive: boolean;
  /** While the circuit is open, hold deliveries (true, the default) or dead-letter them. List and GET. */
  holdOnCircuitOpen?: boolean;
  /** Held deliveries on this route, counted to 10,000 (heldCountCapped: more). GET /routes/:id only. */
  heldCount?: number;
  heldCountCapped?: boolean;
  /** Read-only: the destination's purpose. List, GET and POST; absent before shadow traffic. */
  mode?: DestinationPurpose;
  /** A shadow route's share of matching events copied (0.0001..1); null for a live route. */
  sampleRate?: number | null;
  createdAt?: string;
}

export interface FilterCondition {
  field: string;
  operator: 'equals' | 'not_equals' | 'contains' | 'starts_with' | 'ends_with' | 'exists' | 'not_exists' | 'greater_than' | 'less_than' | 'regex';
  value?: string;
}

export async function getRoutes(options?: PageOptions): Promise<ApiResponse<{ routes: Route[]; pagination: PagePagination }>> {
  return request<{ routes: Route[]; pagination: PagePagination }>('GET', orgPath(`/routes${pageQuery(options)}`));
}

export async function getRoute(routeId: string): Promise<ApiResponse<{ route: Route }>> {
  return request<{ route: Route }>('GET', orgPath(`/routes/${encodeURIComponent(routeId)}`));
}

export async function createRoute(data: {
  name: string;
  sourceId: string;
  destinationId: string;
  filterId?: string;
  filterConditions?: { logic: 'AND' | 'OR'; conditions: FilterCondition[] };
  transformId?: string;
  schemaId?: string;
  priority?: number;
  isActive?: boolean;
  holdOnCircuitOpen?: boolean;
  sampleRate?: number;
  mode?: DestinationPurpose;
}): Promise<ApiResponse<{ route: Route }>> {
  return request<{ route: Route }>('POST', orgPath('/routes'), {
    name: data.name,
    sourceId: data.sourceId,
    destinationId: data.destinationId,
    filterId: data.filterId,
    filterConditions: data.filterConditions,
    transformId: data.transformId,
    schemaId: data.schemaId,
    priority: data.priority ?? 0,
    isActive: data.isActive ?? true,
    // Left out when undefined (JSON.stringify drops it); the API rejects null.
    holdOnCircuitOpen: data.holdOnCircuitOpen,
    // Both left out when undefined. A live route refuses any sampleRate (SAMPLE_RATE_NOT_ALLOWED);
    // mode only asserts the destination's purpose (ROUTE_MODE_MISMATCH when it differs).
    sampleRate: data.sampleRate,
    mode: data.mode,
  });
}

export async function updateRoute(
  routeId: string,
  data: {
    name?: string;
    sourceId?: string;
    destinationId?: string;
    filterId?: string | null;
    transformId?: string | null;
    priority?: number;
    isActive?: boolean;
    holdOnCircuitOpen?: boolean;
    sampleRate?: number;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  // PATCH answers {success: true} only, not the updated route.
  return request<{ success: boolean }>('PATCH', orgPath(`/routes/${encodeURIComponent(routeId)}`), data);
}

export async function deleteRoute(routeId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/routes/${encodeURIComponent(routeId)}`));
}

// One sampled copy to a shadow route's destination (GET /routes/:id/shadow-deliveries). Copies
// never create deliveries rows, so this log is the only record of them. reason is null for a copy
// that was delivered or is still sending; responseExcerpt is up to 2 KB of the receiver's body.
export interface ShadowDelivery {
  id: string;
  eventId: string;
  routeId: string;
  destinationId: string;
  // sending | delivered | failed | skipped, or unknown: a copy still sending an hour after its claim.
  status: string;
  reason: string | null;
  statusCode: number | null;
  latencyMs: number | null;
  error: string | null;
  responseExcerpt: string | null;
  scrubbedValues: number | null;
  createdAt: string;
  completedAt: string | null;
}

// Newest first, keyset-paged: nextCursor is null on the last page. limit 1..100 (default 50); the
// API clamps an out-of-range integer and answers a non-integer, or a cursor it didn't issue, with 400.
export async function listShadowDeliveries(
  routeId: string,
  options?: { limit?: number; cursor?: string },
): Promise<ApiResponse<{ shadowDeliveries: ShadowDelivery[]; nextCursor: string | null }>> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  const qs = params.toString();
  // The id is encoded so it stays one path segment.
  return request<{ shadowDeliveries: ShadowDelivery[]; nextCursor: string | null }>(
    'GET',
    orgPath(`/routes/${encodeURIComponent(routeId)}/shadow-deliveries${qs ? `?${qs}` : ''}`),
  );
}

// ============================================================================
// Events
// ============================================================================

// Live API returns camelCase. The list endpoint carries deliveryStats (not a flat delivery_count);
// the /:id detail endpoint puts `payload` and `deliveries` at the TOP LEVEL of the response (siblings
// of `event`) and returns headers as a raw JSON string. method/path/payloadSize are not returned.
export interface Event {
  id: string;
  sourceId: string;
  sourceName?: string;
  sourceSlug?: string;
  eventType?: string;
  headers?: Record<string, string> | string;
  signatureValid?: boolean;
  status?: 'delivered' | 'failed' | 'pending' | 'partial' | 'no_routes';
  deliveryStats?: { total: number; delivered: number; failed: number; pending: number } | null;
  receivedAt: string;
  // Detail only: set when connected-source recovery got the event here after the provider failed
  // to deliver it. Absent on API versions before connected sources.
  recovery?: EventRecovery | null;
  // Detail only: the source's mask_fields as stored, a JSON array of paths ('$.customer.email')
  // in a string. The payload GET /events/:id returns holds placeholders at those paths.
  maskFields?: string | string[] | null;
}

export interface EventRecovery {
  // self_ingest (Stripe) | redelivery (GitHub) | replay (Paddle)
  method: string;
  recoveredAt: string;
}

export async function getEvents(options?: {
  limit?: number;
  offset?: number;
  sourceId?: string;
  status?: string;
  eventType?: string;
  fromDate?: string;
  toDate?: string;
  search?: string;
}): Promise<ApiResponse<{ events: Event[]; total: number; hasMore: boolean }>> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  if (options?.sourceId) params.set('sourceId', options.sourceId);
  if (options?.status) params.set('status', options.status);
  if (options?.eventType) params.set('eventType', options.eventType);
  if (options?.fromDate) params.set('fromDate', options.fromDate);
  if (options?.toDate) params.set('toDate', options.toDate);
  if (options?.search) params.set('search', options.search);

  const queryString = params.toString();
  return request<{ events: Event[]; total: number; hasMore: boolean }>(
    'GET',
    orgPath(`/events${queryString ? `?${queryString}` : ''}`)
  );
}

// payload and deliveries are TOP-LEVEL siblings of `event`, not nested inside it.
export async function getEvent(eventId: string): Promise<ApiResponse<{ event: Event; payload?: unknown; deliveries?: Delivery[] }>> {
  return request<{ event: Event; payload?: unknown; deliveries?: Delivery[] }>('GET', orgPath(`/events/${encodeURIComponent(eventId)}`));
}

// ============================================================================
// Realtime stream (server-sent events)
// ============================================================================

export type RealtimeStream =
  | { stream: ReadableStream<Uint8Array>; status: number; error?: undefined }
  | ({ stream?: undefined; error: string; status: number } & ErrorFields);

/**
 * Open GET /realtime/stream: events (event_received) and delivery changes (delivery_*) as SSE,
 * found by polling every 5 seconds; the API closes it after about 25 seconds. `sourceId` (id or
 * slug) filters both; `lastEventId` is the cursor to resume from (default: now). The caller reads
 * the body (lib/sse.ts) and must cancel it when done.
 */
export async function openRealtimeStream(options: {
  sourceId?: string;
  lastEventId?: string;
  signal?: AbortSignal;
}): Promise<RealtimeStream> {
  const config = getConfig();
  const params = new URLSearchParams();
  if (options.sourceId) params.set('sourceId', options.sourceId);
  const qs = params.toString();
  const headers: Record<string, string> = {
    'Accept': 'text/event-stream',
    'Authorization': `Bearer ${config.apiKey}`,
  };
  if (options.lastEventId) headers['Last-Event-ID'] = options.lastEventId;

  const send = currentContext()?.fetch ?? fetch;
  try {
    const response = await send(`${config.apiUrl}${orgPath(`/realtime/stream${qs ? `?${qs}` : ''}`)}`, {
      method: 'GET',
      headers,
      signal: options.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // not JSON
      }
      return {
        error: (body.error as string) || (body.message as string) || `Request failed (${response.status})`,
        status: response.status,
        ...errorFields(body),
      };
    }
    const type = response.headers.get('content-type') ?? '';
    if (!response.body || !type.includes('text/event-stream')) {
      await response.body?.cancel().catch(() => undefined);
      return { error: 'The API did not answer with an event stream', status: response.status };
    }
    return { stream: response.body, status: response.status };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Network error',
      status: 0,
    };
  }
}

// ============================================================================
// Deliveries
// ============================================================================

// Live API returns camelCase. Note two value-name differences: latencyMs (not responseTimeMs) and
// deliveredAt (not completedAt). routeName is NOT returned by the list or detail endpoints.

/**
 * Every status an inbound delivery can be in (the deliveries_status_check constraint). GET
 * /deliveries?status= matches one exactly, except that "pending" also returns awaiting_retry, held and
 * throttled.
 */
export const DELIVERY_STATUSES = [
  'pending', 'delivered', 'failed', 'failed_over', 'schema_failed', 'throttled', 'awaiting_retry', 'held',
] as const;

export interface Delivery {
  id: string;
  eventId: string;
  routeId: string;
  destinationId: string;
  destinationName?: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  responseStatus?: number;
  latencyMs?: number;
  responseBody?: string;
  errorMessage?: string;
  /** Null while held: a held row's deadline is holdExpiresAt instead. */
  nextRetryAt?: string | null;
  /** When a held delivery is dead-lettered if its route's circuit is still open; null otherwise. */
  holdExpiresAt?: string | null;
  deliveredAt?: string;
  createdAt: string;
}

export async function getDeliveries(options?: {
  limit?: number;
  offset?: number;
  eventId?: string;
  routeId?: string;
  destinationId?: string;
  status?: string;
}): Promise<ApiResponse<{ deliveries: Delivery[]; limit?: number; offset?: number }>> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  if (options?.eventId) params.set('eventId', options.eventId);
  if (options?.routeId) params.set('routeId', options.routeId);
  if (options?.destinationId) params.set('destinationId', options.destinationId);
  if (options?.status) params.set('status', options.status);

  const queryString = params.toString();
  return request<{ deliveries: Delivery[]; limit?: number; offset?: number }>(
    'GET',
    orgPath(`/deliveries${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getDelivery(deliveryId: string): Promise<ApiResponse<{ delivery: Delivery }>> {
  return request<{ delivery: Delivery }>('GET', orgPath(`/deliveries/${encodeURIComponent(deliveryId)}`));
}

// The replay endpoint returns a flat envelope ({ deliveryId, message, modified, ... }), NOT a delivery object.
export async function replayDelivery(deliveryId: string): Promise<ApiResponse<{ deliveryId?: string; message?: string; modified?: boolean; targetDestinationId?: string }>> {
  return request<{ deliveryId?: string; message?: string; modified?: boolean; targetDestinationId?: string }>('POST', orgPath(`/deliveries/${encodeURIComponent(deliveryId)}/replay`));
}

export interface ReplayOverrides {
  modifiedPayload?: unknown;
  destinationOverride?: string;
  transformOverride?: { code: string; type?: string; inputFormat?: string; outputFormat?: string };
  headersOverride?: Record<string, string>;
  persistTransform?: boolean;
}

export async function replayDeliveryWithEdit(
  deliveryId: string,
  overrides: ReplayOverrides,
): Promise<ApiResponse<{
  message: string;
  newDeliveryId?: string;
  overrides?: Record<string, unknown>;
}>> {
  return request('POST', orgPath(`/deliveries/${encodeURIComponent(deliveryId)}/replay`), overrides as unknown as Record<string, unknown>);
}

export async function bulkReplayDeliveries(deliveryIds: string[]): Promise<ApiResponse<{ replayed: number; failed: number }>> {
  return request<{ replayed: number; failed: number }>('POST', orgPath('/deliveries/bulk-replay'), {
    deliveryIds,
  });
}

export async function listDeliveryClusters(params?: {
  sinceHours?: number;
  limit?: number;
}): Promise<ApiResponse<{
  clusters: Array<{
    fingerprint: string;
    count: number;
    firstSeen: string;
    lastSeen: string;
    sampleDeliveryId: string;
    routeName: string | null;
    destinationName: string | null;
    responseStatus: number | null;
    errorMessageExcerpt: string | null;
    rcaCategory: string | null;
    affectedEventCount: number;
    recentRatePerMin: number;
    baselineRatePerMin: number;
  }>;
  since: string;
  sinceHours: number;
}>> {
  const query = new URLSearchParams();
  if (params?.sinceHours != null) query.set('sinceHours', String(params.sinceHours));
  if (params?.limit != null) query.set('limit', String(params.limit));
  const qs = query.toString();
  return request('GET', orgPath(`/delivery-clusters${qs ? `?${qs}` : ''}`));
}

export async function replayDeliveryCluster(
  fingerprint: string,
  overrides: ReplayOverrides & { limit?: number },
): Promise<ApiResponse<{
  message: string;
  queued: number;
  skipped: number;
  fingerprint: string;
  overrides: Record<string, unknown>;
}>> {
  return request(
    'POST',
    orgPath(`/delivery-clusters/${encodeURIComponent(fingerprint)}/replay-all`),
    overrides as unknown as Record<string, unknown>,
  );
}

// ============================================================================
// Tunnels
// ============================================================================

export interface Tunnel {
  id: string;
  name: string;
  subdomain: string;
  status: 'connected' | 'disconnected' | 'error';
  authToken?: string;
  totalRequests: number;
  lastConnectedAt: string | null;
  createdAt?: string;
}

export interface CreateTunnelResponse {
  tunnel: Tunnel;
  tunnelUrl: string;
  wsUrl: string;
}

export async function getTunnels(): Promise<ApiResponse<{ tunnels: Tunnel[] }>> {
  return request<{ tunnels: Tunnel[] }>('GET', orgPath('/tunnels'));
}

export async function createTunnel(name: string, subdomain?: string): Promise<ApiResponse<CreateTunnelResponse>> {
  return request<CreateTunnelResponse>('POST', orgPath('/tunnels'), {
    name,
    subdomain,
  });
}

export async function getTunnel(tunnelId: string): Promise<ApiResponse<{ tunnel: Tunnel }>> {
  return request<{ tunnel: Tunnel }>('GET', orgPath(`/tunnels/${encodeURIComponent(tunnelId)}`));
}

export async function getTunnelStatus(tunnelId: string): Promise<ApiResponse<{ tunnel: Tunnel; liveStatus: unknown }>> {
  return request<{ tunnel: Tunnel; liveStatus: unknown }>('GET', orgPath(`/tunnels/${encodeURIComponent(tunnelId)}/status`));
}

export async function deleteTunnel(tunnelId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/tunnels/${encodeURIComponent(tunnelId)}`));
}

// ============================================================================
// Cron Jobs
// ============================================================================

export interface CronJob {
  id: string;
  organizationId?: string;
  groupId?: string | null;
  name: string;
  description?: string | null;
  cronExpression: string;
  timezone: string;
  url: string;
  method: string;
  headers?: string | null;
  payload?: string | null;
  timeoutMs?: number;
  useStaticIp?: boolean;
  isActive: boolean;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  consecutiveFailures?: number;
  createdAt: string;
  updatedAt?: string;
}

export interface CronTriggerResult {
  id: string;
  status: 'success' | 'failed';
  responseStatus?: number;
  latencyMs?: number;
  error?: string;
}

export async function getCronJobs(): Promise<ApiResponse<{ cronJobs: CronJob[] }>> {
  return request<{ cronJobs: CronJob[] }>('GET', orgPath('/cron'));
}

export async function createCronJob(data: {
  name: string;
  description?: string;
  cronExpression: string;
  timezone?: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  payload?: string;
  timeoutMs?: number;
  useStaticIp?: boolean;
}): Promise<ApiResponse<{ cronJob: CronJob }>> {
  return request<{ cronJob: CronJob }>('POST', orgPath('/cron'), {
    name: data.name,
    description: data.description,
    cronExpression: data.cronExpression,
    timezone: data.timezone || 'UTC',
    url: data.url,
    method: data.method || 'POST',
    headers: data.headers,
    payload: data.payload,
    timeoutMs: data.timeoutMs || 30000,
    useStaticIp: data.useStaticIp,
  });
}

export async function getCronJob(jobId: string): Promise<ApiResponse<{ cronJob: CronJob }>> {
  return request<{ cronJob: CronJob }>('GET', orgPath(`/cron/${encodeURIComponent(jobId)}`));
}

export async function updateCronJob(
  jobId: string,
  data: {
    name?: string;
    description?: string;
    cronExpression?: string;
    timezone?: string;
    url?: string;
    method?: string;
    headers?: Record<string, string>;
    payload?: string;
    timeoutMs?: number;
    isActive?: boolean;
    notifyOnFailure?: boolean;
    notifyOnSuccess?: boolean;
    notifyEmails?: string;
    groupId?: string | null;
    useStaticIp?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', orgPath(`/cron/${encodeURIComponent(jobId)}`), data);
}

export async function deleteCronJob(jobId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/cron/${encodeURIComponent(jobId)}`));
}

export async function triggerCronJob(jobId: string): Promise<ApiResponse<{ execution: CronTriggerResult }>> {
  return request<{ execution: CronTriggerResult }>('POST', orgPath(`/cron/${encodeURIComponent(jobId)}/trigger`));
}

// ============================================================================
// Cron Groups
// ============================================================================

export interface CronGroup {
  id: string;
  organization_id?: string;
  name: string;
  slug: string;
  description: string | null;
  sort_order: number;
  is_collapsed: boolean;
  job_count?: number;
  created_at: string;
  updated_at: string;
}

export async function getCronGroups(): Promise<ApiResponse<{ groups: CronGroup[] }>> {
  return request<{ groups: CronGroup[] }>('GET', orgPath('/cron-groups'));
}

export async function getCronGroup(groupId: string): Promise<ApiResponse<{ group: CronGroup }>> {
  return request<{ group: CronGroup }>('GET', orgPath(`/cron-groups/${encodeURIComponent(groupId)}`));
}

export async function createCronGroup(data: {
  name: string;
  description?: string;
}): Promise<ApiResponse<{ group: CronGroup }>> {
  return request<{ group: CronGroup }>('POST', orgPath('/cron-groups'), data);
}

export async function updateCronGroup(
  groupId: string,
  data: {
    name?: string;
    description?: string;
    sortOrder?: number;
    isCollapsed?: boolean;
  }
): Promise<ApiResponse<{ group: CronGroup }>> {
  return request<{ group: CronGroup }>('PATCH', orgPath(`/cron-groups/${encodeURIComponent(groupId)}`), data);
}

export async function deleteCronGroup(groupId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/cron-groups/${encodeURIComponent(groupId)}`));
}

// ============================================================================
// Alert Rules
// ============================================================================

export type AlertTriggerType =
  | 'source_silence'
  | 'failure_rate'
  | 'latency_threshold'
  | 'volume_spike'
  | 'volume_drop'
  | 'anomaly_volume'
  | 'schema_drift'
  | 'provider_change';

export interface AlertRule {
  id: string;
  name: string;
  triggerType: AlertTriggerType | string;
  triggerConfig: Record<string, unknown>;
  notificationChannels: string[];
  channelConfig?: { cooldownMinutes?: number };
  isActive: boolean;
  lastTriggeredAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export async function getAlertRules(): Promise<ApiResponse<{ rules: AlertRule[] }>> {
  return request<{ rules: AlertRule[] }>('GET', orgPath('/alert-rules'));
}

export async function getAlertRule(ruleId: string): Promise<ApiResponse<{ rule: AlertRule }>> {
  return request<{ rule: AlertRule }>('GET', orgPath(`/alert-rules/${encodeURIComponent(ruleId)}`));
}

export async function createAlertRule(data: {
  name: string;
  triggerType: AlertTriggerType | string;
  triggerConfig: Record<string, unknown>;
  notificationChannels: string[];
  cooldownMinutes?: number;
}): Promise<ApiResponse<{ rule: AlertRule }>> {
  return request<{ rule: AlertRule }>('POST', orgPath('/alert-rules'), data);
}

export async function updateAlertRule(
  ruleId: string,
  data: {
    name?: string;
    triggerConfig?: Record<string, unknown>;
    notificationChannels?: string[];
    cooldownMinutes?: number;
    isActive?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', orgPath(`/alert-rules/${encodeURIComponent(ruleId)}`), data);
}

export async function deleteAlertRule(ruleId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/alert-rules/${encodeURIComponent(ruleId)}`));
}

export async function testAlertRule(
  ruleId: string
): Promise<ApiResponse<{ success: boolean; result?: unknown }>> {
  return request<{ success: boolean; result?: unknown }>('POST', orgPath(`/alert-rules/${encodeURIComponent(ruleId)}/test`));
}

// ============================================================================
// Notification Channels
// ============================================================================

export type NotificationChannelType = 'email' | 'slack' | 'webhook' | 'teams' | 'pagerduty' | 'discord';

export interface NotificationChannel {
  id: string;
  organizationId?: string;
  name: string;
  type: NotificationChannelType | string;
  config: Record<string, unknown>;
  isActive: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export async function getNotificationChannels(): Promise<ApiResponse<{ channels: NotificationChannel[] }>> {
  return request<{ channels: NotificationChannel[] }>('GET', orgPath('/notification-channels'));
}

export async function getNotificationChannel(
  channelId: string
): Promise<ApiResponse<{ channel: NotificationChannel }>> {
  return request<{ channel: NotificationChannel }>('GET', orgPath(`/notification-channels/${encodeURIComponent(channelId)}`));
}

export async function createNotificationChannel(data: {
  name: string;
  type: NotificationChannelType;
  config: Record<string, unknown>;
}): Promise<ApiResponse<{ channel: NotificationChannel }>> {
  return request<{ channel: NotificationChannel }>('POST', orgPath('/notification-channels'), data);
}

export async function updateNotificationChannel(
  channelId: string,
  data: {
    name?: string;
    config?: Record<string, unknown>;
    isActive?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', orgPath(`/notification-channels/${encodeURIComponent(channelId)}`), data);
}

export async function deleteNotificationChannel(
  channelId: string
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/notification-channels/${encodeURIComponent(channelId)}`));
}

// ============================================================================
// Analytics
// ============================================================================

// Real getDashboardData() shape: overview is snake_case OverviewStats (no totalDeliveries/successRate/
// avgResponseTime — those are derived), and the collections are keyed sources/destinations/timeline
// with snake_case row fields. success_rate is already 0-100 (do not multiply).
export interface DashboardAnalytics {
  overview: {
    total_events?: number;
    successful_deliveries?: number;
    failed_deliveries?: number;
    avg_latency?: number | null;
  };
  sources?: Array<{ id: string; name: string; slug: string; event_count?: number }>;
  destinations?: Array<{ id: string; name: string; total_deliveries?: number; success_rate?: number | null }>;
  timeline?: Array<{ period: string; events: number; successful: number; failed: number }>;
  retries?: { distribution?: unknown };
  errors?: { byStatusCode?: unknown };
}

export async function getDashboardAnalytics(range: '1h' | '24h' | '7d' | '30d' = '24h'): Promise<ApiResponse<DashboardAnalytics>> {
  return request<DashboardAnalytics>('GET', orgPath(`/analytics/dashboard?range=${range}`));
}

// ============================================================================
// Filters
// ============================================================================

export interface Filter {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  conditions?: unknown;
  logic?: 'AND' | 'OR';
  // false: the filter is off, and routes that use it by filterId forward every event (api 0164).
  isActive?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export type FilterOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'starts_with'
  | 'ends_with'
  | 'exists'
  | 'not_exists'
  | 'greater_than'
  | 'less_than'
  | 'regex';

export interface FilterListResponse {
  filters: Filter[];
  pagination: { total: number; page: number; pageSize: number };
}

export async function getFilters(options?: {
  page?: number;
  pageSize?: number;
}): Promise<ApiResponse<FilterListResponse>> {
  const params = new URLSearchParams();
  if (options?.page) params.set('page', String(options.page));
  if (options?.pageSize) params.set('pageSize', String(options.pageSize));
  const qs = params.toString();
  return request<FilterListResponse>('GET', orgPath(`/filters${qs ? `?${qs}` : ''}`));
}

export async function getFilter(filterId: string): Promise<ApiResponse<{ filter: Filter }>> {
  return request<{ filter: Filter }>('GET', orgPath(`/filters/${encodeURIComponent(filterId)}`));
}

export async function createFilter(data: {
  name: string;
  description?: string;
  slug?: string;
  conditions: Array<{ field: string; operator: FilterOperator; value?: unknown }>;
  logic?: 'AND' | 'OR';
}): Promise<ApiResponse<{ filter: Filter }>> {
  return request<{ filter: Filter }>('POST', orgPath('/filters'), {
    name: data.name,
    description: data.description,
    slug: data.slug,
    conditions: data.conditions,
    logic: data.logic || 'AND',
  });
}

export async function updateFilter(
  filterId: string,
  data: {
    name?: string;
    description?: string | null;
    conditions?: Array<{ field: string; operator: FilterOperator; value?: unknown }>;
    logic?: 'AND' | 'OR';
    isActive?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', orgPath(`/filters/${encodeURIComponent(filterId)}`), data);
}

export async function deleteFilter(filterId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/filters/${encodeURIComponent(filterId)}`));
}

// ============================================================================
// Transforms
// ============================================================================

export type TransformType = 'jsonata' | 'javascript' | 'typescript' | 'liquid' | 'xslt' | 'jmespath' | 'jsonlogic' | 'jq';
export type ContentFormat = 'json' | 'xml' | 'text';

export interface Transform {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  code?: string;
  transformType?: TransformType;
  transform_type?: TransformType;
  inputFormat?: ContentFormat;
  input_format?: ContentFormat;
  outputFormat?: ContentFormat;
  output_format?: ContentFormat;
  isActive?: boolean | number;
  createdAt?: string;
  updatedAt?: string;
}

export interface TransformListResponse {
  transforms: Transform[];
  pagination: { total: number; page: number; pageSize: number };
}

export async function getTransforms(options?: {
  page?: number;
  pageSize?: number;
}): Promise<ApiResponse<TransformListResponse>> {
  const params = new URLSearchParams();
  if (options?.page) params.set('page', String(options.page));
  if (options?.pageSize) params.set('pageSize', String(options.pageSize));
  const qs = params.toString();
  return request<TransformListResponse>('GET', orgPath(`/transforms${qs ? `?${qs}` : ''}`));
}

export async function getTransform(transformId: string): Promise<ApiResponse<{ transform: Transform }>> {
  return request<{ transform: Transform }>('GET', orgPath(`/transforms/${encodeURIComponent(transformId)}`));
}

export async function createTransform(data: {
  name: string;
  slug?: string;
  description?: string;
  code: string;
  transformType?: TransformType;
  inputFormat?: ContentFormat;
  outputFormat?: ContentFormat;
}): Promise<ApiResponse<{ transform: Transform }>> {
  return request<{ transform: Transform }>('POST', orgPath('/transforms'), {
    name: data.name,
    slug: data.slug,
    description: data.description,
    code: data.code,
    transformType: data.transformType || 'jsonata',
    inputFormat: data.inputFormat || 'json',
    outputFormat: data.outputFormat || 'json',
  });
}

export async function updateTransform(
  transformId: string,
  data: {
    name?: string;
    description?: string | null;
    code?: string;
    transformType?: TransformType;
    inputFormat?: ContentFormat;
    outputFormat?: ContentFormat;
    isActive?: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PATCH', orgPath(`/transforms/${encodeURIComponent(transformId)}`), data);
}

export async function deleteTransform(transformId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/transforms/${encodeURIComponent(transformId)}`));
}

/**
 * POST /transforms/test's reply. A run that fails is a 200 with success false. droppedHeaders lists
 * the supplied header names (lowercased) the transform didn't get, present only when there were any.
 */
export interface TransformTestResult {
  success: boolean;
  result?: unknown;
  contentType?: string;
  error?: string;
  code?: string;
  droppedHeaders?: string[];
}

export async function testTransform(data: {
  code: string;
  payload: unknown;
  transformType?: TransformType;
  inputFormat?: ContentFormat;
  outputFormat?: ContentFormat;
  headers?: Record<string, string>;
}): Promise<ApiResponse<TransformTestResult>> {
  return request<TransformTestResult>('POST', orgPath('/transforms/test'), {
    code: data.code,
    payload: data.payload,
    transformType: data.transformType || 'jsonata',
    inputFormat: data.inputFormat || 'json',
    outputFormat: data.outputFormat || 'json',
    // Undefined is left out of the JSON, and the API reads a missing headers as {}.
    headers: data.headers,
  });
}

// ============================================================================
// Schemas
// ============================================================================

export interface Schema {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  jsonSchema?: unknown;
  json_schema?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

export async function getSchemas(): Promise<ApiResponse<{ schemas: Schema[] }>> {
  return request<{ schemas: Schema[] }>('GET', orgPath('/schemas'));
}

export async function getSchema(schemaId: string): Promise<ApiResponse<{ schema: Schema }>> {
  return request<{ schema: Schema }>('GET', orgPath(`/schemas/${encodeURIComponent(schemaId)}`));
}

export async function createSchema(data: {
  name: string;
  description?: string;
  jsonSchema: Record<string, unknown>;
}): Promise<ApiResponse<{ schema: Schema }>> {
  return request<{ schema: Schema }>('POST', orgPath('/schemas'), data);
}

export async function updateSchema(
  schemaId: string,
  data: {
    name?: string;
    description?: string | null;
    jsonSchema?: Record<string, unknown>;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('PUT', orgPath(`/schemas/${encodeURIComponent(schemaId)}`), data);
}

export async function deleteSchema(schemaId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/schemas/${encodeURIComponent(schemaId)}`));
}

export async function validateAgainstSchema(
  schemaId: string,
  payload: unknown
): Promise<ApiResponse<{ valid: boolean; errors?: unknown[] }>> {
  return request<{ valid: boolean; errors?: unknown[] }>(
    'POST',
    orgPath(`/schemas/${encodeURIComponent(schemaId)}/validate`),
    { payload: payload as Record<string, unknown> }
  );
}

// ============================================================================
// Webhook Applications (Outbound)
// ============================================================================

export interface WebhookApplication {
  id: string;
  organizationId: string;
  externalId?: string | null;
  name: string;
  metadata?: Record<string, unknown> | null;
  rateLimitPerSecond?: number;
  rateLimitPerMinute?: number;
  rateLimitPerHour?: number;
  isDisabled: boolean | number;
  disabledAt?: string | null;
  disabledReason?: string | null;
  totalEndpoints?: number;
  totalMessagesSent?: number;
  totalMessagesFailed?: number;
  lastEventAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  endpointCount?: number;
}

export interface WebhookApplicationListResponse {
  data: WebhookApplication[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export async function getWebhookApplications(options?: {
  search?: string;
  isDisabled?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<ApiResponse<WebhookApplicationListResponse>> {
  const params = new URLSearchParams();
  if (options?.search) params.set('search', options.search);
  if (options?.isDisabled !== undefined) params.set('isDisabled', String(options.isDisabled));
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);

  const queryString = params.toString();
  return request<WebhookApplicationListResponse>(
    'GET',
    orgPath(`/webhook-applications${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getWebhookApplication(appId: string): Promise<ApiResponse<{ data: WebhookApplication }>> {
  return request<{ data: WebhookApplication }>('GET', orgPath(`/webhook-applications/${encodeURIComponent(appId)}`));
}

export async function createWebhookApplication(data: {
  name: string;
  externalId?: string;
  metadata?: Record<string, unknown>;
  rateLimitPerSecond?: number;
  rateLimitPerMinute?: number;
  rateLimitPerHour?: number;
}): Promise<ApiResponse<{ data: WebhookApplication }>> {
  return request<{ data: WebhookApplication }>('POST', orgPath('/webhook-applications'), data);
}

export async function updateWebhookApplication(
  appId: string,
  data: {
    name?: string;
    metadata?: Record<string, unknown>;
    rateLimitPerSecond?: number;
    rateLimitPerMinute?: number;
    rateLimitPerHour?: number;
    isDisabled?: boolean;
    disabledReason?: string;
  }
): Promise<ApiResponse<{ data: WebhookApplication }>> {
  return request<{ data: WebhookApplication }>('PATCH', orgPath(`/webhook-applications/${encodeURIComponent(appId)}`), data);
}

export async function deleteWebhookApplication(appId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/webhook-applications/${encodeURIComponent(appId)}`));
}

// ============================================================================
// Webhook Endpoints (Outbound)
// ============================================================================

export interface WebhookEndpoint {
  id: string;
  applicationId: string;
  url: string;
  description?: string | null;
  secretPrefix?: string;
  hasSecret?: boolean;
  secret?: string; // Only returned on creation
  secretVersion?: number;
  headers?: Array<{ name: string; value: string }>;
  timeoutSeconds?: number;
  isDisabled: boolean | number;
  disabledAt?: string | null;
  disabledReason?: string | null;
  circuitState?: 'closed' | 'open' | 'half_open';
  circuitOpenedAt?: string | null;
  circuitFailureCount?: number;
  circuitFailureThreshold?: number;
  circuitSuccessThreshold?: number;
  circuitCooldownSeconds?: number;
  /** While the circuit is open, hold messages (true, the default) or dead-letter them. List and GET. */
  holdOnCircuitOpen?: boolean;
  /** Held messages on this endpoint, counted to 10,000 (heldCountCapped: more). GET /webhook-endpoints/:id only. */
  heldCount?: number;
  heldCountCapped?: boolean;
  /** A 202 waits up to ackTimeoutSeconds for the receiver's ack (POST to the x-hookbase-ack-url). List and GET. */
  asyncAckEnabled?: boolean;
  ackTimeoutSeconds?: number;
  totalMessages?: number;
  totalSuccesses?: number;
  totalFailures?: number;
  avgResponseTimeMs?: number;
  lastSuccessAt?: string | null;
  lastFailureAt?: string | null;
  lastResponseStatus?: number | null;
  isVerified?: boolean | number;
  verifiedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  subscriptionCount?: number;
}

export interface WebhookEndpointListResponse {
  data: WebhookEndpoint[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export async function getWebhookEndpoints(options?: {
  applicationId?: string;
  isDisabled?: boolean;
  circuitState?: 'closed' | 'open' | 'half_open';
  limit?: number;
  cursor?: string;
}): Promise<ApiResponse<WebhookEndpointListResponse>> {
  const params = new URLSearchParams();
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.isDisabled !== undefined) params.set('isDisabled', String(options.isDisabled));
  if (options?.circuitState) params.set('circuitState', options.circuitState);
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);

  const queryString = params.toString();
  return request<WebhookEndpointListResponse>(
    'GET',
    orgPath(`/webhook-endpoints${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getWebhookEndpoint(endpointId: string): Promise<ApiResponse<{ data: WebhookEndpoint }>> {
  return request<{ data: WebhookEndpoint }>('GET', orgPath(`/webhook-endpoints/${encodeURIComponent(endpointId)}`));
}

export async function createWebhookEndpoint(data: {
  applicationId: string;
  url: string;
  description?: string;
  headers?: Array<{ name: string; value: string }>;
  timeoutSeconds?: number;
  circuitFailureThreshold?: number;
  circuitSuccessThreshold?: number;
  circuitCooldownSeconds?: number;
  holdOnCircuitOpen?: boolean;
  asyncAckEnabled?: boolean;
  ackTimeoutSeconds?: number;
}): Promise<ApiResponse<{ data: WebhookEndpoint; warning: string }>> {
  return request<{ data: WebhookEndpoint; warning: string }>('POST', orgPath('/webhook-endpoints'), data);
}

export async function updateWebhookEndpoint(
  endpointId: string,
  data: {
    url?: string;
    description?: string | null;
    headers?: Array<{ name: string; value: string }>;
    timeoutSeconds?: number;
    isDisabled?: boolean;
    disabledReason?: string;
    circuitFailureThreshold?: number;
    circuitSuccessThreshold?: number;
    circuitCooldownSeconds?: number;
    holdOnCircuitOpen?: boolean;
    asyncAckEnabled?: boolean;
    ackTimeoutSeconds?: number;
  }
): Promise<ApiResponse<{ data: WebhookEndpoint }>> {
  return request<{ data: WebhookEndpoint }>('PATCH', orgPath(`/webhook-endpoints/${encodeURIComponent(endpointId)}`), data);
}

export async function deleteWebhookEndpoint(endpointId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/webhook-endpoints/${encodeURIComponent(endpointId)}`));
}

export async function rotateWebhookEndpointSecret(
  endpointId: string,
  gracePeriodSeconds?: number
): Promise<ApiResponse<{ secret: string; previousSecretExpiresAt: string; secretVersion: number }>> {
  return request<{ secret: string; previousSecretExpiresAt: string; secretVersion: number }>(
    'POST',
    orgPath(`/webhook-endpoints/${encodeURIComponent(endpointId)}/rotate-secret`),
    gracePeriodSeconds !== undefined ? { gracePeriodSeconds } : {}
  );
}

export async function resetWebhookEndpointCircuit(
  endpointId: string
): Promise<ApiResponse<{ success: boolean; circuitState: string }>> {
  return request<{ success: boolean; circuitState: string }>(
    'POST',
    orgPath(`/webhook-endpoints/${encodeURIComponent(endpointId)}/reset-circuit`)
  );
}

// ============================================================================
// Webhook Subscriptions (Outbound)
// ============================================================================

export interface WebhookSubscription {
  id: string;
  endpointId: string;
  eventTypeId: string;
  filterExpression?: string | null;
  labelFilters?: string | null;
  labelFilterMode?: 'all' | 'any' | null;
  transformId?: string | null;
  isEnabled: boolean | number;
  createdAt?: string;
  createdBy?: string | null;
  // Related data (when joined)
  endpointUrl?: string;
  eventTypeName?: string;
  eventTypeDisplayName?: string;
  applicationId?: string;
  applicationName?: string;
  endpoint?: { id: string; url: string };
  eventType?: { id: string; name: string; displayName?: string | null };
  application?: { id: string; name: string };
}

export interface WebhookSubscriptionListResponse {
  data: WebhookSubscription[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export async function getWebhookSubscriptions(options?: {
  endpointId?: string;
  eventTypeId?: string;
  applicationId?: string;
  isEnabled?: boolean;
  limit?: number;
  cursor?: string;
}): Promise<ApiResponse<WebhookSubscriptionListResponse>> {
  const params = new URLSearchParams();
  if (options?.endpointId) params.set('endpointId', options.endpointId);
  if (options?.eventTypeId) params.set('eventTypeId', options.eventTypeId);
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.isEnabled !== undefined) params.set('isEnabled', String(options.isEnabled));
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);

  const queryString = params.toString();
  return request<WebhookSubscriptionListResponse>(
    'GET',
    orgPath(`/webhook-subscriptions${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getWebhookSubscription(
  subscriptionId: string
): Promise<ApiResponse<{ data: WebhookSubscription }>> {
  return request<{ data: WebhookSubscription }>('GET', orgPath(`/webhook-subscriptions/${encodeURIComponent(subscriptionId)}`));
}

export async function createWebhookSubscription(data: {
  endpointId: string;
  eventTypeId: string;
  filterExpression?: string;
  labelFilters?: Record<string, string | string[]>;
  labelFilterMode?: 'all' | 'any';
  transformId?: string;
  isEnabled?: boolean;
}): Promise<ApiResponse<{ data: WebhookSubscription }>> {
  return request<{ data: WebhookSubscription }>('POST', orgPath('/webhook-subscriptions'), data);
}

export async function updateWebhookSubscription(
  subscriptionId: string,
  data: {
    filterExpression?: string | null;
    labelFilters?: Record<string, string | string[]> | null;
    labelFilterMode?: 'all' | 'any' | null;
    transformId?: string | null;
    isEnabled?: boolean;
  }
): Promise<ApiResponse<{ data: WebhookSubscription }>> {
  return request<{ data: WebhookSubscription }>('PATCH', orgPath(`/webhook-subscriptions/${encodeURIComponent(subscriptionId)}`), data);
}

export async function deleteWebhookSubscription(subscriptionId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/webhook-subscriptions/${encodeURIComponent(subscriptionId)}`));
}

// ============================================================================
// Event Types (Outbound)
// ============================================================================

export interface EventType {
  id: string;
  organizationId: string;
  name: string;
  displayName?: string | null;
  description?: string | null;
  category?: string | null;
  schema?: string | null;
  schemaVersion?: number;
  examplePayload?: string | null;
  documentationUrl?: string | null;
  isEnabled: boolean | number;
  isDeprecated?: boolean | number;
  deprecatedAt?: string | null;
  deprecatedMessage?: string | null;
  isPublic?: boolean | number;
  publishedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  subscriptionCount?: number;
}

export interface EventTypeListResponse {
  data: EventType[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export async function getEventTypes(options?: {
  category?: string;
  isEnabled?: boolean;
  search?: string;
  limit?: number;
  cursor?: string;
}): Promise<ApiResponse<EventTypeListResponse>> {
  const params = new URLSearchParams();
  if (options?.category) params.set('category', options.category);
  if (options?.isEnabled !== undefined) params.set('isEnabled', String(options.isEnabled));
  if (options?.search) params.set('search', options.search);
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);

  const queryString = params.toString();
  return request<EventTypeListResponse>(
    'GET',
    orgPath(`/event-types${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getEventType(eventTypeId: string): Promise<ApiResponse<{ data: EventType }>> {
  return request<{ data: EventType }>('GET', orgPath(`/event-types/${encodeURIComponent(eventTypeId)}`));
}

export async function createEventType(data: {
  name: string;
  displayName?: string;
  description?: string;
  category?: string;
  schema?: string;
  examplePayload?: string;
  documentationUrl?: string;
  isEnabled?: boolean;
}): Promise<ApiResponse<{ data: EventType }>> {
  return request<{ data: EventType }>('POST', orgPath('/event-types'), data);
}

export async function updateEventType(
  eventTypeId: string,
  data: {
    displayName?: string;
    description?: string;
    category?: string | null;
    schema?: string | null;
    examplePayload?: string | null;
    documentationUrl?: string | null;
    isEnabled?: boolean;
    isDeprecated?: boolean;
    deprecatedMessage?: string;
    isPublic?: boolean;
  }
): Promise<ApiResponse<{ data: EventType }>> {
  return request<{ data: EventType }>('PATCH', orgPath(`/event-types/${encodeURIComponent(eventTypeId)}`), data);
}

export async function deleteEventType(eventTypeId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/event-types/${encodeURIComponent(eventTypeId)}`));
}

// ============================================================================
// Send Event (Outbound)
// ============================================================================

export interface SendEventResult {
  eventId: string;
  messagesQueued: number;
  endpoints: Array<{ id: string; url: string }>;
  /** Of messagesQueued, those held because their endpoint's circuit is open. Absent when none were. */
  messagesHeld?: number;
}

export async function sendOutboundEvent(data: {
  eventType: string;
  payload: unknown;
  applicationId?: string;
  endpointId?: string;
  idempotencyKey?: string;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
}): Promise<ApiResponse<{ data: SendEventResult }>> {
  return request<{ data: SendEventResult }>('POST', orgPath('/send-event'), data);
}

// ============================================================================
// Outbound Messages
// ============================================================================

/** Every status an outbound message can be in; GET /outbound-messages?status= matches one exactly. */
export const OUTBOUND_MESSAGE_STATUSES = [
  'pending', 'processing', 'success', 'awaiting_retry', 'held', 'awaiting_pull', 'fifo_waiting',
  'awaiting_ack', 'failed', 'exhausted', 'dlq',
] as const;
export type OutboundMessageStatus = typeof OUTBOUND_MESSAGE_STATUSES[number];

export interface OutboundMessage {
  id: string;
  eventId: string;
  eventType: string;
  applicationId: string;
  endpointId: string;
  status: OutboundMessageStatus;
  attempts: number;
  maxAttempts: number;
  lastResponseStatus?: number | null;
  lastErrorMessage?: string | null;
  /** When a held message's hold ends; null for any other status. */
  holdExpiresAt?: string | null;
  /** When an awaiting_ack message's accepted (202) attempt times out unless the receiver acks it; null for any other status. */
  ackDeadline?: string | null;
  createdAt: string;
  completedAt?: string | null;
  endpointUrl?: string;
  endpointDescription?: string;
  applicationName?: string;
  /** Single-message GET only: the inbound delivery a bridge destination published this from, else null. */
  bridge?: { inboundEventId: string; deliveryId: string | null; hop: number | null } | null;
}

export interface OutboundAttempt {
  id: string;
  messageId: string;
  attemptNumber: number;
  /** accepted: answered 202 and waiting for the receiver's ack; it becomes success, failed or timeout. */
  status: 'success' | 'failed' | 'timeout' | 'accepted';
  responseStatus?: number | null;
  responseTimeMs?: number | null;
  responseBody?: string | null;
  /** ack_failed / ack_timeout for an accepted attempt the receiver failed or never acked. */
  errorType?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  /** The receiver's ack: when it landed, and its message and result. Null until then. */
  ackedAt?: string | null;
  ackMessage?: string | null;
  ackResult?: unknown;
}

export interface OutboundMessageListResponse {
  data: OutboundMessage[];
  pagination: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

export interface OutboundStats {
  pending: number;
  processing: number;
  success: number;
  failed: number;
  awaitingRetry: number;
  held: number;
  awaitingAck: number;
  exhausted: number;
  dlq: number;
  total: number;
}

export async function getOutboundMessages(options?: {
  status?: OutboundMessageStatus;
  eventType?: string;
  applicationId?: string;
  endpointId?: string;
  limit?: number;
  cursor?: string;
}): Promise<ApiResponse<OutboundMessageListResponse>> {
  const params = new URLSearchParams();
  if (options?.status) params.set('status', options.status);
  if (options?.eventType) params.set('eventType', options.eventType);
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.endpointId) params.set('endpointId', options.endpointId);
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);

  const queryString = params.toString();
  return request<OutboundMessageListResponse>(
    'GET',
    orgPath(`/outbound-messages${queryString ? `?${queryString}` : ''}`)
  );
}

export async function getOutboundMessage(messageId: string): Promise<ApiResponse<{ data: OutboundMessage }>> {
  return request<{ data: OutboundMessage }>('GET', orgPath(`/outbound-messages/${encodeURIComponent(messageId)}`));
}

export async function getOutboundMessageAttempts(messageId: string): Promise<ApiResponse<{ data: OutboundAttempt[] }>> {
  return request<{ data: OutboundAttempt[] }>('GET', orgPath(`/outbound-messages/${encodeURIComponent(messageId)}/attempts`));
}

export async function replayOutboundMessage(
  messageId: string
): Promise<ApiResponse<{ data: { originalMessageId: string; newMessageId: string; status: string } }>> {
  return request<{ data: { originalMessageId: string; newMessageId: string; status: string } }>(
    'POST',
    orgPath(`/outbound-messages/${encodeURIComponent(messageId)}/replay`)
  );
}

export async function getOutboundStats(): Promise<ApiResponse<{ data: OutboundStats }>> {
  return request<{ data: OutboundStats }>('GET', orgPath('/outbound-messages/stats/summary'));
}

// ============================================================================
// Audit logs (read-only)
// ============================================================================

export interface AuditLogEntry {
  id: string;
  organizationId: string;
  userId: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details: unknown;
  ipAddress: string | null;
  createdAt: string;
  userName: string | null;
  userEmail: string | null;
}

export async function getAuditLogs(options?: {
  limit?: number;
  offset?: number;
  action?: string;
  entityType?: string;
  userId?: string;
}): Promise<ApiResponse<{ logs: AuditLogEntry[]; total: number; limit: number; offset: number }>> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  if (options?.action) params.set('action', options.action);
  if (options?.entityType) params.set('entityType', options.entityType);
  if (options?.userId) params.set('userId', options.userId);
  const qs = params.toString();
  return request('GET', orgPath(`/audit-logs${qs ? `?${qs}` : ''}`));
}

export async function getAuditLogActions(): Promise<ApiResponse<{ actions: string[] }>> {
  return request('GET', orgPath('/audit-logs/actions'));
}

export async function getAuditLogUsers(): Promise<
  ApiResponse<{ users: Array<{ id: string; name: string; email: string }> }>
> {
  return request('GET', orgPath('/audit-logs/users'));
}

// ============================================================================
// API keys
// ============================================================================

export type ApiKeyScope = 'read' | 'write' | 'delete';

export interface ApiKeySummary {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  expiresAt: string | null;
  lastUsedAt?: string | null;
  createdAt?: string;
}

export async function getApiKeys(): Promise<ApiResponse<{ apiKeys: ApiKeySummary[] }>> {
  return request('GET', orgPath('/api-keys'));
}

export async function createApiKey(data: {
  name: string;
  scopes?: ApiKeyScope[];
  expiresIn?: number;
}): Promise<ApiResponse<{ apiKey: ApiKeySummary & { key: string } }>> {
  return request('POST', orgPath('/api-keys'), data as unknown as Record<string, unknown>);
}

export async function deleteApiKey(keyId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request('DELETE', orgPath(`/api-keys/${encodeURIComponent(keyId)}`));
}

// ============================================================================
// Redaction policies
// ============================================================================

export type RedactionMatchType = 'path' | 'field_name' | 'regex_value' | 'header';
export type RedactionActionType = 'redact' | 'mask' | 'hash' | 'remove';
export type RedactionScope = 'storage' | 'delivery' | 'both';

export interface RedactionRule {
  match: { type: RedactionMatchType; value: string; flags?: string };
  action: { type: RedactionActionType; keepLastN?: number };
}

export interface RedactionPolicy {
  id: string;
  organizationId: string;
  sourceId: string | null;
  name: string;
  rules: RedactionRule[];
  scope: RedactionScope;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function getRedactionPolicies(
  sourceId?: string
): Promise<ApiResponse<{ policies: RedactionPolicy[] }>> {
  const qs = sourceId ? `?sourceId=${encodeURIComponent(sourceId)}` : '';
  return request('GET', orgPath(`/redaction-policies${qs}`));
}

export async function getRedactionPolicy(
  policyId: string
): Promise<ApiResponse<{ policy: RedactionPolicy }>> {
  return request('GET', orgPath(`/redaction-policies/${encodeURIComponent(policyId)}`));
}

export async function createRedactionPolicy(data: {
  name: string;
  sourceId?: string | null;
  rules: RedactionRule[];
  scope?: RedactionScope;
}): Promise<ApiResponse<{ id: string }>> {
  return request('POST', orgPath('/redaction-policies'), data as unknown as Record<string, unknown>);
}

export async function updateRedactionPolicy(
  policyId: string,
  data: {
    name: string;
    sourceId?: string | null;
    rules: RedactionRule[];
    scope: RedactionScope;
    isActive: boolean;
  }
): Promise<ApiResponse<{ success: boolean }>> {
  return request('PUT', orgPath(`/redaction-policies/${encodeURIComponent(policyId)}`), data as unknown as Record<string, unknown>);
}

export async function deleteRedactionPolicy(
  policyId: string
): Promise<ApiResponse<{ success: boolean }>> {
  return request('DELETE', orgPath(`/redaction-policies/${encodeURIComponent(policyId)}`));
}

export async function previewRedactionPolicy(data: {
  rules: RedactionRule[];
  payload: unknown;
  headers?: Record<string, string>;
}): Promise<ApiResponse<{ payload: unknown; headers: Record<string, string>; redactionCount: number; fired: boolean }>> {
  return request('POST', orgPath('/redaction-policies/preview'), data as unknown as Record<string, unknown>);
}

// ============================================================================
// Scheduled sends
// ============================================================================

export type ScheduledSendStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'cancelled';

export interface ScheduledSend {
  id: string;
  organization_id: string;
  name: string | null;
  description: string | null;
  url: string;
  method: string;
  headers: unknown;
  payload: unknown;
  scheduled_for: string;
  timezone: string;
  status: ScheduledSendStatus;
  attempts: number;
  max_attempts: number;
  response_status: number | null;
  response_body: string | null;
  latency_ms: number | null;
  sent_at: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export async function getScheduledSends(options?: {
  status?: ScheduledSendStatus;
  page?: number;
  pageSize?: number;
}): Promise<ApiResponse<{ scheduledSends: ScheduledSend[]; pagination: { total: number; page: number; pageSize: number } }>> {
  const params = new URLSearchParams();
  if (options?.status) params.set('status', options.status);
  if (options?.page) params.set('page', String(options.page));
  if (options?.pageSize) params.set('pageSize', String(options.pageSize));
  const qs = params.toString();
  return request('GET', orgPath(`/scheduled-sends${qs ? `?${qs}` : ''}`));
}

export async function getScheduledSend(id: string): Promise<ApiResponse<{ scheduledSend: ScheduledSend }>> {
  return request('GET', orgPath(`/scheduled-sends/${encodeURIComponent(id)}`));
}

export async function createScheduledSend(data: {
  name?: string;
  description?: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  payload?: unknown;
  scheduledFor: string;
  timezone?: string;
  maxAttempts?: number;
}): Promise<ApiResponse<{ scheduledSend: ScheduledSend }>> {
  return request('POST', orgPath('/scheduled-sends'), data as unknown as Record<string, unknown>);
}

export async function updateScheduledSend(
  id: string,
  data: Partial<{
    name: string;
    description: string;
    url: string;
    method: string;
    headers: Record<string, string>;
    payload: unknown;
    scheduledFor: string;
    timezone: string;
    maxAttempts: number;
  }>
): Promise<ApiResponse<{ scheduledSend: ScheduledSend }>> {
  return request('PATCH', orgPath(`/scheduled-sends/${encodeURIComponent(id)}`), data as unknown as Record<string, unknown>);
}

export async function cancelScheduledSend(id: string): Promise<ApiResponse<{ success: boolean }>> {
  return request('DELETE', orgPath(`/scheduled-sends/${encodeURIComponent(id)}`));
}

export async function sendScheduledSendNow(
  id: string
): Promise<ApiResponse<{ success: boolean; responseStatus?: number; latencyMs?: number; error?: string }>> {
  return request('POST', orgPath(`/scheduled-sends/${encodeURIComponent(id)}/send-now`));
}

// ============================================================================
// Outbound webhook analytics
// ============================================================================

export type WebhookAnalyticsTimeRange = '1h' | '24h' | '7d' | '30d';

export async function getWebhookAnalytics(options?: {
  timeRange?: WebhookAnalyticsTimeRange;
  applicationId?: string;
  endpointId?: string;
}): Promise<ApiResponse<{ data: unknown }>> {
  const params = new URLSearchParams();
  if (options?.timeRange) params.set('timeRange', options.timeRange);
  if (options?.applicationId) params.set('applicationId', options.applicationId);
  if (options?.endpointId) params.set('endpointId', options.endpointId);
  const qs = params.toString();
  return request('GET', orgPath(`/webhooks/analytics${qs ? `?${qs}` : ''}`));
}

export async function getWebhookEndpointAnalytics(
  endpointId: string,
  timeRange?: WebhookAnalyticsTimeRange
): Promise<ApiResponse<{ data: unknown }>> {
  const qs = timeRange ? `?timeRange=${encodeURIComponent(timeRange)}` : '';
  return request('GET', orgPath(`/webhooks/analytics/endpoints/${encodeURIComponent(endpointId)}${qs}`));
}

// ============================================================================
// Test webhook bins (unauthenticated, not org-scoped)
// ============================================================================

export interface BinSummary {
  id: string;
  url: string;
  expiresAt: string;
}

export interface BinDetail {
  id: string;
  url: string;
  eventCount: number;
  maxEvents: number;
  createdAt: string;
  expiresAt: string;
  lastEventAt: string | null;
  responseStatus: number;
  responseHeaders: string | null;
  responseBody: string | null;
}

export interface BinEventSummary {
  id: string;
  method: string;
  urlPath: string | null;
  queryString: string | null;
  contentType: string | null;
  contentLength: number | null;
  ipAddress: string | null;
  payloadHash: string | null;
  receivedAt: string;
  bodyPreview: string | null;
}

export interface BinEventDetail extends BinEventSummary {
  headers: Record<string, string>;
  body: string | null;
  payloadKey: string | null;
}

export async function createBin(): Promise<ApiResponse<BinSummary>> {
  return request('POST', '/api/bin');
}

export async function getBin(
  binId: string
): Promise<ApiResponse<{ bin: BinDetail; events: BinEventSummary[] }>> {
  return request('GET', `/api/bin/${encodeURIComponent(binId)}`);
}

export async function getBinEvents(
  binId: string,
  options?: { limit?: number; offset?: number }
): Promise<ApiResponse<{ events: BinEventSummary[]; total: number }>> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.offset) params.set('offset', String(options.offset));
  const qs = params.toString();
  return request('GET', `/api/bin/${encodeURIComponent(binId)}/events${qs ? `?${qs}` : ''}`);
}

export async function getBinEvent(
  binId: string,
  eventId: string
): Promise<ApiResponse<BinEventDetail>> {
  return request('GET', `/api/bin/${encodeURIComponent(binId)}/events/${encodeURIComponent(eventId)}`);
}

export async function updateBinResponse(
  binId: string,
  data: { statusCode?: number; headers?: Record<string, string>; body?: string }
): Promise<ApiResponse<{ ok: boolean; statusCode: number; headers: Record<string, string> | null; body: string | null }>> {
  return request('PATCH', `/api/bin/${encodeURIComponent(binId)}/response`, data as unknown as Record<string, unknown>);
}

// ============================================================================
// Signature Testing
// ============================================================================

export interface SignatureVerifyStep {
  step: number;
  name: string;
  description: string;
  input?: string;
  output?: string;
}

export interface SignatureVerifyResult {
  isValid: boolean;
  computedSignature: string;
  computedSignatureWithPrefix?: string;
  timestamp?: number;
  steps: SignatureVerifyStep[];
}

export async function verifySignature(data: {
  provider: string;
  payload: string;
  secret: string;
  signature: string;
  timestamp?: number;
}): Promise<ApiResponse<SignatureVerifyResult>> {
  return request<SignatureVerifyResult>(
    'POST',
    orgPath('/testing/signature/verify'),
    data as unknown as Record<string, unknown>
  );
}

// ============================================================================
// API Pollers
// ============================================================================

export interface ApiPoller {
  id: string;
  sourceId: string;
  name: string;
  description: string | null;
  url: string;
  httpMethod: string;
  headers: Record<string, string> | null;
  responsePath: string | null;
  idField: string;
  eventTypeField: string | null;
  defaultEventType: string;
  cronExpression: string;
  timezone: string;
  isActive: boolean;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  newItemsLastRun: number;
  createdAt: string;
  updatedAt: string;
}

export interface ApiPollerTriggerResult {
  status: 'ok' | 'error';
  newItems: number;
  error?: string;
}

export async function getApiPollers(): Promise<ApiResponse<{ apiPollers: ApiPoller[] }>> {
  return request<{ apiPollers: ApiPoller[] }>('GET', orgPath('/api-pollers'));
}

export async function getApiPoller(pollerId: string): Promise<ApiResponse<{ apiPoller: ApiPoller }>> {
  return request<{ apiPoller: ApiPoller }>('GET', orgPath(`/api-pollers/${encodeURIComponent(pollerId)}`));
}

export async function createApiPoller(data: {
  name: string;
  description?: string | null;
  sourceId: string;
  url: string;
  httpMethod?: string;
  headers?: Record<string, string> | null;
  responsePath?: string | null;
  idField?: string;
  eventTypeField?: string | null;
  defaultEventType?: string;
  cronExpression: string;
  timezone?: string;
  isActive?: boolean;
}): Promise<ApiResponse<{ apiPoller: ApiPoller }>> {
  return request<{ apiPoller: ApiPoller }>('POST', orgPath('/api-pollers'), data);
}

export async function updateApiPoller(
  pollerId: string,
  data: {
    name?: string;
    description?: string | null;
    sourceId?: string;
    url?: string;
    httpMethod?: string;
    headers?: Record<string, string> | null;
    responsePath?: string | null;
    idField?: string;
    eventTypeField?: string | null;
    defaultEventType?: string;
    cronExpression?: string;
    timezone?: string;
    isActive?: boolean;
  }
): Promise<ApiResponse<{ apiPoller: ApiPoller }>> {
  return request<{ apiPoller: ApiPoller }>('PATCH', orgPath(`/api-pollers/${encodeURIComponent(pollerId)}`), data);
}

export async function deleteApiPoller(pollerId: string): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', orgPath(`/api-pollers/${encodeURIComponent(pollerId)}`));
}

export async function triggerApiPoller(pollerId: string): Promise<ApiResponse<{ result: ApiPollerTriggerResult }>> {
  return request<{ result: ApiPollerTriggerResult }>('POST', orgPath(`/api-pollers/${encodeURIComponent(pollerId)}/trigger`));
}

// ============================================================================
// Operational Webhooks
// (meta-webhooks that notify a customer's application of delivery-health events)
// ============================================================================

export interface OperationalWebhook {
  id: string;
  url: string;
  secretPrefix?: string;
  secret?: string; // only present once, from createOperationalWebhook
  description: string | null;
  onMessageExhausted: boolean;
  onCircuitBreakerOpen: boolean;
  onCircuitBreakerClose: boolean;
  onEndpointDisabled: boolean;
  onEndpointCreated: boolean;
  onEndpointUpdated: boolean;
  onEndpointDeleted: boolean;
  isEnabled: boolean;
  totalSent?: number;
  totalFailed?: number;
  lastSentAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface OperationalWebhookLog {
  id: string;
  eventType: string;
  status: string;
  responseStatus: number | null;
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: string;
  completedAt: string | null;
  payload: string;
}

function opWebhookPath(applicationId: string, suffix = ''): string {
  return orgPath(`/applications/${encodeURIComponent(applicationId)}/operational-webhooks${suffix}`);
}

export async function getOperationalWebhooks(
  applicationId: string
): Promise<ApiResponse<{ data: OperationalWebhook[] }>> {
  return request<{ data: OperationalWebhook[] }>('GET', opWebhookPath(applicationId));
}

export async function getOperationalWebhook(
  applicationId: string,
  webhookId: string
): Promise<ApiResponse<{ data: OperationalWebhook }>> {
  return request<{ data: OperationalWebhook }>('GET', opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}`));
}

export async function createOperationalWebhook(
  applicationId: string,
  data: {
    url: string;
    description?: string;
    onMessageExhausted?: boolean;
    onCircuitBreakerOpen?: boolean;
    onCircuitBreakerClose?: boolean;
    onEndpointDisabled?: boolean;
    onEndpointCreated?: boolean;
    onEndpointUpdated?: boolean;
    onEndpointDeleted?: boolean;
  }
): Promise<ApiResponse<{ data: OperationalWebhook; warning: string }>> {
  return request<{ data: OperationalWebhook; warning: string }>('POST', opWebhookPath(applicationId), data);
}

export async function updateOperationalWebhook(
  applicationId: string,
  webhookId: string,
  data: {
    url?: string;
    description?: string | null;
    onMessageExhausted?: boolean;
    onCircuitBreakerOpen?: boolean;
    onCircuitBreakerClose?: boolean;
    onEndpointDisabled?: boolean;
    onEndpointCreated?: boolean;
    onEndpointUpdated?: boolean;
    onEndpointDeleted?: boolean;
    isEnabled?: boolean;
  }
): Promise<ApiResponse<{ data: OperationalWebhook }>> {
  return request<{ data: OperationalWebhook }>('PATCH', opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}`), data);
}

export async function deleteOperationalWebhook(
  applicationId: string,
  webhookId: string
): Promise<ApiResponse<{ success: boolean }>> {
  return request<{ success: boolean }>('DELETE', opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}`));
}

export async function getOperationalWebhookLogs(
  applicationId: string,
  webhookId: string,
  limit?: number
): Promise<ApiResponse<{ data: OperationalWebhookLog[] }>> {
  const query = limit ? `?limit=${limit}` : '';
  return request<{ data: OperationalWebhookLog[] }>('GET', opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}/logs${query}`));
}

export async function testOperationalWebhook(
  applicationId: string,
  webhookId: string
): Promise<ApiResponse<{ success: boolean; sent: number; failed: number; message: string }>> {
  return request<{ success: boolean; sent: number; failed: number; message: string }>(
    'POST',
    opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}/test`)
  );
}

export async function rotateOperationalWebhookSecret(
  applicationId: string,
  webhookId: string
): Promise<ApiResponse<{ data: { secret: string }; warning: string }>> {
  return request<{ data: { secret: string }; warning: string }>(
    'POST',
    opWebhookPath(applicationId, `/${encodeURIComponent(webhookId)}/rotate-secret`)
  );
}

// ============================================================================
// Public Event Catalog
// (unauthenticated docs surface — any org's published event types, looked up by org slug)
// ============================================================================

export interface PublicCatalogEventTypeSummary {
  name: string;
  displayName: string | null;
  description: string | null;
  category: string | null;
  hasSchema: boolean;
  schemaVersion: number | null;
  hasExamplePayload: boolean;
  documentationUrl: string | null;
  publishedAt: string | null;
}

export interface PublicCatalogEventTypeDetail {
  name: string;
  displayName: string | null;
  description: string | null;
  category: string | null;
  schema: unknown;
  schemaVersion: number | null;
  examplePayload: unknown;
  documentationUrl: string | null;
  publishedAt: string | null;
}

export async function getPublicCatalog(
  orgSlug: string
): Promise<ApiResponse<{ organization: { name: string; slug: string }; eventTypes: PublicCatalogEventTypeSummary[] }>> {
  return request('GET', `/api/event-catalog/${encodeURIComponent(orgSlug)}`);
}

export async function getPublicCatalogEventType(
  orgSlug: string,
  eventTypeName: string
): Promise<ApiResponse<{ organization: { name: string; slug: string }; eventType: PublicCatalogEventTypeDetail }>> {
  return request('GET', `/api/event-catalog/${encodeURIComponent(orgSlug)}/${encodeURIComponent(eventTypeName)}`);
}
