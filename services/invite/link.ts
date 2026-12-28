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
