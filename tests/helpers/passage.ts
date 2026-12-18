export const PASSAGE_HEADING = '## When an outgoing connection fails'

/** The passage about refused outgoing connections: from its heading to the next heading or the end of the file; '' without one */
export function passageOf(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const at = lines.indexOf(PASSAGE_HEADING)
  if (at < 0) return ''
  const rest = lines.slice(at + 1)
  const end = rest.findIndex(l => /^#{1,6} /.test(l))
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
}
