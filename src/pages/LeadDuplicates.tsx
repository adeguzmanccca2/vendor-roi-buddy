// Leads > Possible Duplicates: emailed leads that were imported but have the
// same phone or email as a lead the dealership already had (e.g. from a
// vendor's CSV upload) — flagged by api/inbound-email/dms.ts, migration
// 20261212000000. Each is shown next to the lead it matched so a person can
// keep both or remove either one; nothing is removed automatically.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ArrowLeft, Check, Trash2, Undo2, X } from 'lucide-react';
import { toast } from 'sonner';
import { LEAD_ORIGINS, originText } from '@/lib/leadOrigin';
import { isMissingColumnError } from '@/lib/importLogs';

interface LeadInfo {
  id: string;
  created_at: string | null;
  lead_date: string | null;
  customer_full_name: string | null;
  customer_first_name: string | null;
  customer_last_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  source_label: string | null;
  vendor_id: string | null;
  vehicle_of_interest: string | null;
  vehicle_year: number | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  type_of_leads: string | null;
  import_source: string | null;
  import_label: string | null;
  sale_id: string | null;
}

interface FlaggedLead extends LeadInfo {
  possible_duplicate_of: string | null;
  duplicate_match: string | null;
  duplicate_status: 'pending' | 'kept';
}

const LEAD_FIELDS = 'id, created_at, lead_date, customer_full_name, customer_first_name, customer_last_name, customer_phone, customer_email, source_label, vendor_id, vehicle_of_interest, vehicle_year, vehicle_make, vehicle_model, type_of_leads, import_source, import_label, sale_id';
const FLAG_FIELDS = `${LEAD_FIELDS}, possible_duplicate_of, duplicate_match, duplicate_status`;
const LIMIT = 500;

// leads' new columns aren't in the generated types.ts yet (CLAUDE.md: don't
// hand-edit it) — same cast workaround as other recently added columns.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const leadsTable = () => (supabase.from as any)('leads');

const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleDateString() : '—');
const name = (l: LeadInfo) =>
  [l.customer_first_name, l.customer_last_name].filter(Boolean).join(' ') || l.customer_full_name || '—';
const vehicle = (l: LeadInfo) =>
  l.vehicle_of_interest || [l.vehicle_year, l.vehicle_make, l.vehicle_model].filter(Boolean).join(' ');

function LeadCard({ lead, match, vendorName }: { lead: LeadInfo; match: string | null; vendorName: (id: string | null) => string }) {
  const o = lead.import_source ? LEAD_ORIGINS[lead.import_source] : null;
  const hit = (field: 'phone' | 'email') => (match ?? '').includes(field) ? 'rounded bg-amber-100 px-1 font-medium text-amber-900 dark:bg-amber-900/40 dark:text-amber-100' : '';
  return (
    <div className="space-y-0.5 text-xs">
      <div className="text-sm font-medium">{name(lead)}</div>
      <div>
        <span className={hit('phone')}>{lead.customer_phone ?? 'no phone'}</span>
        {' · '}
        <span className={hit('email')}>{lead.customer_email ?? 'no email'}</span>
      </div>
      <div className="text-muted-foreground">
        Lead date {fmtDate(lead.lead_date)} · imported {fmtDate(lead.created_at)}
        {vehicle(lead) ? ` · ${vehicle(lead)}` : ''}
      </div>
      <div className="text-muted-foreground">
        Source {lead.source_label ?? '—'} · Vendor {vendorName(lead.vendor_id)}
        {lead.type_of_leads ? ` · ${lead.type_of_leads}` : ''}
      </div>
      <div className="flex flex-wrap items-center gap-1 pt-0.5">
        <Badge variant="outline" className={`text-[10px] font-normal ${o?.className ?? 'text-muted-foreground'}`}>
          {originText(lead.import_source, lead.import_label)}
        </Badge>
        {lead.sale_id && <Badge variant="outline" className="text-[10px] font-normal">linked to a sale</Badge>}
      </div>
    </div>
  );
}

