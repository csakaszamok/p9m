import type { LogEvent } from '../../innerTypes'
import type { Executor, Handler } from '../ops'

const files = async () => (await import('../files')).sandboxFiles
/** The path as the Files tab may reach it; it throws for any other, whoever asked. */
async function checked(name: string, path: string): Promise<string> {
  const { fileRootsOf, safePath } = await import('../../sandboxFiles')
  return safePath(path, fileRootsOf(name))
}

const list: Handler<'files.list'> = async (_caller, { name, path }) => (await files()).list(name, await checked(name, path))
const readText: Handler<'files.readText'> = async (_caller, { name, path }) => ({ text: await (await files()).readText(name, await checked(name, path)) })
const mkdir: Handler<'files.mkdir'> = async (_caller, { name, path }) => (await files()).mkdir(name, await checked(name, path))
const remove: Handler<'files.remove'> = async (_caller, { name, path }) => (await files()).remove(name, await checked(name, path))

export const fileOps = { 'files.list': list, 'files.readText': readText, 'files.mkdir': mkdir, 'files.remove': remove }

/** What is no single answer: a shell, a download, an upload, logs */
export const streams: Pick<Executor, 'shell' | 'innerShell' | 'download' | 'upload' | 'logs'> = {
  shell: async (_caller, name, { cols, rows }) => (await import('../../docker')).openShell(name, cols, rows),
  innerShell: async (_caller, name, o) => (await import('../innerLink')).shellHandle(name, o),
  download: async (_caller, name, path) => (await files()).download(name, await checked(name, path)),
  upload: async (_caller, name, path, data) => (await files()).write(name, await checked(name, path), data),
  logs: async (_caller, name, o, signal) => {
    const { askInner, wholeAnswer } = await import('../innerLink')
    // A line of JSON for each event already: nobody here looks into it
    return wholeAnswer(name, await askInner('logs', { name, ...o }, { signal }), Infinity) as unknown as AsyncIterable<LogEvent>
  },
}
