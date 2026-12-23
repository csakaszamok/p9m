// For a reader in a process of its own (readerProcess.ts), where there is no tsx: Node takes the types out itself, and
// this finds the .ts files. And two of a sandbox's answers do what no answer should be able to
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL) {
      const url = new URL(`${specifier}.ts`, context.parentURL)
      if (fs.existsSync(fileURLToPath(url))) return next(url.href, context)
    }
    return next(specifier, context)
  },
})

const parse = JSON.parse, kept = []
JSON.parse = (text, how) => {
  if (String(text).startsWith('["SPIN"')) for (;;);
  if (String(text).startsWith('["EAT"')) {
    for (let i = 0; i < 30; i++) kept.push(Buffer.alloc(16 * 1024 * 1024, 1))
    const until = Date.now() + 2000
    while (Date.now() < until);
  }
  return parse(text, how)
}
