import { describe, expect, it } from 'vitest';
import { isSessionVerified, type MfaState } from './sessionVerified';

const state = (p: Partial<MfaState>): MfaState => ({
  uid: 'u1', currentLevel: 'aal1', nextLevel: 'aal1', hasVerifiedFactor: false, methods: ['otp'], ...p,
});

describe('isSessionVerified (mirrors the database rule)', () => {
  it('accepts the emailed code for users without an authenticator', () => {
    expect(isSessionVerified(state({}), false)).toBe(true);
  });

  it('refuses a password-only session', () => {
    expect(isSessionVerified(state({ methods: ['password'] }), false)).toBe(false);
  });

  it('requires the authenticator code for users who set one up', () => {
    expect(isSessionVerified(state({ hasVerifiedFactor: true }), false)).toBe(false);
    expect(isSessionVerified(state({ hasVerifiedFactor: true, currentLevel: 'aal2', methods: ['password', 'totp'] }), false)).toBe(true);
  });

  it('requires the authenticator code for admins, even after the emailed code', () => {
    expect(isSessionVerified(state({}), true)).toBe(false);
    expect(isSessionVerified(state({ currentLevel: 'aal2', methods: ['password', 'totp'] }), true)).toBe(true);
  });

  it('is false until the status is known', () => {
    expect(isSessionVerified(null, false)).toBe(false);
  });
});
