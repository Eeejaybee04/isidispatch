import { useState } from 'react';
import { Check, Download, Plus, X } from 'lucide-react';
import { Alert, Badge, Button, Card, EmptyState, Field, Modal, PageHeader, Segmented, Spinner, Table, Td, Textarea, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { BookingDrawer } from '@/components/booking/BookingDrawer';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { useRealtime } from '@/hooks/useRealtime';
import { api, must, proofUrl } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { EXPENSE_CATEGORIES, PAYMENT_METHODS } from '@/lib/constants';
import { kina, pngDate, pngDateTime, pngToday } from '@/lib/format';
import { downloadCsv } from '@/lib/csv';
import type { Payment, Vehicle } from '@/lib/types';

type PRow = Payment & { bookings: { reference: string; customer_name: string } | null; drivers: { full_name: string } | null };
type Tab = 'verify' | 'cash' | 'all' | 'expenses';

export default function Payments() {
  const { locationId, locationCode } = useLocationFilter();
  const { isSuperAdmin } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>(isSuperAdmin ? 'verify' : 'cash');
  const [openBooking, setOpenBooking] = useState<string | null>(null);
  const [reject, setReject] = useState<PRow | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const q = useQuery(async () => {
    if (tab === 'expenses') return [];
    let query = supabase.from('payments').select('*, bookings(reference, customer_name), drivers(full_name)').order('recorded_at', { ascending: false }).limit(500);
    if (locationId) query = query.eq('location_id', locationId);
    if (tab === 'verify') query = query.eq('status', 'pending_verification');
    if (tab === 'cash') query = query.eq('collection', 'driver_cash').eq('status', 'verified').eq('kind', 'payment').is('cash_remitted_at', null);
    return (await must(query)) as unknown as PRow[];
  }, [tab, locationId]);
  useRealtime(['payments'], q.reload);
  const rows = q.data ?? [];

  const verify = async (p: PRow) => {
    try { await api.verifyPayment(p.id, true); toast('Payment verified'); q.reload(); } catch (e) { toast((e as Error).message, 'error'); }
  };
  const remit = async () => {
    try { const n = await api.markCashRemitted([...selected]); toast(`${n} cash payment(s) marked as received from driver`); setSelected(new Set()); q.reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  };
  const cashTotal = rows.filter((r) => selected.has(r.id)).reduce((s, r) => s + Number(r.amount), 0);

  return (
    <div>
      <PageHeader title="Payments" subtitle="Payment collection is tracked separately from revenue allocation."
        actions={<Segmented value={tab} onChange={(t) => { setTab(t); setSelected(new Set()); }} options={[
          ...(isSuperAdmin ? [{ value: 'verify' as Tab, label: 'Verify electronic' }] : []),
          { value: 'cash', label: 'Driver cash' }, { value: 'all', label: 'All payments' },
          ...(isSuperAdmin ? [{ value: 'expenses' as Tab, label: 'Expenses' }] : []),
        ]} />} />
      <QueryError error={q.error} onRetry={q.reload} />

      {tab === 'expenses' ? <Expenses /> : (
        <Card actions={tab === 'all' && <Button size="sm" variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => downloadCsv('payments.csv', rows.map((p) => ({
          recorded_png: pngDateTime(p.recorded_at), booking: p.bookings?.reference, location: locationCode(p.location_id), driver: p.drivers?.full_name,
          kind: p.kind, amount: p.amount, method: PAYMENT_METHODS[p.method], collection: p.collection, online: p.gateway_provider ?? '', test_no_money: p.is_sandbox ? 'yes' : '', status: p.status, reference: p.reference_number,
          verified_png: pngDateTime(p.verified_at), cash_remitted_png: pngDateTime(p.cash_remitted_at) })))}>CSV</Button>}>
          {tab === 'cash' && rows.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3">
              <p className="text-sm text-gray-600">Tick the cash you have physically received from drivers.</p>
              <Button size="sm" variant="success" disabled={!selected.size} onClick={remit}>Mark {kina(cashTotal)} as received</Button>
            </div>
          )}
          {tab === 'verify' && <Alert tone="amber" className="m-4">Check your bank / BSP statement before verifying. Payments recorded by you must be verified by another administrator.</Alert>}
          {q.loading && !q.data ? <Spinner /> : (
            <Table head={[...(tab === 'cash' ? [''] : []), 'Recorded', 'Booking', 'Location', 'Driver', 'Amount', 'Method', 'Reference / proof', 'Status', ...(tab === 'verify' ? [''] : [])]}
              empty={!rows.length && <EmptyState title={tab === 'verify' ? 'Nothing awaiting verification' : tab === 'cash' ? 'No unremitted driver cash' : 'No payments'} />}>
              {rows.map((p) => (
                <tr key={p.id}>
                  {tab === 'cash' && <Td><input type="checkbox" className="h-4 w-4 accent-brand-600" aria-label="Select" checked={selected.has(p.id)}
                    onChange={(e) => setSelected((s) => { const n = new Set(s); e.target.checked ? n.add(p.id) : n.delete(p.id); return n; })} /></Td>}
                  <Td className="text-xs">{pngDateTime(p.recorded_at)}</Td>
                  <Td><button className="font-mono text-brand-600 underline" onClick={() => setOpenBooking(p.booking_id)}>{p.bookings?.reference}</button>
                    <span className="block text-xs text-gray-500">{p.bookings?.customer_name}</span></Td>
                  <Td>{locationCode(p.location_id)}</Td>
                  <Td>{p.drivers?.full_name ?? '—'}</Td>
                  <Td className="font-semibold tabular-nums">{p.kind === 'refund' && '−'}{kina(p.amount)}</Td>
                  <Td>{PAYMENT_METHODS[p.method]}<span className="block text-xs text-gray-500">{p.collection === 'driver_cash' ? 'Held by driver' : 'Company account'}</span>
                    {p.gateway_provider && <Badge tone={p.is_sandbox ? 'amber' : 'blue'} className="mt-1">{p.is_sandbox ? 'TEST — no money' : `Online (${p.gateway_provider.toUpperCase()})`}</Badge>}</Td>
                  <Td className="text-xs">{p.reference_number ?? '—'}{p.proof_path && <button className="block text-brand-600 underline" onClick={async () => { const u = await proofUrl(p.proof_path!); if (u) window.open(u, '_blank'); }}>View proof</button>}</Td>
                  <Td><Badge tone={p.status === 'verified' ? 'green' : p.status === 'rejected' ? 'red' : 'amber'}>{p.status.replace('_', ' ')}</Badge>
                    {p.cash_remitted_at && <span className="block text-xs text-gray-500">remitted {pngDate(p.cash_remitted_at)}</span>}</Td>
                  {tab === 'verify' && <Td><div className="flex gap-1">
                    <Button size="sm" variant="success" icon={<Check className="h-4 w-4" />} onClick={() => verify(p)}>Verify</Button>
                    <Button size="sm" variant="secondary" icon={<X className="h-4 w-4" />} onClick={() => setReject(p)}>Reject</Button></div></Td>}
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}
      <RejectModal p={reject} onClose={() => setReject(null)} onDone={() => { setReject(null); q.reload(); }} />
      <BookingDrawer bookingId={openBooking} onClose={() => setOpenBooking(null)} />
    </div>
  );
}

function RejectModal({ p, onClose, onDone }: { p: PRow | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  return (
    <Modal open={Boolean(p)} onClose={onClose} title={`Reject payment ${p ? kina(p.amount) : ''}`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="danger" disabled={!reason.trim()} onClick={async () => {
        try { await api.verifyPayment(p!.id, false, reason.trim()); toast('Payment rejected'); setReason(''); onDone(); } catch (e) { toast((e as Error).message, 'error'); }
      }}>Reject</Button></>}>
      <Field label="Reason (shown to the person who recorded it)" required><Textarea value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

type ERow = { id: string; vehicle_id: string; category: keyof typeof EXPENSE_CATEGORIES; amount: number; expense_date: string; description: string | null;
  is_void: boolean; void_reason: string | null; vehicles: { registration_number: string } | null };

function Expenses() {
  const { locationId } = useLocationFilter();
  const toast = useToast();
  const [add, setAdd] = useState(false);
  const [voiding, setVoiding] = useState<ERow | null>(null);
  const q = useQuery(async () => {
    let query = supabase.from('expenses').select('*, vehicles(registration_number)').order('expense_date', { ascending: false }).limit(300);
    if (locationId) query = query.eq('location_id', locationId);
    return (await must(query)) as unknown as ERow[];
  }, [locationId]);
  const vehicles = useQuery(async () => (await must(supabase.from('vehicles').select('*').order('registration_number'))) as Vehicle[], []);
  return (
    <Card title="Vehicle operating expenses" actions={<Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setAdd(true)}>Record expense</Button>}>
      <p className="border-b border-gray-100 px-4 py-2 text-xs text-gray-500">Expenses are deducted from the owner’s allocation. FleetCare subscriptions are also reported separately as Isiway subscription revenue. Expenses cannot be deleted — void them instead.</p>
      {q.loading && !q.data ? <Spinner /> : (
        <Table head={['Date', 'Vehicle', 'Category', 'Amount', 'Description', '']} empty={!(q.data ?? []).length && <EmptyState title="No expenses recorded" />}>
          {(q.data ?? []).map((e) => (
            <tr key={e.id} className={e.is_void ? 'opacity-50' : ''}>
              <Td>{pngDate(e.expense_date)}</Td><Td className="font-mono">{e.vehicles?.registration_number}</Td>
              <Td>{EXPENSE_CATEGORIES[e.category]}</Td><Td className={`tabular-nums ${e.is_void ? 'line-through' : 'font-semibold'}`}>{kina(e.amount)}</Td>
              <Td className="max-w-xs whitespace-normal text-xs">{e.description}{e.is_void && <span className="block text-red-700">Void: {e.void_reason}</span>}</Td>
              <Td>{!e.is_void && <button className="text-xs text-red-700 underline" onClick={() => setVoiding(e)}>Void</button>}</Td>
            </tr>
          ))}
        </Table>
      )}
      <FormModal open={add} onClose={() => setAdd(false)} title="Record vehicle expense" initial={{ expense_date: pngToday() }}
        fields={[
          { name: 'vehicle_id', label: 'Vehicle', type: 'select', required: true, options: (vehicles.data ?? []).filter((v) => !locationId || v.location_id === locationId).map((v) => ({ value: v.id, label: `${v.registration_number} · ${v.make} ${v.model}` })) },
          { name: 'category', label: 'Category', type: 'select', required: true, options: Object.entries(EXPENSE_CATEGORIES).map(([value, label]) => ({ value, label })) },
          { name: 'amount', label: 'Amount (K)', type: 'number', required: true, step: '0.01', min: '0.01' },
          { name: 'expense_date', label: 'Date', type: 'date', required: true },
          { name: 'description', label: 'Description / receipt no.', type: 'textarea' },
        ]}
        onSubmit={async (v) => { const { data: u } = await supabase.auth.getUser(); await must(supabase.from('expenses').insert({ ...v, recorded_by: u.user!.id })); toast('Expense recorded'); q.reload(); }} />
      <FormModal open={Boolean(voiding)} onClose={() => setVoiding(null)} title="Void expense" submitLabel="Void"
        fields={[{ name: 'void_reason', label: 'Reason', type: 'textarea', required: true }]}
        onSubmit={async (v) => { await must(supabase.from('expenses').update({ is_void: true, void_reason: v.void_reason }).eq('id', voiding!.id)); toast('Expense voided'); q.reload(); }} />
    </Card>
  );
}
