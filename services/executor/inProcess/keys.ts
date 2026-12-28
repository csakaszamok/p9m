import type { Handler } from '../ops'

const ssh = () => import('../sshKeys')
const claudeCode = () => import('../claudeCode')
const claudeLogin = () => import('../claudeLogin')
const copies = () => import('../copies')

/** The signed keys, if they are of this sandbox's owner: whoever the web says, no other's open it */
async function ownersKeys(name: string, signed: string): Promise<string[]> {
  const owner = (await import('../../sandboxPaths')).ownerOfSandbox(name)
  if (owner === null) throw new Error(`Sandbox not found: ${name}`)
  return (await import('../proof')).proofs().keys(signed, owner)
}

const setAuthorizedKeys: Handler<'sandbox.setAuthorizedKeys'> = async (_caller, { name, ownerKeys, onlyRemove }) => {
  const lines = await ownersKeys(name, ownerKeys)
  if (onlyRemove) return (await ssh()).takeOutRemovedKeys(name, lines)
  return { count: (await ssh()).writeAuthorizedKeys(name, lines) }
}
const addExtraKey: Handler<'sandbox.addExtraKey'> = async (_caller, { name, key, ownerKeys }) => {
  const lines = await ownersKeys(name, ownerKeys)
  return (await ssh()).addSandboxKey(name, key, lines)
}
const createGeneratedKey: Handler<'sandbox.createGeneratedKey'> = async (_caller, { name }) => ({ privateKey: (await ssh()).createGeneratedKey(name) })
const generatedKey: Handler<'sandbox.generatedKey'> = async (_caller, { name }) => {
  const privateKey = (await ssh()).readGeneratedKey(name)
  return privateKey ? { privateKey } : null
}

const claudeCodeKeys: Handler<'claudeCode.keys'> = async (_caller, { name, ...keys }) => (await claudeCode()).updateClaudeCodeKeys(name, keys)
const claudeCodeUp: Handler<'claudeCode.up'> = async (_caller, { name }) => {
  const { execRun } = await import('../../docker')
  return (await claudeCode()).ensureClaudeCode(name, { exec: execRun })
}

const rotate: Handler<'dockerKeys.rotate'> = async (_caller, { name, restart }) => (await import('../dockerKeys')).rotateDockerKeys(name, restart)

/** The web only carries them: what p9m-login signed says who may have them and which key they are sealed to */
const forGateway: Handler<'dockerKeys.forGateway'> = async (_caller, { name, pass }) => {
  const by = (await import('../proof')).proofs().pass(pass)
  const [{ hasDocker }, { ownerOfSandbox }] = await Promise.all([import('../../capabilities'), import('../../sandboxPaths')])
  const owner = ownerOfSandbox(name)
  if (owner === null || !hasDocker(name)) return null
  const its = by.sub.toLowerCase() === owner.toLowerCase()
  // A program's is made in the name of the sandbox's owner. That it was, nobody has looked but the web
  if (by.program !== undefined ? by.program !== name || !its : by.role !== 'admin' && !its) return null
  const [{ keysOf }, { sealTo }] = await Promise.all([import('../innerLink'), import('../../login/box')])
  return { sealed: sealTo(by.to, name, JSON.stringify(keysOf(name))) }
}

const setConsent: Handler<'copyConsent.set'> = async (caller, { name, grant }) => {
  const { grantCopyConsent, withdrawCopyConsent } = await copies()
  if (grant) return grantCopyConsent(name, caller.sub)
  withdrawCopyConsent(name)
  return null
}
const takeConsent: Handler<'copyConsent.take'> = async (caller, { name, ...more }) => ({ via: (await copies()).takeCopy(name, caller.sub, more) })

const forgetLogin: Handler<'claudeLogin.forget'> = async (_caller, { name }) => (await claudeLogin()).removeClaudeLogin(name)
const refreshLogin: Handler<'claudeLogin.refresh'> = async (_caller, { name }) => (await claudeLogin()).refreshClaudeLogin(name)

export const keyOps = {
  'sandbox.setAuthorizedKeys': setAuthorizedKeys, 'sandbox.addExtraKey': addExtraKey, 'sandbox.createGeneratedKey': createGeneratedKey, 'sandbox.generatedKey': generatedKey,
  'claudeCode.keys': claudeCodeKeys, 'claudeCode.up': claudeCodeUp, 'dockerKeys.rotate': rotate, 'dockerKeys.forGateway': forGateway,
  'copyConsent.set': setConsent, 'copyConsent.take': takeConsent, 'claudeLogin.forget': forgetLogin, 'claudeLogin.refresh': refreshLogin,
}
