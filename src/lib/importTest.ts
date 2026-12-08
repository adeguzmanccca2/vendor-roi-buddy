// "Test file": run an emailed file through the importer's own rules
// (previewImport in src/lib/emailImportRows.ts) plus the database checks the
// import would hit — duplicates and Source Rules vendor — without saving.
import { supabase } from '@/integrations/supabase/client';
import { previewImport, type ImportPreview } from '@/lib/emailImportRows';
import { vendorForSource, type EmailImportProfile, type Grid, type RouteTarget, type SourceRule } from '@/lib/emailImport';

export interface TestDealership extends RouteTarget {
  name: string;
}

export interface TestRow {
  fileRow: number;
  dealership: string | null;
  record: Record<string, unknown> | null;
  /** 'import' | 'duplicate' (already saved before) | 'duplicate_in_file' | 'rejected' | 'skipped' */
  outcome: 'import' | 'duplicate' | 'duplicate_in_file' | 'rejected' | 'skipped';
  problem: string | null;
  vendor: string | null;
}

export interface ImportTestResult {
  filename: string;
  preview: ImportPreview<TestDealership>;
  rows: TestRow[];
  /** Database checks that couldn't run (e.g. no access); results are partial. */
  warnings: string[];
}

const CHUNK = 100;

/** Run the test. `profile` given = test with exactly that (unsaved) profile; else pick from `profiles` by file name. */
export async function runImportTest(params: {
  filename: string;
  grid: Grid;
  domain: string;
  targets: TestDealership[];
  profile?: EmailImportProfile | null;
  profiles?: EmailImportProfile[];
}): Promise<ImportTestResult> {
  const preview = await previewImport({
    filename: params.filename,
    grid: params.grid,
    profile: params.profile,
    profiles: params.profiles,
    targets: params.targets,
    domain: params.domain,
  });
  const warnings: string[] = [];
  const table = preview.target;

  // Already-saved records, per dealership (the import skips these).
  const existing = new Set<string>();
  const byOrg = new Map<string, string[]>();
  for (const r of preview.rows) {
    if (!r.record || !r.target) continue;
    const list = byOrg.get(r.target.organization_id) ?? [];
    list.push(String(r.record.dedup_hash));
    byOrg.set(r.target.organization_id, list);
  }
  for (const [org, hashes] of byOrg) {
    for (let i = 0; i < hashes.length; i += CHUNK) {
      const { data, error } = await supabase
        .from(table)
        .select('dedup_hash')
        .eq('organization_id', org)
        .in('dedup_hash', hashes.slice(i, i + CHUNK));
      if (error) { warnings.push(`Could not check for duplicates: ${error.message}`); break; }
      for (const d of (data ?? []) as { dedup_hash: string | null }[]) existing.add(`${org}|${d.dedup_hash}`);
    }
  }

  // Vendor each new lead would get from that dealership's Source Rules.
  const rulesByOrg = new Map<string, SourceRule[]>();
  const vendorNames = new Map<string, string>();
  if (table === 'leads') {
    for (const org of byOrg.keys()) {
      const [rules, vendors] = await Promise.all([
        supabase.from('source_mapping_rules').select('vendor_id, pattern, match_type, priority, is_active')
          .eq('organization_id', org).eq('is_active', true),
        supabase.from('vendors').select('id, name').eq('organization_id', org),
      ]);
      if (rules.error) warnings.push(`Could not read Source Rules: ${rules.error.message}`);
      rulesByOrg.set(org, (rules.data ?? []) as SourceRule[]);
      for (const v of (vendors.data ?? []) as { id: string; name: string }[]) vendorNames.set(v.id, v.name);
    }
  }

  const rows: TestRow[] = preview.rows.map(r => {
    if (!r.record || !r.target) {
      return {
        fileRow: r.fileRow, dealership: null, record: null, vendor: null, problem: r.problem,
        outcome: r.problem?.startsWith('Skipped') ? 'skipped' : 'rejected',
      };
    }
    const org = r.target.organization_id;
    const outcome = existing.has(`${org}|${r.record.dedup_hash}`) ? 'duplicate' : r.duplicateInFile ? 'duplicate_in_file' : 'import';
    const vendorId = table === 'leads' ? vendorForSource(r.record.source_label as string | null, rulesByOrg.get(org) ?? []) : null;
    return {
      fileRow: r.fileRow,
      dealership: r.target.name + (r.target.location_label ? ` (${r.target.location_label})` : ''),
      record: r.record,
      outcome,
      problem: null,
      vendor: vendorId ? vendorNames.get(vendorId) ?? 'a vendor' : null,
    };
  });
  return { filename: params.filename, preview, rows, warnings };
}
