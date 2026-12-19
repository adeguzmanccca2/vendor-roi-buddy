-- Make the second sign-in step a real lock, not just a screen.
--
-- The app asks for an emailed code (or, for users who set one up, an
-- authenticator app code) after the password. Until now only the app's screens
-- enforced that: someone with a stolen password could get a session straight
-- from Supabase's password sign-in and read their dealership's data without
-- either code. From here the DATABASE refuses data to such a session.
--
-- A session is "verified" when, per the claims Supabase puts in its JWT:
--   * it reached aal2 (the authenticator app code was entered), or
--   * it was opened with the emailed code (amr method 'otp') AND the user has
--     no authenticator app and is not an admin. Admins and users with an app
--     must reach aal2.
-- A password-only session (amr 'password' at aal1) gets nothing.
--
-- Where it is enforced:
--   1. A RESTRICTIVE policy on every table that has policies, so it applies on
--      top of (AND-ed with) whatever the permissive policies allow. profiles and
--      user_roles still let you read your OWN row, which the app needs to know
--      who you are and send an admin to set up their authenticator.
--   2. has_role() and user_can_access_org(), which SECURITY DEFINER functions
--      (attribution, merges, logo upload, admin unlock) and the edge functions
--      use to authorise callers. Those bypass table policies, so they need
--      their own check.
-- Server code using the service-role key (auth.uid() is null) is unaffected.
--
-- Also tidies up items flagged by the Supabase security advisor:
--   * four policies that applied to logged-out visitors ("public") now apply
--     to signed-in users only, as intended;
--   * logged-out visitors can no longer call the internal helper functions;
--   * lead_name_key gets a fixed search_path.

-- 1. The check --------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.session_is_verified()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid    uuid  := auth.uid();
  claims jsonb := auth.jwt();
BEGIN
  -- No signed-in user: service-role server code, or a logged-out visitor.
  -- Other policies decide those; this check is only about user sessions.
  IF uid IS NULL THEN
    RETURN true;
  END IF;

  -- Authenticator app code entered this session. Checked first: it needs no
  -- lookups, which matters because policies call this for many rows.
  IF claims->>'aal' = 'aal2' THEN
    RETURN true;
  END IF;

  -- Users with an authenticator app, and every admin, must use the app.
  IF EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = uid AND f.status = 'verified')
     OR EXISTS (SELECT 1 FROM public.user_roles r WHERE r.user_id = uid AND r.role = 'admin') THEN
    RETURN false;
  END IF;

  -- Everyone else: the session must come from the emailed code.
  RETURN EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(claims->'amr', '[]'::jsonb)) a
    WHERE a->>'method' = 'otp'
  );
END;
$$;

COMMENT ON FUNCTION public.session_is_verified() IS
  'True when the signed-in session passed the second sign-in step: aal2, or '
  'the emailed code for users with no authenticator app who are not admins. '
  'True when no user is signed in (service role). See migration 20261219000000.';

-- 2. Authorisation helpers -----------------------------------------------------

-- Your own admin role only counts in a verified session. Other users' roles
-- (checked by admins, triggers, service code) are reported as they are.
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role) THEN false
    WHEN _user_id IS DISTINCT FROM auth.uid() THEN true
    ELSE public.session_is_verified()
  END
$$;

-- Unchanged apart from requiring a verified session for members. (Admins get
-- the same through has_role above.)
CREATE OR REPLACE FUNCTION public.user_can_access_org(_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    auth.uid() IS NULL
    OR has_role(auth.uid(), 'admin')
    OR (
      EXISTS (
        SELECT 1 FROM public.user_organizations
        WHERE user_id = auth.uid() AND organization_id = _org_id
      )
      AND public.session_is_verified()
    )
$$;

-- 3. Restrictive policies ------------------------------------------------------

-- Every table that has policies. Tables without any (auth_rate_limits,
-- inventory_*) are already closed to signed-in users.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT DISTINCT c.relname
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname NOT IN ('profiles', 'user_roles')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Require verified sign-in" ON public.%I', t);
    EXECUTE format(
      'CREATE POLICY "Require verified sign-in" ON public.%I AS RESTRICTIVE FOR ALL TO authenticated '
      'USING ((SELECT public.session_is_verified())) WITH CHECK ((SELECT public.session_is_verified()))',
      t
    );
  END LOOP;
END;
$$;

-- Your own profile and roles stay readable, so the app knows who you are and
-- can send an admin to set up their authenticator before anything else.
DROP POLICY IF EXISTS "Require verified sign-in" ON public.profiles;
CREATE POLICY "Require verified sign-in" ON public.profiles
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (user_id = auth.uid() OR (SELECT public.session_is_verified()))
  WITH CHECK (user_id = auth.uid() OR (SELECT public.session_is_verified()));

DROP POLICY IF EXISTS "Require verified sign-in" ON public.user_roles;
CREATE POLICY "Require verified sign-in" ON public.user_roles
  AS RESTRICTIVE FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR (SELECT public.session_is_verified()));
-- Changing roles needs a verified session. One policy per command: a FOR ALL
-- policy would also cover SELECT and hide your own role again.
DROP POLICY IF EXISTS "Require verified sign-in to add roles" ON public.user_roles;
CREATE POLICY "Require verified sign-in to add roles" ON public.user_roles
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK ((SELECT public.session_is_verified()));
DROP POLICY IF EXISTS "Require verified sign-in to change roles" ON public.user_roles;
CREATE POLICY "Require verified sign-in to change roles" ON public.user_roles
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING ((SELECT public.session_is_verified()))
  WITH CHECK ((SELECT public.session_is_verified()));
DROP POLICY IF EXISTS "Require verified sign-in to remove roles" ON public.user_roles;
CREATE POLICY "Require verified sign-in to remove roles" ON public.user_roles
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING ((SELECT public.session_is_verified()));

-- 4. Advisor clean-ups ---------------------------------------------------------

-- These applied to logged-out visitors too; they only make sense signed in.
ALTER POLICY "Org members can manage their credentials" ON public.api_credentials TO authenticated;
ALTER POLICY "org members can manage lead_reports" ON public.lead_reports TO authenticated;
ALTER POLICY "Clients can view their own organization" ON public.organizations TO authenticated;
ALTER POLICY "Clients can view profiles in their org" ON public.profiles TO authenticated;

-- Internal helpers: signed-in users and server code only. get_invitation_by_token
-- stays open: the accept-invite page uses it before the person has an account.
REVOKE EXECUTE ON FUNCTION public.session_is_verified() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.user_can_access_org(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_user_org(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.accept_invitation(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.session_is_verified() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.user_can_access_org(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_user_org(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.accept_invitation(text) TO authenticated, service_role;

ALTER FUNCTION public.lead_name_key(text, text, text) SET search_path = public;

NOTIFY pgrst, 'reload schema';
