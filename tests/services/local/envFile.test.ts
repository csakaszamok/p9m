import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readEnv, writeEnv } from '../../../services/local/envFile'

const hasCompose = (() => { try { execFileSync('docker', ['compose', 'version'], { stdio: 'pipe' }); return true } catch { return false } })()

const AWKWARD = [
  "/run/desktop/mnt/host/c/Users/Kovács Éva/it's", 'a # b', 'a "b" c', 'back\\slash',
  "it's # both", "'quoted'", '"quoted"', '#first', '  spaced  ', 'ends with \\', "# it's \\",
]

/** The values docker compose gives for these names of an .env */
function composeReads(env: string, names: string[]): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-env-'))
  try {
    fs.writeFileSync(path.join(dir, '.env'), env)
    fs.writeFileSync(path.join(dir, 'compose.yml'), `services:\n  a:\n    image: x\n    environment:\n${names.map(k => `      ${k}: \${${k}}\n`).join('')}`)
    const config = JSON.parse(execFileSync('docker', ['compose', '-f', 'compose.yml', 'config', '--format', 'json'], { cwd: dir, encoding: 'utf8' })) as { services: { a: { environment: Record<string, string> } } }
    return config.services.a.environment
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

describe('readEnv', () => {
  it('takes the last line of a name, and no comment', () => {
    const read = readEnv('# A=no\nA=1\r\n  B = two words # said\nA=3\nexport C=\'x # y\' # said\nD="a\\"b\\\\c"\n\nE=\n')
    expect(Object.fromEntries(read)).toEqual({ A: '3', B: 'two words', C: 'x # y', D: 'a"b\\c', E: '' })
  })
})

describe('readEnv, where compose would read something else', () => {
  it.each(['A=my$ecret', 'A="${HOME}"', 'A="a\\$b"', 'A="a\\nb"', 'A: my$ecret'])('refuses %s when A is used, naming it', line => {
    const read = readEnv(`${line}\nB=fine\n`)
    expect(read.get('B')).toBe('fine')
    expect(() => read.get('A')).toThrow(/\bA\b/)
  })
  it('takes what compose takes as written: single quotes, a comment, a backslash without quotes', () => {
    expect(Object.fromEntries(['A', 'B', 'C', 'D'].map(k => [k, readEnv("A='$x \\n'\nB=b # $HOME\nC=a\\nb\nD=a$\nD=last\n").get(k)])))
      .toEqual({ A: '$x \\n', B: 'b', C: 'a\\nb', D: 'last' })
  })
  // What compose 5.8 works out in double quotes; every other backslash it leaves as written
  const WORKED_OUT = ['a', 'b', 'f', 'n', 'r', 't', 'v', '0'].map(c => `x\\${c}y`).concat('x\\0101y', '\\\\\\ny')
  const AS_WRITTEN = [['C:\\Users\\me', 'C:\\Users\\me'], ['a\\mb', 'a\\mb'], ['x\\x41\\u0041\\101\\c\\\'y', 'x\\x41\\u0041\\101\\c\\\'y'], ['a\\\\nb', 'a\\nb'], ['a\\"b', 'a"b']]
  it.each(WORKED_OUT)('refuses "%s"', v => {
    expect(() => readEnv(`A="${v}"\n`).get('A')).toThrow(/\bA\b/)
  })
  it.each(AS_WRITTEN)('reads "%s" as compose does', (written, read) => {
    expect(readEnv(`A="${written}"\n`).get('A')).toBe(read)
  })
  it.skipIf(!hasCompose)('is right about what docker compose works out', () => {
    const all = [...WORKED_OUT.map(v => [v, null] as const), ...AS_WRITTEN]
    const config = composeReads(all.map(([v], i) => `V${i}="${v}"\n`).join(''), all.map((_, i) => `V${i}`))
    all.forEach(([written, read], i) => {
      if (read === null) expect(config[`V${i}`], written).not.toBe(written)
      else expect(config[`V${i}`], written).toBe(read)
    })
  }, 30_000)
  it('sees KEY: value as set, and writes over it', () => {
    expect(Object.fromEntries(readEnv('A: one two\nB:three\n  C : four\n'))).toEqual({ A: 'one two', B: 'three', C: 'four' })
    expect(writeEnv('A: one\nB=2\n', { A: 'new' })).toBe('A=new\nB=2\n')
  })
})

describe('writeEnv', () => {
  it('changes and adds only what it is given; every other line, comment and order stays', () => {
    const text = '# top\r\nA=1\r\n# A=commented\r\nOWN=mine # said\r\nB=old\r\n'
    expect(writeEnv(text, { B: 'new', C: '3' })).toBe('# top\r\nA=1\r\n# A=commented\r\nOWN=mine # said\r\nB=new\r\nC=3\r\n')
    expect(writeEnv('A=1', { C: '3' })).toBe('A=1\nC=3\n')
    expect(writeEnv('A=1\n', {})).toBe('A=1\n')
  })
  it('gives every awkward value back to readEnv', () => {
    for (const v of AWKWARD) expect(readEnv(writeEnv('', { V: v })).get('V'), v).toBe(v)
  })
  it.each(['a$b', '${HOME}', 'two\nlines', 'a\rb'])('refuses %j', v => {
    expect(() => writeEnv('', { V: v })).toThrow(/V/)
  })
  it.skipIf(!hasCompose)("gives every awkward value back to docker compose", () => {
    const set = Object.fromEntries(AWKWARD.map((v, i) => [`V${i}`, v]))
    expect(composeReads(writeEnv('', set), Object.keys(set))).toEqual(set)
  }, 30_000)
})
