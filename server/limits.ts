export interface Limits {
  /** Single-window Gemini.app serializes turns by default (1). */
  maxConcurrentTurns: number;
  /** Maximum time to wait for Gemini.app response per turn. */
  turnTimeoutMs: number;
  /** Interval for background Gemini.app keepalive checks. */
  keepaliveIntervalMs: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxConcurrentTurns: 1,
  turnTimeoutMs: 10 * 60 * 1000,
  keepaliveIntervalMs: 30 * 1000,
};

export function resolveLimits(
  overrides?: Partial<Limits>,
  env: NodeJS.ProcessEnv = process.env,
): Limits {
  const turnTimeoutEnv = Number(env.GEMINI_APP_PASEO_TURN_TIMEOUT_MS);
  const keepaliveEnv = Number(env.GEMINI_APP_PASEO_KEEPALIVE_MS);
  return {
    maxConcurrentTurns: Math.max(1, overrides?.maxConcurrentTurns ?? DEFAULT_LIMITS.maxConcurrentTurns),
    turnTimeoutMs:
      overrides?.turnTimeoutMs ??
      (Number.isFinite(turnTimeoutEnv) && turnTimeoutEnv > 0 ? turnTimeoutEnv : DEFAULT_LIMITS.turnTimeoutMs),
    keepaliveIntervalMs:
      overrides?.keepaliveIntervalMs ??
      (Number.isFinite(keepaliveEnv) && keepaliveEnv > 0 ? keepaliveEnv : DEFAULT_LIMITS.keepaliveIntervalMs),
  };
}

/**
 * FIFO semaphore that ensures only `limit` turns drive the single Gemini.app
 * window at a time, preventing concurrent AX races.
 */
export class TurnQueue {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit = 1) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}
