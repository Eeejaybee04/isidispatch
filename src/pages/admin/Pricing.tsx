import { useEffect, useState } from 'react';
import { Calculator, Check, Crosshair, ExternalLink, Fuel, RefreshCw, Save, X } from 'lucide-react';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, QueryError, Select, Spinner, Table, Td, Textarea } from '@/components/ui';
import { FareQuoteCard } from '@/components/FareQuoteCard';
import { useLocationFilter } from '@/components/layout/AdminLayout';
import { useToast } from '@/components/ui/toast';
import { useQuery } from '@/hooks/useQuery';
import { must } from '@/lib/adminApi';
import { errorMessage, rpc, supabase } from '@/lib/supabase';
import { VEHICLE_CATEGORIES } from '@/lib/constants';
import { kina, pngDate, pngDateTime, pngToday } from '@/lib/format';
import type { FareBreakdown, Location, VehicleCategory } from '@/lib/types';

type FuelRow = { id: string; location_id: string; fuel_type: 'petrol' | 'diesel'; price_per_litre: number; effective_from: string;
  source: string; source_url: string | null; status: 'active' | 'pending_review' | 'rejected'; notes: string | null; created_at: string };
type Rule = Record<string, unknown> & { id: string; effective_from: string; consumption: Record<string, number>; fuel_types: Record<string, string> };

const CATS = Object.keys(VEHICLE_CATEGORIES) as VehicleCategory[];
const NUM_FIELDS: { key: string; label: string; hint?: string; step?: string }[] = [
  { key: 'flag_fall', label: 'Flag-fall (K)', hint: 'Charged on every trip' },
  { key: 'running_cost_per_km', label: 'Running cost per km (K)', hint: 'Driver, tyres, maintenance, wear — excludes fuel', step: '0.05' },
  { key: 'per_minute', label: 'Per minute (K)', hint: 'Usually 0', step: '0.05' },
  { key: 'minimum_fare', label: 'Minimum fare (K)' },
  { key: 'commute_trips_per_day', label: 'Trips per driver per day', hint: 'The daily depot ⇄ city commute is shared across this many trips', step: '1' },
  { key: 'free_pickup_km', label: 'Free pickup distance (km)', hint: 'Only used when depot → pickup is charged per trip' },
  { key: 'deadhead_charge_pct', label: 'Depot travel charged (%)', hint: '100 = full cost per km' },
  { key: 'city_radius_km', label: 'City radius (km)', hint: 'Beyond this from the city centre = out of town' },
  { key: 'contingency_pct', label: 'Unforeseen costs (%)' },
  { key: 'margin_pct', label: 'IsiFleets margin (%)' },
  { key: 'round_to', label: 'Round fares up to nearest (K)', step: '0.5' },
  { key: 'road_factor', label: 'Road factor (no-map estimates)', hint: 'Straight line × this', step: '0.05' },
  { key: 'max_service_km', label: 'Max service distance (km)' },
];

