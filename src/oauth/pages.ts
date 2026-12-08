/**
 * The plain pages the sign-in flow shows when it can't redirect back to the app: a bad or
 * unverifiable authorization request, an expired or replayed callback, an outage. A redirect to
 * the client is only safe once the library has validated its redirect URI, so everything else is
 * rendered here. These pages never carry a key, a code or a state.
 */

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const PAGE_HEADERS: Record<string, string> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export function errorPage(status: number, title: string, message: string, headers?: Headers): Response {
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Hookbase</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 48px 16px; line-height: 1.5; }
  main { max-width: 32rem; margin: 0 auto; }
  h1 { font-size: 1.25rem; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p>Close this window and connect Hookbase again from your app.</p>
</main>
</body>
</html>
`;
  const out = new Headers(headers);
  for (const [name, value] of Object.entries(PAGE_HEADERS)) out.set(name, value);
  out.delete('Location');
  return new Response(body, { status, headers: out });
}
