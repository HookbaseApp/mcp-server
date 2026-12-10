/**
 * The OAuth flow suite, in workerd (npm run test:workers). It loads wrangler.jsonc as deployed
 * (compatibility date and flags, KV, rate limiters), turns OAuth on for a test issuer, and swaps
 * the service bindings for a fake API Worker (tests-workers/fake-api-worker.mjs): API_GATEWAY
 * binds to its McpGateway entrypoint (fetch plus the `internal` RPC method), API to its default
 * export. Clients' metadata documents are answered by fetchMock in the tests, so nothing leaves
 * the process.
 */
import { fileURLToPath } from 'node:url';
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

const notFound = async () => new Response('Not found', { status: 404 });

export default defineWorkersConfig({
  resolve: {
    // Deployed builds get node:os from wrangler's nodejs_compat polyfills; the pool runs the
    // source unbundled, where this compatibility date has none.
    alias: { 'node:os': fileURLToPath(new URL('./tests-workers/stubs/node-os.ts', import.meta.url)) },
  },
  test: {
    include: ['tests-workers/**/*.test.ts'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            OAUTH_ENABLED: 'true',
            OAUTH_ISSUER: 'https://mcp.test',
            FRONTEND_URL: 'https://www.test',
            HOOKBASE_API_URL: 'https://api.test',
            SCOPE_CHALLENGE_STYLE: 'http403',
            // wrangler.jsonc ships it off; the events flow needs it on.
            MCP_EVENTS_ENABLED: 'true',
          },
          serviceBindings: {
            API_GATEWAY: { name: 'fake-api', entrypoint: 'McpGateway' },
            API: 'fake-api',
            FRONTEND: notFound,
          },
          workers: [
            {
              name: 'fake-api',
              modules: true,
              scriptPath: fileURLToPath(new URL('./tests-workers/fake-api-worker.mjs', import.meta.url)),
              compatibilityDate: '2025-06-01',
            },
          ],
        },
      },
    },
  },
});
