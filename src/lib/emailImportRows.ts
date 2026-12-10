// Turning one emailed-file row into a leads / sales record. Shared by the
// importer (api/inbound-email/dms.ts) and the "Test file" check on the
// Integrations page, so a test shows exactly what an emailed file would save.
//
// WHY relative imports with .js: dms.ts runs under Node's native ESM loader on
// Vercel (see the note in dms.ts), which resolves these at runtime against the
// compiled .js output. No '@/' aliases or browser APIs here.
import {
  normalizeEmail,
  normalizePhone,
  normalizeRevenue,
  parseLeadDate,
  parseVehicle,
  splitName,
  buildDedupHash,
  isRetailSaleType,
} from './normalize.js';
import {
  aliasesOf,
  buildRowRouter,
  dataRowNumbers,
  pickProfile,
  rowLocationValue,
  rowsFromGrid,
  type EmailImportProfile,
  type Grid,
  type ImportTarget,
  type RouteTarget,
} from './emailImport.js';

const L = (key: string) => aliasesOf('leads', key);
const S = (key: string) => aliasesOf('sales', key);

/** How a lead came in; set by the importer, shown as Origin on the Leads page. */
export interface LeadOrigin {
  import_source: 'email' | 'csv' | 'api' | 'cdk' | 'manual';
  /** e.g. the import profile name, or the file name. */
  import_label: string | null;
}

/** CRM reports abbreviate New / Used as N / U. */
export function vehicleCondition(v: string | null): string | null {
  if (v == null) return null;
  const t = v.trim().toUpperCase();
  return t === 'N' ? 'New' : t === 'U' ? 'Used' : v;
}

export function pick(row: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return null;
}

export function rowSaleType(row: Record<string, unknown>): string | null {
  return pick(row, ...S('sale_type'));
}

// WHY row is pre-normalized: rowsFromGrid (src/lib/emailImport.ts) already
// keyed each row by normalized field name and applied the import profile's
// column map, so the handler can read 'location' for multi-org routing
// before we know which organizationId to map into.
export async function mapSaleRow(row: Record<string, unknown>, organizationId: string) {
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
export async function mapLeadRow(
  row: Record<string, unknown>,
  organizationId: string,
  origin: LeadOrigin | null = null,
) {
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
    type_of_leads: pick(row, ...L('type_of_leads')),
    type_of_vehicle: vehicleCondition(pick(row, ...L('type_of_vehicle'))),
    lead_date: leadDate,
    lead_status: 'new',
    dedup_hash: dedupHash,
    ...(origin ?? {}),
  };
}

// ---------------------------------------------------------------------------
// "Test file": everything an emailed file would do, without saving anything.
// Mirrors the import steps in api/inbound-email/dms.ts; the database checks
// (duplicates, Source Rules vendor) are done by the caller with these results.
// ---------------------------------------------------------------------------

export interface PreviewRow<T extends RouteTarget> {
  /** Row number as Excel shows it. */
  fileRow: number;
  /** Dealership the row goes to; null when rejected or skipped. */
  target: T | null;
  /** Why the row would not be imported, if it wouldn't. */
  problem: string | null;
  /** The record that would be saved (null when rejected/skipped). */
  record: Record<string, unknown> | null;
  /** Same record appears earlier in this file, so only the first is saved. */
  duplicateInFile: boolean;
}

export interface ImportPreview<T extends RouteTarget> {
  target: ImportTarget;
  profileName: string | null;
  headerRowNumber: number | null;
  headers: string[];
  recognized: string[];
  /** The whole file would fail (e.g. no recognized columns). */
  fatal: string | null;
  rows: PreviewRow<T>[];
}

export async function previewImport<T extends RouteTarget>(params: {
  filename: string;
  grid: Grid;
  /** Profiles to choose from (pickProfile), or one profile to use as-is. */
  profiles?: EmailImportProfile[];
  profile?: EmailImportProfile | null;
  /** Dealerships with an active credential on the sending domain. */
  targets: T[];
  domain: string | null;
}): Promise<ImportPreview<T>> {
  const profile = params.profile !== undefined ? params.profile : pickProfile(params.profiles ?? [], params.filename);
  const target: ImportTarget = profile ? profile.target_table : /lead/i.test(params.filename) ? 'leads' : 'sales';
  const parsed = rowsFromGrid(params.grid, target, profile);
  const base = {
    target,
    profileName: profile?.name ?? null,
    headerRowNumber: parsed.headerRowNumber,
    headers: parsed.headers,
    recognized: parsed.recognized,
  };
  if (parsed.recognized.length === 0 && parsed.rows.length > 0) {
    return { ...base, fatal: `No recognized columns in header row ${parsed.headerRowNumber}`, rows: [] };
  }
  const router = buildRowRouter(params.targets, profile, params.domain);
  if (router.error) return { ...base, fatal: router.error, rows: [] };
  if (parsed.rows.length === 0) return { ...base, fatal: 'The file has no rows below the header row', rows: [] };

  const origin: LeadOrigin = { import_source: 'email', import_label: profile?.name ?? params.filename };
  const seen = new Set<string>();
  const rows: PreviewRow<T>[] = [];
  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i];
    const fileRow = parsed.rowNumbers[i];
    if (target === 'sales' && !isRetailSaleType(rowSaleType(row))) {
      rows.push({ fileRow, target: null, problem: 'Skipped: not a retail (RET) sale', record: null, duplicateInFile: false });
      continue;
    }
    const t = router.route(row);
    if (!t) {
      const loc = rowLocationValue(row);
      rows.push({
        fileRow, target: null, record: null, duplicateInFile: false,
        problem: `Not imported: location ${loc ? `"${loc}"` : '(missing)'} did not match any ${router.hint}`,
      });
      continue;
    }
    const record = target === 'leads'
      ? await mapLeadRow(row, t.organization_id, origin)
      : await mapSaleRow(row, t.organization_id);
    const key = `${t.organization_id}|${record.dedup_hash}`;
    const duplicateInFile = seen.has(key);
    seen.add(key);
    rows.push({ fileRow, target: t, problem: null, record, duplicateInFile });
  }
  return { ...base, fatal: null, rows };
}

