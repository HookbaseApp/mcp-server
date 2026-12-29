# Hookbase MCP Server

An MCP (Model Context Protocol) server that exposes the Hookbase webhook relay API as tools for AI assistants like Claude.

## Quick Start

### 1. Get your API key

Get your API key from the [Hookbase dashboard](https://www.hookbase.app) under Settings → API Keys.

### 2. Add to Claude Desktop

Add to your Claude Desktop config file:

**macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
**Linux**: `~/.config/claude/claude_desktop_config.json`
**Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "hookbase": {
      "command": "npx",
      "args": ["-y", "@hookbase/mcp-server"],
      "env": {
        "HOOKBASE_API_KEY": "whr_live_your_key_here"
      }
    }
  }
}
```

### 3. Restart Claude Desktop

Restart Claude Desktop to load the MCP server. You can now ask Claude to manage your webhooks!

## Alternative Installation

### Global install

```bash
npm install -g @hookbase/mcp-server
```

Then use in Claude Desktop config:

```json
{
  "mcpServers": {
    "hookbase": {
      "command": "hookbase-mcp",
      "env": {
        "HOOKBASE_API_KEY": "whr_live_your_key_here"
      }
    }
  }
}
```

### From source

```bash
git clone https://github.com/HookbaseApp/mcp-server.git
cd mcp-server
npm install
npm run build
```

## Remote / Hosted (HTTP)

The `npx` setup above runs the server **locally over stdio**, which suits Claude Desktop and Cursor, since they spawn a local process. Clients that can't spawn a process, such as ChatGPT and Claude on the web, use the hosted endpoint instead. It serves the same tools, resources, and prompts over a stateless [Streamable HTTP](https://modelcontextprotocol.io/specification/basic/transports) endpoint:

```
https://mcp.hookbase.app/mcp
```

### Sign in with OAuth (ChatGPT, Claude)

Add the URL as a custom connector and choose OAuth: in Claude under **Customize → Connectors → Add custom connector**, in ChatGPT under **Plugins → Add custom MCP server**. The client sends you to Hookbase to approve it. An owner or admin picks one organization and the access:

- **Read only** (the default)
- **Read and write**
- **Read and write, plus deleting and rotating secrets**

Tools outside the access are hidden, and a connected app can never create, delete or rotate API keys. Connections are listed, and can be revoked, under **Settings → Connected Apps**, and one unused for 30 days ends.

- The server is an OAuth 2.1 authorization server. Its metadata is at `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource/mcp`.
- Clients identify themselves with a Client ID Metadata Document (CIMD). There's no dynamic client registration.
- Full steps: [Sign in from ChatGPT or Claude](https://www.hookbase.app/docs/receive/mcp#sign-in-from-chatgpt-or-claude).

### API key

Other clients send a Hookbase API key as a bearer token:

```
POST https://mcp.hookbase.app/mcp
Authorization: Bearer whr_live_your_key_here
```

```json
{
  "mcpServers": {
    "hookbase": {
      "url": "https://mcp.hookbase.app/mcp",
      "headers": {
        "Authorization": "Bearer whr_live_your_key_here"
      }
    }
  }
}
```

- The organization is resolved from the key. Sending an API key is a Hookbase extension: the MCP authorization spec expects OAuth.
- The endpoint is stateless (no sessions) and CORS-enabled for browser-based clients.

## Configuration

| Variable | Required | Description |
|----------|----------|-------------|
| `HOOKBASE_API_KEY` | Yes | Your Hookbase API key (starts with `whr_`) |
| `HOOKBASE_API_URL` | No | API URL override (default: https://api.hookbase.app) |
| `HOOKBASE_NO_CACHE` | No | Set to `1` to disable the org-resolution cache |

The organization is automatically detected from your API key. The result is cached at `~/.config/hookbase/mcp.json` (or `$XDG_CONFIG_HOME/hookbase/mcp.json`) so subsequent boots skip the `/api/auth/me` round-trip. Delete the file to force a refresh.

## Available Tools (161)

### Inbound Webhooks

#### Sources
Every `source_id` accepts the source's ID or its slug.

- `hookbase_list_sources` - List webhook sources (paged: `page`, `page_size` up to 100, default 20; returns `pagination.total`; each source carries its `verificationMethod` and `connection` summary or null)
- `hookbase_get_source` - Get source details (secret masked; includes `verificationMethod` / `verificationHeader` / `awaitingSigningSecret` / `verifiesWithoutSecret` / `catalogProvider` / `connection`)
- `hookbase_create_source` - Create new source; accepts `signing_secret` (required for vendor-issued and public-key providers) and `verify_token` (WhatsApp/Meta), returns `ingestUrl` and the generated `signingSecret` / `verifyToken` once. Pass `catalog_provider` (the catalog entry id, create-only) for vendors whose catalog `hookbaseProvider` is `custom`. `verification_method` (`signature` by default, or `bearer` / `basic` / `header` with `verification_header`) checks a static credential in a header instead of the provider's signature; `signing_secret` is then that credential, generated when omitted (a typed one: 16-1024 visible ASCII characters, no spaces, at least 8 distinct; for `basic`, the password), and `reject_invalid_signatures` defaults to true. Refused for published-key providers (`wise`, `wise-sandbox`, `aws-sns`)
- `hookbase_update_source` - Update source config, including `signing_secret` (null removes it), `verify_token` (null regenerates it) and `verification_method` / `verification_header` (switching between `signature` and a header method, or into or out of `basic`, needs `signing_secret` in the same call, except back to `signature` on `asana` / `notion` and published-key providers; switching into a header method turns `reject_invalid_signatures` on unless sent)
- `hookbase_delete_source` - Delete a source (cascades to its routes, their deliveries, and every event ever ingested through it)
- `hookbase_rotate_source_secret` - Generate a new signing secret (no grace period - old secret stops working immediately; always allowed for `bearer` / `basic` / `header` sources; otherwise 400 for built-in-key, public-key, vendor-issued and secret-after-registration providers)
- `hookbase_reveal_source_secret` - Reveal the full stored signing secret
- `hookbase_get_source_verify_token` - Read a WhatsApp/Meta source's verify token
- `hookbase_rotate_source_verify_token` - Generate a new WhatsApp/Meta verify token
- `hookbase_get_source_pending_verification` - Show a verification token the vendor (Notion) delivered during registration
- `hookbase_adopt_source_pending_verification` - Make that pending token the source's signing secret (400 on a `bearer` / `basic` / `header` source)
- `hookbase_get_source_schema_baseline` - The payload schema inferred from the events a source receives (field names and types only, merged across event types, rebuilt hourly from up to 100 recent payloads; `null` until the first run), the declared schema if a route validates against one, and drift state. Pro and Business

#### Connected Sources
A source connected to Stripe, GitHub or Paddle has a webhook Hookbase registered at the provider with a provider API key, and recovery gets it the events the provider failed to deliver. Connecting and replacing the provider key take that key, so this server has no tool for them: use the Hookbase dashboard, an SDK, the CLI or Terraform. Errors carry the API's `code`, plus `reason` (refused recovery runs) and `retryAfter` (429s) when it sends them.

- `hookbase_get_source_connection` - The source's provider connection (status, account, events, recovery state, last run); `connection: null` when not connected. The key is never returned
- `hookbase_list_source_recovery_items` - The recovery ledger, newest first: each missed event's method (`self_ingest` / `redelivery` / `replay`) and status (filter with `status` = `pending` / `recovered` / `gave_up`; `limit` 1-100, default 50)
- `hookbase_run_source_recovery` - Recover missed events now (Pro and Business). A refusal is a 409 with `code: RECONCILE_REFUSED` and a `reason` (`pending`, `credential_invalid`, `disabled`, `running`, `too_soon`)
- `hookbase_set_source_recovery` - Turn recovery on or off (`reconcile_enabled` only; turning it on needs Pro or Business)
- `hookbase_disconnect_source` - Delete the webhook at the provider and the stored key, and stop recovery; returns `remoteRemoved` / `retrying` / `message`. The source keeps its settings and signing secret

#### Provider Catalog
- `hookbase_list_providers` - List supported webhook providers (filter by category/search) with the `provider` value to use and who issues the secret
- `hookbase_get_provider` - Full setup detail for one provider: secret source/label/instructions, verify token, setup guide, event types
- `hookbase_get_provider_sample_payload` - The catalog's sample payload for one event type (static example data; only some event types have one, and the error lists those that do)

#### Destinations
- `hookbase_list_destinations` - List destinations, each with its `purpose` (`live` or `shadow`) (paged: `page`, `page_size` up to 100, default 20; returns `pagination.total`)
- `hookbase_get_destination` - Get destination details, including `purpose` and `hasSigningSecret` (never the secret)
- `hookbase_create_destination` - Create new destination: HTTP, queue (SQS, EventBridge, Service Bus, Pub/Sub, OCI Queue), storage (S3, R2, GCS, Azure Blob), or a bridge that publishes outbound events. An HTTP destination's `signingSecret` (verifies the `webhook-signature` header) is returned once. `purpose: "shadow"` makes a [shadow destination](#shadow-traffic)
- `hookbase_update_destination` - Update destination config (returns a confirmation only; `type` and `purpose` can't change)
- `hookbase_delete_destination` - Delete a destination (cascades to its routes and their deliveries, including pending/queued ones)
- `hookbase_test_destination` - Test destination connectivity (a dry run for bridges, with an optional sample payload)
- `hookbase_reveal_destination_secret` - Reveal an HTTP destination's signing secret (audit-logged), with `previousSecretExpiresAt` during a rotation's grace period
- `hookbase_rotate_destination_secret` - Issue a new HTTP destination signing secret; for `grace_period_seconds` (default 3600, 0 to 86400) deliveries carry both signatures
- `hookbase_pull_fixtures` - Test fixtures for an HTTP destination: the requests Hookbase would send it, with personal data and secrets replaced by fakes. `mode: "events"` (default) renders recent real events (needs `events:export`, Pro and Business); `mode: "catalog"` renders the provider catalog's samples. `limit` 1-50 (default 5), `per_type` 1-5, filters `event_types` (`*` glob) / `event_ids` / `route_ids`, extra `scrub` paths (keys joined by `.`, `[*]` or `.*` for every element or key, `[0]` for one element, `["key"]` for a key with dots, e.g. `data.items[*].owner`). 30 calls a minute; 503 `FIXTURE_SCRUB_UNAVAILABLE` when the API has no scrubbing key. Audit-logged

#### Routes
- `hookbase_list_routes` - List routes, with each route's hold setting (`holdOnCircuitOpen`), `mode` (`live` / `shadow`) and `sampleRate` (paged: `page`, `page_size` up to 100, default 20; returns `pagination.total`)
- `hookbase_get_route` - Get route details, including `mode`, `sampleRate` and `heldCount` (deliveries held while its circuit is open, counted to 10,000; `heldCountCapped` means more)
- `hookbase_create_route` - Create source→destination route; `hold_on_circuit_open: false` dead-letters deliveries while the circuit is open instead of holding them (default `true`). A shadow route takes `sample_rate`; `mode` asserts the destination's purpose
- `hookbase_update_route` - Update route config, including `hold_on_circuit_open` and a shadow route's `sample_rate` (returns a confirmation only)
- `hookbase_delete_route` - Delete a route (only its own delivery history; source/destination/filter/transform are untouched)

#### Shadow Traffic
A shadow destination (`purpose: "shadow"` on `hookbase_create_destination`, Pro and Business) receives sampled copies of your production webhooks with personal data always replaced by realistic fakes, for new code on a tunnel or a preview deployment. It is an HTTP destination with no static IP, and its URL is an external URL or one of your tunnels (`https://api.hookbase.app/t/<subdomain>`, optionally followed by a path). Its purpose never changes. Every route to it is a shadow route (`mode: "shadow"`): `sample_rate` (0.0001 to 1, default 1) is the share of matching events copied, chosen deterministically. Each copy is sent once with no retries, signed with the shadow destination's secret, with `X-Hookbase-Shadow: 1` and a `webhook-id` starting with `shd_`; it is skipped when its event is over 15 minutes old. Copies never create deliveries and don't affect event status, analytics, alerts or billing, and a replay can't target a shadow destination. See the [Shadow Traffic guide](https://www.hookbase.app/docs/receive/guide/shadow-traffic).

