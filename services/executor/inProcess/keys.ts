import type { Handler } from '../ops'

const ssh = () => import('../sshKeys')
const claudeCode = () => import('../claudeCode')
const claudeLogin = () => import('../claudeLogin')
const copies = () => import('../copies')

const setAuthorizedKeys: Handler<'sandbox.setAuthorizedKeys'> = async (_caller, { name, ownerKeys }) => ({ count: (await ssh()).writeAuthorizedKeys(name, ownerKeys) })
const addExtraKey: Handler<'sandbox.addExtraKey'> = async (_caller, { name, key, ownerKeys }) => (await ssh()).addSandboxKey(name, key, ownerKeys)
const createGeneratedKey: Handler<'sandbox.createGeneratedKey'> = async (_caller, { name }) => ({ privateKey: (await ssh()).createGeneratedKey(name) })

const claudeCodeKeys: Handler<'claudeCode.keys'> = async (_caller, { name, ...keys }) => (await claudeCode()).updateClaudeCodeKeys(name, keys)
const claudeCodeUp: Handler<'claudeCode.up'> = async (_caller, { name }) => {
  const { execRun } = await import('../../docker')
  return (await claudeCode()).ensureClaudeCode(name, { exec: execRun })
}

const rotate: Handler<'dockerKeys.rotate'> = async (_caller, { name, restart }) => (await import('../dockerKeys')).rotateDockerKeys(name, restart)

const setConsent: Handler<'copyConsent.set'> = async (_caller, { name, grant }) => {
  const { grantCopyConsent, withdrawCopyConsent } = await copies()
  if (grant) return grantCopyConsent(name, grant.by)
  withdrawCopyConsent(name)
  return null
}
const takeConsent: Handler<'copyConsent.take'> = async (_caller, { name, record, mustConsent }) => ({ taken: (await copies()).takeCopy(name, record, mustConsent) })

const forgetLogin: Handler<'claudeLogin.forget'> = async (_caller, { name }) => (await claudeLogin()).removeClaudeLogin(name)
const refreshLogin: Handler<'claudeLogin.refresh'> = async (_caller, { name }) => (await claudeLogin()).refreshClaudeLogin(name)

export const keyOps = {
  'sandbox.setAuthorizedKeys': setAuthorizedKeys, 'sandbox.addExtraKey': addExtraKey, 'sandbox.createGeneratedKey': createGeneratedKey,
  'claudeCode.keys': claudeCodeKeys, 'claudeCode.up': claudeCodeUp, 'dockerKeys.rotate': rotate,
  'copyConsent.set': setConsent, 'copyConsent.take': takeConsent, 'claudeLogin.forget': forgetLogin, 'claudeLogin.refresh': refreshLogin,
}
