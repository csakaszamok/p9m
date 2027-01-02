import fs from 'fs'
import path from 'path'
import { customLogoFile } from '../../../services/ui/brand'
import { audited } from '../../../services/audit/audited'

const ASSETS: Record<string, string> = {
  'app.js': 'text/javascript; charset=utf-8',
  'idle.js': 'text/javascript; charset=utf-8',
  'embers.js': 'text/javascript; charset=utf-8',
  'waiting.js': 'text/javascript; charset=utf-8',
  'activate.js': 'text/javascript; charset=utf-8',
  'invite.js': 'text/javascript; charset=utf-8',
  'backups.js': 'text/javascript; charset=utf-8',
  'audit.js': 'text/javascript; charset=utf-8',
  'egress.js': 'text/javascript; charset=utf-8',
  'keys.js': 'text/javascript; charset=utf-8',
  'details.js': 'text/javascript; charset=utf-8',
  'more.js': 'text/javascript; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'logo.svg': 'image/svg+xml',
  'terminal.js': 'text/javascript; charset=utf-8',
  'speak.js': 'text/javascript; charset=utf-8',
  'scrollback.js': 'text/javascript; charset=utf-8',
  'logs.js': 'text/javascript; charset=utf-8',
  'panel.js': 'text/javascript; charset=utf-8',
  'shell.js': 'text/javascript; charset=utf-8',
  'xterm.js': 'text/javascript; charset=utf-8',
  'addon-fit.js': 'text/javascript; charset=utf-8',
  'xterm.css': 'text/css; charset=utf-8',
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'text/javascript; charset=utf-8',
  'swagger.js': 'text/javascript; charset=utf-8',
  'p9m-ssh.ps1': 'text/plain; charset=utf-8',
}

export default audited('GET assets/[file]', async (req: Request): Promise<Response> => {
  const file = new URL(req.url).pathname.split('/')[2]
  if (file === 'custom-logo') {
    // UI_LOGO as a file in the container
    const logo = customLogoFile()
    return logo ? new Response(logo.body, { headers: { 'Content-Type': logo.type, 'Cache-Control': 'no-cache' } }) : new Response('Not found', { status: 404 })
  }
  const type = ASSETS[file]
  if (!type) return new Response('Not found', { status: 404 })
  const body = fs.readFileSync(path.join(process.cwd(), 'ui', file))
  return new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': 'no-cache' } })
})
