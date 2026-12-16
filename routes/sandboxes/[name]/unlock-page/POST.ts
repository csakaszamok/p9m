import { unlockSandbox } from '../../../../services/lockActions'
import { lockPageChange } from '../../../../services/ui/lockPage'
import { audited } from '../../../../services/audit/audited'

export default audited('POST sandboxes/[name]/unlock-page', async (req: Request): Promise<Response> =>
  lockPageChange(req, (name, _sub, role) => unlockSandbox(name, role), 'Unlocked.'))
