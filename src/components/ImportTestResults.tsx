// Shows the result of a "Test file" run (runImportTest in src/lib/importTest.ts):
// which dealership each row goes to, what gets saved, which rows are
// duplicates, and which vendor Source Rules would tag. Nothing is saved.
import { Badge } from '@/components/ui/badge';
import type { ImportTestResult, TestRow } from '@/lib/importTest';

const SHOW_ROWS = 300;

function fmtDate(v: unknown): string {
  if (!v) return '—';
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString('en-US', { dateStyle: 'short', timeStyle: 'short' });
}

function text(v: unknown): string {
  return v == null || v === '' ? '—' : String(v);
}

const OUTCOME: Record<TestRow['outcome'], { label: string; className: string }> = {
  import: { label: 'Would import', className: 'border-green-300 text-green-700 dark:text-green-300' },
  duplicate: { label: 'Already imported', className: 'text-muted-foreground' },
  duplicate_in_file: { label: 'Repeated in file', className: 'text-muted-foreground' },
  rejected: { label: 'Not imported', className: 'border-destructive/50 text-destructive' },
  skipped: { label: 'Skipped', className: 'text-muted-foreground' },
};

export function ImportTestResults({ result }: { result: ImportTestResult }) {
  const { preview, rows } = result;
  const leads = preview.target === 'leads';
  const count = (o: TestRow['outcome']) => rows.filter(r => r.outcome === o).length;
  const toImport = rows.filter(r => r.outcome === 'import');
  const perDealer = new Map<string, number>();
  for (const r of toImport) perDealer.set(r.dealership!, (perDealer.get(r.dealership!) ?? 0) + 1);
  const tagged = toImport.filter(r => r.vendor).length;
  const untaggedSources = [...new Set(toImport.filter(r => !r.vendor).map(r => text(r.record?.source_label)))];

  return (
    <div className="space-y-3 rounded border border-primary/30 bg-primary/5 p-3 text-sm">
      <div className="space-y-1">
        <p className="font-semibold">Test result for "{result.filename}" — nothing was saved</p>
        <p className="text-xs text-muted-foreground">
          Imports as <b>{leads ? 'leads' : 'sales'}</b>
          {preview.profileName ? <> using profile <b>"{preview.profileName}"</b></> : ' with the default rules (no profile matches this file name)'}
          {preview.headerRowNumber ? <>, column names read from row <b>{preview.headerRowNumber}</b></> : null}.
        </p>
      </div>

      {preview.fatal ? (
        <p className="font-medium text-destructive">The whole file would fail: {preview.fatal}</p>
      ) : (
        <>
          <ul className="list-disc space-y-0.5 pl-5">
            <li>
              <b>{toImport.length}</b> {leads ? 'leads' : 'sales'} would be imported
              {perDealer.size > 0 && ` — ${[...perDealer].map(([d, n]) => `${n} to ${d}`).join(', ')}`}
            </li>
            {toImport.some(r => r.possibleDuplicate) && (
              <li className="text-amber-700 dark:text-amber-300">
                <b>{toImport.filter(r => r.possibleDuplicate).length}</b> of those have the same phone or email as a lead you
                already have — they'd still be imported, and listed on Leads → Possible duplicates for you to review
              </li>
            )}
            {count('duplicate') > 0 && <li><b>{count('duplicate')}</b> already imported before (skipped as duplicates)</li>}
            {count('duplicate_in_file') > 0 && <li><b>{count('duplicate_in_file')}</b> repeated within the file (saved once)</li>}
            {count('skipped') > 0 && <li><b>{count('skipped')}</b> skipped (not retail sales)</li>}
            {count('rejected') > 0 && (
              <li className="text-destructive"><b>{count('rejected')}</b> not imported — no matching dealership (see the rows below)</li>
            )}
            {leads && toImport.length > 0 && (
              <li>
                Vendor from Source Rules: <b>{tagged}</b> tagged, <b>{toImport.length - tagged}</b> without a vendor
                {untaggedSources.length > 0 && (
                  <span className="text-muted-foreground"> (sources with no rule: {untaggedSources.join(', ')})</span>
                )}
              </li>
            )}
          </ul>
          {result.warnings.map(w => <p key={w} className="text-xs text-amber-700 dark:text-amber-300">{w}</p>)}

          <div className="max-h-96 overflow-auto rounded border bg-background">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted text-muted-foreground">
                <tr>
                  <th className="px-2 py-1 text-left font-medium">Row</th>
                  <th className="px-2 py-1 text-left font-medium">Result</th>
                  <th className="px-2 py-1 text-left font-medium">Dealership</th>
                  <th className="px-2 py-1 text-left font-medium">Customer</th>
                  <th className="px-2 py-1 text-left font-medium">Phone</th>
                  <th className="px-2 py-1 text-left font-medium">Email</th>
                  <th className="px-2 py-1 text-left font-medium">{leads ? 'Lead date' : 'Sale date'}</th>
                  <th className="px-2 py-1 text-left font-medium">Source</th>
                  {leads && <th className="px-2 py-1 text-left font-medium">Vendor</th>}
                  {leads && <th className="px-2 py-1 text-left font-medium">Type of leads</th>}
                  <th className="px-2 py-1 text-left font-medium">{leads ? 'Type of vehicle' : 'New / used'}</th>
                  <th className="px-2 py-1 text-left font-medium">Vehicle</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, SHOW_ROWS).map(r => {
                  const rec = r.record ?? {};
                  const o = OUTCOME[r.outcome];
                  const vehicle = rec.vehicle_of_interest ?? [rec.vehicle_year, rec.vehicle_make, rec.vehicle_model].filter(Boolean).join(' ');
                  return (
                    <tr key={r.fileRow} className="border-t align-top">
                      <td className="px-2 py-1 text-muted-foreground">{r.fileRow}</td>
                      <td className="px-2 py-1">
                        <Badge variant="outline" className={`whitespace-nowrap text-[10px] font-normal ${o.className}`}>{o.label}</Badge>
                        {r.possibleDuplicate && (
                          <div className="mt-1 max-w-[16rem] text-[11px] text-amber-700 dark:text-amber-300">
                            Possible duplicate: {r.possibleDuplicate}
                          </div>
                        )}
                      </td>
                      {r.record ? (
                        <>
                          <td className="whitespace-nowrap px-2 py-1">{r.dealership}</td>
                          <td className="whitespace-nowrap px-2 py-1">{text(rec.customer_full_name)}</td>
                          <td className="whitespace-nowrap px-2 py-1">{text(rec.customer_phone)}</td>
                          <td className="px-2 py-1">{text(rec.customer_email)}</td>
                          <td className="whitespace-nowrap px-2 py-1">{fmtDate(leads ? rec.lead_date : rec.sale_date)}</td>
                          <td className="px-2 py-1">{text(rec.source_label)}</td>
                          {leads && <td className="px-2 py-1">{r.vendor ?? <span className="text-muted-foreground">no vendor</span>}</td>}
                          {leads && <td className="px-2 py-1">{text(rec.type_of_leads)}</td>}
                          <td className="px-2 py-1">{text(leads ? rec.type_of_vehicle : rec.new_used)}</td>
                          <td className="whitespace-nowrap px-2 py-1">{text(vehicle)}</td>
                        </>
                      ) : (
                        <td colSpan={leads ? 10 : 8} className="px-2 py-1 text-muted-foreground">{r.problem}</td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {rows.length > SHOW_ROWS && <p className="text-xs text-muted-foreground">Showing the first {SHOW_ROWS} of {rows.length} rows.</p>}
        </>
      )}
    </div>
  );
}
