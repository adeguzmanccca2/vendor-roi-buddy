-- Inbound email (api/inbound-email/dms.ts) routes an emailed DMS export to a
-- dealership by the sender's domain, matched against
-- api_credentials.sender_domain. The Integrations page now lets admins set
-- that domain. This trigger makes the rules hold server-side too:
--
-- 1. Only admins may set/change sender_domain or location_label. The
--    "Members manage their orgs api credentials" RLS policy lets dealership
--    users edit their own credential rows; without this a client could claim
--    another dealership's domain (or gmail.com) and receive its files.
--    auth.uid() IS NULL = service role / SQL editor, which stays allowed.
-- 2. Domains are stored lowercase/trimmed with no leading '@', the exact
--    form dms.ts looks up.
-- 3. Public mailbox domains are refused (keep in sync with
--    src/lib/senderDomain.ts FREE_MAIL_DOMAINS).

CREATE OR REPLACE FUNCTION public.guard_api_credentials_sender_domain()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  NEW.sender_domain := NULLIF(ltrim(lower(btrim(NEW.sender_domain)), '@'), '');
  NEW.location_label := NULLIF(btrim(NEW.location_label), '');

  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin')
     AND (
       (TG_OP = 'INSERT' AND (NEW.sender_domain IS NOT NULL OR NEW.location_label IS NOT NULL))
       OR (TG_OP = 'UPDATE' AND (
             NEW.sender_domain IS DISTINCT FROM OLD.sender_domain
             OR NEW.location_label IS DISTINCT FROM OLD.location_label))
     )
  THEN
    RAISE EXCEPTION 'Only admins can change the allowed sender domain'
      USING ERRCODE = '42501';
  END IF;

  IF NEW.sender_domain = ANY (ARRAY[
    'gmail.com','googlemail.com','yahoo.com','ymail.com','hotmail.com',
    'outlook.com','live.com','msn.com','aol.com','icloud.com','me.com',
    'mac.com','proton.me','protonmail.com','gmx.com','mail.com',
    'zoho.com','yandex.com','comcast.net','verizon.net','att.net'
  ]) THEN
    RAISE EXCEPTION '% is a public email provider and cannot be an allowed sender domain', NEW.sender_domain
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_api_credentials_sender_domain ON public.api_credentials;
CREATE TRIGGER trg_guard_api_credentials_sender_domain
  BEFORE INSERT OR UPDATE ON public.api_credentials
  FOR EACH ROW EXECUTE FUNCTION public.guard_api_credentials_sender_domain();
