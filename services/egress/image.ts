/**
 * The gateway's image (images/egress), pushed by release.yml when its VERSION is new. No imports: the Docker filter
 * reads it, and it uses only Node's standard library.
 */
export const EGRESS_IMAGE = 'ghcr.io/csakaszamok/p9m-egress:1.0.0'
