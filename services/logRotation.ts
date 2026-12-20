/** How a sandbox's logs are rotated: its containers' on the host (COMPOSE_LOGGING) and its own dockerd's (DOCKER_LOGS). */
export const LOG_ROTATION = { 'max-size': '10m', 'max-file': '3' }

/** A compose service's logging, rotated. */
export const COMPOSE_LOGGING = { driver: 'json-file', options: LOG_ROTATION }
