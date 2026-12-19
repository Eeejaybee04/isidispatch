// admin-users Edge Function (Deno, Supabase Edge Runtime)
//
// Creates staff / driver logins and resets passwords for ONE operator. Runs
// server-side with the SERVICE ROLE key (never exposed to browsers). The
// caller's own token is used to ask the database (admin_authorise_account)
// whether they may do this and in which operator — so an operator admin can
// only create accounts in, and reset passwords of, their own operator.
//
// Deploy:  supabase functions deploy admin-users
// Secrets: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY are provided automatically.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';

// Existing driver logins use this address form; kept so they keep working.
const DRIVER_EMAIL_DOMAIN = 'drivers.isifleets.app'; // keep in sync with src/pages/Login.tsx
// Compatibility role names from older app versions map to operator roles.
const ROLES: Record<string, string> = {
  super_admin: 'operator_admin', operator_owner: 'operator_owner', operator_admin: 'operator_admin',
  dispatcher: 'dispatcher', finance_officer: 'finance_officer', fleet_manager: 'fleet_manager',
  driver: 'driver', vehicle_owner: 'vehicle_owner',
};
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

  // 1. Authenticate the caller.
  const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: caller, error: authErr } = await admin.auth.getUser(jwt);
  if (authErr || !caller?.user) return json({ error: 'Not signed in' }, 401);
  // The caller's own client: the database applies their operator, role and MFA rules.
  const asCaller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${jwt}` } } });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
  const password = String(body.password ?? '');
  if (password && password.length < 8) return json({ error: 'Password must be at least 8 characters' }, 400);

  const audit = (action: string, record: string, data: unknown) =>
    admin.from('audit_logs').insert({ actor_id: caller.user.id, action, table_name: 'auth.users', record_id: record, new_data: data });

  try {
    if (body.action === 'create_user') {
      const role = ROLES[String(body.role ?? '')];
      if (!role) return json({ error: 'Invalid role' }, 400);
      if (!password) return json({ error: 'Password is required' }, 400);
      // 2. May this caller create this kind of account, and in which operator?
      const { data: ok, error: azErr } = await asCaller.rpc('admin_authorise_account', { p_action: 'create_user', p_role: role });
      if (azErr) return json({ error: azErr.message }, 403);
      const tenantId = String(ok.tenant_id);

      const fullName = String(body.full_name ?? '').trim();
      let email = String(body.email ?? '').trim().toLowerCase();
      const phone = body.phone ? normalizePhone(String(body.phone)) : null;
      if (!email && phone) email = `${phone}@${DRIVER_EMAIL_DOMAIN}`; // drivers log in with phone number
      if (!email) return json({ error: 'Email or phone is required' }, 400);

      const { data: created, error } = await admin.auth.admin.createUser({
        email, password, email_confirm: true,
        app_metadata: { tenant_id: tenantId },          // users cannot change app_metadata
        user_metadata: { full_name: fullName, phone },
      });
      if (error) return json({ error: error.message.includes('already') ? 'An account with this email/phone already exists' : error.message }, 400);
      const userId = created.user.id;

      // 3. Link the login to the operator (membership, locations, driver record) — audited in the database.
      const { error: me } = await admin.rpc('_admin_add_member', {
        p_tenant: tenantId, p_user: userId, p_role: role, p_actor: caller.user.id,
        p_full_name: fullName, p_phone: phone,
        p_location_ids: role === 'dispatcher' && Array.isArray(body.location_ids) ? body.location_ids : null,
        p_driver: role === 'driver' && body.driver_id ? String(body.driver_id) : null,
      });
      if (me) { await admin.auth.admin.deleteUser(userId); return json({ error: me.message }, 400); }
      return json({ user_id: userId });
    }

    if (body.action === 'set_password') {
      const userId = String(body.user_id ?? '');
      if (!userId || !password) return json({ error: 'user_id and password are required' }, 400);
      const { data: ok, error: azErr } = await asCaller.rpc('admin_authorise_account', { p_action: 'set_password', p_target: userId });
      if (azErr) return json({ error: azErr.message }, 403);
      const { error } = await admin.auth.admin.updateUserById(userId, { password });
      if (error) return json({ error: error.message }, 400);
      await admin.from('audit_logs').insert({ actor_id: caller.user.id, action: 'RESET_PASSWORD', table_name: 'auth.users',
        record_id: userId, new_data: {}, tenant_id: ok.tenant_id, actor_level: 'operator' });
      return json({ ok: true });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (e) {
    return json({ error: (e as Error).message ?? 'Server error' }, 500);
  }
});
