/**
 * Provider catalog tools for MCP server
 *
 * Wraps Hookbase's public provider catalog (GET /api/catalog/providers), the same data the
 * dashboard's create-source dialog uses. It answers the two questions an agent cannot guess when
 * creating a source for a named vendor: which `provider` value to send (the catalog's
 * hookbaseProvider, which can differ from its id) and whether the user has to paste a secret.
 */

import { z } from '../lib/zod.js';
import * as api from '../lib/api.js';

const SECRET_SOURCE_DESC =
  'signatureVerification.secretSource says who produces the credential a source stores: ' +
  '"provider" — the vendor issues it; ask the user to copy it from the vendor (see secretInstruction) ' +
  'and pass it as signing_secret to hookbase_create_source, which rejects the create without it for ' +
  'format-checked vendor keys; for the rest a create without it stores no secret (awaitingSigningSecret=true, events unverified until it is set). "public_key" — the vendor\'s public verification key; ask the user to paste it. ' +
  '"operator" — the vendor only has an input field; omit signing_secret, Hookbase generates one, and the ' +
  'user pastes the returned signingSecret into the vendor. "either" — the vendor issues a secret and ' +
  'also accepts one typed in (e.g. Tally, Bitbucket, Jira, Heroku, Calendly, LaunchDarkly, Sumsub): if ' +
  'the user already has the vendor\'s secret, pass it as signing_secret; otherwise omit it, Hookbase ' +
  'generates one, and the user pastes the returned signingSecret into the vendor (secretInstruction ' +
  'covers both). Hookbase can rotate it, as for "operator". "built_in" — the vendor publishes one key ' +
  'Hookbase already has; send no secret (the API rejects one) — events are still verified. "none" — the ' +
  'vendor does not sign (or Hookbase cannot verify it); no secret needed. secretAfterRegistration=true ' +
  'means the vendor issues its secret only after the ingest URL is registered: create the source ' +
  'without one, then set it later (Notion\'s token is parked — see hookbase_get_source_pending_verification). ' +
  'secretSource describes the provider\'s signature only: a source created with verification_method ' +
  '"bearer", "basic" or "header" checks a static credential instead, whatever the secretSource.';

const CATEGORIES =
  'payments, developer-tools, e-commerce, communication, email, crm, auth, infrastructure, monitoring, ' +
  'productivity, forms, analytics, fintech';

