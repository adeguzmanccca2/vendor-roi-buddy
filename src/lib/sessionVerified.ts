// Two-factor status of a sign-in session, and whether the database will serve
// it data. Kept apart from useAuth so it can be tested on its own.

/** Two-factor (authenticator app) status of the signed-in user. */
export interface MfaState {
  /** Which user this was looked up for, so it is never applied to the next one. */
  uid: string;
  /** 'aal2' once the authenticator code was entered in this session. */
  currentLevel: string | null;
  /** 'aal2' when the user has an authenticator set up and must enter its code. */
  nextLevel: string | null;
  hasVerifiedFactor: boolean;
  /** How this session was signed in, e.g. 'otp' (emailed code), 'password', 'totp'. */
  methods: string[];
}

/**
 * Whether the database will give this session data (mirrors
 * session_is_verified() in migration 20261219000000): the authenticator code
 * was entered, or, for users without an authenticator who aren't admins, the
 * session came from the emailed code. A password-only session gets nothing.
 */
export function isSessionVerified(mfa: MfaState | null, isAdmin: boolean): boolean {
  if (!mfa) return false;
  if (mfa.currentLevel === 'aal2') return true;
  if (mfa.hasVerifiedFactor || isAdmin) return false;
  return mfa.methods.includes('otp');
}
