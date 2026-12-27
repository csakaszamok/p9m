import { invitePage } from '../../services/ui/invitePage'
import { audited } from '../../services/audit/audited'

// The same for everybody: the code is after the # and does not come here
export default audited('GET invite', (): Response => invitePage())
