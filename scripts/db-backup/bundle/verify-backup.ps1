<#
  Verify an encrypted Zotkat / Supabase backup on Windows (PowerShell 5.1 or 7).

  powershell -ExecutionPolicy Bypass -File .\verify-backup.ps1 -Backup .\supabase-....tar.age -Key $env:USERPROFILE\zotkat-backup.key

  1. checks the download against its .sha256 file
  2. decrypts with your private key (age) into a temporary folder
  3. checks every file against the manifest inside the backup
  4. prints a confirmation code (a fingerprint of the manifest, it contains no data)
  5. deletes the decrypted copy (use -Keep to keep it in -OutDir instead)
  Your private key never leaves this computer.
#>
param(
  [Parameter(Mandatory = $true)][string]$Backup,
  [Parameter(Mandatory = $true)][string]$Key,
  [switch]$Keep,
  [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'

function Fail($msg) { Write-Host "FAIL $msg" -ForegroundColor Red; exit 1 }
function Ok($msg) { Write-Host "ok   $msg" -ForegroundColor Green }

if (-not (Get-Command age -ErrorAction SilentlyContinue)) { Fail 'age is not installed: winget install FiloSottile.age (then open a new window)' }
if (-not (Test-Path $Backup)) { Fail "backup not found: $Backup" }
if (-not (Test-Path $Key)) { Fail "key not found: $Key" }
$shaFile = "$Backup.sha256"
if (-not (Test-Path $shaFile)) { Fail "checksum file not found: $shaFile" }

$want = ((Get-Content $shaFile -Raw).Trim() -split '\s+')[0].ToLower()
$got = (Get-FileHash -Algorithm SHA256 -Path $Backup).Hash.ToLower()
if ($want -ne $got) { Fail 'download checksum does not match: the file is damaged or incomplete, download it again' }
Ok 'download checksum'

if ($Keep -and $OutDir) { $tmp = $OutDir } else { $tmp = Join-Path $env:TEMP ('zotkat-verify-' + [guid]::NewGuid().ToString('N')) }
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  $tar = Join-Path $tmp 'backup.tar'
  & age -d -i $Key -o $tar $Backup
  if ($LASTEXITCODE -ne 0) { Fail 'could not decrypt: wrong key, or the file is not for this key' }
  Ok 'decrypted with your private key'
  & tar -xf $tar -C $tmp
  if ($LASTEXITCODE -ne 0) { Fail 'could not unpack the archive' }
  Remove-Item $tar -Force
  $dir = Get-ChildItem -Directory $tmp | Where-Object { $_.Name -like 'supabase-*' -or $_.Name -like 'storage-*' } | Select-Object -First 1
  if (-not $dir) { Fail 'backup folder not found inside the archive' }
  $manPath = Join-Path $dir.FullName 'manifest.json'
  $man = Get-Content $manPath -Raw | ConvertFrom-Json

  if ($dir.Name -like 'supabase-*') {
    $n = 0
    foreach ($p in $man.files.PSObject.Properties) {
      $f = Join-Path $dir.FullName ($p.Name -replace '/', '\')
      if (-not (Test-Path -LiteralPath $f)) { Fail "missing file $($p.Name)" }
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLower() -ne $p.Value) { Fail "file damaged: $($p.Name)" }
      $n++
    }
    Ok "$n files match the manifest"
    $tables = @($man.tables.PSObject.Properties)
    $rows = ($tables | ForEach-Object { $_.Value.rows } | Measure-Object -Sum).Sum
    Ok ("{0} tables, {1} records, migration {2}, taken {3} UTC" -f $tables.Count, $rows, $man._meta.last_migration, $man._meta.taken_utc)
    foreach ($t in @('public.bookings', 'public.customers', 'public.drivers', 'public.payments', 'auth.users')) {
      $e = $man.tables.$t
      if ($e) { Write-Host ("       {0,-20} {1} records" -f $t, $e.rows) }
    }
  } else {
    $n = 0
    foreach ($o in $man.objects) {
      $f = Join-Path (Join-Path (Join-Path $dir.FullName 'files') $o.bucket) ($o.path -replace '/', '\')
      if (-not (Test-Path -LiteralPath $f)) { Fail "missing file $($o.bucket)/$($o.path)" }
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash.ToLower() -ne $o.sha256) { Fail "file damaged: $($o.bucket)/$($o.path)" }
      $n++
    }
    Ok ("{0} stored files in {1} buckets match the manifest, taken {2} UTC" -f $n, @($man.buckets).Count, $man._meta.taken_utc)
  }

  $code = (Get-FileHash -Algorithm SHA256 -LiteralPath $manPath).Hash.ToLower().Substring(0, 16)
  $code = ($code -split '(.{4})' | Where-Object { $_ }) -join '-'
  Write-Host ''
  Write-Host "BACKUP VERIFIED   confirmation code: $code" -ForegroundColor Green
  Write-Host 'Send only this confirmation code back. It contains no data.'
}
finally {
  if (-not $Keep) { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  else { Write-Host "Decrypted copy kept in $tmp. It contains personal data: delete it when done." }
}
