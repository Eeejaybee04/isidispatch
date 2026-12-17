import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { Alert, Button, Modal, Spinner, Textarea } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { cancelTrackedBooking, refreshTrackedBooking } from '@/lib/publicApi';
import { CLOSED_STATUSES } from '@/lib/constants';
import { LiveRequest } from './LiveRequest';
import { pngTime } from '@/lib/format';
import { TrackedSummary } from './TrackedSummary';
import { needsOnlinePayment, PayNow } from './PayNow';

// Low data use: poll slowly, faster only while waiting for a driver or during a live trip.
const pollMs = (status?: string, paying?: boolean) => (status === 'assigned' || paying ? 4000 : ['accepted', 'driver_en_route', 'driver_arrived', 'passenger_picked_up'].includes(status ?? '') ? 15000 : 30000);

export default function Track() {
  const { token = '' } = useParams();
  const { data, loading, error, reload } = useQuery(() => refreshTrackedBooking(token), [token]);
  const [checkedAt, setCheckedAt] = useState(new Date().toISOString());
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  useEffect(() => {
    const done = data && CLOSED_STATUSES.includes(data.status);
    if (done) return;
    const tick = () => { if (document.visibilityState === 'visible' && navigator.onLine) { reload(); setCheckedAt(new Date().toISOString()); } };
    const id = setInterval(tick, pollMs(data?.status, data ? needsOnlinePayment(data) : false));
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick); };
  }, [data, reload]);

  async function cancel() {
    setBusy(true); setCancelError(null);
    try { await cancelTrackedBooking(token, reason); setCancelOpen(false); await reload(); }
    catch (e) { setCancelError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-6">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-bold">Booking status</h1>
        <button onClick={() => { reload(); setCheckedAt(new Date().toISOString()); }} className="inline-flex items-center gap-1 text-sm font-medium text-brand-600">
          <RefreshCw className="h-4 w-4" /> Refresh <span className="text-xs text-gray-400">({pngTime(checkedAt)})</span>
        </button>
      </div>
      {loading && !data && <Spinner />}
      {error && <Alert>{error}</Alert>}
      {!loading && !data && !error && <Alert tone="amber">Booking not found. Check the link you received, or contact IsiFleets.</Alert>}
      {data && needsOnlinePayment(data) && <div className="mb-4"><PayNow b={data} token={token} onChange={reload} /></div>}
      {data?.driver_selected && <div className="mb-4"><LiveRequest b={data} onExpire={reload} /></div>}
      {data && <TrackedSummary b={data} token={token} />}
      {data?.can_cancel && (
        <div className="mt-6 text-center">
          <button onClick={() => setCancelOpen(true)} className="text-sm font-medium text-red-700 underline">Cancel this booking</button>
        </div>
      )}
      <Modal open={cancelOpen} onClose={() => setCancelOpen(false)} title="Cancel booking?"
        footer={<><Button variant="secondary" onClick={() => setCancelOpen(false)}>Keep booking</Button><Button variant="danger" loading={busy} onClick={cancel}>Cancel booking</Button></>}>
        <p className="mb-3 text-sm text-gray-600">{data?.status === 'assigned' || data?.status === 'accepted' ? 'This releases the driver. ' : ''}Let us know why (optional).</p>
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
        {cancelError && <Alert className="mt-3">{cancelError}</Alert>}
      </Modal>
    </div>
  );
}
