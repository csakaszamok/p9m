/**
 * The gateway's image (images/egress), pushed by release.yml when its VERSION is new. No imports: the Docker filter
 * reads it, and it uses only Node's standard library.
 */
export const EGRESS_IMAGE = 'ghcr.io/csakaszamok/p9m-egress:0.2.0'

/**
 * The one command Purgatorium runs in a gateway, word for word: what its rules dropped (images/egress/entry.sh, the set
 * dropped), read by services/egress/dropped.ts. The Docker filter lets nothing else run in a gateway.
 */
export const DROPPED_READ = ['nft', '-j', 'list', 'set', 'inet', 'egress', 'dropped']