- `hookbase_list_shadow_deliveries` - A shadow route's copy log, newest first: each copy's `status` (`sending` / `delivered` / `failed` / `skipped` / `unknown`), `reason`, `statusCode`, `latencyMs`, `responseExcerpt` and `scrubbedValues` (`limit` 1-100, default 50; pass `nextCursor` as `cursor`)

#### Events
- `hookbase_list_events` - Query events with filters
- `hookbase_tail_events` - Poll for events newer than a previous call (lightweight monitoring, not a live stream; to wait for the next event use `hookbase_wait_for_event`)
- `hookbase_wait_for_event` - Wait up to 25 seconds (`timeout_seconds`, default 20) for the next event (`source_id`, `event_type` with `*` glob) or delivery change (`event_id`, `statuses`), from the API's live stream. Returns metadata only, or `matched: false`; pass the returned `cursor` as `since` to continue without gaps. The API checks every 5 seconds, and a large burst can be missed
- `hookbase_get_event` - Get event with payload & deliveries (`recovery` says when connected-source recovery delivered it)
- `hookbase_get_event_debug` - Get cURL command to replay event

#### Deliveries
- `hookbase_list_deliveries` - Query deliveries. `status` is one of `pending`, `delivered`, `failed`, `failed_over`, `schema_failed`, `throttled`, `awaiting_retry` or `held`; `pending` also returns `awaiting_retry` and `held` rows. Held rows carry `holdExpiresAt`
- `hookbase_get_delivery` - Get delivery details with response (and `holdExpiresAt` while held)
- `hookbase_replay_delivery` - Retry a failed delivery
- `hookbase_bulk_replay` - Retry multiple failed deliveries (up to 100 IDs)
- `hookbase_replay_with_edit` - Replay one delivery with one-shot payload/destination/transform/header overrides
- `hookbase_list_delivery_clusters` - List failure clusters aggregated by fingerprint (route + destination + status + normalized error)
- `hookbase_replay_cluster` - Replay every delivery matching a cluster fingerprint in one call

