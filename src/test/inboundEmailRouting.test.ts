// End-to-end test of api/inbound-email/dms.ts with an in-memory stand-in for
// Supabase: an emailed "Dealership Unsold Details" leads report from a domain
// shared by several dealerships must land in the right dealership according
// to the email import profile.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as XLSX from 'xlsx';

type Row = Record<string, unknown>;
const db: {
  creds: Row[];
  profiles: Row[];
  upserts: { table: string; rows: Row[] }[];
  logs: Row[];
  rpcs: { fn: string; args: Row }[];
  /** Simulate the leads origin migration not being applied yet. */
  noOriginColumns: boolean;
  /** Leads the dealership already has (any origin). */
  existingLeads: Row[];
} = { creds: [], profiles: [], upserts: [], logs: [], rpcs: [], noOriginColumns: false, existingLeads: [] };

// Minimal chainable, awaitable query builder: every filter returns the
// builder; awaiting it resolves to what the table/operation should return.
function builder(table: string) {
  let op = 'select';
  let payload: unknown = null;
  let containsDomain: string | null = null;
  let inDomains: string[] | null = null;
  let inFilter: { col: string; vals: string[] } | null = null;
  const b: Record<string, unknown> = {};
  const chain = () => b;
  for (const m of ['eq', 'is', 'order', 'limit']) b[m] = chain;
  b.contains = (_col: string, v: string[]) => { containsDomain = v[0]; return b; };
  b.in = (col: string, v: string[]) => { if (col === 'sender_domain') inDomains = v; inFilter = { col, vals: v }; return b; };
  b.select = () => b;
  b.update = () => { op = 'update'; return b; };
  b.insert = (row: Row) => { op = 'insert'; payload = row; return b; };
  b.upsert = (rows: Row[]) => { op = 'upsert'; payload = rows; return b; };
  b.maybeSingle = () => Promise.resolve({ data: table === 'organizations' ? { name: 'Org' } : null, error: null });
  b.then = (resolve: (v: unknown) => unknown) => {
    let result: { data: unknown; error: null } = { data: null, error: null };
    if (op === 'insert' && table === 'dms_import_logs') db.logs.push(payload as Row);
    else if (op === 'upsert' && db.noOriginColumns && (payload as Row[]).some(r => 'import_source' in r)) {
      return Promise.resolve({ data: null, error: { message: 'column "import_source" of relation "leads" does not exist' } }).then(resolve);
    } else if (op === 'upsert') {
      db.upserts.push({ table, rows: payload as Row[] });
      result = { data: (payload as Row[]).map((_, i) => ({ id: `id-${i}` })), error: null };
    } else if (op === 'select' && table === 'api_credentials') {
      result = { data: db.creds.filter(c => !containsDomain || (c.sender_domains as string[]).includes(containsDomain)), error: null };
    } else if (op === 'select' && table === 'email_import_profiles') {
      result = { data: db.profiles.filter(p => !inDomains || inDomains.includes(p.sender_domain as string)), error: null };
    }
    else if (op === 'select' && table === 'sales') result = { data: [], error: null };
    else if (op === 'select' && table === 'leads') {
      result = { data: db.existingLeads.filter(l => !inFilter || inFilter.vals.includes(l[inFilter.col] as string)), error: null };
    }
    return Promise.resolve(result).then(resolve);
  };
  return b;
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (t: string) => builder(t),
    rpc: (fn: string, args: Row) => {
      db.rpcs.push({ fn, args });
      return Promise.resolve({ data: [{ updated_count: 0, total_unmapped: 0 }], error: null });
    },
  }),
}));

const { default: handler } = await import('../../api/inbound-email/dms');

const FILE = 'Dealership_Unsold_Details-2026122 (2).xls';

interface Opts { file?: string; noHeader?: boolean; companyHeader?: string }

