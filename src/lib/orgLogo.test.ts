import { describe, expect, it } from 'vitest';
import { validateLogoFile, ORG_LOGO_MAX_BYTES } from './orgLogo';

describe('validateLogoFile', () => {
  it('accepts png, jpg and webp up to 1 MB', () => {
    expect(validateLogoFile({ type: 'image/png', size: 2000 })).toBeNull();
    expect(validateLogoFile({ type: 'image/jpeg', size: ORG_LOGO_MAX_BYTES })).toBeNull();
    expect(validateLogoFile({ type: 'image/webp', size: 1 })).toBeNull();
  });

  it('rejects other file types, including svg', () => {
    expect(validateLogoFile({ type: 'image/svg+xml', size: 2000 })).toMatch(/PNG, JPG or WebP/);
    expect(validateLogoFile({ type: 'application/pdf', size: 2000 })).toMatch(/PNG, JPG or WebP/);
    expect(validateLogoFile({ type: '', size: 2000 })).toMatch(/PNG, JPG or WebP/);
  });

  it('rejects files over 1 MB and empty files', () => {
    expect(validateLogoFile({ type: 'image/png', size: ORG_LOGO_MAX_BYTES + 1 })).toMatch(/1 MB/);
    expect(validateLogoFile({ type: 'image/png', size: 0 })).toMatch(/empty/);
  });
});
