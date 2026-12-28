/** Where p9m-invite listens, and Traefik finds it (services/consoleTls.ts) */
export const INVITE_PORT = 8080
/** Its name for Traefik alone (docker-compose.yml). With dots: no sandbox can have it on another network of Traefik's */
export const INVITE_NAME = 'invite.p9m.internal'
