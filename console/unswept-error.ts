// In a file of its own: invitations.ts and local-cases.ts need it at run time, and runner.ts imports both of them.
/** The child has ended, but nobody could tell what it left running, so its target stays blocked. */
export class UnsweptError extends Error {
  constructor(cause: unknown) {
    super(`the processes of this run may still be alive: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
