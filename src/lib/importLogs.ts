// Helpers for the emailed-import log pages (ImportLogs.tsx and the admin
// DmsImportLogs.tsx) that read public.dms_import_logs.

export type ImportLogTarget = 'leads' | 'sales';

/**
 * Columns added by migration 20261208000000_dms_import_logs_target.sql.
 * Selecting them fails until that migration is applied, so pages retry
 * without them (see isMissingColumnError).
 */
export const LOG_DETAIL_COLUMNS = 'target_table, profile_name, header_row';

export function isMissingColumnError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === '42703' || /column .* does not exist/i.test(error.message ?? '');
}

/**
 * Leads or sales for a log row: the recorded target, else (rows from before
 * it was recorded, or before the migration) the old file-name rule — "lead"
 * in the name means leads, which is what decided those imports.
 */
export function logTarget(log: { target_table?: string | null; filename: string | null }): ImportLogTarget | null {
  if (log.target_table === 'leads' || log.target_table === 'sales') return log.target_table;
  if (!log.filename) return null;
  return /lead/i.test(log.filename) ? 'leads' : 'sales';
}

export function logTypeLabel(log: { target_table?: string | null; filename: string | null }): string {
  const t = logTarget(log);
  return t === 'leads' ? 'Leads' : t === 'sales' ? 'Sales' : '—';
}
