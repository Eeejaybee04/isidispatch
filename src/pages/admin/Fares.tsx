import { useState } from 'react';
import { Pencil, Plus } from 'lucide-react';
import { Alert, Badge, Button, Card, EmptyState, PageHeader, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { FARE_TYPES, VEHICLE_CATEGORIES } from '@/lib/constants';
import { kina } from '@/lib/format';
import type { FareRule, Zone } from '@/lib/types';
import { IconBtn } from './Drivers';

export default function Fares() {
  const { locationId, locations, locationName } = useLocationFilter();
  const { isSuperAdmin } = useAuth();
  const toast = useToast();
  const [edit, setEdit] = useState<FareRule | 'new' | null>(null);
  const [formLoc, setFormLoc] = useState<string>('');
  const q = useQuery(async () => {
    let f = supabase.from('fare_rules').select('*').order('fare_type').order('name');
    if (locationId) f = f.eq('location_id', locationId);
    const [fares, zones] = await Promise.all([must(f), must(supabase.from('service_zones').select('*').order('name'))]);
    return { fares: fares as FareRule[], zones: zones as Zone[] };
  }, [locationId]);
  const zoneName = (id: string | null) => q.data?.zones.find((z) => z.id === id)?.name ?? '—';
  const zoneOpts = (q.data?.zones ?? []).filter((z) => z.location_id === formLoc).map((z) => ({ value: z.id, label: z.name }));
  const open = (r: FareRule | 'new') => { setFormLoc(r === 'new' ? (locationId ?? locations[0]?.id ?? '') : r.location_id); setEdit(r); };

  return (
    <div>
      <PageHeader title="Fare Management" subtitle="Location-specific fares. No fares are hardcoded — dispatchers confirm every fare before assignment."
        actions={isSuperAdmin && <Button icon={<Plus className="h-4 w-4" />} onClick={() => open('new')}>Add fare rule</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      {!isSuperAdmin && <Alert tone="blue" className="mb-4">You can view fares for your locations. Only administrators can change fare rules.</Alert>}
      <Card>
        {q.loading && !q.data ? <Spinner /> : (
          <Table head={['Location', 'Name', 'Type', 'Pickup zone', 'Destination zone', 'Vehicle', 'Fare', 'Status', '']}
            empty={!(q.data?.fares ?? []).length && <EmptyState title="No fare rules configured">Add zone-to-zone, airport, hourly or daily hire fares.</EmptyState>}>
            {(q.data?.fares ?? []).map((r) => (
              <tr key={r.id} className={!r.is_active ? 'opacity-50' : ''}>
                <Td>{locationName(r.location_id)}</Td>
                <Td className="font-medium">{r.name}{r.notes && <span className="block text-xs font-normal text-gray-500">{r.notes}</span>}</Td>
                <Td>{FARE_TYPES[r.fare_type]}</Td>
                <Td>{zoneName(r.pickup_zone_id)}</Td>
                <Td>{zoneName(r.destination_zone_id)}{r.pickup_zone_id && r.is_bidirectional && <span className="text-xs text-gray-400"> ⇄</span>}</Td>
                <Td>{r.vehicle_category ? VEHICLE_CATEGORIES[r.vehicle_category] : 'Any'}</Td>
                <Td className="font-semibold tabular-nums">{r.amount == null ? <Badge tone="amber">Custom quote</Badge> : `${kina(r.amount)}${r.unit !== 'trip' ? ` / ${r.unit}` : ''}`}</Td>
                <Td>{r.is_active ? <Badge tone="green">Active</Badge> : <Badge>Inactive</Badge>}</Td>
                <Td>{isSuperAdmin && <IconBtn label="Edit" onClick={() => open(r)}><Pencil className="h-4 w-4" /></IconBtn>}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <FormModal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit === 'new' ? 'Add fare rule' : 'Edit fare rule'}
        initial={edit === 'new' ? { location_id: formLoc, fare_type: 'zone_to_zone', unit: 'trip', is_active: true, is_bidirectional: true } : (edit as unknown as Record<string, unknown>)}
        fields={[
          ...(edit === 'new' ? [{ name: 'location_id', label: 'Location', type: 'select' as const, required: true, options: locations.map((l) => ({ value: l.id, label: l.name })),
            hint: 'Save, then reopen to pick zones if you change location' }] : []),
          { name: 'name', label: 'Name', required: true, hint: 'e.g. Town ⇄ Yawasoro' },
          { name: 'fare_type', label: 'Fare type', type: 'select', required: true, options: Object.entries(FARE_TYPES).map(([value, label]) => ({ value, label })) },
          { name: 'pickup_zone_id', label: 'Pickup zone', type: 'select', options: zoneOpts },
          { name: 'destination_zone_id', label: 'Destination zone', type: 'select', options: zoneOpts },
          { name: 'vehicle_category', label: 'Vehicle category', type: 'select', options: Object.entries(VEHICLE_CATEGORIES).map(([value, label]) => ({ value, label })) },
          { name: 'amount', label: 'Amount (K) — leave empty for custom quote', type: 'number', step: '0.50', min: '0' },
          { name: 'unit', label: 'Charged per', type: 'select', required: true, options: [{ value: 'trip', label: 'Trip' }, { value: 'hour', label: 'Hour' }, { value: 'day', label: 'Day' }] },
          { name: 'is_bidirectional', label: 'Same fare in both directions', type: 'checkbox' },
          { name: 'is_active', label: 'Active', type: 'checkbox' },
          { name: 'notes', label: 'Notes', type: 'textarea' },
        ]}
        onSubmit={async (v) => {
          if (v.fare_type === 'custom_quote') v.amount = null;
          if (edit === 'new') await must(supabase.from('fare_rules').insert(v));
          else await must(supabase.from('fare_rules').update(v).eq('id', (edit as FareRule).id));
          toast('Fare rule saved'); q.reload();
        }} />
    </div>
  );
}
