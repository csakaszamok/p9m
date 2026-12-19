import { egressPageChange } from '../../../../../services/ui/egressPage'
import { audited } from '../../../../../services/audit/audited'

export default audited('POST sandboxes/[name]/egress-page/refuse', async (req: Request): Promise<Response> => egressPageChange(req, 'refuse'))
