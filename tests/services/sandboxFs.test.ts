import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { copySandboxDir, copySandboxFiles, readSandboxFile, readSandboxFileIfAny, rewriteSandboxFile, writeSandboxFile } from '../../services/sandboxFs'

// Root in a sandbox could write its /inner and /certs (before 0.12.22): a symlink there must never lead Purgatorium,
// which reads and writes them as root, to one of its own files
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-sbfs-'))
// Making a symlink needs a privilege on Windows: those cases run on Linux (CI)
const symlinks = process.platform !== 'win32'

describe('readSandboxFile', () => {
  it('reads a plain file, within the size limit', () => {
    const d = tmp()
    fs.mkdirSync(`${d}/inner`)
    fs.writeFileSync(`${d}/inner/docker-compose.yml`, 'services: {}\n')
    expect(readSandboxFile(d, 'inner/docker-compose.yml')).toBe('services: {}\n')
    expect(() => readSandboxFile(d, 'inner/docker-compose.yml', 4)).toThrow('Larger than 4 bytes')
    expect(readSandboxFileIfAny(d, 'inner/missing.yml')).toBeNull()
    expect(() => readSandboxFile(d, '../x')).toThrow('Not a path in the sandbox')
  })

  it.runIf(symlinks)('refuses a symlinked file and a symlinked folder on the way', () => {
    const d = tmp(), secret = path.join(tmp(), 'environ')
    fs.writeFileSync(secret, 'ADMIN_TOKEN=x')
    fs.mkdirSync(`${d}/inner`)
    fs.symlinkSync(secret, `${d}/inner/docker-compose.yml`)
    expect(() => readSandboxFile(d, 'inner/docker-compose.yml')).toThrow()
    expect(readSandboxFileIfAny(d, 'inner/docker-compose.yml')).toBeNull()
    fs.mkdirSync(`${d}/certs`)
    fs.symlinkSync(path.dirname(secret), `${d}/certs/client`)
    expect(() => readSandboxFile(d, 'certs/client/environ')).toThrow('Not a folder')
  })

  // A FIFO opened for reading without O_NONBLOCK waits for a writer: Purgatorium would hang on it
  it.runIf(symlinks)('readSandboxFile on a FIFO throws "Not a file" without blocking', () => {
    const d = tmp()
    fs.mkdirSync(`${d}/inner`)
    execFileSync('mkfifo', [`${d}/inner/docker-compose.yml`])
    expect(() => readSandboxFile(d, 'inner/docker-compose.yml')).toThrow('Not a file')
  })
})

describe('copySandboxDir', () => {
  // Guest root (under Kata, host root) can plant setuid files, links and FIFOs in a sandbox's directory
  it.runIf(symlinks)('copySandboxDir copies regular files with normalized modes and skips the rest', () => {
    const src = tmp(), dest = path.join(tmp(), 'config')
    fs.writeFileSync(`${src}/docker-compose.yml`, 'services: {}\n')
    fs.chmodSync(`${src}/docker-compose.yml`, 0o640)
    fs.writeFileSync(`${src}/suid`, '#!/bin/sh\n')
    fs.chmodSync(`${src}/suid`, 0o4755)
    fs.mkdirSync(`${src}/certs`)
    fs.writeFileSync(`${src}/certs/ca.pem`, 'ca')
    fs.symlinkSync('/etc/passwd', `${src}/passwd`)
    execFileSync('mkfifo', [`${src}/fifo`])
    fs.mkdirSync(`${src}/ssh-host-keys`)
    fs.writeFileSync(`${src}/ssh-host-keys/key`, 'k')
    copySandboxDir(src, dest, ['ssh-host-keys'])
    const mode = (p: string) => fs.statSync(path.join(dest, p)).mode & 0o7777
    expect(mode('.')).toBe(0o700)
    expect(fs.readFileSync(`${dest}/docker-compose.yml`, 'utf8')).toBe('services: {}\n')
    expect(mode('docker-compose.yml')).toBe(0o600)
    expect(mode('suid')).toBe(0o644)
    expect(mode('certs')).toBe(0o700)
    expect(fs.readFileSync(`${dest}/certs/ca.pem`, 'utf8')).toBe('ca')
    expect(fs.readdirSync(dest).sort()).toEqual(['certs', 'docker-compose.yml', 'suid'])
  })
})

describe('copySandboxDir: skip', () => {
  // A path below the top level too: the claude-code container's authorized_keys stays out of an archive
  it('leaves out a top-level entry and a file below one, by path, and nothing of the same name elsewhere', () => {
    const src = tmp(), dest = path.join(tmp(), 'config')
    fs.mkdirSync(`${src}/inner/claude-code`, { recursive: true })
    fs.writeFileSync(`${src}/inner/claude-code/authorized_keys`, 'ssh-ed25519 AAAA\n')
    fs.writeFileSync(`${src}/inner/claude-code/compose.yml`, 'services: {}\n')
    fs.writeFileSync(`${src}/authorized_keys`, 'the sandbox\'s own\n')
    fs.writeFileSync(`${src}/hold.json`, '{}')
    copySandboxDir(src, dest, ['hold.json', 'inner/claude-code/authorized_keys'])
    expect(fs.readdirSync(`${dest}/inner/claude-code`)).toEqual(['compose.yml'])
    expect(fs.readFileSync(`${dest}/authorized_keys`, 'utf8')).toBe('the sandbox\'s own\n')
    expect(fs.existsSync(`${dest}/hold.json`)).toBe(false)
  })
})

