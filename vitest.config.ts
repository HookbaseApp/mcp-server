import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The OAuth library imports `cloudflare:workers`, which only workerd provides.
    alias: { 'cloudflare:workers': fileURLToPath(new URL('./tests/stubs/cloudflare-workers.ts', import.meta.url)) },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Inline the library so the alias above applies to its import (node_modules is otherwise
    // loaded by Node directly).
    server: { deps: { inline: ['@cloudflare/workers-oauth-provider'] } },
  },
});
