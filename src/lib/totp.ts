/** Authenticator apps show 6-digit codes. */
export const TOTP_CODE_LENGTH = 6;

/** Keep only digits, at most 6, as people paste codes with spaces. */
export const cleanTotpCode = (value: string) => value.replace(/\D/g, '').slice(0, TOTP_CODE_LENGTH);
