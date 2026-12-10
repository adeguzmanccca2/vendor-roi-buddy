-- SECURITY: stop visitors who aren't signed in from calling dealership
-- functions.
--
-- user_can_access_org() returns true when there is no login, because that is
-- how the service role (email importer, edge functions) and the SQL editor
-- look. But a visitor using only the app's public key has no login either,
-- and Postgres lets everyone run a new function by default. So anyone who
-- knew a dealership's id could, for example, read customer names and sale
-- prices through preview_sale_attributions_for_org().
--
-- Fix: take that default permission away from every function guarded only by
-- user_can_access_org(). Signed-in users and the service role keep it.
DO $$
DECLARE fn regprocedure;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.prosecdef
      AND p.proname <> 'user_can_access_org'
      AND p.prosrc ILIKE '%user_can_access_org%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', fn);
  END LOOP;
END $$;
