/**
 * How long the Vercel project lets a function run, a webhook delivery's and
 * a schedule's alike. The runtime does not tell a function how much of it is
 * left, so a job counts from when the function started, as it sees it.
 */
export const FUNCTION_DURATION_MS = 800_000;

/**
 * When a Vercel Function that started at `start` is stopped, in milliseconds
 * since the epoch.
 */
export const functionDeadline = (start: number = Date.now()): number =>
  start + FUNCTION_DURATION_MS;
