import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';

export interface Org {
  id: string;
  name: string;
  /** Path of the dealership's logo in the org-logos storage bucket, if one is set. */
  logo_path: string | null;
}

interface Ctx {
  orgs: Org[];
  activeOrgId: string | null;
  setActiveOrgId: (id: string | null) => void;
  activeOrg: Org | null;
  loading: boolean;
  /** Why the dealership list could not be loaded, if it couldn't. */
  error: string | null;
  retry: () => void;
  /** Update a dealership's logo in the loaded list after it was saved. */
  setOrgLogoPath: (orgId: string, path: string | null) => void;
}

const ActiveOrgContext = createContext<Ctx | null>(null);

const STORAGE_KEY = 'vroi.activeOrgId';

export function ActiveOrgProvider({ children }: { children: ReactNode }) {
  const { user, isAdmin, loading: authLoading, sessionVerified } = useAuth();
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [activeOrgId, setActiveOrgIdState] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Which lookup has finished. WHY not a plain loading flag: it would be one
  // render late when the user changes, flashing "no dealership" in between.
  const [settledKey, setSettledKey] = useState<string | null>(null);

  // WHY the id, not the user object: Supabase hands out a new object on every
  // token refresh, which would reload the list for no reason.
  const userId = user?.id ?? null;
  // WHY sessionVerified: until the second sign-in step is done the database
  // returns no dealerships, so wait, then load once it is.
  const key = `${userId}|${isAdmin}|${sessionVerified}|${attempt}`;
  const loading = authLoading || (!!userId && settledKey !== key);

  // Never carry one user's dealerships over to the next.
  useEffect(() => {
    setOrgs([]);
    setActiveOrgIdState(null);
  }, [userId]);

  useEffect(() => {
    // Wait for roles too, or an admin is briefly looked up as a client.
    if (!userId || authLoading) return;
    if (!sessionVerified) {
      setOrgs([]);
      setActiveOrgIdState(null);
      setSettledKey(key);
      return;
    }
    let cancelled = false;

    const fetchOrgs = async (): Promise<Org[]> => {
      if (isAdmin) {
        // Admins see all organizations
        // WHY the cast: logo_path is newer than the generated types.
        const { data, error } = await supabase.from('organizations').select('id, name, logo_path').order('name');
        if (error) throw error;
        return (data ?? []) as unknown as Org[];
      }
      // WHY: Instead of reading profile.organization_id (single org), we query
      // user_organizations to get ALL orgs this user belongs to. This lets a
      // user like "Bayshore Ford + Bayshore Trucks" switch between both without
      // needing admin access.
      const { data, error } = await supabase
        .from('user_organizations')
        .select('organization_id, organizations(id, name, logo_path)')
        .eq('user_id', userId);
      if (error) throw error;
      return (data ?? [])
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .map((row: any) => row.organizations as Org | null)
        .filter((o): o is Org => !!o)
        .sort((a, b) => a.name.localeCompare(b.name));
    };

    (async () => {
      setError(null);
      // The database can be too busy to answer during a large import, so try
      // again before giving up.
      for (let tries = 1; ; tries++) {
        try {
          const list = await fetchOrgs();
          if (cancelled) return;
          setOrgs(list);
          // Restore last-used org from localStorage if still valid,
          // otherwise default to first org in the list.
          const stored = localStorage.getItem(STORAGE_KEY);
          setActiveOrgIdState(stored && list.some(o => o.id === stored) ? stored : list[0]?.id ?? null);
          break;
        } catch (e) {
          if (cancelled) return;
          if (tries >= 3) {
            console.error('Failed to load dealerships', e);
            setError((e as { message?: string })?.message || 'Could not load dealerships');
            break;
          }
          await new Promise(r => setTimeout(r, tries * 1500));
          if (cancelled) return;
        }
      }
      setSettledKey(key);
    })();
    return () => { cancelled = true; };
  }, [userId, isAdmin, authLoading, sessionVerified, key]);

  const retry = () => setAttempt(a => a + 1);

  const setActiveOrgId = (id: string | null) => {
    setActiveOrgIdState(id);
    if (id) localStorage.setItem(STORAGE_KEY, id);
    else localStorage.removeItem(STORAGE_KEY);
  };

  const setOrgLogoPath = (orgId: string, path: string | null) =>
    setOrgs(list => list.map(o => (o.id === orgId ? { ...o, logo_path: path } : o)));

  const activeOrg = orgs.find(o => o.id === activeOrgId) ?? null;

  return (
    <ActiveOrgContext.Provider value={{ orgs, activeOrgId, setActiveOrgId, activeOrg, loading, error, retry, setOrgLogoPath }}>
      {children}
    </ActiveOrgContext.Provider>
  );
}

export function useActiveOrg() {
  const ctx = useContext(ActiveOrgContext);
  if (!ctx) throw new Error('useActiveOrg must be used within ActiveOrgProvider');
  return ctx;
}
