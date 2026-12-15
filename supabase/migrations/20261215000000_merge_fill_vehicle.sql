-- Merging left some vehicle details behind:
--   * the CRM lead's VIN was skipped whenever the older lead had a stock #,
--     even when a person had looked at both and chosen to merge;
--   * a vehicle that was only punctuation (",") counted as filled in.
-- This fixes both for new merges, and repairs merges already done (they still
-- undo cleanly). Safe to run more than once.

-- What the kept lead (_k) should take from the CRM copy (_n) about the vehicle.
CREATE OR REPLACE FUNCTION public._lead_vehicle_fill(_k JSONB, _n JSONB, _automatic BOOLEAN)
RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE SET search_path = public
AS $$
DECLARE
  f JSONB := '{}'; c TEXT;
  k JSONB := '{}'; n JSONB := '{}';  -- comparison keys; absent = blank
BEGIN
  FOREACH c IN ARRAY ARRAY['vehicle_of_interest', 'vehicle_year', 'vehicle_make', 'vehicle_model', 'type_of_vehicle', 'stock_number', 'vin'] LOOP
    k := k || jsonb_build_object(c, nullif(lower(regexp_replace(_k->>c, '[^[:alnum:]]', '', 'g')), ''));
    n := n || jsonb_build_object(c, nullif(lower(regexp_replace(_n->>c, '[^[:alnum:]]', '', 'g')), ''));
  END LOOP;

  -- Merged by hand: a person looked at both, so every blank gets filled.
  -- Automatic: take nothing if they are provably different vehicles.
  FOREACH c IN ARRAY ARRAY['vin', 'stock_number', 'vehicle_year', 'vehicle_make'] LOOP
    IF _automatic AND k->>c <> n->>c THEN RETURN '{}'; END IF;
  END LOOP;

  FOREACH c IN ARRAY ARRAY['vehicle_of_interest', 'vehicle_year', 'vehicle_make', 'vehicle_model', 'type_of_vehicle', 'stock_number', 'vin'] LOOP
    -- A stock # already says which vehicle. With nobody looking, only take
    -- the CRM's VIN if it is shown to be that same one (same stock #, or a
    -- stock # that is the end of the VIN).
    CONTINUE WHEN c = 'vin' AND _automatic AND k->>'stock_number' IS NOT NULL
      AND NOT coalesce(k->>'stock_number' = n->>'stock_number', false)
      AND NOT coalesce(length(k->>'stock_number') >= 6 AND right(n->>'vin', length(k->>'stock_number')) = k->>'stock_number', false);
    IF k->>c IS NULL AND n->>c IS NOT NULL THEN
      f := f || jsonb_build_object(c, _n->c);
    END IF;
  END LOOP;
  RETURN f;
END;
$$;
REVOKE ALL ON FUNCTION public._lead_vehicle_fill(JSONB, JSONB, BOOLEAN) FROM PUBLIC, anon, authenticated;

-- Same as 20261214000000 except the vehicle part now uses the function above.
CREATE OR REPLACE FUNCTION public._merge_lead(_org_id UUID, _lead_id UUID, _automatic BOOLEAN)
RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  n public.leads; k public.leads;
  nj JSONB; kj JSONB;
  f JSONB := '{}';      -- what gets filled in on the kept lead
  c TEXT;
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

  f := f || public._lead_vehicle_fill(kj, nj, _automatic);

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

-- Repair merges already done: fill only what is still blank on the kept lead,
-- and record it in "filled" so undo takes it back out.
DO $$
DECLARE m public.lead_merges; l public.leads; f JSONB; c TEXT; orgs UUID[] := '{}'; o UUID;
BEGIN
  FOR m IN SELECT * FROM public.lead_merges WHERE undone_at IS NULL AND kept_lead_id IS NOT NULL ORDER BY merged_at LOOP
    SELECT * INTO l FROM public.leads WHERE id = m.kept_lead_id FOR UPDATE;
    CONTINUE WHEN NOT FOUND;
    f := public._lead_vehicle_fill(to_jsonb(l), m.removed_lead, m.automatic);
    CONTINUE WHEN f = '{}';
    FOR c IN SELECT jsonb_object_keys(f) LOOP
      EXECUTE format('UPDATE public.leads SET %1$I = (jsonb_populate_record(NULL::public.leads, $1)).%1$I WHERE id = $2', c)
        USING f, l.id;
    END LOOP;
    UPDATE public.lead_merges SET filled = filled || f WHERE id = m.id;
    IF NOT l.organization_id = ANY (orgs) THEN orgs := orgs || l.organization_id; END IF;
  END LOOP;
  -- A VIN filled in may now match a sale.
  FOREACH o IN ARRAY orgs LOOP
    PERFORM public.attribute_sale_credits_for_org(o);
  END LOOP;
END $$;