function unsoldReport(company: string, opts: Opts = {}): string {
  const grid = [
    ['Dealership Unsold Details'],
    [company],
    ['Generated: 12/2/2026 11:24:24 AM'],
    ['Report Period: 12/1/2026 - 12/2/2026'],
    [opts.companyHeader ?? 'Company', 'Last Name', 'First Name', 'Email Address', 'Home Phone', 'Cell Phone', 'Work Phone', 'Date In', 'Lead Type', 'Source', 'New / Used'],
    [company, 'Doe', 'Jane', 'jane@example.com', null, '555-010-0001', null, '12/1/2026 10:17', 'Internet', 'CarGurus', 'U'],
    [company, 'Roe', 'Rick', null, '555-010-0002', null, null, '12/1/2026 10:26', 'Phone', 'Podium', 'N'],
  ];
  if (opts.noHeader) grid.splice(4, 1);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(grid), 'Sheet1');
  return XLSX.write(wb, { type: 'base64', bookType: 'biff8' });
}

async function sendEmail(company: string, from = 'IT <reports@logos-tek.com>', opts: Opts = {}) {
  const res = { statusCode: 0, body: null as unknown };
  const resApi = {
    status(code: number) { res.statusCode = code; return resApi; },
    json(b: unknown) { res.body = b; return resApi; },
  };
  await handler(
    {
      method: 'POST',
      query: { secret: 's3cret' },
      headers: {},
      body: {
        From: from,
        Attachments: [{ Name: opts.file ?? FILE, Content: unsoldReport(company, opts), ContentType: 'application/vnd.ms-excel', ContentLength: 1 }],
      },
    } as never,
    resApi as never,
  );
  return res;
}

const PROFILE = {
  id: 'p1', sender_domain: 'logos-tek.com', name: 'Unsold Details (leads)', is_active: true,
  filename_pattern: 'Dealership_Unsold_Details', target_table: 'leads', header_row: 5,
  column_map: { phone: ['Cell Phone', 'Home Phone', 'Work Phone'], lead_date: 'Date In', notes: 'Lead Type' },
};

beforeEach(() => {
  process.env.POSTMARK_INBOUND_SECRET = 's3cret';
  process.env.SUPABASE_URL = 'http://localhost';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'key';
  delete process.env.BREVO_API_KEY;
  db.creds = [
    { id: 'c-ford', organization_id: 'org-ford', sale_count: 0, lead_count: 0, location_label: '4003', sender_domains: ['logos-tek.com', 'bayshoreford.com'] },
    { id: 'c-trucks', organization_id: 'org-trucks', sale_count: 0, lead_count: 0, location_label: '2217', sender_domains: ['logos-tek.com'] },
    { id: 'c-wc', organization_id: 'org-wc', sale_count: 0, lead_count: 0, location_label: '1111', sender_domains: ['logos-tek.com'] },
  ];
  db.profiles = [];
  db.upserts = [];
  db.logs = [];
  db.rpcs = [];
  db.noOriginColumns = false;
  db.existingLeads = [];
});

