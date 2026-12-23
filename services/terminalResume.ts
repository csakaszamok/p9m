/**
 * A browser terminal that continues a teleported conversation: /sandboxes/:name/terminal?container=claude&resume=<id>
 * &dir=<folder> runs `claude --resume <id>` in that folder, then leaves a shell. The link /p9m:teleport gives every
 * user. Only these two, strictly checked: a link someone else sends can at most open a conversation in your own
 * container, never run a command.
 */
export interface TerminalResume { resume: string; dir: string }

/** A container name (or id) as Docker allows it: nothing else reaches the inner Docker's exec */
export const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// The folder /p9m:teleport puts a project in (teleport-lib.sh's tp_project_name: lower case, digits, . _ -)
export const DIR = /^\/home\/agent\/workspace\/[a-z0-9_-][a-z0-9._-]{0,127}$/

/** The resume of these query parameters: null when there is none, 'bad' when one is given and not valid (or half). */
export function terminalResume(params: URLSearchParams): TerminalResume | null | 'bad' {
  const resume = params.get('resume'), dir = params.get('dir')
  if (resume === null && dir === null) return null
  if (!resume || !dir || !UUID.test(resume) || !DIR.test(dir) || params.get('container') === null) return 'bad'
  return { resume, dir }
}
