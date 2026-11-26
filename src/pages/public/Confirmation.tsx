import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { Alert, Spinner } from '@/components/ui';
import { useQuery } from '@/hooks/useQuery';
import { getTrackedBooking } from '@/lib/publicApi';
import { TrackedSummary } from './TrackedSummary';

export default function Confirmation() {
  const [params] = useSearchParams();
  const token = params.get('t') ?? '';
  const { data, loading, error, reload } = useQuery(() => getTrackedBooking(token), [token]);
  if (!token) return <Navigate to="/book" replace />;
  return (
    <div className="mx-auto max-w-xl px-4 py-6">
      <div className="mb-5 flex items-start gap-3 rounded-xl bg-emerald-50 p-4 ring-1 ring-emerald-200">
        <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-brand-600" />
        <div>
          <h1 className="text-lg font-bold text-brand-900">Booking received</h1>
          <p className="text-sm text-brand-900/80">Our dispatch team will confirm your fare and assign a driver. Keep your booking reference.</p>
        </div>
      </div>
      {loading && <Spinner />}
      {error && <Alert>{error} <button className="font-semibold underline" onClick={reload}>Retry</button></Alert>}
      {data && <TrackedSummary b={data} token={token} />}
      <div className="mt-6 flex flex-wrap justify-center gap-4 text-sm font-semibold">
        <Link to={`/track/${token}`} className="text-brand-600 hover:underline">Open live status page</Link>
        <Link to="/book" className="text-gray-600 hover:underline">Make another booking</Link>
      </div>
    </div>
  );
}
