#!/usr/bin/env python3
"""Encrypted, verifiable backup of a Supabase project through the Management API (read-only).

Usage:
  python3 -I scripts/db-backup/backup_supabase.py <out_dir> <age_recipient_public_key | --passphrase>
  --passphrase asks for a passphrase on the terminal instead (age scrypt); use a long, unique one
Environment:
  SUPABASE_PROJECT_REF   project ref (required)
  SUPABASE_ACCESS_TOKEN  Management API token (optional when a proxy adds it)

Contents (inside one age-encrypted tar):
  public/<table>.rows.json   every public table, exact Postgres row literals
  auth/<table>.rows.json     auth.users, auth.identities, auth.mfa_factors (logins; password hashes stay hashed)
  storage/*.rows.json        storage.buckets and storage.objects metadata
  schema/                    the migrations that built the schema, plus production's function, view, policy
                             and column definitions
  config/*.json              migration history, schema fingerprint, grants, cron jobs, realtime tables,
                             edge functions, secret NAMES,
                             non-secret auth settings, backup/PITR status
  manifest.json              row counts, order-independent row checksums, sha256 of every file

Never written: secret values, API keys, service-role keys, SMTP/SMS/OAuth secrets.
The plaintext folder is deleted after encryption. Only the holder of the age private key can read the backup.
Customer personal data is inside: never commit the output, never upload it without the owner's approval.
Storage file contents (object bytes) are backed up separately with storage_backup.py; this backup lists them.
"""
import hashlib, json, os, shutil, subprocess, sys, tarfile, time, urllib.request

out_root, recipient = sys.argv[1], sys.argv[2]
REF = os.environ['SUPABASE_PROJECT_REF']
TOKEN = os.environ.get('SUPABASE_ACCESS_TOKEN')
API = f'https://api.supabase.com/v1/projects/{REF}'
SECRETISH = ('secret', 'pass', 'token', 'api_key', 'access_key', 'sid', 'otp', 'smtp_user')


def call(path, body=None):
    req = urllib.request.Request(API + path, data=json.dumps(body).encode() if body else None,
                                 headers={'Content-Type': 'application/json'})
    if TOKEN:
        req.add_header('Authorization', f'Bearer {TOKEN}')
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read())
        except Exception:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def q(sql):
    return call('/database/query', {'query': sql})


def one(sql):
    return q(sql)[0]['v']


def confirmation_code(path):
    h = hashlib.sha256(open(path, 'rb').read()).hexdigest()[:16]
    return '-'.join(h[i:i + 4] for i in range(0, 16, 4))


stamp = time.strftime('%Y%m%d-%H%M%S', time.gmtime())
name = f'supabase-{REF}-{stamp}'
d = os.path.join(out_root, name)
for sub in ('public', 'auth', 'storage', 'config'):
    os.makedirs(f'{d}/{sub}', exist_ok=True)
os.chmod(d, 0o700)

man = {'_meta': {'project': REF, 'taken_utc': stamp,
                 'last_migration': one("select max(version) v from supabase_migrations.schema_migrations")},
       'tables': {}}


def dump_table(schema, table, folder):
    rows = one(f"select coalesce(json_agg(x::text), '[]'::json) v from {schema}.{table} x")
    digest = one(f"select md5(coalesce(string_agg(m, '' order by m collate \"C\"), '')) v "
                 f"from (select md5(x::text) m from {schema}.{table} x) s")
    json.dump(rows, open(f'{d}/{folder}/{table}.rows.json', 'w'))
    man['tables'][f'{schema}.{table}'] = {'rows': len(rows), 'row_md5_set': digest}


for t in one("select json_agg(table_name order by table_name) v from information_schema.tables "
             "where table_schema='public' and table_type='BASE TABLE'"):
    dump_table('public', t, 'public')
for t in ('users', 'identities', 'mfa_factors'):
    dump_table('auth', t, 'auth')
for t in ('buckets', 'objects'):
    dump_table('storage', t, 'storage')
objects = man['tables']['storage.objects']['rows']
man['_meta']['storage_objects'] = objects

# recovery configuration (no secret values)
json.dump(q("select version, name from supabase_migrations.schema_migrations order by version"),
          open(f'{d}/config/migrations.json', 'w'), indent=1)
json.dump(q("""
  select 'function' kind, p.oid::regprocedure::text name, md5(pg_get_functiondef(p.oid)) h
    from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')
  union all select 'policy', schemaname||'.'||tablename||'.'||policyname, md5(coalesce(qual,'')||coalesce(with_check,'')||cmd||permissive)
    from pg_policies where schemaname in ('public','storage')
  union all select 'trigger', tgrelid::regclass||'.'||tgname, md5(pg_get_triggerdef(oid)) from pg_trigger
    where not tgisinternal and tgrelid::regclass::text not like 'auth.%'
  union all select 'snapshot_schema', nspname, null from pg_namespace where nspname like 'backup%'
  order by 1, 2"""), open(f'{d}/config/schema_fingerprint.json', 'w'), indent=1)
