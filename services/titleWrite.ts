import fs from 'fs'
import path from 'path'
import { writeSandboxFileAtomic } from './sandboxFs'
import { TITLE_FILE } from './title'
import { WEB_READS } from './webUser'

// A sandbox's title.json, written: the executor's alone (title.ts reads it)

export const titleText = (title: string): string => JSON.stringify({ title })

/** title: as cleanTitle gives it; '' takes it away */
export function writeTitleTo(dir: string, title: string): void {
  if (title) writeSandboxFileAtomic(dir, TITLE_FILE, titleText(title), WEB_READS)
  else fs.rmSync(path.join(dir, TITLE_FILE), { force: true })
}
