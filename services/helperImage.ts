/**
 * The small image Purgatorium runs its short-lived helper containers from (a tar of a volume, a binary's --version, a
 * look at a mount): Alpine, copied to ghcr.io (.github/mirror-images.txt), so the host never pulls from Docker Hub.
 */
export const HELPER_IMAGE = 'ghcr.io/csakaszamok/alpine:3.22'
