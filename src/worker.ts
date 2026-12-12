/**
 * Cloudflare Worker entry for the remote (Streamable HTTP) MCP transport.
 *
 * Deploys the same Hookbase tool set the stdio server exposes, reachable over
 * HTTP so hosted MCP clients (Claude connectors, ChatGPT, web clients) can use
 * it with just a URL + `whr_` API key — no local install.
 *
 * Endpoints:
 *   POST /mcp                            — MCP JSON-RPC (and POST /)
 *   GET  /                                — discovery info (see below; POST / still aliases /mcp)
 *   GET  /mcp/server-card                — MCP Server Card (SEP-2127 reserved location)
 *   GET  /.well-known/mcp/server-card.json — same document, unreserved mirror for
 *                                            discovery tooling that looks under .well-known
 *   GET  /.well-known/agent-card.json     — A2A Agent Card
 *   POST /a2a                            — A2A JSON-RPC
 *   GET  /health                         — liveness probe
 *   GET  /.well-known/ard.json            — ARD manifest (also at /.well-known/ai-catalog.json)
 *   GET  /robots.txt, /sitemap.xml        — crawler policy
 *   GET  /.well-known/api-catalog, /auth.md, /.well-known/http-message-signatures-directory
 *                                        — republished from the API Worker (API binding)
 *   GET  /.well-known/agent-skills/index.json — republished from the website Worker (FRONTEND)
 *
 * With OAUTH_ENABLED="true" this host is also an OAuth 2.1 authorization server, and /mcp a
 * protected resource (src/oauth/provider.ts):
 *   GET  /authorize, GET /oauth/callback  — the sign-in (src/oauth/authorize.ts, callback.ts)
 *   POST /token                           — code exchange, refresh, revocation (the library)
 *   GET  /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp
 * The outer router below runs first and keeps everything above on its old path, including
 * /mcp and POST / with a `whr_` key. Anything else goes to the provider: an /mcp request with no
 * credential now gets a 401 that points at the protected resource metadata.
 */

import { handleMcpRequest } from './http/handler.js';
import { apiBindingFetch } from './http/upstream.js';
import { handleA2aRequest } from './a2a/handler.js';
import { buildAgentCard } from './a2a/agent-card.js';
import { agentCardSkills } from './a2a/skills.js';
import { buildServerCard } from './well-known/server-card.js';
import { buildArdManifest } from './well-known/ard.js';
import { buildRobotsTxt, buildSitemapXml } from './well-known/crawl.js';
import {
  buildLandingMarkdown,
  buildLandingPage,
  buildLinkHeader,
  buildRootInfo,
  negotiateRootFormat,
} from './well-known/landing.js';
import { mirrorDiscoveryDoc } from './well-known/mirror.js';
import { AuthError, extractApiKey } from './http/auth.js';
import { missingOAuthConfig, urlVar, type Env } from './oauth/env.js';
import { errorPage } from './oauth/pages.js';
import { oauthProviderFor, type DefaultHandler } from './oauth/provider.js';
import { handleAuthorize } from './oauth/authorize.js';
import { handleCallback } from './oauth/callback.js';
import { logEvent } from './oauth/log.js';
import pkg from '../package.json' with { type: 'json' };

// Documents republished from another Worker, by path. The Web Bot Auth directory is fetched with
// this host's own URL so the API Worker signs it for this host; its signature covers @authority.
const MIRRORED: Record<string, 'API' | 'FRONTEND'> = {
  '/.well-known/api-catalog': 'API',
  '/auth.md': 'API',
  '/.well-known/http-message-signatures-directory': 'API',
  '/.well-known/agent-skills/index.json': 'FRONTEND',
};

const PUBLIC_CACHE = 'public, max-age=86400';

const SERVER_CARD_HEADERS: Record<string, string> = {
  'Content-Type': 'application/mcp-server-card+json',
  'Cache-Control': 'public, max-age=3600',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Expose-Headers': 'ETag',
};

/**
 * The answer to an MCP or A2A request when HOOKBASE_API_URL is unset. There is no default: the
 * API-key path's requests would still reach the bound API Worker, but the tools would hand out
 * production ingest URLs, and without the API binding the key itself would go to production.
 */
function apiUrlMissing(): Response {
  logEvent('config.missing', { missing: ['HOOKBASE_API_URL'] }, 'error');
  return new Response(
    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'This server is not configured (HOOKBASE_API_URL is not set).' } }),
    { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
  );
}

