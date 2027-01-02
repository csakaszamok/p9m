#!/usr/bin/env node
// Which image that an arm64 computer may need has no arm64 half: those in the compose files, the
// templates, runtimes/gvisor.yaml and services/. Reads public manifests only; pulls and starts nothing.
//   node scripts/check-arm64.mjs     exit 1 when it names one, or cannot read one; needs this repository's npm packages
// A template for amd64 only says so in its template.yaml (arch: [amd64]): Purgatorium refuses it elsewhere, so its
// images may lack it.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'

/** Every image: in a compose or runtime file */
const imagesIn = v => !v || typeof v !== 'object' ? []
  : Object.entries(v).flatMap(([k, x]) => k === 'image' && typeof x === 'string' ? [x.replace(/\$\{\w+:-([^}]*)\}/g, '$1')] : imagesIn(x))

/** 'registry.host/name:tag' in the code; a tag worked out there (the claude-code-ssh image's) is read as latest */
const IN_CODE = /['"`]([a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9._/-]+):(\$\{|\w[\w.-]*(?:@sha256:[0-9a-f]{64})?)/g

/** A constant named *_IMAGE, whose image may have no registry host ('debian:13-slim'), and what it is set to */
const CONSTANT = /\b(?:const|let|var)\s+(\w*_IMAGE)\b[^=\n]*=\s*/g
/** One plain string to the end of the statement: group 2 the name, 3 the tag */
const PLAIN = /^(['"`])([a-z0-9][a-z0-9._/-]*)(?::(\$\{[^}'"`]*\}|\w[\w.-]*(?:@sha256:[0-9a-f]{64})?))?\1(?=[ \t]*(?:;|\/\/|\r?\n(?!\s*[+.?])|$))/
/** [0, 15, 0]: the version of an image, not its name */
const VERSION = /^\[[\d,\s]+\]/

const named = (name, tag) => !tag ? name : `${name}:${tag.startsWith('${') ? 'latest' : tag}`

/** The images a source file names; a constant this cannot read is an error, or it would be passed over unseen */
function imagesInCode(source, where) {
  const constants = [...source.matchAll(CONSTANT)].flatMap(m => {
    const value = source.slice(m.index + m[0].length)
    if (VERSION.test(value)) return []
    const plain = PLAIN.exec(value)
    if (!plain) throw new Error(`${where}: ${m[1]} is not a plain image name, so scripts/check-arm64.mjs cannot read it`)
    return [named(plain[2], plain[3])]
  })
  return [...new Set([...constants, ...[...source.matchAll(IN_CODE)].map(m => named(m[1], m[2]))])]
}

export function imagesNamed(root) {
  const files = (dir, wanted) => fs.readdirSync(path.join(root, dir), { recursive: true }).map(f => path.posix.join(dir, String(f).replaceAll('\\', '/'))).filter(f => wanted.test(f)).sort()
  const text = f => fs.readFileSync(path.join(root, f), 'utf8')
  const composes = [...fs.readdirSync(root).filter(f => /^docker-compose.*\.yml$/.test(f)), 'runtimes/gvisor.yaml', ...files('templates', /\/compose\.yaml$/), ...files('docs/examples', /\/compose\.yaml$/)]
  const amd64Only = f => {
    const meta = path.join(root, path.dirname(f), 'template.yaml')
    const { arch } = (f.startsWith('templates/') && fs.existsSync(meta) && yaml.load(fs.readFileSync(meta, 'utf8'))) || {}
    return Array.isArray(arch) && !arch.includes('arm64')
  }
  return [
    // Without compose's own tags, which YAML does not know
    ...composes.flatMap(f => imagesIn(yaml.load(text(f).replace(/ !(override|reset)\b/g, ''))).map(image => ({ image, where: f, amd64Only: amd64Only(f) }))),
    ...files('services', /\.ts$/).flatMap(f => imagesInCode(text(f), f).map(image => ({ image, where: f, amd64Only: false }))),
  ]
}

const MANIFESTS = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ')

/** ['linux/amd64', 'linux/arm64'...] of an image, asked of its registry without signing in */
export async function platformsOf(image, fetch = globalThis.fetch) {
  const [, name, tag = 'latest', digest] = /^([^@]+?)(?::([^:/@]+))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(image) ?? []
  if (!name) throw new Error('not an image name')
  const [first, ...rest] = name.split('/')
  const [host, repo] = rest.length && /[.:]/.test(first) ? [first, rest.join('/')] : ['registry-1.docker.io', rest.length ? name : `library/${name}`]
  let token
  const get = async what => {
    const ask = () => fetch(`https://${host}/v2/${repo}/${what}`, { headers: { Accept: MANIFESTS, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(30_000) })
    let res = await ask()
    if (res.status === 401 && !token) {
      const said = Object.fromEntries([...(res.headers.get('www-authenticate') ?? '').matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]]))
      if (!said.realm) throw new Error(`${host}: 401`)
      const { realm, ...query } = said
      const answer = await fetch(`${realm}?${new URLSearchParams(query)}`, { signal: AbortSignal.timeout(30_000) })
      const got = answer.ok ? await answer.json() : {}
      token = got.token ?? got.access_token
      if (!token) throw new Error(`${new URL(realm).host}: ${answer.status}`)
      res = await ask()
    }
    if (!res.ok) throw new Error(`${host}: ${res.status}`)
    return res.json()
  }
  const manifest = await get(`manifests/${digest ?? tag}`)
  const all = manifest.manifests ? manifest.manifests.map(m => m.platform ?? {}) : [await get(`blobs/${manifest.config.digest}`)]
  // "unknown" are the SBOMs and provenance that buildx keeps in the index
  return [...new Set(all.filter(p => p.os && p.os !== 'unknown').map(p => `${p.os}/${p.architecture}`))]
}

/** A line for each image that an arm64 host may need and cannot have */
export async function check(named, read = platformsOf) {
  const places = new Map()
  for (const { image, where, amd64Only } of named) if (!amd64Only) places.set(image, (places.get(image) ?? new Set()).add(where))
  const lines = await Promise.all([...places].map(async ([image, where]) => {
    const line = why => `${image} (${[...where].join(', ')}): ${why}`
    try {
      const has = await read(image)
      return has.includes('linux/arm64') ? [] : [line(`no arm64, only ${has.join(', ')}`)]
    } catch (err) { return [line(`cannot be read: ${err.message}`)] }
  }))
  return lines.flat()
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const all = imagesNamed(path.join(import.meta.dirname, '..'))
  const found = await check(all)
  for (const line of found) console.log(line)
  console.log(`${found.length} of ${new Set(all.map(n => n.image)).size} images are in an arm64 host's way`)
  process.exitCode = found.length ? 1 : 0
}
