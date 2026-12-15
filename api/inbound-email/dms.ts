// ============================================================================
// POSTMARK SETUP:
// 1. In the Postmark dashboard -> your inbound stream -> Settings.
// 2. Add an "Inbound Secret" (any random string) and save the SAME value as
//    POSTMARK_INBOUND_SECRET in Vercel -> Project Settings -> Environment
//    Variables (this is separate from Supabase's edge-function secrets store).
// 3. Webhook URL: https://roi.autoadvisoragent.com/api/inbound-email/dms
// 4. Custom Inbound Domain: dms.autoadvisoragent.com
// 5. To test: send an email with a CSV or Excel attachment to
//    test@dms.autoadvisoragent.com from an address whose domain is mapped in
//    api_credentials.sender_domain (see migration
//    20260826000000_inbound_email_import.sql — this is NOT a hardcoded map,
//    it's a column on the existing api_credentials table, e.g.:
//      UPDATE api_credentials SET sender_domain = 'bayshorefordinc.com'
//      WHERE id = '<the credential row for Bayshore Ford>';
//
// Also required in Vercel's env vars (this function runs on Vercel, not
// Supabase, so it does NOT automatically inherit the Supabase edge functions'
// secrets — these must be added separately even though some names match):
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, BREVO_API_KEY,
//   POSTMARK_INBOUND_SECRET, DMS_IMPORT_NOTIFY_EMAIL
// ============================================================================
//
// WHY this file exists: dealership IT (e.g. Bayshore) already has a DMS export
// job that can email a CSV. Rather than asking them to learn an API or find an
// FTP server we don't have, we give them an email address. Postmark receives
// that email and POSTs its parsed contents here. This route turns that POST
// into the same `sales` upsert + attribution flow already used by the
// receive-sales webhook (supabase/functions/receive-sales/index.ts) — no
// Node-callable "existing import pipeline" existed to reuse (see Phase 0
// audit: all three CSV upload pages are browser-only, tied to FileReader/File
// DOM APIs), so this ports receive-sales's row-mapping/dedup/attribution
// logic into a CSV/Excel-aware Node function instead of duplicating it a
// third time with different behavior.
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';
import Papa from 'papaparse';
import * as XLSX from 'xlsx';
// WHY the .js extension on .ts sources: this function runs under Node's
// native ESM loader on Vercel (package.json has "type": "module") rather than
// being bundled into a single file, so relative imports are resolved by Node
// at runtime against the compiled output — which is .js — not by TypeScript
// at build time. Omitting the extension caused ERR_MODULE_NOT_FOUND in
// production even though local dev/typecheck didn't catch it.
import {
  buildRowRouter,
  pickProfile,
  profileDealership,
  rowLocationValue,
  rowsFromGrid,
  type EmailImportProfile,
  type Grid,
} from '../../src/lib/emailImport.js';
import { isRetailSaleType } from '../../src/lib/normalize.js';
import { findPossibleDuplicates, mapLeadRow, mapSaleRow, rowSaleType, type LeadOrigin } from '../../src/lib/emailImportRows.js';

// Re-exported for tests that exercised these from here before they moved.
export { mapLeadRow };

// ----------------------------------------------------------------------------
// Postmark inbound payload (subset of fields we actually use)
// ----------------------------------------------------------------------------
interface PostmarkAttachment {
  Name: string;
  Content: string; // base64
  ContentType: string;
  ContentLength: number;
}

interface PostmarkInboundPayload {
  From: string;
  Subject?: string;
  Date?: string;
  Attachments?: PostmarkAttachment[];
}

// ----------------------------------------------------------------------------
// WHY: sender -> org mapping lives in the DB (api_credentials.sender_domain)
// instead of a hardcoded map, so whitelisting a new dealership's export
// address is a SQL update, not a code deploy. See the migration for the
// unique index backing this lookup.
// ----------------------------------------------------------------------------
function extractDomain(fromHeader: string): string | null {
  const match = fromHeader.match(/[^<\s@]+@([^\s>]+)/);
  return match ? match[1].toLowerCase() : null;
}

interface EmailCredential {
  id: string;
  organization_id: string;
  sale_count: number;
  lead_count: number;
  location_label: string | null;
  sender_domains?: string[] | null;
}

// Lead columns added by later migrations (20261211000000 origin,
// 20261212000000 possible duplicates).
const OPTIONAL_LEAD_COLUMNS = ['import_source', 'import_label', 'possible_duplicate_of', 'duplicate_match', 'duplicate_status'];