#### Tunnels
- `hookbase_list_tunnels` - List localhost tunnels
- `hookbase_create_tunnel` - Create new tunnel
- `hookbase_get_tunnel_status` - Check tunnel connection
- `hookbase_delete_tunnel` - Delete a tunnel (disconnects any live connection and its request log)

#### Cron
- `hookbase_list_cron_jobs` - List scheduled jobs
- `hookbase_get_cron_job` - Get a single cron job
- `hookbase_create_cron_job` - Create a scheduled job
- `hookbase_update_cron_job` - Update a scheduled job
- `hookbase_delete_cron_job` - Delete a scheduled job
- `hookbase_trigger_cron` - Manually trigger a job

#### Cron Groups
- `hookbase_list_cron_groups` - List cron groups
- `hookbase_get_cron_group` - Get a cron group
- `hookbase_create_cron_group` - Create a cron group
- `hookbase_update_cron_group` - Rename / reorder / collapse a group
- `hookbase_delete_cron_group` - Delete a group (jobs become ungrouped)

#### API Pollers
For upstream APIs that only expose a REST endpoint to poll (no webhooks) — re-emits new/changed items as inbound events.
- `hookbase_list_api_pollers` - List API pollers
- `hookbase_get_api_poller` - Get a single poller
- `hookbase_create_api_poller` - Create a poller (schedule + target URL + response parsing)
- `hookbase_update_api_poller` - Update a poller
- `hookbase_delete_api_poller` - Delete a poller
- `hookbase_trigger_api_poller` - Manually run a poller immediately

