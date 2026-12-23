/**
 * The API page (/swagger). It runs on Purgatorium's own address, where a script can do whatever the signed-in user can:
 * so its files come from the image (ui/swagger-ui.*: swagger-ui-dist, its version in ui/swagger-ui.LICENSE.txt), never
 * from another site, and the browser is told to load and ask nothing elsewhere. It works without internet too.
 */
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'",
  // The icons in swagger-ui.css are data: addresses, an image "Try it out" got as its answer is a blob: one
  "img-src 'self' data: blob:",
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ')

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><title>Rododentron API</title><meta charset="utf-8">
<link rel="stylesheet" href="/assets/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="/assets/swagger-ui-bundle.js"></script>
<script src="/assets/swagger.js"></script>
</body></html>`

export function swaggerPage(): { headers: Record<string, string>; body: string } {
  return { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' }, body: PAGE }
}
