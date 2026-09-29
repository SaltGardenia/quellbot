/**
 * Terms & Privacy consent (feature 007, issue #15).
 *
 * The version is a CODE constant, not an env var: an operator bumps it in a
 * release alongside the actual legal text, so the value cannot drift from the
 * pages it refers to and cannot be changed from outside the trust boundary.
 *
 * Bumping it re-prompts everyone exactly once. Keep bumps rare and tied to a
 * real change in the terms or privacy page of the site (the quellbot-web repo).
 */
export const CURRENT_TERMS_VERSION = '2026-08-23';

export const TERMS_URL = 'https://quellbot.dev/terms';
export const PRIVACY_URL = 'https://quellbot.dev/privacy';
export const REFUNDS_URL = 'https://quellbot.dev/refunds';
export const SUPPORT_EMAIL = 'support@quellbot.dev';

/**
 * Whether an account must be shown the consent page.
 *
 * Compared by EQUALITY, never `<`. These are date-like strings today but a
 * lexicographic compare silently misorders anything else ("10" < "9"), and the
 * failure mode of a wrong compare is letting someone through un-consented. An
 * unrecognized version means "prompt", which is the safe direction.
 */
export function needsConsent(accepted: string | undefined, current = CURRENT_TERMS_VERSION): boolean {
  return accepted !== current;
}
