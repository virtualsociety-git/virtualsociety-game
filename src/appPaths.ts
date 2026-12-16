/**
 * Relative URL helpers for the game client.
 *
 * The game is served at /games/<slug>/ on virtualsociety.top by the Worker's
 * reverse proxy, and directly at / on Render. A relative URL resolves against
 * wherever the page is mounted, so one build works at both addresses and the
 * public path never has to be baked into fetch calls or the bundle.
 *
 * The page must end in a trailing slash (the Worker redirects the bare path):
 * at /games/vsweb3 the browser would resolve ./api against /games/, not the
 * game directory.
 */
export function appPath(path: string): string {
  return `.${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * The WebSocket URL for this page.
 *
 * WebSocket takes an absolute URL, so resolve ./ws against the current page
 * (respecting query strings) and swap the scheme to ws/wss.
 */
export function appWsUrl(): string {
  const url = new URL('./ws', window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}
