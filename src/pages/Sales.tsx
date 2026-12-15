import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Pencil, Trash2, Download, Search, X, ArrowUp, ArrowDown, ArrowUpDown, Upload, CalendarX, ChevronLeft, ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { SupabaseClient } from '@supabase/supabase-js';
import { downloadCsv } from '@/lib/exportCsv';
import { fetchAll } from '@/lib/fetchAll';
import { toast } from 'sonner';

// Rows per page. The list used to download up to 1,000 sales (and every
// vendor credit for the org) and filter/sort them in the browser, which was
// slow and silently hid everything past the first 1,000. Now the database
// filters, sorts and returns one page at a time, like the Leads page.
const PAGE_SIZE = 100;
// Text filters wait for a pause in typing before querying.
const SEARCH_DEBOUNCE_MS = 300;

const SALE_FIELDS =
  'id, customer_full_name, customer_email, customer_phone, vin, vehicle_year, vehicle_make, vehicle_model, vehicle_of_interest, stock_number, sale_date, sale_price, front_gross, back_gross, total_gross, gross_revenue, salesperson, source_label, attribution_status, vendor_id, lead_id, notes, match_method';

// Columns the "Anything..." search looks in (same set as before).
const SEARCH_COLUMNS = [
  'customer_full_name', 'customer_email', 'customer_phone', 'vin', 'stock_number',
  'salesperson', 'source_label', 'vehicle_make', 'vehicle_model', 'vehicle_of_interest',
];