// ---------------------------------------------------------------------------
// Possible duplicates: an emailed lead with the same phone or email as a lead
// the dealership already has (from ANY origin — e.g. a vendor's CSV upload),
// within DUPLICATE_WINDOW_DAYS. It is still imported, but flagged for a
// person to review on the Leads > Possible Duplicates page (migration
// 20261212000000). The exact same record emailed again is not "possible":
// the dedup_hash check skips it outright.
// ---------------------------------------------------------------------------

export const DUPLICATE_WINDOW_DAYS = 30;

export interface ExistingLeadKey {
  id: string;
  created_at: string | null;
  lead_date: string | null;
  normalized_phone: string | null;
  normalized_email: string | null;
  dedup_hash: string | null;
}

export interface DuplicateMatch {
  /** The existing lead it matched. */
  leadId: string;
  /** 'phone', 'email' or 'phone, email'. */
  match: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function leadTime(leadDate: unknown, fallback: unknown): number | null {
  for (const v of [leadDate, fallback]) {
    if (v == null || v === '') continue;
    const t = new Date(String(v)).getTime();
    if (!isNaN(t)) return t;
  }
  return null;
}

/**
 * For each new record (by index), the existing lead it possibly duplicates:
 * the one closest in date (a repeat customer may have several).
 */
export function matchPossibleDuplicates(
  records: Record<string, unknown>[],
  existing: ExistingLeadKey[],
  windowDays = DUPLICATE_WINDOW_DAYS,
): Map<number, DuplicateMatch> {
  const sorted = [...existing].sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
  const out = new Map<number, DuplicateMatch>();
  records.forEach((r, i) => {
    const phone = (r.normalized_phone as string | null) ?? null;
    const email = (r.normalized_email as string | null) ?? null;
    if (!phone && !email) return;
    const t = leadTime(r.lead_date, Date.now());
    let bestGap = Infinity;
    for (const e of sorted) {
      if (e.dedup_hash && e.dedup_hash === r.dedup_hash) continue; // exact repeat: skipped, not flagged
      const how = [
        phone && e.normalized_phone === phone ? 'phone' : null,
        email && e.normalized_email === email ? 'email' : null,
      ].filter(Boolean);
      if (how.length === 0) continue;
      const et = leadTime(e.lead_date, e.created_at);
      const gap = t != null && et != null ? Math.abs(t - et) : windowDays * DAY_MS;
      if (gap > windowDays * DAY_MS || gap >= bestGap) continue;
      bestGap = gap;
      out.set(i, { leadId: e.id, match: how.join(', ') });
    }
  });
  return out;
}

const LOOKUP_CHUNK = 100;

/**
 * Look up the dealership's existing leads sharing a phone or email with
 * `records`, and match them. `client` is a Supabase client (service role in
 * dms.ts, the signed-in admin for "Test a file").
 */
export async function findPossibleDuplicates(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any,
  organizationId: string,
  records: Record<string, unknown>[],
): Promise<{ matches: Map<number, DuplicateMatch>; error: string | null }> {
  const found = new Map<string, ExistingLeadKey>();
  for (const col of ['normalized_phone', 'normalized_email'] as const) {
    const values = [...new Set(records.map(r => r[col]).filter((v): v is string => typeof v === 'string' && v !== ''))];
    for (let i = 0; i < values.length; i += LOOKUP_CHUNK) {
      const { data, error } = await client
        .from('leads')
        .select('id, created_at, lead_date, normalized_phone, normalized_email, dedup_hash')
        .eq('organization_id', organizationId)
        .in(col, values.slice(i, i + LOOKUP_CHUNK));
      if (error) return { matches: new Map(), error: String(error.message ?? error) };
      for (const row of (data ?? []) as ExistingLeadKey[]) found.set(row.id, row);
    }
  }
  return { matches: matchPossibleDuplicates(records, [...found.values()]), error: null };
}
