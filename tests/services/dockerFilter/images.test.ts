import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import {
  CLONE_IMAGE, helperImageAllowed, OLD_REPOSITORIES, pullAllowed, repositoryOf, RESTIC_IMAGE, runtimeImages, sandboxImageAllowed,
} from '../../../services/dockerFilter/images'
import { EGRESS_IMAGE } from '../../../services/egress/image'
import { HELPER_IMAGE } from '../../../services/helperImage'

const HEX = 'a'.repeat(64)
const OWN = `sha256:${'b'.repeat(64)}`
const RUNTIMES = runtimeImages('runtimes')
const FOXGLOVE = 'ghcr.io/csakaszamok/foxglove'

describe('the images of the runtimes', () => {
  it('the line reader finds what a YAML parser does', () => {
    const parsed = fs.readdirSync('runtimes').filter(f => f.endsWith('.yaml')).flatMap(f => {
      const doc = yaml.load(fs.readFileSync(path.join('runtimes', f), 'utf8')) as { docker_compose: { services: Record<string, { image: string }> } }
      return Object.values(doc.docker_compose.services).map(s => s.image)
    })
    expect(parsed.length).toBeGreaterThan(10)
    expect(RUNTIMES).toEqual([...new Set(parsed)].sort())
  })
  it('quotes and a comment after it; not a comment line, nor another key', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-runtimes-'))
    try {
      fs.writeFileSync(path.join(dir, 'a.yaml'), 'x:\r\n  image: "a/b:1"  # why\r\n  image: \'c/d:2\'\r\n  # image: e/f:3\r\n  my_image: g/h:4\r\n  image:\r\n')
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'image: i/j:5\n')
      expect(runtimeImages(dir)).toEqual(['a/b:1', 'c/d:2'])
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  it('a file that cannot be read is named in the log, and the others still count', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-runtimes-'))
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      fs.mkdirSync(path.join(dir, 'broken.yaml'))
      fs.writeFileSync(path.join(dir, 'a.yaml'), 'image: a/b:1\n')
      expect(runtimeImages(dir)).toEqual(['a/b:1'])
      expect(said.mock.calls).toEqual([[expect.stringMatching(/^\[docker-filter\] .*broken\.yaml/)]])
    } finally { said.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }) }
  })
  it('a runtime of the admin\'s own beside the shipped ones, as docs/runtimes-templates.md mounts them: its image too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-runtimes-'))
    try {
      fs.cpSync('runtimes', dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'mine.yaml'), 'docker_compose:\n  services:\n    sandbox:\n      image: registry.example.com/team/sandbox:1.0-sysbox\n')
      const images = runtimeImages(dir)
      expect(images).toEqual([...RUNTIMES, 'registry.example.com/team/sandbox:1.0-sysbox'].sort())
      expect(sandboxImageAllowed('registry.example.com/team/sandbox:1.1-sysbox', images)).toBe(true)
      expect(sandboxImageAllowed('registry.example.com/team/sandbox:1.1-sysbox', RUNTIMES)).toBe(false)
      expect(pullAllowed('registry.example.com/team/sandbox', '1.0-sysbox', images)).toBe(true)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  it('no folder: none', () => { expect(runtimeImages('/no/such/folder')).toEqual([]) })
})

describe('repositoryOf', () => {
  it.each([
    ['a/b:1', 'a/b'], [`a/b@sha256:${HEX}`, 'a/b'], [`a/b:1@sha256:${HEX}`, 'a/b'], ['reg:5000/a/b:1', 'reg:5000/a/b'], ['reg:5000/a/b', 'reg:5000/a/b'],
    ['docker.io/library/alpine', 'alpine'], ['library/alpine:3', 'alpine'], ['docker.io/a/b:1', 'a/b'], ['alpine', 'alpine'], ['reg:5000/library/x', 'reg:5000/library/x'],
    // Docker looks these up on Docker Hub, whatever the rest looks like
    [`docker.io/${FOXGLOVE}:1`, `docker.io/${FOXGLOVE}`], [`library/${FOXGLOVE}:1`, `library/${FOXGLOVE}`], [`docker.io/library/${FOXGLOVE}`, `library/${FOXGLOVE}`],
    ['docker.io/reg:5000/a/b:1', 'docker.io/reg:5000/a/b'], ['docker.io/localhost/a', 'docker.io/localhost/a'], ['library/a/b', 'library/a/b'],
  ])('%s', (ref, repository) => { expect(repositoryOf(ref)).toBe(repository) })
})