/** Every route this Worker served before OAuth, unchanged (except that the API URL has no default). */
async function routeLegacy(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const apiUrl = urlVar(env, 'HOOKBASE_API_URL');

  if (url.pathname === '/health') {
    return new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
  }
  // A bare 404/405 at "/" trips up crawlers/scanners that gate their whole run on the root
  // URL responding before checking anything under /.well-known/* (mirrors the same fix in
  // api/'s src/index.ts). POST / keeps working as an MCP JSON-RPC alias for /mcp either way.
  if (url.pathname === '/' && request.method === 'GET') {
    const origin = `https://${url.host}`;
    const format = negotiateRootFormat(request.headers.get('Accept'));
    const headers: Record<string, string> = { Vary: 'Accept', Link: buildLinkHeader() };
    if (format === 'html') {
      return new Response(buildLandingPage(origin), { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (format === 'markdown') {
      return new Response(buildLandingMarkdown(origin), {
        headers: { ...headers, 'Content-Type': 'text/markdown; charset=utf-8' },
      });
    }
    return new Response(JSON.stringify(buildRootInfo(origin)), {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
  if (request.method === 'GET' && Object.hasOwn(MIRRORED, url.pathname)) {
    const res = await mirrorDiscoveryDoc(env[MIRRORED[url.pathname]], url.toString());
    return res ?? new Response('Not found', { status: 404 });
  }
  if (url.pathname === '/.well-known/ard.json' || url.pathname === '/.well-known/ai-catalog.json') {
    const skillIds = agentCardSkills().map((skill) => skill.id);
    const manifest = buildArdManifest(`https://${url.host}`, pkg.version, skillIds);
    return new Response(JSON.stringify(manifest, null, 2), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' },
    });
  }
  if (url.pathname === '/robots.txt') {
    return new Response(buildRobotsTxt(`https://${url.host}`), {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': PUBLIC_CACHE },
    });
  }
  if (url.pathname === '/sitemap.xml') {
    return new Response(buildSitemapXml(`https://${url.host}`), {
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': PUBLIC_CACHE },
    });
  }
  if (url.pathname === '/' || url.pathname === '/mcp') {
    if (!apiUrl) return apiUrlMissing();
    return handleMcpRequest(request, apiUrl, {
      fetch: apiBindingFetch(env.API, request),
      protocol2026: env.MCP_PROTOCOL_2026_07_28 === 'true',
    });
  }
  if (url.pathname === '/mcp/server-card' || url.pathname === '/.well-known/mcp/server-card.json') {
    const card = buildServerCard(`https://${url.host}`, pkg.version);
    return new Response(JSON.stringify(card, null, 2), { headers: SERVER_CARD_HEADERS });
  }
  if (url.pathname === '/.well-known/agent-card.json') {
    const card = buildAgentCard(`https://${url.host}`, pkg.version, agentCardSkills());
    return new Response(JSON.stringify(card, null, 2), { headers: { 'Content-Type': 'application/json' } });
  }
  if (url.pathname === '/a2a') {
    if (!apiUrl) return apiUrlMissing();
    return handleA2aRequest(request, apiUrl, { fetch: apiBindingFetch(env.API, request) });
  }
  return new Response('Not found', { status: 404 });
}

/** Routes the outer router always keeps away from the provider (public, or API-key only). */
const PUBLIC_PATHS = new Set([
  '/health',
  '/robots.txt',
  '/sitemap.xml',
  '/.well-known/ard.json',
  '/.well-known/ai-catalog.json',
  '/mcp/server-card',
  '/.well-known/mcp/server-card.json',
  '/.well-known/agent-card.json',
  '/a2a',
  ...Object.keys(MIRRORED),
]);

/** Whether the request carries a well-formed `whr_` API key (the same test handleMcpRequest applies). */
function hasApiKeyBearer(request: Request): boolean {
  try {
    extractApiKey(request);
    return true;
  } catch (error) {
    if (error instanceof AuthError) return false;
    throw error;
  }
}

/**
 * Which requests skip the provider: the public routes, CORS preflights and the GET landing at /,
 * and MCP requests made with an API key. The last keeps API-key sessions exactly as they were:
 * lazy key validation (a fake key's tools/list still answers 200) and no OAuth KV read.
 */
export function bypassesProvider(request: Request): boolean {
  const { pathname } = new URL(request.url);
  if (PUBLIC_PATHS.has(pathname)) return true;
  const isMcpPath = pathname === '/mcp' || pathname === '/';
  if (request.method === 'OPTIONS' && isMcpPath) return true;
  if (pathname === '/' && request.method === 'GET') return true;
  if (pathname === '/mcp' || (pathname === '/' && request.method === 'POST')) return hasApiKeyBearer(request);
  return false;
}

/**
 * OAuth is on but the deploy lacks what it needs (missingOAuthConfig): every OAuth request gets a
 * 503, never a production default. API-key requests and the public routes bypass this and are
 * served as usual.
 */
function oauthMisconfigured(request: Request, missing: string[]): Response {
  logEvent('oauth.misconfigured', { missing }, 'error');
  const { pathname } = new URL(request.url);
  if (pathname === '/authorize' || pathname === '/oauth/callback') {
    return errorPage(503, 'Sign-in is unavailable', 'Hookbase sign-in is not configured on this server.');
  }
  return new Response(
    JSON.stringify({ error: 'temporarily_unavailable', error_description: 'OAuth is not configured on this server.' }),
    { status: 503, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } },
  );
}

/** The provider's default handler: the sign-in pages, then the old routes. */
const defaultHandler: DefaultHandler = {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const oauth = env.OAUTH_PROVIDER;
    if (oauth && pathname === '/authorize') return handleAuthorize(request, env, oauth);
    if (oauth && pathname === '/oauth/callback') return handleCallback(request, env, oauth);
    return routeLegacy(request, env);
  },
};

export default {
  async fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    if (env.OAUTH_ENABLED !== 'true' || bypassesProvider(request)) {
      return routeLegacy(request, env);
    }
    const missing = missingOAuthConfig(env);
    if (missing.length) return oauthMisconfigured(request, missing);
    return oauthProviderFor(env, defaultHandler).fetch(request, env, ctx as never);
  },
};
