-- Dealership logos, shown in the sidebar.
--
-- One logo per dealership, stored in the public "org-logos" bucket at
-- "<organization_id>/<file>". Any member of the dealership (or an admin) may
-- upload, replace or remove it.
--
-- WHY a public bucket: the logo is shown in an <img> on every page and is not
-- sensitive, so it doesn't need signed URLs. Paths contain the dealership's
-- id plus a random file name, so they can't be listed or guessed from
-- outside (public buckets serve a known path, they don't allow listing).
--
-- WHY no SVG: an SVG can carry script, which would run if someone opened the
-- file's URL directly. PNG / JPEG / WebP cannot.

ALTER TABLE public.organizations ADD COLUMN IF NOT EXISTS logo_path text;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('org-logos', 'org-logos', true, 1048576, ARRAY['image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Is `object_name` (a path in org-logos) inside a dealership the caller may
-- manage? The first folder must be a dealership id. Written as a function
-- so a non-uuid folder name is simply "no" instead of a cast error.
CREATE OR REPLACE FUNCTION public.can_manage_org_logo_path(object_name text)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  folder text := split_part(object_name, '/', 1);
  org uuid;
BEGIN
  IF auth.uid() IS NULL OR folder !~ '^[0-9a-fA-F-]{36}$' THEN
    RETURN false;
  END IF;
  org := folder::uuid;
  RETURN EXISTS (SELECT 1 FROM public.organizations WHERE id = org)
     AND public.user_can_access_org(org);
END;
$$;
REVOKE ALL ON FUNCTION public.can_manage_org_logo_path(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_manage_org_logo_path(text) TO authenticated;

DROP POLICY IF EXISTS "Members read their dealership logo files" ON storage.objects;
CREATE POLICY "Members read their dealership logo files" ON storage.objects
  FOR SELECT TO authenticated
  USING (bucket_id = 'org-logos' AND public.can_manage_org_logo_path(name));

DROP POLICY IF EXISTS "Members upload their dealership logo" ON storage.objects;
CREATE POLICY "Members upload their dealership logo" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'org-logos' AND public.can_manage_org_logo_path(name));

DROP POLICY IF EXISTS "Members delete their dealership logo" ON storage.objects;
CREATE POLICY "Members delete their dealership logo" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'org-logos' AND public.can_manage_org_logo_path(name));

-- Clients can't UPDATE organizations (admin-only policy), so the logo is set
-- through this function, which checks membership and that the file lives in
-- that dealership's own folder. NULL removes the logo.
CREATE OR REPLACE FUNCTION public.set_org_logo(_org_id uuid, _path text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_can_access_org(_org_id) THEN
    RAISE EXCEPTION 'Not allowed to change this dealership''s logo' USING ERRCODE = '42501';
  END IF;
  IF _path IS NOT NULL AND (
       split_part(_path, '/', 1) <> _org_id::text
       OR _path ~ '\.\.'
       OR NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'org-logos' AND name = _path)
     ) THEN
    RAISE EXCEPTION 'Logo file not found for this dealership' USING ERRCODE = '22023';
  END IF;
  UPDATE public.organizations SET logo_path = _path WHERE id = _org_id;
END;
$$;
REVOKE ALL ON FUNCTION public.set_org_logo(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_org_logo(uuid, text) TO authenticated;
