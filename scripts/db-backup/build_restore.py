#!/usr/bin/env python3
"""Build restore.sql from an export_rows.py backup.

Usage: python3 -I scripts/db-backup/build_restore.py <backup_dir>
Run the result as a superuser against a database whose schema is at the backup's migration
(manifest _meta.last_migration). It REPLACES the contents of every backed-up table, so rehearse it on a copy first.
"""
import json, sys

b = sys.argv[1]
man = json.load(open(f'{b}/manifest.json'))
tables = [t for t in man if not t.startswith('_')]
lit = lambda s: "'" + s.replace("'", "''") + "'"
sql = ['begin;', 'set local session_replication_role = replica;',
       'truncate ' + ', '.join(f'public.{t}' for t in tables) + ' cascade;']
for t in tables:
    rows = json.load(open(f'{b}/{t}.rows.json'))
    if rows:
        sql.append(f"insert into public.{t} overriding system value select (v::public.{t}).* "
                   f"from unnest(array[{','.join(lit(r) for r in rows)}]::text[]) v;")
sql.append("""-- move id counters past the restored ids
do $$ declare r record; m bigint; begin
  for r in select t.relname tbl, a.attname col, pg_get_serial_sequence('public.'||t.relname, a.attname) seq
           from pg_class t join pg_attribute a on a.attrelid = t.oid
           where t.relnamespace = 'public'::regnamespace and t.relkind = 'r' and a.attnum > 0 and not a.attisdropped
             and pg_get_serial_sequence('public.'||t.relname, a.attname) is not null loop
    execute format('select max(%I) from public.%I', r.col, r.tbl) into m;
    perform setval(r.seq, coalesce(m, 1), m is not null);
  end loop; end $$;""")
sql.append('commit;')
open(f'{b}/restore.sql', 'w').write(f"-- Restore of backup at migration {man['_meta']['last_migration']}\n" + '\n'.join(sql) + '\n')
print(f'wrote {b}/restore.sql for {len(tables)} tables')
