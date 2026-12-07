-- Email import profiles: per-sender-domain rules for reading emailed exports
-- (api/inbound-email/dms.ts). Before this, the importer decided everything
-- itself: "lead" in the file name = leads (else sales), row 1 = header, and a
-- fixed list of recognized header names. Real exports break all three — e.g.
-- Bayshore's "Dealership_Unsold_Details-2026122.xls" is a leads file with no
-- "lead" in its name, four title lines above the header, and headers like
-- "Date In" that no fixed list knows.
--
-- WHY keyed by sender_domain, not organization: one domain can feed several
-- dealerships through a single file split by a 'location' column (see
-- 20260828000000_multi_location_email_routing.sql), so how to READ the file
-- belongs to the domain. One domain can have several profiles — one per kind
-- of file it sends — told apart by filename_pattern.
--
-- column_map: { "<field key>": "<header text>" | ["<header>", "<fallback>", ...] }
-- Field keys are defined in src/lib/emailImport.ts (LEAD_FIELDS / SALE_FIELDS).

CREATE TABLE public.email_import_profiles (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_domain     TEXT NOT NULL,
  name              TEXT NOT NULL,
  -- Plain text = file name contains it; with * or ? = whole-name wildcard. Case-insensitive.
  filename_pattern  TEXT NOT NULL,
  target_table      TEXT NOT NULL CHECK (target_table IN ('leads', 'sales')),
  -- 1-based row number of the header row; NULL = detect automatically.
  header_row        INTEGER CHECK (header_row IS NULL OR header_row BETWEEN 1 AND 100),
  column_map        JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(column_map) = 'object'),
  is_active         BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (btrim(name) <> ''),
  CHECK (btrim(filename_pattern) <> '')
);

CREATE INDEX idx_email_import_profiles_domain ON public.email_import_profiles (sender_domain);
CREATE UNIQUE INDEX idx_email_import_profiles_domain_pattern
  ON public.email_import_profiles (sender_domain, lower(filename_pattern));

-- Store the domain in the exact form dms.ts looks up (same rule as
-- guard_api_credentials_sender_domain in 20261104000000).
CREATE OR REPLACE FUNCTION public.normalize_email_import_profile()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.sender_domain := ltrim(lower(btrim(NEW.sender_domain)), '@');
  NEW.name := btrim(NEW.name);
  NEW.filename_pattern := btrim(NEW.filename_pattern);
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_normalize_email_import_profile
  BEFORE INSERT OR UPDATE ON public.email_import_profiles
  FOR EACH ROW EXECUTE FUNCTION public.normalize_email_import_profile();

CREATE TRIGGER set_email_import_profiles_updated_at
  BEFORE UPDATE ON public.email_import_profiles
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.email_import_profiles ENABLE ROW LEVEL SECURITY;

-- Admin-only, like sender_domain itself: a profile decides which table an
-- emailed file lands in, so dealership users can't change it. dms.ts reads
-- with the service role, which bypasses RLS.
CREATE POLICY "Admins manage email import profiles"
  ON public.email_import_profiles FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));