#### Analytics
- `hookbase_get_analytics` - Get dashboard metrics

### Routing Primitives

These define the filters, transforms, and schemas you attach to routes via `filter_id`, `transform_id`, and `schema_id`.

#### Filters
- `hookbase_list_filters` - List filter definitions
- `hookbase_get_filter` - Get a filter with conditions
- `hookbase_create_filter` - Create a reusable filter
- `hookbase_update_filter` - Update name / conditions / logic, or turn the filter off and on with `is_active` (while it is off, routes that use it by filter id forward every event)
- `hookbase_delete_filter` - Delete a filter

#### Transforms
- `hookbase_list_transforms` - List transforms (JSONata / JS / TS / Liquid / XSLT / JMESPath / JSON Logic / jq)
- `hookbase_get_transform` - Get a transform's source code
- `hookbase_create_transform` - Create a transform (server-side validated)
- `hookbase_update_transform` - Update a transform
- `hookbase_delete_transform` - Delete a transform
- `hookbase_test_transform` - Run a transform against a sample payload, optionally with request `headers` (only `content-type`, `user-agent`, `x-github-event`, `x-gitlab-event`, `stripe-signature` and `x-hookbase-hop` reach the transform; the rest are listed in `droppedHeaders`)

#### Schemas
- `hookbase_list_schemas` - List JSON Schema definitions
- `hookbase_get_schema` - Get a schema
- `hookbase_create_schema` - Create a JSON Schema
- `hookbase_update_schema` - Update a schema
- `hookbase_delete_schema` - Delete a schema
- `hookbase_validate_against_schema` - Validate a payload against a stored schema

