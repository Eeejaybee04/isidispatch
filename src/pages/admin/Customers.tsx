import { useState } from 'react';
import { Download, Pencil, Search } from 'lucide-react';
import { Button, Card, EmptyState, Input, PageHeader, Spinner, StatusBadge, Table, Td, Badge, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { BookingDrawer } from '@/components/booking/BookingDrawer';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { displayPhone, kina, normalizePhone, pngDate, pngDateTime } from '@/lib/format';
import { downloadCsv } from '@/lib/csv';
import type { Booking, CustomerStats } from '@/lib/types';

export default function Customers() {
  const { locations, locationName } = useLocationFilter();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<CustomerStats | null>(null);
  const [editing, setEditing] = useState<CustomerStats | null>(null);
  const [openBooking, setOpenBooking] = useState<string | null>(null);

  const q = useQuery(async () => {
    let query = supabase.from('customer_stats').select('*').order('last_booking_at', { ascending: false, nullsFirst: false }).limit(200);
    const s = search.trim();
    if (s) {
      const phone = normalizePhone(s);
      query = phone ? query.like('phone', `%${phone.slice(-7)}%`) : query.ilike('full_name', `%${s.replace(/[%_,()]/g, '')}%`);
    }
    return (await must(query)) as CustomerStats[];
  }, [search]);

  const history = useQuery(async () => selected
    ? (await must(supabase.from('bookings').select('*').eq('customer_id', selected.id).order('created_at', { ascending: false }).limit(50))) as Booking[]
    : [], [selected?.id]);

  return (
    <div>
      <PageHeader title="Customers" subtitle="Central customer database across all locations"
        actions={<Button variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => downloadCsv('customers.csv', (q.data ?? []).map((c) => ({
          name: c.full_name, phone: c.phone, preferred_location: locationName(c.preferred_location_id), total_bookings: c.total_bookings,
          completed: c.completed_bookings, outstanding: c.outstanding_amount, corporate: c.is_corporate, notes: c.notes, since: pngDate(c.created_at) })))}>CSV</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      <div className="relative mb-4 max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
        <Input className="pl-9" placeholder="Search by phone number or name" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>
      <div className="grid gap-4 lg:grid-cols-5">
        <Card className="lg:col-span-3">
          {q.loading && !q.data ? <Spinner /> : (
            <Table head={['Customer', 'Phone', 'Preferred', 'Trips', 'Outstanding', 'Last booking']}
              empty={!(q.data ?? []).length && <EmptyState title="No customers found" />}>
              {(q.data ?? []).map((c) => (
                <tr key={c.id} className={`cursor-pointer hover:bg-gray-50 ${selected?.id === c.id ? 'bg-brand-50' : ''}`} onClick={() => setSelected(c)}>
                  <Td className="font-medium">{c.full_name}{c.is_corporate && <Badge tone="violet" className="ml-2">Corporate</Badge>}</Td>
                  <Td>{displayPhone(c.phone)}</Td>
                  <Td>{locationName(c.preferred_location_id)}</Td>
                  <Td className="tabular-nums">{c.completed_bookings}/{c.total_bookings}</Td>
                  <Td className={Number(c.outstanding_amount) > 0 ? 'font-semibold text-red-700' : ''}>{kina(c.outstanding_amount)}</Td>
                  <Td className="text-xs text-gray-600">{pngDateTime(c.last_booking_at)}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
        <Card className="lg:col-span-2" title={selected ? selected.full_name : 'Customer details'}
          actions={selected && <Button size="sm" variant="secondary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(selected)}>Edit</Button>}>
          {!selected ? <p className="p-6 text-sm text-gray-500">Select a customer to see their booking history.</p> : (
            <div>
              <div className="space-y-1 px-4 py-3 text-sm">
                <p>{displayPhone(selected.phone)}</p>
                {selected.notes && <p className="rounded-lg bg-amber-50 p-2 text-amber-900">{selected.notes}</p>}
              </div>
              <ul className="divide-y divide-gray-100 border-t">
                {(history.data ?? []).map((b) => (
                  <li key={b.id}><button className="flex w-full items-center gap-2 px-4 py-2 text-left text-sm hover:bg-gray-50" onClick={() => setOpenBooking(b.id)}>
                    <span className="font-mono text-xs">{b.reference}</span><StatusBadge status={b.status} />
                    <span className="min-w-0 flex-1 truncate text-gray-600">{b.pickup_location} → {b.destination}</span>
                    <span className="text-xs tabular-nums">{kina(b.confirmed_fare)}</span>
                  </button></li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      </div>
      <FormModal open={Boolean(editing)} onClose={() => setEditing(null)} title="Edit customer" initial={editing as unknown as Record<string, unknown>}
        fields={[
          { name: 'full_name', label: 'Name', required: true },
          { name: 'preferred_location_id', label: 'Preferred location', type: 'select', options: locations.map((l) => ({ value: l.id, label: l.name })) },
          { name: 'is_corporate', label: 'Corporate customer', type: 'checkbox' },
          { name: 'notes', label: 'Customer notes', type: 'textarea' },
        ]}
        onSubmit={async (v) => {
          await must(supabase.from('customers').update(v).eq('id', editing!.id));
          toast('Customer updated'); q.reload(); setSelected({ ...editing!, ...(v as Partial<CustomerStats>) });
        }} />
      <BookingDrawer bookingId={openBooking} onClose={() => setOpenBooking(null)} />
    </div>
  );
}
