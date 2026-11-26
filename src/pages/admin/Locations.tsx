import { useState } from 'react';
import { Clock, MapPin, Pencil, Plus } from 'lucide-react';
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, Spinner, QueryError } from '@/components/ui';
import { FormModal } from '@/components/FormModal';
import { useToast } from '@/components/ui/toast';
import { useAuth } from '@/hooks/useAuth';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { supabase } from '@/lib/supabase';
import { displayPhone, normalizePhone } from '@/lib/format';
import type { Location, Zone } from '@/lib/types';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;

export default function Locations() {
  const toast = useToast();
  const { refresh } = useAuth();
  const [edit, setEdit] = useState<Location | 'new' | null>(null);
  const [zoneEdit, setZoneEdit] = useState<{ loc: Location; zone: Zone | null } | null>(null);
  const [hours, setHours] = useState<Location | null>(null);
  const q = useQuery(async () => {
    const [l, z] = await Promise.all([
      must(supabase.from('locations').select('*').order('sort_order')),
      must(supabase.from('service_zones').select('*').order('sort_order').order('name')),
    ]);
    return { locations: l as Location[], zones: z as Zone[] };
  }, []);

  return (
    <div>
      <PageHeader title="Operating Locations" subtitle="Add new branches (Lae, Madang, Mount Hagen, Kokopo…) without code changes."
        actions={<Button icon={<Plus className="h-4 w-4" />} onClick={() => setEdit('new')}>Add location</Button>} />
      <QueryError error={q.error} onRetry={q.reload} />
      {q.loading && !q.data ? <Spinner /> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {q.data!.locations.map((l) => {
            const zones = q.data!.zones.filter((z) => z.location_id === l.id);
            const hasHours = Object.keys(l.operating_hours ?? {}).length > 0;
            return (
              <Card key={l.id} title={<span className="flex items-center gap-2"><MapPin className="h-4 w-4 text-brand-600" />{l.name} <span className="font-mono text-xs text-gray-500">{l.code}</span>
                {l.is_active ? <Badge tone="green">Active</Badge> : <Badge tone="red">Inactive</Badge>}</span>}
                actions={<>
                  <Button size="sm" variant="secondary" icon={<Clock className="h-3.5 w-3.5" />} onClick={() => setHours(l)}>Hours</Button>
                  <Button size="sm" variant="secondary" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEdit(l)}>Edit</Button>
                </>}>
                <div className="space-y-3 p-4 text-sm">
                  <p className="text-gray-600">{l.province} · {displayPhone(l.contact_phone)} {l.contact_whatsapp && `· WhatsApp ${displayPhone(l.contact_whatsapp)}`}</p>
                  <p className="text-xs text-gray-500">{hasHours ? DAYS.map((d) => l.operating_hours[d] ? `${d} ${l.operating_hours[d].open}–${l.operating_hours[d].close}` : `${d} closed`).join(' · ') : 'Open 24 hours'}</p>
                  <div>
                    <div className="mb-2 flex items-center justify-between"><p className="text-xs font-semibold uppercase tracking-wide text-gray-500">Service zones ({zones.length})</p>
                      <button className="text-xs font-semibold text-brand-600" onClick={() => setZoneEdit({ loc: l, zone: null })}>+ Add zone</button></div>
                    <div className="flex flex-wrap gap-1.5">
                      {zones.map((z) => (
                        <button key={z.id} onClick={() => setZoneEdit({ loc: l, zone: z })}
                          className={`rounded-full px-2.5 py-1 text-xs ring-1 ${z.is_active ? 'bg-brand-50 text-brand-800 ring-brand-100' : 'bg-gray-50 text-gray-400 line-through ring-gray-200'}`}>{z.name}</button>
                      ))}
                      {!zones.length && <span className="text-xs text-gray-400">No zones yet — zones enable zone-to-zone fares.</span>}
                    </div>
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}
      <FormModal open={Boolean(edit)} onClose={() => setEdit(null)} title={edit === 'new' ? 'Add operating location' : 'Edit location'}
        initial={edit === 'new' ? { is_active: false, sort_order: (q.data?.locations.length ?? 0) + 1 } : (edit as unknown as Record<string, unknown>)}
        fields={[
          { name: 'name', label: 'Name', required: true },
          { name: 'code', label: 'Code (2–5 capital letters, used in booking references)', required: true, hint: 'e.g. LAE → IF-LAE-000001. Do not change after bookings exist.' },
          { name: 'province', label: 'Province' },
          { name: 'contact_phone', label: 'Dispatch phone', type: 'tel' },
          { name: 'contact_whatsapp', label: 'Official WhatsApp (digits incl. 675)', type: 'tel' },
          { name: 'sort_order', label: 'Display order', type: 'number' },
          { name: 'is_active', label: 'Active (visible on booking site & accepting bookings)', type: 'checkbox' },
        ]}
        onSubmit={async (v) => {
          v.code = String(v.code).toUpperCase().trim();
          for (const k of ['contact_phone', 'contact_whatsapp']) if (v[k]) v[k] = normalizePhone(String(v[k])) ?? v[k];
          if (edit === 'new') await must(supabase.from('locations').insert(v));
          else await must(supabase.from('locations').update(v).eq('id', (edit as Location).id));
          toast('Location saved'); q.reload(); refresh();
        }} />
      <FormModal open={Boolean(zoneEdit)} onClose={() => setZoneEdit(null)} title={zoneEdit?.zone ? 'Edit zone' : `Add zone · ${zoneEdit?.loc.name ?? ''}`}
        initial={zoneEdit?.zone ? (zoneEdit.zone as unknown as Record<string, unknown>) : { is_active: true }}
        fields={[{ name: 'name', label: 'Zone name', required: true, hint: 'Use names locals know, e.g. "Boroko", "Town", "Airport"' },
          { name: 'description', label: 'Description / landmarks' }, { name: 'sort_order', label: 'Display order', type: 'number' },
          { name: 'is_active', label: 'Active', type: 'checkbox' }]}
        onSubmit={async (v) => {
          if (zoneEdit!.zone) await must(supabase.from('service_zones').update(v).eq('id', zoneEdit!.zone.id));
          else await must(supabase.from('service_zones').insert({ ...v, location_id: zoneEdit!.loc.id, sort_order: v.sort_order ?? 0 }));
          toast('Zone saved'); q.reload();
        }} />
      {hours && <HoursModal loc={hours} onClose={() => setHours(null)} onSaved={() => { toast('Operating hours saved'); q.reload(); }} />}
    </div>
  );
}

function HoursModal({ loc, onClose, onSaved }: { loc: Location; onClose: () => void; onSaved: () => void }) {
  const [always, setAlways] = useState(Object.keys(loc.operating_hours ?? {}).length === 0);
  const [h, setH] = useState<Record<string, { open: string; close: string } | null>>(() =>
    Object.fromEntries(DAYS.map((d) => [d, loc.operating_hours?.[d] ?? (Object.keys(loc.operating_hours ?? {}).length ? null : { open: '06:00', close: '22:00' })])));
  const [error, setError] = useState<string | null>(null);
  async function save() {
    const value = always ? {} : Object.fromEntries(Object.entries(h).filter(([, v]) => v));
    const { error } = await supabase.from('locations').update({ operating_hours: value }).eq('id', loc.id);
    if (error) setError(error.message); else { onSaved(); onClose(); }
  }
  return (
    <Modal open onClose={onClose} title={`Operating hours · ${loc.name}`} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={save}>Save</Button></>}>
      <label className="mb-4 flex items-center gap-2 text-sm font-medium"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={always} onChange={(e) => setAlways(e.target.checked)} /> Open 24 hours, 7 days</label>
      {!always && <div className="space-y-2">{DAYS.map((d) => (
        <div key={d} className="flex items-center gap-3">
          <label className="flex w-20 items-center gap-2 text-sm capitalize"><input type="checkbox" className="accent-brand-600" checked={Boolean(h[d])} onChange={(e) => setH((p) => ({ ...p, [d]: e.target.checked ? { open: '06:00', close: '22:00' } : null }))} />{d}</label>
          {h[d] ? <>
            <Field label="" className="flex-1"><Input type="time" value={h[d]!.open} onChange={(e) => setH((p) => ({ ...p, [d]: { ...p[d]!, open: e.target.value } }))} /></Field>
            <span className="text-gray-400">to</span>
            <Field label="" className="flex-1"><Input type="time" value={h[d]!.close} onChange={(e) => setH((p) => ({ ...p, [d]: { ...p[d]!, close: e.target.value } }))} /></Field>
          </> : <span className="text-sm text-gray-400">Closed</span>}
        </div>))}
        <p className="text-xs text-gray-500">Times are PNG time. A closing time earlier than opening means the shift runs past midnight.</p>
      </div>}
      {error && <Alert className="mt-3">{error}</Alert>}
    </Modal>
  );
}
