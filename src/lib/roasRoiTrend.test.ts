import { describe, expect, it } from 'vitest';
import { buildRoasRoiTrend } from './dashboardCharts';

describe('buildRoasRoiTrend', () => {
  const now = new Date(Date.UTC(2026, 8, 15)); // Sep 2026
  const vendors = [{ id: 'v1', monthly_cost: 1000 }, { id: 'v2', monthly_cost: 1000 }, { id: 'v3', monthly_cost: null }];
  const credits = new Map([['s1', ['v1']], ['s2', ['v1', 'v2']]]);

  it('computes ROAS on total sales and ROI on profit (avg gross x sales)', () => {
    const data = buildRoasRoiTrend({
      sales: [
        { id: 's1', sale_date: '2026-09-02T12:00:00+00:00', sale_price: 3000 },
        { id: 's2', sale_date: '2026-09-10T12:00:00+00:00', sale_price: 1000 },
        // Unassigned: not credited to any vendor, so ignored.
        { id: 's3', sale_date: '2026-09-11T12:00:00+00:00', sale_price: 99999 },
      ],
      vendors,
      creditsBySaleId: credits,
      avgGrossByMonth: { '2026-09': 2000 },
      now,
    });
    const sep = data[data.length - 1];
    expect(sep.month).toBe('09/26');
    // cost 2000, net 4000 -> (4000-2000)/2000 = 100%
    expect(sep.roas).toBe(100);
    // profit 2 x 2000 = 4000 -> (4000-2000)/2000 = 100%
    expect(sep.roi).toBe(100);
  });

  it('uses the default avg gross when a month has no stored value', () => {
    const data = buildRoasRoiTrend({
      sales: [{ id: 's1', sale_date: '2026-09-02T12:00:00+00:00', sale_price: 50000 }],
      vendors,
      creditsBySaleId: credits,
      avgGrossByMonth: {},
      now,
    });
    // profit 4000 (sale price ignored) vs cost 2000 -> 100%
    expect(data[data.length - 1].roi).toBe(100);
  });

  it('counts only the paid vendors\' share: free sources earned nothing on the spend', () => {
    const data = buildRoasRoiTrend({
      sales: [
        // Credited only to a free source (no monthly cost): ignored.
        { id: 'f1', sale_date: '2026-09-02T12:00:00+00:00', sale_price: 50000 },
        // Shared by a paid vendor and a free source: half counts.
        { id: 'f2', sale_date: '2026-09-03T12:00:00+00:00', sale_price: 8000 },
      ],
      vendors,
      creditsBySaleId: new Map([['f1', ['v3']], ['f2', ['v1', 'v3']]]),
      avgGrossByMonth: { '2026-09': 4000 },
      now,
    });
    const sep = data[data.length - 1];
    // cost 2000; net 4000 -> 100%; profit 2000 -> 0%
    expect(sep.roas).toBe(100);
    expect(sep.roi).toBe(0);
  });

  it('leaves months with no sales or no cost blank', () => {
    const data = buildRoasRoiTrend({ sales: [], vendors, creditsBySaleId: credits, avgGrossByMonth: {}, now });
    expect(data).toHaveLength(12);
    expect(data.every(p => p.roas === null && p.roi === null)).toBe(true);
    const noCost = buildRoasRoiTrend({
      sales: [{ id: 's1', sale_date: '2026-09-02T12:00:00+00:00', sale_price: 5000 }],
      vendors: [], creditsBySaleId: credits, avgGrossByMonth: {}, now,
    });
    expect(noCost[noCost.length - 1].roas).toBeNull();
  });
});

describe('buildVendorRoiTrend with profit', () => {
  it('uses the month avg gross per credited sale when avgGrossByMonth is given', async () => {
    const { buildVendorRoiTrend } = await import('./dashboardCharts');
    const args = {
      sales: [{ id: 's1', sale_date: new Date().toISOString(), sale_price: 1000 }],
      vendors: [{ id: 'v1', name: 'V', monthly_cost: 1000 }],
      creditsBySaleId: new Map([['s1', ['v1']]]),
      months: 1,
    };
    // Net: (1000 - 1000) / 1000 = 0%; profit: (4000 - 1000) / 1000 = 300%
    expect(buildVendorRoiTrend(args).data[0]['vendor:v1']).toBe(0);
    expect(buildVendorRoiTrend({ ...args, avgGrossByMonth: {} }).data[0]['vendor:v1']).toBe(300);
  });
});

describe('buildRevenueTrend', () => {
  it('sums every sale per month: net and profit (avg gross x vehicles)', async () => {
    const { buildRevenueTrend } = await import('./dashboardCharts');
    const data = buildRevenueTrend({
      sales: [
        { sale_date: '2026-09-02T12:00:00+00:00', sale_price: 30000 },
        { sale_date: '2026-09-20T12:00:00+00:00', sale_price: 20000 },
        { sale_date: '2026-08-05T12:00:00+00:00', sale_price: 10000 },
      ],
      avgGrossByMonth: { '2026-08': 3500 },
      now: new Date(Date.UTC(2026, 8, 15)),
    });
    expect(data).toHaveLength(12);
    expect(data[11]).toEqual({ month: '09/26', vehicles: 2, net: 50000, profit: 8000 });
    expect(data[10]).toEqual({ month: '08/26', vehicles: 1, net: 10000, profit: 3500 });
    expect(data[0].vehicles).toBe(0);
  });
});

describe('buildRoasRoiTrend with a deactivated vendor', () => {
  it("drops a vendor's cost after the month of its last lead, but keeps its sales", () => {
    const now = new Date(Date.UTC(2026, 8, 15)); // Sep 2026
    const data = buildRoasRoiTrend({
      sales: [
        { id: 'a', sale_date: '2026-08-10T12:00:00+00:00', sale_price: 0 },
        { id: 'b', sale_date: '2026-09-10T12:00:00+00:00', sale_price: 0 },
      ],
      vendors: [
        { id: 'v1', monthly_cost: 1000 },
        { id: 'lx', monthly_cost: 3000, cost_until: '2026-08' }, // last lead in August
      ],
      creditsBySaleId: new Map([['a', ['v1']], ['b', ['lx']]]),
      avgGrossByMonth: {},
      now,
    });
    // Aug: cost 1000 + 3000, profit 4000 -> 0%. Sep: cost 1000 only, Lotlinx's late sale still counts -> 300%.
    expect(data[data.length - 2].roi).toBe(0);
    expect(data[data.length - 1].roi).toBe(300);
  });
});
