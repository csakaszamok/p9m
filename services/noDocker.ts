/** What a route that needs a sandbox's inner Docker answers for a sandbox whose runtime runs none */
export const NO_DOCKER = 'this sandbox runs no Docker'

/** 409 with { error: NO_DOCKER } */
export function noDockerResponse(): Response {
  return Response.json({ error: NO_DOCKER }, { status: 409 })
}
