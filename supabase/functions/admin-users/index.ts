// IsiDispatch — admin-users Edge Function (Deno, Supabase Edge Runtime)
//
// Creates staff / driver logins and resets passwords. Runs server-side with the
// SERVICE ROLE key (never exposed to browsers) and only for active super admins.
//
// Deploy:  supabase functions deploy admin-users
// Secrets: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY are provided automatically.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

const DRIVER_EMAIL_DOMAIN = 'drivers.isifleets.app'; // keep in sync with src/pages/Login.tsx
const ROLES = ['super_admin', 'dispatcher', 'driver', 'vehicle_owner'];
const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

function normalizePhone(input: string): string | null {
  let d = (input || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 7 || d.length === 8) d = '675' + d;
  return d.length >= 7 && d.length <= 15 ? d : null;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const url = Deno.env.get('SUPABASE_URL')!;
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  // 1. Authenticate the caller and require an active super admin.
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: caller, error: authErr } = await admin.auth.getUser(jwt);
  if (authErr || !caller?.user) return json({ error: 'Not signed in' }, 401);
  const { data: prof } = await admin.from('profiles').select('role, is_active').eq('id', caller.user.id).single();
  if (!prof?.is_active || prof.role !== 'super_admin') return json({ error: 'Only a super administrator can manage accounts' }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const password = String(body.password ?? '');
  if (password && password.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);

  const audit = (action: string, record: string, data: unknown) =>
    admin.from('audit_logs').insert({ actor_id: caller.user.id, action, table_name: 'auth.users', record_id: record, new_data: data });

  try {
    if (body.action === 'create_user') {
      const role = String(body.role ?? '');
      if (!ROLES.includes(role)) return json({ error: 'Invalid role' }, 400);
      if (!password) return json({ error: 'Password is required' }, 400);
      const fullName = String(body.full_name ?? '').trim();
      let email = String(body.email ?? '').trim().toLowerCase();
      const phone = body.phone ? normalizePhone(String(body.phone)) : null;
      if (!email && phone) email = `${phone}@${DRIVER_EMAIL_DOMAIN}`; // drivers log in with phone number
      if (!email) return json({ error: 'Email or phone is required' }, 400);

      const { data: created, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true,
        app_metadata: { role },                       // read by handle_new_user(); users cannot change app_metadata
        user_metadata: { full_name: fullName, phone },
      });
      if (error) return json({ error: error.message.includes('already') ? 'An account with this email/phone already exists' : error.message }, 400);
      const userId = created.user.id;

      // Set the role explicitly: Supabase can attach app_metadata after the auth
      // row is inserted, so the database trigger may not see the role in time.
      const { error: pe } = await admin.from('profiles').upsert(
        { id: userId, full_name: fullName, phone, role, is_active: true }, { onConflict: 'id' });
      if (pe) throw pe;

      if (role === 'dispatcher' && Array.isArray(body.location_ids) && body.location_ids.length) {
        const { error: e } = await admin.from('user_locations').insert(
          (body.location_ids as string[]).map((location_id) => ({ user_id: userId, location_id })));
        if (e) throw e;
      }
      if (role === 'driver' && body.driver_id) {
        const { error: e } = await admin.from('drivers').update({ profile_id: userId }).eq('id', String(body.driver_id)).is('profile_id', null);
        if (e) throw e;
      }
      await audit('CREATE_USER', userId, { email, role, driver_id: body.driver_id ?? null });
      return json({ user_id: userId });
    }

    if (body.action === 'set_password') {
      const userId = String(body.user_id ?? '');
      if (!userId || !password) return json({ error: 'user_id and password are required' }, 400);
      const { error } = await admin.auth.admin.updateUserById(userId, { password });
      if (error) return json({ error: error.message }, 400);
      await audit('RESET_PASSWORD', userId, {});
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message ?? 'Server error' }, 500);
  }
});