// WHY one shared insert helper: both tables now dedupe the same way (upsert
// on (organization_id, dedup_hash) against a unique index) — see
// idx_sales_dedup and idx_leads_dedup.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function insertMappedRows(
  admin: any,
  targetTable: 'sales' | 'leads',
  mappedRows: Record<string, unknown>[],
): Promise<{ rowsImported: number; duplicatesSkipped: number; error: string | null }> {
  const upsert = (rows: Record<string, unknown>[]) => admin
    .from(targetTable)
    .upsert(rows, { onConflict: 'organization_id,dedup_hash', ignoreDuplicates: true })
    .select('id');
  let rows = mappedRows;
  let { data, error } = await upsert(rows);
  // WHY the retries: if this deploys before a migration adds one of the
  // optional lead columns, saving the leads matters more than that detail.
  // Drop each column the error names and try again.
  for (let attempt = 0; attempt < OPTIONAL_LEAD_COLUMNS.length && error; attempt++) {
    const missing = OPTIONAL_LEAD_COLUMNS.filter(c => String(error.message ?? '').includes(c));
    if (missing.length === 0) break;
    rows = rows.map(r => {
      const copy = { ...r };
      for (const c of missing) delete copy[c];
      return copy;
    });
    ({ data, error } = await upsert(rows));
  }
  if (error) return { rowsImported: 0, duplicatesSkipped: 0, error: error.message };
  const rowsImported = data?.length ?? 0;
  if (targetTable === 'sales') await backfillMissingPrices(admin, mappedRows);
  return { rowsImported, duplicatesSkipped: mappedRows.length - rowsImported, error: null };
}

// WHY: a duplicate sale is skipped as-is, so re-sending a file can't fix a
// sale that was first imported without a price (the sale_net_price column
// wasn't recognized before). For already-existing sales whose price is still
// empty, fill sale_price / total_gross / gross_revenue from the file. Sales
// that already have a price are never touched.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function backfillMissingPrices(admin: any, mappedRows: Record<string, unknown>[]) {
  const priced = mappedRows.filter(r => r.sale_price != null && r.dedup_hash);
  if (priced.length === 0) return;
  const orgId = priced[0].organization_id as string;
  const byHash = new Map(priced.map(r => [r.dedup_hash as string, r]));
  const hashes = [...byHash.keys()];
  // Chunked so the IN (...) list of 64-char hashes stays well under URL limits.
  for (let i = 0; i < hashes.length; i += 100) {
    const { data: missing, error } = await admin
      .from('sales')
      .select('id, dedup_hash')
      .eq('organization_id', orgId)
      .in('dedup_hash', hashes.slice(i, i + 100))
      .is('sale_price', null);
    if (error) {
      console.warn('[inbound-email/dms] price backfill lookup failed', error.message);
      return;
    }
    for (const s of (missing ?? []) as { id: string; dedup_hash: string }[]) {
      const r = byHash.get(s.dedup_hash);
      if (!r) continue;
      await admin
        .from('sales')
        .update({ sale_price: r.sale_price, total_gross: r.total_gross, gross_revenue: r.gross_revenue })
        .eq('id', s.id)
        .eq('organization_id', orgId);
    }
  }
}

// ----------------------------------------------------------------------------
// Parse the decoded attachment buffer into a grid of cells (rows of values),
// keeping blank rows so grid row N is file/spreadsheet row N+1 — an import
// profile's header_row ("the header is on row 5") counts the same way a
// person reading the file in Excel would. Finding the header row and keying
// the data rows happens in rowsFromGrid (src/lib/emailImport.ts).
//
// CSV goes through papaparse (same library the browser upload pages use).
// Excel (.xlsx and legacy .xls) goes through xlsx (SheetJS).
// ----------------------------------------------------------------------------
export function parseAttachmentGrid(filename: string, buffer: Buffer): Grid {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv')) {
    const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
    return Papa.parse<unknown[]>(text, { header: false, skipEmptyLines: false }).data;
  }
  // WHY cellDates: true — without it, date-formatted cells come through as
  // raw Excel serial numbers (e.g. 46258) instead of JS Date objects. pick()
  // stringifies whatever it's given, so a serial number becomes the literal
  // string "46258", which new Date("46258") misparses as the year 46258
  // instead of a real calendar date (confirmed in production: Postgres
  // rejected the resulting far-future timestamp outright). A Date object
  // stringifies to a real date string that Date() can correctly re-parse.
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  // WHY range: 0 — start at spreadsheet row 1 even if the sheet's used range
  // starts lower, so row numbers line up with what Excel shows.
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, blankrows: true, range: 0 });
}

// WHY a missing table is tolerated: the import must keep working if this
// code deploys (Vercel) before migration 20261204000000 is applied
// (Supabase) — it just falls back to the no-profile rules.
//
// WHY profiles from every domain of the matched dealerships, not just the
// sending one: a dealership can list several sender domains (the IT vendor
// that forwards its exports, and its own mailbox). The same report should
// read the same way whichever of them sends it, without a duplicate
// profile per domain. Profiles on the sending domain come first, so they
// win a tie in pickProfile.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadImportProfiles(admin: any, sendingDomain: string | null, domains: string[]): Promise<EmailImportProfile[]> {
  const all = [...new Set([sendingDomain, ...domains].filter((d): d is string => !!d))];
  if (all.length === 0) return [];
  const { data, error } = await admin
    .from('email_import_profiles')
    // '*' rather than a column list so a profile column added by a migration
    // that isn't applied yet (e.g. organization_id) is just absent, instead
    // of failing the query and dropping every profile.
    .select('*')
    .in('sender_domain', all)
    .eq('is_active', true);
  if (error) {
    console.warn('[inbound-email/dms] could not load import profiles; using defaults', error.message);
    return [];
  }
  const profiles = (data ?? []) as EmailImportProfile[];
  return [
    ...profiles.filter(p => p.sender_domain === sendingDomain),
    ...profiles.filter(p => p.sender_domain !== sendingDomain),
  ];
}

