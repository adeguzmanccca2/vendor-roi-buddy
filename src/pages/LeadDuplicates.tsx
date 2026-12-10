// Leads > Possible Duplicates: emailed leads that were imported but have the
// same phone or email as a lead the dealership already had (e.g. from a
// vendor's CSV upload) — flagged by api/inbound-email/dms.ts, migration
// 20261212000000. Each is shown next to the lead it matched so a person can
// merge them, keep both or remove either one. Clear matches merge on their
// own once the dealership turns that on (migration 20261214000000).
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
import { Switch } from '@/components/ui/switch';
import { ArrowLeft, Check, Merge, Trash2, Undo2, X } from 'lucide-react';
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
  vehicle_trim: string | null;
  vin: string | null;
  stock_number: string | null;
  notes: string | null;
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

const LEAD_FIELDS = 'id, created_at, lead_date, customer_full_name, customer_first_name, customer_last_name, customer_phone, customer_email, source_label, vendor_id, vehicle_of_interest, vehicle_year, vehicle_make, vehicle_model, vehicle_trim, vin, stock_number, notes, type_of_leads, import_source, import_label, sale_id';
const FLAG_FIELDS = `${LEAD_FIELDS}, possible_duplicate_of, duplicate_match, duplicate_status`;
const LIMIT = 500;

// leads' new columns aren't in the generated types.ts yet (CLAUDE.md: don't
// hand-edit it) — same cast workaround as other recently added columns.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = supabase as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const leadsTable = () => (supabase.from as any)('leads');

const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleDateString() : '—');
const name = (l: LeadInfo) =>
  [l.customer_first_name, l.customer_last_name].filter(Boolean).join(' ') || l.customer_full_name || '—';
/** Everything the lead says about its vehicle; '' when its file had none. */
const vehicle = (l: LeadInfo) => [
  l.vehicle_of_interest?.trim() || [l.vehicle_year, l.vehicle_make, l.vehicle_model, l.vehicle_trim].filter(Boolean).join(' '),
  l.vin && `VIN ${l.vin}`,
  l.stock_number && `Stock ${l.stock_number}`,
].filter(Boolean).join(' · ');

interface SoldTo {
  customer_first_name: string | null;
  customer_last_name: string | null;
  customer_full_name: string | null;
  vehicle_of_interest: string | null;
  vehicle_year: number | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  sale_date: string | null;
}

/** "Jane Doe, 2023 Ford Bronco, 2/3/2026" for the sale a lead is credited to. */
const saleText = (s: SoldTo | null) => (s ? [
  [s.customer_first_name, s.customer_last_name].filter(Boolean).join(' ') || s.customer_full_name,
  s.vehicle_of_interest?.trim() || [s.vehicle_year, s.vehicle_make, s.vehicle_model].filter(Boolean).join(' '),
  // sale_date is a plain date; parse it as local so it doesn't shift a day.
  s.sale_date && new Date(`${s.sale_date.slice(0, 10)}T00:00:00`).toLocaleDateString(),
].filter(Boolean).join(', ') : '');

/** A row of lead_merge_candidates(): reasons are why a person should look; none = clear match. */
interface Candidate { lead_id: string; safe: boolean; reasons: string[] }

interface LeadMerge {
  id: string;
  merged_at: string;
  automatic: boolean;
  kept_before: LeadInfo;
  removed_lead: LeadInfo;
  filled: Record<string, unknown>;
}

const PAGE = 1000;
const LOOKUP_CHUNK = 100;

/** "customer_email" -> "email", skipping internal columns. */
const filledText = (filled: Record<string, unknown>) =>
  Object.keys(filled).filter(k => !/^normalized_|^dedup_hash$/.test(k))
    .map(k => k.replace(/^customer_/, '').replace(/_id$/, '').replace(/_/g, ' ')).join(', ') || 'nothing needed';

