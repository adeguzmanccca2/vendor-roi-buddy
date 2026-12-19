import { ReactNode, useEffect, useRef } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuth, AppRole } from '@/hooks/useAuth';
import MfaChallenge from '@/components/MfaChallenge';

interface Props {
  children: ReactNode;
  requireRole?: AppRole;
}

export const PROFILE_PATH = '/profile';

/**
 * A session opened with only a password (not through our login page, which
 * always asks for the emailed code). The database gives it no data, so sign it
 * out and send the person through the normal login.
 */
function SignInAgain() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      await signOut();
      toast.info('Please sign in to continue. We will email you a code.');
      navigate('/auth', { replace: true });
    })();
  }, [signOut, navigate]);
  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <p className="text-sm text-muted-foreground">Signing you out...</p>
    </div>
  );
}

export default function ProtectedRoute({ children, requireRole }: Props) {
  const { user, roles, loading, mfa, isAdmin, sessionVerified } = useAuth();
  const location = useLocation();

  if (!loading && !user) return <Navigate to="/auth" replace />;

  // WHY wait for mfa too: showing a page first and the code screen after
  // would flash the user's data before the authenticator code was entered.
  if (loading || !mfa) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    );
  }

  // Set up an authenticator app but haven't entered its code this session.
  if (mfa.nextLevel === 'aal2' && mfa.currentLevel !== 'aal2') return <MfaChallenge />;

  // Admins must set up an authenticator app before using anything else.
  if (isAdmin && !mfa.hasVerifiedFactor && location.pathname !== PROFILE_PATH) {
    return <Navigate to={PROFILE_PATH} replace />;
  }

  // Password-only session (no emailed code, no authenticator). Admins and
  // users with an authenticator were handled above.
  if (!sessionVerified && !isAdmin && !mfa.hasVerifiedFactor) return <SignInAgain />;

  if (requireRole && !roles.includes(requireRole)) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}
