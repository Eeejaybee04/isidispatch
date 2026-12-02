// IsiDispatch — fuel-price-sync Edge Function
//
// Reads the latest ICCC monthly fuel price notice from iccc.gov.pg and records:
//   * Port Moresby petrol & diesel pump prices (exact, from the notice table);
//   * every other location: last price + ICCC's "all other centres" average change.
// Unusual changes (> fuel_auto_approve_change_pct) are held for admin review.
//
// Called daily (1st–15th) by pg_cron with the x-cron-secret header, or by a
// super admin from Admin → Pricing & Fuel ("Check ICCC now").
// Deploy with --no-verify-jwt (the function checks the caller itself).
// Secrets: CRON_SECRET (automatic ones: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY).
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { decodeEntities, latestNotice, type IcccPost } from '../_shared/iccc.ts';
import { cors, json } from '../_shared/http.ts';

const ICCC_POSTS = 'https://iccc.gov.pg/wp-json/wp/v2/posts?search=fuel%20prices&per_page=10&_fields=date,link,title,content';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  // Caller must be the scheduler (shared secret) or an active super admin.
  const cronSecret = Deno.env.get('CRON_SECRET');
  const viaCron = Boolean(cronSecret) && req.headers.get('x-cron-secret') === cronSecret;
  if (!viaCron) {
    const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: u } = await db.auth.getUser(jwt);
    if (!u?.user) return json({ error: 'Not signed in' }, 401);
    const { data: prof } = await db.from('profiles').select('role, is_active').eq('id', u.user.id).single();
    if (!prof?.is_active || prof.role !== 'super_admin') return json({ error: 'Only a super administrator can sync fuel prices' }, 403);
  }

  const notifyAdmins = async (title: string, body: string) => {
    const { data: admins } = await db.from('profiles').select('id').eq('role', 'super_admin').eq('is_active', true);
    if (admins?.length) await db.from('notifications').insert(admins.map((a) => ({ user_id: a.id, type: 'fuel_sync', title, body })));
  };

  let posts: IcccPost[];
  try {
    const res = await fetch(ICCC_POSTS, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'IsiDispatch fuel price sync' } });
    if (!res.ok) throw new Error(`ICCC website returned ${res.status}`);
    const raw = await res.json() as { date: string; link: string; title: { rendered: string }; content: { rendered: string } }[];
    posts = raw.map((p) => ({ date: p.date, link: p.link, title: decodeEntities(p.title.rendered), content: p.content.rendered }));
  } catch (e) {
    const msg = (e as Error).message;
    if (viaCron) await notifyAdmins('ICCC fuel price check failed', msg + ' — enter this month’s prices manually if needed.');
    return json({ ok: false, error: msg }, 502);
  }

  const notice = latestNotice(posts);
  if (!notice) {
    await notifyAdmins('Could not read the ICCC fuel notice', 'The latest ICCC notice format was not recognised. Please enter fuel prices manually.');
    return json({ ok: false, error: 'No readable ICCC fuel price notice found' }, 422);
  }

  const { data: locations, error: locErr } = await db.from('locations').select('id, name, iccc_centre_name').eq('is_active', true);
  if (locErr) return json({ ok: false, error: `Could not read locations: ${locErr.message}` }, 500);
  const pom = (locations ?? []).filter((l) => (l.iccc_centre_name ?? '').toLowerCase() === 'port moresby');
  const results: Record<string, unknown>[] = [];

  for (const l of pom) {
    for (const [type, price] of [['petrol', notice.portMoresby.petrol], ['diesel', notice.portMoresby.diesel]] as const) {
      const { data, error } = await db.rpc('record_fuel_price', {
        p_location: l.id, p_type: type, p_price: price, p_effective_from: notice.effectiveFrom,
        p_source: 'iccc', p_source_url: notice.link, p_notes: `ICCC notice row: ${notice.rowLabel}` });
      results.push({ location: l.name, type, price, status: error ? `error: ${error.message}` : data?.status });
    }
  }
  for (const type of ['petrol', 'diesel'] as const) {
    const change = notice.otherCentresChange[type];
    if (change == null) continue;
    const { data, error } = await db.rpc('apply_fuel_average_change', {
      p_type: type, p_change_kina: change, p_effective_from: notice.effectiveFrom,
      p_source_url: notice.link, p_exclude: pom.map((l) => l.id) });
    results.push({ others: true, type, change, updated: error ? `error: ${error.message}` : data });
  }

  return json({ ok: true, month: notice.month, effective_from: notice.effectiveFrom, source: notice.link, results });
});
