// TEST-ONLY stand-in for the Supabase REST API (PostgREST subset) so the UI can be
// exercised end-to-end against a local PostgreSQL database with the real
// migrations, functions and RLS. NEVER deploy this: it trusts unsigned tokens.
//
//   DATABASE_URL=postgres:///isidispatch_test node e2e/mock-postgrest.mjs
//
// Supported: GET/POST/PATCH/DELETE /rest/v1/<table>, POST /rest/v1/rpc/<fn>,
// eq/neq/gt/gte/lt/lte/like/ilike/is/in/not.in filters, order, limit, single().
// Resource embedding (e.g. select=*,drivers(full_name)) is resolved for to-one
// foreign keys and for to-many reverse foreign keys, one level deep.
import http from 'node:http';
import pg from 'pg';
import { estimatedLegs } from '../supabase/functions/_shared/geo.ts';

function encodePolyline(points) {
  let out = '', pl = 0, pg = 0;
  const enc = (v) => { v = v < 0 ? ~(v << 1) : v << 1; let s = ''; while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  for (const p of points) { const la = Math.round(p.lat * 1e5), lo = Math.round(p.lng * 1e5); out += enc(la - pl) + enc(lo - pg); pl = la; pg = lo; }
  return out;
}

const PORT = Number(process.env.PORT || 3999);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres:///isidispatch_test' });
const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw Object.assign(new Error(`bad identifier ${s}`), { status: 400 });
  return `"${s}"`;
};

function claimsFrom(req) {
  const tok = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()); } catch { return { role: 'anon' }; }
}

async function withRole(req, fn) {
  const claims = claimsFrom(req);
  const role = ['anon', 'authenticated'].includes(claims.role) ? claims.role : 'anon';
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.headers', $3, true)`,
      [role, JSON.stringify(claims), JSON.stringify({ 'x-forwarded-for': req.socket.remoteAddress, origin: req.headers.origin, referer: req.headers.referer })]);
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; }
  finally { client.release(); }
}

// ---- filters --------------------------------------------------------------
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like', ilike: 'ilike' };
function parseList(v) { return v.replace(/^\(|\)$/g, '').split(',').map((s) => s.replace(/^"|"$/g, '')); }
function buildWhere(params, values, alias = '') {
  const parts = [];
  const pre = alias ? `${alias}.` : '';
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    let v = raw; let neg = false;
    if (v.startsWith('not.')) { neg = true; v = v.slice(4); }
    const dot = v.indexOf('.'); const op = v.slice(0, dot); const arg = v.slice(dot + 1);
    const col = `${pre}${ident(key)}`;
    let sql;
    if (op === 'in') { values.push(parseList(arg)); sql = `${col}::text = any($${values.length}::text[])`; }
    else if (op === 'is') { sql = `${col} is ${arg === 'null' ? 'null' : arg === 'true' ? 'true' : 'false'}`; }
    else if (OPS[op]) { values.push(op.includes('like') ? arg.replace(/\*/g, '%') : arg); sql = `${col}::text ${OPS[op]} $${values.length}`;
      if (['gt', 'gte', 'lt', 'lte'].includes(op)) sql = `${col} ${OPS[op]} $${values.length}`; }
    else throw Object.assign(new Error(`unsupported filter ${op}`), { status: 400 });
    parts.push(neg ? `not (${sql})` : sql);
  }
  return parts.length ? `where ${parts.join(' and ')}` : '';
}
function buildOrder(order, alias) {
  if (!order) return '';
  return 'order by ' + order.split(',').map((o) => {
    const [c, dir, nulls] = o.split('.');
    return `${alias}.${ident(c)} ${dir === 'desc' ? 'desc' : 'asc'}${nulls === 'nullsfirst' ? ' nulls first' : nulls === 'nullslast' ? ' nulls last' : ''}`;
  }).join(', ');
}

