import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, Button, Field, Input } from '@/components/ui';
import { Logo } from '@/components/Brand';
import { homeFor } from '@/components/RequireRole';
import { useAuth } from '@/hooks/useAuth';
import { errorMessage, supabase } from '@/lib/supabase';
import { normalizePhone } from '@/lib/format';

/** Drivers without email log in with their phone number; it maps to a login email created by the admin. */
export const DRIVER_EMAIL_DOMAIN = 'drivers.isifleets.app';
export function loginEmail(identifier: string): string {
  const id = identifier.trim();
  if (id.includes('@')) return id.toLowerCase();
  const phone = normalizePhone(id);
  return phone ? `${phone}@${DRIVER_EMAIL_DOMAIN}` : id;
}

/** Only allow same-site paths after login (blocks //evil.com, /\\evil.com, https://…). */
export function safeNext(next: string | null): string | null {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\') || /[\u0000-\u001f]/.test(next)) return null;
  return next;
}

export default function Login() {
  const { session, role, loading, mfaNeeded, refresh } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Second step: accounts with an authenticator app enter its 6-digit code
  const [mfaFactor, setMfaFactor] = useState<string | null>(null);
  const [code, setCode] = useState('');

  useEffect(() => {
    if (!loading && session && role && !mfaFactor) navigate(safeNext(params.get('next')) ?? homeFor(role), { replace: true });
  }, [loading, session, role, navigate, params, mfaFactor]);

  // Ask for the code when the account has MFA set up but this session has not used it
  useEffect(() => {
    if (!session || loading) return;
    (async () => {
      const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (data?.currentLevel === 'aal1' && data?.nextLevel === 'aal2') {
        const { data: f } = await supabase.auth.mfa.listFactors();
        const totp = f?.totp?.find((x) => x.status === 'verified');
        if (totp) setMfaFactor(totp.id);
      }
    })();
  }, [session, loading]);

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    if (!mfaFactor) return;
    setBusy(true); setError(null);
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: mfaFactor, code: code.trim() });
    setBusy(false);
    if (error) { setError('That code did not work. Check the time on your phone and try the newest code.'); return; }
    setMfaFactor(null); setCode(''); await refresh();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!identifier.includes('@') && !normalizePhone(identifier)) {
      setError('Enter your email address — or, if you are a driver, your mobile number (e.g. 7100 0003). Names cannot be used to sign in.');
      return;
    }
    setBusy(true); setError(null);
    const { error } = await supabase.auth.signInWithPassword({ email: loginEmail(identifier), password });
    setBusy(false);
    if (error) setError(error.message === 'Invalid login credentials'
      ? 'Incorrect phone/email or password. Drivers: your administrator must first create your login (Drivers → Create login).'
      : errorMessage(error));
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-brand-800 px-4">
      <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
        <Link to="/"><Logo /></Link>
        <h1 className="mt-5 text-lg font-semibold">Staff &amp; driver login</h1>
        <p className="text-sm text-gray-500">Central booking &amp; dispatch</p>
        {mfaFactor ? (
          <form onSubmit={verifyCode} className="mt-5 space-y-4" data-testid="mfa-form">
            <Field label="Code from your authenticator app" hint="6 digits">
              <Input big inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} required autoFocus />
            </Field>
            {error && <Alert>{error}</Alert>}
            <Button type="submit" size="lg" block loading={busy}>Verify</Button>
          </form>
        ) : (
        <form onSubmit={submit} className="mt-5 space-y-4">
          <Field label="Email or driver phone number" hint="Drivers: use your mobile number, e.g. 7100 0003">
            <Input big autoComplete="username" value={identifier} onChange={(e) => setIdentifier(e.target.value)} required />
          </Field>
          <Field label="Password">
            <Input big type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          {error && <Alert>{error}</Alert>}
          {session && !loading && !role && mfaNeeded && params.get('mfa') && (
            <Alert tone="amber">This area needs a second sign-in step. <Link to="/security" className="underline">Set up an authenticator app</Link>, then sign in again.</Alert>
          )}
          {session && !loading && !role && !mfaNeeded && <Alert tone="amber">Your account is not active yet. Contact your operator's administrator.</Alert>}
          <Button type="submit" size="lg" block loading={busy}>Sign in</Button>
        </form>
        )}
        {session && <button onClick={() => supabase.auth.signOut()} className="mt-4 text-xs text-gray-500 underline">Sign out</button>}
      </div>
    </div>
  );
}
