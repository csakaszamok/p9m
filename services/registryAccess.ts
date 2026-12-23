/** Images that passed the secret scan may be pulled by anyone: only when the admin turned it on. */
export const publicPullOn = (env: NodeJS.ProcessEnv = process.env): boolean => env.REGISTRY_PUBLIC_PULL === 'true'
