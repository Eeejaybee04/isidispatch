#!/usr/bin/env python3
"""Rehearse Phase 2 on an exact local copy of production, from an encrypted backup.

Usage (local PostgreSQL of the same major version as production, as a superuser via PG* variables):
  python3 -I scripts/phase2/rehearse.py <backup.tar.age> <age_identity_file | --passphrase> <out_rollback.sql>
Steps (stops at the first failure):
  1. decrypts the backup (private temporary folder, deleted at the end)
  2. reh_pre:  Supabase stub + repository migrations up to the backup's migration, production's grants applied,
               production's rows restored; checksums equal the manifest, schema fingerprint equals production's
  3. reh_post: copy of reh_pre with migrations 22-25; business rows unchanged; default operator's settings kept
  4. generates the rollback from reh_pre -> reh_post (gen_rollback.py) into <out_rollback.sql>
  5. reh_rb:   copy of reh_post with the rollback; schema identical to reh_pre; rows identical except the audit rows
               that record the change
  6. re-applies 22-25 on reh_rb; schema identical to reh_post
Never point PG* at production. The databases reh_pre, reh_post and reh_rb are replaced.
"""
import glob, json, os, shutil, subprocess, sys, tarfile, tempfile

enc, identity, out_rb = sys.argv[1:4]
repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
P2 = ['20261220000022', '20261220000023', '20261220000024', '20261220000025']
API = ('anon', 'authenticated', 'service_role', '')


def ok(m):
    print('ok  ', m, flush=True)


def fail(m):
    sys.exit('FAIL ' + m)


def psql(db, *args, quiet=True):
    r = subprocess.run(['psql', '-v', 'ON_ERROR_STOP=1', '-qX', '-d', db, *args], capture_output=True, text=True)
    if r.returncode:
        fail(f'psql {db} {args[-1][:80]}: {r.stderr[-800:]}')
    return r.stdout


def val(db, sql):
    return psql(db, '-tA', '-c', sql).strip()


def jq(db, sql):
    return json.loads(val(db, f"select coalesce(json_agg(r), '[]') from ({sql}) r"))


def fresh(db, template=None):
    subprocess.run(['dropdb', '--if-exists', db], check=True, capture_output=True)
    subprocess.run(['createdb', db] + (['-T', template] if template else []), check=True)


def migrate(db, versions):
    for f in sorted(glob.glob(f'{repo}/supabase/migrations/*.sql')):
        if os.path.basename(f).split('_')[0] in versions:
            psql(db, '-f', f)
            psql(db, '-c', "insert into supabase_migrations.schema_migrations(version, name) values "
                           f"('{os.path.basename(f).split('_')[0]}', '{os.path.basename(f)[15:-4]}') on conflict do nothing")


# schema fingerprint: definitions + API-role grants (grantor names removed: they differ between servers)
FP = {
    'functions': "select p.oid::regprocedure::text k, md5(pg_get_functiondef(p.oid)) v from pg_proc p "
                 "where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')",
    'policies': "select schemaname||'.'||tablename||'.'||policyname k, md5(permissive||cmd||roles::text||coalesce(qual,'')||coalesce(with_check,'')) v "
                "from pg_policies where schemaname in ('public','storage')",
    'triggers': "select c.relname||'.'||t.tgname k, md5(pg_get_triggerdef(t.oid)) v from pg_trigger t join pg_class c on c.oid = t.tgrelid "
                "where c.relnamespace = 'public'::regnamespace and not t.tgisinternal",
    'constraints': "select c.relname||'.'||k.conname k, md5(pg_get_constraintdef(k.oid)) v from pg_constraint k join pg_class c on c.oid = k.conrelid "
                   "where c.relnamespace = 'public'::regnamespace",
    'indexes': "select i.relname k, md5(pg_get_indexdef(i.oid)) v from pg_index x join pg_class i on i.oid = x.indexrelid "
               "join pg_class c on c.oid = x.indrelid where c.relnamespace = 'public'::regnamespace",
    'columns': "select table_name||'.'||column_name k, data_type||':'||is_nullable||':'||coalesce(column_default,'') v "
               "from information_schema.columns where table_schema = 'public'",
    'rls': "select relname k, relrowsecurity::text||relforcerowsecurity::text v from pg_class "
           "where relnamespace = 'public'::regnamespace and relkind = 'r'",
    'table_acl': "select c.relname k, (select string_agg(split_part(x, '/', 1), ',' order by x) from unnest(coalesce(c.relacl, acldefault('r', c.relowner))::text[]) x "
                 "where split_part(x, '=', 1) in ('anon','authenticated','service_role','')) v from pg_class c "
                 "where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m')",
    'column_acl': "select c.relname||'.'||a.attname k, (select string_agg(split_part(x, '/', 1), ',' order by x) from unnest(a.attacl::text[]) x "
                  "where split_part(x, '=', 1) in ('anon','authenticated','service_role','')) v from pg_attribute a join pg_class c on c.oid = a.attrelid "
                  "where c.relnamespace = 'public'::regnamespace and a.attacl is not null and not a.attisdropped",
    'function_acl': "select p.oid::regprocedure::text k, (select string_agg(split_part(x, '/', 1), ',' order by x) from unnest(coalesce(p.proacl, acldefault('f', p.proowner))::text[]) x "
                    "where split_part(x, '=', 1) in ('anon','authenticated','service_role','')) v from pg_proc p "
                    "where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')",
}


