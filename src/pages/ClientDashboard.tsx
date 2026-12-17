import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { supabase } from '@/integrations/supabase/client';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ExpandableChartCard } from '@/components/ExpandableChartCard';
import { StatCard } from '@/components/StatCard';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Building2, Info, DollarSign, ShoppingCart, ListChecks, TrendingUp, Download } from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid,
} from 'recharts';
import { downloadCsv } from '@/lib/exportCsv';
import { buildRevenueTrend, buildRoasRoiTrend, buildVendorComparisonData, type VendorComparisonSeries } from '@/lib/dashboardCharts';
import { RoasRoiTrendChart } from '@/components/RoasRoiTrendChart';
import { RevenueTrendChart } from '@/components/RevenueTrendChart';
import { VendorLeadsChart } from '@/components/VendorLeadsChart';
import { useAvgGrossByMonth } from '@/hooks/useAvgGrossByMonth';
import { avgGrossForSale } from '@/lib/avgGross';
import { costUntil, costsInMonth, fetchLastLeadDates, monthKeysBetween, paidShareOfSale } from '@/lib/vendorCost';
import { formatCompactMoney } from '@/lib/utils';
import { resolveLeadTotal, type ManualLeadCountBreakdown } from '@/lib/manualLeadCounts';
import { fetchAll } from '@/lib/fetchAll';
import { toast } from 'sonner';

interface Org { id: string; name: string; slug: string; status: string }
interface SaleLite { id: string; sale_date: string | null; sale_price: number | null; vendor_id: string | null; lead_id: string | null }
interface LeadLite { lead_date: string | null; vendor_id: string | null }
// cost_until: last month the vendor's cost counts (null = no end) -- see vendorCost.ts.
interface VendorLite { id: string; name: string; monthly_cost: number | null; is_active: boolean; cost_until: string | null }

const fmtMoney = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

// WHY: Build a list of years from 2020 to current year for the year picker.
const currentYear = new Date().getFullYear();
const YEAR_OPTIONS = Array.from({ length: currentYear - 2019 }, (_, i) => currentYear - i);

