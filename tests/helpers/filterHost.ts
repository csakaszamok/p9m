import type { Host, Labels } from '../../services/dockerFilter/p9mRules'
import { runtimeImages, runtimeServices } from '../../services/dockerFilter/images'
import { sysAdminProfile } from '../../services/dockerFilter/p9mHost'

export const SANDBOX = 'p9m-X'
/** docker-filter's own image: Purgatorium's of the CI build that was recorded */
export const OWN_IMAGE = 'sha256:02e482e085a44877d22b7a36d19fd561d97e13307434d63b832bb539dd3576ca'
const RUNTIME_IMAGES = runtimeImages('runtimes')
/** The profile as the docker CLI sends it: the file, without its spaces */
export const PROFILE = sysAdminProfile('seccomp/sys-admin-helpers.json')!
export const SANDBOX_LABELS: Labels = { 'com.docker.compose.project': SANDBOX, 'com.docker.compose.project.working_dir': `/opt/sandboxes/admin/${SANDBOX}`, 'com.docker.compose.service': 'sandbox' }

/** A server with one sandbox, one foreign project and Purgatorium's own stack */
export function fakeHost(over: Partial<Host> = {}): Host {
  return {
    ownProject: async () => 'p9m',
    sandboxPrefix: 'p9m-',
    sandboxesDir: '/opt/sandboxes',
    hostSandboxesDir: async () => '/srv/p9m/opt/sandboxes',
    sandboxPath: p => (p.includes('/link') ? 'symlink' : 'ok'),
    ownHosts: ['console.example.com', 'sbx.example.com', 'registry.example.com', 'hub.example.com'],
    mountRoots: ['/mnt/disk'],
    ownFolders: async () => [{ path: '/srv/p9m/opt/sandboxes', what: 'the sandboxes' }, { path: '/srv/p9m', what: 'its own' }],
    backupFolder: '/srv/backups',
    backupSshDir: async () => '/srv/p9m/backup/ssh',
    runtimeBinaries: async () => ['/usr/bin/sysbox-runc', '/usr/local/bin/containerd-shim-kata-v2'],
    subnetPool: '10.213.0.0/16',
    ownImageId: async () => OWN_IMAGE,
    executorImageId: async () => null,
    runtimeImages: RUNTIME_IMAGES,
    runtimeServices: runtimeServices('runtimes'),
    sysAdminProfile: PROFILE,
    projectImages: async () => [],
    isSandboxProject: async p => p === SANDBOX,
    volume: async name => {
      if (name.startsWith(`${SANDBOX}_`)) return { labels: { 'com.docker.compose.project': SANDBOX } }
      if (name === 'nextcloud_data') return { labels: { 'com.docker.compose.project': 'nextcloud' } }
      if (name === 'p9m_registry_data') return { labels: { 'com.docker.compose.project': 'p9m' } }
      return null
    },
    volumeUsers: async () => [],
    overlayOn: async () => false,
    ownVolumeProblem: async () => null,
    network: async name => {
      if (name === `${SANDBOX}_default`) return { id: 'n1', name, labels: { 'com.docker.compose.project': SANDBOX } }
      if (name === 'nextcloud_default') return { id: 'n2', name, labels: { 'com.docker.compose.project': 'nextcloud' } }
      if (name === 'traefik-net') return { id: 'n3', name, labels: { 'com.docker.compose.project': 'p9m' } }
      if (name === 'egress-net' || name === 'n4') return { id: 'n4', name: 'egress-net', labels: { 'com.docker.compose.project': 'p9m' } }
      if (name === 'p9m-Y_default') return { id: 'n5', name, labels: { 'com.docker.compose.project': 'p9m-Y' } }
      return null
    },
    ...over,
  }
}