describe('inbound email: dealership routing on a shared sender domain', () => {
  it('routes by store name (Company column) to the matching dealership', async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
    }];
    const res = await sendEmail('BAYSHORE FORD TRUCK SALES ');
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].table).toBe('leads');
    const rows = db.upserts[0].rows;
    expect(rows.map(r => r.organization_id)).toEqual(['org-ford', 'org-ford']);
    expect(rows[0]).toMatchObject({ customer_first_name: 'Jane', customer_phone: '555-010-0001', source_label: 'CarGurus', notes: 'Internet' });
    expect(rows[1].customer_phone).toBe('555-010-0002'); // Home Phone used when Cell Phone is blank
    // Lead Type and New / Used fill their own columns without being mapped.
    expect(rows.map(r => [r.type_of_leads, r.type_of_vehicle])).toEqual([['Internet', 'Used'], ['Phone', 'New']]);
    // Origin shown on the Leads page.
    expect(rows[0]).toMatchObject({ import_source: 'email', import_label: PROFILE.name });
    expect(db.logs[0]).toMatchObject({ organization_id: 'org-ford', target_table: 'leads', profile_name: PROFILE.name, header_row: 5, status: 'success' });
    // Source Rules run for the dealership that received leads.
    expect(db.rpcs).toContainEqual({ fn: 'apply_source_mapping_for_org', args: { _org_id: 'org-ford' } });
    // Merging runs after that, only for this dealership, and only if it turned merging on.
    expect(db.rpcs.map(r => r.fn).slice(0, 2)).toEqual(['apply_source_mapping_for_org', 'merge_clear_duplicate_leads']);
    expect(db.rpcs[1].args).toEqual({ _org_id: 'org-ford', _only_if_enabled: true });
    expect((res.body as Row).rowsImported).toBe(2);
  });

  it('a second store sending the same report goes to its own dealership', async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
    }];
    await sendEmail('Fred Beans West Chester');
    expect(db.upserts[0].rows.map(r => r.organization_id)).toEqual(['org-wc', 'org-wc']);
  });

  it('an unlisted store is rejected, not guessed', async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford' },
    }];
    const res = await sendEmail('Some Other Store');
    expect(db.upserts).toHaveLength(0);
    expect((res.body as Row).errors).toEqual(expect.arrayContaining([expect.stringContaining('"Some Other Store" did not match')]));
    // The rejection log names stores: admins only, never another dealership's log.
    expect(db.logs).toHaveLength(1);
    expect(db.logs[0].organization_id).toBeNull();
  });

  it('a fixed dealership takes every row', async () => {
    db.profiles = [{ ...PROFILE, organization_id: 'org-ford', location_values: {} }];
    await sendEmail('Anything');
    expect(db.upserts[0].rows.map(r => r.organization_id)).toEqual(['org-ford', 'org-ford']);
  });

  it('refuses a fixed dealership not set up for the sender domain', async () => {
    db.profiles = [{ ...PROFILE, organization_id: 'org-elsewhere', location_values: {} }];
    const res = await sendEmail('Anything');
    expect(db.upserts).toHaveLength(0);
    expect((res.body as Row).status).toBe('failed');
  });

  it('without a dealership setting, a file with no Location column is rejected (unchanged behavior)', async () => {
    db.profiles = [PROFILE];
    await sendEmail('Bayshore Ford Truck Sales');
    expect(db.upserts).toHaveLength(0);
  });

  it("a dealership's own domain can send the report directly, using the profile set up for the shared domain", async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
    }];
    await sendEmail('Bayshore Ford Truck Sales', 'Sales Desk <desk@bayshoreford.com>');
    expect(db.upserts[0].table).toBe('leads');
    expect(db.upserts[0].rows.map(r => r.organization_id)).toEqual(['org-ford', 'org-ford']);
  });

  it("a dealership's own domain can't send another store's rows", async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
    }];
    await sendEmail('Fred Beans West Chester', 'Sales Desk <desk@bayshoreford.com>');
    expect(db.upserts).toHaveLength(0);
  });

  it('still saves the leads (without origin) before the origin migration is applied', async () => {
    db.noOriginColumns = true;
    db.profiles = [{ ...PROFILE, organization_id: 'org-ford', location_values: {} }];
    const res = await sendEmail('Anything');
    expect(db.upserts).toHaveLength(1);
    expect(db.upserts[0].rows[0]).not.toHaveProperty('import_source');
    expect((res.body as Row).rowsImported).toBe(2);
  });

  it('reports rejected rows by their row number in the file', async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford' },
    }];
    const res = await sendEmail('Some Other Store');
    expect((res.body as Row).errors).toEqual(expect.arrayContaining([expect.stringMatching(/^Row 6: /), expect.stringMatching(/^Row 7: /)]));
  });

  it('imports a lead a vendor CSV already brought in, but flags it for review', async () => {
    db.existingLeads = [{
      id: 'csv-lead', created_at: '2026-11-20T12:00:00Z', lead_date: '2026-11-20T12:00:00Z',
      normalized_phone: '5550100001', normalized_email: null, dedup_hash: null,
    }];
    db.profiles = [{ ...PROFILE, organization_id: 'org-ford', location_values: {} }];
    const res = await sendEmail('Anything');
    const [jane, rick] = db.upserts[0].rows;
    expect(jane).toMatchObject({ possible_duplicate_of: 'csv-lead', duplicate_match: 'phone', duplicate_status: 'pending' });
    expect(rick).not.toHaveProperty('possible_duplicate_of');
    expect((res.body as Row).possibleDuplicates).toBe(1);
    expect(db.logs[0]).toMatchObject({ possible_duplicates: 1 });
  });

  it("never files a shared domain's failures under one of its dealerships", async () => {
    db.profiles = [{ ...PROFILE, organization_id: 'org-elsewhere', location_values: {} }]; // whole-file failure
    await sendEmail('Anything');
    expect(db.logs.map(l => l.organization_id)).toEqual([null]);
  });

  it("a dealership's own domain doesn't see another store's rejected rows", async () => {
    db.profiles = [{
      ...PROFILE,
      column_map: { ...PROFILE.column_map, location: 'Company' },
      location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' },
    }];
    await sendEmail('Fred Beans West Chester', 'Sales Desk <desk@bayshoreford.com>');
    expect(db.logs.map(l => l.organization_id)).toEqual([null]);
  });
});

