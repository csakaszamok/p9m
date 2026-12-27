/** What a browser without a valid certificate is shown when this server asks everyone for one: how to get in, and nothing about the server */
export const CERTIFICATE_TITLE = 'This server asks for a certificate'
export const CERTIFICATE_TEXT = `<p>This browser gave none that counts: there is none on this device, it was not chosen, or it was revoked or has expired.</p>
  <p>Ask the administrator of this server for a certificate for this device. Open the file on the device, type its password, then close the browser, all its windows, and open this page again.</p>`

/** Of one app that asks for one by itself (p9m.access: certificate) */
export const APP_ASKS = { title: 'This app asks for a certificate', text: CERTIFICATE_TEXT.replace('the administrator of this server', 'whoever gave you this address') }

/** On an app's address, or the Hub's: with its style in it, since the console's files are not there */
export const certificatePage = ({ title, text } = { title: CERTIFICATE_TITLE, text: CERTIFICATE_TEXT }): string => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>A certificate is needed</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f0f0f; color: #e8e8e8;
         display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0 }
  .card { background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 12px; padding: 40px 48px; max-width: 480px; width: 90% }
  h1 { font-size: 20px; margin: 0 0 8px } p { color: #aaa; line-height: 1.5 }
</style></head>
<body><div class="card">
  <h1>${title}</h1>
  ${text}
</div></body></html>`
export const CERTIFICATE_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
