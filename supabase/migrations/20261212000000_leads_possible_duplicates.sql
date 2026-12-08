-- Flag emailed leads that look like a lead the dealership already has, so a
-- person can decide — on the Leads > Possible Duplicates page — whether to
-- keep both or remove one.
--
-- WHY not skip them at import: the email importer's own duplicate check
-- (dedup_hash) only catches the exact same record emailed twice. The same
-- customer arriving from a vendor's CSV upload and from the CRM report has a
-- different hash (different date, source, vehicle text) — and may or may not
-- be a real duplicate (e.g. two separate inquiries), so the person decides.
--
-- api/inbound-email/dms.ts sets these when a new emailed lead has the same
-- phone or email as an existing lead of that dealership whose lead date is
-- within 30 days (src/lib/emailImportRows.ts matchPossibleDuplicates).

ALTER TABLE public.leads
  -- The existing lead it matched. SET NULL if that lead is deleted later.
  ADD COLUMN IF NOT EXISTS possible_duplicate_of UUID REFERENCES public.leads(id) ON DELETE SET NULL,
  -- What matched: 'phone', 'email' or 'phone, email'.
  ADD COLUMN IF NOT EXISTS duplicate_match TEXT,
  -- NULL = not flagged; 'pending' = needs review; 'kept' = reviewed, both kept.
  ADD COLUMN IF NOT EXISTS duplicate_status TEXT CHECK (duplicate_status IN ('pending', 'kept'));

CREATE INDEX IF NOT EXISTS idx_leads_org_duplicate_status
  ON public.leads (organization_id, duplicate_status, created_at DESC)
  WHERE duplicate_status IS NOT NULL;

-- The importer looks existing leads up by phone / email.
CREATE INDEX IF NOT EXISTS idx_leads_org_normalized_phone
  ON public.leads (organization_id, normalized_phone) WHERE normalized_phone IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_org_normalized_email
  ON public.leads (organization_id, normalized_email) WHERE normalized_email IS NOT NULL;

-- How many leads of each emailed file were flagged, for Import Logs.
ALTER TABLE public.dms_import_logs
  ADD COLUMN IF NOT EXISTS possible_duplicates INTEGER NOT NULL DEFAULT 0;
