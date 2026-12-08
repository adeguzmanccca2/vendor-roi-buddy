import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { ArrowLeft, AlertCircle } from 'lucide-react';
import { toast } from 'sonner';
import { formatDistanceToNow } from 'date-fns';
import { LOG_DETAIL_COLUMNS, isMissingColumnError, logTarget, type ImportLogTarget } from '@/lib/importLogs';

// Client-facing counterpart to admin's /admin/portal/dms-logs. That page is
// deliberately left alone (admin-only, cross-dealership view via
// PortalLayout) -- this one is scoped to the currently selected org instead
// of relying solely on RLS, so switching dealerships in the org picker
// switches which logs are shown, and it renders in the normal AppLayout
// rather than the admin portal chrome.
interface DmsImportLog {
  id: string;
  filename: string | null;
  sender_email: string;
  rows_imported: number;
  duplicates_skipped: number;
  error_count: number;
  raw_errors: string[];
  received_at: string;
  status: 'success' | 'partial' | 'failed';
  target_table?: ImportLogTarget | null;
  profile_name?: string | null;
  header_row?: number | null;
  possible_duplicates?: number | null;
}

const BASE_COLUMNS = 'id, filename, sender_email, rows_imported, duplicates_skipped, error_count, raw_errors, received_at, status';

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' {
  if (status === 'success') return 'default';
  if (status === 'partial') return 'secondary';
  return 'destructive';
}

// One page, two entry points: Leads -> Import Logs shows emailed leads files,
// Sales -> Import Logs shows emailed sales files. Rows with no file at all
// (e.g. an email that arrived without an attachment) show on both, since
// either export may be the one that failed.
export default function ImportLogsPage({ target }: { target: ImportLogTarget }) {
  const backTo = target === 'leads' ? '/leads' : '/sales';
  const noun = target === 'leads' ? 'Leads' : 'Sales';
  const { activeOrgId, activeOrg } = useActiveOrg();
  const [logs, setLogs] = useState<DmsImportLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorsOpen, setErrorsOpen] = useState<DmsImportLog | null>(null);

  useEffect(() => {
    if (!activeOrgId) return;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeOrgId, target]);

  const load = async () => {
    if (!activeOrgId) return;
    setLoading(true);
    // WHY the `as any` cast on the table name: dms_import_logs was added by
    // migration 20260826000000_inbound_email_import.sql, and types.ts
    // (auto-generated from the DB schema) hasn't been regenerated since —
    // CLAUDE.md says never hand-edit that file. Matches the same cast
    // already used in the admin version of this page.
    // WHY filtered here rather than in the query: older rows (and every row,
    // until migration 20261208000000 is applied) have no target_table, so
    // leads vs sales falls back to the file name — see logTarget.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query = (columns: string) => (supabase.from as any)('dms_import_logs')
      .select(columns)
      .eq('organization_id', activeOrgId)
      .order('received_at', { ascending: false })
      .limit(500);
    // Newest columns first; each fallback drops what a not-yet-applied
    // migration would add (possible_duplicates: 20261212000000).
    let { data, error } = await query(`${BASE_COLUMNS}, ${LOG_DETAIL_COLUMNS}, possible_duplicates`);
    if (isMissingColumnError(error)) ({ data, error } = await query(`${BASE_COLUMNS}, ${LOG_DETAIL_COLUMNS}`));
    if (isMissingColumnError(error)) ({ data, error } = await query(BASE_COLUMNS));
    if (error) toast.error('Failed to load import logs: ' + error.message);
    setLogs(
      ((data ?? []) as DmsImportLog[])
        .filter(l => { const t = logTarget(l); return t === null || t === target; })
        .slice(0, 100),
    );
    setLoading(false);
  };

  if (!activeOrgId) return <p className="text-sm text-muted-foreground">Select a dealership first.</p>;

  return (
    <div className="space-y-6">
      <div>
        <Button variant="ghost" size="sm" asChild className="mb-1 -ml-2">
          <Link to={backTo}><ArrowLeft className="mr-1 h-4 w-4" /> Back to {noun}</Link>
        </Button>
        <h1 className="text-2xl font-bold text-foreground">{noun} Import Logs</h1>
        <p className="text-sm text-muted-foreground">
          {activeOrg?.name} — every {target === 'leads' ? 'leads' : 'sales'} file emailed in for this dealership, and
          whether it imported successfully, partially, or failed.
        </p>
      </div>

      <Card>
        <CardContent className="p-0">
          {loading ? (
            <p className="p-6 text-sm text-muted-foreground">Loading...</p>
          ) : logs.length === 0 ? (
            <p className="p-8 text-center text-sm text-muted-foreground">
              No {target === 'leads' ? 'leads' : 'sales'} files have been emailed in for this dealership yet.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Received</TableHead>
                  <TableHead>File</TableHead>
                  <TableHead>Sender</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Imported</TableHead>
                  <TableHead className="text-right">Duplicates</TableHead>
                  {target === 'leads' && <TableHead className="text-right">Possible duplicates</TableHead>}
                  <TableHead className="text-right">Errors</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {logs.map(l => (
                  <TableRow key={l.id}>
                    <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                      {formatDistanceToNow(new Date(l.received_at), { addSuffix: true })}
                    </TableCell>
                    <TableCell className="max-w-[260px] text-sm">
                      <div className="truncate" title={l.filename ?? undefined}>{l.filename ?? '—'}</div>
                      {l.filename && (l.profile_name || l.header_row) && (
                        <div className="truncate text-xs text-muted-foreground">
                          {l.profile_name ? `Profile: ${l.profile_name}` : 'Default rules'}
                          {l.header_row ? ` · header row ${l.header_row}` : ''}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{l.sender_email}</TableCell>
                    <TableCell>
                      <Badge variant={statusVariant(l.status)}>{l.status}</Badge>
                    </TableCell>
                    <TableCell className="text-right">{l.rows_imported}</TableCell>
                    <TableCell className="text-right">{l.duplicates_skipped}</TableCell>
                    {target === 'leads' && (
                      <TableCell className="text-right">
                        {l.possible_duplicates ? (
                          <Link to="/leads/duplicates" className="text-primary hover:underline">{l.possible_duplicates}</Link>
                        ) : (
                          <span className="text-muted-foreground">{l.possible_duplicates == null ? '—' : 0}</span>
                        )}
                      </TableCell>
                    )}
                    <TableCell className="text-right">
                      {l.error_count > 0 ? (
                        <Button variant="ghost" size="sm" onClick={() => setErrorsOpen(l)}>
                          <AlertCircle className="mr-1 h-4 w-4 text-destructive" />
                          {l.error_count}
                        </Button>
                      ) : (
                        <span className="text-muted-foreground">0</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!errorsOpen} onOpenChange={open => !open && setErrorsOpen(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Import errors</DialogTitle>
            <DialogDescription>{errorsOpen?.filename ?? '(no file)'}</DialogDescription>
          </DialogHeader>
          <ul className="max-h-80 space-y-2 overflow-y-auto text-sm">
            {(errorsOpen?.raw_errors ?? []).map((err, i) => (
              <li key={i} className="rounded-md bg-muted p-2 font-mono text-xs">{err}</li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </div>
  );
}
