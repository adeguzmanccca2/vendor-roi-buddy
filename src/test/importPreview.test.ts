// The "Test file" engine (previewImport) and the pieces it shares with the
// real importer: dealership routing and Source Rules vendor matching.
import { describe, it, expect } from 'vitest';
import { buildRowRouter, vendorForSource, type EmailImportProfile, type SourceRule } from '@/lib/emailImport';
import { matchPossibleDuplicates, previewImport, vehicleCondition } from '@/lib/emailImportRows';

const HEADER = ['Company', 'Last Name', 'First Name', 'Email Address', 'Cell Phone', 'Work Phone', 'Date In', 'Lead Type', 'Source', 'New / Used'];
const grid = [
  ['Dealership Unsold Details'],
  ['Generated: 12/2/2026'],
  [null],
  [null],
  HEADER,
  ['Bayshore Ford Truck Sales', 'Doe', 'Jane', 'jane@example.com', null, '555-010-0001', '12/1/2026 10:17', 'Internet', 'CarGurus', 'U'],
  [null],
  ['Fred Beans West Chester', 'Roe', 'Rick', null, '555-010-0002', null, '12/1/2026 10:26', 'Phone', 'Podium', 'N'],
  ['Unknown Store', 'Poe', 'Pat', null, '555-010-0003', null, '12/1/2026 11:00', 'Showroom', 'Walk-in', 'N'],
  ['Bayshore Ford Truck Sales', 'Doe', 'Jane', 'jane@example.com', null, '555-010-0001', '12/1/2026 10:17', 'Internet', 'CarGurus', 'U'],
];

const targets = [
  { organization_id: 'org-ford', location_label: '4003', name: 'Bayshore Ford' },
  { organization_id: 'org-trucks', location_label: '2217', name: 'Bayshore Trucks' },
  { organization_id: 'org-wc', location_label: '1111', name: 'West Chester' },
];

const profile: EmailImportProfile = {
  id: 'p1', sender_domain: 'logos-tek.com', name: 'Unsold Details', is_active: true,
  filename_pattern: 'Dealership_Unsold_Details', target_table: 'leads', header_row: 5,
  column_map: { phone: ['Cell Phone', 'Work Phone'], lead_date: 'Date In', location: 'Company' },
  organization_id: null,
  location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
};

describe('previewImport', () => {
  it('shows each row as the importer would save it, without saving', async () => {
    const p = await previewImport({ filename: 'Dealership_Unsold_Details-2026122.xls', grid, profiles: [profile], targets, domain: 'logos-tek.com' });
    expect(p.fatal).toBeNull();
    expect(p.target).toBe('leads');
    expect(p.profileName).toBe('Unsold Details');
    expect(p.headerRowNumber).toBe(5);
    // File row numbers skip the blank row 7, as Excel shows them.
    expect(p.rows.map(r => r.fileRow)).toEqual([6, 8, 9, 10]);
    expect(p.rows.map(r => r.target?.organization_id ?? null)).toEqual(['org-ford', 'org-wc', null, 'org-ford']);
    expect(p.rows[0].record).toMatchObject({
      customer_phone: '555-010-0001', // Work Phone, since Cell Phone is blank
      source_label: 'CarGurus',
      type_of_leads: 'Internet',
      type_of_vehicle: 'Used',
      import_source: 'email',
      import_label: 'Unsold Details',
    });
    expect(p.rows[2].problem).toContain('"Unknown Store" did not match');
    expect(p.rows[3].duplicateInFile).toBe(true);
  });

  it('uses the default rules when no profile matches the file name', async () => {
    const p = await previewImport({ filename: 'Other_Report.xls', grid, profiles: [profile], targets, domain: 'logos-tek.com' });
    expect(p.profileName).toBeNull();
    expect(p.target).toBe('sales'); // no "lead" in the name
  });

  it('reports a profile that would fail the whole file', async () => {
    const p = await previewImport({
      filename: 'Dealership_Unsold_Details.xls', grid, targets, domain: 'logos-tek.com',
      profile: { ...profile, organization_id: 'org-elsewhere', location_values: {} },
    });
    expect(p.fatal).toContain('no active credential');
    expect(p.rows).toEqual([]);
  });
});

