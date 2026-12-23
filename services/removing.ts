/** Sandboxes being deleted (or waiting for their turn): nothing may start them or use their volumes meanwhile. */
const removing = new Map<string, Promise<string>>()

export function isRemoving(name: string): boolean { return removing.has(name) }

/** Those being deleted now */
export const removingNow = (): string[] => [...removing.keys()]

/** For whatever would start a sandbox. */
export function refuseIfRemoving(name: string): void {
  if (isRemoving(name)) throw new Error(`Sandbox not found: ${name} is being deleted`)
}

/** Runs a sandbox's delete; a second one meanwhile is the same one. */
export function removeOnce(name: string, remove: () => Promise<string>): Promise<string> {
  const current = removing.get(name)
  if (current) return current
  const p = remove().finally(() => removing.delete(name))
  removing.set(name, p)
  return p
}
