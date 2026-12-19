export interface BackoffOptions {
  readonly baseMs?: number;
  readonly capMs?: number;
}

/**
 * Delay before the next attempt: doubles each time, up to a cap. `attempts` is how many attempts have already been made (at least 1).
 * Deterministic on purpose. A real deployment with many workers would add random jitter so retries do not arrive in waves.
 */
export function backoffMs(attempts: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? 1_000;
  const cap = options.capMs ?? 60_000;
  if (!Number.isInteger(attempts) || attempts < 1) throw new Error('attempts must be a positive integer');
  const exponent = Math.min(attempts - 1, 30); // keeps 2 ** exponent a safe integer
  return Math.min(base * 2 ** exponent, cap);
}
