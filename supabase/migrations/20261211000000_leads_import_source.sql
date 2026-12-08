-- Record HOW each lead came in, shown as its Origin on the Leads page:
--
--   email   emailed CRM/DMS file (api/inbound-email/dms.ts) — import_label is
--           the email import profile's name, or the file name
--   csv     the Upload leads page — import_label is the uploaded file name
--   api     the receive-leads webhook
--   cdk     CDK Fortellis sync
--   manual  added by hand on the Leads page
--
-- Before this, nothing on a lead said where it came from, so emailed leads
-- looked exactly like uploaded or hand-entered ones.

ALTER TABLE public.leads
  ADD COLUMN IF NOT EXISTS import_source TEXT
    CHECK (import_source IN ('email', 'csv', 'api', 'cdk', 'manual')),
  ADD COLUMN IF NOT EXISTS import_label TEXT;

CREATE INDEX IF NOT EXISTS idx_leads_org_import_source
  ON public.leads (organization_id, import_source);

-- dms.ts sets import_source itself. Every other path is told apart by what it
-- already writes, so none of them (nor the receive-leads / CDK edge
-- functions) needs a redeploy to be labeled.
CREATE OR REPLACE FUNCTION public.set_lead_import_source()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.import_source IS NULL THEN
    NEW.import_source := CASE
      WHEN NEW.cdk_opportunity_id IS NOT NULL THEN 'cdk'
      WHEN NEW.raw_upload_id IS NOT NULL THEN 'csv'
      WHEN NEW.manual_override THEN 'manual'   -- Leads page "Add lead"
      ELSE 'api'                               -- receive-leads webhook
    END;
  END IF;
  IF NEW.import_label IS NULL AND NEW.raw_upload_id IS NOT NULL THEN
    SELECT u.filename INTO NEW.import_label FROM public.raw_lead_uploads u WHERE u.id = NEW.raw_upload_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_lead_import_source ON public.leads;
CREATE TRIGGER trg_set_lead_import_source
  BEFORE INSERT ON public.leads
  FOR EACH ROW EXECUTE FUNCTION public.set_lead_import_source();

-- ---------------------------------------------------------------------------
-- Backfill existing leads, most certain first. Leads none of these identify
-- stay NULL and show as "Unknown".
-- ---------------------------------------------------------------------------

-- CDK and CSV: the lead row itself says so.
UPDATE public.leads SET import_source = 'cdk'
WHERE import_source IS NULL AND cdk_opportunity_id IS NOT NULL;

UPDATE public.leads l
SET import_source = 'csv', import_label = u.filename
FROM public.raw_lead_uploads u
WHERE l.import_source IS NULL AND l.raw_upload_id = u.id;

UPDATE public.leads SET import_source = 'csv'
WHERE import_source IS NULL AND raw_upload_id IS NOT NULL;

-- Email: dms.ts writes a dms_import_logs row right after saving a file's
-- leads (processed_at), so a lead of that dealership created in the minutes
-- before a leads import log that imported rows came from that email.
UPDATE public.leads l
SET import_source = 'email', import_label = coalesce(g.profile_name, g.filename)
FROM public.dms_import_logs g
WHERE l.import_source IS NULL
  AND l.dedup_hash IS NOT NULL
  AND g.organization_id = l.organization_id
  AND g.rows_imported > 0
  AND coalesce(g.target_table, CASE WHEN g.filename ~* 'lead' THEN 'leads' ELSE 'sales' END) = 'leads'
  AND l.created_at BETWEEN g.processed_at - interval '5 minutes' AND g.processed_at + interval '5 seconds';

-- Hand-entered leads (manual_override is also set when a lead is edited, so
-- an edited webhook lead may show as manual — best effort for old leads only).
UPDATE public.leads SET import_source = 'manual'
WHERE import_source IS NULL AND manual_override;

-- The webhook is the remaining path that sets dedup_hash.
UPDATE public.leads SET import_source = 'api'
WHERE import_source IS NULL AND dedup_hash IS NOT NULL;