### Alerts & Notifications

#### Alert Rules
- `hookbase_list_alert_rules` - List alert rules
- `hookbase_get_alert_rule` - Get an alert rule
- `hookbase_create_alert_rule` - Create a rule (silence / failure rate / latency / volume / anomaly / schema drift / provider change)
- `hookbase_update_alert_rule` - Update a rule
- `hookbase_delete_alert_rule` - Delete a rule
- `hookbase_test_alert_rule` - Fire a test notification through all attached channels

#### Notification Channels
- `hookbase_list_notification_channels` - List channels (sensitive fields masked)
- `hookbase_get_notification_channel` - Get a channel
- `hookbase_create_notification_channel` - Create channel (email / slack / webhook / teams / pagerduty / discord)
- `hookbase_update_notification_channel` - Update name / config / active state
- `hookbase_delete_notification_channel` - Delete a channel

### Outbound Webhooks

Send webhooks to your customers' endpoints with built-in retries, signature verification, and circuit breakers.

#### Webhook Applications
Applications represent a customer or integration that receives your outbound webhooks.
- `hookbase_list_applications` - List webhook applications
- `hookbase_get_application` - Get application details and statistics
- `hookbase_create_application` - Create new application
- `hookbase_update_application` - Update application config or disable
- `hookbase_delete_application` - Delete application (cascades to endpoints)

#### Webhook Endpoints
Endpoints are the URLs where webhooks are delivered.
- `hookbase_list_endpoints` - List endpoints with filters, with each endpoint's hold setting (`holdOnCircuitOpen`) and async acknowledgement setting (`asyncAckEnabled`)
- `hookbase_get_endpoint` - Get endpoint details with circuit breaker state, `heldCount` (messages held while its circuit is open, counted to 10,000; `heldCountCapped` means more), `asyncAckEnabled` and `ackTimeoutSeconds`
- `hookbase_create_endpoint` - Create endpoint (returns signing secret); `hold_on_circuit_open: false` dead-letters messages while the circuit is open instead of holding them (default `true`); `async_ack_enabled: true` makes an HTTP 202 wait for the receiver's ack, within `ack_timeout_seconds` (60–86400, default 3600; Pro and Business)
- `hookbase_update_endpoint` - Update endpoint URL or config, including `hold_on_circuit_open`, `async_ack_enabled` and `ack_timeout_seconds`
- `hookbase_delete_endpoint` - Delete endpoint
- `hookbase_rotate_endpoint_secret` - Rotate signing secret with grace period
- `hookbase_reset_endpoint_circuit` - Reset circuit breaker to closed state

#### Webhook Subscriptions
Subscriptions connect endpoints to the event types they should receive.
- `hookbase_list_subscriptions` - List subscriptions
- `hookbase_get_subscription` - Get subscription details
- `hookbase_create_subscription` - Subscribe endpoint to event type
- `hookbase_update_subscription` - Update filter or transform
- `hookbase_delete_subscription` - Remove subscription

#### Event Types
Event types define the kinds of webhooks you can send.
- `hookbase_list_event_types` - List event type definitions
- `hookbase_get_event_type` - Get event type with schema
- `hookbase_create_event_type` - Create event type (e.g., "order.created")
- `hookbase_update_event_type` - Update, deprecate, or publish/unpublish an event type to the public catalog
- `hookbase_delete_event_type` - Delete event type

