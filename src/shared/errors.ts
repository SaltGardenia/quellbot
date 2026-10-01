/**
 * Typed error hierarchy. A single base makes it trivial to distinguish our
 * own, expected failures (which map to comments and ledger rows) from
 * unexpected crashes.
 */

export class QuellbotError extends Error {
  /** Stable machine-readable code, safe to log and surface. */
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Config that failed schema validation. Carries the first-offending path. */
export class ConfigError extends QuellbotError {
  readonly path: string;
  constructor(path: string, message: string) {
    super('config_invalid', message);
    this.path = path;
  }
}

/** A requested run-state transition that the state machine forbids. */
export class InvalidTransitionError extends QuellbotError {
  constructor(from: string, to: string) {
    super('invalid_transition', `Cannot transition run from '${from}' to '${to}'`);
  }
}
