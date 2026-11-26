import { useState } from 'react';
import { Pencil, Plus } from 'lucide-react';
import { Badge, Button, Card, EmptyState, PageHeader, Spinner, Table, Td, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { displayPhone, normalizePhone } from '@/lib/format';
import type { VehicleOwner } from '@/lib/types';
import { IconBtn } from './Drivers';

type Row = VehicleOwner & { vehicles: { registration_number: string }[] };

export default function Owners() {
  const toast = useToast();
  const [edit, setEdit] = useState<Row | 'new' | null>(null);
  const q = useQuery(async () => (await must(supabase.from('vehicle_owners').select('*, vehicles(registration_number)').order('full_name'))) as unknown as Row[], []);
  return (
    <div>
      <PageHeader title="Vehicle Owners" subtitle="Private owners whose vehicles IsiFleets manages. Owner portal & settlement statements are a future module."
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={() => setEdit('new')}>Add owner</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      <Card>
        {q.loading && !q.data ? <Spinner /> : (
          <Table head={['Owner', 'Phone', 'Email', 'Vehicles', 'Bank', '']} empty={!(q.data ?? []).length && <EmptyState title="No vehicle owners yet" />}>
            {(q.data ?? []).map((o) => (
              <tr key={o.id} className={!o.is_active ? 'opacity-50' : ''}>
                <Td className="font-medium">{o.full_name}{!o.is_active && <Badge className="ml-2">Inactive</Badge>}</Td>
                <Td>{displayPhone(o.phone)}</Td><Td>{o.email ?? '—'}</Td>
                <Td className="font-mono text-xs">{o.vehicles.map((v) => v.registration_number).join(', ') || '—'}</Td>
                <Td className="text-xs">{o.bank_name ? `${o.bank_name} ····${(o.bank_account_number ?? '').slice(-4)}` : '—'}</Td>
                <Td><IconBtn label="Edit" onClick={() => setEdit(o)}><Pencil className="h-4 w-4" /></IconBtn></Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <FormModal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit === 'new' ? 'Add vehicle owner' : 'Edit vehicle owner'}
        initial={edit === 'new' ? { is_active: true } : (edit as unknown as Record<string, unknown>)}
        fields={[
          { name: 'full_name', label: 'Owner / company name', required: true }, { name: 'phone', label: 'Phone', type: 'tel' },
          { name: 'email', label: 'Email', type: 'email' }, { name: 'bank_name', label: 'Bank' },
          { name: 'bank_account_name', label: 'Account name' }, { name: 'bank_account_number', label: 'Account number' },
          { name: 'is_active', label: 'Active', type: 'checkbox' }, { name: 'notes', label: 'Notes / agreement details', type: 'textarea' },
        ]}
        onSubmit={async (v) => {
          if (v.phone) v.phone = normalizePhone(String(v.phone)) ?? v.phone;
          if (edit === 'new') await must(supabase.from('vehicle_owners').insert(v));
          else await must(supabase.from('vehicle_owners').update(v).eq('id', (edit as Row).id));
          toast('Owner saved'); q.reload();
        }} />
    </div>
  );
}