// PostgREST's or=(...) filter uses commas, parentheses and quotes as syntax,
// and %, _, * and \ are wildcards/escapes in ilike. None of them occur in
// names, VINs, phones or stock numbers people search for, so they are
// dropped rather than escaped -- typing one can't break or widen the query.
function ilikeTerm(raw: string): string {
  return raw.replace(/[,()"%_*\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

interface Sale {
  id: string;
  customer_full_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  vin: string | null;
  vehicle_year: number | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  vehicle_of_interest: string | null;
  stock_number: string | null;
  sale_date: string | null;
  sale_price: number | null;
  front_gross: number | null;
  back_gross: number | null;
  total_gross: number | null;
  gross_revenue: number | null;
  salesperson: string | null;
  source_label: string | null;
  attribution_status: string;
  vendor_id: string | null;
  lead_id: string | null;
  notes: string | null;
  // match_method persists HOW the sale was matched (VIN, Stock#, Phone+Name, etc.)
  // so it survives page refreshes without re-running Match Leads.
  match_method: string | null;
}

interface VendorOption { id: string; name: string }

const NO_VENDOR = '__none__';

const emptyForm = {
  customer_full_name: '',
  customer_email: '',
  customer_phone: '',
  vin: '',
  vehicle_year: '',
  vehicle_make: '',
  vehicle_model: '',
  stock_number: '',
  sale_date: '',
  sale_price: '',
  front_gross: '',
  back_gross: '',
  total_gross: '',
  salesperson: '',
  source_label: '',
  vendor_id: '',
  notes: '',
};

function SortHeader({
  label, k, sortKey, sortDir, onClick, align = 'left',
}: {
  label: string; k: keyof Sale; sortKey: keyof Sale; sortDir: 'asc' | 'desc';
  onClick: (k: keyof Sale) => void; align?: 'left' | 'right';
}) {
  const active = sortKey === k;
  const Icon = !active ? ArrowUpDown : sortDir === 'asc' ? ArrowUp : ArrowDown;
  return (
    <TableHead className={align === 'right' ? 'text-right' : ''}>
      <button type="button" onClick={() => onClick(k)}
        className={`inline-flex items-center gap-1 hover:text-foreground ${active ? 'text-foreground' : 'text-muted-foreground'} ${align === 'right' ? 'ml-auto' : ''}`}>
        {label}<Icon className="h-3 w-3" />
      </button>
    </TableHead>
  );
}

export default function SalesPage() {
  const { activeOrgId, activeOrg } = useActiveOrg();
  // The current page of sales (PAGE_SIZE rows), already filtered and sorted
  // by the database.
  const [sales, setSales] = useState<Sale[]>([]);
  // Sales matching the filters (all pages), and in the whole dealership.
  const [totalCount, setTotalCount] = useState(0);
  const [orgTotal, setOrgTotal] = useState(0);
  // Sales with at least one vendor credit, across the whole dealership.
  const [creditedSales, setCreditedSales] = useState(0);
  const [page, setPage] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [vendorList, setVendorList] = useState<VendorOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [vinFilter, setVinFilter] = useState('');
  const [vendorFilter, setVendorFilter] = useState<string>('__all__');
  const [nameFilter, setNameFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<Sale | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [confirmDelete, setConfirmDelete] = useState<{ ids: string[]; label: string } | null>(null);
  const [sortKey, setSortKey] = useState<keyof Sale>('sale_date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [matching, setMatching] = useState(false);

  // Multi-vendor credits from the new sale_attributions model. Kept entirely
  // separate from sale.vendor_id (the legacy single-winner column, which the
  // new matcher never writes) so the two can be compared side by side during
  // rollout — one sale can appear here under several vendors.
  interface SaleCredit { vendorId: string; matchedOn: string; confidence: number }
  const [credits, setCredits] = useState<Map<string, SaleCredit[]>>(new Map());

  const [dateDeleteOpen, setDateDeleteOpen] = useState(false);
  const [deleteRangeFrom, setDeleteRangeFrom] = useState('');
  const [deleteRangeTo, setDeleteRangeTo] = useState('');
  const [deleteRangeCount, setDeleteRangeCount] = useState<number | null>(null);
  const [dateDeleteConfirmOpen, setDateDeleteConfirmOpen] = useState(false);
  const [deletingByDate, setDeletingByDate] = useState(false);

  const vendorMap = useMemo(() => {
    const m = new Map<string, string>();
    vendorList.forEach(v => m.set(v.id, v.name));
    return m;
  }, [vendorList]);

  const toggleSort = (key: keyof Sale) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('asc'); }
  };

  // Text filters query only after a pause in typing.
  const debouncedSearch = useDebounced(search, SEARCH_DEBOUNCE_MS);
  const debouncedVin = useDebounced(vinFilter, SEARCH_DEBOUNCE_MS);
  const debouncedName = useDebounced(nameFilter, SEARCH_DEBOUNCE_MS);

  // Any filter or sort change starts again from the first page.
  useEffect(() => { setPage(0); },
    [activeOrgId, debouncedSearch, debouncedVin, debouncedName, vendorFilter, dateFrom, dateTo, sortKey, sortDir]);

  // Applies the current filters to a sales query, so the page, its count
  // and the CSV export all select exactly the same sales.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const applyFilters = useCallback((q: any) => {
    q = q.eq('organization_id', activeOrgId);
    if (vendorFilter === '__none__') q = q.is('vendor_id', null);
    else if (vendorFilter !== '__all__') q = q.eq('vendor_id', vendorFilter);
    const vin = ilikeTerm(debouncedVin);
    if (vin) q = q.ilike('vin', `%${vin}%`);
    const name = ilikeTerm(debouncedName);
    if (name) q = q.ilike('customer_full_name', `%${name}%`);
    // Same day boundaries as before: the from-day's start through the
    // to-day's last millisecond.
    if (dateFrom) q = q.gte('sale_date', new Date(dateFrom).toISOString());
    if (dateTo) q = q.lte('sale_date', new Date(new Date(dateTo).getTime() + 24 * 60 * 60 * 1000 - 1).toISOString());
    const s = ilikeTerm(debouncedSearch);
    if (s) q = q.or(SEARCH_COLUMNS.map(c => `${c}.ilike.%${s}%`).join(','));
    return q;
  }, [activeOrgId, vendorFilter, debouncedVin, debouncedName, dateFrom, dateTo, debouncedSearch]);

  // Sort order for the page and the export; id last so rows that tie on the
  // sort column keep a fixed order and pages never overlap or skip rows.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const applySort = useCallback((q: any) => q
    .order(sortKey, { ascending: sortDir === 'asc', nullsFirst: false })
    .order('id'), [sortKey, sortDir]);

  const loadVendors = useCallback(async () => {
    if (!activeOrgId) return;
    const { data, error } = await supabase
      .from('vendors').select('id, name').eq('organization_id', activeOrgId).order('name');
    if (!error) setVendorList((data ?? []) as VendorOption[]);
  }, [activeOrgId]);

  // Whole-dealership numbers for the header and the match-rate badge.
  const loadStats = useCallback(async () => {
    if (!activeOrgId) return;
    try {
      const [{ count }, creditRows] = await Promise.all([
        supabase.from('sales').select('id', { count: 'exact', head: true }).eq('organization_id', activeOrgId),
        // Only sale ids, so this stays small even for big dealerships.
        fetchAll<{ sale_id: string }>((from, to) => (supabase as unknown as SupabaseClient)
          .from('sale_attributions').select('sale_id').eq('organization_id', activeOrgId)
          .order('id').range(from, to)),
      ]);
      setOrgTotal(count ?? 0);
      setCreditedSales(new Set(creditRows.map(r => r.sale_id)).size);
    } catch (e) {
      console.error('Failed to load sales stats', e);
    }
  }, [activeOrgId]);

  // Vendor credits for the given sales, strongest evidence first.
  const fetchCredits = async (saleIds: string[]): Promise<Map<string, SaleCredit[]>> => {
    const m = new Map<string, SaleCredit[]>();
    if (saleIds.length === 0) return m;
    const { data, error } = await (supabase as unknown as SupabaseClient)
      .from('sale_attributions')
      .select('sale_id, vendor_id, matched_on, confidence')
      .in('sale_id', saleIds);
    if (error) {
      // Non-fatal: the rest of the page works fine without the credits column.
      console.error('Failed to load sale attributions', error);
      return m;
    }
    for (const r of (data ?? []) as { sale_id: string; vendor_id: string; matched_on: string; confidence: number }[]) {
      const list = m.get(r.sale_id) ?? [];
      list.push({ vendorId: r.vendor_id, matchedOn: r.matched_on, confidence: r.confidence });
      m.set(r.sale_id, list);
    }
    for (const list of m.values()) list.sort((a, b) => b.confidence - a.confidence);
    return m;
  };

  // A slow response for an old page/filter must not overwrite a newer one.
  const loadSeq = useRef(0);

  // One page of sales plus the count of all sales matching the filters.
  const load = useCallback(async () => {
    if (!activeOrgId) return;
    const seq = ++loadSeq.current;
    setLoading(true);
    const from = page * PAGE_SIZE;
    const [countRes, dataRes] = await Promise.all([
      applyFilters(supabase.from('sales').select('id', { count: 'exact', head: true })),
      applySort(applyFilters(supabase.from('sales').select(SALE_FIELDS))).range(from, from + PAGE_SIZE - 1),
    ]);
    if (seq !== loadSeq.current) return;
    if (dataRes.error || countRes.error) {
      toast.error('Failed to load sales', { description: (dataRes.error ?? countRes.error).message });
      setLoading(false);
      return;
    }
    const rows = (dataRes.data ?? []) as Sale[];
    const total = countRes.count ?? 0;
    // Deleting the last rows of the last page leaves it empty: step back.
    if (rows.length === 0 && page > 0 && total > 0) {
      setPage(Math.max(0, Math.ceil(total / PAGE_SIZE) - 1));
      return;
    }
    const pageCredits = await fetchCredits(rows.map(r => r.id));
    if (seq !== loadSeq.current) return;
    setSales(rows);
    setTotalCount(total);
    setCredits(pageCredits);
    setSelected(new Set());
    setLoading(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeOrgId, page, applyFilters, applySort]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadVendors(); void loadStats(); }, [loadVendors, loadStats]);

  // Reload after a change to the data (edit, delete, matching).
  const refresh = () => { void load(); void loadStats(); };

  const allOnPageSelected = sales.length > 0 && sales.every(s => selected.has(s.id));

  const toggleAll = () => {
    const next = new Set(selected);
    if (allOnPageSelected) sales.forEach(s => next.delete(s.id));
    else sales.forEach(s => next.add(s.id));
    setSelected(next);
  };

  const toggleOne = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelected(next);
  };

  const clearFilters = () => {
    setSearch(''); setVinFilter(''); setNameFilter('');
    setDateFrom(''); setDateTo(''); setVendorFilter('__all__');
  };

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  const openEdit = (sale: Sale) => {
    setEditing(sale);
    setForm({
      customer_full_name: sale.customer_full_name ?? '',
      customer_email: sale.customer_email ?? '',
      customer_phone: sale.customer_phone ?? '',
      vin: sale.vin ?? '',
      vehicle_year: sale.vehicle_year != null ? String(sale.vehicle_year) : '',
      vehicle_make: sale.vehicle_make ?? '',
      vehicle_model: sale.vehicle_model ?? '',
      stock_number: sale.stock_number ?? '',
      sale_date: sale.sale_date ? sale.sale_date.slice(0, 10) : '',
      sale_price: sale.sale_price != null ? String(sale.sale_price) : '',
      front_gross: sale.front_gross != null ? String(sale.front_gross) : '',
      back_gross: sale.back_gross != null ? String(sale.back_gross) : '',
      total_gross: sale.total_gross != null ? String(sale.total_gross) : '',
      salesperson: sale.salesperson ?? '',
      source_label: sale.source_label ?? '',
      vendor_id: sale.vendor_id ?? '',
      notes: sale.notes ?? '',
    });
  };

  const saveEdit = async () => {
    if (!editing) return;
    const newVendorId = form.vendor_id ? form.vendor_id : null;
    const vendorChanged = (editing.vendor_id ?? null) !== newVendorId;
    const payload: any = {
      customer_full_name: form.customer_full_name || null,
      customer_email: form.customer_email || null,
      customer_phone: form.customer_phone || null,
      vin: form.vin || null,
      vehicle_year: form.vehicle_year ? Number(form.vehicle_year) : null,
      vehicle_make: form.vehicle_make || null,
      vehicle_model: form.vehicle_model || null,
      stock_number: form.stock_number || null,
      sale_date: form.sale_date ? new Date(form.sale_date).toISOString() : null,
      sale_price: form.sale_price ? Number(form.sale_price) : null,
      front_gross: form.front_gross ? Number(form.front_gross) : null,
      back_gross: form.back_gross ? Number(form.back_gross) : null,
      total_gross: form.total_gross ? Number(form.total_gross) : null,
      salesperson: form.salesperson || null,
      source_label: form.source_label || null,
      vendor_id: newVendorId,
      notes: form.notes || null,
      manual_override: true,
    };
    if (vendorChanged) {
      payload.attribution_status = newVendorId ? 'manual' : 'none';
      payload.attribution_confidence = 100;
    }
    const { error } = await supabase.from('sales').update(payload).eq('id', editing.id);
    if (error) { toast.error('Update failed', { description: error.message }); return; }
    toast.success('Sale updated');
    setEditing(null);
    refresh();
  };

  const doDelete = async () => {
    if (!confirmDelete) return;
    const { error } = await supabase.from('sales').delete().in('id', confirmDelete.ids);
    if (error) { toast.error('Delete failed', { description: error.message }); }
    else { toast.success(`Deleted ${confirmDelete.ids.length} sale(s)`); }
    setConfirmDelete(null);
    refresh();
  };

  const previewDateRangeCount = async () => {
    if (!activeOrgId || !deleteRangeFrom || !deleteRangeTo) return;
    const fromIso = new Date(deleteRangeFrom).toISOString();
    const toIso = new Date(new Date(deleteRangeTo).getTime() + 24 * 60 * 60 * 1000 - 1).toISOString();
    const { count, error } = await supabase.from('sales')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', activeOrgId)
      .gte('sale_date', fromIso).lte('sale_date', toIso);
    if (error) { toast.error('Could not count records', { description: error.message }); return; }
    setDeleteRangeCount(count ?? 0);
    setDateDeleteOpen(false);
    setDateDeleteConfirmOpen(true);
  };

  const doDateRangeDelete = async () => {
    if (!activeOrgId || !deleteRangeFrom || !deleteRangeTo) return;
    setDeletingByDate(true);
    const fromIso = new Date(deleteRangeFrom).toISOString();
    const toIso = new Date(new Date(deleteRangeTo).getTime() + 24 * 60 * 60 * 1000 - 1).toISOString();
    const { error } = await supabase.from('sales').delete()
      .eq('organization_id', activeOrgId)
      .gte('sale_date', fromIso).lte('sale_date', toIso);
    setDeletingByDate(false);
    if (error) { toast.error('Delete failed', { description: error.message }); }
    else {
      toast.success(`Deleted ${deleteRangeCount ?? 'matching'} sale(s) between ${deleteRangeFrom} and ${deleteRangeTo}`);
      setDateDeleteConfirmOpen(false);
      setDeleteRangeFrom(''); setDeleteRangeTo(''); setDeleteRangeCount(null);
      refresh();
    }
  };

  // ---------------------------------------------------------------------------
  // runAttribution — hands off to the multi-vendor matcher in SQL
  // (attribute_sale_credits_for_org), which is the same function the sales
  // upload, the receive-sales webhook and the inbound-email import all call.
  //
  // This replaces a ~200 line client-side waterfall that implemented its own
  // rules (VIN -> Stock# -> Phone+Name -> Email+Name -> Email+Phone -> Phone
  // -> Email) and wrote the legacy single-winner columns. Those rules now
  // live in one place, in SQL, so the button and the automated import paths
  // can no longer disagree about what a match is.
  //
  // Idempotent: it only inserts credits that don't already exist, and it
  // rescans every sale, so leads that arrived since the last run
  // retroactively credit older sales.
  // ---------------------------------------------------------------------------
  const runAttribution = async () => {
    if (!activeOrgId) return;
    setMatching(true);
    try {
      const { data, error } = await supabase.rpc('attribute_sale_credits_for_org', { _org_id: activeOrgId });
      if (error) throw error;
      const added = Number(data ?? 0);
      refresh();
      toast.success(
        added > 0
          ? `Matched ${added} new vendor credit(s)`
          : 'No new matches — every sale is already credited',
      );
    } catch (e: any) {
      toast.error('Matching failed: ' + (e.message ?? 'Unknown error'));
    } finally {
      setMatching(false);
    }
  };

  // Exports every sale matching the filters (all pages, not just this one),
  // in the on-screen sort order.
  const exportCsv = async () => {
    if (!activeOrgId) return;
    setExporting(true);
    let all: Sale[];
    let credits: Map<string, SaleCredit[]>;
    try {
      const [saleRows, creditRows] = await Promise.all([
        fetchAll<Sale>((from, to) => applySort(applyFilters(supabase.from('sales').select(SALE_FIELDS))).range(from, to)),
        // The whole dealership's credits in one paged load: an id list for
        // thousands of sales would be too long for a request URL.
        fetchAll<{ sale_id: string; vendor_id: string; matched_on: string; confidence: number }>((from, to) =>
          (supabase as unknown as SupabaseClient).from('sale_attributions')
            .select('sale_id, vendor_id, matched_on, confidence')
            .eq('organization_id', activeOrgId)
            .order('id').range(from, to)),
      ]);
      all = saleRows;
      credits = new Map();
      for (const r of creditRows) {
        const list = credits.get(r.sale_id) ?? [];
        list.push({ vendorId: r.vendor_id, matchedOn: r.matched_on, confidence: r.confidence });
        credits.set(r.sale_id, list);
      }
      for (const list of credits.values()) list.sort((a, b) => b.confidence - a.confidence);
    } catch (e) {
      toast.error('Export failed', { description: (e as Error).message });
      return;
    } finally {
      setExporting(false);
    }
    const rows = all.map(s => ({
      sale_date: s.sale_date ?? '',
      customer_full_name: s.customer_full_name ?? '',
      customer_email: s.customer_email ?? '',
      customer_phone: s.customer_phone ?? '',
      vin: s.vin ?? '',
      vehicle: [s.vehicle_year, s.vehicle_make, s.vehicle_model].filter(Boolean).join(' '),
      stock_number: s.stock_number ?? '',
      sale_price: s.sale_price ?? '',
      front_gross: s.front_gross ?? '',
      back_gross: s.back_gross ?? '',
      total_gross: s.total_gross ?? '',
      salesperson: s.salesperson ?? '',
      source_label: s.source_label ?? '',
      // Multi-vendor credits, mirroring the on-screen column. Semicolon
      // separated because a sale can legitimately be credited to several
      // vendors, which the old single `vendor` column could not express.
      credited_vendors: (credits.get(s.id) ?? [])
        .map(c => vendorMap.get(c.vendorId) ?? 'unknown')
        .join('; '),
      matched_on: (credits.get(s.id) ?? []).map(c => c.matchedOn).join('; '),
    }));
    downloadCsv(`sales-${activeOrg?.name ?? 'export'}-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const fmtCurrency = (n: number | null) =>
    n == null ? '' : n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleDateString() : '');
  const vehicleStr = (s: Sale) =>
    [s.vehicle_year, s.vehicle_make, s.vehicle_model].filter(Boolean).join(' ') || s.vehicle_of_interest || '';

  if (!activeOrgId) {
    return <div className="text-sm text-muted-foreground">Select a dealership to view sales.</div>;
  }

  const filtersActive = !!(search || vinFilter || nameFilter || dateFrom || dateTo) || vendorFilter !== '__all__';
  // Match rate counts sales with at least one credit in sale_attributions,
  // not the old single-winner vendor_id column, across the whole dealership.
  const matchRate = orgTotal > 0 ? Math.round((creditedSales / orgTotal) * 100) : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Sales</h1>
          <p className="text-sm text-muted-foreground">
            {activeOrg?.name} · {totalCount.toLocaleString()} of {orgTotal.toLocaleString()} shown
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={runAttribution} disabled={matching || orgTotal === 0}>
            {matching ? 'Matching…' : 'Match Leads'}
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to="/sales/upload"><Upload className="mr-2 h-4 w-4" /> Upload sales</Link>
          </Button>
          <Button variant="outline" size="sm" onClick={exportCsv} disabled={totalCount === 0 || exporting}>
            <Download className="mr-2 h-4 w-4" /> {exporting ? 'Exporting…' : 'Export CSV'}
          </Button>
          <Button
            variant="outline" size="sm"
            className="text-destructive border-destructive/40 hover:bg-destructive/10"
            onClick={() => { setDeleteRangeFrom(''); setDeleteRangeTo(''); setDeleteRangeCount(null); setDateDeleteOpen(true); }}
            disabled={orgTotal === 0}
          >
            <CalendarX className="mr-2 h-4 w-4" /> Delete by date
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to="/sales/dedup-cleanup">Fix duplicate sales</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link to="/sales/import-logs">Import Logs</Link>
          </Button>
        </div>
      </div>

      {orgTotal > 0 && (
        <div className="flex items-center gap-3 text-sm">
          <span className="rounded-md border border-border bg-muted px-3 py-1.5 font-medium text-foreground">
            {creditedSales.toLocaleString()} of {orgTotal.toLocaleString()} matched
          </span>
          <span className="text-muted-foreground">{matchRate}% match rate</span>
        </div>
      )}

      <Card>
        <CardHeader className="pb-3"><CardTitle className="text-base">Filters</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-3 lg:grid-cols-6">
            <div>
              <Label className="text-xs">Search</Label>
              <div className="relative">
                <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input className="pl-8" placeholder="Anything..." value={search} onChange={e => setSearch(e.target.value)} />
              </div>
            </div>
            <div>
              <Label className="text-xs">Name</Label>
              <Input placeholder="Customer name" value={nameFilter} onChange={e => setNameFilter(e.target.value)} />
            </div>
            <div>
              <Label className="text-xs">VIN</Label>
              <Input placeholder="VIN contains..." value={vinFilter} onChange={e => setVinFilter(e.target.value)} />
            </div>
            <div>
              <Label className="text-xs">Vendor</Label>
              <Select value={vendorFilter} onValueChange={setVendorFilter}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__all__">All vendors</SelectItem>
                  <SelectItem value="__none__">Unassigned</SelectItem>
                  {vendorList.map(v => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs">Sold from</Label>
              <Input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} />
            </div>
            <div>
              <Label className="text-xs">Sold to</Label>
              <Input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} />
            </div>
          </div>
          {filtersActive && (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <X className="mr-1 h-3 w-3" /> Clear filters
            </Button>
          )}
        </CardContent>
      </Card>

      {selected.size > 0 && (
        <div className="flex items-center justify-between rounded-md border border-border bg-muted/50 px-4 py-2">
          <span className="text-sm">{selected.size} selected</span>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())}>Clear</Button>
            <Button variant="destructive" size="sm" onClick={() => setConfirmDelete({ ids: Array.from(selected), label: `${selected.size} sale(s)` })}>
              <Trash2 className="mr-2 h-4 w-4" /> Delete selected
            </Button>
          </div>
        </div>
      )}

      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">All Sales</CardTitle>
            <div className="flex items-center gap-2 text-sm">
              <span className="rounded-md border border-border bg-muted px-2 py-1 font-medium text-foreground">
                {totalCount.toLocaleString()} {totalCount === 1 ? 'record' : 'records'}
              </span>
              {totalCount !== orgTotal && (
                <span className="text-muted-foreground">of {orgTotal.toLocaleString()} total</span>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="[&>div]:max-h-[calc(100vh-380px)] [&>div]:min-h-[300px] [&>div]:overflow-auto">
            <Table className="min-w-[1400px]">
              <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_hsl(var(--border))]">
                <TableRow>
                  <TableHead className="w-10">
                    <Checkbox checked={allOnPageSelected} onCheckedChange={toggleAll} aria-label="Select all" />
                  </TableHead>
                  <SortHeader label="Sale date" k="sale_date" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  <SortHeader label="Customer" k="customer_full_name" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  <SortHeader label="VIN" k="vin" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  <SortHeader label="Vehicle" k="vehicle_make" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  <SortHeader label="Stock #" k="stock_number" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  <SortHeader label="Price" k="sale_price" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} align="right" />
                  <SortHeader label="Total gross" k="total_gross" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} align="right" />
                  <SortHeader label="Salesperson" k="salesperson" sortKey={sortKey} sortDir={sortDir} onClick={toggleSort} />
                  {/* Not sortable: a sale can have several credits, so there is
                      no single value on the Sale row to sort by. Replaces the
                      old Vendor / Status / Lead Match trio, which described
                      the retired single-winner model. */}
                  <TableHead>Credited Vendors</TableHead>
                  <TableHead className="w-28 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow><TableCell colSpan={11} className="text-center text-sm text-muted-foreground">Loading sales...</TableCell></TableRow>
                ) : sales.length === 0 ? (
                  <TableRow><TableCell colSpan={11} className="text-center text-sm text-muted-foreground">
                    {orgTotal === 0 ? 'No sales yet. Upload a sales file to begin.' : 'No sales match your filters.'}
                  </TableCell></TableRow>
                ) : sales.map(sale => (
                  <TableRow key={sale.id} data-state={selected.has(sale.id) ? 'selected' : undefined}>
                    <TableCell>
                      <Checkbox checked={selected.has(sale.id)} onCheckedChange={() => toggleOne(sale.id)} aria-label={`Select sale ${sale.id}`} />
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{fmtDate(sale.sale_date)}</TableCell>
                    <TableCell>
                      <div className="font-medium">{sale.customer_full_name ?? '—'}</div>
                      <div className="text-xs text-muted-foreground">{sale.customer_email ?? sale.customer_phone ?? ''}</div>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{sale.vin ?? '—'}</TableCell>
                    <TableCell>{vehicleStr(sale) || '—'}</TableCell>
                    <TableCell>{sale.stock_number ?? '—'}</TableCell>
                    <TableCell className="text-right">{fmtCurrency(sale.sale_price)}</TableCell>
                    <TableCell className="text-right">{fmtCurrency(sale.total_gross ?? sale.gross_revenue)}</TableCell>
                    <TableCell>{sale.salesperson ?? '—'}</TableCell>
                    <TableCell className="text-sm">
                      {(() => {
                        const list = credits.get(sale.id);
                        if (!list || list.length === 0) return <span className="text-muted-foreground">— No match</span>;
                        return (
                          <div className="space-y-0.5">
                            {list.map(c => (
                              <div key={c.vendorId} className="flex items-center gap-1 whitespace-nowrap">
                                <span className="truncate max-w-[150px] font-medium">{vendorMap.get(c.vendorId) ?? 'unknown'}</span>
                                <Badge variant="outline" className="text-[10px] px-1 py-0">{c.matchedOn}</Badge>
                              </div>
                            ))}
                          </div>
                        );
                      })()}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => openEdit(sale)}>
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive" onClick={() => setConfirmDelete({ ids: [sale.id], label: sale.customer_full_name ?? 'this sale' })}>
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          {totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3">
              <p className="text-xs text-muted-foreground">
                Showing {(page * PAGE_SIZE + 1).toLocaleString()}–{Math.min((page + 1) * PAGE_SIZE, totalCount).toLocaleString()} of {totalCount.toLocaleString()} records
              </p>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0 || loading}>
                  <ChevronLeft className="h-4 w-4" /> Previous
                </Button>
                <span className="text-xs text-muted-foreground">Page {page + 1} of {totalPages}</span>
                <Button variant="outline" size="sm" onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} disabled={page >= totalPages - 1 || loading}>
                  Next <ChevronRight className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Edit dialog ───────────────────────────────────────────────────── */}
      <Dialog open={!!editing} onOpenChange={open => !open && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader><DialogTitle>Edit sale</DialogTitle></DialogHeader>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="md:col-span-2"><Label>Customer name</Label>
              <Input value={form.customer_full_name} onChange={e => setForm({ ...form, customer_full_name: e.target.value })} /></div>
            <div><Label>Email</Label><Input value={form.customer_email} onChange={e => setForm({ ...form, customer_email: e.target.value })} /></div>
            <div><Label>Phone</Label><Input value={form.customer_phone} onChange={e => setForm({ ...form, customer_phone: e.target.value })} /></div>
            <div><Label>VIN</Label><Input value={form.vin} onChange={e => setForm({ ...form, vin: e.target.value })} /></div>
            <div><Label>Stock #</Label><Input value={form.stock_number} onChange={e => setForm({ ...form, stock_number: e.target.value })} /></div>
            <div><Label>Year</Label><Input type="number" value={form.vehicle_year} onChange={e => setForm({ ...form, vehicle_year: e.target.value })} /></div>
            <div><Label>Make</Label><Input value={form.vehicle_make} onChange={e => setForm({ ...form, vehicle_make: e.target.value })} /></div>
            <div><Label>Model</Label><Input value={form.vehicle_model} onChange={e => setForm({ ...form, vehicle_model: e.target.value })} /></div>
            <div><Label>Sale date</Label><Input type="date" value={form.sale_date} onChange={e => setForm({ ...form, sale_date: e.target.value })} /></div>
            <div><Label>Sale price</Label><Input type="number" step="0.01" value={form.sale_price} onChange={e => setForm({ ...form, sale_price: e.target.value })} /></div>
            <div><Label>Front gross</Label><Input type="number" step="0.01" value={form.front_gross} onChange={e => setForm({ ...form, front_gross: e.target.value })} /></div>
            <div><Label>Back gross</Label><Input type="number" step="0.01" value={form.back_gross} onChange={e => setForm({ ...form, back_gross: e.target.value })} /></div>
            <div><Label>Total gross</Label><Input type="number" step="0.01" value={form.total_gross} onChange={e => setForm({ ...form, total_gross: e.target.value })} /></div>
            <div><Label>Salesperson</Label><Input value={form.salesperson} onChange={e => setForm({ ...form, salesperson: e.target.value })} /></div>
            <div><Label>Source</Label><Input value={form.source_label} onChange={e => setForm({ ...form, source_label: e.target.value })} /></div>
            <div>
              <Label>Vendor</Label>
              <Select value={form.vendor_id || NO_VENDOR} onValueChange={v => setForm({ ...form, vendor_id: v === NO_VENDOR ? '' : v })}>
                <SelectTrigger><SelectValue placeholder="— None —" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_VENDOR}>— None —</SelectItem>
                  {vendorList.map(v => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="md:col-span-2"><Label>Notes</Label>
              <Textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
            <Button onClick={saveEdit}>Save changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Row/selection delete confirmation ─────────────────────────────── */}
      <AlertDialog open={!!confirmDelete} onOpenChange={open => !open && setConfirmDelete(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete sale(s)?</AlertDialogTitle>
            <AlertDialogDescription>
              You are about to permanently delete {confirmDelete?.label}. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={doDelete} className="bg-destructive text-destructive-foreground hover:bg-destructive/90">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Date-range delete: pick dates ─────────────────────────────────── */}
      <Dialog open={dateDeleteOpen} onOpenChange={setDateDeleteOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader><DialogTitle>Delete sales by date range</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">
            Permanently delete all sales whose <strong>sale date</strong> falls within the range below.
            You will see a count before confirming.
          </p>
          <div className="grid grid-cols-2 gap-4 pt-2">
            <div><Label>From date</Label><Input type="date" value={deleteRangeFrom} onChange={e => setDeleteRangeFrom(e.target.value)} /></div>
            <div><Label>To date</Label><Input type="date" value={deleteRangeTo} onChange={e => setDeleteRangeTo(e.target.value)} /></div>
          </div>
          <DialogFooter className="pt-2">
            <Button variant="outline" onClick={() => setDateDeleteOpen(false)}>Cancel</Button>
            <Button variant="destructive"
              disabled={!deleteRangeFrom || !deleteRangeTo || deleteRangeFrom > deleteRangeTo}
              onClick={previewDateRangeCount}>
              Preview &amp; confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Date-range delete: final confirmation with count ──────────────── */}
      <AlertDialog open={dateDeleteConfirmOpen} onOpenChange={open => !open && setDateDeleteConfirmOpen(false)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {deleteRangeCount ?? '…'} sales?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete{' '}
              <strong>{deleteRangeCount ?? '…'} sale record{deleteRangeCount !== 1 ? 's' : ''}</strong>{' '}
              with a sale date between <strong>{deleteRangeFrom}</strong> and <strong>{deleteRangeTo}</strong>.
              This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => { setDateDeleteConfirmOpen(false); setDateDeleteOpen(true); }}>Back</AlertDialogCancel>
            <AlertDialogAction onClick={doDateRangeDelete} disabled={deletingByDate}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90">
              {deletingByDate ? 'Deleting…' : `Delete ${deleteRangeCount ?? ''} record${deleteRangeCount !== 1 ? 's' : ''}`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
