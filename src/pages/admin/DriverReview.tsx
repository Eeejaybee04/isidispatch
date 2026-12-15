import { useState } from 'react';
import { CheckCircle2, ExternalLink, XCircle } from 'lucide-react';
import { Alert, Badge, Button, Drawer, Field, Input, Spinner, Textarea, QueryError } from '@/components/ui';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { displayPhone, pngDate, pngDateTime } from '@/lib/format';
import type { DriverBoardRow, DriverDocument, DriverVerification } from '@/lib/types';

export const VERIFICATION: Record<DriverVerification, { label: string; tone: 'gray' | 'amber' | 'green' | 'red' | 'blue' }> = {
  registration_incomplete: { label: 'Registration incomplete', tone: 'gray' },
  pending_verification: { label: 'Pending verification', tone: 'amber' },
  approved: { label: 'Approved', tone: 'green' },
  rejected: { label: 'Rejected', tone: 'red' },
  suspended: { label: 'Suspended', tone: 'red' },
  expired_documents: { label: 'Expired documents', tone: 'amber' },
};

const DOC_LABEL: Record<DriverDocument['doc_type'], string> = {
  profile_photo: 'Profile photo', national_id: 'National ID / NID', drivers_licence: 'Driver’s licence',
  police_clearance: 'Police clearance', permit: 'PMV / hire permit', other: 'Other',
};

type Doc = DriverDocument & { url: string | null };

/** Application review: documents (private, short-lived links) and the approve / reject / suspend decision. */
export function DriverReview({ driver, onClose, onChanged }: { driver: DriverBoardRow | null; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [expiry, setExpiry] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const docs = useQuery(async () => {
    if (!driver) return [] as Doc[];
    const rows = (await must(supabase.from('driver_documents').select('*').eq('driver_id', driver.id).order('created_at'))) as DriverDocument[];
    return Promise.all(rows.map(async (r) => {
      const { data } = await supabase.storage.from('driver-documents').createSignedUrl(r.storage_path, 600);
      return { ...r, url: data?.signedUrl ?? null };
    }));
  }, [driver?.id]);

  async function run(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try { await fn(); toast(ok); docs.reload(); onChanged(); } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(null); }
  }
  const review = (d: Doc, approve: boolean) => run(d.id + approve, () => must(supabase.rpc('review_driver_document', {
    p_document: d.id, p_approve: approve, p_note: note.trim() || null, p_expires_on: expiry[d.id] || null,
  })), approve ? 'Document approved' : 'Document rejected');
  const decide = (status: DriverVerification) => run(status, () => must(supabase.rpc('set_driver_verification', {
    p_driver: driver!.id, p_status: status, p_note: note.trim() || null,
  })), `Driver ${VERIFICATION[status].label.toLowerCase()}`);

  const status = driver?.verification_status ?? 'pending_verification';
  const photo = docs.data?.find((d) => d.doc_type === 'profile_photo' && d.url);

  return (
    <Drawer open={Boolean(driver)} onClose={onClose} title={driver ? `Driver review · ${driver.full_name}` : ''}>
      {driver && (
        <div className="space-y-5" data-testid="driver-review">
          <div className="flex items-start gap-4">
            {photo && <img src={photo.url!} alt="" className="h-20 w-20 rounded-full object-cover ring-2 ring-white shadow" />}
            <div className="min-w-0 text-sm">
              <Badge tone={VERIFICATION[status].tone}>{VERIFICATION[status].label}</Badge>
              {driver.verification_note && <p className="mt-1 text-gray-600">“{driver.verification_note}”</p>}
              <p className="mt-2">{displayPhone(driver.phone)}{driver.email ? ` · ${driver.email}` : ''}</p>
              {driver.address && <p className="text-gray-600">{driver.address}</p>}
              {driver.emergency_contact_name && <p className="text-gray-600">Emergency: {driver.emergency_contact_name} {displayPhone(driver.emergency_contact_phone ?? null)}</p>}
              <p className="text-gray-600">Licence {driver.licence_number ?? '—'}{driver.licence_expiry ? ` · expires ${pngDate(driver.licence_expiry)}` : ' · expiry not recorded'}</p>
              {driver.applied_at && <p className="text-xs text-gray-500">Applied online {pngDateTime(driver.applied_at)}</p>}
            </div>
          </div>

          <section>
            <h3 className="mb-2 text-sm font-semibold">Documents</h3>
            <QueryError error={docs.error} onRetry={docs.reload} />
            {docs.loading && !docs.data ? <Spinner /> : !(docs.data ?? []).length ? (
              <p className="text-sm text-gray-500">No documents uploaded. Drivers registered by staff can be approved once a valid licence expiry is recorded.</p>
            ) : (
              <ul className="space-y-3">
                {(docs.data ?? []).map((d) => (
                  <li key={d.id} className="rounded-lg border border-gray-200 bg-white p-3 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{DOC_LABEL[d.doc_type]}</span>
                      <Badge tone={d.status === 'approved' ? 'green' : d.status === 'rejected' ? 'red' : 'amber'}>{d.status}</Badge>
                    </div>
                    {d.url && (/\.(jpe?g|png|webp)$/i.test(d.storage_path)
                      ? <a href={d.url} target="_blank" rel="noreferrer"><img src={d.url} alt={DOC_LABEL[d.doc_type]} className="mt-2 max-h-48 rounded object-contain" /></a>
                      : <a href={d.url} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-brand-700 underline">Open PDF <ExternalLink className="h-3 w-3" /></a>)}
                    {d.note && <p className="mt-1 text-xs text-gray-600">Note: {d.note}</p>}
                    {d.expires_on && <p className="text-xs text-gray-600">Expires {pngDate(d.expires_on)}</p>}
                    {d.status === 'pending' && (
                      <div className="mt-2 flex flex-wrap items-end gap-2">
                        {d.doc_type !== 'profile_photo' && (
                          <Field label="Expiry date (if shown)" className="w-44">
                            <Input type="date" value={expiry[d.id] ?? ''} onChange={(e) => setExpiry({ ...expiry, [d.id]: e.target.value })} />
                          </Field>
                        )}
                        <Button size="sm" icon={<CheckCircle2 className="h-4 w-4" />} loading={busy === d.id + true} onClick={() => review(d, true)}>Approve</Button>
                        <Button size="sm" variant="secondary" icon={<XCircle className="h-4 w-4" />} loading={busy === d.id + false} onClick={() => review(d, false)}>Reject</Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="space-y-3 border-t border-gray-200 pt-4">
            <h3 className="text-sm font-semibold">Decision</h3>
            <Field label="Reason / note" hint="Required to reject a document, reject a driver or suspend. The driver sees this note.">
              <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
            {status !== 'approved' && <Alert tone="blue">Approval needs a valid licence expiry and, for online applicants, an approved licence document. The driver also needs a vehicle and live GPS before customers can see them.</Alert>}
            <div className="flex flex-wrap gap-2">
              {status !== 'approved' && <Button loading={busy === 'approved'} onClick={() => decide('approved')} data-testid="approve-driver">Approve driver</Button>}
              {['pending_verification', 'registration_incomplete'].includes(status) && <Button variant="secondary" loading={busy === 'rejected'} onClick={() => decide('rejected')}>Reject application</Button>}
              {status === 'approved' && <Button variant="danger" loading={busy === 'suspended'} onClick={() => decide('suspended')}>Suspend</Button>}
            </div>
          </section>
        </div>
      )}
    </Drawer>
  );
}
