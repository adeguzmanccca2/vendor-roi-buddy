import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import {
  TrendingUp, TrendingDown, Minus, DollarSign, ShoppingCart, Target, Download, Pencil, Info,
  ArrowUp, ArrowDown, ArrowUpDown, Calculator,
  FileText,
} from 'lucide-react';
import {
  Tooltip as UITooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { toast } from 'sonner';
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid,
  LineChart, Line, Cell, Legend,
} from 'recharts';
import { ExpandableChartCard } from '@/components/ExpandableChartCard';
import { StatCard } from '@/components/StatCard';
import { downloadCsv } from '@/lib/exportCsv';
import { buildRoasRoiTrend, buildVendorRoiTrend } from '@/lib/dashboardCharts';
import { RoasRoiTrendChart } from '@/components/RoasRoiTrendChart';
import { useAvgGrossByMonth } from '@/hooks/useAvgGrossByMonth';
import { resolveLeadCount, type ManualLeadCountBreakdown } from '@/lib/manualLeadCounts';
import { formatCompactMoney } from '@/lib/utils';
import { avgGrossForSale } from '@/lib/avgGross';
import { costUntil, costsInMonth, fetchLastLeadDates, monthKeysBetween, paidShareOfSale } from '@/lib/vendorCost';
import { AvgGrossDialog } from '@/components/AvgGrossDialog';
import { fetchAll } from '@/lib/fetchAll';
import type { SupabaseClient } from '@supabase/supabase-js';

// cost_until: last month the cost counts (null = no end) -- see vendorCost.ts.
interface Vendor { id: string; name: string; monthly_cost: number | null; is_active: boolean; cost_until?: string | null }
interface SaleRow {
  id: string; vendor_id: string | null; lead_id: string | null;
  customer_full_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  normalized_email: string | null;
  normalized_phone: string | null;
  organization_id: string;
  sale_date: string | null;
  sale_price: number | null;
  attribution_status: string; attribution_confidence: number | null;
  manual_override: boolean;
  vehicle_year: number | null; vehicle_make: string | null; vehicle_model: string | null;
  stock_number: string | null; deal_number: string | null;
  vin: string | null;
}
interface LeadRow {
  id: string;
  vendor_id: string | null;
  lead_date: string | null;
  created_at: string;
  customer_full_name: string | null;
  customer_email: string | null;
  customer_phone: string | null;
  vehicle_year: number | null;
  vehicle_make: string | null;
  vehicle_model: string | null;
  vin: string | null;
  stock_number: string | null;
  source_label: string | null;
  lead_status: string;
}

function saleRevenue(s: { sale_price?: number | null }): number {
  return Number(s.sale_price ?? 0);
}

interface VendorPerf {
  vendor: Vendor | null;
  vendorName: string;
  leads: number;
  sales: number;
  revenue: number;
  profit: number;
  // Whole number of sales this vendor is credited on, and how many of those
  // are shared with other vendors (sales above is the split share).
  salesCredited: number;
  salesShared: number;
  cost: number;
  cpl: number;
  cpa: number;
  closeRate: number;
  roi: number;
  // Same formula as roi, on profit (avg gross x sales) instead of total sales.
  profitRoi: number;
  category: 'CUT' | 'OPTIMIZE' | 'SCALE' | 'NONE';
}

type PerfSortKey = 'vendorName' | 'leads' | 'sales' | 'closeRate' | 'cost' | 'cpl' | 'cpa' | 'revenue' | 'profit' | 'roi' | 'profitRoi' | 'category';

// Action column sorts by recommendation strength, not alphabetically.
const CATEGORY_RANK: Record<VendorPerf['category'], number> = { SCALE: 3, OPTIMIZE: 2, CUT: 1, NONE: 0 };

// Value a column sorts on, or null when the cell renders as "—" (no cost, or
// nothing to divide by). Nulls always sink to the bottom in either direction
// so the table doesn't lead with blank rows.
function perfSortValue(r: VendorPerf, k: PerfSortKey): number | string | null {
  switch (k) {
    case 'vendorName': return r.vendorName.toLowerCase();
    case 'category': return CATEGORY_RANK[r.category];
    case 'cost': return r.cost > 0 ? r.cost : null;
    case 'cpl': return r.cpl > 0 ? r.cpl : null;
    case 'cpa': return r.cpa > 0 ? r.cpa : null;
    case 'roi': return r.cost > 0 ? r.roi : null;
    case 'profitRoi': return r.cost > 0 ? r.profitRoi : null;
    default: return r[k];
  }
}

function PerfSortHeader({
  label, k, sortKey, sortDir, onClick, align = 'right', children,
}: {
  label: string; k: PerfSortKey; sortKey: PerfSortKey; sortDir: 'asc' | 'desc';
  onClick: (k: PerfSortKey) => void; align?: 'left' | 'right' | 'center'; children?: React.ReactNode;
}) {
  const active = sortKey === k;
  const Icon = !active ? ArrowUpDown : sortDir === 'asc' ? ArrowUp : ArrowDown;
  const [textAlign, justify] =
    align === 'right' ? ['text-right', 'justify-end']
    : align === 'center' ? ['text-center', 'justify-center']
    : ['text-left', 'justify-start'];
  return (
    <th className={`px-4 py-2 ${textAlign}`} aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <span className={`inline-flex items-center gap-1 ${justify}`}>
        <button type="button" onClick={() => onClick(k)}
          className={`inline-flex items-center gap-1 uppercase hover:text-foreground ${active ? 'text-foreground' : ''}`}>
          {label}<Icon className="h-3 w-3" />
        </button>
        {children}
      </span>
    </th>
  );
}

function classify(roi: number, cost: number): VendorPerf['category'] {
  if (cost <= 0) return 'NONE';
  if (roi < 0) return 'CUT';
  if (roi <= 1) return 'OPTIMIZE';
  return 'SCALE';
}

const fmtMoney = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const fmtPct = (n: number) => `${(n * 100).toFixed(1)}%`;
// Sales counts can be fractional when a shared sale is split between vendors.
const fmtCount = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

// m:YYYY-MM (single month) | q:YYYY-Q# (quarter) | c:YYYY-MM:YYYY-MM (custom, inclusive)
type Period = `m:${string}` | `q:${string}` | `c:${string}`;

