import { useState } from 'react';
import { Pencil, Plus } from 'lucide-react';
import { Badge, Button, Card, EmptyState, PageHeader, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import type { ServiceClass } from '@/lib/types';
import { IconBtn } from './Drivers';

const opt = (v: unknown, unit: string) => (v == null ? <span className="text-gray-400">location rule</span> : `${Number(v)}${unit}`);

/** Ride types customers book (Isi Comfort, Premium, XL…) and their pricing inputs. */
export default function ServiceClasses() {
  const toast = useToast();
  const [edit, setEdit] = useState<ServiceClass | 'new' | null>(null);
  const q = useQuery(async () => {
    const [classes, vehicles] = await Promise.all([
      must(supabase.from('service_classes').select('*').order('sort_order').order('name')),
      must(supabase.from('vehicles').select('service_class_id, status')),
    ]);
    const count = new Map<string, number>();
    for (const v of vehicles as { service_class_id: string | null; status: string }[]) {
      if (v.service_class_id && !['inactive', 'out_of_service'].includes(v.status)) count.set(v.service_class_id, (count.get(v.service_class_id) ?? 0) + 1);
    }
    return { classes: classes as ServiceClass[], count };
  }, []);

  return (
    <div>
      <PageHeader title="Service classes" subtitle="The ride types customers choose. A class appears in the app only when it is active and at least one active vehicle is assigned to it."
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={() => setEdit('new')}>Add class</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      <Card>
        {q.loading && !q.data ? <Spinner /> : (
          <Table head={['Class', 'Status', 'Vehicles', 'Fuel use', 'Wear / km', 'Driver time / min', 'Base cost', 'Minimum', 'Owner margin', 'Mgmt fee', '']}
            empty={!(q.data?.classes ?? []).length && <EmptyState title="No service classes" />}>
            {(q.data?.classes ?? []).map((c) => (
              <tr key={c.id}>
                <Td><span className="font-semibold">{c.name}</span><span className="block text-xs text-gray-500">{c.code}{c.description ? ` · ${c.description}` : ''}</span></Td>
                <Td>{c.is_active ? <Badge tone="green">Active</Badge> : <Badge tone="gray">Off</Badge>}</Td>
                <Td>{q.data?.count.get(c.id) ?? 0}</Td>
                <Td>{Number(c.litres_per_100km)} L/100 km {c.fuel_type}</Td>
                <Td>{opt(c.wear_per_km, '')}</Td><Td>{opt(c.labour_per_minute, '')}</Td>
                <Td>{opt(c.base_cost, '')}</Td><Td>{opt(c.minimum_fare, '')}</Td>
                <Td>{opt(c.owner_margin_pct, '%')}</Td><Td>{opt(c.management_fee_pct, '%')}</Td>
                <Td><IconBtn label="Edit" onClick={() => setEdit(c)}><Pencil className="h-4 w-4" /></IconBtn></Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <p className="mt-3 text-xs text-gray-500">Empty pricing fields use the location’s pricing rule (Pricing &amp; Fuel). A vehicle’s own fuel use and management agreement override the class. Classes are switched off, never deleted, so past bookings keep their history.</p>
      <FormModal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit === 'new' ? 'Add service class' : `Edit ${(edit as ServiceClass | null)?.name ?? ''}`}
        initial={edit === 'new' ? { is_active: false, fuel_type: 'petrol', litres_per_100km: 10, sort_order: 100 } : (edit as unknown as Record<string, unknown>)}
        fields={[
          { name: 'name', label: 'Name', required: true, hint: 'e.g. Isi Comfort' },
          ...(edit === 'new' ? [{ name: 'code', label: 'Code', required: true, hint: 'lowercase, e.g. comfort (cannot change later)' }] : []),
          { name: 'description', label: 'Description', wide: true },
          { name: 'litres_per_100km', label: 'Fuel use (L/100 km)', type: 'number', step: '0.1', required: true },
          { name: 'fuel_type', label: 'Fuel', type: 'select', required: true, options: [{ value: 'petrol', label: 'Petrol' }, { value: 'diesel', label: 'Diesel' }] },
          { name: 'wear_per_km', label: 'Vehicle wear per km (K)', type: 'number', step: '0.01', hint: 'Empty = location rule' },
          { name: 'labour_per_minute', label: 'Driver time per minute (K)', type: 'number', step: '0.01', hint: 'Empty = location rule' },
          { name: 'base_cost', label: 'Base operating cost (K)', type: 'number', step: '0.01', hint: 'Empty = location rule' },
          { name: 'minimum_fare', label: 'Minimum fare (K)', type: 'number', step: '0.01', hint: 'Empty = location rule' },
          { name: 'owner_margin_pct', label: 'Owner profit margin %', type: 'number', step: '0.01', min: '0', max: '99', hint: 'Empty = location rule' },
          { name: 'management_fee_pct', label: 'Isiway management fee %', type: 'number', step: '0.01', min: '0', max: '99', hint: 'Empty = vehicle agreement / location rule' },
          { name: 'sort_order', label: 'Order in the app', type: 'number' },
          { name: 'is_active', label: 'Customers can book this class', type: 'checkbox' },
        ]}
        onSubmit={async (v) => {
          if (edit === 'new') await must(supabase.from('service_classes').insert(v));
          else await must(supabase.from('service_classes').update(v).eq('id', (edit as ServiceClass).id));
          toast('Service class saved'); q.reload();
        }} />
    </div>
  );
}
