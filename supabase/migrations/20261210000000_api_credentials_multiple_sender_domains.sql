-- Let one dealership accept emailed files from several sender domains, e.g.
-- both the IT vendor that forwards exports (logos-tek.com) and the
-- dealership's own mailbox (bayshoreford.com), so either can send directly.
--
-- api_credentials.sender_domains (TEXT[]) is now the list api/inbound-email/
-- dms.ts matches against. sender_domain is kept, always equal to the first
-- entry, for anything still reading the single column; writing only
-- sender_domain (older app code) still works and becomes a one-entry list.
--
-- Rules (extending 20261104000000_sender_domain_admin_only.sql):
--   * only admins change domains or the location label;
--   * each domain is stored lowercase, trimmed, without '@', no duplicates;
--   * public mailbox domains are refused (keep in sync with
--     src/lib/senderDomain.ts FREE_MAIL_DOMAINS);
--   * two credentials may share a domain only with different location
--     labels — that's how dms.ts tells their rows apart.

ALTER TABLE public.api_credentials
  ADD COLUMN IF NOT EXISTS sender_domains TEXT[] NOT NULL DEFAULT '{}';

UPDATE public.api_credentials
SET sender_domains = ARRAY[sender_domain]
WHERE sender_domain IS NOT NULL AND sender_domains = '{}';

CREATE INDEX IF NOT EXISTS idx_api_credentials_sender_domains
  ON public.api_credentials USING GIN (sender_domains);

CREATE OR REPLACE FUNCTION public.guard_api_credentials_sender_domain()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  d TEXT;
  clash RECORD;
BEGIN
  -- Which column did the caller write? The list wins; a write to only the
  -- single column (older code) replaces the list with that one domain.
  IF TG_OP = 'UPDATE'
     AND NEW.sender_domains IS NOT DISTINCT FROM OLD.sender_domains
     AND NEW.sender_domain IS DISTINCT FROM OLD.sender_domain THEN
    NEW.sender_domains := CASE WHEN NEW.sender_domain IS NULL THEN '{}' ELSE ARRAY[NEW.sender_domain] END;
  ELSIF TG_OP = 'INSERT' AND coalesce(cardinality(NEW.sender_domains), 0) = 0 AND NEW.sender_domain IS NOT NULL THEN
    NEW.sender_domains := ARRAY[NEW.sender_domain];
  END IF;

  -- Normalize: lowercase, trim, strip leading '@', drop blanks and repeats (keep order).
  NEW.sender_domains := coalesce((
    SELECT array_agg(x ORDER BY first_pos)
    FROM (
      SELECT x, min(pos) AS first_pos
      FROM unnest(coalesce(NEW.sender_domains, '{}')) WITH ORDINALITY AS t(raw, pos),
           LATERAL (SELECT NULLIF(ltrim(lower(btrim(raw)), '@'), '') AS x) n
      WHERE x IS NOT NULL
      GROUP BY x
    ) s
  ), '{}');
  NEW.sender_domain := NEW.sender_domains[1];
  NEW.location_label := NULLIF(btrim(NEW.location_label), '');

  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin')
     AND (
       (TG_OP = 'INSERT' AND (cardinality(NEW.sender_domains) > 0 OR NEW.location_label IS NOT NULL))
       OR (TG_OP = 'UPDATE' AND (
             NEW.sender_domains IS DISTINCT FROM OLD.sender_domains
             OR NEW.location_label IS DISTINCT FROM OLD.location_label))
     )
  THEN
    RAISE EXCEPTION 'Only admins can change the allowed sender domains'
      USING ERRCODE = '42501';
  END IF;

  FOREACH d IN ARRAY NEW.sender_domains LOOP
    IF d = ANY (ARRAY[
      'gmail.com','googlemail.com','yahoo.com','ymail.com','hotmail.com',
      'outlook.com','live.com','msn.com','aol.com','icloud.com','me.com',
      'mac.com','proton.me','protonmail.com','gmx.com','mail.com',
      'zoho.com','yandex.com','comcast.net','verizon.net','att.net'
    ]) THEN
      RAISE EXCEPTION '% is a public email provider and cannot be an allowed sender domain', d
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  -- Shared domain needs distinct location labels, or dms.ts can't tell the
  -- dealerships' rows apart.
  IF cardinality(NEW.sender_domains) > 0 THEN
    SELECT c.id, d2 AS domain INTO clash
    FROM public.api_credentials c, unnest(c.sender_domains) AS d2
    WHERE c.id <> NEW.id
      AND d2 = ANY (NEW.sender_domains)
      AND lower(coalesce(c.location_label, '')) = lower(coalesce(NEW.location_label, ''))
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION '% is already used by another dealership with the same location; give each a different location',
        clash.domain USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