// ---- embedding --------------------------------------------------------------
function splitTop(s) { const out = []; let depth = 0, cur = ''; for (const ch of s) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch; } if (cur) out.push(cur); return out; }
let fkCache;
async function fks(client) {
  if (fkCache) return fkCache;
  const { rows } = await client.query(`
    select src.relname as src, a.attname as col, dst.relname as dst
    from pg_constraint c
    join pg_class src on src.oid = c.conrelid join pg_class dst on dst.oid = c.confrelid
    join pg_namespace n on n.oid = src.relnamespace
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f' and n.nspname = 'public'`);
  // views used by the app expose the same FK columns as their base tables
  const extra = [['driver_board', 'location_id', 'locations'], ['customer_stats', 'preferred_location_id', 'locations']];
  fkCache = [...rows, ...extra.map(([src, col, dst]) => ({ src, col, dst }))];
  return fkCache;
}
async function selectList(client, table, select, alias) {
  const fields = splitTop(select || '*');
  const cols = []; const embeds = [];
  for (const f of fields) {
    const m = f.match(/^([a-z_]+)\((.*)\)$/);
    if (m) embeds.push({ name: m[1], inner: m[2] }); else cols.push(f === '*' ? `${alias}.*` : `${alias}.${ident(f)}`);
  }
  const rels = await fks(client);
  for (const e of embeds) {
    const sub = `e_${e.name}`;
    const inner = await selectList(client, e.name, e.inner, sub);
    const toOne = rels.find((r) => r.src === table && r.dst === e.name);
    const toMany = rels.find((r) => r.src === e.name && r.dst === table);
    if (toOne) cols.push(`(select row_to_json(x) from (select ${inner} from public.${ident(e.name)} ${sub} where ${sub}.id = ${alias}.${ident(toOne.col)}) x) as ${ident(e.name)}`);
    else if (toMany) cols.push(`(select coalesce(json_agg(row_to_json(x)), '[]') from (select ${inner} from public.${ident(e.name)} ${sub} where ${sub}.${ident(toMany.col)} = ${alias}.id) x) as ${ident(e.name)}`);
    else throw Object.assign(new Error(`no relationship ${table} -> ${e.name}`), { status: 400 });
  }
  return cols.join(', ');
}

// ---- handlers ----------------------------------------------------------------
async function handleTable(req, client, table, params, body) {
  const values = [];
  const where = buildWhere(params, values, 't');
  const ret = params.get('select') ? await selectList(client, table, params.get('select'), 't') : 't.*';
  if (req.method === 'GET' || req.method === 'HEAD') {
    const lim = params.get('limit') ? `limit ${Number(params.get('limit'))}` : '';
    const off = params.get('offset') ? `offset ${Number(params.get('offset'))}` : '';
    const sql = `select coalesce(json_agg(row_to_json(r)), '[]') as j from (select ${ret} from public.${ident(table)} t ${where} ${buildOrder(params.get('order'), 't')} ${lim} ${off}) r`;
    return (await client.query(sql, values)).rows[0].j;
  }
  const rows = Array.isArray(body) ? body : [body];
  if (req.method === 'POST') {
    const out = [];
    for (const r of rows) {
      const cols = Object.keys(r).map(ident);
      values.length = 0; values.push(JSON.stringify(r));
      const { rows: res } = await client.query(`with ins as (insert into public.${ident(table)} (${cols}) select ${cols} from json_populate_record(null::public.${ident(table)}, $1::json) returning *) select row_to_json(ins) j from ins`, values);
      out.push(res[0]?.j);
    }
    return out;
  }
  if (req.method === 'PATCH') {
    const cols = Object.keys(body).map(ident);
    values.push(JSON.stringify(body));
    const sql = `with u as (update public.${ident(table)} t set (${cols}) = (select ${cols} from json_populate_record(null::public.${ident(table)}, $${values.length}::json)) ${where} returning t.*) select coalesce(json_agg(row_to_json(u)), '[]') j from u`;
    return (await client.query(sql, values)).rows[0].j;
  }
  if (req.method === 'DELETE') {
    const sql = `with d as (delete from public.${ident(table)} t ${where} returning t.*) select coalesce(json_agg(row_to_json(d)), '[]') j from d`;
    return (await client.query(sql, values)).rows[0].j;
  }
  throw Object.assign(new Error('method not allowed'), { status: 405 });
}

