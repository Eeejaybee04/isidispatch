import { useRef, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Camera, Pencil, Plus } from 'lucide-react';
import { Button, Card, EmptyState, PageHeader, Spinner, Table, Td, VehicleStatusBadge, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { api, must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { VEHICLE_CATEGORIES, VEHICLE_STATUS } from '@/lib/constants';
import { pngDate, pngToday } from '@/lib/format';
import type { Vehicle } from '@/lib/types';
import { IconBtn } from './Drivers';

type Row = Vehicle & { vehicle_owners: { full_name: string } | null; vehicle_assignments: { ended_at: string | null; drivers: { full_name: string } | null }[] };

export default function Vehicles() {
  const { locationId, locations, locationName } = useLocationFilter();
  const { isSuperAdmin } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<Row | 'new' | null>(null);
  const [transfer, setTransfer] = useState<Row | null>(null);

  const q = useQuery(async () => {
    let query = supabase.from('vehicles').select(`*, ${isSuperAdmin ? 'vehicle_owners(full_name), ' : ''}vehicle_assignments(ended_at, drivers(full_name))`).order('registration_number');
    if (locationId) query = query.eq('location_id', locationId);
    return (await must(query)) as unknown as Row[];
  }, [locationId, isSuperAdmin]);
  const owners = useQuery(async () => isSuperAdmin ? (await must(supabase.from('vehicle_owners').select('id, full_name').eq('is_active', true).order('full_name'))) as { id: string; full_name: string }[] : [], [isSuperAdmin]);
  const classes = useQuery(async () => (await must(supabase.from('service_classes').select('id, name, is_active').order('sort_order'))) as { id: string; name: string; is_active: boolean }[], []);
  const className = (id: string | null | undefined) => classes.data?.find((c) => c.id === id)?.name ?? 'No class';
  const photoInput = useRef<HTMLInputElement>(null);
  const [photoFor, setPhotoFor] = useState<Row | null>(null);
  const photoUrl = (path: string | null | undefined) => path ? supabase.storage.from('vehicle-photos').getPublicUrl(path).data.publicUrl : null;
  async function uploadPhoto(file: File) {
    const v = photoFor; setPhotoFor(null);
    if (!v) return;
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size > 3 * 1024 * 1024) { toast('Use a JPG, PNG or WebP photo under 3 MB', 'error'); return; }
    const path = `${v.id}/${Date.now()}.${file.type.split('/')[1]}`;
    const { error } = await supabase.storage.from('vehicle-photos').upload(path, file, { contentType: file.type });
    if (error) { toast(error.message, 'error'); return; }
    try { await must(supabase.from('vehicles').update({ photo_path: path }).eq('id', v.id)); toast('Photo saved'); q.reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  }
  const today = pngToday(); const soon = pngToday(30);
  const expiry = (d: string | null) => !d ? <span className="text-gray-400">—</span> :
    <span className={d < today ? 'font-semibold text-red-700' : d < soon ? 'font-medium text-amber-700' : ''}>{d < soon && <AlertTriangle className="mr-1 inline h-3 w-3" />}{pngDate(d)}</span>;

  return (
    <div>
      <PageHeader title="Vehicles" subtitle="Managed vehicles. Only available, registered and insured vehicles can be dispatched."
        actions={isSuperAdmin && <Button icon={<Plus className="h-4 w-4" />} onClick={() => setEdit('new')}>Add vehicle</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      <Card>
        {q.loading && !q.data ? <Spinner /> : (
          <Table head={['Vehicle', 'Location', ...(isSuperAdmin ? ['Owner / fee'] : []), 'Driver', 'Status', 'Rego / insurance expiry', '']}
            empty={!(q.data ?? []).length && <EmptyState title="No vehicles yet" />}>
            {(q.data ?? []).map((v) => (
              <tr key={v.id}>
                <Td><div className="flex items-start gap-2">{photoUrl(v.photo_path) && <img src={photoUrl(v.photo_path)!} alt="" className="h-10 w-14 rounded object-cover" />}<div>
                  <span className="font-mono font-semibold">{v.registration_number}</span>
                  <span className="block text-xs text-gray-500">{v.make} {v.model}{v.year ? ` · ${v.year}` : ''}{v.colour ? ` · ${v.colour}` : ''}</span>
                  <span className="block text-xs text-gray-500"><span className="font-medium text-gray-700">{className(v.service_class_id)}</span> · {VEHICLE_CATEGORIES[v.category]} · {v.seating_capacity} seats</span></div></div></Td>
                <Td>{locationName(v.location_id)}</Td>
                {isSuperAdmin && <Td>{v.vehicle_owners?.full_name ?? '—'}<span className="block text-xs text-gray-500">Isiway fee {Number(v.management_fee_percent)}%</span></Td>}
                <Td>{v.vehicle_assignments?.find((a) => !a.ended_at)?.drivers?.full_name ?? <span className="text-gray-400">—</span>}</Td>
                <Td><VehicleStatusBadge status={v.status} /></Td>
                <Td className="text-xs"><span className="block">Rego {expiry(v.registration_expiry)}</span><span className="block">Insurance {expiry(v.insurance_expiry)}</span></Td>
                <Td>{isSuperAdmin && <div className="flex flex-wrap gap-1">
                  <IconBtn label="Edit" onClick={() => setEdit(v)}><Pencil className="h-4 w-4" /></IconBtn>
                  <IconBtn label="Transfer" onClick={() => setTransfer(v)}><ArrowLeftRight className="h-4 w-4" /></IconBtn>
                  <IconBtn label="Upload photo" onClick={() => { setPhotoFor(v); photoInput.current?.click(); }}><Camera className="h-4 w-4" /></IconBtn>
                </div>}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <FormModal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit === 'new' ? 'Add vehicle' : 'Edit vehicle'}
        initial={edit === 'new' ? { location_id: locationId ?? '', category: 'sedan', seating_capacity: 4, status: 'available' } : (edit as unknown as Record<string, unknown>)}
        fields={[
          { name: 'registration_number', label: 'Registration number', required: true },
          ...(edit === 'new' ? [{ name: 'location_id', label: 'Operating location', type: 'select' as const, required: true, options: locations.map((l) => ({ value: l.id, label: l.name })) }] : []),
          { name: 'make', label: 'Make', required: true }, { name: 'model', label: 'Model', required: true },
          { name: 'year', label: 'Year', type: 'number', min: '1980', max: '2100' }, { name: 'colour', label: 'Colour' },
          { name: 'service_class_id', label: 'Service class (what customers book)', type: 'select', options: (classes.data ?? []).map((c) => ({ value: c.id, label: c.name + (c.is_active ? '' : ' (off)') })),
            hint: 'Empty = chosen automatically from the body type.' },
          { name: 'category', label: 'Body type', type: 'select', required: true, options: Object.entries(VEHICLE_CATEGORIES).map(([value, label]) => ({ value, label })) },
          { name: 'seating_capacity', label: 'Seats (passengers)', type: 'number', required: true, min: '1' },
          { name: 'status', label: 'Status', type: 'select', required: true, options: Object.entries(VEHICLE_STATUS).filter(([k]) => k !== 'on_trip').map(([value, v]) => ({ value, label: v.label })) },
          { name: 'owner_id', label: 'Vehicle owner', type: 'select', options: (owners.data ?? []).map((o) => ({ value: o.id, label: o.full_name })) },
          { name: 'registration_expiry', label: 'Registration expiry', type: 'date' },
          { name: 'insurance_expiry', label: 'Insurance expiry', type: 'date' },
          { name: 'management_fee_percent', label: 'Isiway management fee %', type: 'number', step: '0.01', min: '0', max: '100',
            hint: 'Leave empty to use the default from Settings. Changes apply to future trips only.' },
          { name: 'litres_per_100km', label: 'Fuel use (L/100 km)', type: 'number', step: '0.1', min: '1', max: '60', hint: 'Empty = the service class figure.' },
          { name: 'fuel_type', label: 'Fuel', type: 'select', options: [{ value: 'petrol', label: 'Petrol' }, { value: 'diesel', label: 'Diesel' }], hint: 'Empty = the service class fuel.' },
          { name: 'notes', label: 'Notes', type: 'textarea' },
        ]}
        onSubmit={async (v) => {
          if (edit === 'new' && !v.service_class_id) delete v.service_class_id;
          if (edit === 'new') await must(supabase.from('vehicles').insert(v));
          else { if (v.status === (edit as Row).status) delete v.status; await must(supabase.from('vehicles').update(v).eq('id', (edit as Row).id)); }
          toast('Vehicle saved'); q.reload();
        }} />
      <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void uploadPhoto(f); }} />
      <FormModal open={Boolean(transfer)} onClose={() => setTransfer(null)} title={`Transfer ${transfer?.registration_number ?? ''}`} submitLabel="Transfer"
        initial={transfer ? { location_id: transfer.location_id } : null}
        fields={[{ name: 'location_id', label: 'New operating location', type: 'select', required: true, options: locations.map((l) => ({ value: l.id, label: l.name })) }]}
        onSubmit={async (v) => { await api.transferVehicle(transfer!.id, v.location_id as string); toast('Vehicle transferred'); q.reload(); }} />
    </div>
  );
}