export default function ClientDashboard() {
  const { profile } = useAuth();
  const { activeOrgId, activeOrg: activeOrgMeta } = useActiveOrg();
  const [org, setOrg] = useState<Org | null>(null);
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState({ leads: 0, sales: 0 });
  // YTD sales, kept so gross revenue can be recomputed when the monthly avg
  // gross values finish loading (they come from a separate query).
  const [ytdSales, setYtdSales] = useState<{ id: string; sale_date: string | null; sale_price: number | null }[]>([]);
  // sale_id -> credited vendor ids (sale_attributions), for attributed-only ROI.
  const [saleCredits, setSaleCredits] = useState<Map<string, string[]>>(new Map());
  const [trendSales, setTrendSales] = useState<SaleLite[]>([]);
  const [trendLeads, setTrendLeads] = useState<LeadLite[]>([]);
  const [vendors, setVendors] = useState<VendorLite[]>([]);
  const [exportRows, setExportRows] = useState<Record<string, any>[]>([]);
  const [manualLeadCounts, setManualLeadCounts] = useState<Record<string, ManualLeadCountBreakdown>>({});

  // WHY: selectedYear drives all YTD queries. Defaults to current year.
  // When the user picks a different year, the useEffect re-fires and
  // re-fetches all stats for that year's Jan 1 → Dec 31 window.
  const [selectedYear, setSelectedYear] = useState<number>(currentYear);
  const [avgGrossByMonth] = useAvgGrossByMonth(activeOrgId);

  useEffect(() => {
    if (!activeOrgId) {
      setManualLeadCounts({});
      setLoading(false);
      return;
    }

    const savedManualCounts = window.localStorage.getItem(`attribution-manual-leads-${activeOrgId}`);
    if (savedManualCounts) {
      try {
        setManualLeadCounts(JSON.parse(savedManualCounts) as Record<string, ManualLeadCountBreakdown>);
      } catch {
        window.localStorage.removeItem(`attribution-manual-leads-${activeOrgId}`);
        setManualLeadCounts({});
      }
    } else {
      setManualLeadCounts({});
    }
  }, [activeOrgId]);

  useEffect(() => {
    if (!activeOrgId) {
      setLoading(false);
      return;
    }
    // WHY: Reset all stats immediately when org or year changes so stale
    // numbers from the previous selection never show while the new fetch
    // is in flight.
    setStats({ leads: 0, sales: 0 });
    setYtdSales([]);
    setSaleCredits(new Map());
    setTrendSales([]);
    setExportRows([]);
    setOrg(null);
    setLoading(true);

    const orgId = activeOrgId;

    // WHY: YTD = Jan 1 00:00:00 of selectedYear → Dec 31 23:59:59 of selectedYear.
    // Using explicit year boundaries means the year filter works for any past year,
    // not just the current one.
    const ytdStart = new Date(Date.UTC(selectedYear, 0, 1)).toISOString();        // Jan 1 UTC
    const ytdEnd   = new Date(Date.UTC(selectedYear, 11, 31, 23, 59, 59, 999)).toISOString(); // Dec 31 UTC


    // Lists that can pass Supabase's per-request row cap (Max rows) go through
    // fetchAll, which pages until everything is loaded -- a single request
    // silently returned only the first 1,000 rows, so an org with more sales
    // than that showed wrong totals (lib/fetchAll.ts). Each paged query
    // orders by a unique column so pages never overlap or skip rows.
    const db = supabase as unknown as SupabaseClient;
    Promise.all([
      supabase.from('organizations').select('id, name, slug, status').eq('id', orgId).maybeSingle(),
      // Vendor costs — fetch id + monthly_cost so we can look up first lead date per vendor
      // All vendors, deactivated too: their sales still count, and their cost
      // counts through the month of their last lead (vendorCost.ts).
      supabase.from('vendors').select('id, name, monthly_cost, is_active').eq('organization_id', orgId),
      // Sales for the selected year: the YTD cards and the monthly charts
      // (one load serves both -- they used to be two identical requests).
      fetchAll<SaleLite>((from, to) => supabase.from('sales').select('id, sale_date, sale_price, vendor_id, lead_id')
        .eq('organization_id', orgId)
        .gte('sale_date', ytdStart)
        .lte('sale_date', ytdEnd)
        .order('id')
        .range(from, to)),
      // Leads for the selected year: the comparison chart, the fallback lead
      // total and the export, all from one load.
      fetchAll<LeadLite & { id: string } & Record<string, unknown>>((from, to) => supabase.from('leads')
        .select('id, customer_full_name, customer_email, customer_phone, vehicle_of_interest, lead_date, lead_status, vendor_id')
        .eq('organization_id', orgId)
        .gte('lead_date', ytdStart)
        .lte('lead_date', ytdEnd)
        .order('id')
        .range(from, to)),
      // Vendor credits, for ROI on attributed sales only
      // Untyped client: sale_attributions is missing from the stale types.ts.
      fetchAll<{ sale_id: string; vendor_id: string }>((from, to) => db.from('sale_attributions').select('sale_id, vendor_id')
        .eq('organization_id', orgId)
        .order('id')
        .range(from, to)),
    ]).then(async ([orgRes, vendorsRes, yearSales, yearLeads, creditRows]) => {
      const lastLeadDates = await fetchLastLeadDates(
        supabase, orgId, (vendorsRes.data ?? []).filter((v: any) => v.is_active === false).map((v: any) => v.id),
      );
      const untilOf = (v: any) => costUntil(v.is_active, lastLeadDates[v.id]);
      setOrg(orgRes.data ?? null);

      const vendorIds = (vendorsRes.data ?? []).map((v: any) => v.id);
      const fallbackCountsByVendor: Record<string, number> = {};
      for (const lead of yearLeads) {
        if (!lead.vendor_id) continue;
        fallbackCountsByVendor[lead.vendor_id] = (fallbackCountsByVendor[lead.vendor_id] ?? 0) + 1;
      }
      const leadCount = resolveLeadTotal({
        manualLeadCounts,
        vendorIds,
        fallbackCountsByVendor,
        fallbackUnassignedCount: yearLeads.filter(lead => !lead.vendor_id).length,
      });

      setStats({ leads: leadCount, sales: yearSales.length });
      setYtdSales(yearSales);
      const credits = new Map<string, string[]>();
      for (const r of creditRows) {
        const list = credits.get(r.sale_id) ?? [];
        list.push(r.vendor_id);
        credits.set(r.sale_id, list);
      }
      setSaleCredits(credits);
      setTrendSales(yearSales);
      setTrendLeads(yearLeads);
      setVendors((vendorsRes.data ?? []).map((v: any) => ({ ...v, cost_until: untilOf(v) })) as VendorLite[]);
      // The export keeps its original columns (id was added only for paging).
      setExportRows(yearLeads.map(({ id, ...rest }) => rest));
      setLoading(false);
    }).catch((err: Error) => {
      // A failed page must not leave partial totals on screen.
      toast.error('Failed to load dashboard: ' + err.message);
      setLoading(false);
    });
  }, [activeOrgId, manualLeadCounts, selectedYear]);

  // Profit = avg gross per vehicle for the month each sale closed (set on the
  // Attribution page, default $4,000) x sales.
  const netRevenue = useMemo(() => ytdSales.reduce((a, s) => a + Number(s.sale_price ?? 0), 0), [ytdSales]);
  const profit = useMemo(
    () => ytdSales.reduce((a, s) => a + avgGrossForSale(s.sale_date, avgGrossByMonth), 0),
    [ytdSales, avgGrossByMonth],
  );
  // ROI (YTD) uses only PAID vendors' share of each sale -- Unassigned sales
  // and free sources (Previous Buyers, Showroom...) earned nothing on the
  // vendor spend. Same rule as the Attribution page (paidShareOfSale).
  const attributedSales = useMemo(() => {
    const vendorIds = new Set(vendors.map(v => v.id));
    return ytdSales.filter(s => (saleCredits.get(s.id) ?? []).some(id => vendorIds.has(id)));
  }, [ytdSales, saleCredits, vendors]);
  const { paidSales, attributedProfit } = useMemo(() => {
    const byId = new Map(vendors.map(v => [v.id, v]));
    let count = 0;
    let total = 0;
    for (const s of ytdSales) {
      const share = paidShareOfSale(saleCredits.get(s.id), byId);
      count += share;
      total += avgGrossForSale(s.sale_date, avgGrossByMonth) * share;
    }
    return { paidSales: count, attributedProfit: total };
  }, [ytdSales, saleCredits, vendors, avgGrossByMonth]);

  // WHY: Cost is calculated per vendor based on when they first sent a lead.
  // months_active = months from first lead date to end of selected period.
  // This avoids over-counting cost for vendors that started mid-year.
  // Cost for the selected year: each vendor's monthly cost for every
  // FINISHED month -- January through last month for the current year (a
  // month is charged once it has ended), all 12 months of a past year.
  // Active vendors cost every month whether or not they sent leads; a
  // deactivated vendor only through the month of its last lead
  // (vendorCost.ts). Same rule as the Attribution page.
  const costMonthKeys = useMemo(() => {
    // getMonth() is 0-based, so in October it is 9 = Jan..Sep finished.
    const lastMonth = selectedYear < currentYear ? 12 : new Date().getMonth();
    return monthKeysBetween(new Date(Date.UTC(selectedYear, 0, 1)), new Date(Date.UTC(selectedYear, lastMonth, 1)));
  }, [selectedYear]);
  // Per vendor, for the Cost hover: months counted and total.
  const costBreakdown = useMemo(() => vendors
    .map(v => {
      const months = costMonthKeys.filter(k => costsInMonth(v.cost_until, k)).length;
      return { name: v.name, active: v.is_active !== false, months, total: Number(v.monthly_cost ?? 0) * months };
    })
    .filter(r => r.total > 0)
    .sort((a, b) => b.total - a.total), [vendors, costMonthKeys]);
  const ytdCost = useMemo(() => costBreakdown.reduce((a, r) => a + r.total, 0), [costBreakdown]);

  // Charts follow the year picker: Jan-Dec for a past year, Jan through this
  // month for the current year (no empty future months).
  const chartMonths = selectedYear < currentYear ? 12 : new Date().getMonth() + 1;
  // Mid-month of the window's last month, as a number so hooks can depend on it.
  const chartEndMs = Date.UTC(selectedYear, chartMonths - 1, 15);
  const chartLabel = selectedYear < currentYear ? String(selectedYear) : `${selectedYear} to date`;

  const revenueTrend = useMemo(() => buildRevenueTrend({
    sales: trendSales,
    avgGrossByMonth,
    months: chartMonths,
    now: new Date(chartEndMs),
  }), [trendSales, avgGrossByMonth, chartMonths, chartEndMs]);

  const roasRoiTrend = useMemo(() => buildRoasRoiTrend({
    sales: trendSales,
    vendors,
    creditsBySaleId: saleCredits,
    avgGrossByMonth,
    months: chartMonths,
    now: new Date(chartEndMs),
  }), [trendSales, vendors, saleCredits, avgGrossByMonth, chartMonths, chartEndMs]);

  const comparison = useMemo(() => buildVendorComparisonData({
    leads: trendLeads,
    sales: trendSales,
    vendors,
    creditsBySaleId: saleCredits,
    months: chartMonths,
    now: new Date(chartEndMs),
  }), [trendLeads, trendSales, vendors, saleCredits, chartMonths, chartEndMs]);

  const exportLeads = () =>
    downloadCsv(`leads-ytd-${selectedYear}-${new Date().toISOString().slice(0, 10)}.csv`, exportRows);

  if (loading) return <p className="text-sm text-muted-foreground">Loading...</p>;

  if (!activeOrgId) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-bold text-foreground">Welcome</h1>
        <Card>
          <CardContent className="flex items-start gap-3 pt-6">
            <Info className="mt-0.5 h-5 w-5 text-muted-foreground" />
            <div>
              <p className="font-medium text-foreground">No dealership assigned yet</p>
              <p className="text-sm text-muted-foreground">
                Your account hasn't been linked to a dealership. Please contact your administrator.
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const roi = ytdCost > 0 ? (attributedProfit - ytdCost) / ytdCost : 0;
  const isCurrentYear = selectedYear === currentYear;
  const periodLabel = isCurrentYear ? 'Year-to-date' : `Full year ${selectedYear}`;
  // For the card hovers.
  const fmtDay = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const rangeText = isCurrentYear
    ? `Jan 1 – ${fmtDay(new Date())}, ${selectedYear}`
    : `Jan 1 – Dec 31, ${selectedYear}`;
  const monthName = (k: string) => new Date(`${k}-15T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  const costRangeText = costMonthKeys.length > 0
    ? `${monthName(costMonthKeys[0])}–${monthName(costMonthKeys[costMonthKeys.length - 1])} ${selectedYear}`
    : 'no finished months yet';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">{activeOrgMeta?.name ?? org?.name ?? 'Dashboard'}</h1>
          <p className="text-sm text-muted-foreground">{periodLabel} · cards and charts show {chartLabel}</p>
        </div>
        <div className="flex items-center gap-2">
          {/* WHY: Year picker placed before action buttons so it's clearly a
              filter that affects the stats, not a button that triggers an action. */}
          <Select value={String(selectedYear)} onValueChange={v => setSelectedYear(Number(v))}>
            <SelectTrigger className="w-28">
              <SelectValue placeholder="Year" />
            </SelectTrigger>
            <SelectContent>
              {YEAR_OPTIONS.map(y => (
                <SelectItem key={y} value={String(y)}>{y}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={exportLeads} disabled={exportRows.length === 0}>
            <Download className="mr-1 h-4 w-4" /> Export Leads
          </Button>
          <Button asChild>
            <Link to="/attribution"><TrendingUp className="mr-1 h-4 w-4" />Attribution</Link>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard accent="amber" icon={ListChecks} label={`Leads (YTD)`} value={String(stats.leads)}
          info={<>
            <p className="font-semibold">Leads, {rangeText}</p>
            <p>Every lead dated in this range, from all vendors (deactivated ones too) plus leads with no vendor,
              and the manual Parts/Service lead counts.</p>
          </>} />
        <StatCard accent="orange" icon={ShoppingCart} label={`Sales (YTD)`} value={String(stats.sales)}
          info={<>
            <p className="font-semibold">Sales, {rangeText}</p>
            <p>Every sale dated in this range, whether or not it was matched to a vendor.</p>
            <p>{attributedSales.length} of them are credited to a vendor.</p>
          </>} />
        <StatCard accent="ember" icon={DollarSign} label={`Profit (YTD)`} value={fmtMoney(profit)}
          secondary={{ label: 'Total Sales', value: fmtMoney(netRevenue) }}
          info={<>
            <p className="font-semibold">Profit &amp; Total Sales, {rangeText}</p>
            <p><b>Profit</b> = each sale × the average gross for the month it sold (set with Avg Gross on the
              Attribution page; $4,000 when not set). All {stats.sales} sales.</p>
            <p><b>Total Sales</b> = the sum of sale prices.</p>
          </>} />
        <StatCard
          accent="rose"
          icon={TrendingUp}
          label={`ROI (YTD)`}
          value={ytdCost > 0 && stats.sales > 0 ? `${(roi * 100).toFixed(0)}%` : '—'}
          secondary={{ label: 'Cost', value: fmtMoney(ytdCost) }}
          info={<>
            <p className="font-semibold">ROI = (profit from paid vendors' sales − cost) ÷ cost</p>
            <p>Profit from the {Math.round(paidSales * 10) / 10} sales credited to paid vendors: {fmtMoney(attributedProfit)}.
              Sales with no vendor, and free sources with no monthly cost, aren't included; a sale shared
              with a free source counts only the paid vendors' share.</p>
            <p><b>Cost</b>, {costRangeText}{isCurrentYear && ' (finished months only — the current month is added once it ends)'}:
              each active vendor's monthly cost for every month; a deactivated vendor only through the month of its last lead.</p>
            {costBreakdown.length > 0 && (
              <ul className="pt-1">
                {costBreakdown.map(r => (
                  <li key={r.name} className="flex justify-between gap-3 tabular-nums">
                    <span>{r.name}{!r.active && ' (deactivated)'} · {r.months} mo</span>
                    <span>{fmtMoney(r.total)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>}
        />
      </div>

      {/* Two per row on wide screens, stacked on narrow. Adding another chart
          is just another ExpandableChartCard in this grid — no layout change. */}
      <div className="grid gap-4 lg:grid-cols-2">
        <ExpandableChartCard
          title={`Revenue by month — ${chartLabel}`}
          description="All sales. Total Sales is the sum of sale prices; Profit is the month's avg gross × vehicles sold. Hover a month for the breakdown."
        >
          <RevenueTrendChart data={revenueTrend} />
        </ExpandableChartCard>

        <ExpandableChartCard
          title={`ROAS & ROI — ${chartLabel}`}
          description="Vendor-attributed sales vs. total vendor cost each month. ROAS uses total sales; ROI uses profit (avg gross × sales). Months with no attributed sales are left blank."
        >
          <RoasRoiTrendChart data={roasRoiTrend} />
        </ExpandableChartCard>

        <ExpandableChartCard
          title={`Leads by vendor — ${chartLabel}`}
          description="Leads each vendor sent per month, by lead date. Each bar stacks the vendors; hover a month for the counts."
        >
          <VendorLeadsChart
            data={comparison.data}
            series={comparison.series.filter(sr => sr.key.startsWith('vendor:'))}
          />
        </ExpandableChartCard>

        <ExpandableChartCard
          title={`Vendor attribution — ${chartLabel}`}
          description="Total attributed sales and total leads, plus a leads breakdown by vendor."
          footer={<VendorAttributionLegend series={comparison.series} />}
        >
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={comparison.data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
              <XAxis dataKey="month" tick={{ fontSize: 11 }} />
              <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
              <Tooltip
                formatter={(value: any, name: any) => [value, name === 'attributedSales' ? 'Attributed sales' : name]}
                contentStyle={{ fontSize: 12, background: 'hsl(var(--background))', border: '1px solid hsl(var(--border))' }}
              />
              {comparison.series.map(series => (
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
        </ExpandableChartCard>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Building2 className="h-4 w-4" /> Dealership
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          <p><span className="text-muted-foreground">Name:</span> {org?.name}</p>
          <p><span className="text-muted-foreground">Slug:</span> {org?.slug}</p>
          <p><span className="text-muted-foreground">Status:</span> {org?.status}</p>
        </CardContent>
      </Card>
    </div>
  );
}

function LegendSwatch({ series }: { series: VendorComparisonSeries }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: series.color }} />
      {series.label}
    </span>
  );
}

// Totals (attributed sales, total leads) render first; the per-vendor leads
// breakdown is grouped under its own heading below them, per request.
function VendorAttributionLegend({ series }: { series: VendorComparisonSeries[] }) {
  const totals = series.filter(s => s.key === 'attributedSales' || s.key === 'totalLeads');
  const vendors = series.filter(s => s.key.startsWith('vendor:'));

  return (
    <div className="mt-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center gap-4">
        {totals.map(s => <LegendSwatch key={s.key} series={s} />)}
      </div>
      {vendors.length > 0 && (
        <div>
          <p className="mb-1.5 font-medium text-muted-foreground">Leads Breakdown by Vendor</p>
          <div className="flex flex-wrap items-center gap-4">
            {vendors.map(s => <LegendSwatch key={s.key} series={s} />)}
          </div>
        </div>
      )}
    </div>
  );
}

