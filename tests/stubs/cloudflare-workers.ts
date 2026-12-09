/**
 * Node stand-in for the `cloudflare:workers` module, which only exists in workerd. The OAuth
 * library imports WorkerEntrypoint from it to recognise class-based handlers; these tests pass
 * plain { fetch } handlers, so an empty class is enough. The real runtime is covered by
 * tests-workers/ (npm run test:workers).
 */
export class WorkerEntrypoint {}
