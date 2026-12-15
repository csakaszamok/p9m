import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { ACTIONS, OTHER_ACTIONS } from '../../../services/audit/actions'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOC = fs.readFileSync(path.join(ROOT, 'docs', 'audit-log.md'), 'utf8').replace(/\r\n/g, '\n')

// Every action an event can carry: the routes' table and the ones recorded elsewhere
const routeActions = Object.values(ACTIONS).flatMap(e => 'audit' in e ? [] : [e.action])
const known = new Set([...routeActions, ...OTHER_ACTIONS])

/** The first cell of each row of the catalogue table (the section "What is recorded"). */
function catalogueNames(): string[] {
  const start = DOC.indexOf('\n## What is recorded')
  expect(start, 'a "## What is recorded" section').toBeGreaterThan(-1)
  const end = DOC.indexOf('\n## ', start + 1)
  const section = DOC.slice(start, end === -1 ? undefined : end)
  return section.split('\n')
    .filter(line => line.startsWith('| `'))
    .flatMap(line => [...line.split('|')[1].matchAll(/`([^`]+)`/g)].map(m => m[1]))
}

describe('docs/audit-log.md', () => {
  it('names every action in backticks in the catalogue', () => {
    const listed = new Set(catalogueNames())
    const missing = [...known].filter(a => !listed.has(a)).sort()
    expect(missing).toEqual([])
  })

  it('lists in the catalogue only actions that exist', () => {
    const unknown = catalogueNames().filter(a => !known.has(a))
    expect(unknown).toEqual([])
  })

  it('names each action once in the catalogue', () => {
    const names = catalogueNames()
    expect(names.filter((a, i) => names.indexOf(a) !== i)).toEqual([])
  })

  // Any dotted name in backticks elsewhere in the page that looks like an action must be one
  it('mentions no action that does not exist', () => {
    const prefixes = new Set([...known].map(a => a.split('.')[0]))
    const mentioned = [...DOC.matchAll(/`([a-z_]+(?:\.[a-z_]+)+)`/g)].map(m => m[1])
      .filter(a => prefixes.has(a.split('.')[0]) && !a.endsWith('.'))
      // file names and the like are not actions
      .filter(a => !/\.(md|mjs|ts|jsonl|csv|yml|txt|sh|env|json)$/.test(a))
    expect([...new Set(mentioned.filter(a => !known.has(a)))]).toEqual([])
  })
})