# grants to the API roles, so a rehearsal copy can reproduce production's permissions exactly
json.dump({
    'tables': q("select c.relname n, coalesce(c.relacl, acldefault('r', c.relowner))::text[] a from pg_class c "
                "where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m') order by 1"),
    'columns': q("select c.relname || '.' || a.attname n, a.attacl::text[] a from pg_attribute a join pg_class c on c.oid = a.attrelid "
                 "where c.relnamespace = 'public'::regnamespace and a.attacl is not null and not a.attisdropped order by 1"),
    'functions': q("select p.oid::regprocedure::text n, coalesce(p.proacl, acldefault('f', p.proowner))::text[] a from pg_proc p "
                   "where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p') order by 1"),
    'default_privileges': q("select pg_get_userbyid(defaclrole) owner, defaclobjtype t, defaclacl::text[] a from pg_default_acl "
                            "where defaclnamespace = 'public'::regnamespace order by 1, 2"),
    'server_version': one("select current_setting('server_version') v"),
}, open(f'{d}/config/acl.json', 'w'), indent=1)
json.dump([{k: f.get(k) for k in ('slug', 'version', 'status', 'verify_jwt', 'updated_at')} for f in call('/functions')],
          open(f'{d}/config/edge_functions.json', 'w'), indent=1)
json.dump(sorted(s['name'] for s in call('/secrets')), open(f'{d}/config/secret_names.json', 'w'), indent=1)
auth = call('/config/auth')
json.dump({k: v for k, v in auth.items() if not any(w in k for w in SECRETISH)},
          open(f'{d}/config/auth_settings.json', 'w'), indent=1)
json.dump(call('/database/backups'), open(f'{d}/config/platform_backups.json', 'w'), indent=1)
json.dump(q("select jobname, schedule, command, username, active from cron.job order by jobname")
          if one("select to_regclass('cron.job') is not null v") else [],
          open(f'{d}/config/cron_jobs.json', 'w'), indent=1)
json.dump(q("select pubname, schemaname, tablename from pg_publication_tables order by 1, 2, 3"),
          open(f'{d}/config/realtime_publication.json', 'w'), indent=1)

# schema: the repository migrations that built it (identical to production: see schema_fingerprint.json)
# plus production's own definitions of every function, view and policy, as a cross-check
repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.makedirs(f'{d}/schema/migrations', exist_ok=True)
applied = {m['version'] for m in json.load(open(f'{d}/config/migrations.json'))}
for f in sorted(os.listdir(f'{repo}/supabase/migrations')):
    if f.split('_')[0] in applied:
        shutil.copy(f'{repo}/supabase/migrations/{f}', f'{d}/schema/migrations/{f}')
defs = q("select p.oid::regprocedure::text n, pg_get_functiondef(p.oid) d from pg_proc p "
         "where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p') order by 1")
open(f'{d}/schema/functions.sql', 'w').write('\n'.join(f"-- {r['n']}\n{r['d']};\n" for r in defs))
views = q("select c.relname n, pg_get_viewdef(c.oid, true) d from pg_class c "
          "where c.relnamespace = 'public'::regnamespace and c.relkind in ('v','m') order by 1")
open(f'{d}/schema/views.sql', 'w').write('\n'.join(f"-- {r['n']}\ncreate or replace view public.{r['n']} as\n{r['d']}\n" for r in views))
json.dump(q("select schemaname, tablename, policyname, permissive, roles::text[] roles, cmd, qual, with_check "
            "from pg_policies where schemaname in ('public','storage') order by 1, 2, 3"),
          open(f'{d}/schema/policies.json', 'w'), indent=1)
json.dump(q("select table_name, column_name, ordinal_position, data_type, udt_name, is_nullable, column_default "
            "from information_schema.columns where table_schema = 'public' order by 1, 3"),
          open(f'{d}/schema/columns.json', 'w'), indent=1)
for doc in ('RESTORE.md',):
    src = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'bundle', doc)
    if os.path.exists(src):
        shutil.copy(src, f'{d}/{doc}')

files = {}
for root, _, fs in os.walk(d):
    for f in fs:
        p = os.path.join(root, f)
        files[os.path.relpath(p, d)] = hashlib.sha256(open(p, 'rb').read()).hexdigest()
man['files'] = files
json.dump(man, open(f'{d}/manifest.json', 'w'), indent=1)
code = confirmation_code(f'{d}/manifest.json')

tar_path = f'{d}.tar'
with tarfile.open(tar_path, 'w') as tf:
    tf.add(d, arcname=name)
enc = f'{d}.tar.age'
subprocess.run(['age', '-p', '-o', enc, tar_path] if recipient == '--passphrase'
               else ['age', '-r', recipient, '-o', enc, tar_path], check=True)
os.remove(tar_path)
shutil.rmtree(d)
sha = hashlib.sha256(open(enc, 'rb').read()).hexdigest()
open(f'{enc}.sha256', 'w').write(f'{sha}  {os.path.basename(enc)}\n')
os.chmod(enc, 0o600)
print(f'{enc}\nsha256 {sha}\nconfirmation code {code}\nmigration {man["_meta"]["last_migration"]}, '
      f'{sum(1 for k in man["tables"] if k.startswith("public."))} public tables, '
      f'{man["tables"]["auth.users"]["rows"]} logins, {objects} storage objects'
      + (' (back up their contents with storage_backup.py)' if objects else ''))
