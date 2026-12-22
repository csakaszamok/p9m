/** Errors of a backup that cross the executor's socket (services/executor/wire.ts): here, without the rest of run.ts */

/** Something else is done with the sandbox: no failed backup. */
export class BusyError extends Error {}

/** It runs, and the time to stop it has passed. */
export class TooLateError extends Error {}
