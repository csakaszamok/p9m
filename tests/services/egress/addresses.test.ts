import { describe, it, expect } from 'vitest'
import { parseTarget, normalName, isAddress, inRanges, nameMatches, PRIVATE_RANGES, METADATA_RANGE } from '../../../services/egress/addresses'

describe('normalName', () => {
  it('lower-cases and drops one trailing dot', () => {
    expect(normalName('GitHub.com.')).toBe('github.com')
  })
  it('turns an international name into punycode', () => {
    expect(normalName('bücher.example')).toBe('xn--bcher-kva.example')
  })
  it('refuses what is not a name', () => {
    for (const bad of ['', '.', 'a..b', '.a.b', 'a b', 'a/b', 'a:b', 'a'.repeat(64) + '.com', ('a'.repeat(50) + '.').repeat(5) + 'com']) {
      expect(normalName(bad), bad).toBeNull()
    }
  })
  it('refuses 254 characters, takes 253', () => {
    const label = 'a'.repeat(60)
    const n253 = [label, label, label, label, 'a'.repeat(9)].join('.')
    expect(n253.length).toBe(253)
    expect(normalName(n253)).toBe(n253)
    expect(normalName(n253 + 'a')).toBeNull()
  })
})

describe('parseTarget', () => {
  it('normalises a name', () => {
    expect(parseTarget('GitHub.com.')).toEqual({ host: 'github.com' })
    expect(parseTarget('bücher.example')).toEqual({ host: 'xn--bcher-kva.example' })
  })
  it('takes a pattern with a port', () => {
    expect(parseTarget('*.Example.com:8443')).toEqual({ host: '*.example.com', port: 8443 })
  })
  it('takes addresses and ranges', () => {
    expect(parseTarget('10.0.0.0/8')).toEqual({ host: '10.0.0.0/8' })
    expect(parseTarget('1.2.3.4:22')).toEqual({ host: '1.2.3.4', port: 22 })
    expect(parseTarget('10.0.0.0/8:443')).toEqual({ host: '10.0.0.0/8', port: 443 })
  })
  it('gives null for anything else', () => {
    for (const bad of ['*', '*.com', 'a.*.b', 'http://x', 'x:0', 'x:70000', 'x:80:81', '::1', '[::1]:80', 'a..b', '.a.b', '', ' ', 'x:', 'x:08a',
      '10.0.0.0/40', '10.0.0.0/-1', '0.0.0.0/0', '10.0.0.0/', '256.1.1.1', '1.2.3', '010.0.0.1', '*.1.2.3.4', 'a'.repeat(254)]) {
      expect(parseTarget(bad), bad).toBeNull()
    }
  })
})

describe('isAddress', () => {
  it('is true for IPv4 and CIDR only', () => {
    expect(isAddress('1.2.3.4')).toBe(true)
    expect(isAddress('10.0.0.0/8')).toBe(true)
    expect(isAddress('example.com')).toBe(false)
    expect(isAddress('*.example.com')).toBe(false)
    expect(isAddress('::1')).toBe(false)
    expect(isAddress('1.2.3')).toBe(false)
    expect(isAddress('10.0.0.0/33')).toBe(false)
  })
})

describe('inRanges', () => {
  it('matches CIDRs and single addresses', () => {
    expect(inRanges('10.1.2.3', ['10.0.0.0/8'])).toBe(true)
    expect(inRanges('11.1.2.3', ['10.0.0.0/8'])).toBe(false)
    expect(inRanges('1.2.3.4', ['9.9.9.9', '1.2.3.4'])).toBe(true)
    expect(inRanges('172.31.255.255', ['172.16.0.0/12'])).toBe(true)
    expect(inRanges('172.32.0.0', ['172.16.0.0/12'])).toBe(false)
    expect(inRanges('255.255.255.255', ['240.0.0.0/4'])).toBe(true)
  })
  it('never matches a garbage address or a garbage range', () => {
    expect(inRanges('::1', ['0.0.0.0/8'])).toBe(false)
    expect(inRanges('nope', ['10.0.0.0/8'])).toBe(false)
    expect(inRanges('10.0.0.1', ['garbage', '10.0.0.0/99'])).toBe(false)
    expect(inRanges('10.0.0.0/8', ['10.0.0.0/8'])).toBe(false)
  })
})

describe('the lists', () => {
  it('has the private ranges and the metadata range', () => {
    expect(PRIVATE_RANGES).toEqual(['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
      '192.0.0.0/24', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4'])
    expect(METADATA_RANGE).toBe('169.254.0.0/16')
  })
})

describe('nameMatches', () => {
  it('matches a whole name exactly, in any case', () => {
    expect(nameMatches('github.com', 'GitHub.com.')).toBe(true)
    expect(nameMatches('github.com', 'api.github.com')).toBe(false)
  })
  it('matches *.a.b at any depth, not a.b itself', () => {
    expect(nameMatches('*.a.b', 'x.a.b')).toBe(true)
    expect(nameMatches('*.a.b', 'x.y.a.b')).toBe(true)
    expect(nameMatches('*.a.b', 'a.b')).toBe(false)
    expect(nameMatches('*.a.b', 'xa.b')).toBe(false)
    expect(nameMatches('*.a.b', 'x.a.b.evil')).toBe(false)
  })
  it('matches an international name through its punycode', () => {
    expect(nameMatches('*.bücher.example', 'www.xn--bcher-kva.example')).toBe(true)
  })
  it('never matches an address, and garbage matches nothing', () => {
    expect(nameMatches('1.2.3.4', '1.2.3.4')).toBe(false)
    expect(nameMatches('10.0.0.0/8', '10.1.1.1')).toBe(false)
    expect(nameMatches('*.2.3.4', '1.2.3.4')).toBe(false)
    expect(nameMatches('*.com', 'a.com')).toBe(false)
    expect(nameMatches('a b', 'a b')).toBe(false)
    expect(nameMatches('*', 'a.com')).toBe(false)
  })
})
