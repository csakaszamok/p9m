// The pages made on the server: a long list shows its first rows, and the rest behind one More, which opens all of it (a
// <details>, no script needed). Which rows is the console's rule (ui/more.js).
import path from 'node:path'
import { createRequire } from 'node:module'

interface More { details(items: string[], what: string, wrap: (rows: string) => string, keep?: (item: string, i: number) => boolean): string }
/** what: the rows, for the control's name; wrap: rows → the list they are in; keep: a row that is never hidden */
export const { details: moreDetails } = createRequire(path.join(process.cwd(), 'ui', 'more.js'))('./more.js') as More
