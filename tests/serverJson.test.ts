import { describe, it, expect } from 'vitest'
import fs from 'fs'

// The MCP Registry entry: its name belongs to the p9m-team user, and the registry takes one server per remote address
// (the addresses of the entries made before 0.12.0 are theirs).
const json = JSON.parse(fs.readFileSync('server.json', 'utf8'))

describe('server.json', () => {
  it('is io.github.p9m-team/p9m with a remote address of its own', () => {
    expect(json.name).toBe('io.github.p9m-team/p9m')
    expect(json.remotes[0].url).toBe('https://{purgatorium_host}/mcp')
    expect(Object.keys(json.remotes[0].variables)).toEqual(['purgatorium_host'])
  })
})