async function handleRpc(client, fn, args) {
  const { rows: meta } = await client.query(`
    select p.proretset, t.typtype, t.typname from pg_proc p join pg_type t on t.oid = p.prorettype
    join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1 limit 1`, [fn]);
  if (!meta.length) throw Object.assign(new Error(`function ${fn} not found`), { status: 404 });
  // json/jsonb parameters take any JSON value (like PostgREST): send it as JSON text
  const { rows: argTypes } = await client.query(`
    select a.name, t.typname from pg_proc p join pg_namespace n on n.oid = p.pronamespace,
      unnest(p.proargnames, p.proargtypes::oid[]) a(name, typ) join pg_type t on t.oid = a.typ
    where n.nspname = 'public' and p.proname = $1`, [fn]);
  const jsonArg = new Set(argTypes.filter((r) => r.typname === 'json' || r.typname === 'jsonb').map((r) => r.name));
  const values = []; const named = [];
  for (const [k, v] of Object.entries(args || {})) {
    values.push(v === null ? null : jsonArg.has(k) ? JSON.stringify(v) : Array.isArray(v) ? `{${v.join(',')}}` : typeof v === 'object' ? JSON.stringify(v) : String(v));
    named.push(`${ident(k)} => $${values.length}`);
  }
  const call = `public.${ident(fn)}(${named.join(', ')})`;
  const { proretset, typtype } = meta[0];
  if (proretset || typtype === 'c') {
    const { rows } = await client.query(`select coalesce(json_agg(row_to_json(r)), '[]') j from ${call} r`, values);
    return proretset ? rows[0].j : rows[0].j[0] ?? null;
  }
  const { rows } = await client.query(`select to_json(${call}) j`, values);
  return rows[0].j;
}

