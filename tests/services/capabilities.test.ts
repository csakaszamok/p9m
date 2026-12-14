import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { capabilitiesOf, capabilitiesOfStamp, metaCapabilities, stampCapabilities } from '../../services/capabilities'
import { DOCKER_CAPABILITIES } from '../../services/runtimeLoader'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'caps-'))
function compose(dir: string, labels: Record<string, string> | string[] | null): string {
  const file = path.join(dir, 'docker-compose.yml')
  const sandbox = labels ? { image: 'x', labels } : { image: 'x' }
  fs.writeFileSync(file, JSON.stringify({ services: { sandbox } }))
  return file
}
function runtimes(files: Record<string, string>): string {
  const dir = tmp()
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}.yaml`), text)
  return dir
}

describe('capabilitiesOf', () => {
  it('a stamped sandbox reads its stamp, whatever its runtime file says', () => {
    const rt = runtimes({ vm: 'docker_compose: {}\n' })
    const file = compose(tmp(), { 'p9m.runtime': 'vm', 'p9m.docker': 'false', 'p9m.apps': 'declared' })
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual({ docker: false, apps: 'declared' })
  })
  // Every unstamped sandbox was made before the stamp, when every runtime ran Docker: a later edit of its runtime file never flips it
  it('an unstamped sandbox is a Docker sandbox, whatever its runtime file says now', () => {
    const rt = runtimes({ vm: 'capabilities: { docker: false, apps: declared }\ndocker_compose: {}\n' })
    const file = compose(tmp(), { 'p9m.runtime': 'vm' })
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual(DOCKER_CAPABILITIES)
  })
  it('a stamp in list-form labels is read', () => {
    const file = compose(tmp(), ['p9m.runtime=vm', 'p9m.docker=false', 'p9m.apps=declared'])
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual({ docker: false, apps: 'declared' })
  })
  it('an unstamped sandbox whose runtime file is gone is a Docker sandbox', () => {
    const file = compose(tmp(), { 'p9m.runtime': 'gone' })
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual(DOCKER_CAPABILITIES)
  })
  it('a sandbox without p9m.runtime is a Docker sandbox', () => {
    const file = compose(tmp(), { 'p9m.owner': 'admin' })
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual(DOCKER_CAPABILITIES)
  })
  it('an unreadable compose file is a Docker sandbox', () => {
    expect(capabilitiesOf('p9m-a', { composePath: path.join(tmp(), 'missing.yml') })).toEqual(DOCKER_CAPABILITIES)
  })
  it('a half or broken stamp is a Docker sandbox', () => {
    const rt = runtimes({ vm: 'capabilities: { docker: false, apps: declared }\ndocker_compose: {}\n' })
    const file = compose(tmp(), { 'p9m.runtime': 'vm', 'p9m.docker': 'maybe' })
    expect(capabilitiesOf('p9m-a', { composePath: file })).toEqual(DOCKER_CAPABILITIES)
  })
})

describe('stampCapabilities', () => {
  it('sets both labels as strings', () => {
    const doc = { services: { sandbox: { labels: { 'p9m.owner': 'admin' } } } }
    stampCapabilities(doc, { docker: false, apps: 'declared' })
    expect(doc.services.sandbox.labels).toEqual({ 'p9m.owner': 'admin', 'p9m.docker': 'false', 'p9m.apps': 'declared' })
  })
  it('list-form labels stay a list: kept, the stamp added, an old stamp replaced', () => {
    const doc = { services: { sandbox: { labels: ['p9m.managed=true', 'traefik.enable=true', 'p9m.docker=true'] } } }
    stampCapabilities(doc, { docker: false, apps: 'declared' })
    expect(doc.services.sandbox.labels).toEqual(['p9m.managed=true', 'traefik.enable=true', 'p9m.docker=false', 'p9m.apps=declared'])
  })
  it('on a sandbox service without labels', () => {
    const doc: { services: { sandbox: { labels?: Record<string, string> } } } = { services: { sandbox: {} } }
    stampCapabilities(doc, DOCKER_CAPABILITIES)
    expect(doc.services.sandbox.labels).toEqual({ 'p9m.docker': 'true', 'p9m.apps': 'labels' })
  })
})

describe('capabilitiesOfStamp (the list and the details, from a container\'s labels)', () => {
  it('reads the stamp as capabilitiesOf does', () => {
    expect(capabilitiesOfStamp('false', 'declared')).toEqual({ docker: false, apps: 'declared' })
    expect(capabilitiesOfStamp('true', 'labels')).toEqual(DOCKER_CAPABILITIES)
    expect(capabilitiesOfStamp(undefined, undefined)).toEqual(DOCKER_CAPABILITIES)
    expect(capabilitiesOfStamp('false', 'labels')).toEqual(DOCKER_CAPABILITIES)
  })
})

describe('metaCapabilities (the list and details fields)', () => {
  it('names the apps source app_source: apps is the details\' list of app links', () => {
    expect(metaCapabilities({ 'p9m.docker': 'false', 'p9m.apps': 'declared' })).toEqual({ docker: false, app_source: 'declared' })
    expect(metaCapabilities(undefined)).toEqual({ docker: true, app_source: 'labels' })
  })
})
