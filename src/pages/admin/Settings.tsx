import { useState } from 'react';
import { Pencil, UserPlus } from 'lucide-react';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Segmented, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { adminUsers, must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { pngDateTime } from '@/lib/format';
import type { Profile } from '@/lib/types';
import { IconBtn } from './Drivers';

type Setting = { key: string; value: unknown; description: string | null; is_public: boolean; updated_at: string };
type Staff = Profile & { user_locations: { location_id: string }[] };

export default function SettingsPage() {
  const toast = useToast();
  const { locations, profile } = useAuth();
  const [editSetting, setEditSetting] = useState<Setting | null>(null);
  const [editStaff, setEditStaff] = useState<Staff | 'new' | null>(null);
  const settings = useQuery(async () => (await must(supabase.from('settings').select('*').order('key'))) as Setting[], []);
  const staff = useQuery(async () => (await must(supabase.from('profiles').select('*, user_locations(location_id)').in('role', ['super_admin', 'dispatcher']).order('full_name'))) as unknown as Staff[], []);
  const audit = useQuery(async () => (await must(supabase.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(30))) as { id: number; action: string; table_name: string; record_id: string; created_at: string }[], []);
  const locOpts = locations.map((l) => ({ value: l.id, label: l.name }));

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" subtitle="System configuration, staff accounts and audit trail" />
      <QueryError error={staff.error} onRetry={staff.reload} /><QueryError error={settings.error} onRetry={settings.reload} />

      <Card title="Staff accounts" actions={<Button size="sm" icon={<UserPlus className="h-4 w-4" />} onClick={() => setEditStaff('new')}>Add staff</Button>}>
        {staff.loading ? <Spinner /> : (
          <Table head={['Name', 'Role', 'Locations', 'Status', '']}>
            {(staff.data ?? []).map((s) => (
              <tr key={s.id}>
                <Td className="font-medium">{s.full_name || '—'}</Td>
                <Td>{s.role === 'super_admin' ? 'Super Administrator' : 'Booking Officer / Dispatcher'}</Td>
                <Td className="text-xs">{s.role === 'super_admin' ? 'All locations' : s.user_locations.map((u) => locations.find((l) => l.id === u.location_id)?.name).join(', ') || <span className="text-red-700">None assigned</span>}</Td>
                <Td>{s.is_active ? <Badge tone="green">Active</Badge> : <Badge tone="red">Disabled</Badge>}</Td>
                <Td>{s.id !== profile?.id && <IconBtn label="Edit" onClick={() => setEditStaff(s)}><Pencil className="h-4 w-4" /></IconBtn>}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      {profile?.role === 'super_admin' && settings.data && <GoogleUsage limit={Number(settings.data.find((x) => x.key === 'google_routes_daily_limit')?.value ?? 2000)} />}
      {profile?.role === 'super_admin' && settings.data && <OnlinePayments settings={settings.data} onSaved={settings.reload} userId={profile.id} />}

      <Card title="System settings">
        {settings.loading ? <Spinner /> : (
          <Table head={['Setting', 'Value', 'Description', '']}>
            {(settings.data ?? []).map((s) => (
              <tr key={s.key}>
                <Td className="font-mono text-xs">{s.key}{s.is_public && <Badge tone="blue" className="ml-2">public</Badge>}</Td>
                <Td className="font-semibold">{s.value === null ? <span className="text-gray-400">not set</span> : String(s.value)}</Td>
                <Td className="max-w-md whitespace-normal text-xs text-gray-600">{s.description}</Td>
                <Td><IconBtn label="Edit" onClick={() => setEditSetting(s)}><Pencil className="h-4 w-4" /></IconBtn></Td>
              </tr>
            ))}
          </Table>
        )}
        <Alert tone="blue" className="m-4">Changing the default management fee only affects vehicles added later. Each vehicle has its own agreement percentage; completed trips keep the split that applied at the time.</Alert>
      </Card>

      <Card title="Recent audit log">
        <Table head={['When', 'Action', 'Record']}>
          {(audit.data ?? []).map((a) => <tr key={a.id}><Td className="text-xs">{pngDateTime(a.created_at)}</Td><Td>{a.action}</Td><Td className="text-xs">{a.table_name} · <span className="font-mono">{a.record_id?.slice(0, 8)}</span></Td></tr>)}
        </Table>
      </Card>

      <FormModal open={Boolean(editSetting)} onClose={() => setEditSetting(null)} title={`Edit ${editSetting?.key ?? ''}`}
        initial={editSetting ? { value: editSetting.value === null ? '' : String(editSetting.value) } : null}
        fields={[{ name: 'value', label: 'Value', hint: editSetting?.description ?? undefined }]}
        onSubmit={async (v) => {
          const raw = v.value as string | null;
          const value = raw === null ? null : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
          await must(supabase.from('settings').update({ value, updated_by: profile?.id }).eq('key', editSetting!.key));
          toast('Setting saved'); settings.reload();
        }} />

      <FormModal open={Boolean(editStaff)} onClose={() => setEditStaff(null)} title={editStaff === 'new' ? 'Add staff account' : 'Edit staff account'}
        initial={editStaff === 'new' ? { role: 'dispatcher' } : editStaff ? { role: editStaff.role, is_active: editStaff.is_active, full_name: editStaff.full_name, ...Object.fromEntries(locations.map((l) => [`loc_${l.id}`, editStaff.user_locations.some((u) => u.location_id === l.id)])) } : null}
        fields={[
          { name: 'full_name', label: 'Full name', required: true },
          ...(editStaff === 'new' ? [{ name: 'email', label: 'Email (login)', type: 'email' as const, required: true }, { name: 'password', label: 'Temporary password (min 8)', required: true }] : [{ name: 'is_active', label: 'Account active', type: 'checkbox' as const }]),
          { name: 'role', label: 'Role', type: 'select', required: true, options: [{ value: 'dispatcher', label: 'Booking Officer / Dispatcher' }, { value: 'super_admin', label: 'Super Administrator' }] },
          ...locOpts.map((l) => ({ name: `loc_${l.value}`, label: `Can operate ${l.label}`, type: 'checkbox' as const })),
        ]}
        onSubmit={async (v) => {
          const locationIds = locations.filter((l) => v[`loc_${l.id}`]).map((l) => l.id);
          if (editStaff === 'new') {
            await adminUsers({ action: 'create_user', email: v.email, password: v.password, full_name: v.full_name, role: v.role, location_ids: locationIds });
          } else {
            const s = editStaff as Staff;
            await must(supabase.from('profiles').update({ full_name: v.full_name, role: v.role, is_active: v.is_active }).eq('id', s.id));
            await must(supabase.from('user_locations').delete().eq('user_id', s.id));
            if (locationIds.length) await must(supabase.from('user_locations').insert(locationIds.map((location_id) => ({ user_id: s.id, location_id }))));
          }
          toast('Staff account saved'); staff.reload();
        }} />
    </div>
  );
}

type Provider = 'none' | 'sandbox';
/** Pay-in-the-app settings. BSP stays unavailable until BSP issues merchant details. */
function OnlinePayments({ settings, onSaved, userId }: { settings: Setting[]; onSaved: () => void; userId: string }) {
  const toast = useToast();
  const get = (k: string) => settings.find((x) => x.key === k)?.value;
  const [provider, setProvider] = useState<Provider>(get('online_payment_provider') === 'sandbox' ? 'sandbox' : 'none');
  const [minutes, setMinutes] = useState(String(get('online_payment_minutes') ?? 5));
  const [cash, setCash] = useState(Number(get('cash_bookings_allowed') ?? 1) !== 0);
  const [busy, setBusy] = useState(false);
  const live = String(get('online_payment_provider') ?? 'none');

  async function save() {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 2 || m > 30) { toast('Payment time must be 2–30 minutes', 'error'); return; }
    if (!cash && provider === 'none') { toast('Turn on online payment before going cashless, or customers cannot pay', 'error'); return; }
    setBusy(true);
    try {
      for (const [key, value] of [['online_payment_provider', provider], ['online_payment_minutes', m], ['cash_bookings_allowed', cash ? 1 : 0]] as const) {
        await must(supabase.from('settings').update({ value, updated_by: userId }).eq('key', key));
      }
      toast('Online payment settings saved'); onSaved();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }

  return (
    <Card title="Online payments (pay before the driver sets off)">
      <div className="space-y-4 p-4" data-testid="online-payments">
        {live === 'sandbox' && <Alert tone="amber">TEST MODE is on. Card bookings use a test payment page and no money is taken. Do not use it for real customers.</Alert>}
        <p className="text-sm text-gray-600">When on, customers who choose card pay in the app after the driver accepts. The driver cannot start the pickup until the payment is confirmed, and unpaid bookings are cancelled after the time below. Cash bookings are not affected.</p>
        <div role="group" aria-labelledby="pay-provider-label">
          <p id="pay-provider-label" className="mb-1 text-sm font-medium text-gray-700">Payment provider</p>
          <div className="flex flex-wrap items-center gap-3">
            <Segmented<Provider> value={provider} onChange={setProvider}
              options={[{ value: 'none', label: 'Off' }, { value: 'sandbox', label: 'Test mode (no money)' }]} />
            <span className="rounded-md bg-gray-100 px-3 py-1.5 text-sm text-gray-400" title="Waiting for BSP merchant details">BSP — not connected yet</span>
          </div>
        </div>
        <p className="text-xs text-gray-500">BSP can be switched on once BSP sets up an e-commerce merchant account for IsiFleets and sends its integration guide, merchant ID and API keys, and a test environment.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Minutes the customer has to pay"><Input type="number" min={2} max={30} value={minutes} onChange={(e) => setMinutes(e.target.value)} /></Field>
          <label className="flex items-center gap-3 self-end pb-2 text-sm font-medium">
            <input type="checkbox" className="h-5 w-5 accent-brand-600" checked={cash} onChange={(e) => setCash(e.target.checked)} />
            Customers may pay the driver in cash
          </label>
        </div>
        <Button loading={busy} onClick={save} data-testid="save-online-payments">Save</Button>
      </div>
    </Card>
  );
}

type Usage = { day: string; api: string; units: number; cache_hits: number; refused: number };
/** Google Maps route usage per day (protects the Google bill). */
function GoogleUsage({ limit }: { limit: number }) {
  const q = useQuery(async () => (await must(supabase.from('google_api_usage').select('*').order('day', { ascending: false }).limit(60))) as Usage[], []);
  const days = [...new Set((q.data ?? []).map((r) => r.day))].slice(0, 7);
  const sum = (d: string, k: 'units' | 'cache_hits' | 'refused') => (q.data ?? []).filter((r) => r.day === d).reduce((t, r) => t + r[k], 0);
  return (
    <Card title="Google Maps usage">
      <div className="p-4" data-testid="google-usage">
        <p className="mb-3 text-sm text-gray-600">Route units the app used per day (PNG time). Daily safety limit: <strong>{limit}</strong> — above it fares are estimated until the next day. Change it with <span className="font-mono">google_routes_daily_limit</span> below. "Saved" are repeat price checks answered from memory instead of Google.</p>
        {q.loading ? <Spinner /> : !days.length ? <p className="text-sm text-gray-500">No Google route lookups yet.</p> : (
          <Table head={['Day', 'Google units', 'Saved', 'Refused (limit)']}>
            {days.map((d) => (
              <tr key={d}><Td>{d}</Td><Td className="font-semibold tabular-nums">{sum(d, 'units')} <span className="text-xs text-gray-500">/ {limit}</span></Td>
                <Td className="tabular-nums">{sum(d, 'cache_hits')}</Td><Td className={sum(d, 'refused') ? 'font-semibold text-red-700' : ''}>{sum(d, 'refused')}</Td></tr>
            ))}
          </Table>
        )}
      </div>
    </Card>
  );
}
