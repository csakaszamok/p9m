import fs from 'node:fs'
import type { ListFile } from '../../services/atomicWrite'
import { listTokens, replaceCreatorToken, type TokenInfo } from '../../services/tokens'

/** A creator token that has these sandboxes on its list. Written at once: a full list has hundreds */
export function createCreatorToken(owner: string, now = new Date(), sandboxes: string[] = [], file?: ListFile): { token: string; info: TokenInfo } {
  const { token, info } = replaceCreatorToken({ owner, sandbox: null, max: 1 }, now, file)!
  if (sandboxes.length) {
    const at = file?.file ?? process.env.ACCESS_TOKENS_FILE!
    const list = JSON.parse(fs.readFileSync(at, 'utf8')) as Array<{ id: string; sandboxes?: string[] }>
    list.find(t => t.id === info.id)!.sandboxes = sandboxes
    fs.writeFileSync(at, JSON.stringify(list))
  }
  return { token, info: listTokens(owner, file).find(t => t.id === info.id)! }
}
