import { useState } from 'react';
import { Pencil, UserPlus } from 'lucide-react';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Segmented, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { adminUsers, must } from '@/lib/adminApi';
import { rpc, supabase } from '@/lib/supabase';
import { pngDateTime } from '@/lib/format';
import type { TenantRole } from '@/lib/types';
import { IconBtn } from './Drivers';

type Setting = { key: string; value: unknown; description: string | null; is_public: boolean; scope: 'tenant' | 'platform'; updated_at: string | null; editable: boolean };
type Member = { user_id: string; email: string | null; full_name: string; phone: string | null; role: TenantRole; is_active: boolean;
  expires_at: string | null; grant_id: string | null; location_ids: string[]; is_me: boolean };
type Grant = { id: string; email: string | null; full_name: string; role: TenantRole; reason: string; starts_at: string; expires_at: string;
  revoked_at: string | null; active: boolean; granted_by: string | null };

const STAFF_ROLES: TenantRole[] = ['operator_owner', 'operator_admin', 'dispatcher', 'finance_officer', 'fleet_manager'];
const ROLE_LABEL: Record<string, string> = {
  operator_owner: 'Operator Owner', operator_admin: 'Administrator', dispatcher: 'Booking Officer / Dispatcher',
  finance_officer: 'Finance Officer', fleet_manager: 'Fleet Manager',
};
const ALL_LOCATIONS: TenantRole[] = ['operator_owner', 'operator_admin', 'finance_officer', 'fleet_manager'];

/** Turn what an admin typed into a JSON value (numbers, true/false, JSON objects, else text). */
function parseValue(raw: string | null): unknown {
  if (raw === null || raw.trim() === '') return null;
  const t = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  if (t.startsWith('{') || t.startsWith('[')) { try { return JSON.parse(t); } catch { /* keep as text */ } }
  return raw;
}
const show = (v: unknown) => v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);

