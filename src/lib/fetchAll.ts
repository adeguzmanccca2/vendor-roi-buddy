// Supabase's API (PostgREST) caps every response at the project's "Max rows"
// setting (1,000 by default) and silently drops the rest -- no error, just a
// short list. Any query that can match more rows than that must page through
// it with fetchAll, or totals come out quietly wrong (the dashboard showed
// $2.07M for a month that had $8.18M of sales).
//
// Pages stay at 1,000 even if Max rows is raised: a page is only treated as
// the last one when it comes back short, so the page size must never be
// larger than the server cap, or a capped page would look like the end.
//
// The query passed in MUST have a stable .order() on a unique column (usually
// id). Without one, Postgres may return rows in a different order for each
// page, and rows get skipped or counted twice.
export const FETCH_ALL_PAGE_SIZE = 1000;

type PageResult = PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>;

export async function fetchAll<T>(
  page: (from: number, to: number) => PageResult,
  pageSize = FETCH_ALL_PAGE_SIZE,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
  }
  return rows;
}
