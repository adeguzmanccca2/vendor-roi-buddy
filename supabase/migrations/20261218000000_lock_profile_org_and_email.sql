-- Stop users moving themselves into another dealership.
--
-- "Users can update their own profile" lets a user update ANY column of
-- their own profiles row, including organization_id and email. Both were
-- trusted elsewhere:
--
--   * user_can_access_org() had a legacy fallback,
--       OR get_user_org(auth.uid()) = _org_id
--     where get_user_org reads profiles.organization_id. A client could set
--     their own profile to another dealership's id and every
--     user_can_access_org policy (leads, sales, vendors, ...) let them in.
--     Verified against production in a rolled-back transaction: a client
--     went from 0 to all of another dealership's sales and leads. The
--     crm_* policies compare against get_user_org directly.
--   * invitations' "Users can view own invitations" matches on
--     profiles.email, so rewriting it exposed someone else's pending
--     invitation, token included.
--
-- 1. Only admins may change a profile's organization_id, email or user_id.
--    The check applies only to statements issued by API roles
--    (authenticated/anon). Inside a SECURITY DEFINER function such as
--    accept_invitation(), current_user is the function owner, so invite
--    acceptance keeps working; the service role (server functions,
--    webhooks) and the SQL editor are not affected either.
CREATE OR REPLACE FUNCTION public.guard_profile_protected_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND NOT COALESCE(public.has_role(auth.uid(), 'admin'), false)
     AND (NEW.organization_id IS DISTINCT FROM OLD.organization_id
          OR NEW.email IS DISTINCT FROM OLD.email
          OR NEW.user_id IS DISTINCT FROM OLD.user_id)
  THEN
    RAISE EXCEPTION 'Only an admin can change a profile''s dealership, email or user'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_profile_protected_columns ON public.profiles;
CREATE TRIGGER guard_profile_protected_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_protected_columns();

-- 2. Drop the legacy profiles.organization_id fallback from the access
--    check. Every client's access already comes from user_organizations
--    (checked before this migration: 0 non-admin profiles relied on the
--    fallback). Membership is now the only way in for non-admins.
CREATE OR REPLACE FUNCTION public.user_can_access_org(_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT
    -- Service-role / SQL-editor callers have no JWT.
    auth.uid() IS NULL
    OR has_role(auth.uid(), 'admin')
    OR EXISTS (
      SELECT 1 FROM public.user_organizations
      WHERE user_id = auth.uid() AND organization_id = _org_id
    )
$$;
