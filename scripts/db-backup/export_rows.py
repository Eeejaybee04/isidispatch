#!/usr/bin/env python3
"""Exact logical backup of every public table, as Postgres row literals (no JSON rounding).

Usage: DATABASE_URL=postgres://... python3 -I scripts/db-backup/export_rows.py <out_dir>
Writes <table>.rows.json per table and manifest.json (row counts + order-independent checksums).
Backups contain customer personal data: keep them private and never commit them.
"""
import json, os, subprocess, sys

out = sys.argv[1]; os.makedirs(out, exist_ok=True)
db = os.environ['DATABASE_URL']
def q(sql):
    return subprocess.run(['psql', db, '-tAX', '-v', 'ON_ERROR_STOP=1', '-c', sql], check=True, capture_output=True, text=True).stdout.strip()

tables = q("select string_agg(table_name, ',' order by table_name) from information_schema.tables "
           "where table_schema='public' and table_type='BASE TABLE'").split(',')
has_mig = q("select to_regclass('supabase_migrations.schema_migrations') is not null") == 't'
last = q("select max(version) from supabase_migrations.schema_migrations") if has_mig else 'unknown'
man = {'_meta': {'last_migration': last}}
for t in tables:
    rows = json.loads(q(f"select coalesce(json_agg(x::text), '[]') from public.{t} x"))
    digest = q(f"select md5(coalesce(string_agg(m, '' order by m collate \"C\"), '')) from (select md5(x::text) m from public.{t} x) s")
    json.dump(rows, open(f'{out}/{t}.rows.json', 'w'))
    man[t] = {'rows': len(rows), 'row_md5_set': digest}
json.dump(man, open(f'{out}/manifest.json', 'w'), indent=1)
print(f'exported {len(tables)} tables at migration {man["_meta"]["last_migration"]}')
