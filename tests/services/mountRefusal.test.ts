import { describe, expect, it } from 'vitest'
import { noteFailedStart, runtimeRefusal, startWasRefused, startWords } from '../../services/mountRefusal'

const unknown = 'unknown or invalid runtime name: gvisor'

it('tells a runtime Docker does not know from another error', () => {
  expect(runtimeRefusal(`Error response from daemon: ${unknown}`)).toBe('gvisor')
  expect(runtimeRefusal(unknown)).toBe('gvisor')
  expect(runtimeRefusal('OCI runtime create failed: runsc: no space left')).toBeNull()
  expect(runtimeRefusal('')).toBeNull()
})

describe('startWords', () => {
  it('gVisor is registered by p9m-gvisor some seconds after Docker Desktop starts: try again', () => {
    expect(startWords(unknown, { P9M_GVISOR_SERVICE: 'on' })).toMatch(/gVisor is not registered with Docker yet.*try again in a moment/)
  })

  // The service was taken out, or a Linux server: waiting does not help
  it('without the service it says how gVisor gets there', () => {
    expect(startWords(unknown, {})).toMatch(/gVisor is not registered with Docker here.*docker-compose\.desktop\.yml.*install-gvisor\.sh/)
  })

  // Docker's own words: the network's dummy link at the create, or the container's place on it at the start
  it.each([
    'failed to create network p9m-a_default: Error response from daemon: operation not supported',
    'Error response from daemon: failed to set up container networking: failed to create endpoint p9m-a on network p9m-a_default: failed to create the macvlan port: operation not supported',
  ])("no macvlan here: it says so, and to update Docker Desktop (%s)", said => {
    expect(startWords(said)).toBe("Docker cannot make the sandbox's own network (macvlan) here: update Docker Desktop, or on a Linux server load the kernel modules it needs (modprobe -a macvlan dummy; not found: install the kernel's extra modules, or restart the server if its kernel was updated)")
  })
  it('another reason a network was not made is left as Docker says it', () => {
    expect(startWords('failed to create network p9m-a_default: Error response from daemon: invalid pool request: Pool overlaps with other one on this address space')).toBeNull()
    // A bridge network's
    expect(startWords('failed to create network p9m-a_default: Error response from daemon: Failed to Setup IP tables: Unable to enable SKIP DNAT rule: iptables failed: operation not supported')).toBeNull()
    expect(startWords('Error response from daemon: failed to create the macvlan port: device or resource busy')).toBeNull()
  })

  // A kernel without IPv6 has no such setting: Docker's own words, of a newer and an older runc
  it.each([
    'Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: error during container init: open sysctl net.ipv6.conf.all.disable_ipv6 file: unsafe procfs detected: openat2 fsmount:fscontext:proc/./sys/net/ipv6/conf/all/disable_ipv6: no such file or directory',
    'OCI runtime create failed: runc create failed: unable to start container process: error during container init: open /proc/sys/net/ipv6/conf/all/disable_ipv6: no such file or directory: unknown',
  ])('no IPv6 in the kernel at all: it says so, and what to set instead (%s)', said => {
    expect(startWords(said)).toMatch(/^This server's kernel has IPv6 switched off as a whole \(ipv6\.disable=1, or its module is not loaded\).*net\.ipv6\.conf\.all\.disable_ipv6=1.*modprobe ipv6/)
  })
  it("another setting that is not there, or another error of this one: Docker's words stand", () => {
    expect(startWords('open sysctl net.ipv4.conf.eth9.rp_filter file: open /proc/sys/net/ipv4/conf/eth9/rp_filter: no such file or directory')).toBeNull()
    expect(startWords('open /proc/sys/net/ipv6/conf/eth9/disable_ipv6: no such file or directory')).toBeNull()
    expect(startWords('open /proc/sys/net/ipv6/conf/all/disable_ipv6: read-only file system\nstat /x: no such file or directory')).toBeNull()
  })

  it("a file of the sandbox as before; another runtime or error: none, Docker's words stand", () => {
    const data = '/var/lib/docker/volumes/p9m_sandboxes/_data'
    expect(startWords(`cannot access path ${data}/admin/p9m-a/inner: lstat ${data}/admin: no such file or directory`)).toBe('a file of the sandbox is not there: inner')
    expect(startWords('unknown or invalid runtime name: kata')).toBeNull()
    expect(startWords('no such network')).toBeNull()
  })
})

it('one whose containers may not be started is remembered, but not when it was Docker that did not answer', () => {
  noteFailedStart('p9m-c', Object.assign(new Error('a disk is below'), { barred: true }))
  noteFailedStart('p9m-d', Object.assign(new Error('Docker does not answer'), { barred: true, unanswered: true }))
  expect([startWasRefused('p9m-c'), startWasRefused('p9m-d')]).toEqual([true, false])
})

it('a start refused for its runtime is not remembered: the next visit tries again', () => {
  noteFailedStart('p9m-a', Object.assign(new Error('gVisor is not registered', { cause: { stderr: `Error response from daemon: ${unknown}` } }), { stderr: '' }))
  noteFailedStart('p9m-b', { stderr: unknown })
  expect([startWasRefused('p9m-a'), startWasRefused('p9m-b')]).toEqual([false, false])
})