describe('buildRowRouter', () => {
  it('a single dealership on the domain takes every row in location mode', () => {
    const r = buildRowRouter([targets[0]], null, 'bayshoreford.com');
    expect(r.route({})).toBe(targets[0]);
  });

  it('matches the Location column to location labels on a shared domain', () => {
    const r = buildRowRouter(targets, null, 'logos-tek.com');
    expect(r.route({ location: ' 2217 ' })).toBe(targets[1]);
    expect(r.route({ location: '9999' })).toBeNull();
  });
});

describe('vendorForSource (preview of Source Rules)', () => {
  const rules: SourceRule[] = [
    { vendor_id: 'v-cargurus', pattern: 'cargurus', match_type: 'contains', priority: 10 },
    { vendor_id: 'v-exact', pattern: 'CarGurus Deals', match_type: 'exact', priority: 1 },
    { vendor_id: 'v-off', pattern: 'podium', match_type: 'contains', priority: 1, is_active: false },
    { vendor_id: 'v-like', pattern: 'auto_trader', match_type: 'contains', priority: 5 },
  ];
  it('is case-insensitive and lowest priority number wins', () => {
    expect(vendorForSource('CARGURUS', rules)).toBe('v-cargurus');
    expect(vendorForSource('cargurus deals', rules)).toBe('v-exact');
  });
  it('ignores inactive rules and blank sources', () => {
    expect(vendorForSource('Podium', rules)).toBeNull();
    expect(vendorForSource(null, rules)).toBeNull();
  });
  it('treats _ as any one character, like SQL LIKE', () => {
    expect(vendorForSource('AutoTrader auto trader', rules)).toBe('v-like');
  });
});

describe('vehicleCondition', () => {
  it('expands N / U and keeps anything else', () => {
    expect(vehicleCondition('n')).toBe('New');
    expect(vehicleCondition('U')).toBe('Used');
    expect(vehicleCondition('CPO')).toBe('CPO');
    expect(vehicleCondition(null)).toBeNull();
  });
});

describe('matchPossibleDuplicates', () => {
  const rec = (over: Record<string, unknown>) => ({
    normalized_phone: '5550100001', normalized_email: 'jane@example.com', lead_date: '2026-12-01T15:00:00Z', dedup_hash: 'new', ...over,
  });
  const lead = (over: Record<string, unknown>) => ({
    id: 'x', created_at: '2026-11-25T00:00:00Z', lead_date: '2026-11-25T00:00:00Z',
    normalized_phone: null, normalized_email: null, dedup_hash: 'old', ...over,
  });

  it('matches on phone or email, saying which', () => {
    const m = matchPossibleDuplicates([rec({})], [lead({ id: 'a', normalized_phone: '5550100001', normalized_email: 'jane@example.com' })]);
    expect(m.get(0)).toEqual({ leadId: 'a', match: 'phone, email' });
    const e = matchPossibleDuplicates([rec({ normalized_phone: null })], [lead({ id: 'b', normalized_email: 'jane@example.com' })]);
    expect(e.get(0)).toEqual({ leadId: 'b', match: 'email' });
  });

  it('only within 30 days of each other', () => {
    const old = lead({ id: 'old', normalized_phone: '5550100001', lead_date: '2026-10-01T00:00:00Z' });
    expect(matchPossibleDuplicates([rec({})], [old]).size).toBe(0);
  });

  it('picks the existing lead closest in date, and ignores the exact same record (skipped, not flagged)', () => {
    const m = matchPossibleDuplicates([rec({})], [
      lead({ id: 'closer', created_at: '2026-11-28T00:00:00Z', lead_date: '2026-11-30T00:00:00Z', normalized_phone: '5550100001' }),
      lead({ id: 'earlier', created_at: '2026-11-21T00:00:00Z', normalized_phone: '5550100001' }),
    ]);
    expect(m.get(0)?.leadId).toBe('closer');
    expect(matchPossibleDuplicates([rec({})], [lead({ normalized_phone: '5550100001', dedup_hash: 'new' })]).size).toBe(0);
  });

  it('a lead with no phone or email is never flagged', () => {
    expect(matchPossibleDuplicates([rec({ normalized_phone: null, normalized_email: null })], [lead({})]).size).toBe(0);
  });
});
