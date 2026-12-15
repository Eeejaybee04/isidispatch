import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, FileUp } from 'lucide-react';
import { Alert, Button, Field, Input, Select, Spinner } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { getBookingOptions } from '@/lib/publicApi';
import { supabase } from '@/lib/supabase';
import { normalizePhone } from '@/lib/format';

const FILES: { key: string; label: string; hint: string; required: boolean; pdf: boolean }[] = [
  { key: 'profile_photo', label: 'Photo of your face', hint: 'Clear, recent, no sunglasses. Customers see this once you are approved.', required: true, pdf: false },
  { key: 'drivers_licence', label: 'Driver’s licence', hint: 'Photo of the front of your licence', required: true, pdf: true },
  { key: 'national_id', label: 'National ID or passport', hint: 'Optional', required: false, pdf: true },
  { key: 'police_clearance', label: 'Police clearance', hint: 'Optional — speeds up approval', required: false, pdf: true },
  { key: 'permit', label: 'Other permit', hint: 'Optional, e.g. PMV / taxi permit', required: false, pdf: true },
];
const MAX = 6 * 1024 * 1024;

/** Public driver application: details + documents → pending verification by IsiFleets. */
export default function DriverApply() {
  const opts = useQuery(getBookingOptions, []);
  const [f, setF] = useState({ location_id: '', full_name: '', phone: '', email: '', address: '', licence_number: '', licence_expiry: '',
    emergency_contact_name: '', emergency_contact_phone: '', consent: false, website: '' });
  const [files, setFiles] = useState<Record<string, File | null>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const set = (k: keyof typeof f, v: string | boolean) => setF((x) => ({ ...x, [k]: v }));

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setError(null);
    const loc = f.location_id || opts.data?.locations[0]?.id || '';
    if (f.full_name.trim().length < 3) return setError('Please enter your full name');
    if (!normalizePhone(f.phone)) return setError('Please enter a valid PNG mobile number');
    if (!f.licence_number.trim() || !f.licence_expiry) return setError('Please enter your licence number and expiry date');
    for (const d of FILES) {
      const file = files[d.key];
      if (d.required && !file) return setError(`Please add: ${d.label}`);
      if (file && file.size > MAX) return setError(`${d.label} is larger than 6 MB — take a smaller photo`);
    }
    if (!f.consent) return setError('Please agree to the checks and privacy terms');
    const body = new FormData();
    for (const [k, v] of Object.entries({ ...f, location_id: loc })) body.append(k, String(v));
    for (const [k, file] of Object.entries(files)) if (file) body.append(k, file);
    setBusy(true);
    try {
      const { error: err } = await supabase.functions.invoke('driver-apply', { body });
      if (err) {
        let msg = err.message;
        try { const ctx = (err as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
        throw new Error(msg);
      }
      setDone(true); window.scrollTo(0, 0);
    } catch (e2) { setError((e2 as Error).message); }
    finally { setBusy(false); }
  }

  if (done) return (
    <div className="mx-auto max-w-xl px-4 py-10">
      <div className="flex items-start gap-3 rounded-xl bg-emerald-50 p-5 ring-1 ring-emerald-200" data-testid="apply-done">
        <CheckCircle2 className="h-7 w-7 shrink-0 text-brand-600" />
        <div><h1 className="text-lg font-bold text-brand-900">Application received</h1>
          <p className="mt-1 text-sm text-brand-900/80">IsiFleets will check your documents and call you on {f.phone}. Once approved and given a vehicle, you get your driver login.</p></div>
      </div>
      <Link to="/" className="mt-6 inline-block text-sm font-semibold text-brand-700 underline">Back to home</Link>
    </div>
  );

  return (
    <div className="mx-auto max-w-xl px-4 py-8">
      <h1 className="text-2xl font-bold">Drive with IsiFleets</h1>
      <p className="mt-1 text-sm text-gray-600">Apply in a few minutes. IsiFleets checks every driver before they take passengers, and assigns you a managed vehicle — no deposit or wallet top-up needed.</p>
      {opts.loading ? <Spinner /> : (
        <form onSubmit={submit} className="mt-6 space-y-4" noValidate>
          <input type="text" tabIndex={-1} autoComplete="off" className="hidden" value={f.website} onChange={(e) => set('website', e.target.value)} aria-hidden />
          <Field label="Where will you drive?">
            <Select big value={f.location_id || opts.data?.locations[0]?.id || ''} onChange={(e) => set('location_id', e.target.value)}>
              {opts.data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </Select>
          </Field>
          <Field label="Full name"><Input big autoComplete="name" value={f.full_name} onChange={(e) => set('full_name', e.target.value)} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Mobile number" hint="+675"><Input big type="tel" inputMode="tel" autoComplete="tel" placeholder="7123 4567" value={f.phone} onChange={(e) => set('phone', e.target.value)} /></Field>
            <Field label="Email (optional)"><Input big type="email" autoComplete="email" value={f.email} onChange={(e) => set('email', e.target.value)} /></Field>
          </div>
          <Field label="Where you live" hint="Section, lot, suburb or landmark"><Input big value={f.address} onChange={(e) => set('address', e.target.value)} /></Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Licence number"><Input big value={f.licence_number} onChange={(e) => set('licence_number', e.target.value)} /></Field>
            <Field label="Licence expiry"><Input big type="date" value={f.licence_expiry} onChange={(e) => set('licence_expiry', e.target.value)} /></Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Emergency contact name"><Input big value={f.emergency_contact_name} onChange={(e) => set('emergency_contact_name', e.target.value)} /></Field>
            <Field label="Emergency contact mobile"><Input big type="tel" inputMode="tel" value={f.emergency_contact_phone} onChange={(e) => set('emergency_contact_phone', e.target.value)} /></Field>
          </div>

          <fieldset className="space-y-3 rounded-xl p-4 ring-1 ring-gray-200">
            <legend className="px-1 text-sm font-semibold">Documents (JPG, PNG{', PDF'} — up to 6 MB each)</legend>
            {FILES.map((d) => (
              <label key={d.key} className="flex cursor-pointer items-center gap-3 rounded-lg bg-gray-50 p-3">
                <FileUp className="h-5 w-5 shrink-0 text-brand-600" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{d.label}{d.required && <span className="text-red-600"> *</span>}</span>
                  <span className="block truncate text-xs text-gray-500">{files[d.key]?.name ?? d.hint}</span>
                </span>
                <input type="file" className="sr-only" aria-label={d.label} accept={d.pdf ? 'image/jpeg,image/png,image/webp,application/pdf' : 'image/jpeg,image/png,image/webp'}
                  capture={d.key === 'profile_photo' ? 'user' : undefined}
                  onChange={(e) => setFiles((x) => ({ ...x, [d.key]: e.target.files?.[0] ?? null }))} />
              </label>
            ))}
          </fieldset>

          <label className="flex items-start gap-3 text-sm">
            <input type="checkbox" className="mt-0.5 h-5 w-5 accent-brand-600" checked={f.consent} onChange={(e) => set('consent', e.target.checked)} />
            <span>I confirm these details are true. IsiFleets may check my licence and documents, and keeps them privately for driver verification only.</span>
          </label>
          {error && <Alert>{error}</Alert>}
          <Button size="xl" block type="submit" loading={busy} data-testid="apply-submit">Submit application</Button>
        </form>
      )}
    </div>
  );
}