function currentMonthPeriod(): Period {
  const d = new Date();
  return `m:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function parseYm(ym: string): { y: number; m: number } {
  const [y, m] = ym.split('-').map(Number);
  return { y, m };
}

function periodRange(p: Period): { start: string | null; end: string | null } {
  if (p.startsWith('m:')) {
    const { y, m } = parseYm(p.slice(2));
    return {
      start: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
      end:   new Date(Date.UTC(y, m, 1)).toISOString(),
    };
  }
  if (p.startsWith('q:')) {
    const [yearStr, qStr] = p.slice(2).split('-Q');
    const y = Number(yearStr);
    const startMonth = (Number(qStr) - 1) * 3; // 0-indexed: Q1->0, Q2->3, Q3->6, Q4->9
    return {
      start: new Date(Date.UTC(y, startMonth, 1)).toISOString(),
      end:   new Date(Date.UTC(y, startMonth + 3, 1)).toISOString(),
    };
  }
  if (p.startsWith('c:')) {
    const [fromYm, toYm] = p.slice(2).split(':');
    const from = parseYm(fromYm);
    const to = parseYm(toYm);
    return {
      start: new Date(Date.UTC(from.y, from.m - 1, 1)).toISOString(),
      end:   new Date(Date.UTC(to.y, to.m, 1)).toISOString(), // first day AFTER the end month (inclusive)
    };
  }
  return { start: null, end: null };
}

// Whole months in the window — drives cost = monthly_cost * months.
function periodMonths(p: Period): number {
  if (p.startsWith('q:')) return 3;
  if (p.startsWith('c:')) {
    const [fromYm, toYm] = p.slice(2).split(':');
    const from = parseYm(fromYm);
    const to = parseYm(toYm);
    return Math.max(1, (to.y - from.y) * 12 + (to.m - from.m) + 1);
  }
  return 1;
}

// YYYY-MM for every month the period covers, plus the last 12 months, newest
// first -- the months offered in the Avg Gross dialog.
function avgGrossMonths(p: Period): string[] {
  const out = new Set<string>();
  const { start, end } = periodRange(p);
  if (start && end) {
    const d = new Date(start);
    const stop = new Date(end);
    while (d < stop) {
      out.add(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
  }
  const now = new Date();
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.add(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return [...out].sort().reverse();
}

function periodLabel(p: Period): string {
  const fmtYm = (ym: string) => {
    const { y, m } = parseYm(ym);
    return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  };
  if (p.startsWith('m:')) return fmtYm(p.slice(2));
  if (p.startsWith('q:')) {
    const [y, q] = p.slice(2).split('-Q');
    return `Q${q} ${y}`;
  }
  if (p.startsWith('c:')) {
    const [fromYm, toYm] = p.slice(2).split(':');
    return `${fmtYm(fromYm)} – ${fmtYm(toYm)}`;
  }
  return '';
}

function monthOptions(count = 24): { value: `m:${string}`; label: string }[] {
  const now = new Date();
  const out: { value: `m:${string}`; label: string }[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const value = `m:${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` as const;
    const label = d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    out.push({ value, label });
  }
  return out;
}

// Bare "YYYY-MM" (no "m:" prefix) for the custom-range From/To selects —
// customFrom/customTo are stored unprefixed and combined into "c:<from>:<to>"
// by applyCustomRange, so this must not reuse monthOptions()'s "m:" values.
function bareMonthOptions(count = 36): { value: string; label: string }[] {
  const now = new Date();
  const out: { value: string; label: string }[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const label = d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
    out.push({ value, label });
  }
  return out;
}

function quarterOptions(count = 8): { value: `q:${string}`; label: string }[] {
  const now = new Date();
  let y = now.getFullYear();
  let q = Math.floor(now.getMonth() / 3) + 1; // 1-4
  const out: { value: `q:${string}`; label: string }[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ value: `q:${y}-Q${q}` as const, label: `Q${q} ${y}` });
    q -= 1;
    if (q === 0) { q = 4; y -= 1; }
  }
  return out;
}

// Y-axis for the ROI charts.
//
// WHY compute domain AND ticks by hand: passing only `domain` is not enough --
// Recharts runs its own "nice tick" pass afterwards and widens the range back
// out to make the intervals round (which is how a -100% floor became a -1500%
// axis). Supplying explicit `ticks` leaves it nothing to recalculate.
//
// ROI is (revenue - cost) / cost and revenue is never negative, so -100% is
// the mathematical floor. The axis therefore starts at 0 whenever nothing is
// negative, and otherwise descends only as far as the data actually goes.
function niceStep(v: number): number {
  if (v <= 0) return 1;
  const base = Math.pow(10, Math.floor(Math.log10(v)));
  const frac = v / base;
  const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return mult * base;
}

function buildRoiAxis(values: number[]): { domain: [number, number]; ticks: number[] } {
  const finite = values.filter(v => Number.isFinite(v));
  if (finite.length === 0) return { domain: [0, 100], ticks: [0, 50, 100] };

  const rawMax = Math.max(0, ...finite);
  const rawMin = Math.min(0, ...finite);

  const step = niceStep(Math.max(rawMax, 1) / 5);
  const max = Math.max(Math.ceil(rawMax / step) * step, step);
  const min = rawMin >= 0 ? 0 : Math.max(-100, Math.floor(rawMin / 25) * 25);

  const ticks: number[] = [];
  if (min < 0) ticks.push(min);
  for (let t = 0; t <= max + step / 2; t += step) ticks.push(Math.round(t));
  return { domain: [min, max], ticks };
}

const CAT_COLOR: Record<VendorPerf['category'], string> = {
  CUT: 'hsl(var(--destructive))',
  OPTIMIZE: 'hsl(var(--muted-foreground))',
  SCALE: 'hsl(142 71% 45%)',
  NONE: 'hsl(var(--border))',
};

export default function AttributionPage() {
  const { activeOrgId, activeOrg } = useActiveOrg();
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [leadCounts, setLeadCounts] = useState<Record<string, number>>({});
  const [unattributedLeads, setUnattributedLeads] = useState<number>(0);
  const [sales, setSales] = useState<SaleRow[]>([]);
  const [trendSales, setTrendSales] = useState<{ sale_date: string | null; sale_price: number | null }[]>([]);
  const [trendSalesFull, setTrendSalesFull] = useState<SaleRow[]>([]);
  const [trendLeads, setTrendLeads] = useState<LeadRow[]>([]);
  const [leadDatesById, setLeadDatesById] = useState<Record<string, string>>({});
  // sale_id -> vendor_ids credited, straight from sale_attributions. This page
  // used to re-derive matches on every render with its own rules, which could
  // disagree with what the matcher actually recorded; now it just reads them.
  const [saleCredits, setSaleCredits] = useState<Map<string, string[]>>(new Map());
  const [loading, setLoading] = useState(true);
  // Download report: lay the page out at a fixed page width (so the charts
  // redraw to fit), in light colors, then open the browser's print dialog,
  // where "Save as PDF" makes the file for the client.
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    const root = document.documentElement;
    const wasDark = root.classList.contains('dark');
    root.classList.remove('dark');
    const done = () => setPrinting(false);
    window.addEventListener('afterprint', done);
    // Give the charts time to redraw at the new width.
    const t = window.setTimeout(() => window.print(), 600);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('afterprint', done);
      if (wasDark) root.classList.add('dark');
    };
  }, [printing]);
  const [period, setPeriod] = useState<Period>(currentMonthPeriod());
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [vendorSalesView, setVendorSalesView] = useState<{ id: string | null; name: string } | null>(null);
  const [vendorLeadsView, setVendorLeadsView] = useState<{ id: string | null; name: string } | null>(null);
  const [leads, setLeads] = useState<LeadRow[]>([]);
  const [manualLeadCounts, setManualLeadCounts] = useState<Record<string, ManualLeadCountBreakdown>>({});
  // YYYY-MM -> avg gross per vehicle; only months someone has edited.
  const [avgGrossByMonth, setAvgGrossByMonth] = useAvgGrossByMonth(activeOrgId);
  const [avgGrossOpen, setAvgGrossOpen] = useState(false);

  const load = async () => {
    if (!activeOrgId) return;
    setLoading(true);
    try {
      const { start: sinceIso, end: untilIso } = periodRange(period);
      const trendSinceIso = new Date(new Date().getFullYear(), new Date().getMonth() - 11, 1).toISOString();

      // Every list below can pass Supabase's per-request row cap (Max rows),
      // which silently drops the rest, so each goes through fetchAll and pages
      // until everything is loaded (lib/fetchAll.ts). Each paged query ends
      // its ordering on the unique id so pages never overlap or skip rows.
      // A failed page throws to the catch below rather than leaving partial
      // totals on screen.
      const vQ = supabase.from('vendors').select('id, name, monthly_cost, is_active')
        .eq('organization_id', activeOrgId).order('name');

      const LEAD_FIELDS = 'id, vendor_id, lead_date, created_at, customer_full_name, customer_email, customer_phone, vehicle_year, vehicle_make, vehicle_model, vin, stock_number, source_label, lead_status';
      const SALE_FIELDS = 'id, vendor_id, lead_id, customer_full_name, customer_email, customer_phone, normalized_email, normalized_phone, organization_id, sale_date, sale_price, attribution_status, attribution_confidence, manual_override, vehicle_year, vehicle_make, vehicle_model, stock_number, deal_number, vin';

      // Leads in the selected period, newest first.
      const lQ = fetchAll<LeadRow>((from, to) => {
        let q = supabase.from('leads').select(LEAD_FIELDS).eq('organization_id', activeOrgId);
        if (sinceIso && untilIso) {
          q = q.or(
            `and(lead_date.gte.${sinceIso},lead_date.lt.${untilIso}),` +
            `and(lead_date.is.null,created_at.gte.${sinceIso},created_at.lt.${untilIso})`,
          );
        }
        return q.order('lead_date', { ascending: false }).order('id').range(from, to);
      });

      // Sales in the selected period, newest first.
      const sQ = fetchAll<SaleRow>((from, to) => {
        let q = supabase.from('sales').select(SALE_FIELDS).eq('organization_id', activeOrgId);
        if (sinceIso) q = q.gte('sale_date', sinceIso);
        if (untilIso) q = q.lt('sale_date', untilIso);
        return q.order('sale_date', { ascending: false }).order('id').range(from, to);
      });

      // Last 12 months of sales for the trend charts. One load serves both
      // trend lists (the sale_date/sale_price one used to be a second,
      // identical request).
      const tSQ = fetchAll<SaleRow>((from, to) => supabase.from('sales').select(SALE_FIELDS)
        .eq('organization_id', activeOrgId)
        .gte('sale_date', trendSinceIso)
        .order('id')
        .range(from, to));

      const tLQ = fetchAll<LeadRow>((from, to) => supabase.from('leads').select(LEAD_FIELDS)
        .eq('organization_id', activeOrgId)
        .gte('lead_date', trendSinceIso)
        .order('id')
        .range(from, to));

      // Lightweight, unscoped by period/date — used only to look up "when was
      // the matching lead" for a sale in the "Sales attributed to X" dialogs,
      // via the sale's own lead_id, regardless of the selected window.
      const aldQ = fetchAll<{ id: string; lead_date: string | null }>((from, to) => supabase.from('leads')
        .select('id, lead_date')
        .eq('organization_id', activeOrgId)
        .order('id')
        .range(from, to));

      // Stored vendor credits. Fetched for the whole org rather than the
      // selected period because the 12-month trend chart needs them too, and
      // one row per (sale, vendor) is small enough that a single fetch beats
      // two overlapping ones.
      // Untyped client: sale_attributions is missing from the stale types.ts.
      const caQ = fetchAll<{ sale_id: string; vendor_id: string }>((from, to) => (supabase as unknown as SupabaseClient).from('sale_attributions')
        .select('sale_id, vendor_id')
        .eq('organization_id', activeOrgId)
        .order('id')
        .range(from, to));

      const [
        { data: vData, error: vErr },
        lData,
        sData,
        tSData,
        tLData,
        aldData,
        caData,
      ] = await Promise.all([vQ, lQ, sQ, tSQ, tLQ, aldQ, caQ]);
      const tData = tSData;

      if (vErr) toast.error('Failed to load vendors: ' + vErr.message);

      const creditMap = new Map<string, string[]>();
      for (const r of caData) {
        const list = creditMap.get(r.sale_id) ?? [];
        list.push(r.vendor_id);
        creditMap.set(r.sale_id, list);
      }
      setSaleCredits(creditMap);

      // A deactivated vendor's cost counts only through the month of its last
      // lead (vendorCost.ts) -- in the Cost card, Overall ROI and the ROI
      // charts. Its leads and credited sales always count.
      const vendorRows = (vData ?? []) as Vendor[];
      const lastLeadDates = await fetchLastLeadDates(
        supabase, activeOrgId, vendorRows.filter(v => v.is_active === false).map(v => v.id),
      );
      setVendors(vendorRows.map(v => ({ ...v, cost_until: costUntil(v.is_active, lastLeadDates[v.id]) })));
      const leadRows = (lData ?? []) as LeadRow[];
      setLeads(leadRows);
      const counts: Record<string, number> = {};
      let unassigned = 0;
      for (const l of leadRows) {
        if (!l.vendor_id) { unassigned++; continue; }
        counts[l.vendor_id] = (counts[l.vendor_id] ?? 0) + 1;
      }
      setLeadCounts(counts);
      setUnattributedLeads(unassigned);
      setSales((sData ?? []) as SaleRow[]);
      setTrendSales((tData ?? []) as any);
      setTrendSalesFull((tSData ?? []) as SaleRow[]);
      setTrendLeads((tLData ?? []) as LeadRow[]);
      const byId: Record<string, string> = {};
      for (const r of (aldData ?? []) as { id: string; lead_date: string | null }[]) {
        if (r.lead_date) byId[r.id] = r.lead_date;
      }
      setLeadDatesById(byId);
    } catch (e: any) {
      toast.error('Failed to load attribution data: ' + (e.message ?? 'Unknown error'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); /* eslint-disable-next-line */ }, [activeOrgId, period]);

  // Default the month picker to whichever month most recently had leads or
  // sales data — otherwise the page defaults to the current calendar month
  // and looks empty until this month's data has actually been imported.
  // Matches on lead_date/sale_date (falling back to created_at only when
  // those are null) since that's what the period filter below actually
  // queries on — using created_at (upload time) here could pick a month
  // that still renders empty if the imported rows carry an older date.
  // Runs once per org; doesn't fight with the user manually changing the
  // period afterward.
  const defaultPeriodOrgRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeOrgId || defaultPeriodOrgRef.current === activeOrgId) return;
    defaultPeriodOrgRef.current = activeOrgId;
    (async () => {
      const [{ data: lastLead, error: leadErr }, { data: lastSale, error: saleErr }] = await Promise.all([
        supabase.from('leads').select('lead_date, created_at').eq('organization_id', activeOrgId)
          .order('lead_date', { ascending: false, nullsFirst: false }).limit(1),
        supabase.from('sales').select('sale_date, created_at').eq('organization_id', activeOrgId)
          .order('sale_date', { ascending: false, nullsFirst: false }).limit(1),
      ]);
      if (leadErr || saleErr) {
        console.error('Failed to resolve default attribution period', leadErr ?? saleErr);
        return;
      }
      const candidates = [
        lastLead?.[0]?.lead_date ?? lastLead?.[0]?.created_at,
        lastSale?.[0]?.sale_date ?? lastSale?.[0]?.created_at,
      ].filter(Boolean) as string[];
      if (candidates.length === 0) return;
      const latest = new Date(candidates.reduce((a, b) => (a > b ? a : b)));
      setPeriod(`m:${latest.getFullYear()}-${String(latest.getMonth() + 1).padStart(2, '0')}`);
    })();
  }, [activeOrgId]);

  // Manual lead counts (parts/service) are edited on the Leads page; this page
  // only reads them, keyed by org, to fold into lead/CPL calculations below.
  useEffect(() => {
    if (!activeOrgId) return;
    const saved = window.localStorage.getItem(`attribution-manual-leads-${activeOrgId}`);
    if (!saved) return;
    try {
      const parsed = JSON.parse(saved) as Record<string, ManualLeadCountBreakdown>;
      setManualLeadCounts(parsed);
    } catch {
      window.localStorage.removeItem(`attribution-manual-leads-${activeOrgId}`);
    }
  }, [activeOrgId]);

  const months = periodMonths(period);
  // The period's UTC months, for vendors whose cost stops partway.
  const periodMonthKeys = useMemo(() => {
    const { start, end } = periodRange(period);
    return start && end ? monthKeysBetween(new Date(start), new Date(end)) : [];
  }, [period]);

  const perf: VendorPerf[] = useMemo(() => {
    const knownVendorIds = new Set(vendors.map(v => v.id));

    const byVendor = new Map<string | null, { revenue: number; profit: number; sales: number; credited: number; shared: number }>();

    const credit = (vendorId: string | null, sale: SaleRow, share: number) => {
      const key = vendorId && knownVendorIds.has(vendorId) ? vendorId : null;
      const cur = byVendor.get(key) ?? { revenue: 0, profit: 0, sales: 0, credited: 0, shared: 0 };
      // Profit = avg gross per vehicle x attributed sales, using the avg
      // gross of the month each sale closed.
      cur.revenue += saleRevenue(sale) * share;
      cur.profit += avgGrossForSale(sale.sale_date, avgGrossByMonth) * share;
      cur.sales += share;
      cur.credited += 1;
      if (share < 1) cur.shared += 1;
      byVendor.set(key, cur);
    };

    // Credits come from sale_attributions, written by the one matcher that
    // every import path shares. A sale credited to several vendors is SPLIT
    // equally between them (vehicle, total sales and profit), so the vendor rows plus
    // Unassigned add up exactly to the totals on the cards above.
    for (const s of sales) {
      const matches = (saleCredits.get(s.id) ?? []).filter(id => knownVendorIds.has(id));

      if (matches.length > 0) {
        for (const vid of matches) credit(vid, s, 1 / matches.length);
        continue;
      }

      credit(null, s, 1);
    }

    const costMonths = (v: Vendor) => (periodMonthKeys.length > 0
      ? periodMonthKeys.filter(k => costsInMonth(v.cost_until, k)).length
      : (v.cost_until ? 0 : months));
    // Deactivated vendors only get a row when they cost, or have leads or
    // sales, in this period.
    const rows: VendorPerf[] = vendors.filter(v => v.is_active !== false || costMonths(v) > 0
      || byVendor.has(v.id) || resolveLeadCount({ vendorId: v.id, manualLeadCounts, fallbackLeadCount: leadCounts[v.id] ?? 0 }) > 0,
    ).map(v => {
      const agg = byVendor.get(v.id) ?? { revenue: 0, profit: 0, sales: 0, credited: 0, shared: 0 };
      const leads = resolveLeadCount({
        vendorId: v.id,
        manualLeadCounts,
        fallbackLeadCount: leadCounts[v.id] ?? 0,
      });
      const cost = Number(v.monthly_cost ?? 0) * costMonths(v);
      const cpl = leads > 0 ? cost / leads : 0;
      const cpa = agg.sales > 0 ? cost / agg.sales : 0;
      const closeRate = leads > 0 ? agg.sales / leads : 0;
      const roi = cost > 0 ? (agg.revenue - cost) / cost : 0;
      const profitRoi = cost > 0 ? (agg.profit - cost) / cost : 0;
      return {
        vendor: v, vendorName: v.name, leads, sales: agg.sales, revenue: agg.revenue,
        profit: agg.profit,
        salesCredited: agg.credited, salesShared: agg.shared,
        cost, cpl, cpa, closeRate, roi, profitRoi, category: classify(profitRoi, cost),
      };
    });

    const unassignedAgg = byVendor.get(null);
    if (unassignedAgg || unattributedLeads > 0) {
      rows.push({
        vendor: null, vendorName: 'Unassigned',
        leads: unattributedLeads,
        sales: unassignedAgg?.sales ?? 0,
        revenue: unassignedAgg?.revenue ?? 0,
        profit: unassignedAgg?.profit ?? 0,
        salesCredited: unassignedAgg?.credited ?? 0, salesShared: 0,
        cost: 0, cpl: 0, cpa: 0,
        closeRate: unattributedLeads > 0 ? (unassignedAgg?.sales ?? 0) / unattributedLeads : 0,
        roi: 0, profitRoi: 0, category: 'NONE',
      });
    }
    return rows.sort((a, b) => b.profit - a.profit);
  }, [vendors, sales, saleCredits, leadCounts, unattributedLeads, months, periodMonthKeys, manualLeadCounts, avgGrossByMonth]);

  // Profit = avg gross per vehicle for the month each sale closed x sales;
  // total sales (net) is kept alongside for the card's secondary line.
  const totals = useMemo(() => {
    const profitOf = (s: SaleRow) => avgGrossForSale(s.sale_date, avgGrossByMonth);
    const netRevenue = sales.reduce((a, s) => a + saleRevenue(s), 0);
    const profit = sales.reduce((a, s) => a + profitOf(s), 0);
    // Overall ROI compares vendor cost with the profit of PAID vendors' share
    // of each sale -- Unassigned sales and free sources (no monthly cost)
    // earned nothing on the spend. Equals the Profit of the table rows that
    // have a cost.
    const vendorsById = new Map(vendors.map(v => [v.id, v]));
    let paidSales = 0;
    let attributedProfit = 0;
    for (const s of sales) {
      const share = paidShareOfSale(saleCredits.get(s.id), vendorsById);
      paidSales += share;
      attributedProfit += profitOf(s) * share;
    }
    const salesCount = sales.length;
    const cost = perf.reduce((a, r) => a + r.cost, 0);
    const leads = perf.reduce((a, r) => a + r.leads, 0);
    return {
      profit,
      netRevenue,
      sales: salesCount,
      cost,
      leads,
      attributedProfit,
      paidSales,
      roi: cost > 0 ? (attributedProfit - cost) / cost : 0,
    };
  }, [sales, perf, vendors, saleCredits, avgGrossByMonth]);

  const roasRoiTrend = useMemo(() => buildRoasRoiTrend({
    sales: trendSalesFull,
    vendors,
    creditsBySaleId: saleCredits,
    avgGrossByMonth,
  }), [trendSalesFull, vendors, saleCredits, avgGrossByMonth]);

  // Table and export follow the user's column sort (default: sales, high to
  // low; revenue breaks ties). `perf` itself stays revenue-ordered because
  // the ROI chart takes its top 10.
  const [perfSortKey, setPerfSortKey] = useState<PerfSortKey>('sales');
  const [perfSortDir, setPerfSortDir] = useState<'asc' | 'desc'>('desc');
  const togglePerfSort = (k: PerfSortKey) => {
    if (perfSortKey === k) setPerfSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    // Names start A→Z; numbers start high→low, the more useful first view.
    else { setPerfSortKey(k); setPerfSortDir(k === 'vendorName' ? 'asc' : 'desc'); }
  };
  const perfSorted = useMemo(() => {
    const dir = perfSortDir === 'asc' ? 1 : -1;
    return [...perf].sort((a, b) => {
      const av = perfSortValue(a, perfSortKey);
      const bv = perfSortValue(b, perfSortKey);
      if (av !== bv) {
        if (av === null) return 1;
        if (bv === null) return -1;
        return (av < bv ? -1 : 1) * dir;
      }
      return b.profit - a.profit || a.vendorName.localeCompare(b.vendorName);
    });
  }, [perf, perfSortKey, perfSortDir]);

  const roiChart = useMemo(() =>
    perf.filter(p => p.cost > 0).slice(0, 10).map(p => ({
      name: p.vendorName.length > 14 ? p.vendorName.slice(0, 14) + '…' : p.vendorName,
      roi: Math.round(p.profitRoi * 100),
      category: p.category,
    })), [perf]);

  const roiBarAxis = useMemo(() => buildRoiAxis(roiChart.map(d => d.roi)), [roiChart]);

  const roiTrend = useMemo(() => buildVendorRoiTrend({
    sales: trendSalesFull,
    vendors,
    creditsBySaleId: saleCredits,
    months: 12,
    avgGrossByMonth,
  }), [trendSalesFull, vendors, saleCredits, avgGrossByMonth]);

  // Trend points are { month, 'vendor:<id>': number, ... } — pull every
  // numeric series value out so the axis covers all vendor lines at once.
  const roiTrendAxis = useMemo(() => {
    const values: number[] = [];
    for (const point of roiTrend.data) {
      for (const series of roiTrend.series) {
        const v = point[series.key];
        if (typeof v === 'number') values.push(v);
      }
    }
    return buildRoiAxis(values);
  }, [roiTrend]);

  const exportVendorRoi = () => {
    const rows = perfSorted.map(p => ({
      vendor: p.vendorName,
      leads: p.leads,
      sales: p.sales,
      close_rate_pct: (p.closeRate * 100).toFixed(2),
      cost: p.cost.toFixed(2),
      cpl: p.cpl.toFixed(2),
      cpa: p.cpa.toFixed(2),
      net_revenue: p.revenue.toFixed(2),
      profit: p.profit.toFixed(2),
      roas_pct: p.cost > 0 ? (p.roi * 100).toFixed(2) : '',
      roi_pct: p.cost > 0 ? (p.profitRoi * 100).toFixed(2) : '',
      category: p.category,
    }));
    downloadCsv(`vendor-roi-${period.replace(/:/g, '-')}-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const exportSales = () => {
    const vendorMap = new Map(vendors.map(v => [v.id, v.name]));
    const rows = sales.map(s => ({
      sale_date: s.sale_date ?? '',
      customer: s.customer_full_name ?? '',
      email: s.customer_email ?? '',
      phone: s.customer_phone ?? '',
      vehicle: [s.vehicle_year, s.vehicle_make, s.vehicle_model].filter(Boolean).join(' '),
      stock_number: s.stock_number ?? '',
      deal_number: s.deal_number ?? '',
      gross: saleRevenue(s).toFixed(2),
      vendor: s.vendor_id ? vendorMap.get(s.vendor_id) ?? '' : '',
      attribution: s.attribution_status,
      confidence: s.attribution_confidence ?? '',
      manual_override: s.manual_override ? 'yes' : 'no',
    }));
    downloadCsv(`sales-${period.replace(/:/g, '-')}-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const applyCustomRange = () => {
    if (!customFrom || !customTo) return;
    const from = customFrom <= customTo ? customFrom : customTo;
    const to = customFrom <= customTo ? customTo : customFrom;
    setPeriod(`c:${from}:${to}`);
  };

  const isCustom = period.startsWith('c:');
  const avgGrossMonthList = useMemo(() => avgGrossMonths(period), [period]);

  // Same source as the vendor table: a sale counts as matched when
  // sale_attributions credits it to at least one current vendor (the old
  // lead_id/vendor_id columns are frozen legacy data and disagree with it).
  const knownVendorIdSet = new Set(vendors.map(v => v.id));
  const matchedSales = sales.filter(s => (saleCredits.get(s.id) ?? []).some(id => knownVendorIdSet.has(id))).length;
  const matchRate = sales.length > 0 ? matchedSales / sales.length : 0;

  if (!activeOrgId) return <p className="text-sm text-muted-foreground">Select a dealership first.</p>;

  return (
    <div className={printing ? 'mx-auto w-[980px] space-y-4' : 'space-y-6'}>
      {/* Report heading: only on the printed copy. */}
      <div className={printing ? 'border-b pb-2' : 'hidden'}>
        <h1 className="text-2xl font-bold text-foreground">{activeOrg?.name} — Vendor attribution report</h1>
        <p className="text-sm text-muted-foreground">
          {periodLabel(period)} · prepared {new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
        </p>
      </div>
      <div className={printing ? 'hidden' : 'flex flex-wrap items-end justify-between gap-3'}>
        <div>
          <h1 className="text-2xl font-bold text-foreground">Attribution</h1>
          <p className="text-sm text-muted-foreground">
            {activeOrg?.name} — showing <span className="font-medium text-foreground">{periodLabel(period)}</span>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select value={isCustom ? '' : period} onValueChange={v => setPeriod(v as Period)}>
            <SelectTrigger className="w-48"><SelectValue placeholder={isCustom ? periodLabel(period) : undefined} /></SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectLabel>Quarter</SelectLabel>
                {quarterOptions(8).map(q => (
                  <SelectItem key={q.value} value={q.value}>{q.label}</SelectItem>
                ))}
              </SelectGroup>
              <SelectGroup>
                <SelectLabel>Month</SelectLabel>
                {monthOptions(36).map(m => (
                  <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>

          {/* Custom range: pick a beginning and end month, then Apply.
              Two Selects rather than native <input type="month"> — that
              renders inconsistently across browsers (stretched placeholder
              dashes, misaligned calendar icon) and doesn't match the rest of
              this toolbar, which already uses Select for the main period
              picker. */}
          <div className="flex items-center gap-1">
            <Select value={customFrom} onValueChange={setCustomFrom}>
              <SelectTrigger className="w-32 text-xs" title="From month"><SelectValue placeholder="From" /></SelectTrigger>
              <SelectContent>
                {bareMonthOptions(36).map(m => (
                  <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground">to</span>
            <Select value={customTo} onValueChange={setCustomTo}>
              <SelectTrigger className="w-32 text-xs" title="To month"><SelectValue placeholder="To" /></SelectTrigger>
              <SelectContent>
                {bareMonthOptions(36).map(m => (
                  <SelectItem key={m.value} value={m.value}>{m.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" onClick={applyCustomRange} disabled={!customFrom || !customTo}>
              Apply
            </Button>
          </div>

          <Button variant="outline" onClick={() => setAvgGrossOpen(true)}>
            <Calculator className="mr-1 h-4 w-4" /> Avg Gross
          </Button>
          <Button onClick={() => setPrinting(true)} disabled={loading || printing}
            title="Opens the print dialog: choose Save as PDF">
            <FileText className="mr-1 h-4 w-4" /> Download report
          </Button>
          <Button variant="outline" onClick={exportVendorRoi}>
            <Download className="mr-1 h-4 w-4" /> Vendor ROI
          </Button>
          <Button variant="outline" onClick={exportSales}>
            <Download className="mr-1 h-4 w-4" /> Sales
          </Button>
          <Button variant="outline" asChild>
            <Link to="/attribution/fix">
              <Pencil className="mr-1 h-4 w-4" /> Fix Attribution
            </Link>
          </Button>
        </div>
      </div>

      <div className={printing ? 'grid grid-cols-4 gap-3' : 'grid grid-cols-2 gap-4 lg:grid-cols-4'}>
        <StatCard
          accent="amber"
          icon={DollarSign}
          label="Profit"
          value={fmtMoney(totals.profit)}
          secondary={{ label: 'Total Sales', value: fmtMoney(totals.netRevenue) }}
          info={<>
            <p className="font-semibold">Profit &amp; Total Sales, {periodLabel(period)}</p>
            <p><b>Profit</b> = each sale × the average gross for the month it sold (Avg Gross button; $4,000 when
              not set). All {totals.sales} sales, matched to a vendor or not.</p>
            <p><b>Total Sales</b> = the sum of sale prices.</p>
          </>}
        />
        <StatCard
          accent="orange"
          icon={ShoppingCart}
          label="Sales"
          value={String(totals.sales)}
          secondary={{ label: 'Leads', value: String(totals.leads) }}
          info={<>
            <p className="font-semibold">Sales &amp; Leads, {periodLabel(period)}</p>
            <p><b>Sales</b>: every sale dated in the period.</p>
            <p><b>Leads</b>: every lead dated in the period, from all vendors plus leads with no vendor, and the
              manual Parts/Service lead counts.</p>
          </>}
        />
        <StatCard
          accent="ember"
          icon={Target}
          label="Match rate"
          value={fmtPct(matchRate)}
          secondary={{ label: 'Attributed', value: `${matchedSales}/${sales.length}` }}
          info={<>
            <p className="font-semibold">Match rate, {periodLabel(period)}</p>
            <p>{matchedSales} of {sales.length} sales are credited to a vendor (matched to one of its leads by VIN,
              stock #, email or phone, or linked by hand). The rest have no vendor credit.</p>
          </>}
        />
        <StatCard
          accent="rose"
          icon={totals.roi >= 0 ? TrendingUp : TrendingDown}
          label="Overall ROI"
          value={totals.cost > 0 ? `${(totals.roi * 100).toFixed(0)}%` : '—'}
          secondary={{ label: 'Cost', value: fmtMoney(totals.cost) }}
          info={<>
            <p className="font-semibold">ROI = (profit from paid vendors' sales − cost) ÷ cost</p>
            <p>Profit from the {fmtCount(totals.paidSales)} sales credited to paid vendors: {fmtMoney(totals.attributedProfit)}.
              Sales with no vendor, and free sources with no monthly cost, aren't included; a sale shared
              with a free source counts only the paid vendors' share.</p>
            <p><b>Cost</b>, {periodLabel(period)}: each active vendor's monthly cost for every month of the
              period; a deactivated vendor only through the month of its last lead.</p>
            {perf.some(r => r.cost > 0) && (
              <ul className="pt-1">
                {perf.filter(r => r.cost > 0).sort((x, y) => y.cost - x.cost).map(r => (
                  <li key={r.vendorName} className="flex justify-between gap-3 tabular-nums">
                    <span>{r.vendorName}</span>
                    <span>{fmtMoney(r.cost)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>}
        />
      </div>

      <div className={printing ? 'grid grid-cols-2 gap-4' : 'grid gap-4 lg:grid-cols-2'}>
        <ExpandableChartCard
          title="ROAS & ROI — last 12 months"
          description="Vendor-attributed sales vs. total vendor cost each month. ROAS uses total sales; ROI uses profit (avg gross × sales). Months with no attributed sales are left blank."
        >
          <RoasRoiTrendChart data={roasRoiTrend} />
        </ExpandableChartCard>

        <ExpandableChartCard title="Vendor ROI (selected window)">
          {roiChart.length === 0 ? (
            <p className="text-sm text-muted-foreground">No vendors with cost data yet.</p>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={roiChart} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickFormatter={v => `${v}%`}
                  domain={roiBarAxis.domain}
                  ticks={roiBarAxis.ticks}
                />
                <Tooltip
                  formatter={(v: any) => [`${v}%`, 'ROI']}
                  contentStyle={{ fontSize: 12, background: 'hsl(var(--background))', border: '1px solid hsl(var(--border))' }}
                />
                <Bar dataKey="roi">
                  {roiChart.map((entry, i) => (
                    <Cell key={i} fill={CAT_COLOR[entry.category as VendorPerf['category']]} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          )}
        </ExpandableChartCard>
      </div>

      <ExpandableChartCard
        title="ROI trend by vendor — last 12 months"
        description="Monthly ROI per vendor with cost data — shows whether a vendor is trending up or down, not just where it sits this period."
        compactClassName="h-56"
      >
        {roiTrend.series.length === 0 ? (
          <p className="text-sm text-muted-foreground">No vendors with cost data yet.</p>
        ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={roiTrend.data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickFormatter={v => `${v}%`}
                  domain={roiTrendAxis.domain}
                  ticks={roiTrendAxis.ticks}
                />
                <Tooltip
                  formatter={(value: number | string, name: string) => [`${value}%`, name]}
                  contentStyle={{ fontSize: 12, background: 'hsl(var(--background))', border: '1px solid hsl(var(--border))' }}
                />
                <Legend />
                {roiTrend.series.map(series => (
                  <Line
                    key={series.key}
                    type="monotone"
                    dataKey={series.key}
                    name={series.label}
                    stroke={series.color}
                    strokeWidth={2}
                    dot={{ r: 2 }}
                    activeDot={{ r: 4 }}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
        )}
      </ExpandableChartCard>

      <Card className="break-inside-avoid">
        <CardHeader><CardTitle className="text-base">Vendor performance</CardTitle></CardHeader>
        <CardContent className="overflow-x-auto p-0">
          {loading ? (
            <p className="p-6 text-sm text-muted-foreground">Loading...</p>
          ) : perf.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">No vendors or data yet.</p>
          ) : (
            <table className={`w-full text-sm ${printing ? 'print-table' : ''}`}>
              <thead className="border-b bg-muted/40 text-xs uppercase text-muted-foreground">
                <tr>
                  <PerfSortHeader label="Vendor" k="vendorName" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} align="left" />
                  <PerfSortHeader label="Leads" k="leads" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="Sales" k="sales" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="Close %" k="closeRate" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort}>
                      <TooltipProvider>
                        <UITooltip>
                          <TooltipTrigger asChild>
                            <Info className="h-3 w-3 cursor-default text-muted-foreground" />
                          </TooltipTrigger>
                          <TooltipContent side="top" className="max-w-xs text-xs normal-case">
                            Sales are counted by <strong>sale date</strong>; leads are counted by <strong>lead date</strong>. A vendor can show more sales than leads when customers submitted their lead in a prior period but closed this month.
                          </TooltipContent>
                        </UITooltip>
                      </TooltipProvider>
                  </PerfSortHeader>
                  <PerfSortHeader label="Cost" k="cost" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="CPL" k="cpl" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="CPA" k="cpa" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="Total Sales" k="revenue" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="Profit" k="profit" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="ROAS" k="roi" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="ROI" k="profitRoi" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} />
                  <PerfSortHeader label="Action" k="category" sortKey={perfSortKey} sortDir={perfSortDir} onClick={togglePerfSort} align="center" />
                </tr>
              </thead>
              <tbody>
                {perfSorted.map(r => (
                  <tr key={r.vendor?.id ?? 'unassigned'} className="border-b hover:bg-muted/30">
                    <td className="px-4 py-2 font-medium">{r.vendorName}</td>
                    <td className="px-4 py-2 text-right">
                      {r.leads > 0 ? (
                        <button type="button" className="font-medium text-primary underline-offset-2 hover:underline"
                          onClick={() => setVendorLeadsView({ id: r.vendor?.id ?? null, name: r.vendorName })}>
                          {r.leads}
                        </button>
                      ) : r.leads}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {r.sales > 0 ? (
                        <TooltipProvider delayDuration={150}>
                          <UITooltip>
                            <TooltipTrigger asChild>
                              <button type="button" className="font-medium text-primary underline-offset-2 hover:underline"
                                onClick={() => setVendorSalesView({ id: r.vendor?.id ?? null, name: r.vendorName })}>
                                {fmtCount(r.sales)}
                              </button>
                            </TooltipTrigger>
                            <SalesSummaryTip row={r} />
                          </UITooltip>
                        </TooltipProvider>
                      ) : fmtCount(r.sales)}
                    </td>
                    <td className="px-4 py-2 text-right">
                      {r.closeRate > 1 ? (
                        <TooltipProvider>
                          <UITooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 cursor-default">
                                {fmtPct(r.closeRate)}
                                <Info className="h-3 w-3" />
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top" className="max-w-xs text-xs">
                              Close % exceeds 100% because some sales this period were matched to leads from a prior period. The sales are correctly attributed — there are just more closings than new leads this month.
                            </TooltipContent>
                          </UITooltip>
                        </TooltipProvider>
                      ) : (
                        fmtPct(r.closeRate)
                      )}
                    </td>
                    <td className="px-4 py-2 text-right">{r.cost > 0 ? fmtMoney(r.cost) : '—'}</td>
                    <td className="px-4 py-2 text-right">{r.cpl > 0 ? fmtMoney(r.cpl) : '—'}</td>
                    <td className="px-4 py-2 text-right">{r.cpa > 0 ? fmtMoney(r.cpa) : '—'}</td>
                    <td className="px-4 py-2 text-right">{fmtMoney(r.revenue)}</td>
                    <td className="px-4 py-2 text-right">{fmtMoney(r.profit)}</td>
                    <td className="px-4 py-2 text-right">{r.cost > 0 ? `${(r.roi * 100).toFixed(0)}%` : '—'}</td>
                    <td className="px-4 py-2 text-right">{r.cost > 0 ? `${(r.profitRoi * 100).toFixed(0)}%` : '—'}</td>
                    <td className="px-4 py-2 text-center"><CategoryBadge cat={r.category} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!vendorSalesView} onOpenChange={(o) => !o && setVendorSalesView(null)}>
        <DialogContent className="max-w-4xl">
          {vendorSalesView ? (() => {
            const knownVendorIds = new Set(vendors.map(v => v.id));
            // Reads the same stored credits the vendor table totals come from,
            // so this list can't disagree with the row that opened it. The
            // "Unassigned" bucket is simply every sale with no credit at all.
            const list = sales.filter(s => {
              const credited = (saleCredits.get(s.id) ?? []).filter(id => knownVendorIds.has(id));
              if (vendorSalesView.id === null) return credited.length === 0;
              return credited.includes(vendorSalesView.id);
            }).sort((a, b) => (a.customer_full_name ?? '').localeCompare(b.customer_full_name ?? ''));
            // This vendor's share, matching its table row: a sale shared by N
            // vendors contributes 1/N here.
            const shareOf = (s: SaleRow) => {
              if (vendorSalesView.id === null) return 1;
              const n = (saleCredits.get(s.id) ?? []).filter(id => knownVendorIds.has(id)).length;
              return n > 0 ? 1 / n : 1;
            };
            const sharedCount = list.filter(s => shareOf(s) < 1).length;
            const rev = list.reduce((a, s) => a + saleRevenue(s) * shareOf(s), 0);
            const profit = list.reduce((a, s) => a + avgGrossForSale(s.sale_date, avgGrossByMonth) * shareOf(s), 0);

            // Lead date the sale matched against — prefer the sale's own lead_id
            // (set whenever Match Leads or a manual link ran, regardless of VIN/
            // Stock#/phone/email which method found it) so this isn't limited to
            // the currently selected period. Falls back to a VIN/Stock# lookup
            // across period + trailing-12-month leads for sales that were
            // attributed without a stored lead_id.
            const vinToLeadDate = new Map<string, string>();
            const stockToLeadDate = new Map<string, string>();
            for (const l of [...leads, ...trendLeads]) {
              if (!l.lead_date) continue;
              if (l.vin) {
                const v = l.vin.trim().toUpperCase();
                if (v && !vinToLeadDate.has(v)) vinToLeadDate.set(v, l.lead_date);
              }
              if (l.stock_number) {
                const sk = l.stock_number.trim().toUpperCase();
                if (sk && !stockToLeadDate.has(sk)) stockToLeadDate.set(sk, l.lead_date);
              }
            }
            const leadDateFor = (s: SaleRow): string | null => {
              if (s.lead_id && leadDatesById[s.lead_id]) return leadDatesById[s.lead_id];
              const vin = s.vin ? s.vin.trim().toUpperCase() : '';
              const stock = s.stock_number ? s.stock_number.trim().toUpperCase() : '';
              return (vin && vinToLeadDate.get(vin)) || (stock && stockToLeadDate.get(stock)) || null;
            };
            return (
              <>
                <DialogHeader>
                  <DialogTitle>Sales attributed to {vendorSalesView.name}</DialogTitle>
                  <DialogDescription>{list.length} sale(s) · {fmtMoney(profit)} profit · {fmtMoney(rev)} total sales
                    {sharedCount > 0 && ` · ${sharedCount} shared with other vendors (split equally)`}</DialogDescription>
                </DialogHeader>
                <div className="max-h-[60vh] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 border-b bg-background text-xs uppercase text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-left">Date</th>
                        <th className="px-3 py-2 text-left">Customer</th>
                        <th className="px-3 py-2 text-left">VIN</th>
                        <th className="px-3 py-2 text-left">Vehicle</th>
                        <th className="px-3 py-2 text-left">Stock #</th>
                        <th className="px-3 py-2 text-right">Price</th>
                        <th className="px-3 py-2 text-left">Lead Date</th>
                        <th className="px-3 py-2 text-center">Attribution</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map(s => {
                        const leadDate = leadDateFor(s);
                        return (
                          <tr key={s.id} className="border-b hover:bg-muted/30">
                            <td className="px-3 py-2 text-muted-foreground">{s.sale_date ? new Date(s.sale_date).toLocaleDateString() : '—'}</td>
                            <td className="px-3 py-2">{s.customer_full_name ?? '—'}</td>
                            <td className="px-3 py-2 text-muted-foreground font-mono text-xs">{s.vin ?? '—'}</td>
                            <td className="px-3 py-2 text-muted-foreground">{[s.vehicle_year, s.vehicle_make, s.vehicle_model].filter(Boolean).join(' ') || '—'}</td>
                            <td className="px-3 py-2 text-muted-foreground">{s.stock_number ?? '—'}</td>
                            <td className="px-3 py-2 text-right">{fmtMoney(Number(s.sale_price ?? 0))}</td>
                            <td className="px-3 py-2 text-muted-foreground">{leadDate ? new Date(leadDate).toLocaleDateString() : '—'}</td>
                            <td className="px-3 py-2 text-center">
                              <AttributionBadge status={s.attribution_status} confidence={s.attribution_confidence ?? 0} manual={s.manual_override} />
                            </td>
                          </tr>
                        );
                      })}
                      {list.length === 0 && (
                        <tr><td colSpan={8} className="px-3 py-6 text-center text-sm text-muted-foreground">No sales matched this vendor in the selected period.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            );
          })() : null}
        </DialogContent>
      </Dialog>

      <Dialog open={!!vendorLeadsView} onOpenChange={(o) => !o && setVendorLeadsView(null)}>
        <DialogContent className="max-w-4xl">
          {vendorLeadsView ? (() => {
            const list = leads.filter(l =>
              vendorLeadsView.id === null ? !l.vendor_id : l.vendor_id === vendorLeadsView.id
            );
            return (
              <>
                <DialogHeader>
                  <DialogTitle>Leads attributed to {vendorLeadsView.name}</DialogTitle>
                  <DialogDescription>{list.length} lead(s)</DialogDescription>
                </DialogHeader>
                <div className="max-h-[60vh] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 border-b bg-background text-xs uppercase text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 text-left">Date</th>
                        <th className="px-3 py-2 text-left">Customer</th>
                        <th className="px-3 py-2 text-left">Email</th>
                        <th className="px-3 py-2 text-left">Phone</th>
                        <th className="px-3 py-2 text-left">Vehicle</th>
                        <th className="px-3 py-2 text-left">Source</th>
                        <th className="px-3 py-2 text-left">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map(l => (
                        <tr key={l.id} className="border-b hover:bg-muted/30">
                          <td className="px-3 py-2 text-muted-foreground">{l.lead_date ? new Date(l.lead_date).toLocaleDateString() : '—'}</td>
                          <td className="px-3 py-2">{l.customer_full_name ?? '—'}</td>
                          <td className="px-3 py-2 text-muted-foreground">{l.customer_email ?? '—'}</td>
                          <td className="px-3 py-2 text-muted-foreground">{l.customer_phone ?? '—'}</td>
                          <td className="px-3 py-2 text-muted-foreground">{[l.vehicle_year, l.vehicle_make, l.vehicle_model].filter(Boolean).join(' ') || '—'}</td>
                          <td className="px-3 py-2 text-muted-foreground">{l.source_label ?? '—'}</td>
                          <td className="px-3 py-2"><Badge variant="outline">{l.lead_status}</Badge></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            );
          })() : null}
        </DialogContent>
      </Dialog>

      <AvgGrossDialog
        open={avgGrossOpen}
        onOpenChange={setAvgGrossOpen}
        organizationId={activeOrgId}
        months={avgGrossMonthList}
        values={avgGrossByMonth}
        onSaved={setAvgGrossByMonth}
      />
    </div>
  );
}

function CategoryBadge({ cat }: { cat: VendorPerf['category'] }) {
  if (cat === 'CUT') return <Badge variant="destructive"><TrendingDown className="mr-1 h-3 w-3" />Cut</Badge>;
  if (cat === 'OPTIMIZE') return <Badge variant="secondary"><Minus className="mr-1 h-3 w-3" />Optimize</Badge>;
  if (cat === 'SCALE') return <Badge className="bg-green-600 hover:bg-green-700"><TrendingUp className="mr-1 h-3 w-3" />Scale</Badge>;
  return <Badge variant="outline">—</Badge>;
}

export function AttributionBadge({ status, confidence, manual }: { status: string; confidence: number; manual: boolean }) {
  if (manual) return <Badge>Manual · 100%</Badge>;
  if (status === 'auto') return <Badge className="bg-blue-600 hover:bg-blue-700">Auto · {confidence}%</Badge>;
  if (status === 'none') return <Badge variant="outline">No match</Badge>;
  return <Badge variant="secondary">Pending</Badge>;
}

// Hover card on a vendor's Sales number: the same summary as the sales popup,
// coloured so the split explanation gets read. Money is the vendor's share.
function SalesSummaryTip({ row }: { row: VendorPerf }) {
  const unassigned = row.vendor === null;
  return (
    <TooltipContent side="top" className="w-72 border-primary/30 p-3 text-left text-xs">
      <p className="mb-2 text-sm font-semibold text-foreground">
        {row.salesCredited} sale{row.salesCredited === 1 ? '' : 's'}{' '}
        {unassigned ? 'with no vendor credit' : `credited to ${row.vendorName}`}
      </p>
      <div className="space-y-1">
        <div className="flex items-center justify-between rounded bg-emerald-100 px-2 py-1 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
          <span>Profit</span><span className="font-semibold">{fmtMoney(row.profit)}</span>
        </div>
        <div className="flex items-center justify-between rounded bg-sky-100 px-2 py-1 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300">
          <span>Total Sales</span><span className="font-semibold">{fmtMoney(row.revenue)}</span>
        </div>
        {!unassigned && (row.salesShared > 0 ? (
          <div className="rounded bg-amber-100 px-2 py-1 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
            <span className="font-semibold">{row.salesShared} shared with other vendors</span>, split equally, so
            this vendor counts {fmtCount(row.sales)} of its {row.salesCredited} sales.
          </div>
        ) : (
          <div className="rounded bg-amber-100 px-2 py-1 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
            <span className="font-semibold">0 shared with other vendors</span>: all {row.salesCredited} sale
            {row.salesCredited === 1 ? ' is' : 's are'} credited to {row.vendorName} alone.
          </div>
        ))}
      </div>
      <p className="mt-2 text-muted-foreground">Click to see the sales.</p>
    </TooltipContent>
  );
}
