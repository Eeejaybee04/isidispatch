#!/usr/bin/env python3
"""Decrypt a backup_supabase.py backup, check its integrity, and test-restore it into a scratch local database.

Usage:
  python3 -I scripts/db-backup/verify_backup.py <backup.tar.age> <age_identity_file | --passphrase> [scratch_db]
Steps:
  1. sha256 of the encrypted file matches <backup>.tar.age.sha256
  2. decrypts with the private key into a private temporary folder
  3. sha256 of every file matches manifest.json
  4. row counts and row checksums recomputed from the files match the manifest (all tables, auth included)
  5. if scratch_db is given: builds it from the repository migrations up to the backup's migration
     (local stub of the Supabase schemas), restores every public table with build_restore.py, and recomputes the
     checksums inside PostgreSQL. auth.* and storage.* are checked at step 4 only (the local stub lacks their columns).
The temporary plaintext is deleted at the end, whatever happens. Never point scratch_db at production.
"""
import glob, hashlib, json, os, shutil, subprocess, sys, tarfile, tempfile

enc, identity = sys.argv[1], sys.argv[2]
scratch = sys.argv[3] if len(sys.argv) > 3 else None
repo = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ok = lambda m: print('ok  ', m)


def fail(m):
    sys.exit('FAIL ' + m)


want = open(enc + '.sha256').read().split()[0]
if hashlib.sha256(open(enc, 'rb').read()).hexdigest() != want:
    fail('encrypted file checksum')
ok('encrypted file checksum')

tmp = tempfile.mkdtemp(prefix='verify-')
os.chmod(tmp, 0o700)
try:
    subprocess.run(['age', '-d', '-o', f'{tmp}/b.tar', enc] if identity == '--passphrase'
                   else ['age', '-d', '-i', identity, '-o', f'{tmp}/b.tar', enc], check=True)
    with tarfile.open(f'{tmp}/b.tar') as tf:
        tf.extractall(tmp, filter='data')
    os.remove(f'{tmp}/b.tar')
    d = glob.glob(f'{tmp}/supabase-*')[0]
    ok('decrypted with the private key')
    man = json.load(open(f'{d}/manifest.json'))
    for rel, h in man['files'].items():
        if hashlib.sha256(open(f'{d}/{rel}', 'rb').read()).hexdigest() != h:
            fail(f'file checksum {rel}')
    ok(f'{len(man["files"])} file checksums')

    folder = {'public': 'public', 'auth': 'auth', 'storage': 'storage'}
    for key, info in man['tables'].items():
        schema, table = key.split('.')
        rows = json.load(open(f'{d}/{folder[schema]}/{table}.rows.json'))
        digest = hashlib.md5(''.join(sorted(hashlib.md5(r.encode()).hexdigest() for r in rows)).encode()).hexdigest()
        if len(rows) != info['rows'] or digest != info['row_md5_set']:
            fail(f'rows {key}')
    ok(f'{len(man["tables"])} tables: row counts and checksums match')

    if scratch:
        last = man['_meta']['last_migration']
        psql = ['psql', '-v', 'ON_ERROR_STOP=1', '-qX', '-d', scratch]
        subprocess.run(['dropdb', '--if-exists', scratch], check=True)
        subprocess.run(['createdb', scratch], check=True)
        subprocess.run(psql + ['-f', f'{repo}/supabase/tests/00_supabase_stub.sql'], check=True, capture_output=True)
        for f in sorted(glob.glob(f'{repo}/supabase/migrations/*.sql')):
            if os.path.basename(f).split('_')[0] <= last:
                subprocess.run(psql + ['-f', f], check=True, capture_output=True)
        # build_restore.py reads <dir>/manifest.json + <dir>/<table>.rows.json
        rd = f'{tmp}/restore'
        os.makedirs(rd)
        pub = {k.split('.')[1]: v for k, v in man['tables'].items() if k.startswith('public.')}
        json.dump({'_meta': man['_meta'], **pub}, open(f'{rd}/manifest.json', 'w'))
        for t in pub:
            shutil.copy(f'{d}/public/{t}.rows.json', rd)
        subprocess.run([sys.executable, '-I', f'{repo}/scripts/db-backup/build_restore.py', rd], check=True,
                       capture_output=True)
        subprocess.run(psql + ['-f', f'{rd}/restore.sql'], check=True, capture_output=True)
        for t, info in pub.items():
            got = subprocess.run(psql + ['-tA', '-c',
                f"select count(*)||' '||md5(coalesce(string_agg(m, '' order by m collate \"C\"), '')) "
                f"from (select md5(x::text) m from public.{t} x) s"], check=True, capture_output=True,
                text=True).stdout.strip()
            if got != f"{info['rows']} {info['row_md5_set']}":
                fail(f'restored {t}: {got}')
        ok(f'restored {len(pub)} public tables into {scratch} at migration {last}: identical')
    print('BACKUP VERIFIED')
finally:
    shutil.rmtree(tmp, ignore_errors=True)