export default function SettingsPage() {
  const toast = useToast();
  const { locations, context, isOwner } = useAuth();
  const [editSetting, setEditSetting] = useState<Setting | null>(null);
  const [editStaff, setEditStaff] = useState<Member | 'new' | null>(null);
  const settings = useQuery(async () => rpc<Setting[]>('get_settings'), []);
  const members = useQuery(async () => rpc<Member[]>('list_members'), []);
  const audit = useQuery(async () => (await must(supabase.from('audit_logs').select('*').order('created_at', { ascending: false }).limit(30))) as { id: number; action: string; table_name: string; record_id: string; created_at: string; actor_level: string | null }[], []);
  const locOpts = locations.map((l) => ({ value: l.id, label: l.name }));
  const staff = (members.data ?? []).filter((m) => !m.grant_id && STAFF_ROLES.includes(m.role));
  const roleOpts = STAFF_ROLES.filter((r) => r !== 'operator_owner' || isOwner).map((r) => ({ value: r, label: ROLE_LABEL[r] }));
  const tenantSettings = (settings.data ?? []).filter((x) => x.scope === 'tenant');
  const platformSettings = (settings.data ?? []).filter((x) => x.scope === 'platform');
  const val = (k: string) => settings.data?.find((x) => x.key === k)?.value;

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" subtitle={`${context?.tenant?.name ?? 'Operator'} configuration, staff accounts and audit trail`} />
      <QueryError error={members.error} onRetry={members.reload} /><QueryError error={settings.error} onRetry={settings.reload} />

      <Card title="Staff accounts" actions={<Button size="sm" icon={<UserPlus className="h-4 w-4" />} onClick={() => setEditStaff('new')}>Add staff</Button>}>
        {members.loading ? <Spinner /> : (
          <Table head={['Name', 'Role', 'Locations', 'Status', '']}>
            {staff.map((s) => (
              <tr key={s.user_id}>
                <Td className="font-medium">{s.full_name || '—'}<span className="block text-xs font-normal text-gray-500">{s.email}</span></Td>
                <Td>{ROLE_LABEL[s.role] ?? s.role}</Td>
                <Td className="text-xs">{ALL_LOCATIONS.includes(s.role) ? 'All locations' : s.location_ids.map((id) => locations.find((l) => l.id === id)?.name).join(', ') || <span className="text-red-700">None assigned</span>}</Td>
                <Td>{s.is_active ? <Badge tone="green">Active</Badge> : <Badge tone="red">Disabled</Badge>}</Td>
                <Td>{!s.is_me && (s.role !== 'operator_owner' || isOwner) && <IconBtn label="Edit" onClick={() => setEditStaff(s)}><Pencil className="h-4 w-4" /></IconBtn>}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <SupportAccess canGrant={!context?.via_platform_grant} />
      {context?.platform_active && <GoogleUsage limit={Number(val('google_routes_daily_limit') ?? 2000)} />}
      {settings.data && <OnlinePayments settings={settings.data} onSaved={settings.reload} />}

      <SettingsTable title="Operator settings" rows={tenantSettings} loading={settings.loading} onEdit={setEditSetting}
        note="These settings apply to this operator only. Changing the default management fee only affects vehicles added later. Each vehicle has its own agreement percentage; completed trips keep the split that applied at the time." />
      {platformSettings.length > 0 && (
        <SettingsTable title="Zotkat platform settings (all operators)" rows={platformSettings} loading={settings.loading} onEdit={setEditSetting}
          note="Platform settings affect every operator. Only Zotkat platform owners and administrators signed in with MFA can change them." />
      )}

      <Card title="Recent audit log">
        <Table head={['When', 'Action', 'Record', 'By']}>
          {(audit.data ?? []).map((a) => <tr key={a.id}><Td className="text-xs">{pngDateTime(a.created_at)}</Td><Td>{a.action}</Td><Td className="text-xs">{a.table_name} · <span className="font-mono">{a.record_id?.slice(0, 8)}</span></Td>
            <Td className="text-xs">{a.actor_level === 'platform_grant' ? <Badge tone="amber">Zotkat support</Badge> : a.actor_level ?? ''}</Td></tr>)}
        </Table>
      </Card>

      <FormModal open={Boolean(editSetting)} onClose={() => setEditSetting(null)} title={`Edit ${editSetting?.key ?? ''}`}
        initial={editSetting ? { value: show(editSetting.value) } : null}
        fields={[{ name: 'value', label: 'Value (leave empty to clear)', hint: editSetting?.description ?? undefined }]}
        onSubmit={async (v) => {
          await rpc('set_setting', { p_key: editSetting!.key, p_value: parseValue(v.value as string | null) });
          toast('Setting saved'); settings.reload();
        }} />

      <FormModal open={Boolean(editStaff)} onClose={() => setEditStaff(null)} title={editStaff === 'new' ? 'Add staff account' : 'Edit staff account'}
        initial={editStaff === 'new' ? { role: 'dispatcher' } : editStaff ? { role: editStaff.role, is_active: editStaff.is_active, full_name: editStaff.full_name, ...Object.fromEntries(locations.map((l) => [`loc_${l.id}`, editStaff.location_ids.includes(l.id)])) } : null}
        fields={[
          ...(editStaff === 'new' ? [{ name: 'full_name', label: 'Full name', required: true }, { name: 'email', label: 'Email (login)', type: 'email' as const, required: true }, { name: 'password', label: 'Temporary password (min 8)', required: true }] : [{ name: 'is_active', label: 'Account active', type: 'checkbox' as const }]),
          { name: 'role', label: 'Role', type: 'select', required: true, options: roleOpts },
          ...locOpts.map((l) => ({ name: `loc_${l.value}`, label: `Dispatcher can operate ${l.label}`, type: 'checkbox' as const })),
        ]}
        onSubmit={async (v) => {
          const locationIds = locations.filter((l) => v[`loc_${l.id}`]).map((l) => l.id);
          if (editStaff === 'new') {
            await adminUsers({ action: 'create_user', email: v.email, password: v.password, full_name: v.full_name, role: v.role, location_ids: locationIds });
          } else {
            const s = editStaff as Member;
            await rpc('set_member_role', { p_user: s.user_id, p_role: v.role, p_active: Boolean(v.is_active), p_location_ids: locationIds });
          }
          toast('Staff account saved'); members.reload();
        }} />
    </div>
  );
}

function SettingsTable({ title, rows, loading, onEdit, note }: { title: string; rows: Setting[]; loading: boolean; onEdit: (s: Setting) => void; note: string }) {
  return (
    <Card title={title}>
      {loading ? <Spinner /> : (
        <Table head={['Setting', 'Value', 'Description', '']}>
          {rows.map((s) => (
            <tr key={s.key}>
              <Td className="font-mono text-xs">{s.key}{s.is_public && <Badge tone="blue" className="ml-2">public</Badge>}</Td>
              <Td className="max-w-xs truncate font-semibold">{s.value === null ? <span className="text-gray-400">not set</span> : show(s.value)}</Td>
              <Td className="max-w-md whitespace-normal text-xs text-gray-600">{s.description}</Td>
              <Td>{s.editable && <IconBtn label="Edit" onClick={() => onEdit(s)}><Pencil className="h-4 w-4" /></IconBtn>}</Td>
            </tr>
          ))}
        </Table>
      )}
      <Alert tone="blue" className="m-4">{note}</Alert>
    </Card>
  );
}

/** Time-limited, role-limited access for named Zotkat staff (managed service / support). */
function SupportAccess({ canGrant }: { canGrant: boolean }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const grants = useQuery(async () => rpc<Grant[]>('list_platform_access'), []);
  return (
    <Card title="Zotkat support access" actions={canGrant && <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Give access</Button>}>
      <div className="p-4 text-sm text-gray-600">
        Zotkat staff cannot see your operator's data unless you give a named staff member access here. Access is limited to the role you choose,
        ends automatically, can be removed at any time, requires Zotkat staff to sign in with MFA, and everything done under it is recorded in the audit log.
      </div>
      <QueryError error={grants.error} onRetry={grants.reload} />
      {(grants.data ?? []).length > 0 && (
        <Table head={['Zotkat staff', 'Role', 'Reason', 'Until', '']}>
          {(grants.data ?? []).map((g) => (
            <tr key={g.id}>
              <Td>{g.full_name || g.email}<span className="block text-xs text-gray-500">{g.email}</span></Td>
              <Td>{ROLE_LABEL[g.role] ?? g.role}</Td>
              <Td className="max-w-xs whitespace-normal text-xs">{g.reason}</Td>
              <Td className="text-xs">{g.active ? pngDateTime(g.expires_at) : <Badge tone="gray">{g.revoked_at ? 'Removed' : 'Expired'}</Badge>}</Td>
              <Td>{g.active && canGrant && <Button size="sm" variant="secondary" onClick={async () => {
                try { await rpc('revoke_platform_access', { p_grant: g.id }); toast('Access removed'); grants.reload(); } catch (e) { toast((e as Error).message, 'error'); }
              }}>Remove</Button>}</Td>
            </tr>
          ))}
        </Table>
      )}
      <FormModal open={open} onClose={() => setOpen(false)} title="Give Zotkat staff access" initial={{ role: 'dispatcher', hours: '8' }}
        fields={[
          { name: 'email', label: 'Zotkat staff email', type: 'email', required: true },
          { name: 'role', label: 'Access level', type: 'select', required: true, options: [
            { value: 'dispatcher', label: 'Dispatcher (bookings, no customer list)' }, { value: 'fleet_manager', label: 'Fleet manager' },
            { value: 'finance_officer', label: 'Finance officer' }, { value: 'operator_admin', label: 'Administrator (managed service)' }] },
          { name: 'hours', label: 'Hours', required: true, hint: 'Access ends automatically after this time' },
          { name: 'reason', label: 'Reason', required: true },
        ]}
        onSubmit={async (v) => {
          await rpc('grant_platform_access', { p_email: v.email, p_role: v.role, p_hours: Number(v.hours), p_reason: v.reason });
          toast('Access given'); grants.reload();
        }} />
    </Card>
  );
}

type Provider = 'none' | 'sandbox';
/** Pay-in-the-app settings. BSP stays unavailable until BSP issues merchant details. */
function OnlinePayments({ settings, onSaved }: { settings: Setting[]; onSaved: () => void }) {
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
        await rpc('set_setting', { p_key: key, p_value: value });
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
        <p className="text-xs text-gray-500">BSP can be switched on once BSP sets up an e-commerce merchant account for this operator and sends its integration guide, merchant ID and API keys, and a test environment.</p>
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
        <p className="mb-3 text-sm text-gray-600">Route units the app used per day (PNG time). Daily safety limit: <strong>{limit}</strong> — above it fares are estimated until the next day. Change it with <span className="font-mono">google_routes_daily_limit</span> in the platform settings. "Saved" are repeat price checks answered from memory instead of Google.</p>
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
