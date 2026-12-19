#!/usr/bin/env python3
"""Encrypted backup of Supabase Storage file contents (every object in every bucket), and its verification.

Backup:
  SUPABASE_URL=https://<ref>.supabase.co SUPABASE_SECRET_KEY=<secret/service key> \
    python3 -I scripts/db-backup/storage_backup.py backup <out_dir> <age_recipient_public_key | --passphrase>
Verify:
  python3 -I scripts/db-backup/storage_backup.py verify <file.tar.age> <age_identity_file | --passphrase>

The secret key is read from the environment, used only for HTTPS requests to SUPABASE_URL, never printed or saved.
Run it on a trusted computer (the platform owner's), never in a shared or public place, and never commit the output.
The archive holds files/<bucket>/<path> plus manifest.json (size and sha256 of every object, bucket settings).
Plaintext is deleted after encryption; the encrypted file gets a .sha256 file beside it.
Restore: decrypt, then upload each files/<bucket>/<path> to the same bucket and path (Supabase dashboard,
CLI `supabase storage cp`, or the storage API) after recreating the buckets listed in the manifest.
"""
import hashlib, json, os, shutil, subprocess, sys, tarfile, tempfile, time, urllib.parse, urllib.request


def age_encrypt(target, src, out):
    subprocess.run(['age', '-p', '-o', out, src] if target == '--passphrase' else ['age', '-r', target, '-o', out, src],
                   check=True)


def age_decrypt(identity, src, out):
    subprocess.run(['age', '-d', '-o', out, src] if identity == '--passphrase' else ['age', '-d', '-i', identity, '-o', out, src],
                   check=True)


def confirmation_code(path):
    h = hashlib.sha256(open(path, 'rb').read()).hexdigest()[:16]
    return '-'.join(h[i:i + 4] for i in range(0, 16, 4))


def backup(out_root, target):
    base = os.environ['SUPABASE_URL'].rstrip('/')
    key = os.environ['SUPABASE_SECRET_KEY']
    hdr = {'apikey': key}
    if key.startswith('ey'):  # legacy JWT service key
        hdr['Authorization'] = f'Bearer {key}'

    def call(path, body=None, raw=False):
        req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={**hdr, 'Content-Type': 'application/json'})
        for attempt in range(4):
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    data = r.read()
                    return data if raw else json.loads(data)
            except urllib.error.HTTPError as e:
                if e.code < 500 or attempt == 3:
                    raise SystemExit(f'storage API {path.split("?")[0]}: HTTP {e.code}')
            except OSError:
                if attempt == 3:
                    raise
            time.sleep(2 ** attempt)

    def walk(bucket, prefix=''):
        offset = 0
        while True:
            items = call(f'/storage/v1/object/list/{urllib.parse.quote(bucket)}',
                         {'prefix': prefix, 'limit': 1000, 'offset': offset, 'sortBy': {'column': 'name', 'order': 'asc'}})
            for it in items:
                path = f"{prefix}{it['name']}"
                if it.get('id') is None:          # folder
                    yield from walk(bucket, path + '/')
                else:
                    yield path, it
            if len(items) < 1000:
                return
            offset += 1000

    stamp = time.strftime('%Y%m%d-%H%M%S', time.gmtime())
    host = urllib.parse.urlparse(base).hostname.split('.')[0]
    name = f'storage-{host}-{stamp}'
    d = os.path.join(out_root, name)
    os.makedirs(f'{d}/files', exist_ok=True)
    os.chmod(d, 0o700)
    man = {'_meta': {'project': host, 'taken_utc': stamp}, 'buckets': [], 'objects': []}
    for b in call('/storage/v1/bucket'):
        man['buckets'].append({k: b.get(k) for k in ('id', 'name', 'public', 'file_size_limit', 'allowed_mime_types')})
        for path, it in walk(b['id']):
            if '..' in path.split('/') or path.startswith('/'):
                raise SystemExit(f'unsafe object path in {b["id"]}: {path!r}')
            data = call(f"/storage/v1/object/authenticated/{urllib.parse.quote(b['id'])}/{urllib.parse.quote(path)}", raw=True)
            dest = f"{d}/files/{b['id']}/{path}"
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            open(dest, 'wb').write(data)
            man['objects'].append({'bucket': b['id'], 'path': path, 'bytes': len(data),
                                   'sha256': hashlib.sha256(data).hexdigest(),
                                   'content_type': (it.get('metadata') or {}).get('mimetype')})
    json.dump(man, open(f'{d}/manifest.json', 'w'), indent=1)
    code = confirmation_code(f'{d}/manifest.json')
    tar_path = f'{d}.tar'
    with tarfile.open(tar_path, 'w') as tf:
        tf.add(d, arcname=name)
    enc = f'{d}.tar.age'
    age_encrypt(target, tar_path, enc)
    os.remove(tar_path)
    shutil.rmtree(d)
    sha = hashlib.sha256(open(enc, 'rb').read()).hexdigest()
    open(f'{enc}.sha256', 'w').write(f'{sha}  {os.path.basename(enc)}\n')
    os.chmod(enc, 0o600)
    total = sum(o['bytes'] for o in man['objects'])
    print(f"{enc}\nsha256 {sha}\nconfirmation code {code}\n{len(man['buckets'])} buckets, {len(man['objects'])} files, {total} bytes")


def verify(enc, identity):
    if hashlib.sha256(open(enc, 'rb').read()).hexdigest() != open(enc + '.sha256').read().split()[0]:
        sys.exit('FAIL encrypted file checksum')
    print('ok   encrypted file checksum')
    tmp = tempfile.mkdtemp(prefix='verify-storage-')
    os.chmod(tmp, 0o700)
    try:
        age_decrypt(identity, enc, f'{tmp}/s.tar')
        with tarfile.open(f'{tmp}/s.tar') as tf:
            tf.extractall(tmp, filter='data')
        d = [p for p in os.listdir(tmp) if p.startswith('storage-')][0]
        man = json.load(open(f'{tmp}/{d}/manifest.json'))
        for o in man['objects']:
            data = open(f"{tmp}/{d}/files/{o['bucket']}/{o['path']}", 'rb').read()
            if len(data) != o['bytes'] or hashlib.sha256(data).hexdigest() != o['sha256']:
                sys.exit(f"FAIL {o['bucket']}/{o['path']}")
        print(f"ok   {len(man['objects'])} files in {len(man['buckets'])} buckets match their checksums")
        print('STORAGE BACKUP VERIFIED')
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    mode = sys.argv[1]
    if mode == 'backup':
        backup(sys.argv[2], sys.argv[3])
    elif mode == 'verify':
        verify(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
