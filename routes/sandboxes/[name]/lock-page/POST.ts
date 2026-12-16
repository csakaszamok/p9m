import { lockSandbox } from '../../../../services/lockActions'
import { lockPageChange } from '../../../../services/ui/lockPage'
import { audited } from '../../../../services/audit/audited'

export default audited('POST sandboxes/[name]/lock-page', async (req: Request): Promise<Response> =>
  lockPageChange(req, async (name, sub, role) => lockSandbox(name, sub, role), 'Locked.'))
