-- Let admins see and clear sign-in blocks from the Admin -> Users page.
--
-- /api/auth/login-request blocks an email after 8 attempts in 15 minutes
-- (auth_rate_limits, bucket 'login:email:<email>'). The block lifts on its own,
-- but an admin may need to let someone back in sooner.
--
-- WHY functions rather than a policy on the table: attempt counts reveal which
-- emails are being tried, so the table stays closed to every browser role and
-- only these two narrow, admin-checked operations are exposed.

-- Emails currently blocked. Keep the 8 / 15 minutes in step with
-- EMAIL_MAX_ATTEMPTS and RATE_WINDOW_SECONDS in api/auth/login-request.ts.
CREATE OR REPLACE FUNCTION public.admin_locked_sign_ins()
RETURNS TABLE (email text, unlocks_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Only an admin can see sign-in blocks' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT substr(arl.bucket_key, length('login:email:') + 1),
           arl.window_started_at + interval '15 minutes'
    FROM public.auth_rate_limits arl
    WHERE arl.bucket_key LIKE 'login:email:%'
      AND arl.attempt_count > 8
      AND arl.window_started_at >= now() - interval '15 minutes';
END;
$$;

-- Clear one email's block. Returns true when there was a block to clear.
CREATE OR REPLACE FUNCTION public.admin_unlock_sign_in(_email text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed integer;
BEGIN
  IF NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Only an admin can unlock sign-in' USING ERRCODE = '42501';
  END IF;
  -- Same key login-request.ts builds: trimmed, lower-cased email.
  DELETE FROM public.auth_rate_limits
  WHERE bucket_key = 'login:email:' || lower(trim(_email));
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_locked_sign_ins() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_unlock_sign_in(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_locked_sign_ins() TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_unlock_sign_in(text) TO authenticated;

NOTIFY pgrst, 'reload schema';
