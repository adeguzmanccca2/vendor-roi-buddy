import { describe, it, expect } from 'vitest';
import {
  applyColumnMap,
  detectHeaderRow,
  gridToRows,
  matchesFilenamePattern,
  pickProfile,
  rowsFromGrid,
  LEAD_FIELDS,
  SALE_FIELDS,
} from '@/lib/emailImport';

// Same layout as a real "Dealership Unsold Details" CRM export: four title
// lines, then the header on row 5. People are made up.
const HEADER = [
  'Company', 'Last Name', 'First Name', 'Address', 'City', 'State', 'Zip Code', 'Email Address',
  'Home Phone', 'Cell Phone', 'Work Phone', 'Date In', 'Lead Type', 'Source', 'New / Used',
  'Year', 'Make', 'Model', 'VIN',
];
const unsoldGrid = [
  ['Dealership Unsold Details', null, null],
  ['Sample Ford Truck Sales', null, null],
  ['Generated: 12/2/2026 11:24:24 AM', null, null],
  ['Report Period: 12/1/2026 - 12/2/2026Salesperson: --All Salespersons', null, null],
  HEADER,
  ['Sample Ford', 'Doe', 'Jane', null, 'Town', 'New Jersey', 8021, 'jane@example.com', null, '555-010-0001', null,
    '2026-12-01T15:17:00.000Z', 'Internet', 'CarGurus', 'U', 2022, 'Ford', 'F-250', '1FTTEST0000000001'],
  ['Sample Ford', 'Roe', 'Rick', null, null, null, null, null, '555-010-0002', null, null,
    '2026-12-01T15:26:00.000Z', 'Internet', 'Podium', 'U', 2015, null, null, null],
  [null, null, null],
];

const unsoldProfile = {
  header_row: 5,
  column_map: {
    phone: ['Cell Phone', 'Home Phone', 'Work Phone'],
    lead_date: 'Date In',
    notes: 'Lead Type',
  },
};

describe('matchesFilenamePattern', () => {
  it('plain text means "file name contains", case-insensitive', () => {
    expect(matchesFilenamePattern('Dealership_Unsold_Details-2026122 (2).xls', 'unsold_details')).toBe(true);
    expect(matchesFilenamePattern('sales_export.xlsx', 'Unsold_Details')).toBe(false);
  });

  it('wildcards must match the whole name', () => {
    expect(matchesFilenamePattern('Dealership_Unsold_Details-2026122.xls', 'Dealership_Unsold_Details*.xls')).toBe(true);
    expect(matchesFilenamePattern('Dealership_Unsold_Details-2026122.xlsx', 'Dealership_Unsold_Details*.xls')).toBe(false);
    expect(matchesFilenamePattern('leads_1.csv', 'leads_?.csv')).toBe(true);
  });

  it('treats regex characters in the pattern literally', () => {
    expect(matchesFilenamePattern('Report (2).xls', 'Report (2)')).toBe(true);
    expect(matchesFilenamePattern('Report.xls', 'Report.x*')).toBe(true);
    expect(matchesFilenamePattern('ReportAxls', 'Report.x*')).toBe(false);
  });
});

describe('pickProfile', () => {
  const profiles = [
    { id: 'a', filename_pattern: 'Details', is_active: true },
    { id: 'b', filename_pattern: 'Unsold_Details', is_active: true },
    { id: 'c', filename_pattern: 'Dealership_Unsold_Details', is_active: false },
  ];

  it('prefers the most specific active match', () => {
    expect(pickProfile(profiles, 'Dealership_Unsold_Details.xls')?.id).toBe('b');
  });

  it('returns null when nothing matches', () => {
    expect(pickProfile(profiles, 'sales.csv')).toBeNull();
  });
});

describe('detectHeaderRow', () => {
  it('skips title lines above the header', () => {
    expect(detectHeaderRow(unsoldGrid, 'leads')).toBe(4);
  });

  it('keeps row 1 when it is the header (old behavior)', () => {
    expect(detectHeaderRow([['Email', 'Phone'], ['a@b.co', '5550100']], 'leads')).toBe(0);
  });

  it('falls back to the first non-blank row when nothing is recognized', () => {
    expect(detectHeaderRow([[null], ['Foo', 'Bar'], ['1', '2']], 'leads')).toBe(1);
  });
});

describe('gridToRows', () => {
  it('drops blank rows and makes repeated headers unique', () => {
    const rows = gridToRows([['Phone', 'Phone', null], ['1', '2', '3'], [null, '', null]], 0);
    expect(rows).toEqual([{ Phone: '1', 'Phone (2)': '2', 'Column 3': '3' }]);
  });
});

describe('applyColumnMap', () => {
  it('uses the first non-blank of a fallback list', () => {
    const row = applyColumnMap({ 'Cell Phone': null, 'Home Phone': '555-010-0002' }, 'leads', {
      phone: ['Cell Phone', 'Home Phone'],
    });
    expect(row.phone).toBe('555-010-0002');
  });

  it('a mapped field ignores other columns that would otherwise match it', () => {
    const row = applyColumnMap({ Date: '1/1/2020', 'Date In': '12/1/2026' }, 'leads', { lead_date: 'Date In' });
    expect(row.lead_date).toBe('12/1/2026');
    expect(row.date).toBeUndefined();
  });

  it('without a map, keys are just normalized', () => {
    expect(applyColumnMap({ 'Email Address': 'x@y.co', 'Sale Date': '1/2/2026' }, 'sales')).toMatchObject({
      email_address: 'x@y.co',
      sale_date: '1/2/2026',
    });
  });
});

describe('rowsFromGrid', () => {
  it('reads the Unsold Details layout with a profile', () => {
    const r = rowsFromGrid(unsoldGrid, 'leads', unsoldProfile);
    expect(r.headerRowNumber).toBe(5);
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]).toMatchObject({
      first_name: 'Jane', last_name: 'Doe', email_address: 'jane@example.com', phone: '555-010-0001',
      lead_date: '2026-12-01T15:17:00.000Z', source: 'CarGurus', notes: 'Internet',
      year: 2022, make: 'Ford', model: 'F-250', vin: '1FTTEST0000000001',
    });
    expect(r.rows[1].phone).toBe('555-010-0002');
    expect(r.recognized).toEqual(expect.arrayContaining(['email', 'phone', 'lead_date', 'source', 'vin']));
  });

  it('finds the header row on its own without a profile', () => {
    const r = rowsFromGrid(unsoldGrid, 'leads', null);
    expect(r.headerRowNumber).toBe(5);
    expect(r.rows[0].first_name).toBe('Jane');
  });

  it('reports no recognized fields when the header row is wrong', () => {
    const r = rowsFromGrid(unsoldGrid, 'leads', { header_row: 2, column_map: {} });
    expect(r.recognized).toEqual([]);
  });
});

describe('field registries', () => {
  it('have unique keys and no alias claimed by two fields', () => {
    for (const fields of [LEAD_FIELDS, SALE_FIELDS]) {
      const keys = fields.map(f => f.key);
      expect(new Set(keys).size).toBe(keys.length);
      const aliases = fields.flatMap(f => f.aliases);
      expect(new Set(aliases).size).toBe(aliases.length);
    }
  });
});
