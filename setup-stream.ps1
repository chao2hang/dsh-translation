# Installed automatically by the translator panel when capture is first needed.
# Both setup scripts share eval-venv; the Host also accepts the legacy stream-venv created by
# older releases, so an existing environment keeps working without reinstalling.
param([switch]$CaptureOnly)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8
$root = Join-Path $HOME '.dsh/translator'
$python = "$root/eval-venv/Scripts/python.exe"
if (!(Test-Path $python)) {
  Write-Host '[translator] 正在创建 Python 虚拟环境…'
  . (Join-Path $PSScriptRoot 'setup-common.ps1')
  $found = Resolve-Python311
  if (!$found) { throw 'Install Python 3.11 x64 (py -3.11), then click 准备运行环境 again.' }
  & $found -m venv "$root/eval-venv"
  if ($LASTEXITCODE) { throw 'Install Python 3.11 x64 (py -3.11), then click 准备运行环境 again.' }
}
Write-Host '[translator] 正在安装语音识别依赖…'
& $python -m ensurepip --upgrade
& $python -m pip install --only-binary=:all: --disable-pip-version-check 'sherpa-onnx==2.0.3' 'numpy==1.26.4' 'PyAudioWPatch==0.2.12.9'
if ($LASTEXITCODE) { throw 'Dependency installation failed' }
if ($CaptureOnly) {
  Write-Host '[translator] 音频采集环境已准备完成'
  exit 0
}
$rev = '98590b7ed6443e77b714204da2757d75e1a642f4'
$base = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/$rev"
$hashes = @{
 'encoder-epoch-99-avg-1.int8.onnx'='8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b'
 'decoder-epoch-99-avg-1.onnx'='2e3b5ec371f8899ee6acd829fd753ba45772df57a91bdf37cde3136354e7db7d'
 'joiner-epoch-99-avg-1.int8.onnx'='1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0'
 'tokens.txt'='a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3'
}
$model = "$root/stream-model-$rev"; New-Item -ItemType Directory -Force $model | Out-Null
Write-Host '[translator] 正在下载中英双语识别模型…'
foreach ($name in $hashes.Keys) {
  $dest = "$model/$name"
  if ((Test-Path $dest) -and (Get-FileHash $dest).Hash -eq $hashes[$name]) { continue }
  Write-Host "[translator] 正在下载模型文件：$name"
  curl.exe --fail --location --retry 2 --max-time 300 "$base/$name" -o "$dest.part"
  if ($LASTEXITCODE -or (Get-FileHash "$dest.part").Hash -ne $hashes[$name]) { throw "Invalid download: $name" }
  Move-Item -Force "$dest.part" $dest
}
Set-Content "$model/READY" $rev
Write-Host '[translator] 中英双语识别环境已准备完成'