describe('inbound email: problems show in the dealership\'s own Import Logs', () => {
  const BAYSHORE = {
    ...PROFILE,
    column_map: { ...PROFILE.column_map, location: 'Company' },
    location_values: { 'Bayshore Ford Truck Sales': 'org-ford' },
  };
  const ALL_STORES = { ...BAYSHORE, location_values: { 'Bayshore Ford Truck Sales': 'org-ford', 'Fred Beans West Chester': 'org-wc' } };
  const text = (l: Row) => (l.raw_errors as string[]).join(' ');

  it('a file with no header row is logged for the profile\'s dealership, without any cell values', async () => {
    // Header row set in the profile, or found automatically: either way the
    // file is refused and the dealership is told why.
    for (const header_row of [5, null]) {
      db.logs = [];
      db.profiles = [{ ...BAYSHORE, header_row }];
      await sendEmail('Bayshore Ford Truck Sales', undefined, { noHeader: true });
      expect(db.upserts).toHaveLength(0);
      expect(db.logs).toHaveLength(1);
      expect(db.logs[0]).toMatchObject({ organization_id: 'org-ford', status: 'failed', target_table: 'leads' });
      expect(text(db.logs[0])).toMatch(/^Not imported: .*header row/);
      expect(text(db.logs[0])).not.toMatch(/Doe|jane@|Bayshore/);
    }
  });

  it('stays admin-only when the profile serves several dealerships', async () => {
    db.profiles = [{ ...ALL_STORES, header_row: null }];
    await sendEmail('Bayshore Ford Truck Sales', undefined, { noHeader: true });
    expect(db.logs.map(l => l.organization_id)).toEqual([null]);
  });

  it('a misnamed file is logged for the dealership whose profile it missed', async () => {
    db.profiles = [BAYSHORE];
    await sendEmail('Bayshore Ford Truck Sales', undefined, { file: 'March CRM Leads.xls' });
    const mine = db.logs.filter(l => l.organization_id === 'org-ford');
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ status: 'failed', target_table: 'leads' });
    expect(text(mine[0])).toContain('"Dealership_Unsold_Details"');
  });

  it('a misnamed file stays admin-only when the profiles belong to several dealerships', async () => {
    db.profiles = [BAYSHORE, { ...BAYSHORE, id: 'p2', filename_pattern: 'WC_Leads', location_values: { 'Fred Beans West Chester': 'org-wc' } }];
    await sendEmail('Bayshore Ford Truck Sales', undefined, { file: 'March CRM Leads.xls' });
    expect(db.logs.every(l => l.organization_id === null)).toBe(true);
  });

  it('rows whose store column is missing are counted for the dealership', async () => {
    db.profiles = [BAYSHORE];
    await sendEmail('Bayshore Ford Truck Sales', undefined, { companyHeader: 'Compnay' });
    expect(db.upserts).toHaveLength(0);
    const mine = db.logs.filter(l => l.organization_id === 'org-ford');
    expect(mine).toHaveLength(1);
    expect(text(mine[0])).toMatch(/^2 rows not imported: the store column/);
    expect(text(mine[0])).not.toMatch(/Doe|Bayshore/);
  });
});