export default function Pricing() {
  const { locationId, locations } = useLocationFilter();
  const [locId, setLocId] = useState<string>(locationId ?? locations[0]?.id ?? '');
  useEffect(() => { if (locationId) setLocId(locationId); else if (!locId && locations[0]) setLocId(locations[0].id); }, [locationId, locations, locId]);
  const loc = locations.find((l) => l.id === locId);

  return (
    <div className="space-y-6">
      <PageHeader title="Pricing & Fuel" subtitle="Distance-based fares using the monthly ICCC fuel price"
        actions={<Select className="w-48" value={locId} onChange={(e) => setLocId(e.target.value)} aria-label="Location">
          {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</Select>} />
      <Alert tone="amber">
        PNG taxi fares are regulated by the ICCC. Fuel price rises do not by themselves allow higher fares. Keep the <strong>ICCC maximum fare cap</strong> switched on unless IsiFleets has confirmed with the ICCC that a different fare schedule applies to its service.
      </Alert>
      {loc && <>
        <FuelPrices loc={loc} />
        <div className="grid gap-6 xl:grid-cols-2">
          <RuleForm loc={loc} />
          <div className="space-y-6"><DepotForm loc={loc} /><Simulator loc={loc} /></div>
        </div>
      </>}
    </div>
  );
}

// ---------------------------------------------------------------------------
function FuelPrices({ loc }: { loc: Location }) {
  const toast = useToast();
  const q = useQuery(async () => (await must(supabase.from('fuel_prices').select('*').eq('location_id', loc.id)
    .order('effective_from', { ascending: false }).order('created_at', { ascending: false }).limit(30))) as FuelRow[], [loc.id]);
  const [syncing, setSyncing] = useState(false);
  const [form, setForm] = useState({ fuel_type: 'petrol', price: '', effective_from: pngToday(), notes: '' });
  const rows = q.data ?? [];
  const today = pngToday();
  const current = (t: string) => rows.find((r) => r.fuel_type === t && r.status === 'active' && r.effective_from <= today);
  const pending = rows.filter((r) => r.status === 'pending_review');

  async function sync() {
    setSyncing(true);
    try {
      const { data, error } = await supabase.functions.invoke('fuel-price-sync', { body: {} });
      if (error) {
        let msg = errorMessage(error);
        try { const ctx = (error as { context?: Response }).context; if (ctx) msg = (await ctx.json()).error ?? msg; } catch { /* ignore */ }
        throw new Error(msg);
      }
      toast(`ICCC ${data.month}: prices checked (effective ${pngDate(data.effective_from)})`);
      q.reload();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setSyncing(false); }
  }
  async function record() {
    try {
      await rpc('record_fuel_price', { p_location: loc.id, p_type: form.fuel_type, p_price: Number(form.price), p_effective_from: form.effective_from,
        p_source: 'manual', p_source_url: null, p_notes: form.notes || null });
      toast('Fuel price saved'); setForm((f) => ({ ...f, price: '', notes: '' })); q.reload();
    } catch (e) { toast((e as Error).message, 'error'); }
  }
  async function review(id: string, approve: boolean) {
    try { await rpc('review_fuel_price', { p_id: id, p_approve: approve }); toast(approve ? 'Price approved' : 'Price rejected'); q.reload(); }
    catch (e) { toast((e as Error).message, 'error'); }
  }

  return (
    <Card title={<span className="flex items-center gap-2"><Fuel className="h-4 w-4 text-brand-600" /> Fuel prices · {loc.name}</span>}
      actions={<Button size="sm" variant="secondary" loading={syncing} icon={<RefreshCw className="h-4 w-4" />} onClick={sync}>Check ICCC now</Button>}>
      <QueryError error={q.error} onRetry={q.reload} className="m-4" />
      {q.loading && !q.data ? <Spinner /> : (
        <div className="space-y-4 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {(['petrol', 'diesel'] as const).map((t) => {
              const c = current(t);
              return (
                <div key={t} className="rounded-xl bg-gray-50 p-4 ring-1 ring-gray-200">
                  <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">{t} — this month</p>
                  <p className="mt-1 text-2xl font-bold tabular-nums">{c ? `K${Number(c.price_per_litre).toFixed(2)}/L` : <span className="text-red-700">Not set</span>}</p>
                  {c && <p className="mt-1 text-xs text-gray-600">From {pngDate(c.effective_from)} · {sourceLabel(c.source)}
                    {c.source_url && <a className="ml-1 inline-flex items-center gap-0.5 text-brand-600 underline" href={c.source_url} target="_blank" rel="noreferrer">ICCC notice <ExternalLink className="h-3 w-3" /></a>}</p>}
                  {c?.source === 'iccc_average_change' && <p className="mt-1 text-xs text-amber-700">Estimated from ICCC’s all-centres average. Check the ICCC PDF table and enter the exact {loc.name} price below if it differs.</p>}
                </div>
              );
            })}
          </div>
          {pending.length > 0 && (
            <Alert tone="amber">
              <p className="mb-2 font-semibold">Held for review — the automatic price changed unusually much:</p>
              {pending.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center gap-2 py-1">
                  <span className="capitalize">{p.fuel_type} K{Number(p.price_per_litre).toFixed(2)}/L from {pngDate(p.effective_from)}</span>
                  <Button size="sm" variant="success" icon={<Check className="h-3.5 w-3.5" />} onClick={() => review(p.id, true)}>Approve</Button>
                  <Button size="sm" variant="secondary" icon={<X className="h-3.5 w-3.5" />} onClick={() => review(p.id, false)}>Reject</Button>
                </div>
              ))}
            </Alert>
          )}
          <div className="rounded-xl p-3 ring-1 ring-gray-200">
            <p className="mb-2 text-sm font-semibold">Enter a price manually</p>
            <div className="grid gap-2 sm:grid-cols-5">
              <Select value={form.fuel_type} onChange={(e) => setForm({ ...form, fuel_type: e.target.value })} aria-label="Fuel type"><option value="petrol">Petrol</option><option value="diesel">Diesel</option></Select>
              <Input type="number" step="0.01" min="1" placeholder="K per litre, e.g. 6.51" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} aria-label="Price per litre" />
              <Input type="date" value={form.effective_from} onChange={(e) => setForm({ ...form, effective_from: e.target.value })} aria-label="Effective from" />
              <Input placeholder="Note (e.g. ICCC PDF)" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} aria-label="Note" />
              <Button disabled={!form.price} onClick={record}>Save price</Button>
            </div>
          </div>
          <Table head={['Effective', 'Fuel', 'Price', 'Source', 'Status', 'Recorded']}>
            {rows.slice(0, 12).map((r) => (
              <tr key={r.id} className={r.status === 'rejected' ? 'opacity-50' : ''}>
                <Td>{pngDate(r.effective_from)}</Td><Td className="capitalize">{r.fuel_type}</Td>
                <Td className="font-semibold tabular-nums">K{Number(r.price_per_litre).toFixed(4)}</Td>
                <Td className="text-xs">{sourceLabel(r.source)}</Td>
                <Td><Badge tone={r.status === 'active' ? 'green' : r.status === 'pending_review' ? 'amber' : 'gray'}>{r.status.replace('_', ' ')}</Badge></Td>
                <Td className="text-xs">{pngDateTime(r.created_at)}</Td>
              </tr>
            ))}
          </Table>
        </div>
      )}
    </Card>
  );
}
const sourceLabel = (s: string) => ({ iccc: 'ICCC notice', iccc_average_change: 'ICCC average change', manual: 'Entered manually' }[s] ?? s);

