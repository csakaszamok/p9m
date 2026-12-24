// The admin's password sign-in: an emergency door, not the everyday way in.

/** ADMIN_LOGIN=on: the local admin (ADMIN_USER / ADMIN_PASSWORD) may sign in on the sign-in page. Off by default. */
export function adminLoginEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ['on', 'true', '1', 'yes'].includes((env.ADMIN_LOGIN ?? '').trim().toLowerCase())
    && !!env.ADMIN_USER && !!env.ADMIN_PASSWORD
}
