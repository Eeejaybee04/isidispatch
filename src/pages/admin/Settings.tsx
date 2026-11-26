import { useState } from 'react';
import { Pencil, UserPlus } from 'lucide-react';
import { Alert, Badge, Button, Card, PageHeader, Spinner, Table, Td, QueryError } from '@/components/ui';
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
