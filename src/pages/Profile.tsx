import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { ImagePlus, Loader2, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';
import { useActiveOrg } from '@/hooks/useActiveOrg';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cleanTotpCode, TOTP_CODE_LENGTH } from '@/lib/totp';
import { ORG_LOGO_ACCEPT, orgLogoUrl, removeOrgLogo, uploadOrgLogo, validateLogoFile } from '@/lib/orgLogo';

const errMessage = (e: unknown) => (e as { message?: string })?.message ?? String(e);

function AccountCard() {
  const { profile, user, isAdmin } = useAuth();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Account</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-3 text-sm sm:grid-cols-3">
        <div>
          <p className="text-muted-foreground">Name</p>
          <p className="font-medium text-foreground">{profile?.full_name || '—'}</p>
        </div>
        <div>
          <p className="text-muted-foreground">Email</p>
          <p className="break-all font-medium text-foreground">{profile?.email ?? user?.email}</p>
        </div>
        <div>
          <p className="text-muted-foreground">Role</p>
          <p className="font-medium text-foreground">{isAdmin ? 'Admin' : 'Dealership user'}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function DealershipLogoCard() {
  const { activeOrg, setOrgLogoPath } = useActiveOrg();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  if (!activeOrg) return null;
  const logoUrl = orgLogoUrl(activeOrg.logo_path);

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // so choosing the same file again still fires
    if (!file) return;
    const problem = validateLogoFile(file);
    if (problem) return toast.error(problem);
    setBusy(true);
    try {
      const path = await uploadOrgLogo(activeOrg.id, file, activeOrg.logo_path);
      setOrgLogoPath(activeOrg.id, path);
      toast.success('Logo updated');
    } catch (err) {
      toast.error('Could not upload the logo: ' + errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    setBusy(true);
    try {
      await removeOrgLogo(activeOrg.id, activeOrg.logo_path);
      setOrgLogoPath(activeOrg.id, null);
      toast.success('Logo removed');
    } catch (err) {
      toast.error('Could not remove the logo: ' + errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Dealership logo</CardTitle>
        <CardDescription>
          Shown in the sidebar for everyone at <span className="font-medium text-foreground">{activeOrg.name}</span>.
          PNG, JPG or WebP, up to 1 MB. A wide logo on a transparent background looks best.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 sm:flex-row sm:items-center">
        <div className="flex h-24 w-48 items-center justify-center rounded-md border border-dashed border-border bg-muted/40 p-2">
          {logoUrl ? (
            <img src={logoUrl} alt={`${activeOrg.name} logo`} className="max-h-full max-w-full object-contain" />
          ) : (
            <span className="text-xs text-muted-foreground">No logo yet</span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <input ref={fileInput} type="file" accept={ORG_LOGO_ACCEPT} className="hidden" onChange={onFile} />
          <Button onClick={() => fileInput.current?.click()} disabled={busy}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ImagePlus className="mr-2 h-4 w-4" />}
            {logoUrl ? 'Replace logo' : 'Upload logo'}
          </Button>
          {logoUrl && (
            <Button variant="outline" onClick={onRemove} disabled={busy}>
              <Trash2 className="mr-2 h-4 w-4" /> Remove
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

interface Enrollment { factorId: string; qrCode: string; secret: string }

function TwoFactorCard() {
  const { mfa, isAdmin, refreshMfa } = useAuth();
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const enabled = !!mfa?.hasVerifiedFactor;

  const start = async () => {
    setBusy(true);
    try {
      // Clear out setups that were started but never confirmed, or Supabase
      // refuses a new one.
      const { data: factors, error: listErr } = await supabase.auth.mfa.listFactors();
      if (listErr) throw listErr;
      for (const f of factors?.all ?? []) {
        if (f.status !== 'verified') await supabase.auth.mfa.unenroll({ factorId: f.id });
      }
      const { data, error } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        issuer: 'Vendor ROI',
        friendlyName: `Authenticator ${new Date().toISOString()}`,
      });
      if (error) throw error;
      setEnrollment({ factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
      setCode('');
    } catch (err) {
      toast.error('Could not start the setup: ' + errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!enrollment) return;
    if (code.length !== TOTP_CODE_LENGTH) return toast.error('Enter the 6-digit code shown in your app');
    setBusy(true);
    try {
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: enrollment.factorId, code });
      if (error) {
        setCode('');
        toast.error('That code is not right. Check the app shows "Vendor ROI" and try the current code.');
        return;
      }
      setEnrollment(null);
      await refreshMfa();
      toast.success('Two-factor sign-in is on');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!enrollment) return;
    setBusy(true);
    await supabase.auth.mfa.unenroll({ factorId: enrollment.factorId });
    setEnrollment(null);
    setBusy(false);
  };

  const turnOff = async () => {
    if (!window.confirm('Turn off the authenticator app? You will get your sign-in code by email again.')) return;
    setBusy(true);
    try {
      const { data: factors, error: listErr } = await supabase.auth.mfa.listFactors();
      if (listErr) throw listErr;
      for (const f of factors?.totp ?? []) {
        const { error } = await supabase.auth.mfa.unenroll({ factorId: f.id });
        if (error) throw error;
      }
      await refreshMfa();
      toast.success('Two-factor sign-in is off');
    } catch (err) {
      toast.error('Could not turn it off: ' + errMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle>Two-factor sign-in</CardTitle>
          {enabled ? <Badge>On</Badge> : <Badge variant="secondary">Off</Badge>}
        </div>
        <CardDescription>
          Sign in with your password and a 6-digit code from an authenticator app on your phone, such as Google
          Authenticator or Microsoft Authenticator, instead of a code by email.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isAdmin && !enabled && (
          <Alert variant="destructive">
            <ShieldAlert className="h-4 w-4" />
            <AlertTitle>Required for admins</AlertTitle>
            <AlertDescription>Set up an authenticator app to continue using the admin portal.</AlertDescription>
          </Alert>
        )}

        {enabled && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="flex items-center gap-2 text-sm text-foreground">
              <ShieldCheck className="h-4 w-4 text-primary" /> Your authenticator app is set up.
            </p>
            {isAdmin ? (
              <p className="text-xs text-muted-foreground">Admins can't turn this off.</p>
            ) : (
              <Button variant="outline" onClick={turnOff} disabled={busy}>Turn off</Button>
            )}
          </div>
        )}

        {!enabled && !enrollment && (
          <Button onClick={start} disabled={busy}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Set up authenticator app
          </Button>
        )}

        {!enabled && enrollment && (
          <form onSubmit={confirm} className="space-y-4">
            <ol className="list-decimal space-y-1 pl-5 text-sm text-foreground">
              <li>Open your authenticator app and add an account (usually a + button).</li>
              <li>Scan this QR code with it.</li>
              <li>Enter the 6-digit code the app now shows for Vendor ROI.</li>
            </ol>
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              <img src={enrollment.qrCode} alt="QR code for your authenticator app" className="h-44 w-44 rounded-md bg-white p-2" />
              <div className="space-y-1 text-sm">
                <p className="text-muted-foreground">Can't scan it? Type this key into the app instead:</p>
                <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-xs text-foreground">
                  {enrollment.secret}
                </code>
              </div>
            </div>
            <div className="max-w-xs space-y-2">
              <Label htmlFor="totp-setup-code">Code from the app</Label>
              <Input
                id="totp-setup-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={TOTP_CODE_LENGTH}
                placeholder="123456"
                value={code}
                onChange={e => setCode(cleanTotpCode(e.target.value))}
              />
            </div>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>{busy ? 'Checking...' : 'Turn on'}</Button>
              <Button type="button" variant="outline" onClick={cancel} disabled={busy}>Cancel</Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}

export default function Profile() {
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-foreground">Profile</h1>
        <p className="text-sm text-muted-foreground">Your account, your dealership's logo and sign-in security.</p>
      </div>
      <AccountCard />
      <DealershipLogoCard />
      <TwoFactorCard />
    </div>
  );
}
