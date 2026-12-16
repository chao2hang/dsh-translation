# Shared Python 3.11 discovery for the automatic runtime setup scripts.
function Resolve-Python311 {
  $candidates = @()
  if ($env:DSH_PYTHON311) { $candidates += $env:DSH_PYTHON311 }
  $pathPython = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if ($pathPython) { $candidates += $pathPython }
  try {
    $found = & py -3.11 -c "import sys; print(sys.executable)" 2>$null
    if ($LASTEXITCODE -eq 0 -and $found) { $candidates += "$found".Trim() }
  } catch {}
  $uvRoot = Join-Path $env:APPDATA 'uv/python'
  if (Test-Path $uvRoot) {
    Get-ChildItem $uvRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like 'cpython-3.11-*' } |
      ForEach-Object { $candidates += (Join-Path $_.FullName 'python.exe') }
  }
  $candidates += @(
    (Join-Path $HOME '.dsh\translator\eval-venv\Scripts\python.exe'),
    (Join-Path $HOME '.dsh\translator\stream-venv\Scripts\python.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),
    (Join-Path $env:ProgramFiles 'Python311\python.exe')
  )
  foreach ($cand in $candidates) {
    if ($cand -and (Test-Path -LiteralPath $cand)) {
      $ver = & $cand -c "import sys; print('%d.%d' % sys.version_info[:2])" 2>$null
      if ($LASTEXITCODE -eq 0 -and "$ver".Trim() -eq '3.11') { return $cand }
    }
  }
  return $null
}
