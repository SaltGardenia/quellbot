/**
 * One concurrency semaphore shared by every model CLI (claude and codex) spawned
 * on the control plane. Each generation task is dispatched fire-and-forget and a
 * review can fan out to several children, so without a cap a burst of large
 * reviews would spawn dozens of heavy processes and thrash CPU/memory. Excess
 * load waits here (backpressure) instead. Every runner takes exactly one permit
 * and always releases it, so this can never deadlock.
 *
 * max(1, ...) so a mis-set env (0, empty, or non-numeric -> NaN) can never make
 * the cap 0/NaN, which would wedge every caller waiting for a permit forever.
 */
const CLI_MAX = Math.max(1, Math.floor(Number(process.env['CLI_MAX_CONCURRENCY']) || 3));
let active = 0;
const waiters: Array<() => void> = [];

/** Wait for a permit before spawning a CLI. */
export function acquireSlot(): Promise<void> {
  if (active < CLI_MAX) { active++; return Promise.resolve(); }
  return new Promise<void>((res) => waiters.push(res));
}

/** Release a permit; hand it straight to the next waiter if any (count unchanged). */
export function releaseSlot(): void {
  const next = waiters.shift();
  if (next) next();
  else active--;
}
