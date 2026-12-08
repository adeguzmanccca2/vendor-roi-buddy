// Shared rules for emailed DMS/CRM exports (api/inbound-email/dms.ts) and the
// "Email import profiles" settings on the Integrations page.
//
// WHY no imports here: dms.ts runs under Node's native ESM loader on Vercel
// and imports this file as '../../src/lib/emailImport.js'. Keeping it free of
// '@/' aliases and browser APIs lets both sides share one copy of the rules.

export type ImportTarget = 'leads' | 'sales';

export type ColumnMap = Record<string, string | string[]>;

/** The mapped header(s) for one field, blanks dropped; [] = not mapped. */
export function mappedColumns(columnMap: ColumnMap | null | undefined, key: string): string[] {
  const v = columnMap?.[key];
  const list = Array.isArray(v) ? v : v == null ? [] : [v];
  return list.map(h => String(h).trim()).filter(Boolean);
}

function allMappedColumns(columnMap: ColumnMap): string[] {
  return Object.keys(columnMap).flatMap(k => mappedColumns(columnMap, k));
}

/** A per-sender-domain rule for how to read one kind of emailed file. */
export interface EmailImportProfile {
  id: string;
  sender_domain: string;
  name: string;
  /** "Daily Leads" = file name contains that text; with * or ? it is a full-name wildcard ("*Leads*.xlsx"). */
  filename_pattern: string;
  target_table: ImportTarget;
  /** 1-based row number of the header row in the file; null = detect automatically. */
  header_row: number | null;
  /**
   * Database field key -> header text in the file. A list means "first
   * non-blank of these" (e.g. phone: ["Cell Phone", "Home Phone"]).
   */
  column_map: ColumnMap;
  is_active: boolean;
  /**
   * Which dealership rows go to (migration 20261209000000; absent before it).
   * organization_id: every row goes to this dealership.
   * location_values: value in the Location-mapped column -> organization id.
   * Neither: the Location column must equal a dealership's location label.
   */
  organization_id?: string | null;
  location_values?: Record<string, string> | null;
}

export type RoutingMode = 'location' | 'fixed' | 'by_value';

export function routingMode(p: Pick<EmailImportProfile, 'organization_id' | 'location_values'> | null): RoutingMode {
  if (p?.organization_id) return 'fixed';
  if (p?.location_values && Object.keys(p.location_values).length > 0) return 'by_value';
  return 'location';
}

