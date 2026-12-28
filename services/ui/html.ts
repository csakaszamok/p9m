/** What every page needs, and nothing of who asks: p9m-invite, which knows no session, makes a page with it too (services/invite) */

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
}

export function html(body: string, status = 200): Response {
  // No framing: a page on another *.<domain> (a sandbox's app) must not wrap ours and steer its clicks or keystrokes
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" } })
}
