/** Where p9m-gateway listens, and Traefik finds it (services/consoleTls.ts) */
export const GATEWAY_PORT = 4443
/** Its name for Traefik alone (docker-compose.yml). With dots: no sandbox can have it on another network of Traefik's */
export const GATEWAY_NAME = 'gateway.p9m.internal'
