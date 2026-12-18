import type { SupabaseClient } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';

/** Storage bucket holding dealership logos, one folder per organization id. */
export const ORG_LOGO_BUCKET = 'org-logos';
/** Matches the bucket's file size limit in the database migration. */
export const ORG_LOGO_MAX_BYTES = 1024 * 1024;
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};
export const ORG_LOGO_ACCEPT = Object.keys(EXTENSIONS).join(',');

/** Why a file can't be used as a logo, or null when it can. */
export function validateLogoFile(file: { type: string; size: number }): string | null {
  if (!EXTENSIONS[file.type]) return 'Use a PNG, JPG or WebP image.';
  if (file.size > ORG_LOGO_MAX_BYTES) return 'The image must be 1 MB or smaller.';
  if (file.size === 0) return 'The file is empty.';
  return null;
}

export function orgLogoUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  return supabase.storage.from(ORG_LOGO_BUCKET).getPublicUrl(path).data.publicUrl;
}

// WHY untyped: set_org_logo is newer than the generated types.
const db = supabase as unknown as SupabaseClient;

async function setLogoPath(orgId: string, path: string | null) {
  const { error } = await db.rpc('set_org_logo', { _org_id: orgId, _path: path });
  if (error) throw new Error(error.message);
}

async function removeFile(path: string | null) {
  if (!path) return;
  // A leftover file only wastes space, so don't fail the change over it.
  const { error } = await supabase.storage.from(ORG_LOGO_BUCKET).remove([path]);
  if (error) console.warn('Could not delete old logo file', error.message);
}

/**
 * Upload a new logo for a dealership and make it the current one.
 * WHY a new file name every time: the bucket is public and cached, so
 * overwriting the same name would keep showing the old logo for a while.
 */
export async function uploadOrgLogo(orgId: string, file: File, oldPath: string | null): Promise<string> {
  const problem = validateLogoFile(file);
  if (problem) throw new Error(problem);
  const path = `${orgId}/${crypto.randomUUID()}.${EXTENSIONS[file.type]}`;
  const { error } = await supabase.storage
    .from(ORG_LOGO_BUCKET)
    .upload(path, file, { contentType: file.type, upsert: false });
  if (error) throw new Error(error.message);
  try {
    await setLogoPath(orgId, path);
  } catch (e) {
    await removeFile(path);
    throw e;
  }
  if (oldPath && oldPath !== path) await removeFile(oldPath);
  return path;
}

export async function removeOrgLogo(orgId: string, oldPath: string | null): Promise<void> {
  await setLogoPath(orgId, null);
  await removeFile(oldPath);
}
