import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { ShieldCheck } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cleanTotpCode, TOTP_CODE_LENGTH } from '@/lib/totp';

/**
 * Shown after the emailed sign-in code to users who set up an authenticator
 * app: they must also enter its 6-digit code before seeing anything.
 */
export default function MfaChallenge() {
  const { user, refreshMfa, signOut } = useAuth();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (code.length !== TOTP_CODE_LENGTH) return toast.error('Enter the 6-digit code from your authenticator app');
    setBusy(true);
    try {
      const { data: factors, error: listErr } = await supabase.auth.mfa.listFactors();
      if (listErr) throw listErr;
      const factor = factors?.totp[0];
      if (!factor) {
        // Removed elsewhere since this screen opened: nothing left to check.
        await refreshMfa();
        return;
      }
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
      if (error) {
        setCode('');
        toast.error('That code is not right or has expired. Try the current code in your app.');
        return;
      }
      await refreshMfa();
    } catch (err) {
      toast.error('Could not check the code: ' + (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    await signOut();
    navigate('/auth', { replace: true });
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="items-center text-center">
          <ShieldCheck className="mb-2 h-10 w-10 text-primary" />
          <CardTitle className="text-2xl">Enter your authenticator code</CardTitle>
          <p className="text-sm text-muted-foreground">
            Open your authenticator app (for example Google or Microsoft Authenticator) and enter the
            6-digit code for Vendor ROI{user?.email ? ` (${user.email})` : ''}.
          </p>
        </CardHeader>
        <CardContent>
          <form onSubmit={verify} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="mfa-code">Authenticator code</Label>
              <Input
                id="mfa-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={TOTP_CODE_LENGTH}
                placeholder="123456"
                value={code}
                onChange={e => setCode(cleanTotpCode(e.target.value))}
                autoFocus
              />
            </div>
            <Button type="submit" className="w-full" disabled={busy}>
              {busy ? 'Checking...' : 'Verify'}
            </Button>
            <p className="text-center text-xs text-muted-foreground">
              Lost your phone? Ask your administrator to reset your two-factor setup.
            </p>
            <button
              type="button"
              onClick={handleSignOut}
              className="w-full text-center text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Sign out
            </button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
