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
import {
  normalizeEmail,
  normalizePhone,
  normalizeRevenue,
  parseLeadDate,
  parseVehicle,
  splitName,
  buildDedupHash,
  isRetailSaleType,
// WHY the .js extension on a .ts source file: this function runs under
// Node's native ESM loader on Vercel (package.json has "type": "module")
// rather than being bundled into a single file, so relative imports are
// resolved by Node at runtime against the compiled output — which is
// .js — not by TypeScript at build time. Omitting the extension caused
// ERR_MODULE_NOT_FOUND in production even though local dev/typecheck
// didn't catch it.
} from '../../src/lib/normalize.js';
import {
  aliasesOf,
  orgForLocationValue,
  pickProfile,
  routingMode,
  rowsFromGrid,
  type EmailImportProfile,
  type Grid,
} from '../../src/lib/emailImport.js';

const L = (key: string) => aliasesOf('leads', key);
const S = (key: string) => aliasesOf('sales', key);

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

function pick(row: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return null;
}

interface EmailCredential {
  id: string;
  organization_id: string;
  sale_count: number;
  lead_count: number;
  location_label: string | null;
  sender_domains?: string[] | null;
}

function rowSaleType(row: Record<string, unknown>): string | null {
  return pick(row, ...S('sale_type'));
}

function rowLocation(row: Record<string, unknown>): string | null {
  return pick(row, ...S('location'));
}

// WHY case-insensitive exact match, not fuzzy: location_label is set
// deliberately per credential row (see migration
// 20260828000000_multi_location_email_routing.sql) specifically so it can
// be matched exactly against whatever value the dealership's export uses —
// fuzzy matching here would risk silently routing a row to the wrong
// dealership, which is worse than rejecting an unmatched row outright.
function matchCredentialByLocation(creds: EmailCredential[], location: string | null): EmailCredential | null {
  if (!location) return null;
  const target = location.trim().toLowerCase();
  return creds.find(c => (c.location_label ?? '').trim().toLowerCase() === target) ?? null;
}

