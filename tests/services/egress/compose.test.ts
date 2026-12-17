import { describe, it, expect } from 'vitest'
import { gatewayIpIn, sandboxAddressesIn } from '../../../services/egress/compose'

const compose = (egress: string, subnet = '10.213.0.16/28') => `
services:
  sandbox: {}
  egress:
    networks:
      default: { ipv4_address: 10.213.0.19 }
      egress-net: { ipv4_address: ${egress} }
networks:
  default:
    ipam:
      config:
        - subnet: "${subnet}"
`

describe('gatewayIpIn', () => {
  it("the egress service's address on egress-net", () => {
    expect(gatewayIpIn(compose('10.214.1.0'))).toBe('10.214.1.0')
  })
  it('null without one, or for anything that is not an IPv4 address', () => {
    expect(gatewayIpIn('services: {}\n')).toBeNull()
    expect(gatewayIpIn('not: [yaml')).toBeNull()
    expect(gatewayIpIn('services:\n  egress:\n    networks: [egress-net]\n')).toBeNull()
    for (const bad of ['10.214.1.0/24', '10.214.1', 'fd00::1', '"x"']) expect(gatewayIpIn(compose(bad)), bad).toBeNull()
  })
  it("another service's address does not count", () => {
    expect(gatewayIpIn('services:\n  sandbox:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n')).toBeNull()
  })
})

describe('sandboxAddressesIn', () => {
  it("the gateway (.3) and socat (.4) of the sandbox's own /28", () => {
    expect(sandboxAddressesIn(compose('10.214.1.0'))).toEqual({ gateway: '10.213.0.19', socat: '10.213.0.20' })
  })
  it('null without a /28', () => {
    expect(sandboxAddressesIn('services: {}\n')).toBeNull()
    expect(sandboxAddressesIn(compose('10.214.1.0', '10.213.0.0/24'))).toBeNull()
    expect(sandboxAddressesIn(compose('10.214.1.0', 'x'))).toBeNull()
  })
})
