import { describe, it, expect } from 'vitest'
import { egressNet } from '../../../services/egress/net'

describe('egressNet', () => {
  it('defaults to 10.214', () => {
    expect(egressNet({})).toEqual({ cidr: '10.214.0.0/16', bridge: '10.214.0.1', purgatorium: '10.214.0.2', keys: '10.214.0.3' })
  })
  it('takes EGRESS_NET', () => {
    expect(egressNet({ EGRESS_NET: ' 10.99 ' })).toEqual({ cidr: '10.99.0.0/16', bridge: '10.99.0.1', purgatorium: '10.99.0.2', keys: '10.99.0.3' })
  })
  it('refuses anything but two octets, and 192.168', () => {
    for (const bad of ['10', '10.214.0', '10.256', '010.1', 'a.b', '10.214/16', '192.168']) {
      expect(() => egressNet({ EGRESS_NET: bad }), bad).toThrow(/EGRESS_NET/)
    }
  })
})