// WHY row is pre-normalized: rowsFromGrid (src/lib/emailImport.ts) already
// keyed each row by normalized field name and applied the import profile's
// column map, so the handler can read 'location' for multi-org routing
// before we know which organizationId to map into.
async function mapSaleRow(row: Record<string, unknown>, organizationId: string) {
  const firstName = pick(row, ...S('first_name'));
  const lastName = pick(row, ...S('last_name'));
  const fullNamePicked = pick(row, ...S('full_name'));
  const fullName = fullNamePicked ?? ([firstName, lastName].filter(Boolean).join(' ') || null);
  const split = !firstName && !lastName ? splitName(fullName) : { first: firstName, last: lastName };

  const email = pick(row, ...S('email'));
  const phone = pick(row, ...S('phone'));

  const vin = pick(row, ...S('vin'));
  const stockNumber = pick(row, ...S('stock_number'));

  const vehicleText = pick(row, ...S('vehicle'));
  const parsedVehicle = parseVehicle(vehicleText);
  const yearRaw = pick(row, ...S('vehicle_year'));
  const vehicleYear = yearRaw != null ? (Number(yearRaw) || null) : parsedVehicle.year;
  const vehicleMake = pick(row, ...S('vehicle_make')) ?? parsedVehicle.make;
  const vehicleModel = pick(row, ...S('vehicle_model')) ?? parsedVehicle.model;

  const saleDateRaw = pick(row, ...S('sale_date'));
  const saleDate = parseLeadDate(saleDateRaw);

  // Net sale price (e.g. the DMS "sale_net_price" column) is the sale price;
  // it fills both sale_price (Price) and total_gross (Total gross) below.
  const priceRaw = pick(row, ...S('sale_price'));
  const price = normalizeRevenue(priceRaw);
  const frontGross = normalizeRevenue(pick(row, ...S('front_gross')));
  const backGross = normalizeRevenue(pick(row, ...S('back_gross')));

  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = normalizePhone(phone);
  const nameKey = (fullName ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const vehicleKey = [vehicleYear, vehicleMake, vehicleModel].filter(Boolean).join(' ');

  const dedupHash = await buildDedupHash({
    email: normalizedEmail,
    phone: normalizedPhone,
    name: nameKey,
    vehicle: vehicleKey,
    vin,
    stock_number: stockNumber,
    lead_date: saleDate,
  });

  return {
    organization_id: organizationId,
    customer_first_name: split.first,
    customer_last_name: split.last,
    customer_full_name: fullName,
    customer_email: email,
    customer_phone: phone,
    normalized_email: normalizedEmail,
    normalized_phone: normalizedPhone,
    vin,
    stock_number: stockNumber,
    deal_number: pick(row, ...S('deal_number')),
    salesperson: pick(row, ...S('salesperson')),
    sale_date: saleDate ?? new Date().toISOString(),
    vehicle_year: vehicleYear,
    vehicle_make: vehicleMake,
    vehicle_model: vehicleModel,
    gross_revenue: price ?? 0,
    front_gross: frontGross ?? 0,
    back_gross: backGross ?? 0,
    total_gross: price ?? 0,
    sale_price: price,
    new_used: pick(row, ...S('new_used')),
    source_label: pick(row, ...S('source')),
    notes: pick(row, ...S('notes')),
    attribution_status: 'unmatched',
    manual_override: false,
    dedup_hash: dedupHash,
  };
}

// WHY dedup_hash computed here too: mirrors receive-leads/index.ts's mapLead
// — idx_leads_dedup is now a unique index (see migration
// 20260829010000_leads_dedup_unique_index.sql), same upsert-on-conflict
// pattern as sales. This only affects the automated paths (this route,
// receive-leads); the manual CSV-upload page never sets dedup_hash and has
// its own richer client-side fingerprint/review logic (Upload.tsx),
// untouched by this.
export async function mapLeadRow(row: Record<string, unknown>, organizationId: string) {
  const firstName = pick(row, ...L('first_name'));
  const lastName = pick(row, ...L('last_name'));
  const fullName = pick(row, ...L('full_name')) ??
    ([firstName, lastName].filter(Boolean).join(' ') || null);
  const email = pick(row, ...L('email'));
  const phone = pick(row, ...L('phone'));
  const yearRaw = pick(row, ...L('vehicle_year'));
  const leadDateRaw = pick(row, ...L('lead_date'));
  const vin = pick(row, ...L('vin'));
  const stockNumber = pick(row, ...L('stock_number'));
  const vehicleYear = yearRaw != null ? (Number(yearRaw) || null) : null;
  const vehicleMake = pick(row, ...L('vehicle_make'));
  const vehicleModel = pick(row, ...L('vehicle_model'));
  const leadDate = parseLeadDate(leadDateRaw);

  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = normalizePhone(phone);
  const nameKey = (fullName ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const vehicleKey = [vehicleYear, vehicleMake, vehicleModel].filter(Boolean).join(' ');

  const dedupHash = await buildDedupHash({
    email: normalizedEmail,
    phone: normalizedPhone,
    name: nameKey,
    vehicle: vehicleKey,
    vin,
    stock_number: stockNumber,
    lead_date: leadDate,
  });

  return {
    organization_id: organizationId,
    customer_first_name: firstName,
    customer_last_name: lastName,
    customer_full_name: fullName,
    customer_email: email,
    customer_phone: phone,
    normalized_email: normalizedEmail,
    normalized_phone: normalizedPhone,
    vin,
    stock_number: stockNumber,
    vehicle_year: vehicleYear,
    vehicle_make: vehicleMake,
    vehicle_model: vehicleModel,
    vehicle_of_interest: pick(row, ...L('vehicle_of_interest')),
    source_label: pick(row, ...L('source')),
    notes: pick(row, ...L('notes')),
    lead_date: leadDate,
    lead_status: 'new',
    dedup_hash: dedupHash,
  };
}

// WHY one shared insert helper: both tables now dedupe the same way (upsert
// on (organization_id, dedup_hash) against a unique index) — see
// idx_sales_dedup and idx_leads_dedup.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function insertMappedRows(
  admin: any,
  targetTable: 'sales' | 'leads',
  mappedRows: Record<string, unknown>[],
): Promise<{ rowsImported: number; duplicatesSkipped: number; error: string | null }> {
  const { data, error } = await admin
    .from(targetTable)
    .upsert(mappedRows, { onConflict: 'organization_id,dedup_hash', ignoreDuplicates: true })
    .select('id');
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
const LOG_DETAIL_COLUMNS = ['target_table', 'profile_name', 'header_row'] as const;

// WHY the retry: if this code deploys before that migration is applied, an
// insert naming the new columns fails — and losing the import's audit row
// is worse than losing its detail columns. Retry once without them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function insertImportLog(admin: any, row: Record<string, unknown>) {
  const { error } = await admin.from('dms_import_logs').insert(row);
  if (!error) return;
  if (LOG_DETAIL_COLUMNS.some(c => error.message?.includes(c))) {
    const legacy = { ...row };
    for (const c of LOG_DETAIL_COLUMNS) delete legacy[c];
    const { error: retryError } = await admin.from('dms_import_logs').insert(legacy);
    if (!retryError) return;
    console.error('[inbound-email/dms] failed to write import log', retryError.message);
    return;
  }
  console.error('[inbound-email/dms] failed to write import log', error.message);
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

    // WHY logged against creds[0]'s org: this is a domain-level failure
    // (no file at all), not specific to one location, and there's no
    // "ambiguous/unassigned" org to log against instead.
    await admin.from('dms_import_logs').insert({
      organization_id: creds[0].organization_id,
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
  const profile = pickProfile(await loadImportProfiles(admin, domain, credDomains), attachment.Name ?? '');
  const targetTable: 'sales' | 'leads' = profile
    ? profile.target_table
    : /lead/i.test(attachment.Name ?? '') ? 'leads' : 'sales';
  const isLeadsFile = targetTable === 'leads';
  let headerRowNumber: number | null = null;
  const mapRow = isLeadsFile ? mapLeadRow : mapSaleRow;

  interface OrgResult {
    rowsImported: number; duplicatesSkipped: number; nonRetailSkipped: number; errors: string[];
    // Leads only: tagged with a vendor by Source Rules after this import / still untagged.
    vendorTagged: number | null; vendorUntagged: number | null;
  }
  const resultsByCredId = new Map<string, OrgResult>();
  for (const c of creds) resultsByCredId.set(c.id, {
    rowsImported: 0, duplicatesSkipped: 0, nonRetailSkipped: 0, errors: [], vendorTagged: null, vendorUntagged: null,
  });
  const unmatchedLocationErrors: string[] = [];

  try {
    const buffer = Buffer.from(attachment.Content, 'base64');
    const parsed = rowsFromGrid(parseAttachmentGrid(attachment.Name, buffer), targetTable, profile);
    headerRowNumber = parsed.headerRowNumber;
    // WHY bail out: with no recognizable column, every row would import as
    // a blank lead/sale — almost always the wrong header row or a new file
    // layout. Failing loudly (alert email + log) beats filling the table
    // with empty records.
    if (parsed.recognized.length === 0 && parsed.rows.length > 0) {
      throw new Error(
        `No recognized columns in header row ${parsed.headerRowNumber} ` +
        `(found: ${parsed.headers.slice(0, 12).join(', ')}). ` +
        `Check the email import profile's header row and column mapping on the Integrations page.`,
      );
    }
    const allRows = parsed.rows;

    // ---- Which dealership each row belongs to ----------------------------
    // Only ever one of `creds` (dealerships with an active credential on
    // this sender domain), whatever the profile stores — a profile can't
    // route a domain's file into a dealership not set up for that domain.
    const mode = routingMode(profile);
    const credForOrg = (orgId: string | null) => (orgId ? creds.find(c => c.organization_id === orgId) ?? null : null);
    const fixedCred = mode === 'fixed' ? credForOrg(profile!.organization_id ?? null) : null;
    if (mode === 'fixed' && !fixedCred) {
      throw new Error(
        `Import profile "${profile!.name}" sends rows to a dealership that has no active credential for @${domain}. ` +
        'Check the dealership setting of that profile on the Integrations page.',
      );
    }
    const routeRow = (row: Record<string, unknown>): EmailCredential | null => {
      if (fixedCred) return fixedCred;
      if (mode === 'by_value') {
        // WHY no "only one dealership" fallback here: with store names
        // configured, a row must name a listed store (or a location label)
        // that is allowed for this sender domain. Otherwise a dealership's
        // own domain could push another store's rows — e.g. a "Fred Beans"
        // row emailed from bayshoreford.com — into the dealership that owns
        // the domain.
        return credForOrg(orgForLocationValue(rowLocation(row), profile!.location_values))
          ?? matchCredentialByLocation(creds, rowLocation(row));
      }
      if (!multiLocation) return creds[0];
      return matchCredentialByLocation(creds, rowLocation(row));
    };
    const routeHint = mode === 'by_value'
      ? `store names in this profile (${Object.keys(profile!.location_values ?? {}).join(', ')}) or locations (${creds.map(c => c.location_label).filter(Boolean).join(', ')})`
      : `known locations (${creds.map(c => c.location_label).filter(Boolean).join(', ')})`;

    // Sales files: retail (RET) deals only. Wholesale (WHLSE) and any other
    // non-RET sale type are dropped before routing, and counted against the
    // location they belong to (the first credential if it can't be told).
    const normalizedRows = isLeadsFile ? allRows : allRows.filter(row => {
      if (isRetailSaleType(rowSaleType(row))) return true;
      const owner = routeRow(row) ?? creds[0];
      resultsByCredId.get(owner.id)!.nonRetailSkipped += 1;
      return false;
    });

    if (allRows.length === 0) {
      resultsByCredId.get(creds[0].id)!.errors.push('Attachment parsed but contained 0 rows');
    } else if (normalizedRows.length === 0) {
      // Every row was non-retail -- nothing to insert, not an error.
    } else {
      // Group rows by dealership, then insert/upsert per org so one bad row
      // for one dealership can't block another's rows. A single-dealership
      // domain (or a profile with a fixed dealership) is one group.
      const rowsByCredId = new Map<string, Record<string, unknown>[]>();
      for (const c of creds) rowsByCredId.set(c.id, []);
      normalizedRows.forEach((row, idx) => {
        const match = routeRow(row);
        if (!match) {
          const location = rowLocation(row);
          const label = location ? `"${location}"` : '(missing)';
          unmatchedLocationErrors.push(
            `Row ${idx + 1}: location ${label} did not match any ${routeHint}`,
          );
          return;
        }
        rowsByCredId.get(match.id)!.push(row);
      });

      for (const c of creds) {
        const rows = rowsByCredId.get(c.id)!;
        if (rows.length === 0) continue;
        const mappedRows = await Promise.all(rows.map(r => mapRow(r, c.organization_id)));
        const result = resultsByCredId.get(c.id)!;
        const { rowsImported, duplicatesSkipped, error } = await insertMappedRows(admin, targetTable, mappedRows);
        if (error) {
          result.errors.push(error);
        } else {
          result.rowsImported = rowsImported;
          result.duplicatesSkipped = duplicatesSkipped;
        }
      }
    }
  } catch (e) {
    resultsByCredId.get(creds[0].id)!.errors.push((e as Error).message);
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
          if (result.vendorTagged > 0) {
            await admin.rpc('attribute_sale_credits_for_org', { _org_id: c.organization_id });
          }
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
  if (unmatchedLocationErrors.length > 0) {
    await insertImportLog(admin, {
      ...logDetails,
      organization_id: creds[0].organization_id,
      filename: attachment.Name,
      sender_email: fromHeader,
      rows_imported: 0,
      duplicates_skipped: 0,
      error_count: unmatchedLocationErrors.length,
      raw_errors: unmatchedLocationErrors,
      received_at: receivedAt.toISOString(),
      processed_at: new Date().toISOString(),
      status: 'partial',
    });
  }

  const totalRowsImported = [...resultsByCredId.values()].reduce((s, r) => s + r.rowsImported, 0);
  const totalDuplicatesSkipped = [...resultsByCredId.values()].reduce((s, r) => s + r.duplicatesSkipped, 0);
  const totalNonRetailSkipped = [...resultsByCredId.values()].reduce((s, r) => s + r.nonRetailSkipped, 0);
  const vendorResults = [...resultsByCredId.values()].filter(r => r.vendorTagged != null);
  const vendorTotals = {
    ran: vendorResults.length > 0,
    tagged: vendorResults.reduce((s, r) => s + (r.vendorTagged ?? 0), 0),
    untagged: vendorResults.reduce((s, r) => s + (r.vendorUntagged ?? 0), 0),
  };
  const totalErrors = [...resultsByCredId.values()].flatMap(r => r.errors).concat(unmatchedLocationErrors);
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
    ...(isLeadsFile ? { vendorTagged: vendorTotals.tagged, vendorUntagged: vendorTotals.untagged } : {}),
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
