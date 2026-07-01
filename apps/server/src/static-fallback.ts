/**
 * Decide which requests may fall through to the SPA `index.html`.
 *
 * A missing STATIC ASSET must return a real 404 — never `index.html`. Otherwise
 * the browser executes HTML as JavaScript and caches that response under the
 * hashed asset URL, blank-screening the app after a bad deploy and poisoning the
 * cache until the hash changes (see docs/QA_SESSION.md, finding D1).
 *
 * An asset request is anything under `/assets/` or any path whose last segment
 * has a file extension (`sw.js`, `favicon.ico`, `*.css`, `manifest.webmanifest`,
 * fonts, …). Extensionless paths are SPA navigation routes and DO fall through.
 */
export function isAssetPath(pathname: string): boolean {
  return pathname.startsWith("/assets/") || /\.[^/]+$/.test(pathname);
}
