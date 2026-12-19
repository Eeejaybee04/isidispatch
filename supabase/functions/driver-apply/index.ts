// IsiFleets — driver-apply Edge Function
//
// Public (anon key). Receives a driver application as multipart/form-data,
// stores the photo and documents in the PRIVATE driver-documents bucket under
// <application id>/..., then creates the pending driver with
// submit_driver_application(). Uploaded files are removed if the application
// is rejected by validation. Rate limited per IP.
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';
import { clientIp, cors, json } from '../_shared/http.ts';

const DOCS: Record<string, { required: boolean; pdf: boolean }> = {
  profile_photo: { required: true, pdf: false },
  drivers_licence: { required: true, pdf: true },
  national_id: { required: false, pdf: true },
  police_clearance: { required: false, pdf: true },
  permit: { required: false, pdf: true },
};
const TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
const MAX_BYTES = 6 * 1024 * 1024;
const FIELDS = ['location_id', 'full_name', 'phone', 'email', 'address', 'licence_number', 'licence_expiry',
                'emergency_contact_name', 'emergency_contact_phone'];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

  let form: FormData;
  try { form = await req.formData(); } catch { return json({ error: 'Invalid application' }, 400); }
  if (String(form.get('website') ?? '') !== '') return json({ error: 'Application could not be submitted' }, 400);  // honeypot

  const ip = clientIp(req);
  const { data: limitRow } = await db.from('settings').select('value').eq('key', 'driver_application_ip_limit_per_day').maybeSingle();
  const { data: allowed } = await db.rpc('check_rate_limit', { p_action: 'driver_application', p_ip: ip,
    p_limit: Number(limitRow?.value ?? 5), p_window_minutes: 1440 });
  if (!allowed) return json({ error: 'Too many applications from this connection today. Please try again tomorrow or call the operator.' }, 429);

  // Check every file before storing anything.
  const files: { type: string; file: File }[] = [];
  for (const [type, rule] of Object.entries(DOCS)) {
    const f = form.get(type);
    if (!(f instanceof File) || f.size === 0) {
      if (rule.required) return json({ error: type === 'profile_photo' ? 'Please add a clear photo of your face' : 'Please add a photo of your driver\'s licence' }, 400);
      continue;
    }
    if (f.size > MAX_BYTES) return json({ error: `${f.name} is larger than 6 MB` }, 400);
    if (!TYPES[f.type] || (!rule.pdf && f.type === 'application/pdf')) return json({ error: `${f.name}: please upload a JPG, PNG${rule.pdf ? ' or PDF' : ''}` }, 400);
    files.push({ type, file: f });
  }

  const id = crypto.randomUUID();
  const stored: string[] = [];
  const documents: { doc_type: string; storage_path: string }[] = [];
  const cleanup = () => stored.length ? db.storage.from('driver-documents').remove(stored) : Promise.resolve();
  for (const { type, file } of files) {
    const path = `${id}/${type}-${crypto.randomUUID().slice(0, 8)}.${TYPES[file.type]}`;
    const { error } = await db.storage.from('driver-documents').upload(path, file, { contentType: file.type, upsert: false });
    if (error) { await cleanup(); console.error('Upload failed:', error.message); return json({ error: 'Could not upload your documents. Please try again.' }, 502); }
    stored.push(path);
    documents.push({ doc_type: type, storage_path: path });
  }

  // client_origin: the database checks the application is for the operator this site belongs to
  const p: Record<string, unknown> = { id, documents, consent: form.get('consent') === 'true', client_origin: req.headers.get('origin') ?? '' };
  for (const k of FIELDS) p[k] = String(form.get(k) ?? '').slice(0, 300);
  const { data, error } = await db.rpc('submit_driver_application', { p });
  if (error) { await cleanup(); return json({ error: error.message }, 400); }
  return json(data);
});
