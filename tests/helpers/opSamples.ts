import type { OpName } from '../../services/executor/ops'

export const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA a'
/** Its shape only: whose keys they are is the handler's to check (keys.test.ts) */
const SIGNED = '{"owner":"ann@x.test"}.sig'
const ID = '0123456789abcdef'.repeat(4)
/** Arguments of the right shape for each operation, about p9m-a where one is named */
export const SAMPLE: Record<OpName, unknown> = {
  'host.info': {}, 'host.webNetworks': {},
  'sandboxes.list': {}, 'archive.owners': {}, 'storage.owners': {}, 'archive.list': {}, 'archive.delete': { id: 'p9m-a-2026-12-01T10-20-30-400Z', typed: 'a' }, 'sandboxes.pause': {}, 'sandboxes.resume': {}, 'sandbox.state': { name: 'p9m-a' }, 'sandbox.busy': { name: 'p9m-a' }, 'sandbox.stats': { name: 'p9m-a' },
  'sandbox.usage': { names: ['p9m-a'] }, 'sandbox.disk': { names: ['p9m-a'] }, 'sandbox.lastPrune': { name: 'p9m-a' }, 'sandbox.remember': { name: 'p9m-a', what: 'apps', value: [] },
  'sandbox.start': { name: 'p9m-a' }, 'sandbox.wake': { name: 'p9m-a' }, 'sandbox.wakeEnded': { name: 'p9m-a' }, 'sandbox.stop': { name: 'p9m-a' },
  'sandbox.restart': { name: 'p9m-a' }, 'sandbox.resume': { name: 'p9m-a' }, 'sandbox.deepSleep': { name: 'p9m-a', ifDue: true },
  'sandbox.create': { innerStack: false, owner: 'ann@x.test', ownerKeys: SIGNED },
  'sandbox.created': { name: 'p9m-a', ms: 10, incarnation: 'i1' }, 'sandbox.remove': { name: 'p9m-a', archive: true },
  'timers.enforceLock': { name: 'p9m-a' }, 'timers.restartCompanions': { name: 'p9m-a' }, 'timers.keepPrune': { name: 'p9m-a' },
  'sandbox.setLimits': { name: 'p9m-a', limits: { cpus: 1 } }, 'sandbox.setSleep': { name: 'p9m-a', changes: { idle_timeout: '1h' } },
  'sandbox.setDiskLimit': { name: 'p9m-a', bytes: 2 ** 30 }, 'sandbox.setMounts': { name: 'p9m-a', mounts: [{ host: '/srv/data', target: '/data', readonly: true }] },
  'sandbox.setAuthorizedKeys': { name: 'p9m-a', ownerKeys: SIGNED, onlyRemove: true }, 'sandbox.addExtraKey': { name: 'p9m-a', key: KEY, ownerKeys: SIGNED },
  'sandbox.createGeneratedKey': { name: 'p9m-a' }, 'sandbox.generatedKey': { name: 'p9m-a' }, 'claudeCode.keys': { name: 'p9m-a', liveTokens: [] }, 'dockerKeys.rotate': { name: 'p9m-a', restart: false }, 'dockerKeys.forGateway': { name: 'p9m-a', pass: '{"to":"k","program":"p9m-a"}.sig' },
  'copyConsent.set': { name: 'p9m-a', grant: true }, 'copyConsent.take': { name: 'p9m-a' },
  'claudeLogin.forget': { name: 'p9m-a' }, 'claudeLogin.refresh': { name: 'p9m-a' },
  'sandbox.setTitle': { name: 'p9m-a', title: 'Shop' }, 'sandbox.setAppNames': { name: 'p9m-a', grants: [] }, 'sandbox.setPorts': { name: 'p9m-a', reload: false },
  'sandbox.lock': { name: 'p9m-a' }, 'sandbox.unlock': { name: 'p9m-a' },
  'files.list': { name: 'p9m-a', path: '/root' }, 'files.readText': { name: 'p9m-a', path: '/root/a' }, 'files.mkdir': { name: 'p9m-a', path: '/root/d' },
  'files.remove': { name: 'p9m-a', path: '/root/a' }, 'claudeCode.up': { name: 'p9m-a' }, 'inner.apps': { name: 'p9m-a' }, 'inner.containers': { name: 'p9m-a' }, 'inner.volumes': { name: 'p9m-a' }, 'inner.working': { name: 'p9m-a' }, 'inner.keys': { name: 'p9m-a' },
  'egress.change': { name: 'p9m-a', change: { expire: true } }, 'egress.dropped': { name: 'p9m-a' }, 'egress.ping': { name: 'p9m-a', set: { flush: true } },
  'egress.gatewayStarted': { name: 'p9m-a' }, 'egress.ready': { status: 'off' },
  'egress.setRanges': { never: [], hostRanges: [], closed: false, newMode: 'block', ownersMayMonitor: false }, 'egress.applyAll': {},
  'backup.config': {}, 'backup.view': { name: 'p9m-a' }, 'backup.brief': { name: 'p9m-a' }, 'backup.overview': {}, 'backup.page': {},
  'backup.setSchedule': { name: 'p9m-a', schedule: null }, 'backup.run': { name: 'p9m-a' },
  'backup.restore': { of: { sandbox: 'p9m-a' }, entryId: ID, way: { how: 'restore_in_place', typed: null } },
  'backup.restoreJob': { jobId: 'j1' }, 'backup.restoreCreated': { jobId: 'j1', name: 'p9m-a' }, 'backup.restoreCommit': { jobId: 'j1' },
  'backup.restoreAbandon': { jobId: 'j1', message: 'x' },
  'events.drain': { after: null }, 'sandbox.removalDone': { deletionId: 'd1' }, 'sandbox.removalPending': { deletionId: 'd1' },
  'sandbox.quiet': { name: 'p9m-a', holdId: 'h1' },
  'registry.token': { want: [{ repo: 'a/web', actions: ['pull'] }] },
  'registry.usage': { name: 'p9m-a' }, 'registry.gone': { raws: ['a'] },
  'names.removed': {}, 'names.clear': { raw: 'gone' }, 'names.forget': { raw: 'gone' },
  'audit.drain': { after: { boot: 'b', seq: 0 } },
  'audit.event': { event: { action: 'x.y', outcome: 'ok', channel: 'script', actor: { sub: 'admin' } } },
}