const server = http.createServer(async (req, res) => {
  const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'Access-Control-Expose-Headers': 'content-range' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, 'http://x');
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    if (url.pathname === '/functions/v1/fare-quote') {
      // Stand-in for the fare-quote Edge Function: estimated legs, priced by the real DB function.
      const b = JSON.parse(body || '{}');
      const reqs = Array.isArray(b.service_classes) ? b.service_classes.map((c) => ({ service_class: c }))
        : Array.isArray(b.vehicle_categories) ? b.vehicle_categories.map((c) => ({ vehicle_category: c }))
        : [{ vehicle_category: b.vehicle_category || 'sedan' }];
      const list = Array.isArray(b.service_classes) || Array.isArray(b.vehicle_categories);
      const mid = { lat: b.pickup.lat, lng: b.destination.lng };  // fake road shape with a bend
      const polyline = encodePolyline([b.pickup, mid, b.destination]);
      const out = await withRole({ headers: { authorization: '' }, socket: req.socket }, async (c) => {
        await c.query(`select set_config('role', 'service_role', true), set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
        const ctx = (await c.query('select public.quote_context($1, $2) j', [b.location_id, req.headers.origin ?? ''])).rows[0].j;
        const depot = ctx.depot_lat != null ? { lat: Number(ctx.depot_lat), lng: Number(ctx.depot_lng) } : null;
        const legs = estimatedLegs(b.pickup, b.destination, depot, Number(ctx.road_factor));
        const base = { location_id: b.location_id, booking_type: b.booking_type,
          pickup_lat: b.pickup.lat, pickup_lng: b.pickup.lng, destination_lat: b.destination.lat, destination_lng: b.destination.lng,
          trip_km: legs.tripKm, trip_minutes: 12, return_km: legs.returnKm, distance_source: 'google' };
        const quotes = [];
        for (const r of reqs) {
          quotes.push({ ...(await c.query('select public.create_fare_quote($1::jsonb) j', [JSON.stringify({ ...base, ...r })])).rows[0].j, route_polyline: polyline });
        }
        if (!list) return quotes[0];
        const result = { route_polyline: polyline, distance_source: 'google', trip_km: legs.tripKm, trip_minutes: 12, quotes };
        if (b.include_drivers) {
          const drivers = [];
          if (b.booking_type === 'ride_now' || !b.booking_type) {
            const found = (await c.query('select public.find_available_drivers($1::jsonb) j', [JSON.stringify({
              location_id: b.location_id, pickup_lat: b.pickup.lat, pickup_lng: b.pickup.lng, passengers: b.passengers || 1 })])).rows[0].j;
            for (const d of found) {
              const km = Math.round(Number(d.straight_km) * 1.4 * 10) / 10; const mins = Math.max(1, Math.round(km / 30 * 60));
              const q = (await c.query('select public.create_fare_quote($1::jsonb) j', [JSON.stringify({ ...base,
                driver_id: d.driver_id, vehicle_id: d.vehicle_id, pickup_km: km, pickup_minutes: mins })])).rows[0].j;
              const { lat, lng, straight_km, photo_path, vehicle_id, ...pub } = d;
              drivers.push({ ...pub, photo_url: null, vehicle: { ...d.vehicle, photo_url: null }, pickup_km: km, pickup_minutes: mins,
                quote_id: q.quote_id, total: q.total, expires_at: q.expires_at, quote: q });
            }
          }
          drivers.sort((x, y) => x.pickup_minutes - y.pickup_minutes);
          result.drivers = drivers;
          result.drivers_note = b.booking_type === 'scheduled' ? 'scheduled' : drivers.length ? null : 'none_available';
        }
        return result;
      });
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    if (url.pathname === '/functions/v1/payments') {
      // Stand-in for the payments Edge Function (sandbox provider only), using the same DB functions.
      const b = JSON.parse(body || '{}');
      const out = await withRole({ headers: { authorization: '' }, socket: req.socket }, async (c) => {
        await c.query(`select set_config('role', 'service_role', true), set_config('request.jwt.claims', '{"role":"service_role"}', true)`);
        if (b.action === 'start') {
          const i = (await c.query('select public.payment_open_intent($1) j', [b.token])).rows[0].j;
          if (i.provider !== 'sandbox') throw Object.assign(new Error('Online payment is not available yet. Please call the operator.'), { status: 502 });
          const checkout = `/track/${b.token}/pay-test/${i.intent_id}`;
          await c.query('select public.payment_set_checkout($1, $2, $3)', [i.intent_id, `SANDBOX-${i.intent_id.slice(0, 8).toUpperCase()}`, checkout]);
          return { checkout_url: checkout, amount: i.amount, currency: i.currency, is_sandbox: i.is_sandbox, reference: i.reference, expires_at: i.expires_at };
        }
        if (b.action === 'sandbox_result') {
          const mode = (await c.query('select public.payment_provider_mode($1) v', [b.intent_id])).rows[0]?.v;
          if (mode !== 'sandbox') throw Object.assign(new Error('Test mode is off'), { status: 403 });
          const r = (await c.query('select i.id, i.amount, i.provider_ref from public.payment_intents i join public.bookings bk on bk.id = i.booking_id where i.id = $1 and bk.tracking_token = $2 and i.is_sandbox', [b.intent_id, b.token])).rows[0];
          if (!r) throw Object.assign(new Error('Payment not found'), { status: 404 });
          if (b.approve) return (await c.query("select public.payment_confirm($1, 'sandbox', $2, $3) j", [r.id, r.provider_ref, r.amount])).rows[0].j;
          await c.query("select public.payment_fail($1, 'Declined on the test page', false)", [r.id]);
          return { status: 'failed' };
        }
        throw new Error('Unknown action');
      });
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    }
    const m = url.pathname.match(/^\/rest\/v1\/(rpc\/)?([a-z0-9_]+)$/);
    if (!m) { res.writeHead(404, cors); return res.end('{}'); }
    const parsed = body ? JSON.parse(body) : {};
    let out = await withRole(req, (c) => m[1] ? handleRpc(c, m[2], parsed) : handleTable(req, c, m[2], url.searchParams, parsed));
    const wantsObject = (req.headers.accept || '').includes('vnd.pgrst.object');
    if (wantsObject && Array.isArray(out)) {
      if (out.length !== 1) { res.writeHead(406, { ...cors, 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' })); }
      out = out[0];
    }
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  } catch (e) {
    const status = e.status || (e.code === '42501' ? 403 : 400);
    res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: e.message, error: e.message, code: e.code, details: e.detail ?? null, hint: e.hint ?? null }));
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`mock PostgREST on http://127.0.0.1:${PORT}`));
