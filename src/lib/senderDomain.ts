// Inbound-email routing (api/inbound-email/dms.ts) decides which dealership a
// DMS export belongs to purely by the sender's email domain, matched against
// api_credentials.sender_domain. These helpers keep what an admin types in the
// Integrations page in the exact shape that lookup expects.

// Public mailbox providers. Whitelisting one of these would let anyone with a
// free account push data into a dealership, so they are refused here and by
// the DB trigger in 20261104000000_sender_domain_admin_only.sql — keep the two
// lists in sync.
export const FREE_MAIL_DOMAINS = [
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com',
  'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com',
  'mac.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com',
  'zoho.com', 'yandex.com', 'comcast.net', 'verizon.net', 'att.net',
];

/**
 * Turn whatever the admin typed ("@Bayshore.com", "ar@bayshore.com",
 * " bayshore.com ") into a bare lowercase domain, or return an error message.
 * Empty input returns { domain: null } — meaning "email import disabled".
 */
export function parseSenderDomain(input: string): { domain: string | null; error?: string } {
  let v = input.trim().toLowerCase();
  if (!v) return { domain: null };
  // Accept a pasted full address: keep only what's after the last '@'.
  const at = v.lastIndexOf('@');
  if (at >= 0) v = v.slice(at + 1);
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(v)) {
    return { domain: null, error: `"${input.trim()}" is not a valid domain (e.g. bayshoreford.com)` };
  }
  if (FREE_MAIL_DOMAINS.includes(v)) {
    return { domain: null, error: `${v} is a public email provider — anyone could send from it. Use the dealership's own domain.` };
  }
  return { domain: v };
}

/**
 * Several domains typed into one box, separated by ';' (or ',' / spaces),
 * e.g. "logos-tek.com; bayshoreford.com". Each is checked like
 * parseSenderDomain; repeats are dropped. Empty input = [] (email off).
 */
export function parseSenderDomains(input: string): { domains: string[]; error?: string } {
  const domains: string[] = [];
  for (const part of input.split(/[;,\s]+/)) {
    if (!part.trim()) continue;
    const r = parseSenderDomain(part);
    if (r.error) return { domains: [], error: r.error };
    if (r.domain && !domains.includes(r.domain)) domains.push(r.domain);
  }
  return { domains };
}
