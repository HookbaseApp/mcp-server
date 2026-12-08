/**
 * workerd under vitest-pool-workers has no node:os at this compatibility date; deployed builds
 * get wrangler's polyfill. Only the stdio config loader (src/lib/config.ts) imports it, for a
 * path the Worker never reads.
 */
export const homedir = () => '/nonexistent';
export const tmpdir = () => '/tmp';
export const platform = () => 'linux';
export default { homedir, tmpdir, platform };