// Dealerships (active credentials) that accept files from this domain.
// WHY the fallback: until migration 20261210000000 adds sender_domains, only
// the single sender_domain column exists — keep accepting mail meanwhile.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function findCredentials(admin: any, domain: string) {
  const base = 'id, organization_id, sale_count, lead_count, location_label';
  const res = await admin
    .from('api_credentials')
    .select(`${base}, sender_domains`)
    .contains('sender_domains', [domain])
    .eq('is_active', true);
  if (!res.error || !String(res.error.message ?? '').includes('sender_domains')) return res;
  return admin
    .from('api_credentials')
    .select(base)
    .eq('sender_domain', domain)
    .eq('is_active', true);
}

// Columns added by migration 20261208000000_dms_import_logs_target.sql.
// possible_duplicates: migration 20261212000000.
const LOG_DETAIL_COLUMNS = ['target_table', 'profile_name', 'header_row', 'possible_duplicates'] as const;

// WHY the retry: if this code deploys before that migration is applied, an
// insert naming the new columns fails — and losing the import's audit row
// is worse than losing its detail columns. Retry once without them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function insertImportLog(admin: any, row: Record<string, unknown>) {
  let current = row;
  let { error } = await admin.from('dms_import_logs').insert(current);
  for (let attempt = 0; attempt < LOG_DETAIL_COLUMNS.length && error; attempt++) {
    const missing = LOG_DETAIL_COLUMNS.filter(c => c in current && error.message?.includes(c));
    if (missing.length === 0) break;
    current = { ...current };
    for (const c of missing) delete current[c];
    ({ error } = await admin.from('dms_import_logs').insert(current));
  }
  if (error) console.error('[inbound-email/dms] failed to write import log', error.message);
}

// ----------------------------------------------------------------------------
// Brevo email helper — same API/pattern as
// supabase/functions/invite-user/index.ts's sendBrevoEmail, ported to Node
// fetch (no Deno-specific APIs used there, so this is a straight port).
// ----------------------------------------------------------------------------
async function sendBrevoEmail(params: {
  apiKey: string;
  to: string[];
  subject: string;
  html: string;
}): Promise<{ sent: boolean; error: string | null }> {
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': params.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: { name: 'Vendor ROI', email: 'noreply@logos-tek.com' },
        to: params.to.map(email => ({ email })),
        subject: params.subject,
        htmlContent: params.html,
      }),
    });
    const responseText = await res.text();
    if (!res.ok) return { sent: false, error: `Brevo HTTP ${res.status}: ${responseText}` };
    return { sent: true, error: null };
  } catch (e) {
    return { sent: false, error: `fetch error: ${(e as Error).name}: ${(e as Error).message}` };
  }
}

function formatSubjectTimestamp(d: Date): string {
  const datePart = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  let hours = d.getHours();
  const minutes = d.getMinutes().toString().padStart(2, '0');
  const ampm = hours >= 12 ? 'pm' : 'am';
  hours = hours % 12 || 12;
  return `${datePart} ${hours}:${minutes}${ampm}`;
}

