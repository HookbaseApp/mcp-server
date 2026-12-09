/**
 * Structured logs for the OAuth paths (Workers Logs indexes JSON fields). Callers pass ids,
 * statuses and error codes only: never a key, a token, an authorization code or a state.
 */
export function logEvent(event: string, fields: Record<string, unknown> = {}, level: 'info' | 'warn' | 'error' = 'warn'): void {
  const line = JSON.stringify({ event, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
}