/** Comparison form for store names / location values: case and extra spaces don't matter. */
export function normalizeRouteValue(v: unknown): string {
  return v == null ? '' : String(v).trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Organization id for a row's Location value under a profile's location_values, or null. */
export function orgForLocationValue(value: unknown, locationValues: Record<string, string> | null | undefined): string | null {
  const v = normalizeRouteValue(value);
  if (!v || !locationValues) return null;
  for (const [k, org] of Object.entries(locationValues)) {
    if (normalizeRouteValue(k) === v) return org;
  }
  return null;
}

export interface ImportField {
  /** Canonical key; also the first alias. */
  key: string;
  label: string;
  /** Normalized header names recognized without any mapping. */
  aliases: string[];
}

// WHY these exact alias lists: they are what dms.ts's mapLeadRow/mapSaleRow
// recognized before profiles existed. Order matters — the first non-empty
// alias wins — so changing them changes how existing exports import.
const LOCATION: ImportField = {
  key: 'location', label: 'Location (multi-store domains)',
  aliases: ['location', 'store', 'rooftop', 'dealership_location', 'dealership'],
};

export const LEAD_FIELDS: ImportField[] = [
  { key: 'first_name', label: 'First name', aliases: ['first_name', 'customer_first_name'] },
  { key: 'last_name', label: 'Last name', aliases: ['last_name', 'customer_last_name'] },
  { key: 'full_name', label: 'Full name', aliases: ['full_name', 'name', 'customer_full_name', 'customer_name'] },
  { key: 'email', label: 'Email', aliases: ['email', 'customer_email', 'email_address'] },
  { key: 'phone', label: 'Phone', aliases: ['phone', 'customer_phone', 'cell_phone', 'mobile'] },
  { key: 'lead_date', label: 'Lead date', aliases: ['lead_date', 'date'] },
  { key: 'source', label: 'Lead source (sets the vendor via Source Rules)', aliases: ['source', 'source_label', 'lead_source'] },
  { key: 'vehicle_of_interest', label: 'Vehicle (one column, e.g. "2024 Ford F-150")', aliases: ['vehicle_of_interest', 'vehicle'] },
  { key: 'vehicle_year', label: 'Vehicle year', aliases: ['vehicle_year', 'year'] },
  { key: 'vehicle_make', label: 'Vehicle make', aliases: ['vehicle_make', 'make'] },
  { key: 'vehicle_model', label: 'Vehicle model', aliases: ['vehicle_model', 'model'] },
  { key: 'vin', label: 'VIN', aliases: ['vin'] },
  { key: 'stock_number', label: 'Stock #', aliases: ['stock_number', 'stock', 'stock_no'] },
  { key: 'notes', label: 'Notes', aliases: ['notes', 'comments', 'description'] },
  LOCATION,
];

export const SALE_FIELDS: ImportField[] = [
  { key: 'first_name', label: 'First name', aliases: ['first_name', 'customer_first_name'] },
  { key: 'last_name', label: 'Last name', aliases: ['last_name', 'customer_last_name'] },
  { key: 'full_name', label: 'Full name', aliases: ['full_name', 'name', 'customer_full_name', 'customer_name'] },
  { key: 'email', label: 'Email', aliases: ['email', 'customer_email', 'email_address'] },
  { key: 'phone', label: 'Phone', aliases: ['phone', 'customer_phone', 'cell_phone', 'mobile'] },
  { key: 'sale_date', label: 'Sale date', aliases: ['sale_date', 'date_sold', 'close_date', 'closed_date', 'date'] },
  {
    key: 'sale_price', label: 'Sale price (net)',
    aliases: ['sale_net_price', 'net_sale_price', 'net_price', 'sale_price', 'price', 'amount', 'gross_revenue', 'total_gross'],
  },
  { key: 'front_gross', label: 'Front gross', aliases: ['front_gross'] },
  { key: 'back_gross', label: 'Back gross', aliases: ['back_gross'] },
  { key: 'sale_type', label: 'Sale type (RET / WHLSE)', aliases: ['sale_type', 'saletype', 'sales_type', 'deal_type'] },
  { key: 'new_used', label: 'New / used', aliases: ['new_used', 'condition'] },
  { key: 'deal_number', label: 'Deal #', aliases: ['deal_number', 'dms_deal_id'] },
  { key: 'salesperson', label: 'Salesperson', aliases: ['salesperson', 'sales_rep'] },
  { key: 'vehicle', label: 'Vehicle (one column, e.g. "2024 Ford F-150")', aliases: ['vehicle', 'vehicle_of_interest'] },
  { key: 'vehicle_year', label: 'Vehicle year', aliases: ['vehicle_year', 'year'] },
  { key: 'vehicle_make', label: 'Vehicle make', aliases: ['vehicle_make', 'make'] },
  { key: 'vehicle_model', label: 'Vehicle model', aliases: ['vehicle_model', 'model'] },
  { key: 'vin', label: 'VIN', aliases: ['vin'] },
  { key: 'stock_number', label: 'Stock #', aliases: ['stock_number', 'stock', 'stock_no'] },
  { key: 'source', label: 'Lead source', aliases: ['source', 'source_label', 'lead_source'] },
  { key: 'notes', label: 'Notes', aliases: ['notes', 'comments'] },
  LOCATION,
];

export function fieldsFor(target: ImportTarget): ImportField[] {
  return target === 'leads' ? LEAD_FIELDS : SALE_FIELDS;
}

/** The aliases for one field key, for pick(row, ...aliasesOf(...)). */
export function aliasesOf(target: ImportTarget, key: string): string[] {
  const f = fieldsFor(target).find(x => x.key === key);
  if (!f) throw new Error(`Unknown ${target} field "${key}"`);
  return f.aliases;
}

/** "Sale Date" / "sale-date" / " SALE_DATE " -> "sale_date". */
export function normalizeHeaderKey(k: string): string {
  return String(k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function escapeRegex(s: string): string {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

/**
 * Plain text matches if the file name contains it; a pattern with * or ?
 * must match the whole file name. Always case-insensitive.
 */
export function matchesFilenamePattern(filename: string, pattern: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  const name = filename.trim().toLowerCase();
  if (!/[*?]/.test(p)) return name.includes(p.toLowerCase());
  const re = new RegExp('^' + escapeRegex(p.toLowerCase()).replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  return re.test(name);
}

/** The most specific active profile whose pattern matches the file name, or null. */
export function pickProfile<P extends Pick<EmailImportProfile, 'filename_pattern' | 'is_active'>>(
  profiles: P[],
  filename: string,
): P | null {
  const specificity = (p: P) => p.filename_pattern.replace(/[*?]/g, '').trim().length;
  return profiles
    .filter(p => p.is_active && matchesFilenamePattern(filename, p.filename_pattern))
    .sort((a, b) => specificity(b) - specificity(a))[0] ?? null;
}

export type Grid = unknown[][];

function cellText(v: unknown): string {
  return v == null ? '' : String(v).trim();
}

function isBlankRow(row: unknown[] | undefined): boolean {
  return !row || row.every(v => cellText(v) === '');
}

/** How many cells in a row are headers this importer would recognize. */
function recognizedCount(row: unknown[], target: ImportTarget, columnMap: ColumnMap): number {
  const known = new Set(fieldsFor(target).flatMap(f => f.aliases));
  const mapped = new Set(allMappedColumns(columnMap).map(h => h.toLowerCase()));
  return row.filter(v => {
    const t = cellText(v);
    return t !== '' && (known.has(normalizeHeaderKey(t)) || mapped.has(t.toLowerCase()));
  }).length;
}

/**
 * 0-based index of the header row: the row among the first `maxScan` with the
 * most recognized header names (earliest wins ties). Falls back to the first
 * non-blank row, so a file whose first row is the header behaves as before.
 */
export function detectHeaderRow(
  grid: Grid,
  target: ImportTarget,
  columnMap: ColumnMap = {},
  maxScan = 25,
): number {
  let best = -1;
  let bestCount = 0;
  for (let i = 0; i < Math.min(grid.length, maxScan); i++) {
    const n = recognizedCount(grid[i] ?? [], target, columnMap);
    if (n > bestCount) { best = i; bestCount = n; }
  }
  if (best >= 0) return best;
  const firstNonBlank = grid.findIndex(r => !isBlankRow(r));
  return firstNonBlank >= 0 ? firstNonBlank : 0;
}

/** The header cells as text, with blanks and repeats made unique ("Phone", "Phone (2)"). */
export function headerNames(headerRow: unknown[]): string[] {
  const seen = new Map<string, number>();
  return headerRow.map((v, i) => {
    const base = cellText(v) || `Column ${i + 1}`;
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return n === 1 ? base : `${base} (${n})`;
  });
}

/** Rows below the header as objects keyed by header text; blank rows dropped. */
export function gridToRows(grid: Grid, headerIndex: number): Record<string, unknown>[] {
  const headers = headerNames(grid[headerIndex] ?? []);
  const out: Record<string, unknown>[] = [];
  for (let r = headerIndex + 1; r < grid.length; r++) {
    const row = grid[r];
    if (isBlankRow(row)) continue;
    const obj: Record<string, unknown> = {};
    headers.forEach((h, c) => { obj[h] = row[c] ?? null; });
    out.push(obj);
  }
  return out;
}

/** The raw row's key for a header the admin picked (exact text first, then loosely). */
function findRawKey(raw: Record<string, unknown>, header: string): string | undefined {
  const want = header.trim().toLowerCase();
  return Object.keys(raw).find(k => k.trim().toLowerCase() === want)
    ?? Object.keys(raw).find(k => normalizeHeaderKey(k) === normalizeHeaderKey(header));
}

/**
 * A raw row (keyed by the file's own header text) -> a row keyed by
 * normalized names, with the profile's column map applied. A mapped field
 * reads ONLY its mapped column(s), first non-blank wins: its other aliases
 * are removed, so a stray "Date" column can't fill Lead date when the admin
 * picked "Date In".
 */
export function applyColumnMap(
  raw: Record<string, unknown>,
  target: ImportTarget,
  columnMap: ColumnMap = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = normalizeHeaderKey(k);
    if (!(key in out) || cellText(out[key]) === '') out[key] = v;
  }
  const fields = fieldsFor(target).filter(f => mappedColumns(columnMap, f.key).length > 0);
  for (const f of fields) for (const alias of f.aliases) delete out[alias];
  for (const f of fields) {
    let value: unknown = null;
    for (const header of mappedColumns(columnMap, f.key)) {
      const k = findRawKey(raw, header);
      if (k != null && cellText(raw[k]) !== '') { value = raw[k]; break; }
    }
    out[f.aliases[0]] = value;
  }
  return out;
}

/** Field keys that will get a value from these headers (mapped or by recognized name). */
export function recognizedFields(
  headers: string[],
  target: ImportTarget,
  columnMap: ColumnMap = {},
): string[] {
  const normalized = new Set(headers.map(normalizeHeaderKey));
  const lower = new Set(headers.map(h => h.trim().toLowerCase()));
  return fieldsFor(target)
    .filter(f => {
      const m = mappedColumns(columnMap, f.key);
      if (m.length) return m.some(h => lower.has(h.toLowerCase()) || normalized.has(normalizeHeaderKey(h)));
      return f.aliases.some(a => normalized.has(a));
    })
    .map(f => f.key);
}

/** Header the importer would use for a field with no mapping (for the settings preview). */
export function autoColumnFor(headers: string[], field: ImportField): string | null {
  for (const alias of field.aliases) {
    const h = headers.find(x => normalizeHeaderKey(x) === alias);
    if (h) return h;
  }
  return null;
}

/**
 * Read a file into rows using a profile (or none): find the header row, then
 * key each data row by normalized field name. headerRowNumber is 1-based.
 */
export function rowsFromGrid(
  grid: Grid,
  target: ImportTarget,
  profile: Pick<EmailImportProfile, 'header_row' | 'column_map'> | null,
): { headerRowNumber: number; headers: string[]; recognized: string[]; rows: Record<string, unknown>[] } {
  const columnMap: ColumnMap = profile?.column_map ?? {};
  const headerIndex = profile?.header_row ? profile.header_row - 1 : detectHeaderRow(grid, target, columnMap);
  const headers = headerNames(grid[headerIndex] ?? []);
  return {
    headerRowNumber: headerIndex + 1,
    headers,
    recognized: recognizedFields(headers, target, columnMap),
    rows: gridToRows(grid, headerIndex).map(r => applyColumnMap(r, target, columnMap)),
  };
}