export const providerCatalogTools = [
  {
    name: 'hookbase_list_providers',
    description: 'List the webhook providers in Hookbase\'s catalog (Stripe, GitHub, Shopify, WhatsApp, ...), optionally filtered by category or a search term matched against name, description and category. Each entry gives the catalog id, the hookbaseProvider value to pass as provider to hookbase_create_source (it can differ from the id — several catalog entries map to "custom"), and a signature-verification summary. ' + SECRET_SOURCE_DESC + ' Call hookbase_get_provider for the full instructions before asking the user for a secret.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /api/catalog/providers'],
    inputSchema: z.object({
      category: z.string().optional().describe(`Only providers in this category: ${CATEGORIES}`),
      search: z.string().optional().describe('Case-insensitive text matched against provider name, description and category (e.g. "stripe", "whatsapp")'),
    }).strict(),
    handler: async (args: { category?: string; search?: string }) => {
      const result = await api.listProviders({ category: args.category, search: args.search });
      if (result.error) {
        return { error: result.error };
      }
      const providers = result.data?.providers ?? [];
      return {
        providers: providers.map(p => ({
          id: p.id,
          name: p.name,
          category: p.category,
          hookbaseProvider: p.hookbaseProvider,
          hasSignatureVerification: p.hasSignatureVerification,
          // Older API deployments omit the summary on list items; the detail call always has it.
          signatureVerification: p.signatureVerification ?? null,
        })),
        total: result.data?.total ?? providers.length,
        categories: result.data?.categories ?? [],
        ...(providers.some(p => p.signatureVerification === undefined)
          ? { note: 'signatureVerification is missing for some entries; call hookbase_get_provider for those.' }
          : {}),
      };
    },
  },
  {
    name: 'hookbase_get_provider',
    description: 'Get one catalog provider\'s full setup detail: hookbaseProvider (the provider value for hookbase_create_source), signatureVerification (algorithm, headerName, kind, secretSource, secretLabel — the vendor\'s own name for the credential, secretInstruction — where the user copies it from or pastes it into, secretPlaceholder, secretFormat, secretAfterRegistration, and verifyToken {label, instruction} for Meta/WhatsApp, whose create response returns a verify token the user enters in Meta), setupGuide steps, docsUrl, ipRanges, and the event type names (hookbase_get_provider_sample_payload returns an event type\'s sample payload). ' + SECRET_SOURCE_DESC,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /api/catalog/providers/:provider'],
    inputSchema: z.object({
      provider_id: z.string().describe('Catalog provider id from hookbase_list_providers (e.g. "stripe", "github", "mollie-nextgen")'),
    }).strict(),
    handler: async (args: { provider_id: string }) => {
      const result = await api.getProvider(args.provider_id);
      if (result.error) {
        return { error: result.error };
      }
      const p = result.data?.provider;
      return {
        // samplePayloads is left out: it is large and only useful for testing, not setup.
        provider: p ? {
          id: p.id,
          name: p.name,
          category: p.category,
          description: p.description,
          hookbaseProvider: p.hookbaseProvider,
          docsUrl: p.docsUrl,
          signatureVerification: p.signatureVerification,
          setupGuide: p.setupGuide ?? [],
          ipRanges: p.ipRanges ?? null,
          eventTypes: (p.eventTypes ?? []).map(e => e.type),
        } : null,
      };
    },
  },
  {
    name: 'hookbase_get_provider_sample_payload',
    description: 'Get the catalog\'s sample payload for one of a provider\'s event types: an example of the JSON body the vendor sends, for writing a transform, filter or schema, or a test, before any real event has arrived. '
      + 'It is static catalog data, not a real event: ids and values are placeholders, and a vendor\'s real payloads can carry more fields. '
      + 'Only some event types have a sample; asking for one without a sample returns an error that lists eventTypesWithSamples. '
      + 'For the shape of the events a source actually receives, see hookbase_get_source_schema_baseline; to send a sample through a route, see hookbase_send_event.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    routes: ['GET /api/catalog/providers/:provider'],
    inputSchema: z.object({
      provider_id: z.string().describe('Catalog provider id from hookbase_list_providers (e.g. "stripe", "github")'),
      event_type: z.string().describe('The event type, exactly as hookbase_get_provider lists it (e.g. "charge.succeeded")'),
    }).strict(),
    handler: async (args: { provider_id: string; event_type: string }) => {
      const result = await api.getProvider(args.provider_id);
      if (result.error) {
        return api.toolError(result);
      }
      const p = result.data?.provider;
      if (!p) {
        return { error: 'Provider not found' };
      }
      const samples = p.samplePayloads ?? {};
      const eventTypesWithSamples = Object.keys(samples);
      const payload = Object.prototype.hasOwnProperty.call(samples, args.event_type) ? samples[args.event_type] : undefined;
      if (payload === undefined) {
        const known = (p.eventTypes ?? []).some(e => e.type === args.event_type);
        return {
          error: known
            ? `The catalog has no sample payload for ${p.id} event type "${args.event_type}"`
            : `${p.id} has no event type "${args.event_type}" in the catalog`,
          eventTypesWithSamples,
        };
      }
      return {
        providerId: p.id,
        providerName: p.name,
        eventType: args.event_type,
        description: (p.eventTypes ?? []).find(e => e.type === args.event_type)?.description ?? null,
        payload,
        note: 'Static example from the catalog, not a real event: values are placeholders.',
      };
    },
  },
];