function plainTextEmailHtml(lines: string[]): string {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#111;white-space:pre-line">${lines.join('\n')}</div>`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // ---- Step 1: verify the request is actually from Postmark -------------
  // WHY: this endpoint is public. Without validation, anyone who discovers
  // the URL can POST fake payloads and trigger imports. A shared secret
  // stops casual abuse (Postmark inbound webhooks aren't signed by default).
  //
  // WHY a query param instead of (or in addition to) a header: Postmark's
  // inbound-stream webhook config is just a bare URL field — there's no UI
  // there to attach a custom HTTP header (that only exists for
  // outbound/broadcast webhooks). Confirmed in production: Postmark was
  // never sending the x-postmark-inbound-secret header at all. A query
  // param on the webhook URL (e.g. .../dms?secret=xxx) works since Postmark
  // just POSTs to whatever URL you configure, verbatim.
  const expectedSecret = process.env.POSTMARK_INBOUND_SECRET;
  if (!expectedSecret) {
    console.error('[inbound-email/dms] POSTMARK_INBOUND_SECRET is not configured');
    res.status(500).json({ error: 'Server misconfigured' });
    return;
  }
  const providedSecret = req.query.secret ?? req.headers['x-postmark-inbound-secret'];
  if (!providedSecret || providedSecret !== expectedSecret) {
    console.warn('[inbound-email/dms] rejected request: missing/invalid inbound secret', {
      hasQueryParam: req.query.secret != null,
      hasHeader: req.headers['x-postmark-inbound-secret'] != null,
    });
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const payload = req.body as PostmarkInboundPayload;
  const fromHeader = payload?.From ?? '';

  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const brevoApiKey = process.env.BREVO_API_KEY;
  const notifyEmail = process.env.DMS_IMPORT_NOTIFY_EMAIL;
  const dashboardUrl = process.env.DASHBOARD_URL ?? 'https://roi.autoadvisoragent.com';

  if (!supabaseUrl || !serviceRoleKey) {
    console.error('[inbound-email/dms] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured');
    res.status(500).json({ error: 'Server misconfigured' });
    return;
  }
  const admin = createClient(supabaseUrl, serviceRoleKey);

  // ---- Step 2: identify the dealership(s) via sender domain --------------
  // A domain can now resolve to more than one credential/org — a
  // multi-location dealer group (e.g. Bayshore Ford + Bayshore Trucks)
  // sharing one export mailbox, disambiguated per-row by 'location' (see
  // migration 20260828000000_multi_location_email_routing.sql). A
  // single-location domain still has exactly one row and behaves as before.
  const domain = extractDomain(fromHeader);
  const { data: credsData, error: credErr } = domain
    ? await findCredentials(admin, domain)
    : { data: null, error: null };

  if (credErr) {
    console.error('[inbound-email/dms] api_credentials lookup failed', credErr.message);
    res.status(500).json({ error: credErr.message });
    return;
  }

  if (!credsData || credsData.length === 0) {
    // WHY return 200 for unknown senders: Postmark retries on non-2xx
    // responses. An unknown sender isn't Postmark's fault — returning 200
    // stops the retry loop while we investigate.
    console.warn('[inbound-email/dms] unknown sender', { from: fromHeader, domain });
    const receivedAt = payload?.Date ? new Date(payload.Date) : new Date();
    const attachment = (payload?.Attachments ?? []).find(a =>
      /\.(csv|xlsx|xls)$/i.test(a.Name ?? ''),
    );
    const { error: logError } = await admin.from('dms_import_logs').insert({
      organization_id: null,
      filename: attachment?.Name ?? null,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: 1,
      raw_errors: [`Sender domain ${domain ? `"${domain}"` : '(unknown)'} is not configured for inbound email`],
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'failed',
    });
    if (logError) {
      console.error('[inbound-email/dms] failed to log unknown sender', logError.message);
    }
    res.status(200).json({ success: false, reason: 'unknown_sender' });
    return;
  }

  const creds = credsData as EmailCredential[];
  const multiLocation = creds.length > 1;
  // WHY: a log row is visible to everyone at its dealership. When we can't
  // tell which dealership something belongs to, it must not be filed under
  // an arbitrary one (it used to go to the first credential — another
  // dealer could then see this file's name, sender and other stores' names).
  // organization_id NULL = only admins see it (admin DMS Import Logs).
  const domainLevelOrgId = multiLocation ? null : creds[0].organization_id;
  const receivedAt = payload.Date ? new Date(payload.Date) : new Date();
  const subjectTimestamp = formatSubjectTimestamp(receivedAt);

  let summaryLabel: string;
  if (multiLocation) {
    summaryLabel = `${domain} (${creds.length} locations)`;
  } else {
    const { data: org } = await admin
      .from('organizations')
      .select('name')
      .eq('id', creds[0].organization_id)
      .maybeSingle();
    summaryLabel = org?.name ?? 'Unknown dealership';
  }

  // ---- Step 3: extract the attachment ------------------------------------
  const attachment = (payload.Attachments ?? []).find(a =>
    /\.(csv|xlsx|xls)$/i.test(a.Name ?? ''),
  );

  if (!attachment) {
    console.warn('[inbound-email/dms] no CSV/Excel attachment found', { from: fromHeader });

    if (brevoApiKey && notifyEmail) {
      await sendBrevoEmail({
        apiKey: brevoApiKey,
        to: [notifyEmail],
        subject: `⚠️ DMS Email Received (No Attachment) — ${summaryLabel} — ${subjectTimestamp}`,
        html: plainTextEmailHtml([
          `Email received from: ${fromHeader}`,
          `Subject: ${payload.Subject ?? '(none)'}`,
          '',
          'No CSV or Excel attachment was found on this email — the DMS export job may have failed silently.',
        ]),
      });
    }

    // A domain-level failure (no file at all): see domainLevelOrgId.
    await admin.from('dms_import_logs').insert({
      organization_id: domainLevelOrgId,
      filename: null,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: 1,
      raw_errors: ['No CSV/Excel attachment found on inbound email'],
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'failed',
    });

    res.status(200).json({ success: false, reason: 'no_attachment' });
    return;
  }

  // ---- Step 4: run the import pipeline -----------------------------------
  // Which table a file targets: an admin-configured import profile for this
  // sender domain whose file-name pattern matches the attachment (see the
  // Integrations page) decides it, along with the header row and column
  // mapping. With no matching profile, the original rule applies: "lead"
  // (case-insensitive) anywhere in the attachment name means leads,
  // otherwise sales; the header row is found automatically.
  //
  // Single-location domain: every row maps to that one org (unchanged
  // behavior). Multi-location domain: each row must carry a 'location'
  // value matching one credential's location_label; rows with no match
  // are rejected rather than silently routed to the wrong dealership.
  const credDomains = creds.flatMap(c => c.sender_domains ?? []);
  const profiles = await loadImportProfiles(admin, domain, credDomains);
  const profile = pickProfile(profiles, attachment.Name ?? '');
  // The dealership a whole-file problem belongs to. On a shared domain the
  // matched profile can still say, when it sends every row to one dealership.
  const fileOwnerOrgId = domainLevelOrgId ?? (profile ? profileDealership(profile, creds) : null);
  // No profile matched the file name, but every profile here is one
  // dealership's: the file was almost certainly meant for it (e.g. renamed).
  const ownersOfProfiles = new Set(profiles.map(p => profileDealership(p, creds)));
  const misnamedFor = !profile && profiles.length > 0 && ownersOfProfiles.size === 1 ? [...ownersOfProfiles][0] : null;
  const targetTable: 'sales' | 'leads' = profile
    ? profile.target_table
    : /lead/i.test(attachment.Name ?? '') ? 'leads' : 'sales';
  const isLeadsFile = targetTable === 'leads';
  let headerRowNumber: number | null = null;
  // Shown as the lead's Origin on the Leads page ("Email · Unsold Details").
  const origin: LeadOrigin = { import_source: 'email', import_label: profile?.name ?? attachment.Name ?? null };

  interface OrgResult {
    rowsImported: number; duplicatesSkipped: number; nonRetailSkipped: number; errors: string[];
    // Leads only: tagged with a vendor by Source Rules after this import / still untagged.
    vendorTagged: number | null; vendorUntagged: number | null;
    // Leads only: imported, but flagged as possibly the same as an existing lead.
    possibleDuplicates: number;
    // Leads only: clear duplicates merged into the lead they matched.
    merged: number;
  }
  const resultsByCredId = new Map<string, OrgResult>();
  for (const c of creds) resultsByCredId.set(c.id, {
    rowsImported: 0, duplicatesSkipped: 0, nonRetailSkipped: 0, errors: [], vendorTagged: null, vendorUntagged: null, possibleDuplicates: 0, merged: 0,
  });
  const unmatchedLocationErrors: string[] = [];
  // Whole-file problems (unreadable file, no rows, bad profile): not any one
  // dealership's, so logged with domainLevelOrgId.
  const fileErrors: string[] = [];
  // The same problems in words safe to show a dealership: no cell values,
  // which could belong to another store when the header row is wrong.
  const safeFileErrors: string[] = [];
  // Rows whose store column was blank: can't be another store's, so the
  // profile's own dealership is told how many.
  let blankLocationRows = 0;
  // Non-retail sales rows that don't name a known dealership.
  let unassignedNonRetail = 0;

  try {
    const buffer = Buffer.from(attachment.Content, 'base64');
    const parsed = rowsFromGrid(parseAttachmentGrid(attachment.Name, buffer), targetTable, profile);
    headerRowNumber = parsed.headerRowNumber;
    // WHY bail out: with no recognizable column, every row would import as
    // a blank lead/sale — almost always the wrong header row or a new file
    // layout. Failing loudly (alert email + log) beats filling the table
    // with empty records.
    if (parsed.recognized.length === 0 && parsed.rows.length > 0) {
      safeFileErrors.push(
        `Not imported: none of the column names in row ${parsed.headerRowNumber} were recognized. ` +
        'The header row may be missing, misspelled or moved. Fix it and email the file again.',
      );
      throw new Error(
        `No recognized columns in header row ${parsed.headerRowNumber} ` +
        `(found: ${parsed.headers.slice(0, 12).join(', ')}). ` +
        `Check the email import profile's header row and column mapping on the Integrations page.`,
      );
    }
    const allRows = parsed.rows;
    // File row number (as Excel shows it) of each row, for error messages.
    const fileRow = new Map(allRows.map((r, i) => [r, parsed.rowNumbers[i]]));

    // ---- Which dealership each row belongs to ----------------------------
    // Only ever one of `creds` (dealerships with an active credential on
    // this sender domain), whatever the profile stores — a profile can't
    // route a domain's file into a dealership not set up for that domain.
    const router = buildRowRouter(creds, profile, domain);
    if (router.error) throw new Error(router.error);
    const routeRow = router.route;
    const routeHint = router.hint;

    // Sales files: retail (RET) deals only. Wholesale (WHLSE) and any other
    // non-RET sale type are dropped before routing, and counted against the
    // location they belong to (unassigned if it can't be told).
    const normalizedRows = isLeadsFile ? allRows : allRows.filter(row => {
      if (isRetailSaleType(rowSaleType(row))) return true;
      const owner = routeRow(row);
      if (owner) resultsByCredId.get(owner.id)!.nonRetailSkipped += 1;
      else unassignedNonRetail += 1;
      return false;
    });

    if (allRows.length === 0) {
      fileErrors.push('Attachment parsed but contained 0 rows');
      safeFileErrors.push(
        `Not imported: no rows found below the header row (row ${parsed.headerRowNumber}). ` +
        'The header row may be missing or in a different row. Fix it and email the file again.',
      );
    } else if (normalizedRows.length === 0) {
      // Every row was non-retail -- nothing to insert, not an error.
    } else {
      // Group rows by dealership, then insert/upsert per org so one bad row
      // for one dealership can't block another's rows. A single-dealership
      // domain (or a profile with a fixed dealership) is one group.
      const rowsByCredId = new Map<string, Record<string, unknown>[]>();
      for (const c of creds) rowsByCredId.set(c.id, []);
      normalizedRows.forEach(row => {
        const match = routeRow(row);
        if (!match) {
          const location = rowLocationValue(row);
          const label = location ? `"${location}"` : '(missing)';
          if (!location) blankLocationRows += 1;
          unmatchedLocationErrors.push(
            `Row ${fileRow.get(row)}: location ${label} did not match any ${routeHint}`,
          );
          return;
        }
        rowsByCredId.get(match.id)!.push(row);
      });

      for (const c of creds) {
        const rows = rowsByCredId.get(c.id)!;
        if (rows.length === 0) continue;
        const mappedRows = await Promise.all(rows.map(r => (isLeadsFile
          ? mapLeadRow(r, c.organization_id, origin)
          : mapSaleRow(r, c.organization_id))));
        const result = resultsByCredId.get(c.id)!;
        if (isLeadsFile) {
          // Same customer already a lead here (any origin, e.g. a vendor's
          // CSV upload)? Import anyway, but flag it for review. A failed
          // lookup must not block the import.
          const dup = await findPossibleDuplicates(admin, c.organization_id, mappedRows);
          if (dup.error) console.warn('[inbound-email/dms] possible-duplicate lookup failed', dup.error);
          for (const [i, m] of dup.matches) {
            Object.assign(mappedRows[i], { possible_duplicate_of: m.leadId, duplicate_match: m.match, duplicate_status: 'pending' });
          }
          result.possibleDuplicates = dup.matches.size;
        }
        const { rowsImported, duplicatesSkipped, error } = await insertMappedRows(admin, targetTable, mappedRows);
        if (error) {
          result.errors.push(error);
          result.possibleDuplicates = 0;
        } else {
          result.rowsImported = rowsImported;
          result.duplicatesSkipped = duplicatesSkipped;
        }
      }
    }
  } catch (e) {
    fileErrors.push((e as Error).message);
    if (safeFileErrors.length < fileErrors.length) safeFileErrors.push((e as Error).message);
  }

  // Attribute + update usage stats only for orgs that actually got rows.
  // Leads don't get attributed (only sales do); a fresh lead can still
  // retroactively match an existing unmatched sale next time
  // attribute_sales_for_org runs for that org, so nothing extra is needed
  // here for that case.
  for (const c of creds) {
    const result = resultsByCredId.get(c.id)!;
    if (result.rowsImported > 0) {
      if (isLeadsFile) {
        // WHY: emailed leads only carry the file's Source text; the vendor
        // comes from the dealership's Source Rules (Source Rules page), which
        // until now only ran when someone clicked "Apply" there. Run them
        // now so new leads are tagged with their vendor right away, then
        // re-run sale attribution, since newly tagged leads can match sales
        // that were imported earlier. Both are idempotent and only touch
        // untagged leads / missing credits. A failure here must not fail
        // the import — the leads are already saved, and the rules can still
        // be applied by hand.
        const { data: mapped, error: mapErr } = await admin.rpc('apply_source_mapping_for_org', { _org_id: c.organization_id });
        if (mapErr) {
          console.warn('[inbound-email/dms] source rules failed', mapErr.message);
        } else {
          const m = (mapped as { updated_count: number; total_unmapped: number }[] | null)?.[0];
          result.vendorTagged = m?.updated_count ?? 0;
          result.vendorUntagged = Math.max(0, (m?.total_unmapped ?? 0) - (m?.updated_count ?? 0));
        }
        // Clear duplicates merge into the lead they matched, if this
        // dealership turned that on (Possible Duplicates page; off until
        // then). After Source Rules because the vendors must agree, and
        // before attribution so credits land on the lead that stays.
        // Fails harmlessly until migration 20261214000000 is applied.
        const { data: merged, error: mergeErr } = await admin.rpc('merge_clear_duplicate_leads', {
          _org_id: c.organization_id, _only_if_enabled: true,
        });
        if (mergeErr) console.warn('[inbound-email/dms] automatic merge failed', mergeErr.message);
        result.merged = typeof merged === 'number' ? merged : 0;
        if ((result.vendorTagged ?? 0) > 0 || result.merged > 0) {
          await admin.rpc('attribute_sale_credits_for_org', { _org_id: c.organization_id });
        }
        await admin
          .from('api_credentials')
          .update({ last_used_at: new Date().toISOString(), lead_count: c.lead_count + result.rowsImported })
          .eq('id', c.id);
      } else {
        // Multi-vendor matcher (VIN -> Stock# -> Email -> Phone), replacing
        // the old attribute_sales_for_org, which used different rules
        // (email/phone only) and wrote the legacy single-vendor columns.
        // Idempotent: inserts only credits that don't already exist, so
        // firing it on every import is safe.
        await admin.rpc('attribute_sale_credits_for_org', { _org_id: c.organization_id });
        await admin
          .from('api_credentials')
          .update({ last_used_at: new Date().toISOString(), sale_count: c.sale_count + result.rowsImported })
          .eq('id', c.id);
      }
    }
  }

  // ---- Step 6: log the import — one row per org that had activity, plus
  // a shared row (against the first credential) for any rows that couldn't
  // be matched to a location -------------------------------------------------
  const logDetails = { target_table: targetTable, profile_name: profile?.name ?? null, header_row: headerRowNumber };
  for (const c of creds) {
    const result = resultsByCredId.get(c.id)!;
    if (result.rowsImported === 0 && result.duplicatesSkipped === 0 && result.nonRetailSkipped === 0 && result.errors.length === 0) continue;
    const status: 'success' | 'partial' | 'failed' =
      result.errors.length > 0 && result.rowsImported === 0 ? 'failed' : result.errors.length > 0 ? 'partial' : 'success';
    await insertImportLog(admin, {
      ...logDetails,
      possible_duplicates: result.possibleDuplicates,
      organization_id: c.organization_id,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: result.rowsImported,
      duplicates_skipped: result.duplicatesSkipped,
      error_count: result.errors.length,
      raw_errors: result.errors,
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status,
    });
  }
  // Whole-file problems: the dealership the file is for when that is known
  // (one dealership on the domain, or a profile for just one), otherwise
  // admins only. Admins see every log row either way.
  if (fileErrors.length > 0) {
    await insertImportLog(admin, {
      ...logDetails,
      organization_id: fileOwnerOrgId,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: fileErrors.length,
      raw_errors: fileOwnerOrgId && !domainLevelOrgId ? safeFileErrors : fileErrors,
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'failed',
    });
  }
  // Rows that matched no dealership: ALWAYS admins only. They name stores
  // and locations that may belong to other dealerships, even on a domain
  // that has just one (e.g. another store's rows sent from a dealer's own
  // domain).
  if (unmatchedLocationErrors.length > 0 || unassignedNonRetail > 0) {
    await insertImportLog(admin, {
      ...logDetails,
      organization_id: null,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: unmatchedLocationErrors.length,
      raw_errors: [
        ...unmatchedLocationErrors,
        ...(unassignedNonRetail > 0 ? [`${unassignedNonRetail} non-retail rows matched no dealership (skipped)`] : []),
      ],
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: unmatchedLocationErrors.length > 0 ? 'failed' : 'success',
    });
  }

  // Rows with a blank store column, from a profile for one dealership: that
  // dealership hears how many (no values from the rows themselves).
  const blankOwner = profile && !domainLevelOrgId ? profileDealership(profile, creds) : null;
  if (blankLocationRows > 0 && blankOwner) {
    await insertImportLog(admin, {
      ...logDetails,
      organization_id: blankOwner,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: 1,
      raw_errors: [
        `${blankLocationRows} row${blankLocationRows === 1 ? '' : 's'} not imported: the store column ` +
        '(mapped as Location in the import profile) was blank or its header was not found.',
      ],
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'failed',
    });
  }
  // A file whose name matched no profile, when every profile here is one
  // dealership's: tell that dealership, unless the default rules still
  // imported something for it.
  const misnamedCred = misnamedFor ? creds.find(c => c.organization_id === misnamedFor) : null;
  if (misnamedFor && misnamedCred && resultsByCredId.get(misnamedCred.id)!.rowsImported === 0) {
    const theirs = profiles.filter(p => profileDealership(p, creds) === misnamedFor);
    const targets = new Set(theirs.map(p => p.target_table));
    await insertImportLog(admin, {
      ...logDetails,
      target_table: targets.size === 1 ? [...targets][0] : null,
      profile_name: null,
      organization_id: misnamedFor,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: 1,
      raw_errors: [
        `Not imported: the file name did not match any import profile. File names must contain ` +
        `${theirs.map(p => `"${p.filename_pattern}"`).join(' or ')}. Rename the file and email it again, ` +
        "or change the profile's file-name pattern on the Integrations page.",
      ],
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'failed',
    });
  }

  const totalRowsImported = [...resultsByCredId.values()].reduce((s, r) => s + r.rowsImported, 0);
  const totalDuplicatesSkipped = [...resultsByCredId.values()].reduce((s, r) => s + r.duplicatesSkipped, 0);
  const totalNonRetailSkipped = [...resultsByCredId.values()].reduce((s, r) => s + r.nonRetailSkipped, 0) + unassignedNonRetail;
  const totalMerged = [...resultsByCredId.values()].reduce((s, r) => s + r.merged, 0);
  const totalPossibleDuplicates = [...resultsByCredId.values()].reduce((s, r) => s + r.possibleDuplicates, 0);
  const vendorResults = [...resultsByCredId.values()].filter(r => r.vendorTagged != null);
  const vendorTotals = {
    ran: vendorResults.length > 0,
    tagged: vendorResults.reduce((s, r) => s + (r.vendorTagged ?? 0), 0),
    untagged: vendorResults.reduce((s, r) => s + (r.vendorUntagged ?? 0), 0),
  };
  const totalErrors = [...fileErrors, ...[...resultsByCredId.values()].flatMap(r => r.errors), ...unmatchedLocationErrors];
  const overallStatus: 'success' | 'partial' | 'failed' =
    totalErrors.length > 0 && totalRowsImported === 0 ? 'failed' : totalErrors.length > 0 ? 'partial' : 'success';

  // ---- Step 5: send confirmation/failure email -----------------------------
  if (brevoApiKey && notifyEmail) {
    const ok = overallStatus !== 'failed';
    const subject = ok
      ? `✅ DMS Import Complete — ${summaryLabel} — ${subjectTimestamp}`
      : `❌ DMS Import Failed — ${summaryLabel} — ${subjectTimestamp}`;
    const perLocationLines = multiLocation
      ? creds.map(c => {
          const r = resultsByCredId.get(c.id)!;
          return `  - ${c.location_label ?? c.organization_id}: ${r.rowsImported} imported, ${r.duplicatesSkipped} duplicates, ${r.nonRetailSkipped} non-retail skipped, ${r.errors.length} errors`;
        })
      : [];
    const html = plainTextEmailHtml([
      `Import received from: ${fromHeader}`,
      `File: ${attachment.Name}`,
      `Imported as: ${isLeadsFile ? 'leads' : 'sales'}${profile ? ` (profile "${profile.name}")` : ' (no import profile matched — default rules)'}` +
        (headerRowNumber ? `, header on row ${headerRowNumber}` : ''),
      ...(multiLocation ? ['By location:', ...perLocationLines] : []),
      `Rows imported: ${totalRowsImported}`,
      `Duplicates skipped: ${totalDuplicatesSkipped}`,
      ...(isLeadsFile && vendorTotals.ran
        ? [
            `Tagged with a vendor by Source Rules: ${vendorTotals.tagged}` +
              (vendorTotals.untagged > 0
                ? ` (${vendorTotals.untagged} leads still have no vendor — add a Source Rule for their source on the Source Rules page)`
                : ''),
          ]
        : []),
      ...(isLeadsFile && totalMerged > 0 ? [`Merged automatically into leads you already had: ${totalMerged}`] : []),
      ...(isLeadsFile && totalPossibleDuplicates > 0
        ? [`Possible duplicates (imported, same phone/email as an existing lead — review them): ${totalPossibleDuplicates} — ${dashboardUrl}/leads/duplicates`]
        : []),
      ...(isLeadsFile ? [] : [`Non-retail skipped (sale type not RET, e.g. WHLSE): ${totalNonRetailSkipped}`]),
      `Errors: ${totalErrors.length}${totalErrors.length ? '\n  - ' + totalErrors.join('\n  - ') : ''}`,
      '',
      `View dashboard: ${dashboardUrl}`,
    ]);
    await sendBrevoEmail({ apiKey: brevoApiKey, to: [notifyEmail], subject, html });
  }

  // WHY always 200 here: we've already sent the alert/confirmation email and
  // written the audit log — Postmark retrying a failed import won't fix a
  // bad file, it'll just resend the same broken attachment.
  res.status(200).json({
    success: overallStatus !== 'failed',
    status: overallStatus,
    filename: attachment.Name,
    target: targetTable,
    profile: profile?.name ?? null,
    headerRow: headerRowNumber,
    rowsImported: totalRowsImported,
    duplicatesSkipped: totalDuplicatesSkipped,
    nonRetailSkipped: totalNonRetailSkipped,
    ...(isLeadsFile
      ? { vendorTagged: vendorTotals.tagged, vendorUntagged: vendorTotals.untagged, possibleDuplicates: totalPossibleDuplicates, merged: totalMerged }
      : {}),
    errors: totalErrors,
    ...(multiLocation
      ? {
          byLocation: creds.map(c => ({
            organizationId: c.organization_id,
            location: c.location_label,
            ...resultsByCredId.get(c.id)!,
          })),
        }
      : {}),
  });
}
