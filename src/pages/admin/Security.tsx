import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Spinner } from '@/components/ui';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { errorMessage, supabase } from '@/lib/supabase';

type Factor = { id: string; friendly_name?: string; factor_type: string; status: string; created_at: string };
type Enrolment = { id: string; qr: string; secret: string };

/**
 * Second sign-in factor (authenticator app, TOTP). Required for Zotkat platform
 * staff, for Zotkat support access to an operator, and for operator owners and
 * admins when the operator turns on require_mfa_for_admins.
 */
export default function Security() {
  const toast = useToast();
  const { context, refresh } = useAuth();
  const factors = useQuery(async () => {
    const { data, error } = await supabase.auth.mfa.listFactors();
    if (error) throw new Error(errorMessage(error));
    return (data?.all ?? []) as Factor[];
  }, []);
  const [enrol, setEnrol] = useState<Enrolment | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const verified = (factors.data ?? []).filter((f) => f.status === 'verified');

  async function start() {
    setBusy(true);
    try {
      // drop unfinished enrolments first (Supabase allows a limited number)
      for (const f of (factors.data ?? []).filter((x) => x.status !== 'verified')) await supabase.auth.mfa.unenroll({ factorId: f.id });
      const { data, error } = await supabase.auth.mfa.enroll({ factorType: 'totp', friendlyName: `Authenticator ${new Date().toISOString().slice(0, 10)}` });
      if (error) throw error;
      setEnrol({ id: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setBusy(false); }
  }

  async function confirm() {
    if (!enrol) return;
    setBusy(true);
    try {
      const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: enrol.id, code: code.trim() });
      if (error) throw error;
      toast('Authenticator app added — this sign-in now uses MFA');
      setEnrol(null); setCode(''); factors.reload(); await refresh();
    } catch (e) { toast(errorMessage(e), 'error'); } finally { setBusy(false); }
  }

  async function remove(id: string) {
    if (!confirm_('Remove this authenticator app? You may lose access to areas that require MFA.')) return;
    const { error } = await supabase.auth.mfa.unenroll({ factorId: id });
    if (error) toast(errorMessage(error), 'error'); else { toast('Authenticator removed'); factors.reload(); await refresh(); }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Sign-in security" subtitle="Protect your account with an authenticator app (MFA)" />
      <Card title="Authenticator app">
        <div className="space-y-4 p-4 text-sm" data-testid="mfa-card">
          <p className="text-gray-600">
            After your password, you will be asked for a 6-digit code from an authenticator app (for example Google Authenticator,
            Microsoft Authenticator or 1Password). This is required for Zotkat platform staff and can be required by your operator for owners and administrators.
          </p>
          <p>This session: {context?.aal === 'aal2' ? <Badge tone="green">signed in with MFA</Badge> : <Badge tone="gray">password only</Badge>}</p>
          {factors.loading ? <Spinner /> : verified.length > 0 ? (
            <ul className="space-y-2">
              {verified.map((f) => (
                <li key={f.id} className="flex items-center gap-3">
                  <ShieldCheck className="h-4 w-4 text-brand-600" /> {f.friendly_name || 'Authenticator app'}
                  <Button size="sm" variant="secondary" onClick={() => remove(f.id)}>Remove</Button>
                </li>
              ))}
            </ul>
          ) : !enrol && <Button loading={busy} onClick={start} data-testid="mfa-start">Set up authenticator app</Button>}
          {enrol && (
            <div className="space-y-3">
              <p>1. Scan this code with your authenticator app:</p>
              <img src={enrol.qr} alt="Authenticator QR code" className="h-44 w-44 rounded border" />
              <p className="text-xs text-gray-500">Can't scan? Enter this key: <span className="font-mono">{enrol.secret}</span></p>
              <Field label="2. Enter the 6-digit code the app shows">
                <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} />
              </Field>
              <Button loading={busy} onClick={confirm} disabled={code.trim().length !== 6}>Confirm</Button>
            </div>
          )}
          <Alert tone="blue">Keep access to your authenticator app. If you lose it, contact Zotkat support to have it removed so you can set up a new one.</Alert>
        </div>
      </Card>
    </div>
  );
}

const confirm_ = (msg: string) => window.confirm(msg);