def fingerprint(db):
    return {name: {r['k']: r['v'] for r in jq(db, sql)} for name, sql in FP.items()}


def diff_fp(a, b):
    out = []
    for name in FP:
        for k in sorted(set(a[name]) | set(b[name])):
            if a[name].get(k) != b[name].get(k):
                out.append(f'{name} {k}: {a[name].get(k)} != {b[name].get(k)}')
    return out


def row_sets(db, tables, base_cols=None, audit_ids=None):
    """per table: count + md5 of the rows; with base_cols only those columns are compared."""
    res = {}
    for t in tables:
        cols = base_cols[t] if base_cols else None
        expr = f"(select jsonb_object_agg(k, v) from jsonb_each(to_jsonb(x)) e(k, v) where k = any(array{cols}::text[]))" if cols else "to_jsonb(x)"
        where = f"where x.id::text = any(array{audit_ids}::text[])" if (t == 'audit_logs' and audit_ids is not None) else ''
        res[t] = val(db, f"select count(*)||':'||md5(coalesce(string_agg(m, '' order by m collate \"C\"), '')) "
                         f"from (select md5({expr}::text) m from public.{t} x {where}) s")
    return res


tmp = tempfile.mkdtemp(prefix='rehearse-')
os.chmod(tmp, 0o700)
try:
    # 1. decrypt
    subprocess.run(['age', '-d', '-o', f'{tmp}/b.tar', enc] if identity == '--passphrase'
                   else ['age', '-d', '-i', identity, '-o', f'{tmp}/b.tar', enc], check=True)
    with tarfile.open(f'{tmp}/b.tar') as tf:
        tf.extractall(tmp, filter='data')
    os.remove(f'{tmp}/b.tar')
    d = glob.glob(f'{tmp}/supabase-*')[0]
    man = json.load(open(f'{d}/manifest.json'))
    last = man['_meta']['last_migration']
    acl = json.load(open(f'{d}/config/acl.json'))
    prod_fp_raw = json.load(open(f'{d}/config/schema_fingerprint.json'))
    major = val('postgres', "select current_setting('server_version_num')")[:2]
    if acl['server_version'].split('.')[0] != major:
        fail(f"local PostgreSQL {major} differs from production {acl['server_version']}")
    ok(f'backup {man["_meta"]["taken_utc"]} at migration {last}, PostgreSQL {major} on both sides')

    # 2. reh_pre = production
    fresh('reh_pre')
    psql('reh_pre', '-f', f'{repo}/supabase/tests/00_supabase_stub.sql')
    psql('reh_pre', '-c', "create schema if not exists supabase_migrations; create table if not exists "
                          "supabase_migrations.schema_migrations(version text primary key, name text)")
    versions = sorted(os.path.basename(f).split('_')[0] for f in glob.glob(f'{repo}/supabase/migrations/*.sql'))
    migrate('reh_pre', [v for v in versions if v <= last])
    if [m['version'] for m in json.load(open(f'{d}/config/migrations.json'))] != [v for v in versions if v <= last]:
        fail('production migration history differs from the repository')
    # production's grants for the API roles
    grants = []
    letters = {'r': 'select', 'a': 'insert', 'w': 'update', 'd': 'delete', 'D': 'truncate', 'x': 'references',
               't': 'trigger', 'm': 'maintain', 'X': 'execute'}

    def apply(obj, items, revoke_kw):
        grants.append(f"revoke all on {revoke_kw}{obj} from public, anon, authenticated, service_role;")
        for it in items or []:
            who, rest = it.split('=', 1)
            if who not in API:
                continue
            privs = [letters[c] for c in rest.split('/')[0] if c in letters]
            if privs:
                grants.append(f"grant {', '.join(privs)} on {revoke_kw}{obj} to {who or 'public'};")
    for r in acl['tables']:
        apply(f'public.{r["n"]}', r['a'], '')
    for r in acl['functions']:
        apply(f'public.{r["n"]}', r['a'], 'function ')
    for r in acl['columns']:
        t, c = r['n'].split('.')
        for it in r['a']:
            who, rest = it.split('=', 1)
            if who in API:
                privs = [letters[ch] for ch in rest.split('/')[0] if ch in letters]
                grants.append(f"grant {', '.join(privs)} ({c}) on public.{t} to {who or 'public'};")
    open(f'{tmp}/grants.sql', 'w').write('\n'.join(grants))
    psql('reh_pre', '-f', f'{tmp}/grants.sql')
    # production's rows
    rd = f'{tmp}/restore'
    os.makedirs(rd)
    pub = {k.split('.')[1]: v for k, v in man['tables'].items() if k.startswith('public.')}
    json.dump({'_meta': man['_meta'], **pub}, open(f'{rd}/manifest.json', 'w'))
    for t in pub:
        shutil.copy(f'{d}/public/{t}.rows.json', rd)
    subprocess.run([sys.executable, '-I', f'{repo}/scripts/db-backup/build_restore.py', rd], check=True, capture_output=True)
    psql('reh_pre', '-f', f'{rd}/restore.sql')
    for t, info in pub.items():
        got = val('reh_pre', f"select count(*)||' '||md5(coalesce(string_agg(m, '' order by m collate \"C\"), '')) "
                             f"from (select md5(x::text) m from public.{t} x) s")
        if got != f"{info['rows']} {info['row_md5_set']}":
            fail(f'restored {t} differs from production')
    ok(f'reh_pre: {len(pub)} production tables restored, checksums equal')
    # schema equals production (functions, policies, triggers from the backup's fingerprint; grants from acl.json)
    local = {(r['kind'], r['name']): r['h'] for r in jq('reh_pre', """
      select 'function' kind, p.oid::regprocedure::text name, md5(pg_get_functiondef(p.oid)) h
        from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind in ('f','p')
      union all select 'policy', schemaname||'.'||tablename||'.'||policyname, md5(coalesce(qual,'')||coalesce(with_check,'')||cmd||permissive)
        from pg_policies where schemaname in ('public','storage')
      union all select 'trigger', tgrelid::regclass||'.'||tgname, md5(pg_get_triggerdef(oid)) from pg_trigger
        where not tgisinternal and tgrelid::regclass::text not like 'auth.%'""")}
    prod = {(r['kind'], r['name']): r['h'] for r in prod_fp_raw if r['kind'] != 'snapshot_schema'}
    # Supabase's own triggers (cron, realtime, storage internals) are not part of the app
    prod = {k: v for k, v in prod.items() if not (k[0] == 'trigger' and k[1].count('.') > 1)}
    local = {k: v for k, v in local.items() if not (k[0] == 'trigger' and k[1].count('.') > 1)}
    drift = [f'{k}: prod {prod.get(k)} local {local.get(k)}' for k in sorted(set(prod) | set(local)) if prod.get(k) != local.get(k)]
    if drift:
        fail('production schema differs from the repository:\n  ' + '\n  '.join(drift[:20]))
    ok(f'reh_pre schema equals production ({len(prod)} functions, policies and triggers; grants copied)')
    fp_pre = fingerprint('reh_pre')
    tables = sorted(pub)
    base_cols = {t: [r['c'] for r in jq('reh_pre', f"select column_name c from information_schema.columns "
                                                    f"where table_schema = 'public' and table_name = '{t}'")] for t in tables}
    audit_ids = [r['i'] for r in jq('reh_pre', 'select id::text i from public.audit_logs')]
    rows_pre = row_sets('reh_pre', tables)
    settings_pre = {r['k']: r['v'] for r in jq('reh_pre', 'select key k, value v from public.settings')}

    # 3. reh_post
    fresh('reh_post', 'reh_pre')
    migrate('reh_post', P2)
    business = [t for t in tables if t not in ('settings', 'tenants', 'tenant_memberships', 'profiles', 'audit_logs')]
    a, b = row_sets('reh_pre', business), row_sets('reh_post', business, base_cols)
    changed = [t for t in business if a[t] != b[t]]
    if changed:
        fail(f'Phase 2 changed business rows in {changed}')
    eff = {r['k']: r['v'] for r in jq('reh_post', """
      select s.key k, coalesce(ts.value, s.value) v from public.settings s
        left join public.tenant_settings ts on ts.key = s.key and ts.tenant_id = (select id from public.tenants where is_default)""")}
    lost = [k for k, v in settings_pre.items() if eff.get(k) != v]
    if lost:
        fail(f'default operator settings changed: {lost}')
    checks = jq('reh_post', """select
      (select string_agg(booking_prefix, ',') from public.tenants) prefix,
      (select count(*) from pg_policies where policyname = 'tenant_isolation' and permissive = 'RESTRICTIVE') iso,
      (select count(*) from public.platform_staff) staff,
      (select count(*) from public.profiles p where p.role is not null and not exists
         (select 1 from public.tenant_memberships m where m.user_id = p.id)) unmatched,
      (select count(*) from pg_class c, unnest(array['anon','authenticated']) r where c.relnamespace = 'public'::regnamespace
         and c.relkind in ('r','v','m') and has_table_privilege(r, c.oid, 'TRUNCATE')) truncate_grants""")[0]
    if checks['prefix'] != 'IF' or checks['iso'] != 25 or checks['staff'] != 0 or checks['unmatched'] != 0 or checks['truncate_grants'] != 0:
        fail(f'post-migration checks: {checks}')
    ok(f'reh_post: 22-25 applied; {len(business)} business tables unchanged; {len(settings_pre)} settings kept; {checks}')
    fp_post = fingerprint('reh_post')

    # 4. rollback
    subprocess.run([sys.executable, '-I', f'{repo}/scripts/phase2/gen_rollback.py', 'reh_pre', 'reh_post', out_rb],
                   check=True, capture_output=True)
    ok(f'rollback generated: {out_rb}')

    # 5. rollback run
    fresh('reh_rb', 'reh_post')
    psql('reh_rb', '-f', out_rb)
    dd = diff_fp(fp_pre, fingerprint('reh_rb'))
    if dd:
        fail('rollback schema differs from production:\n  ' + '\n  '.join(dd[:20]))
    rb = row_sets('reh_rb', tables, base_cols, audit_ids)
    # tenants.updated_at moves when Phase 2 sets the booking prefix: compare that table without it
    no_upd = {'tenants': [c for c in base_cols['tenants'] if c != 'updated_at']}
    rb.update(row_sets('reh_rb', ['tenants'], no_upd))
    rows_pre = {**rows_pre, **row_sets('reh_pre', ['tenants'], no_upd)}
    bad = [t for t in tables if rb[t] != rows_pre[t]]
    if bad:
        fail(f'rollback rows differ in {bad}')
    extra = val('reh_rb', f"select count(*) from public.audit_logs where not (id::text = any(array{audit_ids}::text[]))")
    ok(f'rollback: schema identical to production; all {len(tables)} tables identical (plus {extra} audit rows recording the change; tenants.updated_at moved)')

    # 6. re-apply
    psql('reh_rb', '-c', f"delete from supabase_migrations.schema_migrations where version = any(array{P2})")
    migrate('reh_rb', P2)
    dd = diff_fp(fp_post, fingerprint('reh_rb'))
    if dd:
        fail('re-applied schema differs:\n  ' + '\n  '.join(dd[:20]))
    ok('re-applied 22-25 after the rollback: schema identical to the first application')
    print('REHEARSAL PASSED')
finally:
    shutil.rmtree(tmp, ignore_errors=True)
