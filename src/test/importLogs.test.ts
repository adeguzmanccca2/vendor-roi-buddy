import { describe, it, expect } from 'vitest';
import { isMissingColumnError, logTarget, logTypeLabel } from '@/lib/importLogs';

describe('logTarget', () => {
  it('uses the recorded target over the file name', () => {
    expect(logTarget({ target_table: 'leads', filename: 'Dealership_Unsold_Details.xls' })).toBe('leads');
    expect(logTarget({ target_table: 'sales', filename: 'leads_but_really_sales.csv' })).toBe('sales');
  });

  it('falls back to the old "lead" file-name rule for older rows', () => {
    expect(logTarget({ filename: 'daily_LEADS.csv' })).toBe('leads');
    expect(logTarget({ target_table: null, filename: 'sales_export.xlsx' })).toBe('sales');
  });

  it('is unknown when there was no file', () => {
    expect(logTarget({ filename: null })).toBeNull();
    expect(logTypeLabel({ filename: null })).toBe('—');
  });
});

describe('isMissingColumnError', () => {
  it('recognizes Postgres undefined-column errors', () => {
    expect(isMissingColumnError({ code: '42703', message: 'x' })).toBe(true);
    expect(isMissingColumnError({ message: 'column dms_import_logs.target_table does not exist' })).toBe(true);
    expect(isMissingColumnError({ code: '42501', message: 'permission denied' })).toBe(false);
    expect(isMissingColumnError(null)).toBe(false);
  });
});
