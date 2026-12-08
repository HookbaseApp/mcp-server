/**
 * How the Worker's API-key path reaches the Hookbase API (CONTRACT.md R2.5).
 *
 * With the `API` service binding (the deployed Worker), every API request goes over it: no trip
 * through the zone's front door, and `global_fetch_strictly_public` (set for CIMD) never applies.
 * The incoming request's `cf-connecting-ip` is forwarded, so the API's per-IP limiter and audit
 * log see the caller, not one shared address (the same as api's src/assistant/dispatch.ts).
 *
 * Without the binding (the stdio transport, Node tests) the tools keep the global fetch.
 */

import type { Fetch } from '../lib/context.js';

/** A service binding's fetch. */
export interface ServiceFetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

/** The fetch for API requests made on behalf of `incoming`, or undefined for the global fetch. */
export function apiBindingFetch(binding: ServiceFetcher | undefined, incoming: Request): Fetch | undefined {
  if (!binding) return undefined;
  const ip = incoming.headers.get('cf-connecting-ip');
  return (input, init) => {
    const request = new Request(input instanceof URL ? input.toString() : input, init);
    // Only the caller's own address, never one a tool or caller supplied.
    request.headers.delete('cf-connecting-ip');
    if (ip) request.headers.set('cf-connecting-ip', ip);
    return binding.fetch(request);
  };
}
