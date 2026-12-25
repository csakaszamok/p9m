import { describe, expect, it } from 'vitest'
import { ensureGatewayImage } from '../../../services/egress/gatewayImage'
import { EGRESS_IMAGE } from '../../../services/egress/image'

describe("the gateway's image", () => {
  const docker = (answers: Record<string, unknown>) => {
    const asked: string[][] = []
    return { asked, run: async (args: string[]) => { asked.push(args); const a = answers[args[0]]; if (a) throw a } }
  }
  it('here already: not pulled', async () => {
    const d = docker({})
    await ensureGatewayImage(undefined, d.run)
    expect(d.asked).toEqual([['image', 'inspect', '--format', '{{.Id}}', EGRESS_IMAGE]])
  })
  it('not here: pulled', async () => {
    const d = docker({ image: new Error('No such image') })
    await ensureGatewayImage(undefined, d.run)
    expect(d.asked[1]).toEqual(['pull', '--quiet', EGRESS_IMAGE])
  })
  it("not to be had: Docker's last line says why; one that hangs, how long it was waited for", async () => {
    const image = new Error('No such image')
    await expect(ensureGatewayImage(undefined, docker({ image, pull: Object.assign(new Error('Command failed'), { stderr: 'a\nError response from daemon: toomanyrequests\n' }) }).run)).rejects.toThrow(/^Error response from daemon: toomanyrequests$/)
    await expect(ensureGatewayImage(undefined, docker({ image, pull: Object.assign(new Error('Command failed'), { killed: true }) }).run)).rejects.toThrow(/did not end within 15 minutes/)
  })
})
