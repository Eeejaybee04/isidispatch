import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, KanbanSquare, List, Plus, Search } from 'lucide-react';
import { Badge, Button, Card, EmptyState, Input, PageHeader, PaymentBadge, Segmented, Select, Spinner, StatusBadge, Table, Td, QueryError } from '@/components/ui';
import { BookingDrawer } from '@/components/booking/BookingDrawer';
import { NewBookingModal } from '@/components/booking/NewBookingModal';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { BOOKING_SELECT, must, type BookingRow } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { BOOKING_STATUS, SOURCES } from '@/lib/constants';
import { displayPhone, kina, normalizePhone, pngDateTime, pngToday } from '@/lib/format';
import { downloadCsv } from '@/lib/csv';
import type { BookingSource, BookingStatus } from '@/lib/types';

const KANBAN: { title: string; statuses: BookingStatus[] }[] = [
  { title: 'Pending', statuses: ['pending'] },
  { title: 'Confirmed', statuses: ['confirmed'] },
  { title: 'Assigned', statuses: ['assigned', 'accepted'] },
  { title: 'On the way', statuses: ['driver_en_route', 'driver_arrived'] },
  { title: 'In trip', statuses: ['passenger_picked_up'] },
  { title: 'Completed', statuses: ['trip_completed'] },
  { title: 'Cancelled', statuses: ['cancelled'] },
];

