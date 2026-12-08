import { describe, it, expect } from 'vitest';
import { parseSenderDomain, parseSenderDomains } from '@/lib/senderDomain';

describe('parseSenderDomain', () => {
  it('normalizes case, whitespace and a leading @', () => {
    expect(parseSenderDomain('  @BayshoreTrucks.com ')).toEqual({ domain: 'bayshoretrucks.com' });
  });

  it('accepts a pasted full email address', () => {
    expect(parseSenderDomain('reports@logos-tek.com')).toEqual({ domain: 'logos-tek.com' });
  });

  it('treats empty input as "no domain"', () => {
    expect(parseSenderDomain('   ')).toEqual({ domain: null });
  });

  it('rejects public mailbox providers', () => {
    const r = parseSenderDomain('abby.deguzman74@gmail.com');
    expect(r.domain).toBeNull();
    expect(r.error).toMatch(/public email provider/);
  });

  it('rejects malformed domains', () => {
    expect(parseSenderDomain('bayshore').error).toBeDefined();
    expect(parseSenderDomain('bay shore.com').error).toBeDefined();
  });
});

describe('parseSenderDomains', () => {
  it('splits on ; (and , or spaces), normalizes and drops repeats', () => {
    expect(parseSenderDomains(' @Logos-Tek.com ; BayshoreFord.com;bayshoreford.com, it@dealer.com ')).toEqual({
      domains: ['logos-tek.com', 'bayshoreford.com', 'dealer.com'],
    });
  });

  it('empty input means no domains', () => {
    expect(parseSenderDomains(' ; ')).toEqual({ domains: [] });
  });

  it('rejects the whole list if one entry is bad', () => {
    expect(parseSenderDomains('logos-tek.com; gmail.com').error).toMatch(/public email provider/);
  });
});
