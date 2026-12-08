// How a lead came in (leads.import_source, migration 20261211000000), as
// shown on the Leads and Possible Duplicates pages.
export const LEAD_ORIGINS: Record<string, { label: string; className: string }> = {
  email:  { label: 'Email (CRM)', className: 'border-blue-300 text-blue-700 dark:text-blue-300' },
  csv:    { label: 'CSV upload',  className: 'border-emerald-300 text-emerald-700 dark:text-emerald-300' },
  api:    { label: 'Webhook / API', className: 'border-violet-300 text-violet-700 dark:text-violet-300' },
  cdk:    { label: 'CDK sync',    className: 'border-amber-300 text-amber-700 dark:text-amber-300' },
  manual: { label: 'Manual',      className: '' },
};

/** "Email (CRM) · Unsold Details", "CSV upload", "Unknown origin". */
export function originText(source: string | null | undefined, label: string | null | undefined): string {
  const o = source ? LEAD_ORIGINS[source] : null;
  const base = o ? o.label : 'Unknown origin';
  return label && source === 'email' ? `${base} · ${label}` : base;
}