export default function Bookings() {
  const { locationId } = useLocationFilter();
  const [params, setParams] = useSearchParams();
  const [view, setView] = useState<'table' | 'board'>(() => (localStorage.getItem('isd.bview') as 'table' | 'board') || 'table');
  const [status, setStatus] = useState<'' | BookingStatus | 'open'>('');
  const [source, setSource] = useState<'' | BookingSource>('');
  const [from, setFrom] = useState(pngToday(-6));
  const [to, setTo] = useState(pngToday());
  const [search, setSearch] = useState('');
  const [newOpen, setNewOpen] = useState(false);
  const openId = params.get('open');
  useEffect(() => { try { localStorage.setItem('isd.bview', view); } catch { /* ignore */ } }, [view]);

  const q = useQuery(async () => {
    let query = supabase.from('bookings').select(BOOKING_SELECT)
      .gte('created_at', new Date(`${from}T00:00:00+10:00`).toISOString())
      .lt('created_at', new Date(new Date(`${to}T00:00:00+10:00`).getTime() + 86400000).toISOString())
      .order('created_at', { ascending: false }).limit(500);
    if (locationId) query = query.eq('location_id', locationId);
    if (status === 'open') query = query.not('status', 'in', '(trip_completed,cancelled)');
    else if (status) query = query.eq('status', status);
    if (source) query = query.eq('source', source);
    const s = search.trim();
    if (s) {
      const phone = normalizePhone(s);
      if (/^IF-/i.test(s)) query = query.ilike('reference', `${s.toUpperCase()}%`);
      else if (phone) query = query.eq('customer_phone', phone);
      else query = query.ilike('customer_name', `%${s.replace(/[%_,()]/g, '')}%`);
    }
    return (await must(query)) as unknown as BookingRow[];
  }, [locationId, status, source, from, to, search]);
  useRealtime(['bookings'], q.reload);

  const rows = q.data ?? [];
  const grouped = useMemo(() => KANBAN.map((c) => ({ ...c, items: rows.filter((r) => c.statuses.includes(r.status)) })), [rows]);
  const setOpen = (id: string | null) => { const p = new URLSearchParams(params); id ? p.set('open', id) : p.delete('open'); setParams(p, { replace: true }); };

  const exportCsv = () => downloadCsv(`bookings_${from}_${to}.csv`, rows.map((b) => ({
    reference: b.reference, location: b.locations?.code, created_png: pngDateTime(b.created_at), source: SOURCES[b.source],
    customer: b.customer_name, phone: b.customer_phone, pickup: b.pickup_location, destination: b.destination,
    type: b.booking_type, scheduled_png: pngDateTime(b.scheduled_at), status: BOOKING_STATUS[b.status].label,
    driver: b.drivers?.full_name, vehicle: b.vehicles?.registration_number, fare: b.confirmed_fare ?? '', paid: b.amount_paid,
    payment_status: b.payment_status,
  })));

  return (
    <div>
      <PageHeader title="Bookings" subtitle={`${rows.length} booking(s)`}
        actions={<>
          <Segmented value={view} onChange={setView} options={[{ value: 'table', label: <span className="flex items-center gap-1"><List className="h-4 w-4" />Table</span> }, { value: 'board', label: <span className="flex items-center gap-1"><KanbanSquare className="h-4 w-4" />Board</span> }]} />
          <Button variant="secondary" icon={<Download className="h-4 w-4" />} onClick={exportCsv} disabled={!rows.length}>CSV</Button>
          <Button icon={<Plus className="h-4 w-4" />} onClick={() => setNewOpen(true)}>New booking</Button>
        </>} />
      <QueryError error={q.error} onRetry={q.reload} />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-gray-400" />
          <Input className="w-64 pl-9" placeholder="Reference, phone or name" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Select className="w-44" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="">All statuses</option><option value="open">All open</option>
          {Object.entries(BOOKING_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
        </Select>
        <Select className="w-44" value={source} onChange={(e) => setSource(e.target.value as typeof source)}>
          <option value="">All sources</option>{Object.entries(SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </Select>
        <Input type="date" className="w-40" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
        <span className="text-gray-400">–</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
      </div>

      {q.loading && !q.data ? <Spinner /> : view === 'table' ? (
        <Card>
          <Table head={['Reference', 'Customer', 'Location', 'Pickup → Destination', 'Driver / Vehicle', 'Fare', 'Payment', 'Status', 'Booked', 'Source']}
            empty={!rows.length && <EmptyState title="No bookings match these filters" />}>
            {rows.map((b) => (
              <tr key={b.id} className="cursor-pointer hover:bg-gray-50" onClick={() => setOpen(b.id)}>
                <Td className="font-mono font-semibold">{b.reference}{b.booking_type === 'scheduled' && <span className="block text-xs font-normal text-violet-700">⏱ {pngDateTime(b.scheduled_at)}</span>}</Td>
                <Td>{b.customer_name}<span className="block text-xs text-gray-500">{displayPhone(b.customer_phone)}</span></Td>
                <Td>{b.locations?.code}</Td>
                <Td className="max-w-xs whitespace-normal">{b.pickup_location} <span className="text-gray-400">→</span> {b.destination}</Td>
                <Td>{b.drivers?.full_name ?? <span className="text-gray-400">—</span>}<span className="block font-mono text-xs text-gray-500">{b.vehicles?.registration_number}</span></Td>
                <Td className="tabular-nums">{b.confirmed_fare != null ? kina(b.confirmed_fare) : <span className="text-gray-400">{b.estimated_fare != null ? `~${kina(b.estimated_fare)}` : '—'}</span>}</Td>
                <Td><PaymentBadge status={b.payment_status} /></Td>
                <Td><StatusBadge status={b.status} /></Td>
                <Td className="text-xs text-gray-600">{pngDateTime(b.created_at)}</Td>
                <Td className="text-xs text-gray-600">{SOURCES[b.source]}</Td>
              </tr>
            ))}
          </Table>
        </Card>
      ) : (
        <div className="flex gap-3 overflow-x-auto pb-4">
          {grouped.map((col) => (
            <div key={col.title} className="w-72 shrink-0 rounded-xl bg-gray-100 p-2">
              <p className="flex items-center justify-between px-2 py-1 text-xs font-semibold uppercase tracking-wide text-gray-600"><span>{col.title}</span><Badge>{col.items.length}</Badge></p>
              <div className="mt-1 space-y-2">
                {col.items.map((b) => (
                  <button key={b.id} onClick={() => setOpen(b.id)} className="block w-full rounded-lg bg-white p-3 text-left shadow-sm ring-1 ring-gray-200 hover:ring-brand-600">
                    <div className="flex items-center justify-between gap-2"><span className="font-mono text-xs font-semibold">{b.reference}</span><StatusBadge status={b.status} /></div>
                    <p className="mt-1 text-sm font-medium">{b.customer_name}</p>
                    <p className="mt-0.5 line-clamp-2 text-xs text-gray-600">{b.pickup_location} → {b.destination}</p>
                    <div className="mt-2 flex items-center justify-between text-xs text-gray-500">
                      <span>{b.drivers?.full_name ?? (b.booking_type === 'scheduled' ? `⏱ ${pngDateTime(b.scheduled_at)}` : 'Unassigned')}</span>
                      <span className="tabular-nums">{b.confirmed_fare != null ? kina(b.confirmed_fare) : ''}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
      <BookingDrawer bookingId={openId} onClose={() => setOpen(null)} />
      <NewBookingModal open={newOpen} onClose={() => setNewOpen(false)} defaultLocation={locationId}
        onCreated={(id) => { setNewOpen(false); setOpen(id); q.reload(); }} />
    </div>
  );
}
