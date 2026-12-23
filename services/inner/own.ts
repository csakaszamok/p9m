/**
 * A sandbox's answer is one long text, and a piece cut out of a text keeps the whole of it in memory for as long as the
 * piece lives. So whatever outlives its answer goes through one of these.
 */

/** The same text, by itself */
export const own = (text: string): string => Buffer.from(text).toString()
/** Its beginning, of so many characters at most */
export const cut = (text: string, max: number): string => text.length <= max ? text : own(text.slice(0, max))
