import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { BESIDE_CAP_DROP, BESIDE_SECURITY, BESIDE_USERS } from '../../services/besideUsers'

// The containers beside a sandbox run on the host's own runtime, whatever the sandbox runs on: none of them as root.
// Every runtime file there is, and every service in it: a new one is held to it without being named here
const DIR = path.join(__dirname, '..', '..', 'runtimes')
type Service = { image: string; user?: unknown; cap_drop?: unknown; cap_add?: unknown; privileged?: unknown; security_opt?: unknown }
const servicesOf = (file: string) => (yaml.load(fs.readFileSync(path.join(DIR, file), 'utf8')) as { docker_compose: { services: Record<string, Service> } }).docker_compose.services
/** An image that names a user that is not root itself */
const OWN_USER = /^(docker\.io\/)?coredns\/coredns:1\.11\.3$/

describe.each(fs.readdirSync(DIR).filter(f => /\.ya?ml$/.test(f)))('runtimes/%s: beside the sandbox nothing runs as root', file => {
  const services = servicesOf(file), beside = Object.keys(services).filter(s => s !== 'sandbox')

  it('it has frps and socat', () => expect(beside).toEqual(expect.arrayContaining(['frps', 'socat'])))
  it.each(beside.filter(s => !OWN_USER.test(services[s].image)))('%s: a user of its own, no capability, no new privileges', name => {
    const s = services[name]
    expect(s.user, 'no user: the image runs as root').toMatch(/^[1-9]\d*:[1-9]\d*$/)
    expect(s.user).toBe(BESIDE_USERS[name])
    expect([s.cap_drop, s.security_opt]).toEqual([BESIDE_CAP_DROP, BESIDE_SECURITY])
    expect([s.cap_add, s.privileged]).toEqual([undefined, undefined])
  })
})