describe('a sandbox\'s image', () => {
  it('a runtime\'s, whatever its tag, and what older releases made sandboxes of', () => {
    for (const image of [...RUNTIMES, `${FOXGLOVE}:0.13.0-sysbox`, `${FOXGLOVE}:0.15.0-qemu`, `${FOXGLOVE}:0.15.1-qemu`, `${FOXGLOVE}:0.16.0-sysbox`, `${FOXGLOVE}@sha256:${HEX}`, 'csakaszamok/foxglove:0.9.1', 'alpine/socat:1.7.4.4', 'fatedier/frps:v0.62.1', 'docker.io/alpine/socat:latest']) {
      expect(sandboxImageAllowed(image, RUNTIMES), image).toBe(true)
    }
    for (const image of OLD_REPOSITORIES) expect(sandboxImageAllowed(`${image}:1`, []), image).toBe(true)
  })
  it('no other', () => {
    for (const image of ['ghcr.io/evil/foxglove:1', 'alpine', `${FOXGLOVE}.evil/x:1`, `${FOXGLOVE}-evil:1`, `evil.io/${FOXGLOVE}:1`, `docker.io/${FOXGLOVE}:1`, `library/${FOXGLOVE}:1`, `docker.io/library/${FOXGLOVE}:1`, 'library/csakaszamok/foxglove:1', `evil/x:1@${FOXGLOVE}`, OWN, HELPER_IMAGE, EGRESS_IMAGE, '', null, undefined, 1, [`${FOXGLOVE}:1`]]) {
      expect(sandboxImageAllowed(image, RUNTIMES), String(image)).toBe(false)
    }
  })
})

describe('a helper\'s image', () => {
  const allowed = (kind: string, image: unknown, own = OWN) => helperImageAllowed(kind, image, RUNTIMES, own)
  it('its kind\'s own, word for word, and no other kind\'s', () => {
    const images: Record<string, string> = {
      'disk-free': OWN, 'disk-usage': OWN, 'kvm-probe': OWN, 'export-sparse': OWN, restic: RESTIC_IMAGE, clone: CLONE_IMAGE,
      'mount-options': HELPER_IMAGE, subid: HELPER_IMAGE, 'kata-version': HELPER_IMAGE, 'sysbox-version': HELPER_IMAGE, 'gvisor-version': HELPER_IMAGE, export: HELPER_IMAGE, nudge: HELPER_IMAGE,
    }
    for (const [kind, own] of Object.entries(images)) for (const image of [OWN, RESTIC_IMAGE, CLONE_IMAGE, HELPER_IMAGE, `${FOXGLOVE}:1`, 'alpine', 'ghcr.io/csakaszamok/alpine:latest', null]) {
      expect(allowed(kind, image), `${kind} on ${image}`).toBe(image === own)
    }
  })
  it('system-base: a foxglove image, or one built on the host by its id', () => {
    for (const image of [`${FOXGLOVE}@sha256:${HEX}`, 'csakaszamok/foxglove:0.9.1', `sha256:${HEX}`]) expect(allowed('system-base', image), image).toBe(true)
    for (const image of ['ghcr.io/csakaszamok/socat:1.8.1.3', `ghcr.io/evil/foxglove@sha256:${HEX}`, 'sha256:abc', `sha256:${HEX}0`, HELPER_IMAGE, null]) expect(allowed('system-base', image), String(image)).toBe(false)
  })
  it('without the filter\'s own image known, nothing passes for it', () => { expect(allowed('disk-free', '', '')).toBe(false) })
})

describe('a pull', () => {
  const allowed = (fromImage: string | null, tag: string | null) => pullAllowed(fromImage, tag, RUNTIMES)
  it('of what sandboxes and helpers run, as the docker CLI and compose ask for it', () => {
    for (const [fromImage, tag] of [
      [FOXGLOVE, '0.15.0-sysbox'], [FOXGLOVE, '0.15.1-qemu'], [FOXGLOVE, '0.16.0-sysbox'], ['coredns/coredns', '1.11.3'], ['alpine/socat', '1.8.1.3'], ['ghcr.io/csakaszamok/alpine', '3.22'], ['debian', '13-slim'],
      ['docker.io/library/debian', '13-slim'], ['debian:13-slim', null], RESTIC_IMAGE.split(':0.20.0@'), EGRESS_IMAGE.split(':'), [EGRESS_IMAGE, null],
    ] as [string, string | null][]) expect(allowed(fromImage, tag), `${fromImage} ${tag}`).toBe(true)
  })
  it('of nothing else: another repository, another tag of a helper\'s image, no name', () => {
    for (const [fromImage, tag] of [
      ['ghcr.io/evil/x', '1'], ['alpine', '3'], ['debian', 'latest'], ['debian', null], ['debian:13-slim', 'latest'], ['ghcr.io/csakaszamok/alpine', 'latest'],
      ['ghcr.io/csakaszamok/restic', `sha256:${HEX}`], ['ghcr.io/csakaszamok/p9m-egress', '0.1.0'], ['', '1'], [null, null],
    ] as [string | null, string | null][]) expect(allowed(fromImage, tag), `${fromImage} ${tag}`).toBe(false)
  })
})
