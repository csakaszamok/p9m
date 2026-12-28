import { invitationOver, openInvitation, secretJson } from '../../../services/certificateRequest'
import { audited } from '../../../services/audit/audited'
import { invited } from '../../../services/invite/answer'

/** For the page of an invitation link: whom it is for, while it is open. It uses nothing up. The code is all it takes, as at POST /invite */
export default audited('POST invite/look', async (req: Request): Promise<Response> => {
  const i = await openInvitation(req)
  return i ? secretJson(invited(i)) : invitationOver()
})
