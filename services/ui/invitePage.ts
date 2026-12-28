// The page of an invitation link (/invite#<code>): it puts a client certificate on the device that opens it. ui/invite.js runs it
import { html } from './html'
import { faviconTag } from './brand'

/** key: as ui/invite.js names the device. first: what has to be right before the certificate is made; steps: after the download */
const DEVICES: { key: string; label: string; first?: string; steps: string[]; note: string }[] = [
  { key: 'iphone', label: 'iPhone, iPad', first: 'Open this page in <b>Safari</b>. No other browser on an iPhone can use a certificate.', steps: [
    'Allow the download. Then open the file: the arrow in Safari’s address bar, <b>Downloads</b>, then the file. Your iPhone says <em>Profile Downloaded</em>.',
    'Open the <b>Settings</b> app, then <b>Profile Downloaded</b> at the top (or <b>General</b>, <b>VPN &amp; Device Management</b>), then <b>Install</b>.',
    'Type the code you unlock the phone with, then paste the password.',
  ], note: 'It says that the profile is not signed. That is as it should be.' },
  { key: 'android', label: 'Android', first: 'Open this page in <b>Chrome</b>. Firefox on Android cannot use the certificate.', steps: [
    'Open the file you downloaded.',
    'Paste the password.',
    'Where it asks what the certificate is for, choose <b>VPN &amp; app user certificate</b> (or <em>VPN and apps</em>). Keep the name.',
  ], note: 'If the file does not open: in the Settings app search for <em>certificate</em>, then <b>Install a certificate</b>, <b>VPN &amp; app user certificate</b>, and choose the file. A phone without a screen lock asks you to set one.' },
  { key: 'windows', label: 'Windows', steps: [
    'Open the file you downloaded.',
    'Choose <b>Current User</b>, then <b>Next</b>, and <b>Next</b> again.',
    'Paste the password, then <b>Next</b> until <b>Finish</b>.',
  ], note: 'That is for Edge and Chrome. In Firefox: Settings, search for <em>certificates</em>, <b>View Certificates</b>, <b>Your Certificates</b>, <b>Import</b>.' },
  { key: 'mac', label: 'Mac', steps: [
    'Open the file you downloaded. It opens in <b>Keychain Access</b>.',
    'If it asks for a keychain, choose <b>login</b>. Then paste the password.',
    'The first time a browser uses the certificate, the Mac asks for your own password: type it and choose <b>Always Allow</b>.',
  ], note: 'That is for Safari and Chrome. In Firefox: Settings, search for <em>certificates</em>, <b>View Certificates</b>, <b>Your Certificates</b>, <b>Import</b>.' },
]

export const invitePage = (): Response => html(invitePageHtml())

export const invitePageHtml = (): string => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="referrer" content="no-referrer">
<title>A certificate for your device</title><link rel="stylesheet" href="/assets/style.css">
${faviconTag()}</head>
<body class="login">
<div class="card invite">
  <h1>A certificate for your device</h1>
  <noscript><p class="error">This page needs JavaScript.</p></noscript>
  <p data-invite-state>One moment…</p>
  <div data-invite hidden>
    <div class="actions" data-invite-devices role="group" aria-label="Your device">${DEVICES.map(d => `<button type="button" data-device="${d.key}" aria-pressed="false">${d.label}</button>`).join('')}</div>
    <p class="error" data-invite-error role="alert" hidden></p>
    <div data-invite-before>
      ${DEVICES.filter(d => d.first).map(d => `<p data-steps="${d.key}" hidden>${d.first}</p>`).join('\n      ')}
      <p class="approve-warn">Do this on the device the certificate is for. You get it once: this link does not work again after that.</p>
      <p><button type="button" class="primary wide" data-invite-get>Get the certificate</button></p>
    </div>
    <div data-invite-after hidden>
      <div data-invite-install>
      <h2>1. Download</h2>
      <p><button type="button" class="primary wide" data-invite-download>Download the file</button></p>
      <h2>2. Install</h2>
      <p>Copy the password of the file. You need it only now, so you do not have to write it down.</p>
      <div class="copy"><code data-invite-password></code><button type="button" data-invite-copy>Copy</button></div>
      ${DEVICES.map(d => `<div data-steps="${d.key}" hidden><ol>${d.steps.map(s => `<li>${s}</li>`).join('')}</ol><p class="muted">${d.note}</p></div>`).join('\n      ')}
      <h2>3. When it is installed</h2>
      <p>This takes the file and the password off this page, and says what comes next.</p>
      <p><button type="button" class="wide" data-invite-done>It is installed</button></p>
      </div>
      <details data-invite-program><summary>For a program</summary>
        <p class="muted">curl, Docker, MCP and scripts read this form. It has no password: whoever has the file has the certificate.</p>
        <p><button type="button" data-invite-pem>Download for a program (.pem)</button></p>
      </details>
    </div>
  </div>
</div>
<script src="/assets/panel.js" defer></script>
<script src="/assets/invite.js" defer></script>
</body></html>`