#### Public Event Catalog
Read-only, unauthenticated docs surface for an org's published (`is_public`) event types — lets integrators browse event names/schemas without dashboard access.
- `hookbase_get_public_catalog` - List published event types (defaults to your org; any org_slug works)
- `hookbase_get_public_catalog_event_type` - Get schema + example payload for one published event type

#### Send Events & Track Messages
- `hookbase_send_event` - Send webhook event to subscribed endpoints (`messagesHeld` counts messages held because their endpoint's circuit is open, when there are any)
- `hookbase_list_outbound_messages` - List delivery records. `status` is one of `pending`, `processing`, `success`, `awaiting_retry`, `held`, `awaiting_pull`, `fifo_waiting`, `awaiting_ack`, `failed`, `exhausted` or `dlq`. Held messages carry `holdExpiresAt`; `awaiting_ack` messages carry `ackDeadline`
- `hookbase_get_outbound_message` - Get message details (and `ackDeadline` while `awaiting_ack`)
- `hookbase_get_message_attempts` - Get delivery attempt history. An attempt answered with HTTP 202 on an async-ack endpoint is `accepted` until acked; `errorType` is `ack_failed` or `ack_timeout` when the receiver reported a failure or missed the deadline, and `ackedAt` / `ackMessage` / `ackResult` hold the receiver's ack
- `hookbase_replay_message` - Replay failed message
- `hookbase_get_outbound_stats` - Get delivery statistics by status, including `awaitingAck`

#### Webhook Analytics
- `hookbase_get_webhook_analytics` - Status counts, success rate, latency percentiles, top failing endpoints, error types, DLQ reasons, chart series
- `hookbase_get_webhook_endpoint_analytics` - Per-endpoint stats with circuit-breaker state and recent attempts

#### Operational Webhooks
Meta-webhooks, scoped to an application, that notify you of delivery-health events (exhausted messages, circuit breaker open/close, endpoint disabled) and optionally endpoint CRUD — separate from the application's actual outbound traffic.
- `hookbase_list_operational_webhooks` - List operational webhooks for an application
- `hookbase_get_operational_webhook` - Get details and delivery counters
- `hookbase_create_operational_webhook` - Create one (signing secret returned once)
- `hookbase_update_operational_webhook` - Update URL, subscribed events, or enabled state
- `hookbase_delete_operational_webhook` - Delete one
- `hookbase_get_operational_webhook_logs` - Get recent delivery logs
- `hookbase_test_operational_webhook` - Send a test event of every type
- `hookbase_rotate_operational_webhook_secret` - Rotate signing secret (no grace period)

### Org Administration

#### API Keys
- `hookbase_list_api_keys` - List API keys (key prefix only, never raw)
- `hookbase_create_api_key` - Create API key (raw key returned ONCE — store immediately)
- `hookbase_delete_api_key` - Revoke an API key

#### Audit Logs
Business plan only: on every other plan these return 403 `FEATURE_DISABLED`, whatever the role or key.
- `hookbase_list_audit_logs` - Query org audit log entries with filters
- `hookbase_list_audit_log_actions` - List distinct action types in audit log
- `hookbase_list_audit_log_users` - List distinct users in audit log

#### Redaction Policies
Strip or mask sensitive fields from payloads before storage and/or delivery.
- `hookbase_list_redaction_policies` - List policies (optionally filter by source)
- `hookbase_get_redaction_policy` - Get a policy with its full ruleset
- `hookbase_create_redaction_policy` - Create a policy (rules: path / field_name / regex_value / header → redact / mask / hash / remove)
- `hookbase_update_redaction_policy` - Update a policy (PUT — full state)
- `hookbase_delete_redaction_policy` - Delete a policy
- `hookbase_preview_redaction_policy` - Preview a ruleset against a sample payload without saving

#### Scheduled Sends
One-shot HTTP requests scheduled for a future time.
- `hookbase_list_scheduled_sends` - List scheduled sends with status filter
- `hookbase_get_scheduled_send` - Get a scheduled send
- `hookbase_create_scheduled_send` - Schedule an HTTP request
- `hookbase_update_scheduled_send` - Update a pending scheduled send
- `hookbase_cancel_scheduled_send` - Cancel a pending or failed send
- `hookbase_send_scheduled_send_now` - Trigger immediately, ignoring scheduled_for

#### Test Webhook Bins
Ephemeral, anonymous webhook collectors for ad-hoc integration testing (not org-scoped — anyone with the bin ID can read).
- `hookbase_create_bin` - Create a new bin (rate-limited 10/IP/day)
- `hookbase_get_bin` - Get bin metadata + 50 most recent events
- `hookbase_list_bin_events` - Paginated event list (summary)
- `hookbase_get_bin_event` - Get a single event with full headers and body
- `hookbase_update_bin_response` - Configure the response the bin returns to incoming requests

#### Signature Testing
- `hookbase_verify_signature` - Check whether a webhook signature matches a payload and secret, using the same logic as inbound ingest verification

## Available Resources

In addition to tools, the server exposes read-only **resources** at stable URIs that AI assistants can fetch directly. Resources support listing, so clients can enumerate the available items per template.

- `hookbase://sources/{sourceId}/ingest-url` — Public ingest URL for an inbound source. POST a webhook body here to push it through the source's routes.
- `hookbase://tunnels/{tunnelId}/ws-url` — WebSocket URL for a tunnel client to connect to. **Embeds the tunnel auth token — treat as a secret.** If the token is no longer available, regenerate it via the tunnel API.
- `hookbase://endpoints/{endpointId}` — Outbound webhook endpoint metadata: URL, circuit-breaker state, lifetime delivery counters, and recent activity timestamps.

## Example Prompts

Once configured, you can ask Claude things like:

### Inbound Webhooks
- "List all my webhook sources"
- "Show me failed deliveries from the last hour"
- "Create a new source for Stripe webhooks"
- "Which providers do you support for e-commerce, and do I need to paste a secret for Shopify?"
- "What's my webhook success rate for the last 24 hours?"
- "Replay all failed deliveries for the payment-service destination"
- "Test my Slack notification destination"
- "Create a route from my GitHub source to my CI/CD destination"

### Outbound Webhooks
- "Create a webhook application for Acme Corp"
- "Add an endpoint https://acme.com/webhooks to the Acme application"
- "Create an event type called order.created for order events"
- "Subscribe Acme's endpoint to order.created events"
- "Send a test order.created event with this payload: {orderId: '123', total: 99.99}"
- "Show me all failed outbound messages"
- "Replay the failed message to Acme's endpoint"
- "What's the circuit breaker status for Acme's endpoint?"
- "Reset the circuit breaker for endpoint X"
- "Rotate the signing secret for Acme's endpoint with a 2-hour grace period"
- "List all endpoints that have their circuit breaker open"
- "How many messages are held for Acme's endpoint, and when do their holds end?"
- "Which messages are still waiting for Acme's endpoint to acknowledge them, and when are their deadlines?"
- "Get delivery statistics for outbound webhooks"

## Debugging with the MCP Inspector

Want to try the tools out before wiring the server into a client? The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) opens a browser UI where you can list and call tools and read resources against your real org:

