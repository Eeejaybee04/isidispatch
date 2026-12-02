import { useState } from 'react';
import { ArrowLeftRight, Car, KeyRound, Pencil, Plus } from 'lucide-react';
import { AvailabilityBadge, Badge, Button, Card, EmptyState, PageHeader, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { adminUsers, api, must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { displayPhone, normalizePhone, pngDate, pngToday } from '@/lib/format';
import type { DriverBoardRow, Vehicle } from '@/lib/types';

type Dialog = null | { kind: 'edit'; d: DriverBoardRow | null } | { kind: 'vehicle' | 'transfer' | 'login'; d: DriverBoardRow };

export default function Drivers() {
  const { locationId, locations, locationName } = useLocationFilter();
  const { isSuperAdmin } = useAuth();
  const toast = useToast();
  const [dialog, setDialog] = useState<Dialog>(null);

  const q = useQuery(async () => {
    let query = supabase.from('driver_board').select('*').order('full_name');
    if (locationId) query = query.eq('location_id', locationId);
    return (await must(query)) as DriverBoardRow[];
  }, [locationId]);
  useRealtime(['drivers'], q.reload);
  const vehicles = useQuery(async () => (await must(supabase.from('vehicles').select('*').order('registration_number'))) as Vehicle[], []);
  const locOpts = locations.map((l) => ({ value: l.id, label: l.name }));
  const today = pngToday();

  return (
    <div>
      <PageHeader title="Drivers" subtitle="Managed drivers by operating location"
        actions={isSuperAdmin && <Button icon={<Plus className="h-4 w-4" />} onClick={() => setDialog({ kind: 'edit', d: null })}>Register driver</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      <Card>
        {q.loading && !q.data ? <Spinner /> : (
          <Table head={['Driver', 'Location', 'Phone', 'Vehicle', 'Availability', 'Licence', 'Login', '']}
            empty={!(q.data ?? []).length && <EmptyState title="No drivers registered" />}>
            {(q.data ?? []).map((d) => (
              <tr key={d.id} className={!d.is_active ? 'opacity-50' : ''}>
                <Td className="font-medium">{d.full_name}{!d.is_active && <Badge className="ml-2">Inactive</Badge>}</Td>
                <Td>{locationName(d.location_id)}</Td>
                <Td>{displayPhone(d.phone)}</Td>
                <Td>{d.registration_number ? <><span className="font-mono">{d.registration_number}</span><span className="block text-xs text-gray-500">{d.make} {d.model}</span></> : <span className="text-gray-400">None</span>}</Td>
                <Td><AvailabilityBadge status={d.availability} /></Td>
                <Td className="text-xs">{d.licence_number ?? '—'}{d.licence_expiry && <span className={`block ${d.licence_expiry < today ? 'font-semibold text-red-700' : 'text-gray-500'}`}>exp {pngDate(d.licence_expiry)}</span>}</Td>
                <Td>{d.profile_id ? <Badge tone="green">Active</Badge> : <Badge>None</Badge>}</Td>
                <Td>
                  {isSuperAdmin && (
                    <div className="flex flex-wrap gap-1">
                      <IconBtn label="Edit" onClick={() => setDialog({ kind: 'edit', d })}><Pencil className="h-4 w-4" /></IconBtn>
                      <IconBtn label="Vehicle" onClick={() => setDialog({ kind: 'vehicle', d })}><Car className="h-4 w-4" /></IconBtn>
                      <IconBtn label="Transfer" onClick={() => setDialog({ kind: 'transfer', d })}><ArrowLeftRight className="h-4 w-4" /></IconBtn>
                      <IconBtn label={d.profile_id ? 'Reset password' : 'Create login'} onClick={() => setDialog({ kind: 'login', d })}><KeyRound className="h-4 w-4" /></IconBtn>
                    </div>
                  )}
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <FormModal open={dialog?.kind === 'edit'} onClose={() => setDialog(null)} title={dialog?.kind === 'edit' && dialog.d ? 'Edit driver' : 'Register driver'}
        initial={dialog?.kind === 'edit' ? (dialog.d as unknown as Record<string, unknown>) ?? { location_id: locationId ?? '', is_active: true } : null}
        fields={[
          { name: 'full_name', label: 'Full name', required: true },
          { name: 'phone', label: 'Mobile', type: 'tel' },
          ...(dialog?.kind === 'edit' && dialog.d ? [] : [{ name: 'location_id', label: 'Operating location', type: 'select' as const, required: true, options: locOpts }]),
          { name: 'licence_number', label: 'Licence number' },
          { name: 'licence_expiry', label: 'Licence expiry', type: 'date' },
          { name: 'is_active', label: 'Active driver', type: 'checkbox' },
          { name: 'notes', label: 'Notes', type: 'textarea' },
        ]}
        onSubmit={async (v) => {
          if (v.phone) v.phone = normalizePhone(String(v.phone)) ?? v.phone;
          if (dialog?.kind === 'edit' && dialog.d) await must(supabase.from('drivers').update(v).eq('id', dialog.d.id));
          else await must(supabase.from('drivers').insert(v));
          toast('Driver saved'); q.reload();
        }} />

      <FormModal open={dialog?.kind === 'vehicle'} onClose={() => setDialog(null)} title={`Assign vehicle · ${dialog?.d?.full_name ?? ''}`} submitLabel="Assign"
        initial={dialog?.kind === 'vehicle' ? { vehicle_id: dialog.d.vehicle_id ?? '' } : null}
        fields={[{ name: 'vehicle_id', label: 'Vehicle (same location)', type: 'select', hint: 'Choose “—” to remove the current vehicle',
          options: (vehicles.data ?? []).filter((v) => dialog?.d && v.location_id === dialog.d.location_id && v.status !== 'inactive')
            .map((v) => ({ value: v.id, label: `${v.registration_number} · ${v.make} ${v.model}` })) },
          { name: 'notes', label: 'Notes', type: 'textarea' }]}
        onSubmit={async (v) => { await api.assignVehicle(dialog!.d!.id, (v.vehicle_id as string) || null, v.notes as string); toast('Vehicle assignment updated'); q.reload(); }} />

      <FormModal open={dialog?.kind === 'transfer'} onClose={() => setDialog(null)} title={`Transfer ${dialog?.d?.full_name ?? ''}`} submitLabel="Transfer"
        initial={dialog?.kind === 'transfer' ? { location_id: dialog.d.location_id } : null}
        fields={[{ name: 'location_id', label: 'New operating location', type: 'select', required: true, options: locOpts,
          hint: 'The vehicle assignment ends if the vehicle stays in the old location.' }]}
        onSubmit={async (v) => { await api.transferDriver(dialog!.d!.id, v.location_id as string); toast('Driver transferred'); q.reload(); }} />

      <FormModal open={dialog?.kind === 'login'} onClose={() => setDialog(null)}
        title={dialog?.d?.profile_id ? `Reset password · ${dialog.d.full_name}` : `Create login · ${dialog?.d?.full_name ?? ''}`}
        submitLabel={dialog?.d?.profile_id ? 'Reset password' : 'Create login'}
        initial={dialog?.kind === 'login' ? { phone: dialog.d.phone ?? '' } : null}
        fields={[
          ...(dialog?.d?.profile_id ? [] : [{ name: 'phone', label: 'Login phone number', type: 'tel' as const, required: true, hint: 'Driver signs in with this number' }]),
          { name: 'password', label: 'Temporary password (min 8 characters)', required: true },
        ]}
        onSubmit={async (v) => {
          const d = dialog!.d!;
          if (d.profile_id) await adminUsers({ action: 'set_password', user_id: d.profile_id, password: v.password });
          else await adminUsers({ action: 'create_user', role: 'driver', phone: v.phone, password: v.password, full_name: d.full_name, driver_id: d.id });
          toast('Login saved — share the password with the driver privately'); q.reload();
        }} />
    </div>
  );
}

export function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button title={label} onClick={onClick}
      className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-gray-600 ring-1 ring-gray-200 hover:bg-gray-100 hover:text-ink max-md:py-2">
      {children}<span>{label}</span>
    </button>
  );
}