// ---------------------------------------------------------------------------
function RuleForm({ loc }: { loc: Location }) {
  const toast = useToast();
  const q = useQuery(async () => (await must(supabase.from('pricing_rules').select('*').eq('location_id', loc.id)
    .lte('effective_from', new Date().toISOString()).order('effective_from', { ascending: false }).limit(1).maybeSingle())) as Rule | null, [loc.id]);
  const [v, setV] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q.data) setV({ ...q.data, notes: '' }); }, [q.data]);
  const set = (k: string, x: unknown) => setV((p) => ({ ...p, [k]: x }));
  const setJ = (k: 'consumption' | 'fuel_types', cat: string, x: unknown) => setV((p) => ({ ...p, [k]: { ...(p[k] as object), [cat]: x } }));

  async function save() {
    setBusy(true);
    try {
      const row: Record<string, unknown> = { location_id: loc.id };
      for (const f of NUM_FIELDS) row[f.key] = Number(v[f.key]);
      for (const k of ['cap_flag_fall', 'cap_per_km', 'commute_round_trip_km']) row[k] = v[k] === '' || v[k] == null ? null : Number(v[k]);
      for (const k of ['is_enabled', 'charge_return_out_of_town', 'apply_regulated_cap', 'charge_pickup_from_depot']) row[k] = Boolean(v[k]);
      row.consumption = Object.fromEntries(CATS.map((c) => [c, Number((v.consumption as Record<string, number>)?.[c] ?? 10)]));
      row.fuel_types = Object.fromEntries(CATS.map((c) => [c, (v.fuel_types as Record<string, string>)?.[c] ?? 'petrol']));
      row.notes = v.notes || null;
      const { data: u } = await supabase.auth.getUser();
      row.created_by = u.user?.id;
      await must(supabase.from('pricing_rules').insert(row));
      toast('New pricing published — applies to new quotes from now'); q.reload();
    } catch (e) { toast((e as Error).message, 'error'); } finally { setBusy(false); }
  }

  if (q.loading && !q.data) return <Card title="Fare settings"><Spinner /></Card>;
  return (
    <Card title={`Fare settings · ${loc.name}`} actions={q.data && <span className="text-xs text-gray-500">Current since {pngDateTime(q.data.effective_from)}</span>}>
      <QueryError error={q.error} onRetry={q.reload} className="m-4" />
      {!q.data && <Alert tone="amber" className="m-4">No pricing configured yet for this location.</Alert>}
      <div className="space-y-4 p-4">
        <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={Boolean(v.is_enabled)} onChange={(e) => set('is_enabled', e.target.checked)} /> Instant distance pricing on (customers see a price on the map)</label>
        <div className="grid gap-3 sm:grid-cols-2">
          {NUM_FIELDS.map((f) => (
            <Field key={f.key} label={f.label} hint={f.hint}>
              <Input type="number" step={f.step ?? '1'} min="0" value={String(v[f.key] ?? '')} onChange={(e) => set(f.key, e.target.value)} />
            </Field>
          ))}
        </div>
        <div className="rounded-xl bg-brand-50 p-3 ring-1 ring-brand-100">
          <p className="text-sm font-semibold text-brand-900">Driver commute share (depot ⇄ city)</p>
          <p className="mb-2 text-xs text-brand-800">Instead of charging each customer for the full drive from the depot, a small share of the driver’s daily round trip is added to every fare: round-trip km × cost per km ÷ trips per day.</p>
          <Field label="Commute round trip (km)" hint="Leave empty to work it out from the depot and city-centre pins (× road factor)">
            <Input type="number" step="0.5" min="0" value={String(v.commute_round_trip_km ?? '')} onChange={(e) => set('commute_round_trip_km', e.target.value)} />
          </Field>
          <label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={Boolean(v.charge_pickup_from_depot)} onChange={(e) => set('charge_pickup_from_depot', e.target.checked)} /> Also charge depot → pickup on every trip (not recommended)</label>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={Boolean(v.charge_return_out_of_town)} onChange={(e) => set('charge_return_out_of_town', e.target.checked)} /> Charge the driver’s return to the depot when the destination is out of town</label>
        <div>
          <p className="mb-2 text-sm font-semibold">Fuel use per vehicle type</p>
          <div className="divide-y divide-gray-100 rounded-xl ring-1 ring-gray-200">
            {CATS.map((c) => (
              <div key={c} className="flex items-center gap-2 px-3 py-2 text-sm">
                <span className="w-24 shrink-0">{VEHICLE_CATEGORIES[c]}</span>
                <Input className="w-20" type="number" step="0.5" min="1" value={String((v.consumption as Record<string, number>)?.[c] ?? '')} onChange={(e) => setJ('consumption', c, e.target.value)} aria-label={`${c} litres per 100 km`} />
                <span className="text-xs text-gray-500">L/100km</span>
                <Select className="ml-auto w-28" value={(v.fuel_types as Record<string, string>)?.[c] ?? 'petrol'} onChange={(e) => setJ('fuel_types', c, e.target.value)} aria-label={`${c} fuel`}><option value="petrol">Petrol</option><option value="diesel">Diesel</option></Select>
              </div>
            ))}
          </div>
        </div>
        <div className="rounded-xl bg-amber-50 p-3 ring-1 ring-amber-200">
          <label className="flex items-center gap-2 text-sm font-semibold text-amber-900"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={Boolean(v.apply_regulated_cap)} onChange={(e) => set('apply_regulated_cap', e.target.checked)} /> Never charge more than the ICCC maximum taxi fare</label>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <Field label="ICCC flag-fall (K)"><Input type="number" step="0.10" value={String(v.cap_flag_fall ?? '')} onChange={(e) => set('cap_flag_fall', e.target.value)} /></Field>
            <Field label="ICCC per km (K)"><Input type="number" step="0.10" value={String(v.cap_per_km ?? '')} onChange={(e) => set('cap_per_km', e.target.value)} /></Field>
          </div>
          <p className="mt-2 text-xs text-amber-900">Oct–Dec 2026 ICCC interim taxi fare: K5.00 flag-fall + K6.70/km. ICCC publishes new fares in the National Gazette — update these when they change (January 2027).</p>
        </div>
        <Field label="Reason for change (kept in history)"><Textarea rows={2} value={String(v.notes ?? '')} onChange={(e) => set('notes', e.target.value)} /></Field>
        <Button icon={<Save className="h-4 w-4" />} loading={busy} onClick={save}>Publish new pricing</Button>
        <p className="text-xs text-gray-500">Each change is saved as a new version. Existing bookings keep the price they were quoted.</p>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
function DepotForm({ loc }: { loc: Location }) {
  const toast = useToast();
  const { refresh } = useLocationsRefresh();
  const [v, setV] = useState({ depot_name: loc.depot_name ?? '', depot_lat: loc.depot_lat ?? '', depot_lng: loc.depot_lng ?? '',
    center_lat: loc.center_lat ?? '', center_lng: loc.center_lng ?? '' });
  useEffect(() => setV({ depot_name: loc.depot_name ?? '', depot_lat: loc.depot_lat ?? '', depot_lng: loc.depot_lng ?? '',
    center_lat: loc.center_lat ?? '', center_lng: loc.center_lng ?? '' }), [loc]);
  const [locating, setLocating] = useState(false);
  const here = () => {
    setLocating(true);
    navigator.geolocation?.getCurrentPosition(
      (p) => { setLocating(false); setV((x) => ({ ...x, depot_lat: p.coords.latitude.toFixed(6), depot_lng: p.coords.longitude.toFixed(6) })); },
      () => { setLocating(false); toast('Could not get your location', 'error'); }, { enableHighAccuracy: true, timeout: 15000 });
  };
  async function save() {
    try {
      const num = (x: unknown) => (x === '' || x == null ? null : Number(x));
      await must(supabase.from('locations').update({ depot_name: v.depot_name || null, depot_lat: num(v.depot_lat), depot_lng: num(v.depot_lng),
        center_lat: num(v.center_lat), center_lng: num(v.center_lng) }).eq('id', loc.id));
      toast('Depot saved'); refresh();
    } catch (e) { toast((e as Error).message, 'error'); }
  }
  return (
    <Card title="Depot & city centre">
      <div className="space-y-3 p-4">
        <p className="text-sm text-gray-600">Drivers start from the depot. The distance from the depot to the pickup (after the free km) and, for out-of-town trips, back to the depot is added to the fare.</p>
        <Field label="Depot name"><Input placeholder="e.g. Edai Town" value={v.depot_name} onChange={(e) => setV({ ...v, depot_name: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Depot latitude"><Input type="number" step="0.000001" value={String(v.depot_lat)} onChange={(e) => setV({ ...v, depot_lat: e.target.value })} /></Field>
          <Field label="Depot longitude"><Input type="number" step="0.000001" value={String(v.depot_lng)} onChange={(e) => setV({ ...v, depot_lng: e.target.value })} /></Field>
        </div>
        <Button size="sm" variant="secondary" loading={locating} icon={<Crosshair className="h-4 w-4" />} onClick={here}>I’m at the depot — use my location</Button>
        <p className="text-xs text-gray-500">Tip: in Google Maps, long-press the depot to copy its coordinates.</p>
        <div className="grid grid-cols-2 gap-3">
          <Field label="City centre latitude"><Input type="number" step="0.000001" value={String(v.center_lat)} onChange={(e) => setV({ ...v, center_lat: e.target.value })} /></Field>
          <Field label="City centre longitude"><Input type="number" step="0.000001" value={String(v.center_lng)} onChange={(e) => setV({ ...v, center_lng: e.target.value })} /></Field>
        </div>
        <Button icon={<Save className="h-4 w-4" />} onClick={save}>Save</Button>
        {!loc.depot_lat && <Alert tone="amber">No depot set yet — fares currently include no driver travel from the depot.</Alert>}
      </div>
    </Card>
  );
}
function useLocationsRefresh() {
  // Re-load the signed-in user's locations so the new depot is used everywhere.
  return { refresh: () => window.dispatchEvent(new Event('isd:locations-changed')) };
}

// ---------------------------------------------------------------------------
function Simulator({ loc }: { loc: Location }) {
  const [v, setV] = useState({ category: 'sedan', trip: '10', pickup: '0', ret: '0', out: false });
  const [res, setRes] = useState<FareBreakdown | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function run() {
    setErr(null);
    try { setRes(await rpc<FareBreakdown>('simulate_fare', { p_location: loc.id, p_category: v.category, p_trip_km: Number(v.trip),
      p_pickup_deadhead_km: Number(v.pickup), p_return_km: Number(v.ret), p_out_of_town: v.out })); }
    catch (e) { setRes(null); setErr((e as Error).message); }
  }
  return (
    <Card title={<span className="flex items-center gap-2"><Calculator className="h-4 w-4 text-brand-600" /> Try a fare</span>}>
      <div className="space-y-3 p-4">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Vehicle"><Select value={v.category} onChange={(e) => setV({ ...v, category: e.target.value })}>{CATS.map((c) => <option key={c} value={c}>{VEHICLE_CATEGORIES[c]}</option>)}</Select></Field>
          <Field label="Trip distance (km)"><Input type="number" min="0" value={v.trip} onChange={(e) => setV({ ...v, trip: e.target.value })} /></Field>
          <Field label="Depot → pickup (km)"><Input type="number" min="0" value={v.pickup} onChange={(e) => setV({ ...v, pickup: e.target.value })} /></Field>
          <Field label="Destination → depot (km)"><Input type="number" min="0" value={v.ret} onChange={(e) => setV({ ...v, ret: e.target.value })} /></Field>
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-brand-600" checked={v.out} onChange={(e) => setV({ ...v, out: e.target.checked })} /> Destination is out of town</label>
        <Button variant="secondary" onClick={run}>Calculate</Button>
        {err && <Alert>{err}</Alert>}
        {res && <FareQuoteCard quote={res} compact />}
        {res && <p className="text-xs text-gray-500">Before rounding/cap: {kina(res.calculated)} · ICCC cap: {res.regulated_cap != null ? kina(res.regulated_cap) : 'off'}</p>}
      </div>
    </Card>
  );
}