```bash
HOOKBASE_API_KEY=whr_... npx -y @modelcontextprotocol/inspector npx -y @hookbase/mcp-server
```

## Using the tools without MCP

`@hookbase/mcp-server/catalog` exports the same tools for a host that runs them itself; the Hookbase dashboard's AI Assistant uses it. Each tool has its JSON Schema (`toolInputSchema`), an argument check (`parseToolArgs`), MCP annotations, and `routes`: every API route its handler calls. Run a handler inside `runWithConfig`, optionally with your own `fetch`:

```ts
import { allTools, runWithConfig } from '@hookbase/mcp-server/catalog';

const tool = allTools.find((t) => t.name === 'hookbase_list_sources')!;
const result = await runWithConfig(
  { apiUrl: 'https://api.hookbase.app', apiKey: 'whr_...', orgId: '...', orgSlug: 'acme' },
  () => tool.handler({}),
  { fetch: myFetch },
);
```

## Troubleshooting

### "Missing HOOKBASE_API_KEY"
Make sure your API key is set in the `env` section of your Claude Desktop config.

### "Invalid API key"
Check that your API key starts with `whr_` and is valid in the Hookbase dashboard.

### Server not appearing in Claude
1. Check the config file path is correct for your OS
2. Ensure the JSON is valid (no trailing commas)
3. Restart Claude Desktop completely

## License

MIT
