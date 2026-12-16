# Shared Python 3.11–3.14 (64-bit) discovery for the automatic runtime setup scripts.
function Test-PythonCandidate {
  param([string]$Candidate)
  if (!$Candidate -or !(Test-Path -LiteralPath $Candidate)) { return $false }
  $info = & $Candidate -c "import sys; print('%d.%d %d' % (sys.version_info[0], sys.version_info[1], 64 if sys.maxsize > 2**32 else 32))" 2>$null
  if ($LASTEXITCODE -ne 0 -or !$info) { return $false }
  $parts = @("$info".Trim() -split '\s+')
  if ($parts.Count -lt 2) { return $false }
  $version = $parts[0].Split('.')
  if ($version.Count -lt 2 -or $version[0] -ne '3') { return $false }
  $minor = [int]$version[1]
  return ($minor -ge 11 -and $minor -le 14 -and $parts[1] -eq '64')
}

function Resolve-Python {
  $candidates = @()
  if ($env:DSH_PYTHON) { $candidates += $env:DSH_PYTHON }
  $pathPython = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if ($pathPython) { $candidates += $pathPython }
  foreach ($minor in 14, 13, 12, 11) {
    try {
      $found = & py "-3.$minor" -c "import sys; print(sys.executable)" 2>$null
      if ($LASTEXITCODE -eq 0 -and $found) { $candidates += "$found".Trim() }
    } catch {}
  }
  $uvRoot = Join-Path $env:APPDATA 'uv/python'
  if (Test-Path $uvRoot) {
    Get-ChildItem $uvRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^cpython-3\.(11|12|13|14)(\.|-)' } |
      ForEach-Object { $candidates += (Join-Path $_.FullName 'python.exe') }
  }
  $candidates += @(
    (Join-Path $HOME '.dsh\translator\eval-venv\Scripts\python.exe'),
    (Join-Path $HOME '.dsh\translator\stream-venv\Scripts\python.exe')
  )
  foreach ($minor in 14, 13, 12, 11) {
    $candidates += (Join-Path $env:LOCALAPPDATA "Programs\Python\Python3$minor\python.exe")
    $candidates += (Join-Path $env:ProgramFiles "Python3$minor\python.exe")
  }
  foreach ($cand in $candidates) {
    if (Test-PythonCandidate $cand) { return $cand }
  }
  return $null
}
