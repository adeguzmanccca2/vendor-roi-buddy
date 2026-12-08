-- Record what each emailed import actually did, instead of the log pages
-- guessing it from the file name. Since email import profiles
-- (20261204000000) a file like "Dealership_Unsold_Details.xls" can import as
-- leads without "lead" in its name, so the old guess (/lead/i on filename)
-- mislabels it — and hides it from the Leads page's import log.

ALTER TABLE public.dms_import_logs
  ADD COLUMN IF NOT EXISTS target_table TEXT CHECK (target_table IN ('leads', 'sales')),
  ADD COLUMN IF NOT EXISTS profile_name TEXT,  -- import profile used; NULL = default rules
  ADD COLUMN IF NOT EXISTS header_row   INTEGER; -- 1-based row the column names were read from

-- Existing rows predate profiles, so the file-name rule was what decided
-- them — backfilling with that same rule is exact, not a guess. Rows with no
-- file (no attachment / unknown sender) stay NULL.
UPDATE public.dms_import_logs
SET target_table = CASE WHEN filename ~* 'lead' THEN 'leads' ELSE 'sales' END
WHERE target_table IS NULL AND filename IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_dms_import_logs_org_target
  ON public.dms_import_logs (organization_id, target_table, received_at DESC);
