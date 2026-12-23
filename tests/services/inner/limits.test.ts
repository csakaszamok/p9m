import { describe, expect, it } from 'vitest'
import { ANSWER_MAX, PARTS_MAX, tooManyParts } from '../../../services/inner/limits'

/** As dockerd lists one of a compose project: two published ports, two mounts, a network */
const honest = (i: number) => ({
  Id: i.toString(16).padStart(64, '0'), Names: [`/shop-worker-${i}`], Image: 'ghcr.io/shop/worker:1.2.3', ImageID: `sha256:${'a'.repeat(64)}`, Command: '"node worker.js"', Created: 1_790_000_000,
  Ports: ['0.0.0.0', '::'].map(IP => ({ IP, PrivatePort: 3000, PublicPort: 10_000 + i, Type: 'tcp' })),
  Labels: {
    'com.docker.compose.config-hash': 'b'.repeat(64), 'com.docker.compose.container-number': '1', 'com.docker.compose.depends_on': '', 'com.docker.compose.image': `sha256:${'a'.repeat(64)}`,
    'com.docker.compose.oneoff': 'False', 'com.docker.compose.project': 'shop', 'com.docker.compose.project.config_files': '/workspace/compose.yml', 'com.docker.compose.project.working_dir': '/workspace',
    'com.docker.compose.service': 'worker', 'com.docker.compose.version': '2.40.0', 'p9m.access': 'owner',
  },
  State: 'running', Status: 'Up 2 hours', HostConfig: { NetworkMode: 'shop_default' },
  NetworkSettings: { Networks: { shop_default: { IPAMConfig: null, Links: null, Aliases: null, MacAddress: '02:42:ac:12:00:02', DriverOpts: null, GwPriority: 0, NetworkID: 'c'.repeat(64), EndpointID: 'd'.repeat(64), Gateway: '172.18.0.1', IPAddress: '172.18.0.2', IPPrefixLen: 16, IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0, DNSNames: null } } },
  Mounts: ['data', 'cache'].map(n => ({ Type: 'volume', Name: `shop_${n}`, Source: '', Destination: `/${n}`, Driver: 'local', Mode: 'z', RW: true, Propagation: '' })),
})
const parts = (json: string) => { let n = 0; while (tooManyParts(Buffer.from(json), n)) n++; return n }

describe('what an answer is made of', () => {
  it('counts what stands before a value, not what is in a text', () => {
    expect(parts('[]')).toBe(1)
    expect(parts('[{"a":1,"b":[2,3]}]')).toBe(7)
    expect(parts('["a,b:[{\\",,\\\\",0]')).toBe(2)
    expect(parts('["never closed,,,,')).toBe(1)
  })
  it('as many honest containers as an answer has room for are under it, and would be if two thousand had room', () => {
    const json = JSON.stringify(Array.from({ length: Math.floor(ANSWER_MAX / JSON.stringify(honest(1)).length) - 5 }, (_, i) => honest(i)))
    expect(json.length).toBeGreaterThan(ANSWER_MAX * 0.95)
    expect(tooManyParts(Buffer.from(json))).toBe(false)
    const all = JSON.stringify(Array.from({ length: 2000 }, (_, i) => honest(i)))
    expect(tooManyParts(Buffer.from(all))).toBe(false)
    console.log('honest containers', JSON.parse(json).length, 'have', parts(JSON.stringify([honest(1)])), 'parts each')
  })
  it('small objects without end are refused', () => {
    const json = Buffer.from(`[${'{"a":0},'.repeat(PARTS_MAX / 3 + 1)}{}]`)
    expect(json.length).toBeLessThan(ANSWER_MAX)
    expect(tooManyParts(json)).toBe(true)
  })
})