export default function LeadDuplicatesPage() {
  const { activeOrgId, activeOrg } = useActiveOrg();
  const [rows, setRows] = useState<FlaggedLead[]>([]);
  const [originals, setOriginals] = useState<Map<string, LeadInfo>>(new Map());
  const [vendors, setVendors] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [migrationMissing, setMigrationMissing] = useState(false);
  const [status, setStatus] = useState<'pending' | 'kept' | 'all'>('pending');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!activeOrgId) return;
    setLoading(true);
    let q = leadsTable().select(FLAG_FIELDS).eq('organization_id', activeOrgId);
    q = status === 'all' ? q.not('duplicate_status', 'is', null) : q.eq('duplicate_status', status);
    if (from) q = q.gte('created_at', new Date(`${from}T00:00:00`).toISOString());
    if (to) q = q.lte('created_at', new Date(`${to}T23:59:59.999`).toISOString());
    const { data, error } = await q.order('created_at', { ascending: false }).limit(LIMIT);
    if (error) {
      setLoading(false);
      if (isMissingColumnError(error) || /duplicate_status|import_source/.test(error.message ?? '')) {
        setMigrationMissing(true);
        return;
      }
      return toast.error('Failed to load possible duplicates: ' + error.message);
    }
    setMigrationMissing(false);
    const flagged = (data ?? []) as FlaggedLead[];
    const ids = [...new Set(flagged.map(r => r.possible_duplicate_of).filter((x): x is string => !!x))];
    const found = new Map<string, LeadInfo>();
    for (let i = 0; i < ids.length; i += 100) {
      const { data: o, error: oErr } = await leadsTable().select(LEAD_FIELDS)
        .eq('organization_id', activeOrgId).in('id', ids.slice(i, i + 100));
      if (oErr) { toast.error('Failed to load the matched leads: ' + oErr.message); break; }
      for (const l of (o ?? []) as LeadInfo[]) found.set(l.id, l);
    }
    setRows(flagged);
    setOriginals(found);
    setSelected(new Set());
    setLoading(false);
  }, [activeOrgId, status, from, to]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!activeOrgId) return;
    supabase.from('vendors').select('id, name').eq('organization_id', activeOrgId)
      .then(({ data }) => setVendors(new Map((data ?? []).map(v => [v.id, v.name]))));
  }, [activeOrgId]);

  const vendorName = useCallback((id: string | null) => (id ? vendors.get(id) ?? '—' : 'unassigned'), [vendors]);
  const pendingSelected = useMemo(() => rows.filter(r => selected.has(r.id)), [rows, selected]);

  const setFlag = async (ids: string[], value: 'pending' | 'kept') => {
    if (!activeOrgId || ids.length === 0) return;
    setBusy(true);
    const { error } = await leadsTable().update({ duplicate_status: value }).eq('organization_id', activeOrgId).in('id', ids);
    setBusy(false);
    if (error) return toast.error('Failed to update: ' + error.message);
    toast.success(value === 'kept'
      ? `Kept ${ids.length} lead${ids.length === 1 ? '' : 's'}`
      : 'Moved back to Needs review');
    load();
  };

  const removeNew = async (leads: FlaggedLead[]) => {
    if (!activeOrgId || leads.length === 0) return;
    const linked = leads.filter(l => l.sale_id).length;
    const msg = `Remove ${leads.length} emailed lead${leads.length === 1 ? '' : 's'}? The lead${leads.length === 1 ? '' : 's'} they matched stay.` +
      (linked ? `\n\n${linked} of them ${linked === 1 ? 'is' : 'are'} linked to a sale.` : '');
    if (!confirm(msg)) return;
    setBusy(true);
    const { error } = await supabase.from('leads').delete().eq('organization_id', activeOrgId).in('id', leads.map(l => l.id));
    setBusy(false);
    if (error) return toast.error('Failed to remove: ' + error.message);
    toast.success(`Removed ${leads.length} lead${leads.length === 1 ? '' : 's'}`);
    load();
  };

  const removeExisting = async (row: FlaggedLead) => {
    const original = row.possible_duplicate_of ? originals.get(row.possible_duplicate_of) : null;
    if (!activeOrgId || !original) return;
    const msg = `Remove the earlier lead "${name(original)}" (${originText(original.import_source, original.import_label)}) and keep the emailed one?` +
      (original.sale_id ? '\n\nThe earlier lead is linked to a sale.' : '');
    if (!confirm(msg)) return;
    setBusy(true);
    // Mark the emailed lead reviewed first, so it isn't left "pending" against
    // a lead that no longer exists.
    const { error: keepErr } = await leadsTable().update({ duplicate_status: 'kept' }).eq('organization_id', activeOrgId).eq('id', row.id);
    const { error } = keepErr
      ? { error: keepErr }
      : await supabase.from('leads').delete().eq('organization_id', activeOrgId).eq('id', original.id);
    setBusy(false);
    if (error) return toast.error('Failed to remove: ' + error.message);
    toast.success('Removed the earlier lead');
    load();
  };

  if (!activeOrgId) return <p className="text-sm text-muted-foreground">Select a dealership first.</p>;

  return (
    <div className="space-y-6">
      <div>
        <Button variant="ghost" size="sm" asChild className="-ml-2 mb-1">
          <Link to="/leads"><ArrowLeft className="mr-1 h-4 w-4" /> Back to Leads</Link>
        </Button>
        <h1 className="text-2xl font-bold text-foreground">Possible Duplicates</h1>
        <p className="text-sm text-muted-foreground">
          {activeOrg?.name} — emailed leads that were imported but have the same phone or email as a lead you already
          had (within 30 days of each other). Compare them and keep both, or remove either one. Nothing is removed
          unless you do it here.
        </p>
      </div>

      {migrationMissing ? (
        <Card>
          <CardContent className="p-6 text-sm">
            This page needs the database update <code>20261212000000_leads_possible_duplicates.sql</code> (and{' '}
            <code>20261211000000_leads_import_source.sql</code>) to be run in Supabase first.
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select value={status} onValueChange={v => setStatus(v as typeof status)}>
                  <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pending">Needs review</SelectItem>
                    <SelectItem value="kept">Kept</SelectItem>
                    <SelectItem value="all">All</SelectItem>
                  </SelectContent>
                </Select>
                <span className="text-xs text-muted-foreground">Imported</span>
                <Input type="date" className="w-36 text-xs" title="Imported from" value={from} onChange={e => setFrom(e.target.value)} />
                <span className="text-xs text-muted-foreground">–</span>
                <Input type="date" className="w-36 text-xs" title="Imported to" value={to} onChange={e => setTo(e.target.value)} />
                {(from || to) && (
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0" title="Clear dates" onClick={() => { setFrom(''); setTo(''); }}>
                    <X className="h-3 w-3" />
                  </Button>
                )}
                <span className="rounded-md border border-border bg-muted px-2 py-1 text-sm font-medium">
                  {rows.length}{rows.length === LIMIT ? '+' : ''} {rows.length === 1 ? 'lead' : 'leads'}
                </span>
              </div>
              {pendingSelected.length > 0 && (
                <div className="flex gap-2">
                  {status !== 'kept' && (
                    <Button size="sm" variant="outline" disabled={busy}
                      onClick={() => setFlag(pendingSelected.filter(r => r.duplicate_status === 'pending').map(r => r.id), 'kept')}>
                      <Check className="mr-1 h-4 w-4" /> Keep selected ({pendingSelected.length})
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => removeNew(pendingSelected)}>
                    <Trash2 className="mr-1 h-4 w-4 text-destructive" /> Remove selected emailed leads ({pendingSelected.length})
                  </Button>
                </div>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {loading ? (
              <p className="text-sm text-muted-foreground">Loading...</p>
            ) : rows.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                {status === 'pending' ? 'Nothing to review.' : 'No leads match.'}
              </p>
            ) : (
              <div className="overflow-auto rounded-md border border-border">
                <Table className="min-w-[1000px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">
                        <Checkbox
                          checked={rows.every(r => selected.has(r.id))}
                          onCheckedChange={c => setSelected(c ? new Set(rows.map(r => r.id)) : new Set())}
                          aria-label="Select all"
                        />
                      </TableHead>
                      <TableHead>Imported</TableHead>
                      <TableHead>Matched on</TableHead>
                      <TableHead>Emailed lead (new)</TableHead>
                      <TableHead>Lead you already had</TableHead>
                      <TableHead className="text-right">Decision</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map(r => {
                      const original = r.possible_duplicate_of ? originals.get(r.possible_duplicate_of) : null;
                      return (
                        <TableRow key={r.id} className="align-top" data-state={selected.has(r.id) ? 'selected' : undefined}>
                          <TableCell>
                            <Checkbox
                              checked={selected.has(r.id)}
                              onCheckedChange={c => setSelected(prev => {
                                const n = new Set(prev);
                                if (c) n.add(r.id); else n.delete(r.id);
                                return n;
                              })}
                              aria-label={`Select ${name(r)}`}
                            />
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                            {r.created_at ? new Date(r.created_at).toLocaleString() : '—'}
                          </TableCell>
                          <TableCell className="text-xs">{r.duplicate_match ?? '—'}</TableCell>
                          <TableCell><LeadCard lead={r} match={r.duplicate_match} vendorName={vendorName} /></TableCell>
                          <TableCell>
                            {original ? (
                              <LeadCard lead={original} match={r.duplicate_match} vendorName={vendorName} />
                            ) : (
                              <span className="text-xs text-muted-foreground">That lead has since been removed.</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex flex-col items-end gap-1">
                              {r.duplicate_status === 'pending' ? (
                                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => setFlag([r.id], 'kept')}>
                                  <Check className="mr-1 h-3 w-3" /> Keep both
                                </Button>
                              ) : (
                                <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => setFlag([r.id], 'pending')}>
                                  <Undo2 className="mr-1 h-3 w-3" /> Kept — undo
                                </Button>
                              )}
                              <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => removeNew([r])}>
                                <Trash2 className="mr-1 h-3 w-3 text-destructive" /> Remove emailed lead
                              </Button>
                              {original && (
                                <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => removeExisting(r)}>
                                  <Trash2 className="mr-1 h-3 w-3 text-destructive" /> Remove earlier lead
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
