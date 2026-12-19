import { createContext, useContext, useEffect, useRef, useState, ReactNode } from 'react';
import type { Session, User } from '@supabase/supabase-js';
import { supabase } from '@/integrations/supabase/client';
import { isSessionVerified, type MfaState } from '@/lib/sessionVerified';

export type AppRole = 'admin' | 'client';

interface Profile {
  id: string;
  user_id: string;
  full_name: string | null;
  email: string | null;
  organization_id: string | null;
}

export type { MfaState };

interface AuthContextValue {
  session: Session | null;
  user: User | null;
  profile: Profile | null;
  roles: AppRole[];
  loading: boolean;
  isAdmin: boolean;
  isClient: boolean;
  /** Null until looked up for the current user. */
  mfa: MfaState | null;
  /** The database will serve this session data. See isSessionVerified. */
  sessionVerified: boolean;
  refreshMfa: () => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [roles, setRoles] = useState<AppRole[]>([]);
  const [loading, setLoading] = useState(true);
  const [mfa, setMfa] = useState<MfaState | null>(null);

  // Who is signed in right now, so a slow lookup can't apply to the next user.
  const currentUid = useRef<string | null>(null);

  const loadProfileAndRoles = async (uid: string) => {
    for (let tries = 1; tries <= 3; tries++) {
      try {
        const [{ data: prof, error: profErr }, { data: roleRows, error: roleErr }] = await Promise.all([
          supabase.from('profiles').select('*').eq('user_id', uid).maybeSingle(),
          supabase.from('user_roles').select('role').eq('user_id', uid),
        ]);
        if (currentUid.current !== uid) return;
        // WHY not just default to []: a busy database would silently turn an
        // admin into a client until the next page refresh.
        if (!profErr) setProfile(prof ?? null);
        if (roleErr) throw roleErr;
        setRoles(((roleRows ?? []) as { role: AppRole }[]).map(r => r.role));
        return;
      } catch (e) {
        // Never leave this rejecting unhandled: the caller in the auth listener
        // is fire-and-forget, so a throw here would surface as nothing at all.
        console.error('Failed to load profile/roles', e);
        if (tries < 3) await new Promise(r => setTimeout(r, tries * 1000));
        if (currentUid.current !== uid) return;
      }
    }
  };

  const loadMfa = async (uid: string, sessionFactors: User['factors']) => {
    try {
      const { data: aal, error: aalErr } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (aalErr) throw aalErr;
      // WHY listFactors: it asks the server, so a factor added or removed in
      // this session counts straight away. Fall back to the session's copy.
      const { data: factors, error: fErr } = await supabase.auth.mfa.listFactors();
      const hasVerifiedFactor = fErr
        ? (sessionFactors ?? []).some(f => f.status === 'verified')
        : (factors?.totp.length ?? 0) > 0;
      if (currentUid.current !== uid) return;
      setMfa({
        uid,
        currentLevel: aal?.currentLevel ?? null,
        nextLevel: hasVerifiedFactor ? 'aal2' : aal?.currentLevel ?? null,
        hasVerifiedFactor,
        methods: ((aal?.currentAuthenticationMethods ?? []) as (string | { method: string })[])
          .map(m => (typeof m === 'string' ? m : m.method)),
      });
    } catch (e) {
      console.error('Failed to load two-factor status', e);
      if (currentUid.current !== uid) return;
      // WHY not "no factor": that would let someone skip their authenticator.
      // Treat an unknown answer as "code needed"; the challenge screen copes.
      const hasVerifiedFactor = (sessionFactors ?? []).some(f => f.status === 'verified');
      // WHY 'otp' when unknown: the database enforces the real rule, so
      // guessing generously here only risks an empty page, never data; the
      // other way round would sign real users out over a network hiccup.
      setMfa({ uid, currentLevel: 'aal1', nextLevel: hasVerifiedFactor ? 'aal2' : 'aal1', hasVerifiedFactor, methods: ['otp'] });
    }
  };

  useEffect(() => {
    // 1. Listener FIRST (sync state only here)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, sess) => {
      const uid = sess?.user?.id ?? null;
      if (currentUid.current && currentUid.current !== uid) {
        setProfile(null);
        setRoles([]);
        setMfa(null);
      }
      currentUid.current = uid;
      setSession(sess);
      setUser(sess?.user ?? null);
      if (sess?.user) {
        // Defer Supabase calls
        setTimeout(() => {
          loadProfileAndRoles(sess.user.id);
          loadMfa(sess.user.id, sess.user.factors);
        }, 0);
      } else {
        setProfile(null);
        setRoles([]);
        setMfa(null);
      }
    });

    // 2. THEN check existing session
    supabase.auth.getSession().then(({ data: { session: sess } }) => {
      currentUid.current = sess?.user?.id ?? null;
      setSession(sess);
      setUser(sess?.user ?? null);
      if (sess?.user) {
        Promise.all([
          loadProfileAndRoles(sess.user.id),
          loadMfa(sess.user.id, sess.user.factors),
        ]).finally(() => setLoading(false));
      } else {
        setLoading(false);
      }
    }).catch((e) => {
      // Without this, a rejected getSession() (Supabase unreachable, rate
      // limited, corrupt stored session) leaves `loading` true forever and
      // every ProtectedRoute sits on "Loading..." with nothing surfaced.
      console.error('Auth session lookup failed', e);
      setSession(null);
      setUser(null);
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  const refresh = async () => {
    if (user) await loadProfileAndRoles(user.id);
  };

  const refreshMfa = async () => {
    const { data } = await supabase.auth.getSession();
    const u = data.session?.user;
    if (u) await loadMfa(u.id, u.factors);
  };

  return (
    <AuthContext.Provider
      value={{
        session,
        user,
        profile,
        roles,
        loading,
        isAdmin: roles.includes('admin'),
        isClient: roles.includes('client'),
        mfa: user && mfa?.uid === user.id ? mfa : null,
        sessionVerified: isSessionVerified(user && mfa?.uid === user.id ? mfa : null, roles.includes('admin')),
        refreshMfa,
        signOut,
        refresh,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
