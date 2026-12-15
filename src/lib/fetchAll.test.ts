import { describe, expect, it } from 'vitest';
import { fetchAll } from './fetchAll';

// Fake PostgREST: serves `total` rows, but never more than `cap` per response,
// the way Supabase's Max rows setting does.
function fakeTable(total: number, cap = 1000) {
  const rows = Array.from({ length: total }, (_, i) => ({ id: i }));
  const calls: Array<[number, number]> = [];
  const page = (from: number, to: number) => {
    calls.push([from, to]);
    const end = Math.min(to + 1, from + cap, total);
    return Promise.resolve({ data: rows.slice(from, end), error: null });
  };
  return { page, calls };
}

describe('fetchAll', () => {
  it('loads every row past the 1,000-row cap (1,095 sales -> 2 pages)', async () => {
    const { page, calls } = fakeTable(1095);
    const rows = await fetchAll<{ id: number }>(page);
    expect(rows).toHaveLength(1095);
    expect(new Set(rows.map(r => r.id)).size).toBe(1095);
    expect(calls).toEqual([[0, 999], [1000, 1999]]);
  });

  it('stops after one request when everything fits in the first page', async () => {
    const { page, calls } = fakeTable(41);
    expect(await fetchAll(page)).toHaveLength(41);
    expect(calls).toHaveLength(1);
  });

  it('asks for one more page when the count is an exact multiple of the page size', async () => {
    const { page, calls } = fakeTable(2000);
    expect(await fetchAll(page)).toHaveLength(2000);
    expect(calls).toHaveLength(3);
  });

  it('handles an empty result', async () => {
    const { page } = fakeTable(0);
    expect(await fetchAll(page)).toEqual([]);
  });

  it('still loads everything when the server cap is higher than the page size', async () => {
    const { page } = fakeTable(12_500, 10_000);
    expect(await fetchAll(page)).toHaveLength(12_500);
  });

  it('throws on a query error instead of returning a partial list', async () => {
    let n = 0;
    const page = () => Promise.resolve(
      n++ === 0
        ? { data: Array.from({ length: 1000 }, (_, i) => ({ id: i })), error: null }
        : { data: null, error: { message: 'timeout' } },
    );
    await expect(fetchAll(page)).rejects.toThrow('timeout');
  });
});