function LeadCard({ lead, match, vendorName, credited }: {
  lead: LeadInfo; match: string | null; vendorName: (id: string | null) => string; credited?: string;
}) {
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
      </div>
      <div>
        Vehicle: {vehicle(lead)
          ? <span className="font-medium">{vehicle(lead)}</span>
          : <span className="italic text-muted-foreground">none loaded with this lead</span>}
      </div>
      {credited && <div>Sold: <span className="font-medium">{credited}</span></div>}
      {lead.notes && (
        <div className="line-clamp-2 max-w-md break-words text-muted-foreground" title={lead.notes}>Notes: {lead.notes}</div>
      )}
      <div className="text-muted-foreground">
        Source {lead.source_label ?? '—'} · Vendor {vendorName(lead.vendor_id)}
        {lead.type_of_leads ? ` · ${lead.type_of_leads}` : ''}
      </div>
      <div className="flex flex-wrap items-center gap-1 pt-0.5">
        <Badge variant="outline" className={`text-[10px] font-normal ${o?.className ?? 'text-muted-foreground'}`}>
          {originText(lead.import_source, lead.import_label)}
        </Badge>
        {credited != null ? (
          <Badge variant="outline" className="border-green-400 text-[10px] font-normal text-green-700 dark:text-green-300">credited to a sale</Badge>
        ) : lead.sale_id && (
          <Badge variant="outline" className="text-[10px] font-normal">linked to a sale</Badge>
        )}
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
  const [status, setStatus] = useState<'pending' | 'clear' | 'kept' | 'all' | 'merged'>('pending');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // null = merging isn't available yet (migration 20261214000000 not applied).
  const [candidates, setCandidates] = useState<Map<string, Candidate> | null>(null);
  const [credited, setCredited] = useState<Map<string, string>>(new Map()); // lead id -> the sale(s) it is credited with
  const [autoMerge, setAutoMerge] = useState(false);
  const [merges, setMerges] = useState<LeadMerge[]>([]);

  const load = useCallback(async () => {
    if (!activeOrgId) return;
    setLoading(true);
    setSelected(new Set());

    const cands = new Map<string, Candidate>();
    let mergeOk = true;
    for (let p = 0; ; p += PAGE) {
      const { data, error } = await db.rpc('lead_merge_candidates', { _org_id: activeOrgId }).order('lead_id').range(p, p + PAGE - 1);
      if (error) { mergeOk = false; break; }
      for (const c of (data ?? []) as Candidate[]) cands.set(c.lead_id, c);
      if ((data ?? []).length < PAGE) break;
    }
    setCandidates(mergeOk ? cands : null);
    if (mergeOk) {
      const { data: setting } = await db.from('lead_merge_settings').select('auto_merge').eq('organization_id', activeOrgId).maybeSingle();
      setAutoMerge(!!setting?.auto_merge);
    }
    setMerges([]);
    if (status === 'merged') {
      setRows([]);
      let mq = db.from('lead_merges').select('id, merged_at, automatic, kept_before, removed_lead, filled')
        .eq('organization_id', activeOrgId).is('undone_at', null);
      if (from) mq = mq.gte('merged_at', new Date(`${from}T00:00:00`).toISOString());
      if (to) mq = mq.lte('merged_at', new Date(`${to}T23:59:59.999`).toISOString());
      const { data, error } = await mq.order('merged_at', { ascending: false }).limit(LIMIT);
      if (error) toast.error('Failed to load merges: ' + error.message);
      setMerges((data ?? []) as LeadMerge[]);
      setLoading(false);
      return;
    }

    let q = leadsTable().select(FLAG_FIELDS).eq('organization_id', activeOrgId);
    q = status === 'all' ? q.not('duplicate_status', 'is', null) : q.eq('duplicate_status', status === 'kept' ? 'kept' : 'pending');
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
    const flagged = ((data ?? []) as FlaggedLead[]).filter(r => status !== 'clear' || cands.get(r.id)?.safe);
    const ids = [...new Set(flagged.map(r => r.possible_duplicate_of).filter((x): x is string => !!x))];
    const found = new Map<string, LeadInfo>();
    for (let i = 0; i < ids.length; i += 100) {
      const { data: o, error: oErr } = await leadsTable().select(LEAD_FIELDS)
        .eq('organization_id', activeOrgId).in('id', ids.slice(i, i + 100));
      if (oErr) { toast.error('Failed to load the matched leads: ' + oErr.message); break; }
      for (const l of (o ?? []) as LeadInfo[]) found.set(l.id, l);
    }
    // Automatic sale credits live in sale_attributions, not leads.sale_id.
    const allIds = [...flagged.map(r => r.id), ...found.keys()];
    const withCredit = new Map<string, string>();
    for (let i = 0; i < allIds.length; i += LOOKUP_CHUNK) {
      const { data: cr, error: crErr } = await db.from('sale_attributions').select('lead_id, sales(customer_first_name, customer_last_name, customer_full_name, vehicle_of_interest, vehicle_year, vehicle_make, vehicle_model, sale_date)')
        .in('lead_id', allIds.slice(i, i + LOOKUP_CHUNK));
      if (crErr) { toast.error('Could not check which leads are credited to a sale: ' + crErr.message); break; }
      for (const c of (cr ?? []) as { lead_id: string; sales: SoldTo | null }[]) {
        withCredit.set(c.lead_id, [withCredit.get(c.lead_id), saleText(c.sales)].filter(Boolean).join('; '));
      }
    }
    setCredited(withCredit);
    setRows(flagged);
    setOriginals(found);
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

  const clearCount = useMemo(() => [...(candidates?.values() ?? [])].filter(c => c.safe).length, [candidates]);

  /** Run a merge function, then let the leads that stayed earn any credit they now qualify for. */
  const runMerge = async (fn: string, args: Record<string, unknown>) => {
    setBusy(true);
    const { data, error } = await db.rpc(fn, { _org_id: activeOrgId, ...args });
    if (!error && data > 0) {
      const { error: attrErr } = await db.rpc('attribute_sale_credits_for_org', { _org_id: activeOrgId });
      if (attrErr) toast.error('Merged, but updating sale credits failed: ' + attrErr.message);
    }
    setBusy(false);
    if (error) toast.error('Merge failed: ' + error.message);
    else toast.success(`Merged ${data} lead${data === 1 ? '' : 's'}`);
    load();
  };

  const mergeLeads = (leads: FlaggedLead[]) => {
    const ok = leads.filter(l => l.duplicate_status === 'pending' && l.possible_duplicate_of && originals.has(l.possible_duplicate_of));
    if (ok.length === 0) return toast.info('Nothing to merge: the matching lead is gone or already reviewed');
    const unclear = ok.filter(l => !candidates?.get(l.id)?.safe);
    const why = [...new Set(unclear.flatMap(l => candidates?.get(l.id)?.reasons ?? []))];
    const msg = `Merge ${ok.length} emailed lead${ok.length === 1 ? '' : 's'} into the lead you already had?\n\n` +
      'The older lead keeps its vendor and sale credit, and its blank fields are filled in. You can undo this under "Merged".' +
      (why.length ? `\n\nCheck first: ${why.join(', ')}.` : '');
    if (!confirm(msg)) return;
    runMerge('merge_duplicate_leads', { _lead_ids: ok.map(l => l.id) });
  };

  const mergeAllClear = () => {
    if (!confirm(`Merge all ${clearCount} clear matches now? You can undo any of them under "Merged".`)) return;
    runMerge('merge_clear_duplicate_leads', {});
  };

  const toggleAuto = async (on: boolean) => {
    if (on && !confirm('Turn on automatic merging?\n\nFrom now on, clear matches merge by themselves each time a leads file is emailed in. Unclear ones still wait here for you.')) return;
    const { error } = await db.from('lead_merge_settings')
      .upsert({ organization_id: activeOrgId, auto_merge: on, updated_at: new Date().toISOString() });
    if (error) return toast.error('Failed to save: ' + error.message);
    setAutoMerge(on);
    toast.success(on ? 'Automatic merging is on' : 'Automatic merging is off');
  };

  const undoMerge = async (m: LeadMerge) => {
    setBusy(true);
    const { error } = await db.rpc('undo_lead_merge', { _merge_id: m.id });
    setBusy(false);
    if (error) return toast.error('Could not undo: ' + error.message);
    toast.success('Merge undone — both leads are back');
    load();
  };

  const removeNew = async (leads: FlaggedLead[]) => {
    if (!activeOrgId || leads.length === 0) return;
    const linked = leads.filter(l => l.sale_id || credited.has(l.id)).length;
    const msg = `Remove ${leads.length} emailed lead${leads.length === 1 ? '' : 's'}? The lead${leads.length === 1 ? '' : 's'} they matched stay.` +
      (linked ? `\n\nWARNING: ${linked} ${linked === 1 ? 'is' : 'are'} tied to a sale. Removing ${linked === 1 ? 'it' : 'them'} removes the vendor's credit for that sale. Merge instead to keep it.` : '');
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
      (original.sale_id || credited.has(original.id)
        ? "\n\nWARNING: the earlier lead is tied to a sale. Removing it removes the vendor's credit for that sale. Merge instead to keep it."
        : '');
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
          had (within 30 days of each other). Merging keeps the older lead with its vendor and sale credit, and fills in
          what it was missing from the emailed one.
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
        <>
        {candidates == null ? (
          <p className="text-xs text-muted-foreground">
            To merge leads, run <code>20261214000000_lead_merges.sql</code> in Supabase first.
          </p>
        ) : (
          <Card>
            <CardContent className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div>
                <p className="text-sm font-medium">
                  {clearCount} clear {clearCount === 1 ? 'match' : 'matches'} ready to merge
                </p>
                <p className="text-xs text-muted-foreground">
                  Same phone or email, same name, dates within 3 days, and no conflict in vendor or vehicle.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {clearCount > 0 && (
                  <>
                    <Button size="sm" variant="outline" onClick={() => setStatus('clear')}>Preview them</Button>
                    <Button size="sm" disabled={busy || loading} onClick={mergeAllClear}>
                      <Merge className="mr-1 h-4 w-4" /> Merge all {clearCount}
                    </Button>
                  </>
                )}
                <label className="flex items-center gap-2 text-sm">
                  <Switch checked={autoMerge} onCheckedChange={toggleAuto} disabled={busy} /> Merge automatically
                </label>
              </div>
            </CardContent>
          </Card>
        )}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select value={status} onValueChange={v => setStatus(v as typeof status)}>
                  <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pending">Needs review</SelectItem>
                    {candidates && <SelectItem value="clear">Clear matches</SelectItem>}
                    <SelectItem value="kept">Kept</SelectItem>
                    {candidates && <SelectItem value="merged">Merged (undo)</SelectItem>}
                    <SelectItem value="all">All</SelectItem>
                  </SelectContent>
                </Select>
                <span className="text-xs text-muted-foreground">{status === 'merged' ? 'Merged' : 'Imported'}</span>
                <Input type="date" className="w-36 text-xs" title="Imported from" value={from} onChange={e => setFrom(e.target.value)} />
                <span className="text-xs text-muted-foreground">–</span>
                <Input type="date" className="w-36 text-xs" title="Imported to" value={to} onChange={e => setTo(e.target.value)} />
                {(from || to) && (
                  <Button variant="ghost" size="sm" className="h-8 w-8 p-0" title="Clear dates" onClick={() => { setFrom(''); setTo(''); }}>
                    <X className="h-3 w-3" />
                  </Button>
                )}
                <span className="rounded-md border border-border bg-muted px-2 py-1 text-sm font-medium">
                  {rows.length + merges.length}{rows.length + merges.length === LIMIT ? '+' : ''} {rows.length + merges.length === 1 ? 'lead' : 'leads'}
                </span>
              </div>
              {pendingSelected.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {candidates && status !== 'kept' && (
                    <Button size="sm" disabled={busy} onClick={() => mergeLeads(pendingSelected)}>
                      <Merge className="mr-1 h-4 w-4" /> Merge selected ({pendingSelected.length})
                    </Button>
                  )}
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
            ) : status === 'merged' ? (
              merges.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">No merges yet.</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Merged</TableHead>
                      <TableHead>Lead kept</TableHead>
                      <TableHead>Emailed copy removed</TableHead>
                      <TableHead>Filled in</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {merges.map(m => (
                      <TableRow key={m.id} className="align-top">
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {new Date(m.merged_at).toLocaleString()}<br />{m.automatic ? 'automatic' : 'by hand'}
                        </TableCell>
                        <TableCell><LeadCard lead={m.kept_before} match={null} vendorName={vendorName} /></TableCell>
                        <TableCell><LeadCard lead={m.removed_lead} match={null} vendorName={vendorName} /></TableCell>
                        <TableCell className="text-xs">{filledText(m.filled)}</TableCell>
                        <TableCell className="text-right">
                          <Button size="sm" variant="outline" className="h-7 text-xs" disabled={busy} onClick={() => undoMerge(m)}>
                            <Undo2 className="mr-1 h-3 w-3" /> Undo
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )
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
                          <TableCell className="text-xs">
                            {r.duplicate_match ?? '—'}
                            {candidates?.get(r.id) && (
                              <div className={`mt-1 max-w-[10rem] ${candidates.get(r.id)!.safe ? 'text-green-700 dark:text-green-300' : 'text-amber-700 dark:text-amber-300'}`}>
                                {candidates.get(r.id)!.safe ? 'Clear match' : `Check: ${candidates.get(r.id)!.reasons.join(', ')}`}
                              </div>
                            )}
                          </TableCell>
                          <TableCell><LeadCard lead={r} match={r.duplicate_match} vendorName={vendorName} credited={credited.get(r.id)} /></TableCell>
                          <TableCell>
                            {original ? (
                              <LeadCard lead={original} match={r.duplicate_match} vendorName={vendorName} credited={credited.get(original.id)} />
                            ) : (
                              <span className="text-xs text-muted-foreground">That lead has since been removed.</span>
                            )}
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex flex-col items-end gap-1">
                              {candidates && original && r.duplicate_status === 'pending' && (
                                <Button size="sm" className="h-7 text-xs" disabled={busy} onClick={() => mergeLeads([r])}>
                                  <Merge className="mr-1 h-3 w-3" /> Merge
                                </Button>
                              )}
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
        </>
      )}
    </div>
  );
}