describe('copySandboxFiles', () => {
  // The sandbox writes its ssh-host-keys folder: only the named key files go, and only regular ones
  it.runIf(symlinks)('copies only the named regular files, a private one private', () => {
    const src = tmp(), dest = path.join(tmp(), 'keys')
    fs.writeFileSync(`${src}/ssh_host_ed25519_key`, 'private')
    fs.chmodSync(`${src}/ssh_host_ed25519_key`, 0o600)
    fs.writeFileSync(`${src}/ssh_host_ed25519_key.pub`, 'public')
    fs.chmodSync(`${src}/ssh_host_ed25519_key.pub`, 0o4755)
    fs.symlinkSync('/etc/shadow', `${src}/ssh_host_rsa_key`)
    execFileSync('mkfifo', [`${src}/ssh_host_ecdsa_key`])
    fs.writeFileSync(`${src}/planted`, 'x')
    copySandboxFiles(src, dest, ['ssh_host_ed25519_key', 'ssh_host_ed25519_key.pub', 'ssh_host_rsa_key', 'ssh_host_ecdsa_key', 'ssh_host_ecdsa_key.pub'])
    const mode = (p: string) => fs.statSync(path.join(dest, p)).mode & 0o7777
    expect(fs.readdirSync(dest).sort()).toEqual(['ssh_host_ed25519_key', 'ssh_host_ed25519_key.pub'])
    expect(mode('.')).toBe(0o700)
    expect(mode('ssh_host_ed25519_key')).toBe(0o600)
    expect(mode('ssh_host_ed25519_key.pub')).toBe(0o644)
    expect(fs.readFileSync(`${dest}/ssh_host_ed25519_key`, 'utf8')).toBe('private')
  })

  it.runIf(symlinks)('copies nothing when the folder is a link, or not there', () => {
    const real = tmp(), parent = tmp()
    fs.writeFileSync(`${real}/ssh_host_ed25519_key`, 'k')
    fs.symlinkSync(real, `${parent}/keys`)
    copySandboxFiles(`${parent}/keys`, `${parent}/out`, ['ssh_host_ed25519_key'])
    copySandboxFiles(`${parent}/missing`, `${parent}/out2`, ['ssh_host_ed25519_key'])
    expect(fs.existsSync(`${parent}/out`)).toBe(false)
    expect(fs.existsSync(`${parent}/out2`)).toBe(false)
  })
})

describe('rewriteSandboxFile', () => {
  it('another file in the place of the old one, with its mode; whoever has the old one open reads that whole', () => {
    const file = `${tmp()}/docker-compose.yml`
    fs.writeFileSync(file, 'old text\n'); fs.chmodSync(file, 0o640)
    const open = fs.openSync(file, 'r'), was = fs.statSync(file)
    rewriteSandboxFile(file, 'new\n')
    expect([fs.readFileSync(open, 'utf8'), fs.readFileSync(file, 'utf8')]).toEqual(['old text\n', 'new\n'])
    fs.closeSync(open)
    const now = fs.statSync(file)
    if (symlinks) expect([now.mode & 0o777, now.uid, now.ino === was.ino]).toEqual([0o640, was.uid, false])
    expect(fs.readdirSync(path.dirname(file))).toEqual(['docker-compose.yml'])
  })
  it('one that is gone is not made', () => {
    const d = tmp()
    expect(() => rewriteSandboxFile(`${d}/docker-compose.yml`, 'x')).toThrow('ENOENT')
    expect(fs.readdirSync(d)).toEqual([])
  })
  it('no compose file of a sandbox is written over in place', () => {
    const inPlace = (fs.readdirSync('services', { recursive: true }) as string[]).filter(f => f.endsWith('.ts') && /writeFileSync\((composePath|file), (with(?!RememberedHosts)|next|original|after|before|edit)/.test(fs.readFileSync(`services/${f}`, 'utf8')))
    expect(inPlace).toEqual([])
  })
})

describe('writeSandboxFile', () => {
  it('writes a new file with its mode, making the folders', () => {
    const d = tmp()
    writeSandboxFile(d, 'certs/client/key.pem', 'k', 0o600)
    expect(fs.readFileSync(`${d}/certs/client/key.pem`, 'utf8')).toBe('k')
    if (process.platform !== 'win32') expect(fs.statSync(`${d}/certs/client/key.pem`).mode & 0o777).toBe(0o600)
    writeSandboxFile(d, 'certs/client/key.pem', 'k2', 0o600)
    expect(fs.readFileSync(`${d}/certs/client/key.pem`, 'utf8')).toBe('k2')
  })

  it.runIf(symlinks)('replaces a symlink instead of writing through it, and refuses a symlinked folder', () => {
    const d = tmp(), target = path.join(tmp(), 'tls.yml')
    fs.writeFileSync(target, 'mine')
    fs.mkdirSync(`${d}/certs/server`, { recursive: true })
    fs.symlinkSync(target, `${d}/certs/server/cert.pem`)
    writeSandboxFile(d, 'certs/server/cert.pem', 'cert')
    expect(fs.readFileSync(target, 'utf8')).toBe('mine')
    expect(fs.lstatSync(`${d}/certs/server/cert.pem`).isSymbolicLink()).toBe(false)
    fs.symlinkSync(path.dirname(target), `${d}/certs/client`)
    expect(() => writeSandboxFile(d, 'certs/client/tls.yml', 'x')).toThrow('Not a folder')
    expect(fs.readFileSync(target, 'utf8')).toBe('mine')
  })
})
