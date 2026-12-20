import { describe, it, expect } from 'vitest'
import { DROPPED_READ, EGRESS_IMAGE, PING_BATCH, PING_FLUSH, gatewayCommand, pingAdd, pingAddAll, pingDelete, pingDeleteAll, pingReplace } from '../../../services/egress/image'
import fs from 'fs'

describe('the gateway image', () => {
  it('is the version in images/egress/VERSION', () => {
    expect(EGRESS_IMAGE).toBe(`ghcr.io/csakaszamok/p9m-egress:${fs.readFileSync('images/egress/VERSION', 'utf8').trim()}`)
    expect(EGRESS_IMAGE).toBe('ghcr.io/csakaszamok/p9m-egress:0.3.0')
  })
})

describe('the commands Purgatorium runs in a gateway', () => {
  it('adds, deletes and flushes the ping set, one address at a time', () => {
    expect(pingAdd('1.2.3.4')).toEqual(['nft', 'add', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', '}'])
    expect(pingAdd('1.2.3.4', 3600)).toEqual(['nft', 'add', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', 'timeout', '3600s', '}'])
    expect(pingDelete('1.2.3.4')).toEqual(['nft', 'delete', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', '}'])
    expect(PING_FLUSH).toEqual(['nft', 'flush', 'set', 'inet', 'egress', 'ping_ok'])
  })

  it('adds and deletes up to PING_BATCH addresses in one command; one is the same as pingAdd / pingDelete', () => {
    expect(PING_BATCH).toBe(16)
    expect(pingAddAll([{ ip: '1.2.3.4', timeoutS: 60 }, { ip: '5.6.7.8' }])).toEqual(['nft', 'add', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', 'timeout', '60s', ',', '5.6.7.8', '}'])
    expect(pingDeleteAll(['1.2.3.4', '5.6.7.8'])).toEqual(['nft', 'delete', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', ',', '5.6.7.8', '}'])
    expect(pingAddAll([{ ip: '1.2.3.4', timeoutS: 60 }])).toEqual(pingAdd('1.2.3.4', 60))
    expect(pingDeleteAll(['1.2.3.4'])).toEqual(pingDelete('1.2.3.4'))
    const many = Array.from({ length: 17 }, (_, i) => `10.0.0.${i}`)
    expect(() => pingAddAll(many.map(ip => ({ ip })))).toThrow()
    expect(() => pingDeleteAll(many)).toThrow()
    expect(() => pingAddAll([])).toThrow()
    expect(() => pingDeleteAll(['1.2.3.4', '1.2.3.4'])).toThrow()
    expect(gatewayCommand(pingAddAll(many.slice(0, 16).map(ip => ({ ip, timeoutS: 3600 }))))).toBe(true)
    expect(gatewayCommand(pingDeleteAll(many.slice(0, 16)))).toBe(true)
  })

  it('never builds a command from what is not one address or one timeout', () => {
    for (const ip of ['1.2.3', '01.2.3.4', '1.2.3.256', '1.2.3.4/32', '::1', '1.2.3.4 }', '1.2.3.4,5.6.7.8', '', ' 1.2.3.4']) {
      expect(() => pingAdd(ip), ip).toThrow()
      expect(() => pingDelete(ip), ip).toThrow()
    }
    for (const t of [0, -1, 1.5, 86401, NaN, Infinity]) expect(() => pingAdd('1.2.3.4', t), String(t)).toThrow()
    expect(pingAdd('1.2.3.4', 86400)).toContain('86400s')
  })

  it('replaces the set in one command: the flush and an add, nothing else behind the ;', () => {
    const r = pingReplace([{ ip: '1.2.3.4', timeoutS: 60 }, { ip: '5.6.7.8' }])
    expect(r.join(' ')).toBe('nft flush set inet egress ping_ok ; add element inet egress ping_ok { 1.2.3.4 timeout 60s , 5.6.7.8 }')
    expect(gatewayCommand(r)).toBe(true)
    const add = pingAdd('1.2.3.4')
    for (const bad of [[...PING_FLUSH, ';'], [...PING_FLUSH, ';', ...add], [...PING_FLUSH, ';', ...pingDelete('1.2.3.4').slice(1)], [...PING_FLUSH, ';', ...PING_FLUSH.slice(1)],
      [...PING_FLUSH, ';', 'flush', 'ruleset'], [...r, ';', ...add.slice(1)], [...PING_FLUSH, ';', ...r.slice(1)], [...add, ';', ...PING_FLUSH.slice(1)],
      [...PING_FLUSH, ';;', ...add.slice(1)], ['nft', ';', ...add.slice(1)], r.map(w => (w === '5.6.7.8' ? '5.6.7.8; flush ruleset' : w)), r.map((w, i) => (i === 5 ? 'dropped' : w))]) {
      expect(gatewayCommand(bad), bad.join(' ')).toBe(false)
    }
  })

  it('knows the reading of the dropped set and the ping commands, word for word, and nothing else', () => {
    for (const ok of [DROPPED_READ, PING_FLUSH, pingAdd('0.0.0.0'), pingAdd('255.255.255.255', 1), pingAdd('9.9.9.9', 86400), pingDelete('203.0.113.7')]) {
      expect(gatewayCommand(ok), ok.join(' ')).toBe(true)
    }
    const add = pingAdd('1.2.3.4', 60)
    const bad: unknown[] = [
      undefined, null, 'nft flush set inet egress ping_ok', PING_FLUSH.join(' '), [], ['nft'], [...PING_FLUSH, 'x'], PING_FLUSH.slice(0, -1),
      [...add, ';', 'nft', 'flush', 'ruleset'], add.map((w, i) => (i === 7 ? '1.2.3.4; flush ruleset' : w)),
      add.map((w, i) => (i === 7 ? '1.2.3.4\n' : w)), add.map((w, i) => (i === 7 ? '1.2.3.4,5.6.7.8' : w)),
      add.map((w, i) => (i === 7 ? '1.2.3.0/24' : w)), add.map((w, i) => (i === 7 ? '::1' : w)), add.map((w, i) => (i === 7 ? '01.2.3.4' : w)),
      add.map((w, i) => (i === 7 ? '1.2.3.256' : w)), add.map((w, i) => (i === 9 ? '0s' : w)), add.map((w, i) => (i === 9 ? '060s' : w)),
      add.map((w, i) => (i === 9 ? '86401s' : w)), add.map((w, i) => (i === 9 ? '1h' : w)), add.map((w, i) => (i === 9 ? '100000s' : w)),
      add.map((w, i) => (i === 8 ? 'expires' : w)), add.map((w, i) => (i === 5 ? 'dropped' : w)), add.map((w, i) => (i === 4 ? 'filter' : w)),
      add.map((w, i) => (i === 3 ? 'ip' : w)), add.map((w, i) => (i === 1 ? 'insert' : w)), add.map((w, i) => (i === 0 ? '/usr/sbin/nft' : w)),
      [...add.slice(0, 7), '1.2.3.4', ',', '}'], [...add.slice(0, 7), ',', '1.2.3.4', '}'], [...add.slice(0, 7), '1.2.3.4', ',', ',', '5.6.7.8', '}'],
      [...add.slice(0, 7), '1.2.3.4', '5.6.7.8', '}'], [...add.slice(0, 7), '1.2.3.4', ',', '1.2.3.4', '}'], [...add.slice(0, 7), '}'],
      [...add.slice(0, 7), ...Array.from({ length: 17 }, (_, i) => [`10.0.0.${i}`, ',']).flat().slice(0, -1), '}'],
      [...add.slice(0, 7), '1.2.3.4', 'timeout', '60s', 'counter', '}'],
      ['nft', 'delete', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', ',', '5.6.7.8', 'timeout', '60s', '}'],
      add.slice(0, -1), [...add.slice(0, 6), '{1.2.3.4}'], ['nft', 'flush', 'set', 'inet', 'egress', 'dropped'], ['nft', 'flush', 'ruleset'],
      ['nft', 'delete', 'element', 'inet', 'egress', 'ping_ok', '{', '1.2.3.4', 'timeout', '60s', '}'],
      ['nft', '-f', '-'], ['sh', '-c', PING_FLUSH.join(' ')], add.map((w, i) => (i === 7 ? 1 : w)),
    ]
    for (const words of bad) expect(gatewayCommand(words), JSON.stringify(words)).toBe(false)
  })
})
