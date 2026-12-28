import { strictNow } from '../consoleTls'
import { publicHost } from '../publicPorts'
import { inviteHost } from '../uiHost'
import { consoleOf } from './answer'

/**
 * The link of an invitation: at the console, or where nobody gets that far without a certificate, at p9m-invite's own
 * address. The code after the #: a browser sends that part to no server, so it is in no log on the way.
 */
export const invitationUrl = (owner: string, code: string): string =>
  `${strictNow() ? `https://${publicHost(inviteHost(), 'https')}` : consoleOf(owner)}/invite#${code}`

/**
 * The commands that put a project's .p9m folder where they run, once (project.ts): at p9m-invite, as the machine has no
 * certificate yet. The code in the body, not in the address: no log on the way has it. windows: in cmd's own pipe, as
 * PowerShell's makes text of what goes through; -f -: Windows' tar reads a tape without it.
 */
export function projectCommands(code: string): { command: string; windows: string } {
  const get = `curl -sSf -d code=${code} https://${publicHost(inviteHost(), 'https')}/project | tar -xf -`
  return { command: get, windows: `cmd /c "${get}"` }
}
