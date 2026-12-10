-- Merge an emailed (CRM) lead into the lead it duplicates, instead of
-- deleting one of them by hand.
--
-- WHY merge: sale credits (sale_attributions.lead_id ON DELETE CASCADE) hang
-- off the older lead, so deleting it to keep the fuller CRM copy silently
-- drops a vendor's sale credit. A merge keeps the older lead — its id,
-- vendor and credits — fills in only its BLANK fields from the CRM copy, and
-- removes the copy. Both originals are saved in lead_merges for undo.
--
-- Clear matches merge automatically once a dealership turns that on
-- (lead_merge_settings); everything else waits for a person.

CREATE TABLE IF NOT EXISTS public.lead_merges (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kept_lead_id     UUID REFERENCES public.leads(id) ON DELETE SET NULL,
  kept_before      JSONB NOT NULL,              -- the older lead, before
  removed_lead     JSONB NOT NULL,              -- the CRM copy, whole
  filled           JSONB NOT NULL DEFAULT '{}', -- column -> value filled in on the kept lead
  moved_credits    UUID[] NOT NULL DEFAULT '{}',
  dropped_credits  JSONB NOT NULL DEFAULT '[]',
  moved_sales      UUID[] NOT NULL DEFAULT '{}',
  automatic        BOOLEAN NOT NULL DEFAULT false,
  merged_by        UUID DEFAULT auth.uid(),
  merged_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_lead_merges_org ON public.lead_merges (organization_id, merged_at DESC);
CREATE INDEX IF NOT EXISTS idx_lead_merges_kept ON public.lead_merges (kept_lead_id);

ALTER TABLE public.lead_merges ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Members view their orgs lead merges" ON public.lead_merges;
-- Read only: rows are written by the functions below.
CREATE POLICY "Members view their orgs lead merges" ON public.lead_merges
  FOR SELECT TO authenticated USING (public.user_can_access_org(organization_id));

CREATE TABLE IF NOT EXISTS public.lead_merge_settings (
  organization_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  auto_merge      BOOLEAN NOT NULL DEFAULT false,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.lead_merge_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Members manage their orgs merge settings" ON public.lead_merge_settings;
CREATE POLICY "Members manage their orgs merge settings" ON public.lead_merge_settings
  FOR ALL TO authenticated
  USING (public.user_can_access_org(organization_id))
  WITH CHECK (public.user_can_access_org(organization_id));

-- Name as a comparison key: case, punctuation and spacing don't matter.
CREATE OR REPLACE FUNCTION public.lead_name_key(_first TEXT, _last TEXT, _full TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(regexp_replace(lower(coalesce(
    nullif(btrim(concat_ws(' ', nullif(btrim(_first), ''), nullif(btrim(_last), ''))), ''), _full, '')),
    '[^[:alnum:]]+', ' ', 'g'));
$$;

-- Every flagged lead waiting for review, and whether it is a clear match.
-- reasons = why a person should look at it ('{}' = clear).
CREATE OR REPLACE FUNCTION public.lead_merge_candidates(_org_id UUID)
RETURNS TABLE (lead_id UUID, keep_id UUID, safe BOOLEAN, reasons TEXT[])
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT public.user_can_access_org(_org_id) THEN
    RAISE EXCEPTION 'Not authorized for organization %', _org_id;
  END IF;
  RETURN QUERY
  WITH pairs AS (
    SELECT n.id AS nid, k.id AS kid,
      n.import_source AS n_src, k.import_source AS k_src,
      public.lead_name_key(n.customer_first_name, n.customer_last_name, n.customer_full_name) AS n_name,
      public.lead_name_key(k.customer_first_name, k.customer_last_name, k.customer_full_name) AS k_name,
      (n.normalized_phone = k.normalized_phone) IS TRUE OR (n.normalized_email = k.normalized_email) IS TRUE AS contact_ok,
      n.lead_date AS n_date, k.lead_date AS k_date,
      n.vendor_id AS n_vendor, k.vendor_id AS k_vendor, k.manual_override AS k_manual,
      nullif(lower(btrim(n.source_label)), '') AS n_source,
      nullif(lower(btrim(k.source_label)), '') AS k_source,
      lower(btrim(v.name)) AS k_vendor_name,
      nullif(upper(btrim(n.vin)), '') AS n_vin, nullif(upper(btrim(k.vin)), '') AS k_vin,
      nullif(upper(btrim(n.stock_number)), '') AS n_stock, nullif(upper(btrim(k.stock_number)), '') AS k_stock,
      n.sale_id AS n_sale,
      count(*) OVER (PARTITION BY k.id) AS same_keep,
      EXISTS (
        SELECT 1 FROM public.lead_merges m
        WHERE m.kept_lead_id = k.id AND m.undone_at IS NULL
          AND (m.removed_lead->>'dedup_hash') IS DISTINCT FROM n.dedup_hash
      ) AS already_merged
    FROM public.leads n
    JOIN public.leads k ON k.id = n.possible_duplicate_of AND k.organization_id = n.organization_id AND k.id <> n.id
    LEFT JOIN public.vendors v ON v.id = k.vendor_id
    WHERE n.organization_id = _org_id AND n.duplicate_status = 'pending'
  ),
  judged AS (
    SELECT p.nid, p.kid, array_remove(ARRAY[
      CASE WHEN p.n_src IS DISTINCT FROM 'email' THEN 'not an emailed lead' END,
      -- Two CRM records are two leads to the CRM; a person decides.
      CASE WHEN p.k_src = 'email' THEN 'both came from the CRM' END,
      CASE WHEN NOT p.contact_ok THEN 'phone and email no longer match' END,
      CASE WHEN p.n_name = '' OR p.n_name <> p.k_name THEN 'different name'
           WHEN p.n_name ~ '(unknown|private caller|wireless caller|no first name|no last name)' THEN 'no real name' END,
      CASE WHEN p.n_date IS NULL OR p.k_date IS NULL THEN 'missing lead date'
           WHEN abs(extract(epoch FROM p.n_date - p.k_date)) > 3 * 86400 THEN 'dates more than 3 days apart' END,
      CASE WHEN p.n_vendor IS NOT NULL AND p.k_vendor IS NOT NULL AND p.n_vendor <> p.k_vendor THEN 'different vendor'
           WHEN p.n_vendor IS NOT NULL AND p.k_vendor IS NULL AND p.k_manual THEN 'vendor was set by hand'
           -- No Source Rule covers the CRM's source, so it may be another vendor.
           WHEN p.n_vendor IS NULL AND p.k_vendor IS NOT NULL AND p.n_source IS NOT NULL
                AND p.n_source IS DISTINCT FROM p.k_source AND p.n_source IS DISTINCT FROM p.k_vendor_name
             THEN 'CRM source has no vendor rule' END,
      CASE WHEN p.n_vin <> p.k_vin THEN 'different VIN' END,
      CASE WHEN p.n_stock <> p.k_stock THEN 'different stock #' END,
      CASE WHEN p.n_sale IS NOT NULL THEN 'CRM lead is linked to a sale' END,
      CASE WHEN p.same_keep > 1 OR p.already_merged THEN 'more than one CRM lead matches it' END
    ]::TEXT[], NULL) AS why
    FROM pairs p
  )
  SELECT j.nid, j.kid, cardinality(j.why) = 0, j.why FROM judged j;
END;
$$;

-- Internal: merge one flagged lead into the lead it matched. Callers check
-- access first; nobody can call this directly (see REVOKE below).
CREATE OR REPLACE FUNCTION public._merge_lead(_org_id UUID, _lead_id UUID, _automatic BOOLEAN)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  n public.leads; k public.leads;
  nj JSONB; kj JSONB;
  f JSONB := '{}';      -- what gets filled in on the kept lead
  c TEXT;
  same_vehicle BOOLEAN;
  kept_vendor UUID;
  moved UUID[]; dropped JSONB; sales_moved UUID[];
BEGIN
  SELECT * INTO n FROM public.leads
   WHERE id = _lead_id AND organization_id = _org_id AND duplicate_status = 'pending' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO k FROM public.leads
   WHERE id = n.possible_duplicate_of AND id <> n.id AND organization_id = _org_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  nj := to_jsonb(n); kj := to_jsonb(k);

  -- Fill blanks only; a value the kept lead already has always wins.
  IF public.lead_name_key(k.customer_first_name, k.customer_last_name, k.customer_full_name) = '' THEN
    f := f || jsonb_build_object('customer_first_name', n.customer_first_name,
      'customer_last_name', n.customer_last_name, 'customer_full_name', n.customer_full_name);
  END IF;
  IF nullif(btrim(k.customer_phone), '') IS NULL AND k.normalized_phone IS NULL AND n.customer_phone IS NOT NULL THEN
    f := f || jsonb_build_object('customer_phone', n.customer_phone, 'normalized_phone', n.normalized_phone);
  END IF;
  IF nullif(btrim(k.customer_email), '') IS NULL AND k.normalized_email IS NULL AND n.customer_email IS NOT NULL THEN
    f := f || jsonb_build_object('customer_email', n.customer_email, 'normalized_email', n.normalized_email);
  END IF;
  -- A vendor set (or cleared) by hand is left alone.
  IF k.vendor_id IS NULL AND NOT k.manual_override AND n.vendor_id IS NOT NULL THEN
    f := f || jsonb_build_object('vendor_id', n.vendor_id);
  END IF;

  FOREACH c IN ARRAY ARRAY['source_label', 'type_of_leads', 'notes', 'lead_date', 'sale_id', 'dedup_hash'] LOOP
    IF nullif(btrim(kj->>c), '') IS NULL AND nullif(btrim(nj->>c), '') IS NOT NULL THEN
      f := f || jsonb_build_object(c, nj->c);
    END IF;
  END LOOP;

  -- Vehicle details only if the two aren't provably about different vehicles.
  same_vehicle := NOT coalesce(upper(btrim(k.vin)) <> upper(btrim(n.vin)) AND btrim(k.vin) <> '' AND btrim(n.vin) <> '', false)
    AND NOT coalesce(upper(btrim(k.stock_number)) <> upper(btrim(n.stock_number)) AND btrim(k.stock_number) <> '' AND btrim(n.stock_number) <> '', false)
    AND NOT coalesce(k.vehicle_year <> n.vehicle_year, false)
    AND NOT coalesce(lower(btrim(k.vehicle_make)) <> lower(btrim(n.vehicle_make)), false);
  IF same_vehicle THEN
    FOREACH c IN ARRAY ARRAY['vehicle_of_interest', 'vehicle_year', 'vehicle_make', 'vehicle_model', 'type_of_vehicle', 'stock_number', 'vin'] LOOP
      -- A stock # already says which vehicle; don't guess that the CRM's VIN is the same one.
      CONTINUE WHEN c = 'vin' AND nullif(btrim(k.stock_number), '') IS NOT NULL;
      IF nullif(btrim(kj->>c), '') IS NULL AND nullif(btrim(nj->>c), '') IS NOT NULL THEN
        f := f || jsonb_build_object(c, nj->c);
      END IF;
    END LOOP;
  END IF;

  kept_vendor := coalesce(k.vendor_id, (f->>'vendor_id')::UUID);

  -- Sale credits the CRM copy earned: same vendor (or pinned by hand) moves
  -- to the kept lead; another vendor's goes with the copy, saved for undo.
  SELECT coalesce(jsonb_agg(to_jsonb(a)), '[]') INTO dropped FROM public.sale_attributions a
   WHERE a.lead_id = n.id AND a.matched_on <> 'manual' AND a.vendor_id IS DISTINCT FROM kept_vendor;
  WITH u AS (
    UPDATE public.sale_attributions a SET lead_id = k.id
     WHERE a.lead_id = n.id AND (a.matched_on = 'manual' OR a.vendor_id IS NOT DISTINCT FROM kept_vendor)
    RETURNING a.id)
  SELECT coalesce(array_agg(u.id), '{}') INTO moved FROM u;
  WITH u AS (
    UPDATE public.sales s SET lead_id = k.id WHERE s.lead_id = n.id RETURNING s.id)
  SELECT coalesce(array_agg(u.id), '{}') INTO sales_moved FROM u;
  UPDATE public.leads SET possible_duplicate_of = k.id WHERE possible_duplicate_of = n.id AND id <> k.id;

  -- Delete first: the kept lead may take over the copy's unique dedup_hash,
  -- so emailing the same report again skips it instead of re-importing.
  DELETE FROM public.leads WHERE id = n.id;
  FOR c IN SELECT jsonb_object_keys(f) LOOP
    EXECUTE format('UPDATE public.leads SET %1$I = (jsonb_populate_record(NULL::public.leads, $1)).%1$I WHERE id = $2', c)
      USING f, k.id;
  END LOOP;

  INSERT INTO public.lead_merges (organization_id, kept_lead_id, kept_before, removed_lead, filled,
    moved_credits, dropped_credits, moved_sales, automatic)
  VALUES (_org_id, k.id, kj, nj, f, moved, dropped, sales_moved, _automatic);
  RETURN true;
END;
$$;

-- Merge the chosen flagged leads. Returns how many merged.
CREATE OR REPLACE FUNCTION public.merge_duplicate_leads(_org_id UUID, _lead_ids UUID[])
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE i UUID; done INTEGER := 0;
BEGIN
  IF NOT public.user_can_access_org(_org_id) THEN
    RAISE EXCEPTION 'Not authorized for organization %', _org_id;
  END IF;
  FOREACH i IN ARRAY _lead_ids LOOP
    IF public._merge_lead(_org_id, i, false) THEN done := done + 1; END IF;
  END LOOP;
  RETURN done;
END;
$$;

-- Merge every clear match. _only_if_enabled: what the email importer passes,
-- so nothing merges on its own until the dealership turns it on.
CREATE OR REPLACE FUNCTION public.merge_clear_duplicate_leads(_org_id UUID, _only_if_enabled BOOLEAN DEFAULT false)
RETURNS INTEGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE i UUID; done INTEGER := 0;
BEGIN
  IF NOT public.user_can_access_org(_org_id) THEN
    RAISE EXCEPTION 'Not authorized for organization %', _org_id;
  END IF;
  IF _only_if_enabled AND NOT EXISTS (
    SELECT 1 FROM public.lead_merge_settings WHERE organization_id = _org_id AND auto_merge) THEN
    RETURN 0;
  END IF;
  -- array first: the candidates must not be re-read while leads are merging.
  FOREACH i IN ARRAY coalesce((SELECT array_agg(x.lead_id) FROM public.lead_merge_candidates(_org_id) x WHERE x.safe), '{}') LOOP
    IF public._merge_lead(_org_id, i, true) THEN done := done + 1; END IF;
  END LOOP;
  RETURN done;
END;
$$;

-- Put a merge back: the CRM copy returns (marked reviewed, so it isn't merged
-- again), and the kept lead loses what was filled in unless edited since.
CREATE OR REPLACE FUNCTION public.undo_lead_merge(_merge_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  m public.lead_merges; c TEXT; removed_id UUID; keep_exists BOOLEAN;
BEGIN
  SELECT * INTO m FROM public.lead_merges WHERE id = _merge_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Merge not found'; END IF;
  IF NOT public.user_can_access_org(m.organization_id) THEN
    RAISE EXCEPTION 'Not authorized for organization %', m.organization_id;
  END IF;
  IF m.undone_at IS NOT NULL THEN RAISE EXCEPTION 'This merge was already undone'; END IF;
  removed_id := (m.removed_lead->>'id')::UUID;
  SELECT EXISTS (SELECT 1 FROM public.leads WHERE id = m.kept_lead_id) INTO keep_exists;

  FOR c IN SELECT jsonb_object_keys(m.filled) LOOP
    EXECUTE format('UPDATE public.leads l SET %1$I = (jsonb_populate_record(NULL::public.leads, $1)).%1$I '
      'WHERE l.id = $2 AND to_jsonb(l)->%1$L = $3', c)
      USING m.kept_before, m.kept_lead_id, m.filled->c;
  END LOOP;

  INSERT INTO public.leads
  SELECT (jsonb_populate_record(NULL::public.leads, m.removed_lead || jsonb_build_object(
    'duplicate_status', 'kept',
    'possible_duplicate_of', CASE WHEN keep_exists THEN m.kept_lead_id END))).*;

  UPDATE public.sale_attributions SET lead_id = removed_id
   WHERE id = ANY (m.moved_credits) AND lead_id = m.kept_lead_id;
  INSERT INTO public.sale_attributions
  SELECT r.* FROM jsonb_populate_recordset(NULL::public.sale_attributions, m.dropped_credits) r
   WHERE EXISTS (SELECT 1 FROM public.sales s WHERE s.id = r.sale_id)
     AND EXISTS (SELECT 1 FROM public.vendors v WHERE v.id = r.vendor_id)
  ON CONFLICT DO NOTHING;
  UPDATE public.sales SET lead_id = removed_id WHERE id = ANY (m.moved_sales) AND lead_id = m.kept_lead_id;
  UPDATE public.lead_merges SET undone_at = now() WHERE id = m.id;
END;
$$;

-- WHY revoked: Postgres lets everyone (including not-signed-in visitors with
-- the public key) run new functions, and user_can_access_org() trusts a
-- caller with no login because that is also how the service role looks.
-- These delete leads, so only signed-in users and the importer may run them.
REVOKE ALL ON FUNCTION public._merge_lead(UUID, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.lead_merge_candidates(UUID) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.merge_duplicate_leads(UUID, UUID[]) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.merge_clear_duplicate_leads(UUID, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.undo_lead_merge(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lead_merge_candidates(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_leads(UUID, UUID[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.merge_clear_duplicate_leads(UUID, BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.undo_lead_merge(UUID) TO authenticated, service_role;
