import { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth, AppRole } from '@/hooks/useAuth';
import MfaChallenge from '@/components/MfaChallenge';

interface Props {
  children: ReactNode;
  requireRole?: AppRole;
}

export const PROFILE_PATH = '/profile';

export default function ProtectedRoute({ children, requireRole }: Props) {
  const { user, roles, loading, mfa, isAdmin } = useAuth();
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

  if (requireRole && !roles.includes(requireRole)) {
    return <Navigate to="/" replace />;
  }

  return <>{children}</>;
}
