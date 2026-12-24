/** The rule of the 503 that is about who asks, not about what they asked for */
export const NO_LOGIN_YET = 'the login service has not started yet'

/** A refusal of the executor itself: its HTTP status, and the rule it broke (never a value it was given). */
export class ExecutorError extends Error {
  constructor(public status: 400 | 401 | 403 | 404 | 409 | 501 | 503, public rule: string) {
    super(rule)
    this.name = 'ExecutorError'
  }
}
