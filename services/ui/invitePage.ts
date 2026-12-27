// The page of an invitation link (/invite#<code>): it puts a client certificate on the device that opens it. ui/invite.js runs it
import { html } from './layout'
import { faviconTag } from './brand'

/** key: as ui/invite.js names the device */
const DEVICES: { key: string; label: string; steps: string[]; note: string }[] = [
  { key: 'iphone', label: 'iPhone, iPad', steps: [
    'Open this page in <b>Safari</b>. No other browser on an iPhone can use a certificate.',
    'Press <b>Get the certificate</b> below, then <b>Download the file</b>, and allow it.',
    'Open the file: the arrow in Safari’s address bar, <b>Downloads</b>, then the file. Your iPhone says <em>Profile Downloaded</em>.',
    'Open the <b>Settings</b> app, then <b>Profile Downloaded</b> at the top (or <b>General</b>, <b>VPN &amp; Device Management</b>), then <b>Install</b>.',
    'Type the code you unlock the phone with, then the password from this page.',
  ], note: 'It says that the profile is not signed. That is as it should be.' },
  { key: 'android', label: 'Android', steps: [
    'Open this page in <b>Chrome</b>. Firefox on Android cannot use the certificate.',
    'Press <b>Get the certificate</b> below, then <b>Download the file</b>, and open the file.',
    'Type the password from this page.',
    'Where it asks what the certificate is for, choose <b>VPN &amp; app user certificate</b> (or <em>VPN and apps</em>). Keep the name.',
  ], note: 'If the file does not open: in the Settings app search for <em>certificate</em>, then <b>Install a certificate</b>, <b>VPN &amp; app user certificate</b>, and choose the file. A phone without a screen lock asks you to set one.' },
  { key: 'windows', label: 'Windows', steps: [
    'Press <b>Get the certificate</b> below, then <b>Download the file</b>, and open the file.',
    'Choose <b>Current User</b>, then <b>Next</b>, and <b>Next</b> again.',
    'Type the password from this page, then <b>Next</b> until <b>Finish</b>.',
  ], note: 'That is for Edge and Chrome. In Firefox: Settings, search for <em>certificates</em>, <b>View Certificates</b>, <b>Your Certificates</b>, <b>Import</b>.' },
  { key: 'mac', label: 'Mac', steps: [
    'Press <b>Get the certificate</b> below, then <b>Download the file</b>, and open the file. It opens in <b>Keychain Access</b>.',
    'If it asks for a keychain, choose <b>login</b>. Then type the password from this page.',
    'The first time a browser uses the certificate, the Mac asks for your own password: type it and choose <b>Always Allow</b>.',
  ], note: 'That is for Safari and Chrome. In Firefox: Settings, search for <em>certificates</em>, <b>View Certificates</b>, <b>Your Certificates</b>, <b>Import</b>.' },
]

export const invitePage = (): Response => html(`<!DOCTYPE html>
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
    ${DEVICES.map(d => `<div data-steps="${d.key}" hidden><ol>${d.steps.map(s => `<li>${s}</li>`).join('')}</ol><p class="muted">${d.note}</p></div>`).join('\n    ')}
    <p class="error" data-invite-error role="alert" hidden></p>
    <div data-invite-before>
      <p class="approve-warn">Read the steps first. You get the certificate once, on this device: this link does not work again after that.</p>
      <p><button type="button" class="primary wide" data-invite-get>Get the certificate</button></p>
    </div>
    <div data-invite-after hidden>
      <p>The password for the file:</p>
      <div class="copy"><code data-invite-password></code><button type="button" data-invite-copy>Copy</button></div>
      <p><button type="button" class="primary wide" data-invite-download>Download the file</button></p>
      <details><summary>For a program</summary>
        <p class="muted">curl, Docker, MCP and scripts read this form. It has no password: whoever has the file has the certificate.</p>
        <p><button type="button" data-invite-pem>Download for a program (.pem)</button></p>
      </details>
      <p>When the certificate is installed, close the browser with all its windows, and open <span data-invite-open><a href="/">this server</a></span><span data-invite-open-app hidden>the address of the app you were given</span>. The browser asks which certificate to use: choose this one.</p>
      <p><button type="button" class="wide" data-invite-done>It is installed: forget the file and the password</button></p>
    </div>
  </div>
</div>
<script src="/assets/panel.js" defer></script>
<script src="/assets/invite.js" defer></script>
</body></html>`)
